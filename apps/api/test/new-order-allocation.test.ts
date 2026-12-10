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

/**
 * The source with its comments taken out.
 *
 * For assertions of the form "this construct is GONE". Searching the raw
 * file for a removed expression finds it in the comment that explains the
 * removal, so the test fails precisely because the change was documented.
 * That happened three times writing these phases; this is the fix rather
 * than a fourth special-cased regex.
 */
const code = (src: string) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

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

  /* --------------------------- C. Global is strict, and cannot spill -- */
  section('Global comes off WH-02 / Global and nowhere else');
  {
    /*
     * The reversal Phase 4 owed, now built -- and built out of the branch
     * the planner already had rather than a second allocator.
     *
     * A NEW ORDER for the Global store names its shelf on the posting.
     * `post` resolves a named location to a shelf id, and `planWithdrawals`
     * weighs a posting that named one against that shelf alone. So the
     * other shelves are not consulted at all: Global cannot spill onto
     * Local because Local is never looked at, not because a rule forbids it.
     */
    const c = client([
      { locationId: GLOBAL_SHELF, name: 'Global', qty: 10 },
      { locationId: LOCAL_SHELF, name: 'Local', qty: 10 },
    ]);
    const out = await plan(c, [{ item: 'Dress', quantity: 5 }],
      { warehouseId: WH, locationId: GLOBAL_SHELF }, 'Global', 'Global');
    eq('a Global order is drawn entirely from the Global shelf',
      slices(out), [{ locationId: GLOBAL_SHELF, qty: 5 }]);
    eq('and no other shelf is even consulted',
      c.consulted(), [`one:${GLOBAL_SHELF}`]);

    /* The case that used to spill: short on Global, plenty on Local. */
    const short = client([
      { locationId: GLOBAL_SHELF, name: 'Global', qty: 2 },
      { locationId: LOCAL_SHELF, name: 'Local', qty: 10 },
    ]);
    const msg = await threw(() =>
      plan(short, [{ item: 'Dress', quantity: 5 }],
        { warehouseId: WH, locationId: GLOBAL_SHELF }, 'Global', 'Global'));
    check('short Global stock is REFUSED rather than topped up from Local',
      msg !== null, 'it spilled -- this is the whole point of the phase');
    check('and the refusal says what is actually on the Global shelf',
      (msg ?? '').includes('2'), msg ?? 'no message');
    eq('nothing was planned, so there is no partial deduction to unwind',
      slices(await plan(client([
        { locationId: GLOBAL_SHELF, name: 'Global', qty: 2 },
      ]), [{ item: 'Dress', quantity: 2 }],
        { warehouseId: WH, locationId: GLOBAL_SHELF }, 'Global', 'Global')),
      [{ locationId: GLOBAL_SHELF, qty: 2 }]);

    /* An empty Global shelf with stock beside it is still a refusal. */
    const none = client([
      { locationId: LOCAL_SHELF, name: 'Local', qty: 500 },
    ]);
    const msg2 = await threw(() =>
      plan(none, [{ item: 'Dress', quantity: 1 }],
        { warehouseId: WH, locationId: GLOBAL_SHELF }, 'Global', 'Global'));
    check('an empty Global shelf is refused even with 500 on Local',
      msg2 !== null, 'it drew from Local');

    check('and the posting is what names the shelf, in orders.service',
      /\? \{ globalOrder: ref, location: GLOBAL_SHELF \}/.test(orders)
      && /export const GLOBAL_SHELF = 'Global';/.test(orders),
      'without the named location the planner takes the spill branch');
    check('while a Local order still names none, keeping its spill',
      /: \{ nationalOrder: ref \}/.test(orders));
  }

  /* --------------------- D. which store a typed reference belongs to -- */
  section('The reference lookup is scoped to the selected store');
  {
    const lookup = orders.slice(orders.indexOf('async lookup('),
      orders.indexOf('async lookup(') + 2600);

    check('lookup takes the store as a parameter',
      /async lookup\(\s*\n?\s*reference: string, channel: Channel,/.test(orders),
      'the store must be given, never inferred');
    check('and resolves it through the shared ShopContext',
      /const shop = await this\.shops\.get\(channel\)/.test(lookup));
    check('the query filters on shop_id',
      /WHERE o\.shop_id = \$1/.test(lookup),
      'without it the same number in both stores is a coin toss');
    check('and is shaped to use the 0092 index',
      /lower\(ltrim\(o\.name, '#'\)\) = lower\(\$2\)/.test(lookup)
      && /deleted_at IS NULL/.test(lookup));
    check('the index it uses exists (0092)',
      /sd_orders_shop_name_idx/.test(
        readFileSync(join(__dirname, '..', 'src', 'db', 'migrations',
          '0092_orders_shop_name_idx.sql'), 'utf8')));

    /* Ambiguity inside ONE store is an integrity fault, not a choice. */
    check('two matches inside one store are refused, not silently picked',
      /LIMIT 2/.test(lookup) && /orders\.length > 1/.test(lookup),
      'taking the newest of two hides a data fault behind a real-looking order');
    check('and the refusal says nothing was booked',
      /matches more than one order in the/.test(lookup)
      && /Nothing was added to the patch/.test(lookup));
    check('the not-found message names the store that was searched',
      /in the \$\{label\(channel\)\} store/.test(lookup));
  }

  /* ------------------------- E. the market comes from the store -------- */
  section('Market and shelf derive from the store, never from currency');
  {
    check('the currency-derived scope is gone',
      !/currency_code === 'EGP'/.test(code(orders)),
      'a Local order priced in USD came off the Global shelf');
    check('scope is derived from the selected store',
      /const scope: 'local' \| 'global' = channel === 'GLOBAL' \? 'global' : 'local';/
        .test(orders));
    check('and re-derived on the server when the patch posts',
      /const channel: Channel = o\.store \?\? 'LOCAL';/.test(orders)
      && /const scope: 'local' \| 'global' = channel === 'GLOBAL'/.test(orders),
      'the browser must not get to assert which shelf stock comes off');
    check('the body\'s own scope field is no longer what reaches the ledger',
      !/\.\.\.\(o\.scope === 'global'/.test(orders));
    check('the endpoint refuses to search without a store',
      /Choose a store — Local or Global — before searching/.test(
        readFileSync(join(__dirname, '..', 'src', 'modules', 'warehouse',
          'index.ts'), 'utf8')),
      'defaulting to Local would silently search the wrong store');
  }

  /* --------------------------- F. retries and duplicates --------------- */
  section('Retries cannot create a duplicate deduction');
  {
    check('Global gets its own idempotency prefix',
      /neworder:global:\$\{ref\}/.test(orders),
      'neworder:1001 is the same string for Local #1001 and Global #1001');
    check('and Local keeps exactly the key it already has',
      /: `neworder:\$\{ref\}`/.test(orders),
      're-prefixing Local would make every posted order postable again');
    check('the patch dedupe is keyed by store as well as reference',
      /\$\{o\.store \?\? 'LOCAL'\}:\$\{o\.reference/.test(orders),
      'the same number in two stores is two orders, both allowed on one patch');
    check('a Global lookup counts only the Global shelf',
      /if \(channel === 'GLOBAL' && b\.location !== GLOBAL_SHELF\) continue;/
        .test(orders),
      'summing all of WH-02 shows a Global order stock it cannot draw on');
    check('a Local lookup still counts the whole selling warehouse',
      !/if \(b\.location !== GLOBAL_SHELF\) continue;/.test(orders),
      'Local may spill onto Global, so every piece in WH-02 is available to it');

    check('the duplicate guard matches the column the order was posted in',
      /const column = dto\.globalOrder \? 'global_order' : 'national_order';/
        .test(writerSrc),
      'matching both columns refuses Global #1001 as a duplicate of Local #1001');
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  ${f}`);
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
