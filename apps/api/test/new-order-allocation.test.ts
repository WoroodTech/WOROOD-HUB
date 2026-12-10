/**
 * NEW ORDER: which store a reference belongs to, and which shelf the stock
 * comes off.
 *
 *   npx tsx test/new-order-allocation.test.ts
 *
 * **No database and no network.** `planWithdrawals` takes its client as a
 * parameter and `WarehousePgLedgerWriter` constructs without Nest, so the
 * allocation planner can be driven with canned balances and asked what it
 * decided. The rest is read against the source.
 *
 * Two different things are asserted here and they must not be confused.
 *
 *   **What the planner does today.** Local's spill is existing, shipped
 *   behaviour and the business has asked for it to be preserved exactly.
 *   The strict single-shelf branch is also existing behaviour -- it is what
 *   every posting kind except a sale already gets -- and it is the primitive
 *   a strict Global allocation would be built from. Both are exercised.
 *
 *   **What is not built yet.** Strict Global allocation, and a reference
 *   lookup scoped to the selected store, are Phase 4. The assertions for
 *   those are written as *gates*: they assert the gap is still there, name
 *   what has to replace it, and fail the moment Phase 4 lands -- which is
 *   when somebody has to come back and turn them into the real assertions.
 *   A test that quietly passed either way would be worse than no test.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { SELLABLE } from '../src/modules/warehouse/domain';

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

const src = (p: string) =>
  readFileSync(join(__dirname, '..', 'src', p), 'utf8');

const WH = 'wh-02-id';
const LOCAL_SHELF = 'loc-local-id';
const GLOBAL_SHELF = 'loc-global-id';
const ITEM = 'item-id';

/** Only `.get` is ever called on this. */
const items: any = { get: () => ITEM };

/**
 * A stand-in for the posting transaction.
 *
 * `buckets` is what the warehouse holds, per shelf. The mock answers the two
 * shapes `planWithdrawals` asks for and records every call, so the test can
 * assert not only what was decided but what was *consulted* -- which is the
 * whole question for a strict allocation.
 */
function client(buckets: Array<{ locationId: string | null; name: string; qty: number }>) {
  const calls: Array<{ sql: string; params: any[] }> = [];
  return {
    calls,
    /** The shelves this client was asked about, in order. */
    consulted: () => calls.map((c) =>
      /wh_location_key/.test(c.sql) ? `one:${c.params[2]}` : 'all'),
    query: async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (/wh_location_key/.test(sql)) {
        const b = buckets.find((x) => x.locationId === params[2]);
        return { rows: b ? [{ qty: b.qty }] : [] };
      }
      return {
        rows: buckets.map((b) => ({
          location_id: b.locationId, qty: b.qty, loc: b.name,
        })),
      };
    },
  };
}

const writer: any = new WarehousePgLedgerWriter();

/** `planWithdrawals` is private; this is the one seam worth reaching past. */
const plan = (
  c: any,
  lines: Array<{ item: string; quantity: number }>,
  place: { warehouseId: string; locationId: string | null },
  location: string,
  preferredShelf: string | null,
) => writer.planWithdrawals(c, lines, items, place, 'WH-02', location, preferredShelf);

/** The slices for the single line under test, order preserved. */
const slices = (p: Map<string, any[]>) => [...p.values()][0];

/** Runs `fn` and returns the message it threw, or null. */
async function threw(fn: () => Promise<unknown>): Promise<string | null> {
  try { await fn(); return null; } catch (e: any) { return String(e?.message ?? e); }
}

