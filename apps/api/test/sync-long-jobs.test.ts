/**
 * Who owns the `sd_sync_state` row while a long job runs.
 *
 *   DATABASE_URL=... npx tsx test/sync-long-jobs.test.ts
 *
 * `startLongJob` marks a resource RUNNING and detaches the work. `backfill()`
 * claims the same row for itself, with one conditional UPDATE, because two
 * processes must not both start a bulk export and only the database can
 * settle that. Run one inside the other and the job loses to its own starter:
 * the row it tests is the row the starter wrote a millisecond earlier, so the
 * claim matches nothing and the backfill refuses itself with "a backfill is
 * already running for this shop".
 *
 * That is not hypothetical. It is what `POST /sales/admin/sync/backfill`
 * did on production on 2026-12-09: accepted, then failed in under a second,
 * having asked Shopify for nothing. The endpoint could never have worked.
 * The initial import in September went through the bootstrap, which calls
 * `backfill()` directly and so meets the claim only once.
 *
 * No bulk operation is started here. Shopify is a stub that throws after the
 * claim, which is the only part under test.
 */
import { ConflictException } from '@nestjs/common';
import { SyncService } from '../src/modules/sales-dashboard/sync/sync.service';
import { query, one, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, a: any, b: any) =>
  check(name, JSON.stringify(a) === JSON.stringify(b),
    `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const section = (t: string) => console.log(`\n${t}`);

const SHOP_DOMAIN = 'longjob-test.myshopify.com';
const SINCE = '2026-12-02T18:13:56Z';
let shopId: string;

/** What `start()` was asked for, so the window can be checked end to end. */
let seenSince: string | undefined;

/** Thrown where a bulk export would begin: past the claim, before any work. */
class Reached extends Error {
  constructor() { super('reached the export'); }
}

function service(opts: { start?: () => Promise<any> } = {}): SyncService {
  const shops = { get: async () => (await one<any>(`SELECT * FROM sd_shops WHERE id = $1`, [shopId])) };
  const shopify = { source: { kind: 'live' } };
  const backfills = {
    stillAvailable: async () => false,
    start: opts.start ?? (async (since?: string) => { seenSince = since; throw new Reached(); }),
  };
  return new SyncService(shops as any, shopify as any, {} as any, {} as any, backfills as any);
}

const row = async () => one<any>(
  `SELECT status, error FROM sd_sync_state WHERE shop_id = $1 AND resource = 'orders_backfill'`,
  [shopId]);

/** The job is detached, so wait for the row to say what became of it. */
async function settled(want: (r: any) => boolean, ms = 4000): Promise<any> {
  const until = Date.now() + ms;
  for (;;) {
    const r = await row();
    if (r && want(r)) return r;
    if (Date.now() > until) return r;
    await new Promise((r2) => setTimeout(r2, 50));
  }
}

const reset = (status: string, ago = '0 minutes') => query(
  `INSERT INTO sd_sync_state (shop_id, resource, status, last_run_at, records)
   VALUES ($1,'orders_backfill',$2, now() - $3::interval, 0)
   ON CONFLICT (shop_id, resource) DO UPDATE
     SET status = $2, last_run_at = now() - $3::interval, error = NULL, progress = NULL`,
  [shopId, status, ago]);

async function main() {
  const existing = await one<any>(
    `SELECT id FROM sd_shops WHERE myshopify_domain = $1`, [SHOP_DOMAIN]);
  shopId = existing?.id ?? (await one<any>(
    `INSERT INTO sd_shops (myshopify_domain, name, currency_code, iana_timezone)
     VALUES ($1,'Long job fixture','EGP','Africa/Cairo') RETURNING id`, [SHOP_DOMAIN])).id;

  await section('A backfill started through the endpoint reaches Shopify');
  {
    await reset('OK');
    seenSince = undefined;
    const sync = service();
    const res: any = await sync.startLongJob('orders_backfill', 'Order backfill',
      () => sync.backfill(SINCE), { ownClaim: true });
    eq('the request is accepted', res.started, true);

    const r = await settled((x) => x.status !== 'RUNNING' || !!x.error);
    check('the job got past the claim and asked for the export',
      /reached the export/.test(r?.error ?? ''), `error was ${JSON.stringify(r?.error)}`);
    check('it did not refuse itself',
      !/already running/.test(r?.error ?? ''), `error was ${JSON.stringify(r?.error)}`);
    eq('and the window travelled through unchanged', seenSince, SINCE);
  }

  await section('Without the flag, the starter and the job collide — the old fault');
  {
    await reset('OK');
    seenSince = undefined;
    const sync = service();
    await sync.startLongJob('orders_backfill', 'Order backfill',
      () => sync.backfill(SINCE));

    /* The starter wrote RUNNING, so the job's own claim matched nothing and it
       refused itself. Nothing reaches Shopify, and the row still reads RUNNING
       for an import that is not happening -- which is how this hid: the screen
       showed a backfill in progress until the thirty-minute escape expired. */
    const r = await settled((x) => x.status !== 'RUNNING', 1200);
    eq('Shopify is never asked for the export', seenSince, undefined);
    eq('and the row is left claiming to run an import that never started',
      r.status, 'RUNNING');
  }

  await section('A real second press is still turned away');
  {
    await reset('RUNNING');
    const sync = service();
    const res: any = await sync.startLongJob('orders_backfill', 'Order backfill',
      () => sync.backfill(SINCE), { ownClaim: true });
    eq('the second request is refused', res.started, false);
    check('and says so plainly', /already running/.test(res.message));
    const r = await row();
    eq('the running row is left alone', r.status, 'RUNNING');
  }

  await section('A job that loses the claim does not overwrite the winner');
  {
    await reset('RUNNING');
    const sync = service();
    /* The row is RUNNING and owned by somebody else; this job loses the race
       after the pre-check let it through. */
    await sync.startLongJob('orders_backfill', 'Order backfill',
      async () => { throw new ConflictException('A backfill is already running for this shop.'); },
      { ownClaim: true });

    const r = await settled((x) => x.status !== 'RUNNING', 1200);
    eq('the owner keeps the row', r.status, 'RUNNING');
    eq('and no error is written over it', r.error, null);
  }

  await section('An ordinary failure is still recorded');
  {
    await reset('OK');
    const sync = service();
    await sync.startLongJob('orders_backfill', 'Order backfill',
      async () => { throw new Error('Shopify said no'); }, { ownClaim: true });

    const r = await settled((x) => !!x.error);
    eq('the row carries the reason', r.error, 'Shopify said no');
    eq('and is no longer running', r.status, 'ERROR');
  }

  await section('The stale-claim escape still works');
  {
    await reset('RUNNING', '31 minutes');
    seenSince = undefined;
    const sync = service();
    const res: any = await sync.startLongJob('orders_backfill', 'Order backfill',
      () => sync.backfill(SINCE), { ownClaim: true });
    eq('a job left running half an hour ago is taken over', res.started, true);
    const r = await settled((x) => !!x.error);
    check('and the new one reaches the export',
      /reached the export/.test(r?.error ?? ''), `error was ${JSON.stringify(r?.error)}`);
  }

  await query(`DELETE FROM sd_sync_state WHERE shop_id = $1`, [shopId]);
  await query(`DELETE FROM sd_shops WHERE id = $1`, [shopId]);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  for (const f of failures) console.log(`  - ${f}`);
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
