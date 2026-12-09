/**
 * The two opening-balance importers, driven as commands.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-opening-import.test.ts
 *
 * `import-catalogue.ts` and `opening-balance.ts` are run the way an operator
 * runs them, against staged rows written here, and what they wrote is read
 * back out of the database. Neither importer's logic is reproduced in this
 * file: a test that works out the expected total its own way is testing its
 * own arithmetic, and the arithmetic in question is the importer's.
 *
 * What is actually at stake, tab by tab:
 *
 *   ` Warehouses Summury` column H is the TOTAL of columns I–M. Reading it
 *   as a sixth location doubles every defect figure in the file. There is
 *   no way to tell from the column that this is so; it is a sum, and it
 *   looks exactly like the stock columns beside it.
 *
 *   `Rolls Summury` F–H is a pivot of A–D. Adding the blocks together
 *   doubles the fabric.
 *
 *   The retired warehouses are folded into locations rather than added up,
 *   so WH-08's stock has to arrive at WH-05 / Worood Quality and not simply
 *   at WH-05.
 *
 *   WH-09 is on no tab at all and its stock is real, so it comes out of the
 *   movement history — which by then is flagged out of the projection, so
 *   it has to be read from the movements rather than from `wh_balances`.
 *
 * Every one of those produces a plausible wrong number rather than an
 * error, which is the whole reason for testing them.
 *
 * **This writes to the catalogue, ledger, balance and staging tables.**
 * Scratch database only.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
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

const SHEET = 'opening-test-workbook';
const SUMMARY = ' Warehouses Summury';
const ROLLS = 'Rolls Summury';
const CATALOGUE = 'Creating New Item';
const DIR = join(__dirname, '..', 'src', 'modules', 'warehouse', 'migration');

let runId = '';

function script(name: string, ...args: string[]): string {
  const tsx = require.resolve('tsx/cli');
  try {
    return execFileSync(
      process.execPath,
      [tsx, join(DIR, name), `--run=${runId}`, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        cwd: join(__dirname, '..') });
  } catch (e: any) {
    throw new Error(`${name} exited ${e?.status}\n`
      + `${e?.stdout ?? ''}\n${e?.stderr ?? ''}`);
  }
}

async function stage(tab: string, rows: (string | number)[][], from = 1) {
  await query(`DELETE FROM wh_import_rows WHERE run_id = $1 AND tab = $2`,
    [runId, tab]);
  for (let i = 0; i < rows.length; i++) {
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,$2,$3,$4::jsonb)`,
      [runId, tab, from + i, JSON.stringify(rows[i].map(String))]);
  }
}

/**
 * One ` Warehouses Summury` row, built from the places that carry stock.
 *
 * `h` is column H, and it is deliberately not derived from the five WH-04
 * figures here — the caller sets it to whatever it likes. In the real tab it
 * is their sum; setting it to something else is how "column H is never read"
 * is tested rather than asserted.
 */
function summaryRow(o: {
  code: string; name?: string; wh01?: number; wh02?: number; wh03?: number;
  h?: number; b?: number; c?: number; hold?: number; sewing?: number;
  photo?: number; wh08?: number; global?: number; bazzar?: number;
  transit?: number; wh06?: number;
}): (string | number)[] {
  const r = new Array(25).fill('');
  r[0] = o.code;
  r[1] = 'Category';
  r[2] = 'Group';
  r[3] = o.name ?? `Item ${o.code}`;
  r[4] = o.wh01 ?? 0;
  r[5] = o.wh02 ?? 0;
  r[6] = o.wh03 ?? 0;
  r[7] = o.h ?? 0;
  r[8] = o.b ?? 0;
  r[9] = o.c ?? 0;
  r[10] = o.hold ?? 0;
  r[11] = o.sewing ?? 0;
  r[12] = o.photo ?? 0;
  r[13] = 'OK';
  r[14] = o.transit ?? 0;
  r[15] = o.wh06 ?? 0;
  r[16] = o.wh08 ?? 0;
  r[17] = o.global ?? 0;
  r[18] = o.bazzar ?? 0;
  r[19] = 0; r[20] = 0; r[21] = 0; r[22] = ''; r[23] = ''; r[24] = '';
  return r;
}

/** Stock at one place, by item code. */
async function at(code: string, wh: string, loc: string | null) {
  const r = await one<any>(
    `SELECT COALESCE(SUM(b.qty), 0) AS q
       FROM wh_balances b
       JOIN cat_items i ON i.id = b.item_id
       JOIN wh_warehouses w ON w.id = b.warehouse_id
       LEFT JOIN wh_locations l ON l.id = b.location_id
      WHERE upper(btrim(i.legacy_item_code)) = upper($1) AND w.code = $2
        AND COALESCE(l.name, '') = $3`, [code, wh, loc ?? '']);
  return Number(r?.q ?? 0);
}
const total = async () => Number((await one<any>(
  `SELECT COALESCE(SUM(qty), 0) AS q FROM wh_balances`))!.q);
const openings = async () => Number((await one<any>(
  `SELECT count(*) AS n FROM wh_movements WHERE is_opening_position`))!.n);

