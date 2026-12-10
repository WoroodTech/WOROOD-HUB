/**
 * Per-store ingest: every path that READS from Shopify must WRITE to the same
 * store it read from.
 *
 *   npx tsx test/per-store-ingest.test.ts
 *
 * Phase 3 made the Shopify *clients* per store and left three write paths
 * pointing at Local. Each one had the same shape -- the fetch had been given a
 * channel, the write had not -- and each is invisible while only one store
 * exists:
 *
 *   1. `reconcile(channel)` paged orders out of THIS store and called
 *      `upsertOrders(nodes)` with no channel, so every order it read was
 *      filed under Local's shop_id. The scheduler runs it for every store on
 *      a fifteen-minute timer, so this one had a clock on it.
 *
 *   2. `backfill(since, channel)` claimed this store's import lock, then
 *      started the bulk export on Local, polled Local for it, and wrote the
 *      result as Local. A Global backfill would have reported success having
 *      re-imported Local's history, leaving Global empty.
 *
 *   3. `announce` -> `hydrate` re-reads an order in full after its webhook has
 *      been applied. It used Local's client whatever store the event came
 *      from. Shopify allocates order ids per shop, so `gid://shopify/Order/N`
 *      can name a real order in BOTH stores: the read does not fail, it
 *      returns the other merchant's order, and that is what gets written.
 *
 * Two kinds of assertion, following multi-store-scoping.test.ts.
 *
 *   **Behaviour.** The webhook processor is built from stubs and asked to
 *   announce an event recorded under a Global shop. The Local client is a
 *   booby trap: touching it fails the test. This is the strongest of the
 *   three because it needs no Nest and no Shopify.
 *
 *   **Source.** For the backfill and reconcile paths, where calling the method
 *   means standing up a bulk export. `upsertOrders(orders)` and
 *   `upsertOrders(orders, channel)` both compile and both type-check, so only
 *   reading the text catches the argument going missing again.
 *
 * Writes one INACTIVE row to sd_shops, named for this test, removed at the
 * end including on failure. Inactive so that it cannot be resolved by
 * `byChannel` and cannot disturb a database that already has a Global store.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { query, one, closeDb } from '../src/common/db';
import { ShopContext } from '../src/modules/sales-dashboard/analytics/snapshot.service';
import { WebhookProcessor } from '../src/modules/sales-dashboard/webhooks/webhook-processor';

let passed = 0;
const failures: string[] = [];
const skipped: string[] = [];

function ok(label: string, cond: boolean) {
  if (cond) { passed++; return; }
  failures.push(label);
  console.error('  FAIL  ' + label);
}

function eq(label: string, actual: unknown, expected: unknown) {
  ok(label + ` (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
     actual === expected);
}

/**
 * Source with comments removed.
 *
 * Three times now an assertion has matched the comment that explains why the
 * thing it forbids was removed, and reported a pass. The text being searched
 * must be the code.
 */
function code(relPath: string): string {
  const raw = readFileSync(join(__dirname, '..', 'src', relPath), 'utf8');
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');
}

const SYNC = code('modules/sales-dashboard/sync/sync.service.ts');
const BACKFILL = code('modules/sales-dashboard/sync/backfill.service.ts');
const PROCESSOR = code('modules/sales-dashboard/webhooks/webhook-processor.ts');
const WORKER = code('modules/sales-dashboard/webhooks/webhook-worker.ts');
const SHOPCTX = code('modules/sales-dashboard/analytics/snapshot.service.ts');

/* ------------------------------------------------------------------------ */
/* 1. Behaviour: hydration follows the shop the event was recorded under.    */
/* ------------------------------------------------------------------------ */

type Call = { orders: any[]; channel: unknown };

