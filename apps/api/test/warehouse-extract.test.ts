/**
 * The extractor, driven against a stub workbook.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-extract.test.ts
 *
 * The stub is the point, not a compromise. What has to be proven here is how
 * the extractor behaves at the edges of a tab — the pre-filled formula block
 * beneath the data, a gap of blank rows in the middle, a row missing the
 * column that identifies it, a header that has moved, a tab under its other
 * spelling — and a real spreadsheet cannot be made to hold all of those on
 * demand. A stub can, and it can hold them again next week.
 *
 * It also means this suite reaches no Google API, which is what lets it run
 * anywhere and keeps it incapable of touching a live workbook.
 *
 * Against a real PostgreSQL, though: the staging tables' own constraints —
 * one row per source row per run, rows deleted with their run — are half of
 * what makes a re-extract safe, and a mock would prove nothing about them.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { query, one, closeDb } from '../src/common/db';
import { extractTab, classify, parseArgs } from '../src/modules/warehouse/migration/extract';
import { ExtractTab } from '../src/modules/warehouse/migration/tabs-to-extract';
import { TX_TAB } from '../src/modules/warehouse/sheets/tabs';
import { WarehouseSheetClient } from '../src/modules/warehouse/sheets/warehouse-sheet.client';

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

/**
 * A workbook that answers like the real client and counts what was asked of
 * it, so the windowing can be observed rather than assumed.
 */
class StubSheet {
  reads: Array<[string, string | undefined]> = [];
  constructor(
    private readonly grid: Record<string, any[][]>,
    private readonly headerRows: Record<string, number> = {},
  ) {}

  headerRow(tab: string) { return this.headerRows[tab] ?? 1; }

  async readHeader(tab: string) {
    const r = this.headerRow(tab);
    return (this.grid[tab]?.[r - 1] ?? []).map((h: any) => String(h ?? '').trim());
  }

  /** `range` is always `from:to` whole rows, as the extractor sends it. */
  async read(tab: string, range?: string) {
    this.reads.push([tab, range]);
    const rows = this.grid[tab] ?? [];
    if (!range) return rows;
    const [from, to] = range.split(':').map(Number);
    const out: any[][] = [];
    for (let r = from; r <= to; r++) out.push(rows[r - 1] ?? []);
    /* The Sheets API trims trailing empty rows off a response. Reproduced,
       because an extractor that only works against an API that pads would
       break on the real one. */
    while (out.length && out[out.length - 1].every((c: any) => c === '' || c == null)) out.pop();
    return out;
  }
}

const newRun = async (source: 'test' | 'production' = 'test') =>
  (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ($1,'stub') RETURNING id`, [source]))!.id as string;

const stagedRows = (runId: string, tab: string) =>
  query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE run_id = $1 AND tab = $2 ORDER BY source_row`, [runId, tab]);

