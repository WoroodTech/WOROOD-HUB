/**
 * Phase 2: two stores can exist, and the code that writes to them agrees with
 * the schema that holds them.
 *
 *   npx tsx test/multi-store-registry.test.ts
 *
 * Three things are proven here, and the third is the one that would otherwise
 * be found in production.
 *
 *   **The collision closes.** Shopify numbers each shop's objects from its own
 *   sequence, so the same `shopify_gid` is an ordinary id in both stores. A
 *   row is written under two different shops with one gid; before migration
 *   0091 the second would have been treated as an *update* to the first by
 *   `ON CONFLICT (shopify_gid) DO UPDATE` and overwritten it in place.
 *
 *   **Global stays off.** No credentials, no shop row, no client. The registry
 *   refuses rather than building something that would fail later and further
 *   away.
 *
 *   **Every `ON CONFLICT` target matches a constraint that exists.** This is
 *   read out of the source and checked against the live catalogue rather than
 *   asserted from memory. Postgres does not guess at a conflict target: a
 *   statement naming one that no constraint matches raises, and it raises at
 *   the moment an order is being written rather than at deploy.
 *
 * **This writes to sd_shops and sd_orders.** Scratch only. Everything it adds
 * is named `registry-test` and is removed again, including when it fails.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { query, one, closeDb } from '../src/common/db';
import { stores, Channel } from '../src/common/config';
import {
  ShopifyRegistry, ShopifyService, TokenManager, CostGovernor, ShopifyHealthTracker,
} from '../src/modules/sales-dashboard/shopify/shopify.service';
import { ShopContext } from '../src/modules/sales-dashboard/analytics/snapshot.service';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, got: unknown, want: unknown) =>
  check(name, JSON.stringify(got) === JSON.stringify(want),
    `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
const section = (t: string) => console.log(`\n${t}`);

const SRC = join(__dirname, '..', 'src');
const OTHER = 'registry-test.myshopify.com';
/* One gid, two stores. This is the whole point. */
const GID = 'gid://shopify/Order/registry-test-collision';

/** Every .ts file under src, read once. */
function allSources(dir: string, out: Array<[string, string]> = []): Array<[string, string]> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) allSources(p, out);
    else if (e.name.endsWith('.ts')) out.push([p, readFileSync(p, 'utf8')]);
  }
  return out;
}

