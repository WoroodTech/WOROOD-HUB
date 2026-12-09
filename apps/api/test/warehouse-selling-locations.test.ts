/**
 * Selling out of a warehouse whose stock sits on shelves.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-selling-locations.test.ts
 *
 * The bug this suite exists for, as it reached a person on 9 December 2026:
 *
 *   {"error":{"status":400,
 *     "message":"\"Sienna Modal Scarf\" has 0 in WH-02 — it cannot be taken out.",
 *     "path":"/api/v1/warehouse/orders/patch"}}
 *
 * — while WH-02 held three of them.
 *
 * `wh_balances` is keyed per location, and `wh_location_key` files "no
 * location" under the nil uuid, so one warehouse is several rows. Every
 * reader adds those rows up: the dashboard, the item card, the order screen's
 * on-hand figure and the patch pre-check all say WH-02 holds what is in WH-02.
 * The stock guard read the single no-location row instead. A piece put on the
 * WH-02 / Local shelf by a return or a workshop grade-A transfer was therefore
 * invisible to a sale, which names no location — as all 36,624 sales in the
 * imported ledger do.
 *
 * Nothing here is about Sienna. Sienna is the item it was noticed on; the
 * suite proves the rule for every item, every shelf inside WH-02, and the
 * kinds that are *not* meant to see past their own shelf.
 *
 * **This rewrites the warehouse and catalogue tables.** Scratch only.
 */
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { WarehousePgReader } from '../src/modules/warehouse/read/warehouse-pg.reader';
import { WarehouseDashboardService } from '../src/modules/warehouse/dashboard.service';
import { PostInput } from '../src/modules/warehouse/write/posting-rules';
import { Principal } from '../src/common/auth';
import { query, one, closeDb } from '../src/common/db';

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

async function refuses(name: string, fn: () => Promise<unknown>, like: RegExp) {
  try { await fn(); check(name, false, 'it was allowed'); }
  catch (e: any) { check(name, like.test(String(e?.message ?? e)), String(e?.message ?? e)); }
}
async function allows(name: string, fn: () => Promise<unknown>) {
  try { await fn(); check(name, true); }
  catch (e: any) { check(name, false, String(e?.message ?? e)); }
}

const ledger = new WarehousePgLedgerWriter();
const reader = new WarehousePgReader();

/* The item the fault was reported against, and three more that have nothing
   to do with it — the fix is a rule, not a special case. */
const SIENNA = 'Sienna Modal Scarf';
const OLIVE = 'Olive Modal Scarf';
const PEARL = 'Pearl Modal Scarf';
const AMBER = 'Amber Modal Scarf';

let seller: Principal;
let manager: Principal;

/** One bucket of the projection, exactly as it is keyed. */
async function bucket(item: string, warehouse: string, location = ''): Promise<number> {
  const r = await one<any>(
    `SELECT b.qty FROM wh_balances b
       JOIN cat_items i ON i.id = b.item_id
       JOIN wh_warehouses w ON w.id = b.warehouse_id
       LEFT JOIN wh_locations l ON l.id = b.location_id
      WHERE i.name = $1 AND w.code = $2 AND COALESCE(l.name,'') = $3`,
    [item, warehouse, location]);
  return r ? Number(r.qty) : 0;
}

/** What the warehouse holds — the figure every reader shows. */
async function held(item: string, warehouse: string): Promise<number> {
  const r = await one<any>(
    `SELECT COALESCE(SUM(b.qty),0)::int AS qty FROM wh_balances b
       JOIN cat_items i ON i.id = b.item_id
       JOIN wh_warehouses w ON w.id = b.warehouse_id
      WHERE i.name = $1 AND w.code = $2`,
    [item, warehouse]);
  return Number(r!.qty);
}

/** The sale rows this item has, shelf and quantity, in a settled order. */
async function movementsOf(item: string): Promise<[string, number][]> {
  const rows = await query<any>(
    `SELECT COALESCE(l.name,'') AS loc, m.qty_out
       FROM wh_movements m
       JOIN cat_items i ON i.id = m.item_id
       LEFT JOIN wh_locations l ON l.id = m.location_id
      WHERE i.name = $1 AND m.kind = 'NEW ORDER'
      ORDER BY 1, 2`, [item]);
  return rows.map((r) => [String(r.loc), Number(r.qty_out)]);
}

