/**
 * The two defects that made the production backfill import 426 movements
 * instead of 56,434, and the properties that stop either recurring.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-name-resolution.test.ts
 *
 * ## Defect A — the decision table followed a hardcode, not the run
 *
 * `item-name-mapping.ts` wrote every decision into `wh_item_name_map_dev`,
 * including on a production run. `backfill-ledger.ts` reads
 * `wh_item_name_map` when the run is production. So on production the
 * decisions were written to one table and read from another: the mapping
 * command reported every name settled while the ledger saw none of them.
 *
 * What is tested is the rule both ends must share — the table follows
 * `run.source` — observed from the command itself rather than asserted about
 * its source, because the bug was invisible in every rehearsal.
 *
 * ## Defect B — the fourth disposition reached two files out of three
 *
 * `0073_apparel_classification.sql` added `CREATE_UNSKUED`.
 * `create-historical-items.ts` and `item-name-mapping.ts` were both taught
 * it; `backfill-ledger.ts` was not, so its resolver matched only
 * `CREATE_RETIRED` and every CREATE_UNSKUED name fell out as ITEM_EXCLUDED
 * with the item it named sitting in `cat_items` the whole time.
 *
 * ## And the properties a resume depends on
 *
 * Production already holds 426 committed movements. The recovery plan
 * re-runs the ledger over the same staging, so "a retry adds the missing
 * rows and duplicates nothing" is the property that makes that safe, and a
 * row whose warehouse is blank must still refuse to import — that is the
 * shape of the approved 147-unit Innercap exclusion.
 *
 * **This writes to wh_movements.** Scratch database only.
 */
import { execFileSync } from 'node:child_process';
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

const SHEET = 'name-resolution-test-sheet';
const TAB = 'Scarves Inventory';

function run(script: string, args: string[]) {
  /* `shell: true` means the shell re-splits the arguments, so anything
     holding a space — `--tabs=Scarves Inventory` — has to arrive quoted or
     it becomes two arguments and the command quietly reads nothing. */
  const quoted = args.map((a) => (a.includes(' ') ? `"${a}"` : a));
  try {
    const out = execFileSync('npx',
      ['tsx', `src/modules/warehouse/migration/${script}`, ...quoted],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true });
    return { out, code: 0 };
  } catch (e: any) {
    return { out: String(e.stdout ?? '') + String(e.stderr ?? ''), code: e.status ?? 1 };
  }
}

/**
 * The tab's header, exactly as `TX_SHAPE` names it.
 *
 * Without it the ledger takes the lowest staged row for the header and reads
 * the rest positionally, which silently eats the first row of data — so the
 * fixture stages the header the real extract always carries.
 */
function header() {
  const c: string[] = new Array(17).fill('');
  c[0] = 'Date'; c[1] = 'Item Name'; c[2] = 'Ch. Point_';
  c[3] = 'National Order #'; c[4] = 'Ch. Point Global';
  c[5] = 'Global Order #'; c[6] = 'Patch Nu.'; c[8] = 'Stock In';
  c[9] = 'Stock Out'; c[10] = 'Warehouse'; c[11] = 'Location';
  c[12] = 'Tr. Kind'; c[14] = 'Data Entry By'; c[16] = 'NOTES';
  return c;
}

/** A ledger row in the column order `tabs.ts` defines. */
function row(date: string, item: string, inQty: string, outQty: string,
  wh: string, loc: string, kind = 'Receiving') {
  const c: string[] = new Array(17).fill('');
  c[0] = date; c[1] = item; c[8] = inQty; c[9] = outQty;
  c[10] = wh; c[11] = loc; c[12] = kind; c[14] = 'Probe Clerk';
  return c;
}