async function main() {
  const runs: string[] = [];

  /* ----------------------------------------------------- argument guards -- */
  await section('The command refuses what it cannot be sure about');
  {
    eq('source defaults to test, never production', parseArgs([]).source, 'test');
    check('a production run is not implied by anything',
      parseArgs(['--source=production']).confirmProduction === false);
    check('--confirm-production is recognised',
      parseArgs(['--source=production', '--confirm-production']).confirmProduction === true);

    let threw = '';
    try { parseArgs(['--source=live']); } catch (e: any) { threw = e.message; }
    check('an unknown source is refused rather than treated as test',
      threw.includes('must be'), threw);

    threw = '';
    try { parseArgs(['--window=0']); } catch (e: any) { threw = e.message; }
    check('a nonsense window is refused', threw.includes('positive'), threw);

    eq('tabs are split on commas',
      parseArgs(['--tabs=Rolls Lots,Keys']).only, ['Rolls Lots', 'Keys']);
  }

  /* -------------------------------------------------- what counts as data -- */
  await section('Data, an abandoned row, and the pre-filled block are three things');
  {
    /* The ledger as `tabs-to-extract` describes it: the date identifies the
       row, and item/quantities/place are what make it a movement. */
    const ledger: ExtractTab = {
      tab: TX_TAB, probe: 0, substantive: [1, 8, 9, 10, 11, 12], note: '',
    };
    const row = (f: Record<number, string>) => {
      const a = new Array(21).fill('');
      for (const [i, v] of Object.entries(f)) a[Number(i)] = v;
      return a;
    };

    eq('a row with a date is data',
      classify(row({ 0: '2026-01-04', 1: 'Moon Dust Scarf' }), ledger), 'data');
    eq('a row with nothing in it is blank', classify(row({}), ledger), 'blank');

    /*
     * The row shape that made the first version of this wrong.
     *
     * Taken from the live Test Sheet: 26,502 of the ledger's rows look like
     * this below the last entry. Column H evaluates to `false` and column O
     * holds the last data-entry name copied down, so a test asking "did a
     * person type anything here" answered yes for every one of them and sent
     * 43% of the tab to quarantine.
     */
    eq('a pre-filled formula row is blank, however much is in it',
      classify(row({ 7: 'false', 13: '0', 14: 'Moataz', 17: '0', 19: '12' }), ledger),
      'blank');

    /* And the row that must never be mistaken for one: a kind and a patch,
       no date. No stock impact, but somebody abandoned it mid-entry and that
       is a question, not a blank. */
    eq('a row with real content and no date is an orphan, not a blank',
      classify(row({ 6: '526', 7: 'false', 12: 'Transfer', 14: 'Moataz' }), ledger),
      'orphan');
    eq('so is one with stock but no date',
      classify(row({ 1: 'Moon Dust Scarf', 8: '10' }), ledger), 'orphan');

    /* A tab with nothing pre-filled beneath it has no middle case. */
    eq('with no probe, any value is data',
      classify(row({ 13: 'x' }), { tab: 'x', note: '' }), 'data');
    eq('and no value is blank', classify(row({}), { tab: 'x', note: '' }), 'blank');
  }

  /* ------------------------------------------------------- the extraction -- */
  await section('A tab is taken whole, whatever its shape');
  {
    const runId = await newRun(); runs.push(runId);
    const spec: ExtractTab = { tab: 'Probe Tab', probe: 0, note: '' };

    /* Read in windows of two, this lays out as:
         2-3  alpha, beta        both data
         4-5  blank, blank       the whole window is empty
         6-7  blank, gamma       a blank the API does return, because data
                                 follows it inside the same window
         8-8  delta
       which is every case that matters in one tab. */
    const rows: any[][] = [['Date', 'Item', 'Qty']];
    rows.push(['2026-01-01', 'alpha', 1]);        // row 2
    rows.push(['2026-01-02', 'beta', 2]);         // row 3
    rows.push(['', '', '']);                      // row 4 — blank
    rows.push([]);                                // row 5 — blank
    rows.push(['', '', '']);                      // row 6 — blank
    rows.push(['2026-01-07', 'gamma', 3]);        // row 7 — AFTER the gap
    rows.push(['2026-01-08', 'delta', 4]);        // row 8
    const sheet = new StubSheet({ 'Probe Tab': rows });

    const r = await extractTab(sheet as any, runId, spec, 'Probe Tab', 8, 2);
    eq('every row carrying data is taken', r.rows, 4);
    /* Only the blanks the API hands back can be counted — it trims the ones
       trailing a response, so the empty window above contributes none. The
       count is a note for the operator, never a total of the tab. */
    eq('a blank row among data is counted and not stored', r.blank, 1);

    const staged = await stagedRows(runId, 'Probe Tab');
    eq('the header is stored at its own row number',
      [staged[0].source_row, staged[0].cells], [1, ['Date', 'Item', 'Qty']]);
    eq('source row numbers are the sheet\'s own, gaps included',
      staged.map((s) => s.source_row), [1, 2, 3, 7, 8]);
    /* The one that matters most: a window of blank rows is not the end of
       the tab. Rows 4 and 5 form a window that comes back completely empty,
       and an extractor that took that for the end would silently lose
       everything below it — here, a third of the data. */
    eq('data after a wholly blank window is still taken',
      staged[3].cells, ['2026-01-07', 'gamma', '3']);
    eq('and so is everything after that', staged[4].cells,
      ['2026-01-08', 'delta', '4']);
    eq('cells are stored as text, uninterpreted', staged[1].cells,
      ['2026-01-01', 'alpha', '1']);

    check('the read was windowed rather than taken in one request',
      sheet.reads.filter(([, range]) => !!range && range !== '1:1').length >= 3,
      JSON.stringify(sheet.reads));
  }

  /* ----------------------------------------------------------- quarantine -- */
  await section('Nothing is dropped on the way past');
  {
    const runId = await newRun(); runs.push(runId);
    const spec: ExtractTab = { tab: 'Probe Tab', probe: 0, note: '' };
    const sheet = new StubSheet({
      'Probe Tab': [
        ['Date', 'Item', 'Qty'],
        ['2026-01-01', 'alpha', 1],
        ['', 'orphan with no date', 7],   // typed content, no identifying column
      ],
    });

    const r = await extractTab(sheet as any, runId, spec, 'Probe Tab', 3, 5000);
    eq('the good row is staged', r.rows, 1);
    eq('the row with no date is quarantined, not dropped', r.quarantined, 1);

    const q = await query<any>(
      `SELECT reason, source_row, cells FROM wh_import_quarantine
        WHERE run_id = $1`, [runId]);
    eq('quarantine says why', q[0].reason, 'NO_PROBE_VALUE');
    eq('and keeps the row whole, at its real position',
      [q[0].source_row, q[0].cells], [3, ['', 'orphan with no date', '7']]);
  }

  await section('A header that has moved is reported, not obeyed and not fatal');
  {
    const runId = await newRun(); runs.push(runId);
    /* The real ledger shape, with a column inserted so the names no longer
       line up with the indexes the module writes against. */
    const header = ['Date', 'SOMETHING NEW', 'Item Name', 'National Order #'];
    const sheet = new StubSheet({
      [TX_TAB]: [header, ['2026-01-01', 'x', 'alpha', '#1']],
    });
    const spec: ExtractTab = { tab: TX_TAB, probe: 0, note: '' };

    const r = await extractTab(sheet as any, runId, spec, TX_TAB, 2, 5000);
    check('the data is still extracted — it is stored positionally', r.rows === 1);
    check('and the mismatch is recorded', r.quarantined >= 1);

    const q = await one<any>(
      `SELECT reason, detail FROM wh_import_quarantine
        WHERE run_id = $1 AND reason = 'HEADER_SHAPE'`, [runId]);
    check('quarantined as a header problem', !!q);
    check('naming the column and what was found there',
      JSON.stringify(q.detail).includes('Item Name'), JSON.stringify(q.detail));
  }

  /* ------------------------------------------------------- re-runnability -- */
  await section('Running it again replaces, rather than doubles');
  {
    const runId = await newRun(); runs.push(runId);
    const spec: ExtractTab = { tab: 'Probe Tab', probe: 0, note: '' };

    const first = new StubSheet({
      'Probe Tab': [['Date', 'Item'], ['2026-01-01', 'alpha'], ['2026-01-02', 'beta']],
    });
    await extractTab(first as any, runId, spec, 'Probe Tab', 3, 5000);
    eq('three rows after the first pass, header included',
      (await stagedRows(runId, 'Probe Tab')).length, 3);

    /* The sheet has moved on: one row corrected, one removed. */
    const second = new StubSheet({
      'Probe Tab': [['Date', 'Item'], ['2026-01-01', 'alpha corrected']],
    });
    await extractTab(second as any, runId, spec, 'Probe Tab', 2, 5000);
    const staged = await stagedRows(runId, 'Probe Tab');
    eq('the second pass replaces the first entirely', staged.length, 2);
    eq('the corrected value is what is staged',
      staged[1].cells, ['2026-01-01', 'alpha corrected']);
    eq('and the row that went away is gone, not left behind',
      staged.map((s) => s.source_row), [1, 2]);
  }

  await section('A header row that is not row 1');
  {
    const runId = await newRun(); runs.push(runId);
    /* `Creating New Item` leaves row 1 blank and heads row 2. Reading from
       row 1 gives a row of empty strings and a catalogue that looks empty
       rather than wrong. */
    const sheet = new StubSheet(
      { 'Creating New Item': [[], ['Color', 'Products Kind'], ['Blue', 'Scarf']] },
      { 'Creating New Item': 2 },
    );
    const spec: ExtractTab = { tab: 'Creating New Item', probe: 0, note: '' };
    const r = await extractTab(sheet as any, runId, spec, 'Creating New Item', 3, 5000);

    eq('one data row, the blank first row not mistaken for a header', r.rows, 1);
    const staged = await stagedRows(runId, 'Creating New Item');
    eq('the header is stored at row 2', staged[0].source_row, 2);
    eq('and the item below it at row 3',
      [staged[1].source_row, staged[1].cells], [3, ['Blue', 'Scarf']]);
  }

  /* ------------------------------------------------------------ isolation -- */
  await section('Staging is isolated from everything live');
  {
    const runId = runs[0];
    const live = await one<any>(
      `SELECT
         (SELECT COUNT(*) FROM wh_warehouses)::int AS warehouses,
         (SELECT COUNT(*) FROM wh_statuses)::int   AS statuses,
         (SELECT COUNT(*) FROM wh_sheet_events)::int AS queued,
         (SELECT COUNT(*) FROM wh_movements)::int  AS movements,
         (SELECT COUNT(*) FROM wh_rolls)::int      AS rolls`);

    /*
     * The extractor writes to `wh_import_*` and nothing else.
     *
     * Asserted as "the live tables are as the migrations left them", not as
     * exact counts. Those were pinned to 12 and 16, and 0064 adding five
     * quality statuses then failed this test — reading as though the
     * extractor had written to `wh_statuses`, which it had not. A test that
     * fails for the wrong reason costs more than it saves.
     */
    check('the reference seed is intact', live.warehouses > 0 && live.statuses > 0,
      `${live.warehouses} warehouses, ${live.statuses} statuses`);
    eq('nothing was queued to the sheet', live.queued, 0);
    /* The domain tables are what extraction must not touch. */
    eq('no movement was posted', live.movements, 0);
    eq('no roll was created', live.rolls, 0);

    const run = await one<any>(`SELECT source FROM wh_import_runs WHERE id = $1`, [runId]);
    eq('every run records which sheet it came from', run.source, 'test');
  }

  /* ------------------------------------------------- the workbook is read -- */
  await section('A migration client cannot write to the workbook');
  {
    /*
     * The Real workbook is read-only and the backfill writes to
     * PostgreSQL only.
     *
     * This used to construct a client with a read-only flag and assert
     * that `append`, `appendRows` and `write` were refused by it. There
     * is no flag now and there are no such methods: they were deleted
     * with the rest of the Warehouse Sheets runtime, and the client asks
     * Google only for the `spreadsheets.readonly` scope, which cannot
     * write whatever the code does.
     *
     * So the assertion is stronger and simpler: there is nothing on the
     * class to call. Checked rather than taken on trust, because the
     * thing it prevents is irreversible -- a stray append lands in a
     * workbook that is the business's live record.
     */
    const ro: any = new WarehouseSheetClient(undefined, true);
    for (const what of ['append', 'appendRows', 'write', 'safe']) {
      check(`there is no ${what} to call`,
        typeof ro[what] === 'undefined'
        && typeof (WarehouseSheetClient as any)[what] === 'undefined',
        `${what} is still there`);
    }

    check('and it still reads', typeof ro.read === 'function');

    const source = readFileSync(
      'src/modules/warehouse/sheets/warehouse-sheet.client.ts', 'utf8');
    check('the only scope it asks for is the read-only one',
      source.includes('auth/spreadsheets.readonly')
      && !source.includes("'https://www.googleapis.com/auth/spreadsheets'"),
      'a writable scope is still named in the client');
  }

  /* --------------------------------------------------------------- tidy -- */
  for (const r of runs) await query(`DELETE FROM wh_import_runs WHERE id = $1`, [r]);
  /* Scoped to this suite's own runs: a real extract may be staged in the same
     database, and its rows are not this test's to count or to delete. */
  const left = await one<any>(
    `SELECT COUNT(*)::int AS n FROM wh_import_rows WHERE run_id = ANY($1::uuid[])`,
    [runs]);
  eq('deleting the runs took every staged row with them', left.n, 0);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
