/**
 * The December delta, driven through the real importer.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-december-import.test.ts
 *
 * This runs `backfill-ledger.ts` as a command, against staged rows this file
 * writes, and reads what landed in `wh_movements`. It does not reimplement
 * any part of the import: a test that posts its own movements proves that
 * the test agrees with itself, and the thing in doubt is the importer.
 *
 * The question it answers is the one the row-number identity got wrong, and
 * got wrong silently. A sheet is not a table. Rows are inserted in the
 * middle of it, so a row number means nothing across two extracts, and the
 * import has to recognise a movement by what it says. The hard case is not
 * a row that moved — it is a row that was **copied**: the ledger genuinely
 * holds the same line twice when the same thing goes out twice, so two
 * identical rows are two movements and must both post, while the *same* row
 * seen twice is one movement and must post once. Those two look identical
 * to any rule that compares content alone.
 *
 * Four properties, each of which fails silently in production:
 *
 *   existing movements keep their identity when the sheet shifts
 *   a genuinely new occurrence is inserted exactly once
 *   re-running inserts nothing
 *   a shift neither skips a movement nor duplicates one
 *
 * **This writes to the ledger, balance and staging tables.** Scratch
 * database only.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

const SHEET = 'december-test-workbook';
const TAB = 'Scarves Inventory';
const SCRIPT = join(__dirname, '..', 'src', 'modules', 'warehouse',
  'migration', 'backfill-ledger.ts');

let runId = '';

/** The header, exactly as the ledger spells it, so the importer maps it. */
const HEADER = [
  'Date', 'Item Name', 'Ch. Point_', 'National Order #', 'Ch. Point Global',
  'Global Order #', 'Patch Nu.', 'Ch. Po', 'Stock In', 'Stock Out',
  'Warehouse', 'Location', 'Tr. Kind', 'Balance', 'Data Entry By', 'Group',
  'NOTES',
];

/**
 * One ledger row.
 *
 * `chPoint` and `balance` are set on purpose and set to junk. Both are
 * formulas the sheet recomputes whenever anything above them changes, so
 * they differ between two extracts of rows nobody touched — which is
 * exactly why migration 0083 leaves them out of the fingerprint. Setting
 * them to different values on rows that must compare equal is how that
 * exclusion is tested rather than asserted.
 */
function row(o: {
  item?: string; in?: string; out?: string; order?: string; notes?: string;
  date?: string; chPoint?: string; balance?: string; group?: string;
}): string[] {
  const c = new Array(17).fill('');
  c[0] = o.date ?? '12/3/2026';
  c[1] = o.item ?? 'December Test Scarf';
  c[2] = o.chPoint ?? '';
  c[3] = o.order ?? '';
  c[8] = o.in ?? '';
  c[9] = o.out ?? '';
  c[10] = 'WH-02';
  c[11] = 'Local';
  c[12] = 'Transfer';
  c[13] = o.balance ?? '';
  c[14] = 'Tester';
  c[15] = o.group ?? '';
  c[16] = o.notes ?? '';
  return c;
}

/**
 * Replace everything staged for this run with `rows`, numbered from 1.
 *
 * A row dated 15 March is appended to every staging, and it is not
 * decoration. The importer refuses to guess whether a tab writes `12/3` as
 * March or December — it proves the order from the tab's own dates and
 * reports BAD_DATE when they do not settle it — and every date this test
 * cares about is in December, where the two readings are indistinguishable.
 * One date with a day above 12 settles the whole tab. It is outside every
 * window used below, so it never becomes a movement.
 */
async function stage(rows: string[][]) {
  await query(`DELETE FROM wh_import_rows WHERE run_id = $1`, [runId]);
  const all = [HEADER, ...rows,
    row({ in: '1', order: '#PROOF', date: '3/15/2026' })];
  for (let i = 0; i < all.length; i++) {
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [runId, TAB, i + 1, JSON.stringify(all[i])]);
  }
}

