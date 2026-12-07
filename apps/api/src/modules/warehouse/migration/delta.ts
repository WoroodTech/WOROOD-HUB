/**
 * What changed in the workbook between two extraction runs.
 *
 *   npx tsx src/modules/warehouse/migration/delta.ts
 *   npx tsx src/modules/warehouse/migration/delta.ts --base=<runId> --head=<runId>
 *   npx tsx src/modules/warehouse/migration/delta.ts --tabs="Scarves Inventory"
 *   npx tsx src/modules/warehouse/migration/delta.ts --json=delta.json
 *
 * This is the final-delta mechanism for the cutover: the initial backfill runs
 * while the Sheet is still live, and everything written to the Sheet after
 * that extraction has to be found and imported before writes move to
 * PostgreSQL. This finds it.
 *
 * It reads two runs already in `wh_import_rows` and writes nothing anywhere
 * except, optionally, a JSON report. It never touches Google.
 *
 * ## Why not `updated_at`, and why not the row number
 *
 * **There is no `updated_at`.** A Google Sheets grid carries no per-row
 * modification time that the Sheets API will give us. There is a per-file
 * `modifiedTime` in Drive, which says the workbook changed and nothing about
 * which of sixty thousand rows did. Nothing to build on.
 *
 * **The row number is not an identity.** This is the trap, and it is not
 * hypothetical. `wh_movements` has a UNIQUE index on
 * `(source_spreadsheet_id, source_tab, source_row)`, which is what makes a
 * re-import idempotent. Delete one row in the middle of the ledger and every
 * row below it moves up by one. Row 40,000 now holds what row 40,001 held.
 * Re-importing then does the worst possible thing: the unique index **rejects
 * the row as already imported**, so the shifted content is silently never
 * written, and the ledger keeps the old content under that number for ever.
 * No error, no count, nothing to notice.
 *
 * So this compares **content**, and treats the row number as a locator rather
 * than a key. A row that moved is reported as moved, not as one deletion and
 * one insertion, and a move is reported loudly because of what it does to the
 * import key.
 *
 * ## How the comparison is done
 *
 * Each row is reduced to a fingerprint: its cells, each trimmed with internal
 * whitespace collapsed, joined with a separator that cannot occur in a cell.
 * Nothing is parsed — no dates, no numbers. The extractor stores the sheet's
 * own text and so does this; interpreting a value here would mean two rows
 * that render differently could compare equal, which is precisely the failure
 * being guarded against.
 *
 * Then, per tab:
 *
 *   1. Fingerprints are counted on both sides, as a multiset — the same row
 *      content legitimately occurs many times (a warehouse receives the same
 *      thing twice in a day), so set logic would lose rows.
 *   2. Rows whose fingerprint and row number both agree are UNCHANGED.
 *   3. Of the rest, equal fingerprints are paired nearest-row-first. Those are
 *      MOVED: same content, new row number.
 *   4. A head row left over at a row number that a base row also left over at
 *      is MODIFIED: an edit in place.
 *   5. Head rows still unpaired are ADDED. Base rows still unpaired are
 *      REMOVED.
 *
 * Pairing nearest-first matters: after a single deletion near the top, tens of
 * thousands of rows shift by exactly one, and pairing them arbitrarily would
 * report a plausible-looking but wrong set of moves.
 *
 * ## What it refuses to call safe
 *
 * MOVED and MODIFIED rows that have **already been imported** cannot be
 * re-imported by `backfill-ledger.ts` as it stands — the unique index stops
 * them. This reports them as BLOCKED and says so in as many words rather than
 * reporting a clean delta that would quietly not apply. Deciding what to do
 * about them is a decision, not a default, and the options differ in what they
 * do to an append-only ledger.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { query, one, closeDb } from '../../../common/db';
import { assertWriteAllowed, describeTarget } from './production-guard';

/* A separator no spreadsheet cell can contain, so two different rows cannot
   fingerprint the same by joining differently. */
const SEP = '\u0001';

const fingerprint = (cells: unknown[]): string =>
  cells.map((c) => String(c ?? '').trim().replace(/\s+/g, ' ')).join(SEP);

interface Row { sourceRow: number; fp: string }

export type Verdict =
  | 'UNCHANGED' | 'MOVED' | 'MODIFIED' | 'ADDED' | 'REMOVED';

export interface TabDelta {
  tab: string;
  base: number;
  head: number;
  unchanged: number;
  moved: Array<{ from: number; to: number }>;
  modified: Array<{ sourceRow: number; before: string; after: string }>;
  added: number[];
  removed: number[];
}