/** How many operations those rows belong to. */
async function operationsOf(item: string): Promise<number> {
  const r = await one<any>(
    `SELECT COUNT(DISTINCT m.operation_id)::int AS n
       FROM wh_movements m JOIN cat_items i ON i.id = m.item_id
      WHERE i.name = $1 AND m.kind = 'NEW ORDER'`, [item]);
  return Number(r!.n);
}

const post = (dto: PostInput, p = seller, canManage = false) =>
  ledger.post(p, dto, canManage);

/** Stock on a shelf, put there the way the business puts it there. */
const stock = (item: string, qty: number, warehouse: string, location = '') =>
  post({
    type: 'OPENBAL', lines: [{ item, quantity: qty }], warehouse, location,
  } as PostInput, manager, true);

/** A sale, shaped exactly as `orders.service` shapes one. */
let order = 500000;
const sell = (item: string, qty: number, warehouse = 'WH-02') =>
  post({
    type: 'NEW_ORDER', warehouse, nationalOrder: ++order,
    lines: [{ item, quantity: qty }],
  } as PostInput);

async function seed() {
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM cat_item_skus`);
  await query(`DELETE FROM cat_items`);
  await query(`DELETE FROM cat_sku_counters`);
  await query(`DELETE FROM wh_ledger_name_decisions`);
  await query(`DELETE FROM wh_ledger_kind_rules`);
  await query(`DELETE FROM cat_categories`);
  await query(`DELETE FROM cat_materials`);
  await query(`DELETE FROM core_users WHERE email IN ('seller@test','boss@test')`);

  const mk = async (email: string, name: string) => (await one<any>(
    `INSERT INTO core_users (email, password_hash, full_name)
     VALUES ($1,'x',$2) RETURNING id`, [email, name]))!.id as string;

  seller = { id: await mk('seller@test', 'Amal'), email: 'seller@test', fullName: 'Amal' } as Principal;
  manager = { id: await mk('boss@test', 'Moataz'), email: 'boss@test', fullName: 'Moataz' } as Principal;

  await query(`INSERT INTO cat_materials (code, name) VALUES (4,'Modal')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Modal Scarf','100' FROM cat_materials WHERE name='Modal'`);
  await query(`INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ('100',1)`);

  const item = (name: string, sku: string) => query(
    `INSERT INTO cat_items (name, material_id, category_id, sku)
     SELECT $1, c.material_id, c.id, $2 FROM cat_categories c
      WHERE c.name = 'Modal Scarf'`, [name, sku]);
  /* The real SKU for the real item, so the record reads as what it is. */
  await item(SIENNA, 'WGS-100043');
  await item(OLIVE, 'WGS-100044');
  await item(PEARL, 'WGS-100045');
  await item(AMBER, 'WGS-100046');
}

/**
 * A movement written straight into the table.
 *
 * Three kinds of WH-02 row cannot be made by posting any more, and all three
 * are in the imported ledger:
 *
 *   · `Photoshots` and `Hold for Revision`, which `WAREHOUSE_LOCATIONS` no
 *     longer offers;
 *   · and the no-location row itself, because every kind that may put stock
 *     into WH-02 now demands a shelf — while 26,691 units of the opening
 *     position sit on no shelf at all.
 *
 * All of it is stock a sale must still be able to see, so the suite writes
 * those rows the way the import did: straight into the table, with the
 * balance trigger doing the rest.
 */
async function historicalRow(
  item: string, qty: number, warehouse: string, location = '',
) {
  await query(
    `INSERT INTO wh_movements
       (business_date, item_id, warehouse_id, location_id, kind, qty_in, qty_out)
     SELECT current_date, i.id, w.id, l.id, 'Receiving', $4, 0
       FROM cat_items i
       JOIN wh_warehouses w ON w.code = $2
       LEFT JOIN wh_locations l
              ON l.warehouse_id = w.id AND l.name = NULLIF($3,'')
      WHERE i.name = $1`,
    [item, warehouse, location, qty]);
}