/**
 * Run the importer, as a command, the way an operator would.
 *
 * `tsx` is resolved to its own entry script and run under this process's
 * node rather than shelled out to `npx`, so the test does not depend on a
 * shell, a PATH entry or a package manager being the one the repository
 * expects. Returns the output; throws carrying it on a non-zero exit.
 */
function importer(...args: string[]): string {
  const tsx = require.resolve('tsx/cli');
  try {
    return execFileSync(
      process.execPath,
      [tsx, SCRIPT, `--run=${runId}`, `--tabs=${TAB}`, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        cwd: join(__dirname, '..') });
  } catch (e: any) {
    throw new Error(`importer exited ${e?.status}\n`
      + `${e?.stdout ?? ''}\n${e?.stderr ?? ''}\n${e?.message ?? ''}`);
  }
}

/** Every movement this test's rows produced, in a stable order. */
async function movements() {
  return query<any>(
    `SELECT id::text, source_row, source_content_seq AS seq,
            qty_in, qty_out, notes,
            to_char(business_date, 'YYYY-MM-DD') AS day, affects_balance
       FROM wh_movements WHERE source_spreadsheet_id = $1
      ORDER BY source_content_key, source_content_seq`, [SHEET]);
}
const count = async () => Number((await one<any>(
  `SELECT count(*) AS n FROM wh_movements WHERE source_spreadsheet_id = $1`,
  [SHEET]))!.n);