function buildProcessor(channelOf: (id: unknown) => string) {
  const asked: unknown[] = [];
  const upserts: Call[] = [];
  const graphqlOn: string[] = [];

  const clientFor = (name: string) => ({
    kind: 'live' as const,
    graphql: async (_q: string, _v?: any) => {
      graphqlOn.push(name);
      return { node: { id: 'gid://shopify/Order/12345', name: '#1001' } };
    },
  });

  const localTrap = {
    kind: 'live' as const,
    graphql: async () => {
      graphqlOn.push('TRAP:shopify.source');
      throw new Error('the hardcoded Local client was used');
    },
  };

  const processor = new (WebhookProcessor as any)(
    /* shops   */ { channelOf: async (id: unknown) => channelOf(id) },
    /* snapshots */ { scheduleRefresh: () => undefined },
    /* shopify */ { source: localTrap },
    /* registry */ { for: (c: unknown) => { asked.push(c); return clientFor(String(c)); } },
    /* sync    */ { upsertOrders: async (orders: any[], channel: unknown) => {
      upserts.push({ orders, channel }); return orders.length;
    } },
    /* credit  */ {},
  );

  /* Private, and it reaches for Redis. Overridden rather than stubbed through
     the constructor because it takes no collaborator -- the alternative is a
     live Redis in a unit test. */
  processor.publish = async () => undefined;

  return { processor, asked, upserts, graphqlOn };
}

const ORDER_PAYLOAD = { admin_graphql_api_id: 'gid://shopify/Order/12345' };

async function behaviourHydration() {
  /* An event recorded under the Global shop. */
  {
    const { processor, asked, upserts, graphqlOn } =
      buildProcessor((id) => (id === 'global-shop-id' ? 'GLOBAL' : 'LOCAL'));

    await processor.announce('orders/create', ORDER_PAYLOAD, 'global-shop-id');

    eq('a Global event asks the registry for GLOBAL', asked[0], 'GLOBAL');
    ok('a Global event never touches the hardcoded Local client',
       !graphqlOn.includes('TRAP:shopify.source'));
    eq('a Global event reads from the Global client', graphqlOn[0], 'GLOBAL');
    eq('a Global event writes with channel GLOBAL', upserts[0]?.channel, 'GLOBAL');
    eq('a Global event writes exactly the order it fetched',
       upserts[0]?.orders?.[0]?.id, 'gid://shopify/Order/12345');
  }

  /* The same event recorded under Local still behaves exactly as before. */
  {
    const { processor, asked, upserts } = buildProcessor(() => 'LOCAL');
    await processor.announce('orders/create', ORDER_PAYLOAD, 'local-shop-id');
    eq('a Local event asks the registry for LOCAL', asked[0], 'LOCAL');
    eq('a Local event writes with channel LOCAL', upserts[0]?.channel, 'LOCAL');
  }

  /* No shop id at all -- the compatibility path -- must resolve to Local
     rather than throwing, because announce runs after the event is already
     applied and must never be able to reopen it. */
  {
    const { processor, upserts } = buildProcessor(() => 'LOCAL');
    await processor.announce('orders/create', ORDER_PAYLOAD, undefined);
    eq('an event with no shop id falls back to LOCAL', upserts[0]?.channel, 'LOCAL');
  }

  /* Topics that are not orders must not hydrate at all. */
  {
    const { processor, upserts, graphqlOn } = buildProcessor(() => 'GLOBAL');
    await processor.announce('customers/update', ORDER_PAYLOAD, 'global-shop-id');
    eq('a non-order topic does not hydrate', upserts.length, 0);
    eq('a non-order topic makes no Shopify read', graphqlOn.length, 0);
  }
}

/* ------------------------------------------------------------------------ */
/* 2. Behaviour: ShopContext.channelOf maps a shop_id to its store.          */
/* ------------------------------------------------------------------------ */

const TEST_DOMAIN = 'per-store-ingest-test.myshopify.com';