async function main() {
  const sources = allSources(SRC);
  const made: string[] = [];
  let other: any = null;

  try {
    /* --------------------------------------------- A. the schema itself -- */
    section('Migration 0090: a store says which one it is');
    {
      const col = await one<any>(
        `SELECT data_type, column_default, is_nullable FROM information_schema.columns
          WHERE table_name = 'sd_shops' AND column_name = 'channel'`);
      check('sd_shops.channel exists', !!col);
      eq('and is NOT NULL', col?.is_nullable, 'NO');
      check('defaulting to LOCAL, which backfills the row that was already there',
        /LOCAL/.test(col?.column_default ?? ''), col?.column_default ?? 'none');

      const rows = await query<any>(`SELECT channel FROM sd_shops`);
      check('every existing shop row came out LOCAL',
        rows.length > 0 && rows.every((r) => r.channel === 'LOCAL'),
        JSON.stringify(rows.map((r) => r.channel)));

      const uniq = await one<any>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'sd_shops_channel_key'`);
      check('channel is NOT uniquely indexed -- fixture stores must stay legal',
        !uniq, uniq?.indexdef ?? '');
      const chIdx = await one<any>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'sd_shops_channel_idx'`);
      check('but it is indexed for the lookup', !!chIdx);
      check('over the active rows only', /is_active/.test(chIdx?.indexdef ?? ''),
        chIdx?.indexdef ?? 'none');

      const bad = await query(
        `INSERT INTO sd_shops (myshopify_domain, name, channel)
         VALUES ('registry-test-bad.myshopify.com','Bad','REGIONAL') RETURNING id`)
        .then(() => 'accepted', () => 'refused');
      eq('a channel that is neither is refused by the database', bad, 'refused');
    }

    section('Migration 0091: a Shopify id is unique within its store, not across');
    {
      const cons = await query<any>(`
        SELECT c.conrelid::regclass::text AS tbl,
               (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                  FROM unnest(c.conkey) WITH ORDINALITY k(attnum, ord)
                  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
               ) AS cols
          FROM pg_constraint c
         WHERE c.contype = 'u'
           AND c.conrelid::regclass::text IN ('sd_customers','sd_orders','sd_products',
                 'sd_abandoned_checkouts','sd_store_credit_transactions',
                 'sd_order_line_items','sd_refunds')
         ORDER BY 1`);
      const byTable = Object.fromEntries(cons.map((r) => [r.tbl, r.cols]));

      for (const [tbl, want] of [
        ['sd_customers', 'shop_id,shopify_gid'],
        ['sd_orders', 'shop_id,shopify_gid'],
        ['sd_products', 'shop_id,shopify_gid'],
        ['sd_abandoned_checkouts', 'shop_id,shopify_gid'],
        ['sd_store_credit_transactions', 'shop_id,shopify_gid'],
        /* No shop_id on these two. `order_id` is already a uuid of ours and
           is store-unique on its own, so the pair is tighter and needs no
           new column. */
        ['sd_order_line_items', 'order_id,shopify_gid'],
        ['sd_refunds', 'order_id,shopify_gid'],
      ] as const) {
        eq(`${tbl} is unique on (${want.replace(',', ', ')})`, byTable[tbl], want);
      }

      const leftovers = await query<any>(`
        SELECT c.conrelid::regclass::text AS tbl FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
         WHERE c.contype = 'u' AND array_length(c.conkey,1) = 1
           AND a.attname = 'shopify_gid'`);
      eq('no single-column unique on shopify_gid survives anywhere',
        leftovers.map((r) => r.tbl), []);
    }

    section('Migration 0092: finding an order by the number printed on it');
    {
      const idx = await one<any>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'sd_orders_shop_name_idx'`);
      check('the index exists', !!idx);
      check('leading with shop_id', /\(shop_id,/.test(idx?.indexdef ?? ''));
      check('built on the same normalisation the lookups use',
        /lower\(ltrim\(name/.test(idx?.indexdef ?? ''), idx?.indexdef ?? 'none');
      check('and excluding deleted orders, which must never be handed back',
        /deleted_at IS NULL/.test(idx?.indexdef ?? ''));
      check('not unique -- two orders sharing a number is a state that must be storable',
        !/UNIQUE/.test(idx?.indexdef ?? ''));
    }

    /* ------------------------------------------- B. the actual collision -- */
    section('The same Shopify id in both stores');
    {
      const local = await one<any>(
        `SELECT id FROM sd_shops WHERE channel = 'LOCAL'`);
      check('there is a Local shop to work against', !!local);

      other = await one<any>(
        `INSERT INTO sd_shops (myshopify_domain, name, channel, currency_code)
         VALUES ($1,'Registry test','GLOBAL','USD')
         ON CONFLICT (myshopify_domain) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`, [OTHER]);
      check('a second store can exist at all', !!other);

      const ins = async (shopId: string, cur: string) => one<any>(
        `INSERT INTO sd_orders
           (shop_id, shopify_gid, name, currency_code, total_price,
            shopify_created_at, shopify_updated_at, test, financial_status)
         VALUES ($1,$2,'#REG-1',$3,100, now(), now(), false, 'PAID')
         ON CONFLICT (shop_id, shopify_gid) DO UPDATE SET currency_code = EXCLUDED.currency_code
         RETURNING id`, [shopId, GID, cur]);

      const a = await ins(local!.id, 'EGP');
      const b = await ins(other!.id, 'USD');
      made.push(a!.id, b!.id);

      check('one gid writes two orders, one per store', a!.id !== b!.id,
        `${a!.id} vs ${b!.id}`);

      /* The failure this closes: before 0091 the second insert matched the
         first by gid alone and overwrote it, currency and all. */
      const kept = await one<any>(
        `SELECT currency_code FROM sd_orders WHERE id = $1`, [a!.id]);
      eq('and the first store\'s order is untouched by the second', kept?.currency_code, 'EGP');

      /* Within one store the conflict still fires, which is what makes the
         sync idempotent. Scoping must not have turned the upsert into an
         append. */
      const again = await ins(local!.id, 'EGP');
      eq('the same gid in the SAME store still updates rather than duplicating',
        again!.id, a!.id);
      const count = await one<any>(
        `SELECT count(*)::int n FROM sd_orders WHERE shopify_gid = $1`, [GID]);
      eq('leaving two rows in total, not three', count?.n, 2);
    }

    /* ---------------------------- C. the code agrees with the schema -- */
    section('Every ON CONFLICT target matches a constraint that exists');
    {
      /* Read out of the source rather than listed here, so a tenth upsert
         added later is checked without anybody remembering to add it. */
      const targets: Array<{ file: string; table: string; cols: string }> = [];
      for (const [file, text] of sources) {
        /* Stopped at the next INSERT or the next ON CONFLICT, so one
           statement's table cannot be paired with another statement's
           conflict target. Without the lookahead an upsert that names its
           constraint rather than its columns -- `ON CONFLICT ON CONSTRAINT`
           -- is skipped past, and its INSERT captures the following
           statement's column list instead. Those are checked separately
           below. */
        const re = /INSERT\s+INTO\s+(sd_\w+)(?:(?!INSERT\s+INTO|ON\s+CONFLICT)[\s\S])*?ON\s+CONFLICT\s*\(([^)]*)\)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
          targets.push({
            file: file.slice(SRC.length + 1).replace(/\\/g, '/'),
            table: m[1],
            cols: m[2].split(',').map((c) => c.trim()).join(','),
          });
        }
      }

      const gidTargets = targets.filter((t) => t.cols.includes('shopify_gid'));
      eq('all nine gid upserts are still accounted for', gidTargets.length, 9);
      eq('and none of them conflicts on the bare gid any more',
        gidTargets.filter((t) => t.cols === 'shopify_gid').map((t) => t.file), []);

      /* The check that matters: Postgres will raise on any of these at run
         time unless a unique constraint or index covers exactly those
         columns. Asked of the catalogue, not of a list in this file. */
      const unmatched: string[] = [];
      for (const t of targets) {
        const found = await one<any>(`
          SELECT 1 FROM pg_constraint c
           WHERE c.contype IN ('u','p')
             AND c.conrelid = $1::regclass
             AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
                    FROM pg_attribute a
                   WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey))
                 = (SELECT array_agg(x ORDER BY x) FROM unnest($2::text[]) x)`,
          [t.table, t.cols.split(',')]);
        if (!found) unmatched.push(`${t.file} -> ${t.table} (${t.cols})`);
      }
      eq('every ON CONFLICT in the module resolves to a real constraint',
        unmatched, []);

      /* The other form: `ON CONFLICT ON CONSTRAINT <name>`. A name that no
         longer exists raises in exactly the same way a column list that
         matches nothing does. */
      const named = new Set<string>();
      for (const [, text] of sources) {
        for (const m of text.matchAll(/ON\s+CONFLICT\s+ON\s+CONSTRAINT\s+(\w+)/g)) {
          named.add(m[1]);
        }
      }
      const missing: string[] = [];
      for (const n of named) {
        const found = await one<any>(
          `SELECT 1 FROM pg_constraint WHERE conname = $1`, [n]);
        if (!found) missing.push(n);
      }
      eq('and so does every constraint named by name', missing, []);
      check('at least one upsert uses the named form, so this is not vacuous',
        named.size > 0, `found ${named.size}`);
    }

    /* -------------------------------------------------- D. the registry -- */
    section('One client per store, built from the same parts');
    {
      const localClient = new ShopifyService(
        new TokenManager(), new CostGovernor(), new ShopifyHealthTracker());
      const registry = new ShopifyRegistry(localClient);

      check('the Local client is the one that already existed, not a new one',
        registry.for('LOCAL') === localClient.source);
      eq('and it is pointed at the configured Local domain',
        localClient.store.shopDomain, stores.LOCAL.shopDomain);

      eq('Global is off by default', stores.GLOBAL.enabled, false);
      eq('with no domain invented for it', stores.GLOBAL.shopDomain, '');
      eq('and no credentials', [stores.GLOBAL.clientId, stores.GLOBAL.clientSecret], ['', '']);
      eq('so only Local is active', registry.active(), ['LOCAL'] as Channel[]);
      eq('and enabled() says so', registry.enabled('GLOBAL'), false);

      /* Refusing here is the value of the method. A client built for a store
         nobody has installed would fail on its first call with a 401, which
         reads like a credential problem in a store that does not exist. */
      let refused = '';
      try { registry.for('GLOBAL'); } catch (e: any) { refused = e.message; }
      check('asking for a disabled store refuses, rather than building a client',
        refused.includes('not enabled'), refused || 'it did not refuse');
      check('and the refusal names what to set',
        refused.includes('SHOPIFY_GLOBAL_ENABLED'), refused);

      /* The stub case. The throttle suite builds a source with a hand-written
         object standing in for the token manager, which is the right way to
         test backoff without a Shopify account. Reading the store off it must
         not crash a test that is about something else entirely. */
      const stubbed = new (Object.getPrototypeOf(localClient.source).constructor)(
        {} as any, {} as any, {} as any);
      eq('a source built with a stubbed token manager still has a store',
        stubbed.store.shopDomain, stores.LOCAL.shopDomain);

      /* Isolation is a property of the parts, not a rule to remember. */
      const t1 = new TokenManager(stores.LOCAL);
      const t2 = new TokenManager({ ...stores.LOCAL, shopDomain: 'other.myshopify.com' });
      check('two stores cache their tokens under different keys',
        (t1 as any).cacheKey !== (t2 as any).cacheKey);
      const g1 = new CostGovernor(stores.LOCAL);
      const g2 = new CostGovernor({ ...stores.LOCAL, shopDomain: 'other.myshopify.com' });
      check('and spend from different rate-limit buckets',
        (g1 as any).key !== (g2 as any).key,
        'a shared bucket would make each store throttle the other');
    }

    /* ------------------------------------------------- E. ShopContext -- */
    section('ShopContext can be asked for a store by name');
    {
      const ctx = new ShopContext();

      const ambient = await ctx.get();
      check('get() with no argument is unchanged: the configured store',
        ambient.myshopify_domain === stores.LOCAL.shopDomain,
        ambient.myshopify_domain);
      eq('which is the Local one', ambient.channel, 'LOCAL');

      eq('byChannel reads a store by what it is for',
        (await new ShopContext().byChannel('LOCAL'))?.id, ambient.id);

      /* The GLOBAL row this test made is deliberately *not* what get('GLOBAL')
         should hand back blindly -- it is here to prove the lookup works, and
         is removed below. What must never happen is a row being created. */
      const found = await new ShopContext().byChannel('GLOBAL');
      eq('and finds the Global row when there is one', found?.id, other?.id);

      await query(`UPDATE sd_shops SET is_active = false WHERE id = $1`, [other!.id]);
      eq('a store that has been switched off stops resolving',
        await new ShopContext().byChannel('GLOBAL'), null);

      let threw = '';
      try { await new ShopContext().get('GLOBAL'); }
      catch (e: any) { threw = e.message; }
      check('get(channel) refuses rather than creating a shop row',
        threw.includes('no GLOBAL store'), threw || 'it did not refuse');

      const still = await one<any>(
        `SELECT count(*)::int n FROM sd_shops WHERE channel = 'GLOBAL'`);
      eq('and nothing was created by the asking', still?.n, 1);
      await query(`UPDATE sd_shops SET is_active = true WHERE id = $1`, [other!.id]);

      /*
       * Two stores claiming one channel.
       *
       * Migration 0090 deliberately does NOT make this impossible -- a unique
       * index would have forced every fixture store in the suite to claim to
       * be Global in order to exist. So it has to be caught here instead, and
       * caught means refused: taking the first row would make every figure
       * downstream right for one store and wrong for the other, with nothing
       * in the output saying which had been used.
       */
      const twin = await one<any>(
        `INSERT INTO sd_shops (myshopify_domain, name, channel)
         VALUES ('registry-test-twin.myshopify.com','Twin','GLOBAL')
         RETURNING id`);
      let ambiguous = '';
      try { await new ShopContext().byChannel('GLOBAL'); }
      catch (e: any) { ambiguous = e.message; }
      check('two active stores on one channel refuses rather than picking one',
        ambiguous.includes('2 active stores'), ambiguous || 'it picked one');
      check('and the refusal names both, so it can be put right',
        ambiguous.includes(OTHER)
        && ambiguous.includes('registry-test-twin.myshopify.com'), ambiguous);
      await query(`DELETE FROM sd_shops WHERE id = $1`, [twin!.id]);

      eq('with the twin gone it resolves again',
        (await new ShopContext().byChannel('GLOBAL'))?.id, other?.id);
    }

    /* --------------------------------------------- F. order notes route -- */
    section('Order notes go through the client that owns the order');
    {
      const notes = sources.find(([f]) => f.endsWith('order-notes.service.ts'))![1];

      check('the temporary refusal is gone', !/TEMPORARY/.test(notes));
      check('and so is the text it used to write',
        !/belongs to another store, and its notes/.test(notes));
      check('the client is resolved from the order\'s own shop',
        /clientFor\(order\.shop_id\)/.test(notes));
      check('through the registry', /this\.registry\.for\(/.test(notes));
      /* Asked of the import and the constructor, not of the whole file: the
         source explains in a comment why the dependency was removed, and a
         bare search for the name matches that explanation. */
      check('and no Local client is injected to fall back to',
        !/import\s*\{[^}]*ShopifyService/.test(notes)
        && !/private readonly shopify/.test(notes),
        'an injected Local client is a standing invitation to publish to the wrong shop');
      check('both Shopify calls use the resolved client, not a held one',
        (notes.match(/await client\.graphql/g) ?? []).length === 2
        && !/this\.shopify\.source\.graphql/.test(notes));
      check('the stuck-notes sweep covers every active store',
        /FROM sd_shops WHERE is_active/.test(notes));
    }

    /* ------------------------------------ G. nothing was turned on -- */
    section('Global is prepared, not activated');
    {
      const real = await query<any>(
        `SELECT channel, myshopify_domain FROM sd_shops
          WHERE myshopify_domain <> $1 ORDER BY channel`, [OTHER]);
      eq('no Global shop record exists outside this test',
        real.filter((r) => r.channel === 'GLOBAL').length, 0);
      eq('SHOPIFY_GLOBAL_ENABLED is not set in this environment',
        process.env.SHOPIFY_GLOBAL_ENABLED ?? null, null);
    }
  } finally {
    await query(`DELETE FROM sd_orders WHERE id = ANY($1::uuid[])`, [made]);
    await query(`DELETE FROM sd_shops WHERE myshopify_domain = $1`, [OTHER]);
    await query(
      `DELETE FROM sd_shops WHERE myshopify_domain IN
         ('registry-test-bad.myshopify.com','registry-test-twin.myshopify.com')`);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  ${f}`);
  }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  try {
    await query(`DELETE FROM sd_orders WHERE shopify_gid = $1`, [GID]);
    await query(`DELETE FROM sd_shops WHERE myshopify_domain IN
      ($1, 'registry-test-bad.myshopify.com')`, [OTHER]);
  } catch { /* best effort on a failed run */ }
  process.exit(1);
});