async function fixtures() {
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_roll_balances`);
  await query(`DELETE FROM wh_rolls`);
  await query(`DELETE FROM wh_import_rows`);
  await query(`DELETE FROM wh_import_quarantine`);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = $1`, [SHEET]);
  await query(`DELETE FROM wh_item_name_map`);
  /*
   * The fixture's own items, named once. Everything that references them has
   * to go first, and `cat_item_names` is one of those references now that a
   * code can live on a name row — a delete that forgets it fails on the
   * foreign key rather than leaving anything behind, but it fails every run
   * after the first, which is a slow way to find out.
   */
  const MINE = `i.name LIKE 'OPEN TEST%' OR i.legacy_item_code
       IN ('T01AA01','T02AA01','T03AA01','T04AA01','T05AA01','T06AA01',
           'T09AA01','T09XX99','141AL12','T10AA01','T10BB02','17BD16')`;
  await query(
    `DELETE FROM wh_item_name_map_dev w USING cat_items i
      WHERE w.item_id = i.id AND (${MINE})`);
  await query(
    `DELETE FROM cat_item_names n USING cat_items i
      WHERE n.item_id = i.id AND (${MINE})`);
  await query(`DELETE FROM cat_items i WHERE ${MINE}`);
  /* The 400 counter is deliberately NOT wound back between runs. A number
     once issued is never re-issued, and a fixture that lowered the counter
     would be teaching the opposite of the rule the SKU test exists to
     prove; the assertions compare against whatever it holds on the day. */
  await query(`DELETE FROM wh_roll_catalogue WHERE code LIKE 'TRL%'`);

  runId = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id, status)
     VALUES ('test', $1, 'DONE') RETURNING id`, [SHEET]))!.id;

  for (const code of ['TRL1', 'TRL2', 'TRL3']) {
    await query(
      `INSERT INTO wh_roll_catalogue (code, name, group_name)
       VALUES ($1, $2, 'Plain Bamboo')`, [code, `Fabric ${code}`]);
  }
}

async function run() {
  await fixtures();

  /* ===================================================================== */
  section('A. the catalogue, from `Creating New Item`');

  /*
   * One row of each kind the importer has to tell apart. The header leaks
   * into the data range on the real tab, so it is staged here too.
   */
  const cat = (code: string, desc: string, group: string) => {
    const r = new Array(10).fill('');
    r[0] = code; r[1] = 'Black'; r[2] = 'Scarf'; r[3] = 'Bamboo';
    r[7] = code; r[8] = desc; r[9] = group;
    return r;
  };
  const header = new Array(10).fill('');
  header[7] = 'Item Code'; header[8] = 'Description'; header[9] = 'Group';

  /* Already in the catalogue, carrying its code: nothing to do. */
  await query(
    `INSERT INTO cat_items (name, material_id, category_id, legacy_item_code)
     SELECT 'OPEN TEST matched', cc.material_id, cc.id, 'T01AA01'
       FROM cat_categories cc WHERE cc.sku_code = '210'`);

  /*
   * Already in the catalogue under an approved name decision, but without
   * the code. Creating it again would split one item's stock across two
   * catalogue rows — which is what matching on name alone does, because the
   * name on this tab is not the name the ledger used.
   */
  const adoptId = (await one<any>(
    `INSERT INTO cat_items (name, material_id, category_id)
     SELECT 'OPEN TEST adopted', cc.material_id, cc.id
       FROM cat_categories cc WHERE cc.sku_code = '220' RETURNING id`))!.id;
  await query(
    `INSERT INTO wh_item_name_map (legacy_name, decision, item_id)
     VALUES ('Adopted  Innercap Bamboo', 'MATCH', $1)`, [adoptId]);

  /* A group with precedent — one item of it is already filed under 210. */
  await query(
    `INSERT INTO cat_items (name, material_id, category_id, legacy_item_code)
     SELECT 'OPEN TEST precedent', cc.material_id, cc.id, 'T06AA01'
       FROM cat_categories cc WHERE cc.sku_code = '210'`);

  await stage(CATALOGUE, [
    header,
    cat('T01AA01', 'OPEN TEST matched', 'Plain Bamboo'),
    cat('T02AA01', 'Adopted  Innercap Bamboo', 'Innercap Bamboo'),
    cat('T03AA01', 'OPEN TEST new one', 'Plain Bamboo'),
    cat('T04AA01', 'OPEN TEST new two', 'Plain Bamboo'),
    cat('T05AA01', 'OPEN TEST unclassifiable', 'Nobody Has Filed This'),
    cat('T06AA01', 'OPEN TEST precedent', 'Plain Bamboo'),
    /* Out of scope by decision, and holding nothing — the ordinary case. */
    cat('T07AA01', 'OPEN TEST packaging', 'Package Bag'),
  ], 2);

  /*
   * The summary has to be staged before the catalogue import runs, because
   * the import checks the skipped items against it. Staged first, with the
   * figures section B will use, so the two agree.
   */
  await stage(SUMMARY, [
    new Array(25).fill('header'),
    summaryRow({ code: 'T01AA01', wh01: 5, wh02: 100, global: 7,
      h: 999, b: 1, c: 2, hold: 3, sewing: 4, photo: 10 }),
    summaryRow({ code: 'T02AA01', wh03: 23, wh08: 40 }),
    summaryRow({ code: 'T03AA01', wh02: 50 }),
    summaryRow({ code: 'T03AA01', wh02: 50 }),
    summaryRow({ code: 'T04AA01', transit: 11, wh06: 12, bazzar: 13 }),
    summaryRow({ code: 'T07AA01', name: 'OPEN TEST packaging' }),
    summaryRow({ code: '#N/A', name: '#N/A', wh02: 10_000 }),
    summaryRow({ code: 'T99ZZ99', name: 'Not in the catalogue' }),
  ], 4);

  const dry = script('import-catalogue.ts');
  check('a dry run writes nothing',
    Number((await one<any>(
      `SELECT count(*) AS n FROM cat_items WHERE legacy_item_code = 'T03AA01'`))!.n) === 0,
    dry.slice(-400));

  const applied = script('import-catalogue.ts', '--apply');
  eq('the two codes already in the catalogue were left alone',
    Number((await one<any>(
      `SELECT count(*) AS n FROM cat_items
        WHERE legacy_item_code IN ('T01AA01','T06AA01')`))!.n), 2);

  const adopted = await one<any>(
    `SELECT legacy_item_code FROM cat_items WHERE id = $1`, [adoptId]);
  eq('the approved name decision got the code, rather than a second item',
    adopted.legacy_item_code, 'T02AA01');
  eq('and no second item was created for it',
    Number((await one<any>(
      `SELECT count(*) AS n FROM cat_items WHERE legacy_item_code = 'T02AA01'`))!.n), 1);

  eq('the two genuinely new items were created', Number((await one<any>(
    `SELECT count(*) AS n FROM cat_items
      WHERE legacy_item_code IN ('T03AA01','T04AA01')`))!.n), 2);
  eq('filed under the category their group already uses',
    (await query<any>(
      `SELECT cc.sku_code FROM cat_items i
         JOIN cat_categories cc ON cc.id = i.category_id
        WHERE i.legacy_item_code IN ('T03AA01','T04AA01')
        ORDER BY i.legacy_item_code`)).map((r) => r.sku_code), ['210', '210']);
  eq('and without a SKU', (await query<any>(
    `SELECT sku FROM cat_items WHERE legacy_item_code IN ('T03AA01','T04AA01')`))
    .every((r) => r.sku === null), true);

  /*
   * The group no item has ever been filed under. There is no honest answer
   * to which category it belongs in, so the importer does not invent one.
   */
  eq('the item whose group has no precedent was NOT created',
    Number((await one<any>(
      `SELECT count(*) AS n FROM cat_items WHERE legacy_item_code = 'T05AA01'`))!.n), 0);
  check('and it was reported as blocked, by name',
    /BLOCKED/.test(applied) && /T05AA01/.test(applied),
    applied.split('\n').filter((l) => /T05AA01|BLOCKED/.test(l)).join(' | '));

  /*
   * Skipped on purpose, which is a different thing from unclassified and
   * has to read differently in the report. A group decided out of scope
   * does not stop the migration; a group nobody can classify does.
   */
  eq('an item whose group is out of scope was NOT created',
    Number((await one<any>(
      `SELECT count(*) AS n FROM cat_items WHERE legacy_item_code = 'T07AA01'`))!.n), 0);
  /* Named in the skipped list and absent from the blocked one. Compared
     against the blocked *section*, not the whole report — "BLOCKED" also
     appears as a count label several lines above the skipped list. */
  const blockedSection = applied.slice(
    applied.indexOf('BLOCKED — these are not classified'));
  check('and it was reported as skipped on purpose, not as a blocker',
    /skipped on purpose\s+1\b/.test(applied)
      && /T07AA01/.test(applied)
      && !/T07AA01/.test(blockedSection),
    applied.split('\n').filter((l) => /T07AA01|skipped/.test(l)).join(' | '));

  /*
   * The one that matters, and the one this check was added for.
   *
   * Skipping a group is approved only because it holds no stock. An item of
   * that group that DOES hold stock falls outside the reasoning entirely,
   * and excluding it would quietly take units out of the opening balance —
   * the exact silent loss the approval was meant to be safe from. So the
   * decision is verified against the summary rather than applied on trust,
   * and an item it does not cover goes back to being a blocker.
   *
   * This is not hypothetical. Run against the Real workbook it caught
   * `141AL12 Worood Gift Package Bag` holding 11 units at WH-02 / Local.
   */
  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1, $2, 99, $3::jsonb)`,
    [runId, CATALOGUE,
      JSON.stringify(cat('T08AA01', 'OPEN TEST packaging with stock',
        'Bundles Cotton'))]);
  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1, $2, 99, $3::jsonb)`,
    [runId, SUMMARY,
      JSON.stringify(summaryRow({ code: 'T08AA01',
        name: 'OPEN TEST packaging with stock', wh02: 31 }).map(String))]);

  let withStock = '';
  try { withStock = script('import-catalogue.ts'); }
  catch (e: any) { withStock = String(e?.message ?? e); }

  eq('an out-of-scope item that DOES hold stock was not created',
    Number((await one<any>(
      `SELECT count(*) AS n FROM cat_items WHERE legacy_item_code = 'T08AA01'`))!.n), 0);
  check('it was blocked rather than skipped, with the figure named',
    /T08AA01/.test(withStock) && /31 unit\(s\)/.test(withStock),
    withStock.split('\n').filter((l) => /T08AA01/.test(l)).join(' | '));
  check('and the report says why the approved exclusion does not reach it',
    /Skipping them was approved on the basis that they hold none/.test(withStock),
    withStock.slice(-400));
  check('while the one that genuinely holds nothing is still just skipped',
    /skipped on purpose\s+1\b/.test(withStock),
    withStock.split('\n').filter((l) => /skipped on purpose/.test(l)).join(' | '));

  /* Put the staging back as the later sections expect it. */
  await query(
    `DELETE FROM wh_import_rows WHERE run_id = $1 AND source_row = 99
       AND tab = ANY($2)`, [runId, [CATALOGUE, SUMMARY]]);

  const twice = script('import-catalogue.ts', '--apply');
  eq('running it again creates nothing', Number((await one<any>(
    `SELECT count(*) AS n FROM cat_items
      WHERE legacy_item_code LIKE 'T0%AA01'`))!.n), 5);
  check('and reports everything as already matched',
    /to create\s+0\b/.test(twice),
    twice.split('\n').filter((l) => /matched|adopted|create/.test(l)).join(' | '));

  /* ------------------------------------------------------------------ */
  /*
   * An approved name decision pointing at an item that already answers to
   * a different code.
   *
   * This is the real `17AD10` / `17AD08` case. The catalogue says that item
   * is `17AD08`; the tab says the name is `17AD10`; the summary holds 505
   * units against `17AD10` and 27 against `17AD08`, so they are two stocked
   * items and not a renumbering. Adopting would have written one code over
   * the other and moved every unit already posted.
   *
   * The apply has always refused this. The DRY RUN did not, and reported
   * two clean adoptions for an apply that then failed on both — which on
   * production means finding out halfway through. Both now say the same
   * thing, which is the whole point of a dry run.
   */
  const heldId = (await one<any>(
    `INSERT INTO cat_items (name, material_id, category_id, legacy_item_code)
     SELECT 'OPEN TEST conflicted', cc.material_id, cc.id, 'T09XX99'
       FROM cat_categories cc WHERE cc.sku_code = '210' RETURNING id`))!.id;
  await query(
    `INSERT INTO wh_item_name_map (legacy_name, decision, item_id)
     VALUES ('OPEN TEST conflicted', 'MATCH', $1)`, [heldId]);
  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1, $2, 98, $3::jsonb)`,
    [runId, CATALOGUE,
      JSON.stringify(cat('T09AA01', 'OPEN TEST conflicted', 'Plain Bamboo'))]);
  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1, $2, 98, $3::jsonb)`,
    [runId, SUMMARY,
      JSON.stringify(summaryRow({ code: 'T09AA01',
        name: 'OPEN TEST conflicted', wh02: 505 }).map(String))]);

  const conflict = script('import-catalogue.ts');
  check('a name decision pointing at an item with another code is BLOCKED '
    + 'in the dry run',
  /T09AA01/.test(conflict)
      && /already carries code "T09XX99"/.test(conflict)
      && /T09AA01/.test(conflict.slice(
        conflict.indexOf('BLOCKED — these are not classified'))),
  conflict.split('\n').filter((l) => /T09AA01/.test(l)).join(' | '));

  /*
   * And the consequence is spelled out in units, not in codes.
   *
   * "2 codes are blocked" and "514 of the approved 42,262 units cannot be
   * posted" are the same fact at very different volumes, and only the
   * second tells a reader whether to stop. The opening balance would refuse
   * these anyway; saying so here is what makes it a decision rather than a
   * surprise.
   */
  check('the units that no item will carry are reported, with the figure',
    /505 unit\(s\)/.test(conflict)
      && /no catalogue item will carry/.test(conflict),
    conflict.split('\n').filter((l) => /unit\(s\) that no|505 unit/.test(l))
      .join(' | '));

  let conflictApply = '';
  let conflictRefused = false;
  try { conflictApply = script('import-catalogue.ts', '--apply'); }
  catch (e: any) { conflictRefused = true; conflictApply = String(e?.message ?? e); }
  check('and --apply refuses outright rather than writing a partial catalogue',
    conflictRefused, conflictApply.slice(-300));
  eq('the item kept the code it already had',
    (await one<any>(
      `SELECT legacy_item_code FROM cat_items WHERE id = $1`, [heldId]))
      .legacy_item_code, 'T09XX99');
  eq('and no item was created for the contested code', Number((await one<any>(
    `SELECT count(*) AS n FROM cat_items WHERE legacy_item_code = 'T09AA01'`))!.n),
  0);

  await query(
    `DELETE FROM wh_import_rows WHERE run_id = $1 AND source_row = 98
       AND tab = ANY($2)`, [runId, [CATALOGUE, SUMMARY]]);
  await query(`DELETE FROM wh_item_name_map WHERE item_id = $1`, [heldId]);

  /* ------------------------------------------------------------------ */
  /*
   * The ruled exception: `141AL12`, filed under Accessories, WITH a SKU.
   *
   * The real code is used rather than a `T…` stand-in, because the decision
   * is recorded against that code in `APPROVED_ITEMS` and a test that
   * invented its own code would prove the mechanism works while saying
   * nothing about whether the approved item is in it.
   *
   * The SKU is not asserted as a literal. It is asserted to come from the
   * 400 counter and to advance it by exactly one, which is the property
   * that matters: a number issued twice ends up on two labels.
   */
  const before400 = Number((await one<any>(
    `SELECT next_value FROM cat_sku_counters WHERE sku_code = '400'`))!.next_value);
  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1, $2, 97, $3::jsonb)`,
    [runId, CATALOGUE,
      JSON.stringify(cat('141AL12', 'OPEN TEST gift package bag',
        'Package Bag'))]);
  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1, $2, 97, $3::jsonb)`,
    [runId, SUMMARY,
      JSON.stringify(summaryRow({ code: '141AL12',
        name: 'OPEN TEST gift package bag', wh02: 11 }).map(String))]);

  const ruledDry = script('import-catalogue.ts');
  check('the ruled item is shown as overriding its group, with its units',
    /Ruled in by decision/.test(ruledDry)
      && /141AL12/.test(ruledDry) && /11 unit\(s\)/.test(ruledDry),
    ruledDry.split('\n').filter((l) => /141AL12/.test(l)).join(' | '));
  eq('and the preview did not spend the number', Number((await one<any>(
    `SELECT next_value FROM cat_sku_counters WHERE sku_code = '400'`))!.next_value),
  before400);

  const ruledApply = script('import-catalogue.ts', '--apply');
  const made = await query<any>(
    `SELECT i.id, i.sku, cc.sku_code FROM cat_items i
       JOIN cat_categories cc ON cc.id = i.category_id
      WHERE i.legacy_item_code = '141AL12'`);
  eq('the ruled item was created exactly once', made.length, 1);
  eq('under Accessories', made[0]?.sku_code, '400');
  check('with a SKU from the 400 block, in the house format',
    /^WLS-400\d{3}$/.test(String(made[0]?.sku)), String(made[0]?.sku));
  eq('which no other item holds', Number((await one<any>(
    `SELECT count(*) AS n FROM cat_items WHERE sku = $1`, [made[0]?.sku]))!.n), 1);
  eq('and the counter advanced by exactly one', Number((await one<any>(
    `SELECT next_value FROM cat_sku_counters WHERE sku_code = '400'`))!.next_value),
  before400 + 1);
  check('the SKU it allocated is named in the report',
    ruledApply.includes(String(made[0]?.sku)),
    ruledApply.split('\n').filter((l) => /141AL12/.test(l)).join(' | '));
  check('and the other packaging items are still skipped, not swept in',
    /skipped on purpose\s+1\b/.test(ruledApply),
    ruledApply.split('\n').filter((l) => /skipped on purpose/.test(l)).join(' | '));

  /*
   * The re-run. A second item would split the 11 units across two rows, and
   * a second SKU would put two numbers on one product — so the second run
   * has to match on the code it wrote last time and do nothing at all.
   */
  const ruledAgain = script('import-catalogue.ts', '--apply');
  const after = await query<any>(
    `SELECT id, sku FROM cat_items WHERE legacy_item_code = '141AL12'`);
  eq('running it again creates no second item', after.length, 1);
  eq('and does not change the SKU', after[0]?.sku, made[0]?.sku);
  eq('nor spend another number', Number((await one<any>(
    `SELECT next_value FROM cat_sku_counters WHERE sku_code = '400'`))!.next_value),
  before400 + 1);
  check('the second run reports it as matched by code, not as a creation',
    /to create\s+0\b/.test(ruledAgain),
    ruledAgain.split('\n').filter((l) => /matched|to create/.test(l)).join(' | '));

  await query(
    `DELETE FROM wh_import_rows WHERE run_id = $1 AND source_row = 97
       AND tab = ANY($2)`, [runId, [CATALOGUE, SUMMARY]]);

  /* ===================================================================== */
  section('B. the warehouse opening balance');

  /*
   * Four items and three rows that are not items. The figures are chosen so
   * that any of the known traps produces a different total:
   *
   *   T01AA01  stock at WH-01, WH-02 Local, WH-02 Global and all five WH-04
   *            locations, with column H set to 999 — a number that is not
   *            the sum of anything, so reading H is detectable
   *   T02AA01  WH-08 and WH-03 only, which must land as WH-05 / Worood
   *            Quality and bare WH-03
   *   T03AA01  the duplicated row, which must count once
   *   T04AA01  stock only in the retired, empty columns, which must be nil
   */
  await stage(SUMMARY, [
    new Array(25).fill('header'),
    summaryRow({ code: 'T01AA01', wh01: 5, wh02: 100, global: 7,
      h: 999, b: 1, c: 2, hold: 3, sewing: 4, photo: 10 }),
    summaryRow({ code: 'T02AA01', wh03: 23, wh08: 40 }),
    summaryRow({ code: 'T03AA01', wh02: 50 }),
    summaryRow({ code: 'T03AA01', wh02: 50 }),
    summaryRow({ code: 'T04AA01', transit: 11, wh06: 12, bazzar: 13 }),
    summaryRow({ code: '#N/A', name: '#N/A', wh02: 10_000 }),
    summaryRow({ code: 'T99ZZ99', name: 'Not in the catalogue' }),
  ], 4);

  /*
   * WH-09 exists only here, in the history. Flagged out of the projection,
   * exactly as the real backfilled movements are, so this also proves the
   * importer reads the movements rather than `wh_balances` — which by now
   * does not mention WH-09 at all.
   */
  const t03 = (await one<any>(
    `SELECT id FROM cat_items WHERE legacy_item_code = 'T03AA01'`))!.id;
  await query(
    `INSERT INTO wh_movements
       (item_id, warehouse_id, kind, qty_in, business_date, affects_balance)
     SELECT $1, w.id, 'Transfer', 4, DATE '2026-08-02', false
       FROM wh_warehouses w WHERE w.code = 'WH-09'`, [t03]);
  eq('WH-09 is invisible in the balances, as the design requires',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_balances b
         JOIN wh_warehouses w ON w.id = b.warehouse_id
        WHERE w.code = 'WH-09'`))!.n), 0);

  /*
   * History that is still counting, which is the state production is in the
   * moment migration 0082 lands: the flag defaults to true, so every one of
   * the 56,000 backfilled movements still builds the balances exactly as
   * before. Switching to the agreed opening position means retiring them,
   * and that has to happen in the same breath as posting the new figures.
   */
  const t01 = (await one<any>(
    `SELECT id FROM cat_items WHERE legacy_item_code = 'T01AA01'`))!.id;
  await query(
    `INSERT INTO wh_movements
       (item_id, warehouse_id, location_id, kind, qty_in, business_date)
     SELECT $1, w.id, l.id, 'Receiving', 777, DATE '2026-07-01'
       FROM wh_warehouses w
       JOIN wh_locations l ON l.warehouse_id = w.id AND l.name = 'Local'
      WHERE w.code = 'WH-02'`, [t01]);
  /*
   * And one with NO kind at all, which is not a contrivance: 1,491 of the
   * backfilled movements in the production-shaped rehearsal have a null
   * `kind`, because the ledger tab leaves `Tr. Kind` blank.
   *
   * It is here because `kind <> 'Open Balance'` does not match a null and
   * the retirement therefore skipped every one of them, leaving them
   * counting on top of the opening balance that was meant to replace them —
   * 59,609 units over, in a step the plan calls irreversible. The dry run
   * could not show it either, since it counted with the same predicate.
   * This row holds both statements to the null-safe form.
   */
  await query(
    `INSERT INTO wh_movements
       (item_id, warehouse_id, location_id, kind, qty_in, business_date)
     SELECT $1, w.id, l.id, NULL, 13, DATE '2026-07-02'
       FROM wh_warehouses w
       JOIN wh_locations l ON l.warehouse_id = w.id AND l.name = 'Local'
      WHERE w.code = 'WH-02'`, [t01]);
  /*
   * And one the warehouse itself posted as `Open Balance`.
   *
   * That is a transaction kind in the portal's own vocabulary -- TX_TYPES
   * .OPENBAL -- not a label this migration invented, and production holds
   * **134** of them: rows 27700-30241 of the ledger tab, October, +3,226
   * units at `Global`. A retirement that spares rows by kind spares these,
   * and they go on counting on top of the agreed position.
   *
   * 42,262 would have been posted to production as 45,488, with every check
   * that asked the same question by kind agreeing it was correct.
   */
  await query(
    `INSERT INTO wh_movements
       (item_id, warehouse_id, location_id, kind, qty_in, business_date)
     SELECT $1, w.id, l.id, 'Open Balance', 31, DATE '2026-07-03'
       FROM wh_warehouses w
       JOIN wh_locations l ON l.warehouse_id = w.id AND l.name = 'Local'
      WHERE w.code = 'WH-02'`, [t01]);
  eq('a replayed movement is still building the balances beforehand',
    await at('T01AA01', 'WH-02', 'Local'), 821);

  await stage(ROLLS, [
    ['SKU Code', 'SKU Group', 'Roll SKU', 'Stock By Metter', '',
      'SKU Group', 'Roll SKU', 'SUM of Stock By Metter'],
    ['TRL1', 'Plain Bamboo', 'Fabric TRL1', '399.10', '',
      'Plain Bamboo', 'Fabric TRL1', '399.10'],
    ['TRL2', 'Plain Bamboo', 'Fabric TRL2', '100.50', '',
      'Plain Bamboo', 'Fabric TRL2', '100.50'],
    ['TRL3', 'Plain Bamboo', 'Fabric TRL3', '0', '',
      'Plain Bamboo', 'Fabric TRL3', '0'],
    ['#N/A', '#N/A', '#N/A', '#N/A', '', '', '', ''],
  ]);

  const obDry = script('opening-balance.ts');
  eq('a dry run posts nothing', await openings(), 0);
  check('and says so', /dry run/.test(obDry), obDry.slice(0, 200));

  const ob = script('opening-balance.ts', '--apply');

  eq('WH-01 took its column', await at('T01AA01', 'WH-01', null), 5);
  /*
   * 100, not 877. The replayed movement of 777 units is still in the ledger
   * — nothing was deleted — but it no longer builds the balance, so the
   * agreed figure replaces the history rather than adding to it. Getting
   * this wrong in either direction produces a number that looks ordinary.
   */
  eq('WH-02 stock landed at Local, not bare WH-02, and replaced the history',
    [await at('T01AA01', 'WH-02', 'Local'),
      await at('T01AA01', 'WH-02', null)], [100, 0]);
  eq('the retired movement is still in the ledger, every column of it',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_movements
        WHERE kind = 'Receiving' AND qty_in = 777`))!.n), 1);
  /* Asked by the marker column, so that neither a kindless movement nor one
     the warehouse called `Open Balance` can hide from this assertion. */
  eq('and no movement outside the opening balance counts any more',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_movements
        WHERE affects_balance AND NOT is_opening_position`))!.n), 0);
  eq('including the one with no kind at all, which the old predicate missed',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_movements
        WHERE kind IS NULL AND affects_balance`))!.n), 0);
  eq('and it is still in the ledger, not deleted',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_movements
        WHERE kind IS NULL AND qty_in = 13`))!.n), 1);
  eq('and so is the one the warehouse itself called Open Balance',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_movements
        WHERE kind = 'Open Balance' AND qty_in = 31
          AND NOT affects_balance AND NOT is_opening_position`))!.n), 1);
  eq('which the posted position does not claim as its own',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_movements
        WHERE is_opening_position AND qty_in = 31`))!.n), 0);
  eq('GLOBAL landed at WH-02 / Global',
    await at('T01AA01', 'WH-02', 'Global'), 7);

  /*
   * The trap. Column H says 999; the five locations say 20. A reader of the
   * tab cannot tell which is stock, and both look like a plausible figure.
   */
  eq('WH-04 is the five locations, not column H',
    await at('T01AA01', 'WH-04', 'B') + await at('T01AA01', 'WH-04', 'C')
    + await at('T01AA01', 'WH-04', 'Hold for Revision')
    + await at('T01AA01', 'WH-04', 'Sewing')
    + await at('T01AA01', 'WH-04', 'Photoshots'), 20);
  eq('and nothing was posted to WH-04 without a location',
    await at('T01AA01', 'WH-04', null), 0);

  eq('WH-08 became WH-05 / Worood Quality',
    await at('T02AA01', 'WH-05', 'Worood Quality'), 40);
  eq('WH-03 went in with no location at all',
    await at('T02AA01', 'WH-03', null), 23);

  eq('the duplicated row was counted once',
    await at('T03AA01', 'WH-02', 'Local'), 50);
  check('and the duplicate was named in the report',
    /duplicate\s+T03AA01/.test(ob),
    ob.split('\n').filter((l) => /duplicate/i.test(l)).join(' | '));

  eq('WH-09 was folded into WH-04 / Photoshots',
    await at('T03AA01', 'WH-04', 'Photoshots'), 4);

  eq('the retired, empty columns posted nothing',
    Number((await one<any>(
      `SELECT COALESCE(SUM(b.qty), 0) AS q FROM wh_balances b
         JOIN cat_items i ON i.id = b.item_id
        WHERE i.legacy_item_code = 'T04AA01'`))!.q), 0);

  check('the #N/A row was discarded and counted',
    /#N\/A discarded/.test(ob) && await total() < 10_000,
    ob.split('\n').filter((l) => /N\/A/.test(l)).join(' | '));

  /* 5 + 100 + 7 + 20 + 40 + 23 + 50 + 4 */
  eq('and the total is the sum of exactly those places', await total(), 249);
  eq('every opening movement is in the projection', Number((await one<any>(
    `SELECT count(*) AS n FROM wh_movements
      WHERE is_opening_position AND NOT affects_balance`))!.n), 0);

  const rebuilt = await total();
  await query(`SELECT wh_rebuild_balances()`);
  eq('a rebuild reproduces it exactly', await total(), rebuilt);

  /* ===================================================================== */
  section('C. the fabric opening balance');

  eq('both blocks of the tab produced one set of balances',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_roll_balances`))!.n), 3);
  eq('and the metres are A–D once, not A–D plus the F–H pivot',
    Number((await one<any>(
      `SELECT COALESCE(SUM(metres), 0) AS m FROM wh_roll_balances`))!.m), 499.6);
  eq('availability reads the agreed figure', Number((await one<any>(
    `SELECT metres FROM wh_roll_availability r
       JOIN wh_roll_catalogue c ON c.id = r.catalogue_id
      WHERE c.code = 'TRL1'`))!.metres), 399.1);

  /* ===================================================================== */
  section('D. running both importers again');

  const beforeTotal = await total();
  const beforeOpenings = await openings();
  script('opening-balance.ts', '--apply');
  eq('no opening movement was posted twice', await openings(), beforeOpenings);
  eq('and the stock did not move', await total(), beforeTotal);
  eq('nor did the fabric', Number((await one<any>(
    `SELECT COALESCE(SUM(metres), 0) AS m FROM wh_roll_balances`))!.m), 499.6);

  await query(`SELECT wh_rebuild_balances()`);
  eq('and a rebuild after the second run still agrees',
    await total(), beforeTotal);

  /* ===================================================================== */
  section('E. the job orders are not in the way of any of this');

  /*
   * 315 job orders are being kept exactly as they are, with their rolls,
   * batches, cutting stages and lots. They are the record of fabric turning
   * into sellable stock, and 23 of them are still open — a roll detached
   * from its job order is a roll nobody can finish.
   *
   * The opening balance is posted around them, so the test is simply that
   * nothing in the chain is different afterwards. Every column of every
   * row, hashed before and after, rather than a count: a count would pass
   * while a status or a metre figure quietly changed.
   */
  const jo = (await one<any>(
    `INSERT INTO wh_job_orders
       (serial, status, issued_on, roll_count, metres, expected_units,
        grade_a, grade_b, legacy_source_row)
     VALUES ('WS9001', 'At workshop', DATE '2026-09-01', 2, 180.5, 258,
             200, 40, 77) RETURNING id`))!.id;
  const fabric = (await one<any>(
    `SELECT id FROM wh_roll_catalogue WHERE code = 'TRL1'`))!.id;
  await query(
    `INSERT INTO wh_rolls
       (roll_no, catalogue_id, ctn, metres, metres_issued, status,
        job_order_id, issued_on, legacy_source_row)
     VALUES ('JO-ROLL-1', $1, 'CTN-77', 90.25, 90.25, 'Handed over',
             $2, DATE '2026-09-01', 101),
            ('JO-ROLL-2', $1, 'CTN-78', 90.25, 40.00, 'In stock',
             $2, DATE '2026-09-01', 102)`, [fabric, jo]);
  await query(
    `INSERT INTO wh_roll_batches
       (job_order_id, batch_no, status, workshop_total, workshop_a,
        workshop_b, received_a, legacy_source_row)
     VALUES ($1, 1, 'Received', 120, 100, 20, 100, 201)`, [jo]);
  await query(
    `INSERT INTO wh_roll_stages
       (job_order_id, cut_started_at, cut_metres, legacy_source_row)
     VALUES ($1, now(), 180.5, 301)`, [jo]);
  await query(
    `INSERT INTO wh_roll_lots
       (job_order_id, lot_no, metres, production_qty, status,
        legacy_source_row)
     VALUES ($1, 1, 90.25, 129, 'Quality', 401)`, [jo]);

  /** Every column of the whole chain, as one value. */
  const chain = async () => (await one<any>(
    `SELECT md5(string_agg(t, '|' ORDER BY t)) AS h FROM (
        SELECT wh_job_orders::text  AS t FROM wh_job_orders
        UNION ALL SELECT wh_rolls::text        FROM wh_rolls
        UNION ALL SELECT wh_roll_batches::text FROM wh_roll_batches
        UNION ALL SELECT wh_roll_stages::text  FROM wh_roll_stages
        UNION ALL SELECT wh_roll_lots::text    FROM wh_roll_lots) s`))!.h;

  const chainBefore = await chain();
  script('opening-balance.ts', '--apply');
  eq('the whole job-order chain is unchanged, column for column',
    await chain(), chainBefore);
  eq('the open job order still has both its rolls', Number((await one<any>(
    `SELECT count(*) AS n FROM wh_rolls WHERE job_order_id = $1`, [jo]))!.n), 2);
  eq('its batch, stage and lot are still attached',
    [Number((await one<any>(
      `SELECT count(*) AS n FROM wh_roll_batches WHERE job_order_id=$1`, [jo]))!.n),
      Number((await one<any>(
        `SELECT count(*) AS n FROM wh_roll_stages WHERE job_order_id=$1`, [jo]))!.n),
      Number((await one<any>(
        `SELECT count(*) AS n FROM wh_roll_lots WHERE job_order_id=$1`, [jo]))!.n)],
    [1, 1, 1]);

  /*
   * And the fabric those rolls hold is not added to the agreed opening
   * figure. Their metres are already inside it — that is what an opening
   * balance means — so counting the cartons as well would double the
   * fabric on the planning screen.
   */
  /*
   * Both cartons were inserted after the migration ran, which is the case
   * a one-off UPDATE in the migration would have missed: they would have
   * carried the default, counted, and added 50 metres of fabric that is
   * already inside the agreed figure. The column is derived from
   * `legacy_source_row`, so the rule holds for rows written later too.
   */
  eq('the backfilled cartons did not inflate availability',
    Number((await one<any>(
      `SELECT metres FROM wh_roll_availability r
         JOIN wh_roll_catalogue c ON c.id = r.catalogue_id
        WHERE c.code = 'TRL1'`))!.metres), 399.1);
  eq('and the rule applied itself, without anybody setting a flag',
    (await query<any>(
      `SELECT affects_balance FROM wh_rolls
        WHERE roll_no IN ('JO-ROLL-1','JO-ROLL-2')`))
      .every((r) => r.affects_balance === false), true);

  /* ===================================================================== */
  section('F. the balances, checked against the tab they came from');

  /*
   * The check that says the stock is right, rather than that two of our own
   * tables agree. It reads ` Warehouses Summury` back and compares it to
   * `wh_balances` item by item and place by place, inheriting the column map
   * from the importer so that the one decision which must not be duplicated
   * — which column is a location and which is a total — has a single copy.
   */
  const reconcile = (): string => {
    const tsx = require.resolve('tsx/cli');
    try {
      return execFileSync(process.execPath,
        [tsx, join(DIR, 'reconcile.ts'), `--run=${runId}`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
          cwd: join(__dirname, '..') });
    } catch (e: any) { return `${e?.stdout ?? ''}\n${e?.stderr ?? ''}`; }
  };
  /** The one check's line out of the whole reconciliation report. */
  const summaryCheck = (out: string) => {
    const i = out.indexOf('Balances against ' + SUMMARY);
    return i < 0 ? '(the check did not run at all)' : out.slice(i, i + 600);
  };

  let rec = summaryCheck(reconcile());
  check('with the balances as the importer left them, the check passes',
    /PASS|every place agrees/.test(rec) && !/MISSING|UNEXPECTED|MISMATCH/.test(rec),
    rec.split('\n').slice(0, 4).join(' | '));
  check('and it reports the three rules it had to apply to get there',
    /#N\/A row\(s\) discarded/.test(rec) && /repeated code\(s\) counted once/.test(rec)
      && /WH-09 unit\(s\)/.test(rec),
    rec.split('\n').slice(0, 4).join(' | '));

  /*
   * Now break it in each of the three ways, one at a time, and put it back.
   * A check that only ever sees a correct database proves nothing about
   * what it would say when the database is wrong.
   */
  const recItem = (await one<any>(
    `SELECT id FROM cat_items WHERE legacy_item_code = 'T01AA01'`))!.id;
  const whLocal = await one<any>(
    `SELECT w.id AS w, l.id AS l FROM wh_warehouses w
       JOIN wh_locations l ON l.warehouse_id = w.id AND l.name = 'Local'
      WHERE w.code = 'WH-02'`);

  const restore = async () => {
    await query(`DELETE FROM wh_balances`);
    await query(`SELECT wh_rebuild_balances()`);
  };

  await query(
    `UPDATE wh_balances SET qty = qty - 1
      WHERE item_id = $1 AND warehouse_id = $2`, [recItem, whLocal.w]);
  rec = summaryCheck(reconcile());
  check('a quantity that drifts by one is reported as a MISMATCH',
    /mismatched/.test(rec) && /MISMATCH/.test(rec) && /T01AA01/.test(rec),
    rec.split('\n').slice(0, 5).join(' | '));
  await restore();

  await query(
    `DELETE FROM wh_balances WHERE item_id = $1 AND warehouse_id = $2`,
    [recItem, whLocal.w]);
  rec = summaryCheck(reconcile());
  check('a balance that is gone entirely is reported as MISSING',
    /MISSING/.test(rec) && /T01AA01/.test(rec),
    rec.split('\n').slice(0, 5).join(' | '));
  await restore();

  await query(
    `INSERT INTO wh_balances (item_id, warehouse_id, location_id,
                              location_key, qty)
     VALUES ($1, $2, $3, wh_location_key($3), 9)`,
    [recItem, whLocal.w,
      (await one<any>(
        `SELECT l.id FROM wh_locations l JOIN wh_warehouses w
           ON w.id = l.warehouse_id AND w.code = 'WH-02'
          WHERE l.name = 'Photoshots'`))!.id]);
  rec = summaryCheck(reconcile());
  check('stock at a place the tab never mentions is reported as UNEXPECTED',
    /UNEXPECTED/.test(rec) && /T01AA01/.test(rec),
    rec.split('\n').slice(0, 5).join(' | '));
  await restore();

  rec = summaryCheck(reconcile());
  check('and after putting each one back, it passes again',
    /PASS|every place agrees/.test(rec) && !/MISSING|UNEXPECTED|MISMATCH/.test(rec),
    rec.split('\n').slice(0, 4).join(' | '));

  /* ===================================================================== */
  section('G. stock the catalogue cannot account for');

  /*
   * A code on the summary that no item carries. Posting it needs an item,
   * and the only ways to get one are to invent it or to attach the stock to
   * something else — so the importer does neither, writes nothing at all,
   * and names the code.
   */
  await stage(SUMMARY, [
    new Array(25).fill('header'),
    summaryRow({ code: 'T01AA01', wh02: 100 }),
    /* Kept on the tab so that the WH-09 stock recorded against it still has
       a row to belong to — otherwise that guard fires first and this
       section tests the wrong refusal. */
    summaryRow({ code: 'T03AA01', wh02: 50 }),
    summaryRow({ code: 'TNOSUCH', name: 'Never catalogued', wh02: 31 }),
  ], 4);

  let blocked = '';
  try {
    script('opening-balance.ts', '--apply');
    blocked = 'it was allowed';
  } catch (e: any) { blocked = String(e?.message ?? e); }
  check('an item code the catalogue does not have is refused',
    /BLOCKED/.test(blocked) && /TNOSUCH/.test(blocked), blocked.slice(-400));
  eq('and the refusal wrote nothing at all', await total(), beforeTotal);
  eq('not even the rows it could have posted', await openings(), beforeOpenings);

  /* ===================================================================== */
  section('H. a code that lives only on a name row');

  /*
   * The 514-unit case, in miniature.
   *
   * `17AD10` and `57AD10` are codes no `cat_items` row carries. They reach
   * their item through `cat_item_names.legacy_code`, where a review of
   * 7 December 2026 recorded that each pair of codes names one product. An
   * importer that reads only the item's own column sees them as unknown and
   * refuses 514 units of real stock — or, worse, creates a second item and
   * splits the stock of one product across two catalogue rows.
   *
   * So: one item, carrying one code, with a second code recorded against a
   * name row, and stock on the summary under both. Both figures must land on
   * the one item, and nothing must be created for the second code.
   *
   * It starts from a clean fixture rather than the state the sections above
   * left, because what is being measured here is a total.
   */
  await fixtures();

  const aliasItem = (await one<any>(
    `INSERT INTO cat_items (name, material_id, category_id, legacy_item_code)
     SELECT 'OPEN TEST aliased', cc.material_id, cc.id, 'T10AA01'
       FROM cat_categories cc WHERE cc.sku_code = '210' RETURNING id`))!.id;
  await query(
    `INSERT INTO cat_item_names (item_id, name, source, legacy_code, note)
     VALUES ($1, 'OPEN TEST aliased, as the ledger spells it', 'ledger',
             'T10BB02', 'fixture: a review decided the two codes are one')`,
    [aliasItem]);

  await stage(CATALOGUE, [
    header,
    cat('T10AA01', 'OPEN TEST aliased', 'Plain Bamboo'),
    cat('T10BB02', 'OPEN TEST aliased, as the ledger spells it', 'Plain Bamboo'),
    /* One of the nineteen approved ledger names, so the decision that
       carries it has an item to point at in this workbook. */
    cat('17BD16', 'OPEN TEST pants S', 'Plain Bamboo'),
  ], 2);
  await stage(SUMMARY, [
    new Array(25).fill('header'),
    summaryRow({ code: 'T10AA01', wh02: 4 }),
    summaryRow({ code: 'T10BB02', wh02: 6 }),
  ], 4);
  await stage(ROLLS, [
    ['SKU Code', 'SKU Group', 'Roll SKU', 'Stock By Metter'],
    ['TRL1', 'Plain Bamboo', 'Fabric TRL1', '0'],
  ]);

  const aliasDry = script('import-catalogue.ts');
  check('the dry run says the second code is already matched, through an alias',
    /1 code\(s\) matched through a recorded alias/.test(aliasDry),
    aliasDry.split('\n').filter((l) => /alias|T10BB02/.test(l)).join(' | '));

  const aliasApplied = script('import-catalogue.ts', '--apply');
  eq('no second item was created for the aliased code',
    Number((await one<any>(
      `SELECT count(*) AS n FROM cat_items
        WHERE legacy_item_code = 'T10BB02'`))!.n), 0);
  eq('and the item it belongs to still carries only its own code',
    (await one<any>(
      `SELECT legacy_item_code FROM cat_items WHERE id = $1`,
      [aliasItem]))!.legacy_item_code, 'T10AA01');

  script('opening-balance.ts', '--apply');
  eq('both codes posted their stock onto the one item',
    await at('T10AA01', 'WH-02', 'Local'), 10);
  eq('and the aliased code holds nothing of its own', await total(), 10);

  /*
   * And the check agrees. It has to resolve codes the same way the importer
   * does or it is not a check on the importer at all: keyed by code it would
   * see one place on the tab holding 4 and another holding 6, and one balance
   * of 10 that matches neither.
   */
  const aliasRec = summaryCheck(reconcile());
  check('the check counts the two codes as one item, and still passes',
    /every place agrees/.test(aliasRec)
      && /1 code\(s\) resolved through a recorded alias/.test(aliasRec)
      && !/MISSING|UNEXPECTED|MISMATCH/.test(aliasRec),
    aliasRec.split('\n').slice(0, 4).join(' | '));

  /*
   * The approved ledger-name decisions, which is how the December backfill
   * resolves the 104 rows whose names the summary tab never uses. Written by
   * the catalogue import, in the same run that creates the items, because a
   * separate step can be skipped and skipping it loses the rows in silence.
   */
  const decided = await one<any>(
    `SELECT i.legacy_item_code, w.decision FROM wh_item_name_map_dev w
       JOIN cat_items i ON i.id = w.item_id
      WHERE lower(w.legacy_name) = lower('Black  Elevated Casual Pants S')`);
  eq('the approved ledger name was recorded against the item carrying its code',
    [decided?.decision, decided?.legacy_item_code], ['MATCH', '17BD16']);
  check('and the decisions whose codes this workbook never uses are reported, '
    + 'not failed',
    /18 for codes this workbook does not use/.test(aliasApplied)
      && /0 failed/.test(aliasApplied),
    aliasApplied.split('\n').filter((l) => /ledger name decisions/.test(l))
      .join(' | '));

  const aliasAgain = script('import-catalogue.ts', '--apply');
  eq('a second run records no second decision for the same name',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_item_name_map_dev
        WHERE lower(legacy_name) = lower('Black  Elevated Casual Pants S')`))!.n),
    1);
  check('and says it was already there rather than adding it again',
    /1 already present/.test(aliasAgain),
    aliasAgain.split('\n').filter((l) => /ledger name decisions/.test(l))
      .join(' | '));

  /*
   * A decision that points somewhere else is a disagreement between two
   * approvals. The importer does not settle it by overwriting.
   */
  await query(
    `UPDATE wh_item_name_map_dev SET item_id = $1
      WHERE lower(legacy_name) = lower('Black  Elevated Casual Pants S')`,
    [aliasItem]);
  let contested = '';
  try { contested = script('import-catalogue.ts', '--apply'); }
  catch (e: any) { contested = String(e?.message ?? e); }
  check('a name already decided onto another item is refused, not overwritten',
    /not overwritten/.test(contested),
    contested.split('\n').filter((l) => /Elevated Casual Pants S/.test(l))
      .join(' | '));
  eq('and the decision it disagreed with is untouched',
    (await one<any>(
      `SELECT item_id FROM wh_item_name_map_dev
        WHERE lower(legacy_name) = lower('Black  Elevated Casual Pants S')`))!
      .item_id, aliasItem);

  /* ===================================================================== */
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { failures.forEach((f) => console.log(`  - ${f}`)); process.exitCode = 1; }
}

run().catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => closeDb());