async function main() {
  const orders = src('modules/warehouse/orders.service.ts');
  const writerSrc = src('modules/warehouse/write/ledger-writer.ts');

  /* ------------------------------------------------- the two shelves -- */
  section('WH-02 has exactly two sellable shelves, and they are named');
  {
    eq('SELLABLE is WH-02 / Local and WH-02 / Global', SELLABLE,
      [{ warehouse: 'WH-02', location: 'Local' },
       { warehouse: 'WH-02', location: 'Global' }]);
  }

  /* ------------------------------- A. the strict primitive, as it is -- */
  section('A posting that names its shelf is weighed against that shelf alone');
  {
    /* Global holds 3. Local holds 100 of the same item, in the same
       warehouse, one shelf away. A strict allocation must not see it. */
    const have = [
      { locationId: LOCAL_SHELF, name: 'Local', qty: 100 },
      { locationId: GLOBAL_SHELF, name: 'Global', qty: 3 },
    ];

    const c1 = client(have);
    const msg = await threw(() =>
      plan(c1, [{ item: 'Dress', quantity: 5 }],
        { warehouseId: WH, locationId: GLOBAL_SHELF }, 'Global', null));

    check('asking for more than the named shelf holds is refused', !!msg, 'it was allowed');
    check('and the refusal says what the shelf actually has',
      (msg ?? '').includes('only 3'), msg ?? 'nothing thrown');
    check('and names where it looked', (msg ?? '').includes('WH-02 / Global'), msg ?? '');
    eq('only that shelf was consulted -- the other 100 were never seen',
      c1.consulted(), [`one:${GLOBAL_SHELF}`]);

    /* The same request inside the shelf's means. */
    const c2 = client(have);
    const ok = await plan(c2, [{ item: 'Dress', quantity: 3 }],
      { warehouseId: WH, locationId: GLOBAL_SHELF }, 'Global', null);
    eq('what fits comes off that shelf and nowhere else',
      slices(ok), [{ locationId: GLOBAL_SHELF, qty: 3 }]);
    eq('again without consulting the other shelf',
      c2.consulted(), [`one:${GLOBAL_SHELF}`]);

    /* An empty shelf is refused rather than borrowed against. */
    const c3 = client([
      { locationId: LOCAL_SHELF, name: 'Local', qty: 500 },
      { locationId: GLOBAL_SHELF, name: 'Global', qty: 0 },
    ]);
    const empty = await threw(() =>
      plan(c3, [{ item: 'Dress', quantity: 1 }],
        { warehouseId: WH, locationId: GLOBAL_SHELF }, 'Global', null));
    check('an empty named shelf is refused even with 500 next to it',
      (empty ?? '').includes('cannot be taken out'), empty ?? 'it was allowed');
  }

  /* ----------------------------- B. Local's spill, to be left alone -- */
  section('Local keeps the spill it has always had');
  {
    /* Local is short. The stock is in the building, and the business has
       said a national order must still go out. */
    const c = client([
      { locationId: LOCAL_SHELF, name: 'Local', qty: 2 },
      { locationId: GLOBAL_SHELF, name: 'Global', qty: 10 },
    ]);
    const out = await plan(c, [{ item: 'Dress', quantity: 5 }],
      { warehouseId: WH, locationId: null }, '', 'Local');

    eq('the earmarked shelf is emptied first, then the rest spills',
      slices(out),
      [{ locationId: LOCAL_SHELF, qty: 2 }, { locationId: GLOBAL_SHELF, qty: 3 }]);
    eq('and it weighed the warehouse, not one shelf', c.consulted(), ['all']);

    /* The fence that does exist: the warehouse as a whole. */
    const short = client([
      { locationId: LOCAL_SHELF, name: 'Local', qty: 2 },
      { locationId: GLOBAL_SHELF, name: 'Global', qty: 10 },
    ]);
    const msg = await threw(() =>
      plan(short, [{ item: 'Dress', quantity: 20 }],
        { warehouseId: WH, locationId: null }, '', 'Local'));
    check('more than the whole warehouse holds is still refused',
      (msg ?? '').includes('only 12'), msg ?? 'it was allowed');

    /* Negative buckets count against the total but cannot be drawn from. */
    const neg = client([
      { locationId: LOCAL_SHELF, name: 'Local', qty: -4 },
      { locationId: GLOBAL_SHELF, name: 'Global', qty: 10 },
    ]);
    const out2 = await plan(neg, [{ item: 'Dress', quantity: 5 }],
      { warehouseId: WH, locationId: null }, '', 'Local');
    eq('a negative shelf is counted in the total but never drawn from',
      slices(out2), [{ locationId: GLOBAL_SHELF, qty: 5 }]);
  }

  /* ------------------------- C. what Global does today, and must not -- */
  section('Global allocation is a preference today, not a fence');
  {
    const c = client([
      { locationId: GLOBAL_SHELF, name: 'Global', qty: 2 },
      { locationId: LOCAL_SHELF, name: 'Local', qty: 10 },
    ]);
    const out = await plan(c, [{ item: 'Dress', quantity: 5 }],
      { warehouseId: WH, locationId: null }, '', 'Global');

    /*
     * GATE -- Phase 4 reverses this deliberately.
     *
     * Today a global order short on its own shelf takes the remainder off
     * Local, because the planner was given a preference and no fence. The
     * business has since decided that a Global NEW ORDER must come off
     * WH-02 / Global and nowhere else, and must fail safely when it cannot.
     * That is a reversal, it is intended, and it is not built.
     *
     * When it is built this assertion FAILS, and that is the point: the
     * strict result is [{ GLOBAL_SHELF, 2 }] followed by a refusal, not a
     * spill. Replace this with the refusal when Phase 4 lands.
     */
    eq('TODAY a short Global order spills onto Local -- Phase 4 must stop this',
      slices(out),
      [{ locationId: GLOBAL_SHELF, qty: 2 }, { locationId: LOCAL_SHELF, qty: 3 }]);

    check('the planner is reached with no shelf named, which is what allows it',
      /preferredShelf/.test(writerSrc)
      && /const preferredShelf = dto\.globalOrder \? 'Global'/.test(writerSrc));
    check('and the source still calls it a preference rather than a fence',
      /It is a\s+\*? ?preference, not a fence/.test(writerSrc)
      || /preference, not a fence/.test(writerSrc),
      'the comment changed -- check whether the behaviour did too');
  }

  /* --------------------- D. which store a typed reference belongs to -- */
  section('The reference lookup does not yet know which store it means');
  {
    const lookup = orders.slice(orders.indexOf('async lookup('),
      orders.indexOf('async lookup(') + 1400);

    /*
     * GATE -- Phase 4 owes this one.
     *
     * `lookup()` matches on the order name alone and takes the most recently
     * created match. With one store that is exact. With two it is a coin
     * toss weighted by date: the same number exists in both, and whichever
     * store sold more recently wins, silently, on the screen that decides
     * which shelf the stock comes off.
     *
     * Migration 0092 has already built the index this will need --
     * (shop_id, lower(ltrim(name,'#'))) -- so what is missing is the filter,
     * not the means.
     */
    check('TODAY it matches on name alone, with no shop_id -- Phase 4 must scope it',
      !/shop_id/.test(lookup), 'it is scoped now; turn this into the real assertion');
    check('and breaks the tie by date, which is not a store identity',
      /ORDER BY o\.shopify_created_at DESC/.test(lookup));
    check('the index the scoped lookup will use already exists (0092)',
      /sd_orders_shop_name_idx/.test(
        readFileSync(join(__dirname, '..', 'src', 'db', 'migrations',
          '0092_orders_shop_name_idx.sql'), 'utf8')));

    /*
     * GATE -- and this one is a stated requirement, not an omission.
     *
     * "Do not derive store identity or inventory allocation from currency."
     * `scope` is currency-derived, and `scope` is what picks the shelf: a
     * Local-store order priced in USD would be allocated against Global
     * stock, and a Global order priced in EGP against Local.
     */
    check('TODAY the market is derived from currency -- Phase 4 must use the shop',
      /order\.currency_code === 'EGP'\s*\n?\s*\? 'local' : 'global'/.test(orders)
      || /currency_code === 'EGP'/.test(orders),
      'currency no longer decides it; turn this into the real assertion');
    check('and that decision is what reaches the ledger as the order column',
      /o\.scope === 'global'/.test(orders)
      && /globalOrder: ref/.test(orders) && /nationalOrder: ref/.test(orders));
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  ${f}`);
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
