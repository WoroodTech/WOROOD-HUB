/**
 * The opening balance, and the rule that history must never touch it.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-opening-balance.test.ts
 *
 * Three things are proved here, and each of them fails silently in
 * production if it breaks -- which is why they are tested rather than
 * reviewed.
 *
 *   1. A movement marked `affects_balance = false` changes no stock, by
 *      either route into `wh_balances`: the insert trigger and the rebuild.
 *      Both, because they are two implementations of one rule and the whole
 *      design rests on them agreeing.
 *
 *   2. Re-running an import cannot post the same ledger row twice, even
 *      after the sheet has shifted that row to a different number -- and a
 *      row the ledger genuinely repeats still posts twice, because it is two
 *      movements.
 *
 *   3. Fabric availability counts the agreed opening balance plus what has
 *      arrived since, and does not count the backfilled cartons, whose
 *      fabric is already inside that opening figure.
 *
 * **This writes to the ledger, balance, catalogue and roll tables.** Scratch
 * database only -- the production guard will not save you here, because
 * these are plain inserts rather than a migration script.
 */
import { query, one, tx, closeDb } from '../src/common/db';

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

const SHEET = 'test-workbook';
const TAB = 'Scarves Inventory';

let itemId = '', item2Id = '', whId = '', locId = '', fabricId = '', fabric2Id = '';

/** Stock for one item at one place, or 0 where there is no balance row. */
async function stock(item = itemId): Promise<number> {
  const r = await one<any>(
    `SELECT COALESCE(SUM(qty), 0) AS q FROM wh_balances WHERE item_id = $1`,
    [item]);
  return Number(r?.q ?? 0);
}

/**
 * A movement, as the importer posts one.
 *
 * `cells` is the staged row, so the content key is computed by the same
 * function the migration and the importer use rather than spelled out again
 * here -- a test that computes the key its own way proves only that it
 * agrees with itself.
 */
async function post(opts: {
  cells: (string | null)[]; row: number; affects?: boolean;
  item?: string; seq?: number;
}) {
  const r = await one<any>(
    `INSERT INTO wh_movements
       (item_id, warehouse_id, location_id, kind, qty_in, qty_out,
        business_date, source_spreadsheet_id, source_tab, source_row,
        affects_balance, source_content_key, source_content_seq)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
             wh_scarves_content_key($12::jsonb), $13)
     RETURNING id`,
    [opts.item ?? itemId, whId, locId, 'Transfer',
      Number(opts.cells[8] ?? 0), Number(opts.cells[9] ?? 0),
      '2026-12-05', SHEET, TAB, opts.row,
      opts.affects ?? true, JSON.stringify(opts.cells), opts.seq ?? 1]);
  return r.id as string;
}

/** The staged shape of a Scarves row: 17 columns, the ones that matter set. */
function cells(o: {
  date?: string; item?: string; order?: string; patch?: string;
  in?: string; out?: string; wh?: string; loc?: string; kind?: string;
  by?: string; notes?: string; chPoint?: string; balance?: string;
}): string[] {
  const c = new Array(17).fill('');
  c[0] = o.date ?? '12/5/2026';
  c[1] = o.item ?? 'Test Item';
  c[2] = o.chPoint ?? '';      // derived -- never part of identity
  c[3] = o.order ?? '';
  c[6] = o.patch ?? '';
  c[8] = o.in ?? '';
  c[9] = o.out ?? '';
  c[10] = o.wh ?? 'WH-02';
  c[11] = o.loc ?? 'Local';
  c[12] = o.kind ?? 'Transfer';
  c[13] = o.balance ?? '';     // the sheet's formula -- never part of identity
  c[14] = o.by ?? 'Tester';
  c[16] = o.notes ?? '';
  return c;
}