/**
 * The comparison itself, with no database in it so it can be tested directly.
 *
 * Exported for the test suite: the interesting cases — a deletion near the
 * top, a duplicate row, an edit in place — are all expressible as two small
 * arrays, and proving them against two arrays is worth more than proving them
 * against a fixture database.
 */
export function compareTab(tab: string, base: Row[], head: Row[]): TabDelta {
  const byRow = (rs: Row[]) => new Map(rs.map((r) => [r.sourceRow, r]));
  const baseByRow = byRow(base);
  const headByRow = byRow(head);

  const out: TabDelta = {
    tab, base: base.length, head: head.length,
    unchanged: 0, moved: [], modified: [], added: [], removed: [],
  };

  /* 1. Same row number, same content. The overwhelming majority. */
  const baseLeft: Row[] = [];
  const headLeft: Row[] = [];
  for (const h of head) {
    const b = baseByRow.get(h.sourceRow);
    if (b && b.fp === h.fp) out.unchanged++;
    else headLeft.push(h);
  }
  for (const b of base) {
    const h = headByRow.get(b.sourceRow);
    if (!(h && h.fp === b.fp)) baseLeft.push(b);
  }

  /* 2. Equal content at a different row number: a move. Paired nearest-first,
        because one deletion shifts everything below it by exactly one and any
        other pairing would invent a scatter of moves that did not happen. */
  const pool = new Map<string, number[]>();
  for (const b of baseLeft) {
    if (!pool.has(b.fp)) pool.set(b.fp, []);
    pool.get(b.fp)!.push(b.sourceRow);
  }
  for (const rows of pool.values()) rows.sort((x, y) => x - y);

  const movedHead = new Set<number>();
  const movedBase = new Set<number>();
  for (const h of headLeft) {
    const rows = pool.get(h.fp);
    if (!rows?.length) continue;
    let bestAt = 0;
    for (let i = 1; i < rows.length; i++) {
      if (Math.abs(rows[i] - h.sourceRow) < Math.abs(rows[bestAt] - h.sourceRow)) {
        bestAt = i;
      }
    }
    const from = rows.splice(bestAt, 1)[0];
    out.moved.push({ from, to: h.sourceRow });
    movedHead.add(h.sourceRow);
    movedBase.add(from);
  }

  /* 3. Still unpaired at a row number both sides still hold: an edit in
        place. Everything else is an addition or a removal. */
  const headRest = headLeft.filter((h) => !movedHead.has(h.sourceRow));
  const baseRest = baseLeft.filter((b) => !movedBase.has(b.sourceRow));
  const baseRestByRow = new Map(baseRest.map((b) => [b.sourceRow, b]));
  const takenBase = new Set<number>();

  for (const h of headRest) {
    const b = baseRestByRow.get(h.sourceRow);
    if (b) {
      out.modified.push({ sourceRow: h.sourceRow, before: b.fp, after: h.fp });
      takenBase.add(b.sourceRow);
    } else out.added.push(h.sourceRow);
  }
  for (const b of baseRest) {
    if (!takenBase.has(b.sourceRow)) out.removed.push(b.sourceRow);
  }

  out.moved.sort((a, b) => a.from - b.from);
  out.added.sort((a, b) => a - b);
  out.removed.sort((a, b) => a - b);
  return out;
}

/* ----------------------------------------------------------- main ----- */

const arg = (name: string) => process.argv
  .find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