async function fixtures() {
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_import_quarantine`);
  await query(`DELETE FROM wh_import_rows`);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = $1`, [SHEET]);
  /* Scoped by who decided, not by tab: the tab name is the real workbook's
     and a decision about it may be a real one. */
  await query(
    `DELETE FROM wh_quarantine_decisions WHERE decided_by = 'December test'`);

  runId = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id, status)
     VALUES ('test', $1, 'DONE') RETURNING id`, [SHEET]))!.id;

  const material = (await one<any>(`SELECT id FROM cat_materials LIMIT 1`))!.id;
  const category = (await one<any>(`SELECT id FROM cat_categories LIMIT 1`))!.id;
  const mk = async (name: string) => (await one<any>(
    `INSERT INTO cat_items (name, material_id, category_id)
     VALUES ($1,$2,$3) RETURNING id`, [name, material, category]))!.id as string;

  for (const name of ['December Test Scarf', 'December Other Scarf']) {
    await query(
      `INSERT INTO wh_item_name_map_dev (legacy_name, decision, item_id)
       VALUES ($1, 'MATCH', $2)
       ON CONFLICT (legacy_name) DO UPDATE SET item_id = EXCLUDED.item_id`,
      [name, await mk(`${name} ${Date.now()}`)]);
  }
}

async function run() {
  await fixtures();

  /* ===================================================================== */
  section('A. the first import');

  /*
   * Five rows, two of which are the same line twice. That pair is the whole
   * difficulty: the warehouse sent the same item out twice on the same day,
   * so the sheet holds two identical rows and the ledger must hold two
   * movements. Nothing in the rows distinguishes them, because nothing in
   * the real ones does either.
   */
  await stage([
    row({ in: '10', order: '#1', chPoint: '1', balance: '10' }),
    row({ out: '2', order: '#2', chPoint: '2', balance: '8' }),
    row({ out: '3', order: '#9', chPoint: '3', balance: '5' }),   // the pair
    row({ out: '3', order: '#9', chPoint: '4', balance: '2' }),   // the pair
    row({ item: 'December Other Scarf', in: '7', chPoint: '5', balance: '7' }),
  ]);

  importer('--apply', '--from=2026-12-01', '--to=2026-12-08', '--informational');
  eq('five staged rows became five movements', await count(), 5);

  const first = await movements();
  eq('the repeated line posted twice, as occurrences 1 and 2',
    first.filter((m) => m.qty_out === 3).map((m) => m.seq), [1, 2]);
  eq('and every other line posted once',
    first.filter((m) => m.qty_out !== 3).map((m) => m.seq), [1, 1, 1]);
  eq('--informational kept all five out of the projection',
    first.every((m) => m.affects_balance === false), true);
  eq('so no balance was built',
    Number((await one<any>(`SELECT count(*) AS n FROM wh_balances`))!.n), 0);

  /* The identities to compare everything against from here on. */
  const original = new Map(first.map((m) => [m.id, m.seq]));

  /* ===================================================================== */
  section('B. running it again');

  importer('--apply', '--from=2026-12-01', '--to=2026-12-08', '--informational');
  eq('re-running the same extract inserts nothing', await count(), 5);
  const again = await movements();
  eq('every movement kept its id and its occurrence number',
    again.filter((m) => original.get(m.id) === m.seq).length, 5);

  /* ===================================================================== */
  section('C. a new copy inserted ABOVE the existing copies');

  /*
   * The case this file exists for.
   *
   * A third identical line is typed in above the two that are already
   * posted, and three unrelated rows are inserted above everything, so every
   * row number in the sheet has changed. The sheet now has three occurrences
   * of that content and the database has two.
   *
   * Nothing can say *which* of the three is the new one — they are identical
   * — and nothing needs to. Three in the sheet, two in the database, so one
   * is written. The two that exist are not re-examined, not renumbered and
   * not touched.
   */
  await stage([
    row({ in: '1', order: '#A', chPoint: '77', balance: '901' }),
    row({ out: '3', order: '#9', chPoint: '78', balance: '902' }),  // NEW copy
    row({ in: '4', order: '#B', chPoint: '79', balance: '903' }),
    row({ in: '10', order: '#1', chPoint: '80', balance: '904' }),
    row({ out: '2', order: '#2', chPoint: '81', balance: '905' }),
    row({ out: '3', order: '#9', chPoint: '82', balance: '906' }),
    row({ out: '3', order: '#9', chPoint: '83', balance: '907' }),
    row({ item: 'December Other Scarf', in: '7', chPoint: '84', balance: '908' }),
  ]);

  const out = importer('--apply', '--from=2026-12-01', '--to=2026-12-08',
    '--informational');
  /* Two lines that were not there before, and a third copy of one that
     was: three movements, on top of the five already posted. */
  eq('two new lines and one new copy became three movements',
    await count(), 8);

  const after = await movements();
  eq('every movement that existed before is still there, with its own id',
    after.filter((m) => original.has(m.id)).length, 5);
  eq('and none of them was renumbered',
    after.filter((m) => original.has(m.id))
      .every((m) => original.get(m.id) === m.seq), true);

  const copies = after.filter((m) => m.qty_out === 3);
  eq('the repeated line now has exactly three occurrences',
    copies.map((m) => m.seq), [1, 2, 3]);
  eq('two of which are the original movements',
    copies.filter((m) => original.has(m.id)).length, 2);
  eq('and exactly one is new',
    copies.filter((m) => !original.has(m.id)).length, 1);

  /*
   * The failure the old index produced, stated as a test. Three rows kept a
   * number that a movement had already been posted under and changed their
   * content; under the row-number identity all three would have been skipped
   * as ALREADY_IMPORTED and lost without a word.
   */
  eq('three movements are new, none lost to a reused row number',
    after.filter((m) => !original.has(m.id)).length, 3);
  check('the importer reported what it actually inserted',
    /movements inserted\s+3\b/.test(out),
    out.split('\n').filter((l) => /inserted|attempted/.test(l)).join(' | '));

  /* ===================================================================== */
  section('D. running the shifted extract again');

  importer('--apply', '--from=2026-12-01', '--to=2026-12-08', '--informational');
  eq('a second run of the shifted extract inserts nothing', await count(), 8);
  const settled = await movements();
  eq('and the three occurrences are still three',
    settled.filter((m) => m.qty_out === 3).map((m) => m.seq), [1, 2, 3]);
  eq('with the original two still carrying their original ids',
    settled.filter((m) => m.qty_out === 3 && original.has(m.id)).length, 2);

  /* ===================================================================== */
  section('E. the window');

  /*
   * Rows outside the requested dates are not imported, and — the part worth
   * testing — they are not quarantined either. Parking them would file
   * every date the operator did not ask for as a row needing a decision.
   */
  await stage([
    row({ in: '1', order: '#A', chPoint: '77' }),
    row({ out: '3', order: '#9', chPoint: '78' }),
    row({ in: '4', order: '#B', chPoint: '79' }),
    row({ in: '10', order: '#1', chPoint: '80' }),
    row({ out: '2', order: '#2', chPoint: '81' }),
    row({ out: '3', order: '#9', chPoint: '82' }),
    row({ out: '3', order: '#9', chPoint: '83' }),
    row({ item: 'December Other Scarf', in: '7', chPoint: '84' }),
    row({ in: '55', order: '#NOV', date: '11/20/2026' }),
    row({ in: '66', order: '#DEC9', date: '12/9/2026' }),
  ]);

  const windowed = importer('--apply', '--from=2026-12-01', '--to=2026-12-08',
    '--informational');
  eq('neither out-of-window row was imported', await count(), 8);
  check('all three out-of-window rows were reported as such',
    /OUTSIDE_WINDOW\s+3\b/.test(windowed),
    windowed.split('\n').filter((l) => /OUTSIDE/.test(l)).join(' | '));
  eq('and none was parked for a decision',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_import_quarantine WHERE run_id = $1`,
      [runId]))!.n), 0);

  /* Widening the window picks them up, and nothing else moves. */
  importer('--apply', '--from=2026-11-01', '--to=2026-12-31', '--informational');
  eq('widening the window imports exactly the two that were outside it',
    await count(), 10);
  eq('and still nothing else', (await movements())
    .filter((m) => original.has(m.id)).length, 5);

  /* ===================================================================== */
  section('F. the guard against double-counting');

  /*
   * An opening balance in the database means the stock up to its date is
   * already accounted for. An import of those same dates without
   * `--informational` would add it a second time, and the result would look
   * entirely reasonable. The importer refuses instead.
   */
  const item = (await one<any>(
    `SELECT item_id FROM wh_item_name_map_dev
      WHERE legacy_name = 'December Test Scarf'`))!.item_id;
  const wh = (await one<any>(`SELECT id FROM wh_warehouses WHERE code='WH-02'`))!.id;
  /*
   * First, a movement the WAREHOUSE posted as `Open Balance` -- its own
   * transaction kind, which production holds 134 of, dated October. It is
   * not an opening position and must not arm the guard, or every import of
   * a sheet that has never had an opening position would be refused on the
   * strength of a kind somebody typed in a cell.
   */
  await query(
    `INSERT INTO wh_movements
       (item_id, warehouse_id, kind, qty_in, business_date, affects_balance)
     VALUES ($1, $2, 'Open Balance', 44, DATE '2026-12-08', true)`,
    [item, wh]);
  await stage([row({ in: '9', order: '#OK', chPoint: '1' })]);
  const beforeGuard = await count();
  importer('--apply', '--from=2026-12-01', '--to=2026-12-08');
  eq('a movement the warehouse called Open Balance does not arm the guard',
    await count(), beforeGuard + 1);

  /* Now the real thing: the opening position, marked as such. */
  await query(
    `INSERT INTO wh_movements
       (item_id, warehouse_id, kind, qty_in, business_date, affects_balance,
        is_opening_position)
     VALUES ($1, $2, 'Open Balance', 500, DATE '2026-12-08', true, true)`,
    [item, wh]);

  /* A December line nobody has imported yet, so there is something for the
     guard to refuse. A run with nothing to do refuses nothing. */
  await stage([row({ in: '9', order: '#OK2', chPoint: '2' })]);
  const before = await count();

  let refused = '';
  try {
    importer('--apply', '--from=2026-12-01', '--to=2026-12-08');
    refused = 'it was allowed';
  } catch (e: any) { refused = String(e?.message ?? e); }
  check('importing over an opening balance without --informational is refused',
    /opening balance already in this database/.test(refused),
    refused.slice(0, 300));
  eq('and nothing was written', await count(), before);

  /* The same import, stated honestly, is allowed. */
  importer('--apply', '--from=2026-12-01', '--to=2026-12-08', '--informational');
  eq('with --informational it goes in', await count(), before + 1);
  /* 500 from the opening position, 44 from the warehouse's own `Open
     Balance` movement, and 9 + 9 from the two guarded imports, which are
     informational only on the second. */
  const standing = Number((await one<any>(
    `SELECT COALESCE(SUM(qty), 0) AS q FROM wh_balances`))!.q);
  eq('the opening position and the history that is merely named like it '
    + 'both stand, and neither is confused for the other', standing, 553);

  await query(`SELECT wh_rebuild_balances()`);
  eq('and a rebuild agrees',
    Number((await one<any>(
      `SELECT COALESCE(SUM(qty), 0) AS q FROM wh_balances`))!.q), standing);

  /* ===================================================================== */
  section('G. a warehouse the sheet left blank, supplied by a decision');

  /*
   * Two rows of the Real workbook's ledger are the out leg of a transfer
   * entered with the Warehouse cell empty. The in legs name WH-04 and total
   * exactly the quantity of the out leg, every other transfer that morning
   * takes its out leg from WH-02, and the sheet's own derived columns on
   * those rows read 0 because the lookup they feed has nowhere to look.
   *
   * WoRood approved WH-02 / Local for them as an operational assumption.
   * The sheet is not written to and the cell stays blank: the warehouse
   * comes from an `IMPORT_AS` decision recorded beside the quarantined row.
   *
   * What makes that safe is not the decision, it is the content check. A
   * decision is keyed on (tab, source row, reason), and a row number in a
   * live spreadsheet is a position rather than an identity — section C of
   * this file exists because of that. So the importer checks the row against
   * the cells the decision was made about, every time it runs, and refuses
   * rather than placing somebody else's stock.
   */
  await fixtures();

  /** The same row, with the Warehouse and Location cells empty. */
  const blank = (o: Parameters<typeof row>[0]) => {
    const c = row(o);
    c[10] = ''; c[11] = '';
    return c;
  };

  await stage([
    row({ out: '3', order: '#G1' }),
    blank({ out: '7', order: '#G2', date: '12/4/2026' }),
  ]);
  /* `--informational` for the same reason the real December delta uses it:
     the stock is already accounted for by the opening balance, so these
     movements are history and must not move a figure. */
  const WINDOW = ['--from=2026-12-01', '--to=2026-12-31', '--informational'];

  const undecided = importer('--apply', ...WINDOW);
  eq('a row with no warehouse is not imported', await count(), 1);
  check('it is parked for a decision instead',
    /NO_WAREHOUSE\s+1\b/.test(undecided),
    undecided.split('\n').filter((l) => /NO_WAREHOUSE/.test(l)).join(' | '));

  const dir = mkdtempSync(join(tmpdir(), 'wh-decisions-'));
  const decide = (decisions: unknown[]) => {
    const file = join(dir, 'decisions.json');
    writeFileSync(file, JSON.stringify(decisions), 'utf8');
    const tsx = require.resolve('tsx/cli');
    return execFileSync(process.execPath,
      [tsx, join(__dirname, '..', 'src', 'modules', 'warehouse', 'migration',
        'quarantine-decisions.ts'),
      `--apply=${file}`, '--decided-by=December test', `--out=${dir}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        cwd: join(__dirname, '..') });
  };

  /* Row 3: the header is row 1 and the first staged row is row 2. */
  const theRow = {
    tab: TAB,
    sourceRow: 3,
    reason: 'NO_WAREHOUSE',
    disposition: 'IMPORT_AS',
    expect: {
      0: '12/4/2026', 1: 'December Test Scarf', 8: '', 9: '7',
      10: '', 11: '', 14: 'Tester',
    },
    payload: { warehouse: 'WH-02', location: 'Local' },
    rationale: 'test: the out leg of a transfer whose in legs name WH-02',
  };
  decide([theRow]);

  eq('the content check is carried into the payload, not restated there',
    (await one<any>(
      `SELECT payload->'expect'->>'1' AS item FROM wh_quarantine_decisions
        WHERE tab = $1 AND source_row = 3 AND reason = 'NO_WAREHOUSE'`,
      [TAB]))!.item, 'December Test Scarf');

  const corrected = importer('--apply', ...WINDOW);
  eq('with the decision recorded, the row imports', await count(), 2);
  check('and the report says where the warehouse came from',
    /applied\s+Scarves Inventory row 3\s+->\s+WH-02 \/ Local/.test(corrected),
    corrected.split('\n').filter((l) => /applied/.test(l)).join(' | '));

  const placed = await one<any>(
    `SELECT w.code AS wh, l.name AS loc, m.qty_out, m.affects_balance,
            to_char(m.business_date, 'YYYY-MM-DD') AS day
       FROM wh_movements m
       JOIN wh_warehouses w ON w.id = m.warehouse_id
       LEFT JOIN wh_locations l ON l.id = m.location_id
      WHERE m.source_spreadsheet_id = $1 AND m.source_row = 3`, [SHEET]);
  eq('at the place the decision names, with the row\'s own quantity and date',
    [placed?.wh, placed?.loc, placed?.qty_out, placed?.day, placed?.affects_balance],
    ['WH-02', 'Local', 7, '2026-12-04', false]);

  importer('--apply', ...WINDOW);
  eq('a second run imports it again not at all', await count(), 2);

  /*
   * Now the sheet shifts and a different movement occupies row 3. The
   * decision still matches by tab, row and reason — which is exactly the
   * failure this check exists to stop.
   */
  await stage([
    row({ out: '3', order: '#G1' }),
    blank({ item: 'December Other Scarf', out: '5', order: '#G4',
      date: '12/4/2026' }),
  ]);
  let stale = '';
  try { stale = importer('--apply', ...WINDOW); }
  catch (e: any) { stale = String(e?.message ?? e); }
  check('a correction whose row has changed is refused, by column',
    /REFUSED/.test(stale) && /column 1/.test(stale) && /column 9/.test(stale),
    stale.split('\n').filter((l) => /REFUSED|column/.test(l)).join(' | '));
  check('and the run exits non-zero rather than reporting success',
    /exited 1/.test(stale), stale.slice(0, 160));
  eq('the movement it would have placed is not in the ledger', await count(), 2);
  eq('and the row it was refused on is still parked for a decision',
    Number((await one<any>(
      `SELECT count(*) AS n FROM wh_import_quarantine
        WHERE run_id = $1 AND reason = 'NO_WAREHOUSE'`, [runId]))!.n), 1);

  /*
   * And a correction with no content check at all. Refused before a single
   * row is read, because a decision nobody can act on safely should stop the
   * run while somebody is still looking at the output — not become one
   * skipped row in a count of fifty thousand.
   */
  await query(
    `UPDATE wh_quarantine_decisions SET payload = '{"warehouse":"WH-02"}'::jsonb
      WHERE tab = $1 AND source_row = 3 AND reason = 'NO_WAREHOUSE'`, [TAB]);
  let unguarded = '';
  try { unguarded = importer('--apply', ...WINDOW); }
  catch (e: any) { unguarded = String(e?.message ?? e); }
  check('a correction carrying no content check is refused outright',
    /BLOCKED/.test(unguarded) && /expect/.test(unguarded),
    unguarded.split('\n').filter((l) => /BLOCKED/.test(l)).join(' | '));
  eq('and it wrote nothing on its way out', await count(), 2);

  rmSync(dir, { recursive: true, force: true });

  /* ===================================================================== */
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { failures.forEach((f) => console.log(`  - ${f}`)); process.exitCode = 1; }
}

run().catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => closeDb());