async function fixtures() {
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_roll_balances`);
  await query(`DELETE FROM wh_rolls`);

  whId = (await one<any>(`SELECT id FROM wh_warehouses WHERE code = 'WH-02'`))!.id;
  locId = (await one<any>(
    `SELECT id FROM wh_locations WHERE warehouse_id = $1 AND name = 'Local'`,
    [whId]))!.id;

  const material = (await one<any>(`SELECT id FROM cat_materials LIMIT 1`))!.id;
  const category = (await one<any>(`SELECT id FROM cat_categories LIMIT 1`))!.id;
  const mkItem = async (name: string) => (await one<any>(
    `INSERT INTO cat_items (name, material_id, category_id)
     VALUES ($1,$2,$3) RETURNING id`, [name, material, category]))!.id as string;
  itemId = await mkItem(`OB test item ${Date.now()}`);
  item2Id = await mkItem(`OB test item b ${Date.now()}`);

  const mkFabric = async (code: string) => (await one<any>(
    `INSERT INTO wh_roll_catalogue (code, name, group_name)
     VALUES ($1,$2,'Plain Bamboo')
     ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`, [code, `Fabric ${code}`]))!.id as string;
  fabricId = await mkFabric('OBTEST1');
  fabric2Id = await mkFabric('OBTEST2');
}

async function run() {
  await fixtures();

  /* ===================================================================== */
  section('A. the projection trigger reads the flag');

  await post({ cells: cells({ in: '10' }), row: 100 });
  eq('a movement affects stock by default', await stock(), 10);

  await post({ cells: cells({ in: '7', notes: 'history' }), row: 101, affects: false });
  eq('a movement marked false adds nothing', await stock(), 10);

  await post({ cells: cells({ out: '4', notes: 'history out' }), row: 102, affects: false });
  eq('and deducts nothing either', await stock(), 10);

  /*
   * The default is the safety property, so it is worth proving rather than
   * assuming: code written later that never mentions the column must still
   * move stock.
   */
  const defaulted = await one<any>(
    `INSERT INTO wh_movements
       (item_id, warehouse_id, location_id, kind, qty_in, business_date)
     VALUES ($1,$2,$3,'Receiving',5,'2026-12-06')
     RETURNING affects_balance`, [itemId, whId, locId]);
  eq('a movement that never mentions the column defaults to true',
    defaulted.affects_balance, true);
  eq('and it moved the stock', await stock(), 15);

  /* ===================================================================== */
  section('B. the rebuild reads the flag, and agrees with the trigger');

  const beforeRebuild = await stock();
  await query(`SELECT wh_rebuild_balances()`);
  eq('rebuilding reproduces exactly what the trigger built',
    await stock(), beforeRebuild);

  /*
   * The invariant the whole design rests on: history cannot move stock
   * however much of it there is. 50 rows, in and out, none of it counted.
   */
  const snapshot = async () => (await query<any>(
    `SELECT item_id::text, warehouse_id::text, location_key::text, qty
       FROM wh_balances ORDER BY 1,2,3`));
  const before = await snapshot();
  for (let i = 0; i < 50; i++) {
    await post({
      cells: cells({ in: String(i + 1), notes: `bulk ${i}` }),
      row: 1000 + i, affects: false,
    });
  }
  eq('50 historical movements changed no balance',
    JSON.stringify(await snapshot()), JSON.stringify(before));
  await query(`SELECT wh_rebuild_balances()`);
  eq('and a rebuild after them is still identical',
    JSON.stringify(await snapshot()), JSON.stringify(before));

  /* ===================================================================== */
  section('C. the flag cannot be changed without rebuilding');

  const victim = await one<any>(
    `SELECT id FROM wh_movements WHERE affects_balance = false LIMIT 1`);
  await refuses('flipping the flag is refused',
    () => query(`UPDATE wh_movements SET affects_balance = true WHERE id = $1`,
      [victim.id]),
    /cannot be changed here/);

  await refuses('and in the other direction too',
    () => query(
      `UPDATE wh_movements SET affects_balance = false
        WHERE affects_balance = true AND source_row = 100`),
    /cannot be changed here/);

  /* The escape hatch exists, is explicit, and is scoped to the transaction. */
  await tx(async (c) => {
    await c.query(`SET LOCAL wh.rebalancing = 'on'`);
    await c.query(
      `UPDATE wh_movements SET affects_balance = true WHERE id = $1`,
      [victim.id]);
    await c.query(`SELECT wh_rebuild_balances()`);
  });
  check('with wh.rebalancing on it is allowed and the stock moves',
    await stock() !== beforeRebuild,
    `stock is ${await stock()}, was ${beforeRebuild}`);

  /* Put it back so the later sections start from a known figure. */
  await tx(async (c) => {
    await c.query(`SET LOCAL wh.rebalancing = 'on'`);
    await c.query(
      `UPDATE wh_movements SET affects_balance = false WHERE id = $1`,
      [victim.id]);
    await c.query(`SELECT wh_rebuild_balances()`);
  });
  eq('and putting it back restores the figure', await stock(), beforeRebuild);

  /* ===================================================================== */
  section('D. importing the same row twice');

  const sameRow = cells({ item: 'Idempotent Item', order: '#5001', in: '3' });

  await post({ cells: sameRow, row: 2000 });
  const stockAfterFirst = await stock();

  /*
   * The second attempt is the same ledger row, but the sheet has since
   * shifted it down two places and recomputed the two derived columns. On
   * the old row-number index this was a *different* row and would have
   * posted again; on the content index it is the same movement.
   */
  const movedAndRecomputed = cells({
    item: 'Idempotent Item', order: '#5001', in: '3',
    chPoint: '14', balance: '902',
  });
  await refuses('the same row at a different number is refused',
    () => post({ cells: movedAndRecomputed, row: 2002 }),
    /duplicate key|wh_movements_content_idx/);
  eq('and the stock did not move', await stock(), stockAfterFirst);

  /*
   * A ledger that genuinely repeats a row is not a duplicate. 15 such pairs
   * exist in the December window -- identical in every column the sheet
   * holds, because two units went out separately. They are two movements and
   * the sequence number is what keeps them apart.
   */
  await post({ cells: sameRow, row: 2003, seq: 2 });
  eq('a genuine repeat posts as the second occurrence',
    await stock(), stockAfterFirst + 3);
  await refuses('but that second occurrence is itself not repeatable',
    () => post({ cells: sameRow, row: 2009, seq: 2 }),
    /duplicate key|wh_movements_content_idx/);

  /*
   * The whole-import property, which is what "running it twice is safe"
   * actually means: replay every row posted so far and count what lands.
   */
  const rows = await query<any>(
    `SELECT source_content_key, source_content_seq, source_row
       FROM wh_movements
      WHERE source_content_key IS NOT NULL AND source_spreadsheet_id = $1`,
    [SHEET]);
  const countBefore = Number((await one<any>(
    `SELECT count(*) AS n FROM wh_movements`))!.n);
  let inserted = 0, skipped = 0;
  for (const r of rows) {
    const done = await one<any>(
      `INSERT INTO wh_movements
         (item_id, warehouse_id, location_id, kind, qty_in, business_date,
          source_spreadsheet_id, source_tab, source_row,
          source_content_key, source_content_seq)
       VALUES ($1,$2,$3,'Transfer',1,'2026-12-05',$4,$5,$6,$7,$8)
       -- The index is partial, so the predicate has to be repeated here for
       -- PostgreSQL to infer it. Without the WHERE the statement fails with
       -- "no unique or exclusion constraint matching the ON CONFLICT
       -- specification", which is the importer's contract with this index.
       ON CONFLICT (source_spreadsheet_id, source_tab,
                    source_content_key, source_content_seq)
         WHERE source_content_key IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [itemId, whId, locId, SHEET, TAB, r.source_row + 10_000,
        r.source_content_key, r.source_content_seq]);
    if (done) inserted++; else skipped++;
  }
  eq('re-importing every row inserts nothing', inserted, 0);
  eq('every row was recognised as already present', skipped, rows.length);
  eq('and the movement count is unchanged',
    Number((await one<any>(`SELECT count(*) AS n FROM wh_movements`))!.n),
    countBefore);

  /* ===================================================================== */
  section('E. fabric availability');

  await query(
    `INSERT INTO wh_roll_balances (catalogue_id, metres, as_of, source)
     VALUES ($1, 399.10, DATE '2026-12-08', 'Rolls Summury A-D'),
            ($2, 0, DATE '2026-12-08', 'Rolls Summury A-D')`,
    [fabricId, fabric2Id]);

  const available = async (id: string) => Number((await one<any>(
    `SELECT metres FROM wh_roll_availability WHERE catalogue_id = $1`,
    [id]))!.metres);

  eq('availability starts at the agreed opening figure',
    await available(fabricId), 399.1);

  /*
   * A backfilled carton: its fabric is already inside the opening figure.
   *
   * `affects_balance` is not set here and cannot be — it is generated from
   * `legacy_source_row`, which is what makes the rule hold for rolls
   * imported after the migration rather than only for the ones that existed
   * when it ran. Carrying a legacy row number is what makes this carton
   * history, and the column simply says so.
   */
  await query(
    `INSERT INTO wh_rolls
       (roll_no, catalogue_id, ctn, metres, metres_issued, status,
        legacy_source_row)
     VALUES ('OB-LEGACY-1', $1, 'CTN-9', 120, 0, 'In stock', 900)`,
    [fabricId]);
  eq('a backfilled carton does not add to it', await available(fabricId), 399.1);

  /* A roll received after the opening balance was struck does count. */
  await query(
    `INSERT INTO wh_rolls
       (roll_no, catalogue_id, ctn, metres, metres_issued, status)
     VALUES ('OB-NEW-1', $1, 'CTN-10', 50, 0, 'In stock')`,
    [fabricId]);
  eq('a roll received since does add to it', await available(fabricId), 449.1);

  /* Drawing fabric off that roll reduces availability by what was taken. */
  await query(
    `UPDATE wh_rolls SET metres_issued = 20 WHERE roll_no = 'OB-NEW-1'`);
  eq('issuing metres reduces it', await available(fabricId), 429.1);

  /* Handing the roll over takes it out of the store entirely. */
  await query(
    `UPDATE wh_rolls SET status = 'Handed over' WHERE roll_no = 'OB-NEW-1'`);
  eq('handing the roll over removes its remainder',
    await available(fabricId), 399.1);

  eq('a fabric with no opening stock and no rolls reads zero',
    await available(fabric2Id), 0);

  /*
   * The carton is still there. That is the entire point of this design over
   * collapsing the rolls into 80 pool records: the opening figure is agreed
   * at fabric level without losing which carton the fabric is in.
   */
  const carton = await one<any>(
    `SELECT ctn, metres FROM wh_rolls WHERE roll_no = 'OB-LEGACY-1'`);
  eq('and the backfilled carton kept its identity',
    [carton.ctn, Number(carton.metres)], ['CTN-9', 120]);

  /*
   * Fabric with no catalogue entry still counts towards the total.
   *
   * The transform can produce a roll whose name matches nothing in the
   * catalogue. Before this view existed such a roll was simply part of
   * `SUM(metres - metres_issued)`, and a view that reported per-fabric rows
   * only would have dropped it from the planning screen's total without
   * saying so.
   */
  const totalMetres = async () => Number((await one<any>(
    `SELECT COALESCE(SUM(metres), 0) AS m FROM wh_roll_availability`))!.m);
  const totalBefore = await totalMetres();
  await query(
    `INSERT INTO wh_rolls (roll_no, metres, metres_issued, status)
     VALUES ('OB-NOCAT-1', 300, 0, 'In stock')`);
  eq('an uncatalogued roll is still counted in the total',
    await totalMetres(), totalBefore + 300);
  const bucket = await one<any>(
    `SELECT metres FROM wh_roll_availability WHERE catalogue_id IS NULL`);
  eq('and it is visible as its own row rather than absorbed',
    Number(bucket.metres), 300);

  /* ===================================================================== */
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { failures.forEach((f) => console.log(`  - ${f}`)); process.exitCode = 1; }
}

run().catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => closeDb());