async function main() {
  /* A report, never a write — but it still prints which database it
     read, because a delta quoted against the wrong one is worse than
     no delta. `writing: false` never throws, including on production. */
  const target = await assertWriteAllowed(false, false, 'read');

  const tabsArg = arg('tabs')?.split(',').map((t) => t.trim()).filter(Boolean);

  /* Default to the two most recent runs, which is what a cutover does: the
     backfill's run, and the one taken during the freeze. */
  const runs = await query<{ id: string; started_at: Date; spreadsheet_id: string }>(
    `SELECT id, started_at, spreadsheet_id FROM wh_import_runs
      ORDER BY started_at DESC LIMIT 20`);
  const baseId = arg('base') ?? runs[1]?.id;
  const headId = arg('head') ?? runs[0]?.id;

  if (!baseId || !headId) {
    throw new Error(
      'Two extraction runs are needed and this database has '
      + `${runs.length}. Run extract.ts twice, or name them with `
      + '--base= and --head=.');
  }
  if (baseId === headId) {
    throw new Error('--base and --head are the same run.');
  }

  const baseRun = runs.find((r) => r.id === baseId);
  const headRun = runs.find((r) => r.id === headId);
  if (baseRun && headRun && baseRun.spreadsheet_id !== headRun.spreadsheet_id) {
    throw new Error(
      'Those two runs read different workbooks:\n'
      + `  base  ${baseRun.spreadsheet_id}\n`
      + `  head  ${headRun.spreadsheet_id}\n`
      + 'A delta between two different documents is not a delta.');
  }

  console.log('\nWorkbook delta');
  console.log(`  database     ${describeTarget(target)}`);
  console.log(`  base run     ${baseId}`
    + (baseRun ? `  ${baseRun.started_at.toISOString()}` : ''));
  console.log(`  head run     ${headId}`
    + (headRun ? `  ${headRun.started_at.toISOString()}` : ''));
  console.log('  reads nothing from Google and writes nothing anywhere.\n');

  const tabs = (await query<{ tab: string }>(
    `SELECT DISTINCT tab FROM wh_import_rows WHERE run_id = ANY($1) ORDER BY tab`,
    [[baseId, headId]])).map((r) => r.tab)
    .filter((t) => !tabsArg || tabsArg.includes(t));

  const load = async (runId: string, tab: string): Promise<Row[]> =>
    (await query<{ source_row: number; cells: unknown[] }>(
      `SELECT source_row, cells FROM wh_import_rows
        WHERE run_id = $1 AND tab = $2 ORDER BY source_row`, [runId, tab]))
      .map((r) => ({ sourceRow: r.source_row, fp: fingerprint(r.cells) }));

  const deltas: TabDelta[] = [];
  for (const tab of tabs) {
    deltas.push(compareTab(tab, await load(baseId, tab), await load(headId, tab)));
  }

  console.log('  tab                       base     head  unchg  '
    + 'added  remvd  moved  modif');
  for (const d of deltas) {
    console.log('  ' + d.tab.padEnd(22)
      + String(d.base).padStart(8)
      + String(d.head).padStart(9)
      + String(d.unchanged).padStart(7)
      + String(d.added.length).padStart(7)
      + String(d.removed.length).padStart(7)
      + String(d.moved.length).padStart(7)
      + String(d.modified.length).padStart(7));
  }

  const totals = deltas.reduce((a, d) => ({
    added: a.added + d.added.length,
    removed: a.removed + d.removed.length,
    moved: a.moved + d.moved.length,
    modified: a.modified + d.modified.length,
  }), { added: 0, removed: 0, moved: 0, modified: 0 });

  console.log(`\n  ${totals.added} added · ${totals.removed} removed · `
    + `${totals.moved} moved · ${totals.modified} modified`);

  /* ------------------------------------------------- the key hazard -- */
  /*
   * A moved or modified row that is already in the ledger cannot be corrected
   * by re-importing it: the unique index on (spreadsheet, tab, source_row)
   * refuses it, and refuses it silently. Counting these is the whole reason
   * this command exists, so it is counted against the ledger rather than
   * assumed to be zero.
   */
  const spreadsheet = headRun?.spreadsheet_id ?? null;
  let blocked = 0;
  const blockedDetail: string[] = [];

  if (spreadsheet) {
    for (const d of deltas) {
      const touched = [
        ...d.moved.map((m) => m.to),
        ...d.modified.map((m) => m.sourceRow),
      ];
      if (!touched.length) continue;
      const hit = await one<{ n: string }>(
        `SELECT count(*)::text n FROM wh_movements
          WHERE source_spreadsheet_id = $1 AND source_tab = $2
            AND source_row = ANY($3)`, [spreadsheet, d.tab, touched]);
      const n = Number(hit?.n ?? 0);
      if (n) {
        blocked += n;
        blockedDetail.push(`${d.tab}: ${n}`);
      }
    }
  }

  console.log('\n--------------------------------------------------------');
  if (blocked) {
    console.log(`  ${blocked} of those rows are ALREADY IN THE LEDGER at a row`);
    console.log('  number whose content has since changed.');
    console.log('    ' + blockedDetail.join('   '));
    console.log('');
    console.log('  Re-importing will NOT fix them. The unique index on');
    console.log('  (spreadsheet, tab, source_row) rejects the row as already');
    console.log('  imported, so the new content is never written and nothing');
    console.log('  reports a failure. This needs a decision before cutover,');
    console.log('  not a re-run.');
  } else {
    console.log('  No moved or modified row is already in the ledger, so the');
    console.log('  additions can be imported by row number safely.');
  }
  console.log('--------------------------------------------------------');

  const jsonAt = arg('json');
  if (jsonAt) {
    writeFileSync(jsonAt, JSON.stringify({
      id: randomUUID(), at: new Date().toISOString(),
      database: describeTarget(target), spreadsheet,
      base: baseId, head: headId, totals, blocked, deltas,
    }, null, 2));
    console.log(`\n  written to ${jsonAt}`);
  }
  console.log('');
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
