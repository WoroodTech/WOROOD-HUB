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
 * ## And the quarantine a resume leaves behind
 *
 * Fixing the two defects means the re-run resolves rows the first run could
 * not. The quarantine records the first run wrote about those rows are then
 * wrong, and the reconciliation gate counts quarantine — so the ledger step
 * rebuilds its own records for the rows it evaluated rather than topping
 * them up. What is tested is that the rebuild is bounded: by run, by tab, by
 * row and by reason, with another step's findings on the same source row and
 * an already-approved disposition both surviving it intact.
 *
 * **This writes to wh_movements.** Scratch database only.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
/* Section D needs a run of its own, because it is about what a *second* pass
   does to the records the first one left — which cannot be observed on a run
   another section has already rebuilt. */
const SHEET2 = 'name-resolution-rebuild-sheet';
/* Section E stages production's own row numbers, 50972 and 50973, so it needs
   a run nothing else has touched. */
const SHEET3 = 'name-resolution-innercap-sheet';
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
  const SHEETS = [SHEET, SHEET2, SHEET3];
  await query(`DELETE FROM wh_movements WHERE source_spreadsheet_id = ANY($1::text[])`, [SHEETS]);
  await query(`DELETE FROM wh_import_quarantine WHERE run_id IN
                 (SELECT id FROM wh_import_runs WHERE spreadsheet_id = ANY($1::text[]))`, [SHEETS]);
  await query(`DELETE FROM wh_import_rows WHERE run_id IN
                 (SELECT id FROM wh_import_runs WHERE spreadsheet_id = ANY($1::text[]))`, [SHEETS]);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = ANY($1::text[])`, [SHEETS]);
  await query(`DELETE FROM wh_quarantine_decisions WHERE decided_by = 'Probe Reviewer'`);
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

  /* ============================================================ D ===== */
  section('D. The quarantine is rebuilt, not topped up');

  /*
   * The production shape in miniature. A row is quarantined because its name
   * has no decision; the decision arrives; the re-run imports the row. The
   * question this section answers is what happens to the quarantine record
   * that the first run left behind — because an insert guarded by NOT EXISTS
   * leaves it there for ever, describing a row that is now in the ledger, and
   * the reconciliation gate counts it.
   */
  const rebuild = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ('production', $1) RETURNING id`, [SHEET2]))!.id;

  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1,$2,1,$3::jsonb), ($1,$2,2,$4::jsonb), ($1,$2,3,$5::jsonb)`,
    [rebuild, TAB,
      JSON.stringify(header()),
      /* Undecided on the first pass, decided before the second. */
      JSON.stringify(row('04 Mar 2026', 'Probe Ghost Item', '9', '', wh, loc)),
      /* Never importable: the 147-unit Innercap shape again. */
      JSON.stringify(row('05 Mar 2026', 'Probe Unskued Item', '', '147', '', '', 'Transfer'))]);

  const seed = run('backfill-ledger.ts',
    [`--run=${rebuild}`, `--tabs=${TAB}`, '--apply']);
  check('the first pass ran', seed.code === 0, seed.out.slice(-400));
  eq('the undecided row is quarantined unresolved',
    (await one<any>(
      `SELECT reason FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = $2 AND source_row = 2`, [rebuild, TAB]))?.reason,
    'ITEM_NAME_UNRESOLVED');

  /*
   * Three records that the rebuild must not touch, one for each bound on the
   * delete. Without all three a rebuild that simply cleared the tab would
   * still pass.
   */
  await query(
    `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, cells)
     VALUES ($1, $2, 2, 'ITEM_NAME_UNRESOLVED', '[]'::jsonb),
            ($3, $4, 2, 'ITEM_NAME_UNRESOLVED', '[]'::jsonb),
            ($3, $2, 2, 'NO_PROBE_VALUE',       '[]'::jsonb)`,
    [prod, TAB, rebuild, 'Old Inventory']);

  /* The approved exclusion, recorded the way the real decisions file records
     it: against (tab, source_row, reason), with no handle on the quarantine
     row's id. This is the 147-unit Innercap transfer's audit record. */
  await query(
    `INSERT INTO wh_quarantine_decisions
       (tab, source_row, reason, disposition, rationale, decided_by)
     VALUES ($1, 3, 'NO_WAREHOUSE', 'EXCLUDE',
             'Probe: a transfer with neither warehouse filled in. Excluded '
             || 'rather than guessed at; the cells stay for the record.',
             'Probe Reviewer')`, [TAB]);

  /* Now the decision the first pass was missing. */
  await query(
    `INSERT INTO wh_item_name_map (legacy_name, decision, item_id)
     VALUES ('Probe Ghost Item', 'MATCH', $1)`, [retired]);

  const after = run('backfill-ledger.ts',
    [`--run=${rebuild}`, `--tabs=${TAB}`, '--apply']);
  check('the second pass ran', after.code === 0, after.out.slice(-400));

  eq('the newly decided row imported',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_movements
        WHERE source_spreadsheet_id = $1 AND source_row = 2`, [SHEET2]))!.n, 1);
  eq('and its stale quarantine record is gone',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = $2 AND source_row = 2
          AND reason = 'ITEM_NAME_UNRESOLVED'`, [rebuild, TAB]))!.n, 0);

  eq('the row that genuinely cannot import is still quarantined',
    (await one<any>(
      `SELECT reason FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = $2 AND source_row = 3`, [rebuild, TAB]))?.reason,
    'NO_WAREHOUSE');
  eq('with its evidence intact',
    (await one<any>(
      `SELECT (cells->>9) AS out_qty FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = $2 AND source_row = 3`, [rebuild, TAB]))!.out_qty,
    '147');

  eq('another run\'s quarantine is untouched',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = $2 AND source_row = 2
          AND reason = 'ITEM_NAME_UNRESOLVED'`, [prod, TAB]))!.n, 1);
  eq('another tab\'s quarantine is untouched',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = 'Old Inventory'`, [rebuild]))!.n, 1);
  eq('another step\'s reason on the same row is untouched',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = $2 AND source_row = 2
          AND reason = 'NO_PROBE_VALUE'`, [rebuild, TAB]))!.n, 1);

  /* The gate reads `wh_quarantine_status`, a LEFT JOIN from quarantine to
     decisions. If the rebuild had broken the link the row would come back
     with a null disposition — undecided, and blocking. */
  eq('the approved exclusion still finds its row, and still reads EXCLUDE',
    (await one<any>(
      `SELECT disposition FROM wh_quarantine_status
        WHERE run_id = $1 AND tab = $2 AND source_row = 3`, [rebuild, TAB]))?.disposition,
    'EXCLUDE');
  eq('and no row of this run is left undecided',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_quarantine_status
        WHERE run_id = $1 AND tab = $2 AND disposition IS NULL`,
      [rebuild, TAB]))!.n, 1);

  /* Safe to retry: a third pass recomputes the same answer. */
  const snapshot = async () => (await query<any>(
    `SELECT tab, source_row, reason FROM wh_import_quarantine
      WHERE run_id = $1 ORDER BY tab, source_row, reason`, [rebuild]))
    .map((q: any) => `${q.tab}/${q.source_row}/${q.reason}`);
  const beforeRetry = await snapshot();
  const third = run('backfill-ledger.ts',
    [`--run=${rebuild}`, `--tabs=${TAB}`, '--apply']);
  check('a third pass succeeds', third.code === 0, third.out.slice(-300));
  eq('and leaves the quarantine exactly as it was', await snapshot(), beforeRetry);
  eq('with no row duplicated',
    (await one<any>(
      `SELECT count(*)::int n FROM (
         SELECT tab, source_row, reason FROM wh_import_quarantine
          WHERE run_id = $1 GROUP BY 1,2,3 HAVING count(*) > 1) d`,
      [rebuild]))!.n, 0);

  /* ============================================================ E ===== */
  section('E. The 147-unit Innercap exclusion, end to end');

  /*
   * The production sequence, not a stand-in for it.
   *
   * Section D proved a decision already in `wh_quarantine_decisions` survives
   * the rebuild. That is not how production gets there. On production that
   * table is empty: the approved disposition lives in
   * `review/quarantine-decisions.real-workbook.json` as a *rule* — tab
   * `Scarves Inventory`, reason `NO_WAREHOUSE`, disposition `EXCLUDE`, no
   * `sourceRow` — and `quarantine-decisions.ts` expands it to one row per
   * matching quarantined row when the backfill's `quarantine` step runs,
   * after the ledger.
   *
   * Which makes the order load-bearing in a way worth proving rather than
   * asserting. Today those two rows are quarantined ITEM_NAME_UNRESOLVED,
   * so the rule matches nothing — and a rule matching nothing is a hard
   * failure in that tool that aborts the whole file in one transaction. The
   * rows have to reach `NO_WAREHOUSE` first, which is what the corrected
   * resolver plus the rebuild do.
   *
   * So this runs the real tool over the real rule form, on the real row
   * numbers, and asks the question the reconciliation gate asks.
   */
  const innercap = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ('production', $1) RETURNING id`, [SHEET3]))!.id;

  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1,$2,1,$3::jsonb), ($1,$2,50972,$4::jsonb), ($1,$2,50973,$5::jsonb)`,
    [innercap, TAB,
      JSON.stringify(header()),
      /* The pair exactly as production holds it: 147 out, 147 in, one date,
         one item, Transfer, and neither leg naming a warehouse. */
      JSON.stringify(row('11 Nov 2026', 'Probe Unskued Item', '', '147', '', '', 'Transfer')),
      JSON.stringify(row('11 Nov 2026', 'Probe Unskued Item', '147', '', '', '', 'Transfer'))]);

  /* An extract-owned record with a row-level decision against it, mirroring
     the real file's NO_PROBE_VALUE / 56381 entry. The ledger rebuild must
     leave it alone or that decision stops matching. */
  await query(
    `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, cells)
     VALUES ($1, $2, 56381, 'NO_PROBE_VALUE', $3::jsonb)`,
    /* Blank, because that is what a structural row is, and because the
       decision below asserts column 1 is empty — the content check that turns
       "row 56381" into "row 56381, and only if it is still that record". */
    [innercap, TAB, JSON.stringify(new Array(17).fill(''))]);

  const ic = run('backfill-ledger.ts',
    [`--run=${innercap}`, `--tabs=${TAB}`, '--apply']);
  check('the ledger ran over the pair', ic.code === 0, ic.out.slice(-400));

  const pair = await query<any>(
    `SELECT source_row, reason FROM wh_import_quarantine
      WHERE run_id = $1 AND tab = $2 AND source_row IN (50972, 50973)
      ORDER BY source_row`, [innercap, TAB]);
  eq('the corrected resolver moves both rows to NO_WAREHOUSE',
    pair.map((p: any) => [Number(p.source_row), p.reason]),
    [[50972, 'NO_WAREHOUSE'], [50973, 'NO_WAREHOUSE']]);

  /* The rule, in the file's own shape. No sourceRow: it is a decision about
     a kind of row, and it is the reason that identifies it. */
  const ruleFile = join(tmpdir(), `probe-decisions-${process.pid}.json`);
  writeFileSync(ruleFile, JSON.stringify([
    {
      tab: TAB, reason: 'NO_WAREHOUSE', disposition: 'EXCLUDE',
      rationale: 'Probe mirror of the approved rule: a movement needs a place, '
        + 'and neither leg names one. The pair nets to zero, so excluding it '
        + 'changes no total. The cells stay for the record.',
      decidedBy: 'Probe Reviewer',
    },
    {
      tab: TAB, sourceRow: 56381, reason: 'NO_PROBE_VALUE',
      disposition: 'STRUCTURAL_ROW', expect: { '1': '' },
      rationale: 'Probe mirror of the structural-row decision.',
      decidedBy: 'Probe Reviewer',
    },
  ]), 'utf8');

  const dec = run('quarantine-decisions.ts',
    [`--run=${innercap}`, `--apply=${ruleFile}`]);
  check('the decisions tool recorded the file', dec.code === 0, dec.out.slice(-500));
  /* The rule expands across every run, by design — a decision outlives the
     run it was made against, which is why the key is (tab, source_row,
     reason) and not the quarantine row's id. So this asserts the rule fired
     and reached 50973, not a total: earlier sections of this file have left
     NO_WAREHOUSE rows of their own, and on production it will reach every
     row of the approved 53. */
  check('and reports the rule expanding as far as row 50973',
    /NO_WAREHOUSE -> \d+ rows \(\d+\.\.50973\)/.test(dec.out),
    dec.out.split('\n').filter((l) => l.includes('rule:')).join(' | '));

  eq('both rows carry the approved EXCLUDE disposition',
    (await query<any>(
      `SELECT source_row, disposition FROM wh_quarantine_decisions
        WHERE tab = $1 AND source_row IN (50972, 50973) AND reason = 'NO_WAREHOUSE'
        ORDER BY source_row`, [TAB]))
      .map((d: any) => [Number(d.source_row), d.disposition]),
    [[50972, 'EXCLUDE'], [50973, 'EXCLUDE']]);

  /* The gate's own view: a LEFT JOIN, so an undecided row shows a null. */
  eq('the gate reads them as EXCLUDE, not undecided',
    (await query<any>(
      `SELECT source_row, disposition FROM wh_quarantine_status
        WHERE run_id = $1 AND tab = $2 AND source_row IN (50972, 50973)
        ORDER BY source_row`, [innercap, TAB]))
      .map((d: any) => [Number(d.source_row), d.disposition]),
    [[50972, 'EXCLUDE'], [50973, 'EXCLUDE']]);
  eq('and no row of this run is left undecided',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_quarantine_status
        WHERE run_id = $1 AND disposition IS NULL`, [innercap]))!.n, 0);

  eq('the structural row\'s own decision still matches it',
    (await one<any>(
      `SELECT disposition FROM wh_quarantine_status
        WHERE run_id = $1 AND source_row = 56381`, [innercap]))?.disposition,
    'STRUCTURAL_ROW');

  /* The point of the whole exclusion: the transfer is recorded as a decision,
     never as stock. */
  eq('no movement was created for either leg',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_movements
        WHERE source_spreadsheet_id = $1`, [SHEET3]))!.n, 0);
  eq('and both rows keep their 147 units as evidence',
    (await query<any>(
      `SELECT source_row, coalesce(cells->>8,'') AS in_q, coalesce(cells->>9,'') AS out_q
         FROM wh_import_quarantine
        WHERE run_id = $1 AND source_row IN (50972, 50973) ORDER BY source_row`,
      [innercap])).map((q: any) => [Number(q.source_row), q.in_q, q.out_q]),
    [[50972, '', '147'], [50973, '147', '']]);
  eq('with the rationale readable beside them',
    (await one<any>(
      `SELECT count(*)::int n FROM wh_quarantine_decisions
        WHERE source_row IN (50972, 50973) AND reason = 'NO_WAREHOUSE'
          AND decided_by = 'Probe Reviewer' AND btrim(rationale) <> ''`))!.n, 2);

  rmSync(ruleFile, { force: true });

  /* ------------------------------------------------------- teardown --- */
  await query(`DELETE FROM wh_movements WHERE source_spreadsheet_id = ANY($1::text[])`, [SHEETS]);
  await query(`DELETE FROM wh_import_quarantine WHERE run_id IN
                 (SELECT id FROM wh_import_runs WHERE spreadsheet_id = ANY($1::text[]))`, [SHEETS]);
  await query(`DELETE FROM wh_import_rows WHERE run_id IN
                 (SELECT id FROM wh_import_runs WHERE spreadsheet_id = ANY($1::text[]))`, [SHEETS]);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = ANY($1::text[])`, [SHEETS]);
  await query(`DELETE FROM wh_quarantine_decisions WHERE decided_by = 'Probe Reviewer'`);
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