async function behaviourChannelOf() {
  const shops = new ShopContext();

  /* `channel` arrives in migration 0090. A database behind that cannot answer
     the question at all, and saying so is better than either skipping in
     silence or migrating somebody's database as a side effect of running a
     test. The source guards below still cover the method's shape. */
  const hasColumn = await one<{ n: string }>(
    `SELECT count(*) AS n FROM information_schema.columns
      WHERE table_name = 'sd_shops' AND column_name = 'channel'`);
  if (Number(hasColumn?.n ?? 0) === 0) {
    console.log('    SKIPPED: this database predates migration 0090 (no sd_shops.channel)');
    skipped.push('channelOf behaviour (database below migration 0090)');
    return;
  }

  const inserted = await one<{ id: string }>(
    `INSERT INTO sd_shops (myshopify_domain, name, iana_timezone, currency_code,
                           plan_name, api_version, cost_restore_rate,
                           channel, is_active)
     VALUES ($1, 'per-store-ingest-test', 'Africa/Cairo', 'USD',
             'Advanced', '2026-01', 50, 'GLOBAL', false)
     ON CONFLICT (myshopify_domain) DO UPDATE SET channel = 'GLOBAL'
     RETURNING id`,
    [TEST_DOMAIN]);

  eq('channelOf resolves a GLOBAL row to GLOBAL',
     await shops.channelOf(inserted!.id), 'GLOBAL');

  const local = await one<{ id: string }>(
    `SELECT id FROM sd_shops WHERE channel = 'LOCAL' ORDER BY created_at LIMIT 1`);
  if (local) {
    eq('channelOf resolves a LOCAL row to LOCAL',
       await shops.channelOf(local.id), 'LOCAL');
  } else {
    ok('channelOf resolves a LOCAL row to LOCAL (skipped: no LOCAL row)', true);
  }

  eq('channelOf falls back to LOCAL for an unknown id',
     await shops.channelOf('00000000-0000-0000-0000-000000000000'), 'LOCAL');
  eq('channelOf falls back to LOCAL for null', await shops.channelOf(null), 'LOCAL');
  eq('channelOf falls back to LOCAL for undefined',
     await shops.channelOf(undefined), 'LOCAL');
}

/* ------------------------------------------------------------------------ */
/* 3. Source: the write paths carry the channel.                            */
/* ------------------------------------------------------------------------ */