async function main() {
  const db = (await one<any>('SELECT current_database() AS n'))!.n;
  console.log(`\nwarehouse-name-resolution   database ${db}`);

  /* ------------------------------------------------------- fixture ---- */
  await query(`DELETE FROM wh_movements WHERE source_spreadsheet_id = $1`, [SHEET]);
  await query(`DELETE FROM wh_import_quarantine WHERE run_id IN
                 (SELECT id FROM wh_import_runs WHERE spreadsheet_id = $1)`, [SHEET]);
  await query(`DELETE FROM wh_import_rows WHERE run_id IN
                 (SELECT id FROM wh_import_runs WHERE spreadsheet_id = $1)`, [SHEET]);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = $1`, [SHEET]);
  await query(`DELETE FROM wh_item_name_map     WHERE legacy_name LIKE 'Probe %'`);
  await query(`DELETE FROM wh_item_name_map_dev WHERE legacy_name LIKE 'Probe %'`);
  await query(`DELETE FROM wh_ledger_name_decisions WHERE ledger_name LIKE 'Probe %'`);
  await query(`DELETE FROM cat_items WHERE legacy_item_name LIKE 'Probe %'`);
  await query(`DELETE FROM cat_sku_counters WHERE sku_code = '901'`);
  await query(`DELETE FROM cat_categories WHERE sku_code = '901'`);

  await query(`DELETE FROM cat_materials WHERE name = 'NameResProbe'`);

  /*
   * This fixture builds its own material and category rather than borrowing
   * one, and neither half of that is optional.
   *
   * Borrowing a category made this file pass only when another suite had run
   * first, and borrowing the seeded `Apparel` material is no better: four
   * suites that sort ahead of this one — item-aliases, item-create,
   * item-master, ledger-write — TRUNCATE or empty `cat_materials` outright,
   * so by the time this runs nothing seeded is guaranteed to be left.
   *
   * The code cannot be a constant either. `cat_materials.code` is capped at
   * 1..9 by design, 8 and 9 are already claimed by warehouse-qc and
   * warehouse-backfill, and which of the rest exist depends on whichever
   * suite ran last. So: take the lowest code nobody is using, and fall back
   * to an existing material only if all nine are somehow spoken for.
   */
  const free = await one<any>(
    `SELECT g AS code FROM generate_series(1, 9) g
      WHERE NOT EXISTS (SELECT 1 FROM cat_materials m WHERE m.code = g)
      ORDER BY g LIMIT 1`);
  const materialId = free
    ? (await one<any>(
      `INSERT INTO cat_materials (code, name) VALUES ($1, 'NameResProbe')
       RETURNING id`, [free.code]))!.id
    : (await one<any>(`SELECT id FROM cat_materials ORDER BY code LIMIT 1`))!.id;

  const cat = (await one<any>(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     VALUES ($1, 'NameResProbe', '901')
     RETURNING id, sku_code, material_id`, [materialId]))!;

  /* The item a CREATE_UNSKUED decision names: real, live, and with no SKU —
     which is the whole reason the SKU join cannot find it. */
  const unskued = (await one<any>(
    `INSERT INTO cat_items (name, material_id, category_id, legacy_item_name)
     VALUES ('Probe Unskued Item', $1, $2, 'Probe Unskued Item')
     RETURNING id`, [cat.material_id, cat.id]))!.id;
  /* And one for CREATE_RETIRED, to prove the branch that already worked
     still does. */
  const retired = (await one<any>(
    `INSERT INTO cat_items (name, material_id, category_id, sku, legacy_item_name)
     VALUES ('Probe Retired Item', $1, $2, 'WLS-900777', 'Probe Retired Item')
     RETURNING id`, [cat.material_id, cat.id]))!.id;

  await query(
    `INSERT INTO wh_ledger_name_decisions
       (ledger_name, decision, create_sku_code, source_tab, note)
     VALUES ('Probe Unskued Item', 'CREATE_UNSKUED', $1, $2, 'test fixture'),
            ('Probe Retired Item', 'CREATE_RETIRED', $1, $2, 'test fixture')`,
    [cat.sku_code, TAB]);

  const wh = (await one<any>(`SELECT code FROM wh_warehouses WHERE code='WH-02'`))!.code;
  const loc = (await one<any>(
    `SELECT l.name FROM wh_locations l JOIN wh_warehouses w ON w.id=l.warehouse_id
      WHERE w.code = $1 LIMIT 1`, [wh]))!.name;

  /* ============================================================ A ===== */
  section('A. The decision table follows the run, not a hardcode');

  for (const [source, expected, other] of [
    ['test', 'wh_item_name_map_dev', 'wh_item_name_map'],
    ['production', 'wh_item_name_map', 'wh_item_name_map_dev'],
  ] as const) {
    const r = (await one<any>(
      `INSERT INTO wh_import_runs (source, spreadsheet_id)
       VALUES ($1, $2) RETURNING id`, [source, SHEET]))!.id;
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,$2,1,$3::jsonb), ($1,$2,2,$4::jsonb)`,
      [r, TAB, JSON.stringify(header()),
        JSON.stringify(row('01 Mar 2026', 'Probe Unskued Item', '5', '', wh, loc))]);

    const { out } = run('item-name-mapping.ts', [`--run=${r}`]);
    check(`a ${source} run reports it will use ${expected}`,
      new RegExp(`decisions\\s+${expected}\\b`).test(out),
      out.split('\n').filter((l) => l.includes('decisions')).join(' | ').slice(0, 160));
    check(`a ${source} run does not name ${other}`,
      !new RegExp(`decisions\\s+${other}\\b`).test(out));

    await query(`DELETE FROM wh_import_rows WHERE run_id = $1`, [r]);
    await query(`DELETE FROM wh_import_runs WHERE id = $1`, [r]);
  }

  /* The real table must still be empty: nothing above was --apply-confirmed,
     and a report may never write. */
  eq('a report writes no decision anywhere',
    [(await one<any>(`SELECT count(*)::int n FROM wh_item_name_map
                       WHERE legacy_name LIKE 'Probe %'`))!.n,
      (await one<any>(`SELECT count(*)::int n FROM wh_item_name_map_dev
                        WHERE legacy_name LIKE 'Probe %'`))!.n], [0, 0]);

  /* ============================================================ B ===== */
  section('B. CREATE_UNSKUED resolves to the item it names');

  const prod = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ('production', $1) RETURNING id`, [SHEET]))!.id;

  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1,$2,1,$6::jsonb), ($1,$2,2,$3::jsonb), ($1,$2,3,$4::jsonb),
            ($1,$2,4,$5::jsonb)`,
    [prod, TAB,
      JSON.stringify(row('01 Mar 2026', 'Probe Unskued Item', '5', '', wh, loc)),
      JSON.stringify(row('02 Mar 2026', 'Probe Retired Item', '3', '', wh, loc)),
      /* The 147-unit Innercap shape: a name that resolves, moving stock,
         with both warehouse columns blank. */
      JSON.stringify(row('03 Mar 2026', 'Probe Unskued Item', '', '147', '', '', 'Transfer')),
      JSON.stringify(header())]);

  const first = run('backfill-ledger.ts',
    [`--run=${prod}`, `--tabs=${TAB}`, '--apply']);
  check('the ledger ran', first.code === 0, first.out.slice(-400));

  const posted = await query<any>(
    `SELECT m.source_row, m.item_id FROM wh_movements m
      WHERE m.source_spreadsheet_id = $1 ORDER BY m.source_row`, [SHEET]);
  eq('both identifiable rows imported, the blank-warehouse one did not',
    posted.map((p: any) => Number(p.source_row)), [2, 3]);
  eq('the CREATE_UNSKUED row resolved to its catalogue item',
    posted.find((p: any) => Number(p.source_row) === 2)?.item_id, unskued);
  eq('the CREATE_RETIRED row still resolves',
    posted.find((p: any) => Number(p.source_row) === 3)?.item_id, retired);

  check('no row was filed as ITEM_EXCLUDED',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND reason = 'ITEM_EXCLUDED'`, [prod]))!.n === 0);

  /* ============================================================ C ===== */
  section('C. The properties a resume depends on');

  const blank = await one<any>(
    `SELECT reason FROM wh_import_quarantine
      WHERE run_id = $1 AND source_row = 4`, [prod]);
  eq('the blank-warehouse transfer is quarantined, not imported',
    blank?.reason, 'NO_WAREHOUSE');
  eq('and its evidence is kept',
    (await one<any>(
      `SELECT (cells->>9) AS out_qty FROM wh_import_quarantine
        WHERE run_id = $1 AND source_row = 4`, [prod]))!.out_qty, '147');

  const before = (await one<any>(
    `SELECT count(*)::int n FROM wh_movements WHERE source_spreadsheet_id=$1`,
    [SHEET]))!.n;
  const second = run('backfill-ledger.ts',
    [`--run=${prod}`, `--tabs=${TAB}`, '--apply']);
  check('a second run succeeds', second.code === 0, second.out.slice(-300));
  eq('and duplicates nothing',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_movements WHERE source_spreadsheet_id=$1`,
      [SHEET]))!.n, before);

  /* The projection must equal the ledger it was rebuilt from, item by item —
     the same check the migration's own reconcile makes, in miniature. */
  const drift = await query<any>(
    `SELECT b.item_id,
            b.qty AS projected,
            l.net AS ledger
       FROM wh_balances b
       JOIN (SELECT item_id, SUM(qty_in) - SUM(qty_out) AS net
               FROM wh_movements WHERE source_spreadsheet_id = $1
              GROUP BY item_id) l ON l.item_id = b.item_id
      WHERE b.qty <> l.net`, [SHEET]);
  eq('every rebuilt balance equals its ledger', drift.length, 0);
  eq('and the ledger holds exactly the stock the two good rows moved',
    (await one<any>(
      `SELECT (SUM(qty_in) - SUM(qty_out))::int AS net FROM wh_movements
        WHERE source_spreadsheet_id = $1`, [SHEET]))!.net, 8);

  /* ------------------------------------------------------- teardown --- */
  await query(`DELETE FROM wh_movements WHERE source_spreadsheet_id = $1`, [SHEET]);
  await query(`DELETE FROM wh_import_quarantine WHERE run_id IN
                 (SELECT id FROM wh_import_runs WHERE spreadsheet_id = $1)`, [SHEET]);
  await query(`DELETE FROM wh_import_rows WHERE run_id IN
                 (SELECT id FROM wh_import_runs WHERE spreadsheet_id = $1)`, [SHEET]);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = $1`, [SHEET]);
  await query(`DELETE FROM wh_item_name_map     WHERE legacy_name LIKE 'Probe %'`);
  await query(`DELETE FROM wh_item_name_map_dev WHERE legacy_name LIKE 'Probe %'`);
  await query(`DELETE FROM wh_ledger_name_decisions WHERE ledger_name LIKE 'Probe %'`);
  /* Deleting the movements leaves the probe items with a zero `wh_balances`
     row, and that row's foreign key is what refuses the `cat_items` delete. */
  await query(`DELETE FROM wh_balances WHERE item_id IN
                 (SELECT id FROM cat_items WHERE legacy_item_name LIKE 'Probe %')`);
  await query(`DELETE FROM cat_items WHERE legacy_item_name LIKE 'Probe %'`);
  await query(`DELETE FROM cat_sku_counters WHERE sku_code = '901'`);
  await query(`DELETE FROM cat_categories WHERE sku_code = '901'`);
  await query(`DELETE FROM cat_materials WHERE name = 'NameResProbe'`);
  await query(`SELECT wh_rebuild_balances()`);

  /* ----------------------------------------------------------- end ---- */
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  - ${f}`);
  }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