async function main() {
  await seed();

  /* ============================================ the reported fault === */
  await section('The order that was refused for stock the building had');
  {
    /* Three Sienna back on the WH-02 shelf — where a return puts them. */
    await stock(SIENNA, 3, 'WH-02', 'Local');

    eq('WH-02 / Local holds the three', await bucket(SIENNA, 'WH-02', 'Local'), 3);
    eq('the no-location row holds nothing', await bucket(SIENNA, 'WH-02'), 0);
    eq('and WH-02 holds three, which is what the screen shows',
      await held(SIENNA, 'WH-02'), 3);

    const onScreen = (await reader.balances())
      .filter((b) => b.item === SIENNA && b.warehouse === 'WH-02')
      .reduce((n, b) => n + b.balance, 0);
    eq('the reader agrees with the projection', onScreen, 3);

    await allows('the sale goes through', () => sell(SIENNA, 1));
    eq('and WH-02 is down to two', await held(SIENNA, 'WH-02'), 2);
  }

  /* ================================================ not one item ===== */
  await section('The same holds for every item and every shelf');
  {
    await stock(OLIVE, 4, 'WH-02', 'Global');
    await allows('an item on the Global shelf sells',
      () => sell(OLIVE, 4));
    eq('all four leave', await held(OLIVE, 'WH-02'), 0);

    await historicalRow(PEARL, 2, 'WH-02', 'Photoshots');
    eq('the imported shelf holds two',
      await bucket(PEARL, 'WH-02', 'Photoshots'), 2);
    await allows('stock on a shelf no posting can write to still sells',
      () => sell(PEARL, 2));
    eq('and it leaves', await held(PEARL, 'WH-02'), 0);
  }

  /* ============================================ split across rows ==== */
  await section('Stock spread over several rows is counted once, together');
  {
    /* The opening position's own row — on no shelf, as all 26,691 migrated
       units are, and unmakeable by any posting the app still offers. */
    await historicalRow(AMBER, 2, 'WH-02');
    await stock(AMBER, 3, 'WH-02', 'Local');
    await historicalRow(AMBER, 1, 'WH-02', 'Hold for Revision');

    eq('six, over three rows', await held(AMBER, 'WH-02'), 6);
    await refuses('seven is still more than there is',
      () => sell(AMBER, 7), /has only 6 in WH-02, and 7 were asked for/);
    await allows('six is not', () => sell(AMBER, 6));
    eq('and the warehouse is empty', await held(AMBER, 'WH-02'), 0);
    await refuses('a seventh cannot follow',
      () => sell(AMBER, 1), /has 0 in WH-02 — it cannot be taken out/);
  }

  /* ======================================== the guard still guards === */
  await section('Nothing is taken out of a warehouse that has not got it');
  {
    await refuses('an item WH-02 has never held',
      () => sell(OLIVE, 1), /has 0 in WH-02 — it cannot be taken out/);

    /* Stock in a different warehouse is not WH-02's to sell. */
    await stock(OLIVE, 5, 'WH-01');
    eq('WH-01 has five', await held(OLIVE, 'WH-01'), 5);
    await refuses('and WH-02 still has none',
      () => sell(OLIVE, 1), /has 0 in WH-02 — it cannot be taken out/);
  }

  /* ====================================== a named shelf stays named == */
  await section('A posting that names a shelf is weighed against that shelf');
  {
    await stock(PEARL, 5, 'WH-02', 'Local');
    await stock(PEARL, 1, 'WH-02', 'Global');
    eq('six in WH-02, five of them Local', await held(PEARL, 'WH-02'), 6);

    /* A quality check names its location, so it may only take what that
       location holds — it must not reach across to the Local shelf. */
    await refuses('a quality check cannot borrow from the other shelf',
      () => post({
        type: 'QUALITY', warehouse: 'WH-02', location: 'Global',
        lines: [{ item: PEARL, quantity: 3 }],
      } as PostInput),
      /has only 1 in WH-02 \/ Global, and 3 were asked for/);

    await allows('it may take what is on its own',
      () => post({
        type: 'QUALITY', warehouse: 'WH-02', location: 'Global',
        lines: [{ item: PEARL, quantity: 1 }],
      } as PostInput));
    eq('five left, all Local', await held(PEARL, 'WH-02'), 5);
    eq('the Local shelf is untouched', await bucket(PEARL, 'WH-02', 'Local'), 5);
  }

  /* ================================== warehouses with no shelves ===== */
  await section('A warehouse with no shelves answers exactly as before');
  {
    eq('WH-01 still has five Olive', await held(OLIVE, 'WH-01'), 5);
    await allows('a sale out of it works', () => sell(OLIVE, 5, 'WH-01'));
    eq('and empties it', await held(OLIVE, 'WH-01'), 0);
    await refuses('and the next one is refused',
      () => sell(OLIVE, 1, 'WH-01'), /has 0 in WH-01 — it cannot be taken out/);
  }

  /* ======================================= where the sale lands ====== */
  await section('What a sale leaves behind, bucket by bucket');
  {
    await seed();
    /* Every piece on one shelf, which is where the opening position puts
       them: `PLACES` in `migration/opening-balance.ts` maps the sheet's
       "Stander WH-02" column to WH-02 / Local and "GLOBAL" to WH-02 /
       Global, and no column at all to WH-02 with no shelf. */
    await stock(SIENNA, 5, 'WH-02', 'Local');
    await allows('a sale against shelf stock goes through',
      () => sell(SIENNA, 2));

    eq('it comes off the shelf that had it',
      await bucket(SIENNA, 'WH-02', 'Local'), 3);
    eq('no phantom negative appears beside it',
      await bucket(SIENNA, 'WH-02'), 0);
    eq('and the warehouse total agrees',
      await held(SIENNA, 'WH-02'), 3);

    eq('the movement itself names the shelf',
      await movementsOf(SIENNA), [['Local', 2]]);

    await refuses('four is more than the three that are left',
      () => sell(SIENNA, 4), /has only 3 in WH-02, and 4 were asked for/);
    await allows('three is not', () => sell(SIENNA, 3));
    eq('the shelf is empty, and nothing stands in for it',
      [await bucket(SIENNA, 'WH-02', 'Local'), await bucket(SIENNA, 'WH-02')],
      [0, 0]);
    await refuses('and nothing more comes out',
      () => sell(SIENNA, 1), /has 0 in WH-02 — it cannot be taken out/);
  }

  /* =============================================== Global alone ====== */
  await section('Stock held entirely on the Global shelf');
  {
    await seed();
    await stock(SIENNA, 6, 'WH-02', 'Global');
    await allows('a national order reaches the Global shelf for it',
      () => sell(SIENNA, 4));
    eq('four come off Global', await bucket(SIENNA, 'WH-02', 'Global'), 2);
    eq('Local is not invented', await bucket(SIENNA, 'WH-02', 'Local'), 0);
    eq('the no-shelf bucket stays at nothing',
      await bucket(SIENNA, 'WH-02'), 0);
    eq('one movement, on Global', await movementsOf(SIENNA), [['Global', 4]]);
  }

  /* =============================================== both shelves ====== */
  await section('Stock split between Local and Global');
  {
    await seed();
    await stock(SIENNA, 3, 'WH-02', 'Local');
    await stock(SIENNA, 4, 'WH-02', 'Global');

    /* A national order: Local is the earmarked shelf, so it goes first and
       the rest comes off Global rather than the sale being refused. */
    await allows('a sale bigger than either shelf still goes through',
      () => sell(SIENNA, 5));
    eq('Local is emptied first', await bucket(SIENNA, 'WH-02', 'Local'), 0);
    eq('and Global covers the rest',
      await bucket(SIENNA, 'WH-02', 'Global'), 2);
    eq('two left in the warehouse', await held(SIENNA, 'WH-02'), 2);
    eq('written as one movement per shelf, three then two',
      await movementsOf(SIENNA), [['Global', 2], ['Local', 3]]);

    /* A global order prefers the other shelf, which is what keeps the two
       meaningful rather than interchangeable. */
    await stock(OLIVE, 3, 'WH-02', 'Local');
    await stock(OLIVE, 3, 'WH-02', 'Global');
    await allows('a global order takes Global first',
      () => post({
        type: 'NEW_ORDER', warehouse: 'WH-02', globalOrder: ++order,
        lines: [{ item: OLIVE, quantity: 3 }],
      } as PostInput));
    eq('Global gave all three', await bucket(OLIVE, 'WH-02', 'Global'), 0);
    eq('and Local was left alone', await bucket(OLIVE, 'WH-02', 'Local'), 3);
  }

  /* ========================================= not enough, anywhere ==== */
  await section('More than WH-02 holds, counting both shelves');
  {
    await seed();
    await stock(SIENNA, 2, 'WH-02', 'Local');
    await stock(SIENNA, 3, 'WH-02', 'Global');

    await refuses('six against five is refused',
      () => sell(SIENNA, 6), /has only 5 in WH-02, and 6 were asked for/);
    eq('and neither shelf was touched',
      [await bucket(SIENNA, 'WH-02', 'Local'),
        await bucket(SIENNA, 'WH-02', 'Global')], [2, 3]);
    eq('no movement was written', await movementsOf(SIENNA), []);
  }

  /* ============================================ nothing by halves ==== */
  await section('A sale that fails takes none of its shelves with it');
  {
    await seed();
    await stock(SIENNA, 3, 'WH-02', 'Local');
    await stock(SIENNA, 3, 'WH-02', 'Global');
    await stock(OLIVE, 1, 'WH-02', 'Local');

    /* Two lines, the first comfortably available and the second not. The
       first line's shelves must not be left drawn down. */
    await refuses('the whole posting is refused for one short line',
      () => post({
        type: 'NEW_ORDER', warehouse: 'WH-02', nationalOrder: ++order,
        lines: [
          { item: SIENNA, quantity: 5 },
          { item: OLIVE, quantity: 9 },
        ],
      } as PostInput),
      /has only 1 in WH-02, and 9 were asked for/);

    eq('Sienna is untouched on both shelves',
      [await bucket(SIENNA, 'WH-02', 'Local'),
        await bucket(SIENNA, 'WH-02', 'Global')], [3, 3]);
    eq('so is Olive', await bucket(OLIVE, 'WH-02', 'Local'), 1);
    eq('and not one movement was written',
      [...await movementsOf(SIENNA), ...await movementsOf(OLIVE)], []);
  }

  /* ================================================ posted twice ===== */
  await section('The same sale pressed twice posts once');
  {
    await seed();
    await stock(SIENNA, 3, 'WH-02', 'Local');
    await stock(SIENNA, 4, 'WH-02', 'Global');

    const dto = {
      type: 'NEW_ORDER', warehouse: 'WH-02', nationalOrder: ++order,
      lines: [{ item: SIENNA, quantity: 5 }],
      opId: 'neworder:retry-108000',
    } as PostInput;

    const first = await post(dto);
    const again = await post(dto);

    eq('the first posting wrote two rows, one per shelf', first.rows, 2);
    eq('the second says it had already gone in', again.alreadyPosted, true);
    eq('and names the same two movements', again.events, first.events);
    eq('the shelves moved once', [
      await bucket(SIENNA, 'WH-02', 'Local'),
      await bucket(SIENNA, 'WH-02', 'Global'),
    ], [0, 2]);
    eq('two movements in the ledger, not four',
      (await movementsOf(SIENNA)).length, 2);
    eq('both under one operation', await operationsOf(SIENNA), 1);
  }

  /* ====================================== what the screens then say == */
  await section('What the screens read once the sale has gone through');
  {
    await seed();
    await stock(SIENNA, 3, 'WH-02', 'Local');
    await stock(SIENNA, 4, 'WH-02', 'Global');
    await sell(SIENNA, 5);

    const t = await new WarehouseDashboardService(reader).tiles();
    eq('the in-stock tile reads the two that are left', t.inStock, 2);
    eq('nothing is below zero', [t.negative, t.negativePlaces], [0, 0]);
    eq('the item reads as low, not out', [t.low, t.outOfStock], [1, 0]);

    const low = await new WarehouseDashboardService(reader).runningLow(25);
    eq('and the running-low list says two are sellable',
      low.rows.map((r: any) => [r.item, r.balance]), [[SIENNA, 2]]);

    /* The item card's own view: where the pieces are, shelf by shelf. */
    const places = (await reader.itemBalances(SIENNA))
      .filter((b) => b.balance !== 0)
      .map((b) => [b.warehouse, b.location, b.balance]);
    eq('the item card shows the two on Global and no phantom row',
      places, [['WH-02', 'Global', 2]]);
  }

  /* ============================================== two at once ======== */
  await section('Two sales at the same moment still cannot overdraw');
  {
    await seed();
    await stock(SIENNA, 2, 'WH-02', 'Local');
    await stock(SIENNA, 4, 'WH-02', 'Global');
    eq('six in WH-02 across two shelves', await held(SIENNA, 'WH-02'), 6);

    const both = await Promise.allSettled([
      sell(SIENNA, 4), sell(SIENNA, 4),
    ]);
    const ok = both.filter((r) => r.status === 'fulfilled').length;
    const no = both.filter((r) => r.status === 'rejected').length;
    eq('one went through', ok, 1);
    eq('the other was refused', no, 1);
    eq('and two are left, not minus two', await held(SIENNA, 'WH-02'), 2);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  for (const f of failures) console.log(`  - ${f}`);
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