function sourceGuards() {
  /* --- reconcile ------------------------------------------------------- */
  ok('reconcile writes each page under the channel it read it from',
     /writePage:\s*\(nodes\)\s*=>\s*this\.upsertOrders\(nodes,\s*channel\)/.test(SYNC));
  ok('reconcile no longer writes pages with no channel',
     !/writePage:\s*\(nodes\)\s*=>\s*this\.upsertOrders\(nodes\)/.test(SYNC));

  /* --- backfill, caller side ------------------------------------------- */
  ok('the backfill starts the export on its own store',
     /this\.backfills\.start\(since,\s*channel\)/.test(SYNC));
  ok('the backfill no longer starts the export with no channel',
     !/this\.backfills\.start\(since\)/.test(SYNC));
  ok('the backfill checks resumability on its own store',
     /stillAvailable\(prior\.operationId,\s*channel\)/.test(SYNC));
  ok('the backfill ingests under its own store',
     /\(orders\)\s*=>\s*this\.upsertOrders\(orders,\s*channel\)/.test(SYNC));
  ok('the backfill no longer ingests with no channel',
     !/\(orders\)\s*=>\s*this\.upsertOrders\(orders\)/.test(SYNC));

  /* No bare upsertOrders call survives anywhere in the sync service. The
     declaration itself has a default, which is what the ? guards against. */
  const bare = SYNC.match(/this\.upsertOrders\([A-Za-z]+\)/g) ?? [];
  eq('no call to upsertOrders in sync.service is left without a channel',
     bare.length, 0);

  /* --- backfill, service side ------------------------------------------ */
  ok('waitAndIngest takes a channel', /channel:\s*Channel\s*=\s*'LOCAL',?\s*\)\s*:\s*Promise<BackfillResult>/.test(BACKFILL));
  ok('stillAvailable takes a channel',
     /async stillAvailable\(\s*operationId:\s*string,\s*channel:\s*Channel/.test(BACKFILL));
  ok('no Shopify read in the backfill service uses the hardcoded Local client',
     !/this\.shopify\.source\.graphql/.test(BACKFILL));
  ok('the denied-fields retry re-runs on the same store',
     /this\.start\(this\.lastSince\[channel\],\s*channel\)/.test(BACKFILL));
  ok('the customer-field denial is remembered per store',
     /includeCustomerFields\[channel\]/.test(BACKFILL));
  ok('the customer-field denial is no longer a single shared flag',
     !/this\.includeCustomerFields\s*=\s*false/.test(BACKFILL));
  ok('the export window is remembered per store',
     /this\.lastSince\[channel\]\s*=\s*since/.test(BACKFILL));

  /* --- webhook hydration ----------------------------------------------- */
  ok('hydrate takes a channel', /private async hydrate\(payload:\s*any,\s*channel:\s*Channel/.test(PROCESSOR));
  ok('hydrate reads from that store', /const source = this\.registry\.for\(channel\)/.test(PROCESSOR));
  ok('hydrate writes to that store',
     /this\.sync\.upsertOrders\(\[node\],\s*channel\)/.test(PROCESSOR));
  ok('hydrate no longer writes with no channel',
     !/this\.sync\.upsertOrders\(\[node\]\)/.test(PROCESSOR));
  ok('announce takes the shop the event was recorded under',
     /async announce\(topic:\s*string,\s*payload:\s*any,\s*shopId\?:\s*string\)/.test(PROCESSOR));
  ok('announce resolves the channel from that shop',
     /const channel = await this\.shops\.channelOf\(shopId\)/.test(PROCESSOR));
  ok('the retry wrapper carries the channel through',
     /this\.hydrate\(payload,\s*channel\)/.test(PROCESSOR));

  /* --- both callers pass it -------------------------------------------- */
  ok('the in-request path announces with the event\'s shop',
     /this\.announce\(ev\.topic,\s*ev\.payload,\s*ev\.shop_id\)/.test(PROCESSOR));
  ok('the worker announces with the event\'s shop',
     /this\.processor\.announce\(ev\.topic,\s*ev\.payload,\s*ev\.shop_id\)/.test(WORKER));
  ok('no caller announces without a shop',
     !/announce\(ev\.topic,\s*ev\.payload\)/.test(PROCESSOR + WORKER));

  /* --- the claim is released on every failure path --------------------- */
  ok('a failure while choosing or starting the export records ERROR',
     /\} catch \(e: any\) \{\s*await markFailed\(e\);\s*throw e;/.test(SYNC));
  ok('the failure recorder is shared, not duplicated',
     (SYNC.match(/await markFailed\(e\)/g) ?? []).length === 2);
  ok('markFailed clears the RUNNING claim by writing ERROR',
     /const markFailed = async \(e: any\) => \{[\s\S]{0,400}?status = 'ERROR'/.test(SYNC));

  /* --- the lookup itself ----------------------------------------------- */
  ok('ShopContext exposes channelOf',
     /async channelOf\(shopId:\s*string \| null \| undefined\):\s*Promise<Channel>/.test(SHOPCTX));
  ok('channelOf reads the channel column by id',
     /SELECT channel FROM sd_shops WHERE id = \$1/.test(SHOPCTX));
}

/* ------------------------------------------------------------------------ */

async function main() {
  console.log('per-store ingest\n');

  console.log('  behaviour: webhook hydration follows the event\'s shop');
  await behaviourHydration();

  console.log('  behaviour: channelOf maps a shop_id to its store');
  await behaviourChannelOf();

  console.log('  source: the write paths carry the channel');
  sourceGuards();

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('\nfailures:');
    for (const f of failures) console.error('  - ' + f);
  }
}

main()
  .catch((e) => { failures.push('threw: ' + (e?.message ?? e)); console.error(e); })
  .finally(async () => {
    try {
      await query(`DELETE FROM sd_shops WHERE myshopify_domain = $1`, [TEST_DOMAIN]);
    } catch (e: any) {
      console.error('cleanup failed: ' + (e?.message ?? e));
    }
    await closeDb();
    process.exit(failures.length ? 1 : 0);
  });
