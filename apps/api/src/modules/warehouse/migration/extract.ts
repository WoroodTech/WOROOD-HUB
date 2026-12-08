/**
 * Step 1 — read the warehouse workbook into staging.
 *
 *   npx tsx src/modules/warehouse/migration/extract.ts
 *   npx tsx src/modules/warehouse/migration/extract.ts --tabs="Rolls Lots"
 *
 * One command, run by hand. It reads the tabs in `tabs-to-extract.ts` into
 * `wh_import_rows` exactly as they are — every cell as text, in a jsonb array,
 * with the row's real position in the sheet beside it — and interprets none of
 * it. Nothing is parsed, nothing is matched, nothing is written to a domain
 * table. Those are later steps, and keeping them later is what lets this one
 * succeed against values it has never seen.
 *
 * It is the first step because of what it buys: once the workbook is in
 * PostgreSQL, every question after it can be asked in SQL against a local
 * database instead of against Google, and asked again as many times as the
 * answer needs revising.
 *
 * ## What it will not do
 *
 * **It does not write to the spreadsheet.** It holds no append path at all. A
 * migration that edits its own source cannot be re-run against it.
 *
 * **It does not touch a live table.** Only `wh_import_*`. The Sheet stays the
 * source of truth until the cutover and nothing here brings that date closer.
 *
 * **It will not read production into a database by accident.** `--source`
 * defaults to `test` and a production run needs `--source=production` and
 * `--confirm-production` together, typed out. It also refuses to write to a
 * database that looks like production unless that flag is set, so getting it
 * backwards is impossible rather than merely discouraged. Every run records
 * which it was, so no count can later be quoted as a baseline without its
 * provenance attached.
 *
 * ## What it assumes about the data: nothing
 *
 * No row count, no expected shape, no limit, no fixed number of anything. It
 * reads whatever each tab contains. The Test Sheet and the Real Sheet differ
 * in size by an unknown factor and this has no opinion about it: reads are
 * windowed, inserts are batched, and memory is flat in the size of the tab.
 *
 * A tab whose columns have moved is still extracted — the cells are stored
 * positionally, so the raw copy is correct whatever the header says — and the
 * mismatch is written to `wh_import_quarantine` for a decision. Refusing to
 * extract would leave the data in Google, which helps nobody; coercing it
 * silently is the thing this migration is most determined not to do.
 */
import { randomUUID } from 'node:crypto';
import { WarehouseSheetClient } from '../sheets/warehouse-sheet.client';
import { config } from '../../../common/config';
import { query, one, closeDb } from '../../../common/db';
import { TABS_TO_EXTRACT, DERIVED_TABS, ExtractTab } from './tabs-to-extract';
import {
  TX_TAB, TX_SHAPE, ITEMS_TAB, ITEMS_SHAPE,
  ROLLS_REGISTER_TAB, ROLLS_REGISTER_SHAPE,
  ROLLS_BATCHES_TAB, ROLLS_BATCHES_SHAPE,
  RETURN_ISSUES_TAB, RETURN_ISSUES_SHAPE,
  PATCH_LOG_TAB, PATCH_LOG_SHAPE,
  CHANGE_TAB, CHANGE_SHAPE,
} from '../sheets/tabs';

/**
 * The header maps the module already checks before it writes.
 *
 * Reused rather than restated: a second copy of where the columns are would
 * be a second thing to keep in step, and the whole reason this check exists is
 * that the two had already drifted apart once.
 */
const SHAPES: Record<string, Record<string, number>> = {
  [TX_TAB]: TX_SHAPE,
  [ITEMS_TAB]: ITEMS_SHAPE,
  [ROLLS_REGISTER_TAB]: ROLLS_REGISTER_SHAPE,
  [ROLLS_BATCHES_TAB]: ROLLS_BATCHES_SHAPE,
  [RETURN_ISSUES_TAB]: RETURN_ISSUES_SHAPE,
  [PATCH_LOG_TAB]: PATCH_LOG_SHAPE,
  [CHANGE_TAB]: CHANGE_SHAPE,
};

/** Rows per Sheets request. */
const WINDOW = 5000;
/** Rows per INSERT. */
const BATCH = 500;

/**
 * Database names that mean production.
 *
 * Deliberately a prefix match on the real name rather than a list of exact
 * ones: a replica or a dated copy — `worood_hub_2026_11` — is production data
 * and must trip the same guard.
 *
 * The database's own name, and NOT `NODE_ENV`. That was the first version of
 * this check and it was wrong in a way worth recording, because it is the
 * failure mode this whole guard exists to avoid. Development machines here
 * carry `NODE_ENV=production` in their `.env`, so the guard refused every
 * rehearsal; the only way to get any work done would have been to pass
 * `--confirm-production` — on a rehearsal, every time, until it became a habit
 * and then a reflex on the one run where it mattered. A guard that cries wolf
 * is worse than no guard at all, because it trains the override.
 *
 * `current_database()` cannot be wrong about which database is being written
 * to, which is the only question being asked.
 */
import { PRODUCTION_DB } from './production-guard';

export interface Options {
  source: 'test' | 'production';
  confirmProduction: boolean;
  only: string[] | null;
  window: number;
  /**
   * Which workbook to read, for this run only.
   *
   * How the Real Sheet is read at backfill time: the operator supplies its
   * id, the run records it, and the deployment's own configuration is never
   * touched — so the running application keeps reading what it always read.
   */
  spreadsheetId: string | null;
}

export function parseArgs(argv: string[]): Options {
  const get = (name: string): string | undefined => {
    const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (!hit) return undefined;
    return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : '';
  };

  const source = (get('source') ?? 'test').trim();
  if (source !== 'test' && source !== 'production') {
    throw new Error(`--source must be "test" or "production", not "${source}".`);
  }

  const only = get('tabs');
  const window = Number(get('window') ?? WINDOW);
  if (!Number.isFinite(window) || window < 1) {
    throw new Error(`--window must be a positive number, not "${get('window')}".`);
  }

  return {
    source,
    confirmProduction: get('confirm-production') !== undefined,
    only: only ? only.split(',').map((s) => s.trim()).filter(Boolean) : null,
    window,
    spreadsheetId: get('spreadsheet')?.trim() || null,
  };
}

/**
 * Refuse before reading anything, not halfway through.
 *
 * Both halves are checked because they fail differently: pointing at the Real
 * Sheet while calling the run a rehearsal poisons the baseline, and pointing a
 * rehearsal at the production database puts test data in it.
 */
export async function assertTargetIsAllowed(opts: Options): Promise<string> {
  const db = (await one<any>('SELECT current_database() AS name'))!.name as string;
  const looksProduction = PRODUCTION_DB.test(db);

  if (opts.source === 'production' && !opts.confirmProduction) {
    throw new Error(
      'A production extract is the migration itself, not a rehearsal.\n'
      + '  Re-run with --source=production --confirm-production if that is '
      + 'genuinely what this is.');
  }

  if (looksProduction && !opts.confirmProduction) {
    throw new Error(
      `Refusing to write staging rows into "${db}", which looks like `
      + 'production.\n'
      + '  Point DATABASE_URL at a development database, or pass '
      + '--confirm-production if this is the backfill.');
  }

  return db;
}

/** A cell as staging holds it: text, trimmed, never interpreted. */
const cell = (v: unknown): string =>
  v === null || v === undefined ? '' : String(v).trim();

/**
 * What kind of row is this?
 *
 * Three answers, and the distinction between the last two is the one that
 * matters. `blank` is the pre-filled formula block and is skipped in its tens
 * of thousands. `orphan` is a row with real content and no identifying value —
 * a movement with no date — which is a decision somebody has to make and is
 * never skipped. `data` is everything the tab is actually for.
 *
 * A tab with no probe has no middle case: there is nothing to be missing, so a
 * row either carries something or it does not.
 */
export type RowKind = 'data' | 'orphan' | 'blank';

export function classify(cells: string[], spec: ExtractTab): RowKind {
  const filled = (i: number) => cells[i] !== undefined && cells[i] !== '';

  if (spec.probe !== undefined && filled(spec.probe)) return 'data';

  const cols = spec.substantive ?? cells.map((_, i) => i);
  const hasSubstance = cols.some(filled);

  if (spec.probe === undefined) return hasSubstance ? 'data' : 'blank';
  return hasSubstance ? 'orphan' : 'blank';
}

async function flush(runId: string, tab: string, rows: Array<[number, string[]]>) {
  if (!rows.length) return;
  const values: string[] = [];
  const params: any[] = [runId, tab];
  let p = 3;
  for (const [sourceRow, cells] of rows) {
    values.push(`($1, $2, $${p++}, $${p++}::jsonb)`);
    params.push(sourceRow, JSON.stringify(cells));
  }
  /* Re-runnable at row level as well as tab level: a window retried after a
     network failure replaces what it wrote rather than colliding with it. */
  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ${values.join(', ')}
     ON CONFLICT (run_id, tab, source_row) DO UPDATE SET cells = EXCLUDED.cells`,
    params);
}

async function quarantine(
  runId: string, tab: string, sourceRow: number,
  reason: string, detail: any, cells: string[],
) {
  await query(
    `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, detail, cells)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)`,
    [runId, tab, sourceRow, reason, JSON.stringify(detail), JSON.stringify(cells)]);
}

/**
 * One tab, start to finish.
 *
 * Returns what was taken, so the run's summary is counted rather than claimed.
 */
export async function extractTab(
  sheet: WarehouseSheetClient, runId: string, spec: ExtractTab,
  title: string, gridRows: number, windowSize: number,
): Promise<{ rows: number; blank: number; quarantined: number }> {
  /* Replace, do not add to. A tab extracted twice in one run is the second
     read, not the two of them interleaved. */
  await query(`DELETE FROM wh_import_rows WHERE run_id = $1 AND tab = $2`,
    [runId, spec.tab]);
  await query(`DELETE FROM wh_import_quarantine WHERE run_id = $1 AND tab = $2`,
    [runId, spec.tab]);

  let quarantined = 0;

  /* The header, stored as a row of its own at its real position, so the
     transform can read the columns out of staging rather than needing the
     workbook open beside it. */
  const headerRow = sheet.headerRow(title);
  const header = await sheet.readHeader(title);
  await flush(runId, spec.tab, [[headerRow, header.map(cell)]]);

  /* The check the module already makes before it writes. A mismatch is
     reported and the extraction continues: the cells are stored positionally,
     so the raw copy is right whatever the header says, and leaving the data in
     Google helps nobody. */
  const shape = SHAPES[spec.tab];
  if (shape) {
    const wrong = Object.entries(shape)
      .filter(([name, i]) =>
        String(header[i] ?? '').trim().toLowerCase() !== name.trim().toLowerCase())
      .map(([name, i]) => ({ column: i, expected: name, found: header[i] ?? '' }));
    if (wrong.length) {
      await quarantine(runId, spec.tab, headerRow, 'HEADER_SHAPE',
        { wrong }, header.map(cell));
      quarantined++;
      console.log(`    ! header does not match: `
        + wrong.map((w) => `col ${w.column} expected "${w.expected}", found "${w.found}"`)
          .join('; '));
    }
  }

  let rows = 0, blank = 0;
  let buffer: Array<[number, string[]]> = [];

  /* Windowed to the grid's height rather than read whole.
   *
   * The bound is the grid, not a guess at how much data there is, and a window
   * that comes back empty does not end the read — a gap of blank rows in the
   * middle of a tab is not the end of the tab, and stopping at one would
   * silently truncate the import. */
  for (let from = headerRow + 1; from <= gridRows; from += windowSize) {
    const to = Math.min(from + windowSize - 1, gridRows);
    const values = await sheet.read(title, `${from}:${to}`);

    for (let i = 0; i < values.length; i++) {
      const sourceRow = from + i;
      const cells = (values[i] ?? []).map(cell);

      const kind = classify(cells, spec);

      if (kind === 'blank') { blank++; continue; }

      /* Real content, but not in the column that identifies the row. Kept
         whole, with its position, because a movement with no date is a
         decision somebody has to make and not a row to drop on the way past. */
      if (kind === 'orphan') {
        await quarantine(runId, spec.tab, sourceRow, 'NO_PROBE_VALUE',
          { probeColumn: spec.probe, substantive: spec.substantive }, cells);
        quarantined++;
        continue;
      }

      buffer.push([sourceRow, cells]);
      rows++;
      if (buffer.length >= BATCH) { await flush(runId, spec.tab, buffer); buffer = []; }
    }
  }

  await flush(runId, spec.tab, buffer);
  return { rows, blank, quarantined };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const db = await assertTargetIsAllowed(opts);

  /* Read-only: the extractor reads the workbook and must never write to
     it. See WarehouseSheetClient's scope note. */
  const sheet = new WarehouseSheetClient(opts.spreadsheetId ?? undefined, true);
  if (!sheet.configured) {
    throw new Error(
      'The warehouse spreadsheet is not configured on this machine. '
      + 'WAREHOUSE_SPREADSHEET_ID and WAREHOUSE_SA_KEY_B64 are both needed.');
  }

  console.log(`\nWarehouse extract`);
  console.log(`  source       ${opts.source}`
    + (opts.source === 'test' ? '   (a rehearsal — no figure from it is a baseline)' : ''));
  console.log(`  spreadsheet  ${sheet.spreadsheetId}`
    + (opts.spreadsheetId ? "   (supplied for this run)" : ""));
  console.log(`  database     ${db}`);

  /* Discover what the workbook has rather than assume the twenty names this
     code knows. A renamed tab is then reported instead of read as empty. */
  const present = await sheet.tabs();
  const byTitle = new Map(present.map((t) => [t.title, t]));

  const runId = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id) VALUES ($1,$2) RETURNING id`,
    [opts.source, sheet.spreadsheetId]))!.id as string;
  console.log(`  run          ${runId}\n`);

  /*
   * `--tabs` is matched loosely, and it has to be.
   *
   * The names are the workbook's, and the workbook's are not tidy: the
   * opening-stock tab is ` Warehouses Summury`, with a LEADING SPACE. The
   * argument parser trims each entry — as any shell and any person would —
   * so an operator typing the name exactly as it appears in Google still
   * ended up with `Warehouses Summury` and got "Not a tab this extracts",
   * naming a tab that is plainly there. Matching on case and inner spacing
   * only, with the exact name still winning, means both spellings select it
   * and nothing else becomes ambiguous.
   */
  const loose = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const wanted = opts.only
    ? TABS_TO_EXTRACT.filter(
      (t) => opts.only!.some((n) => n === t.tab || loose(n) === loose(t.tab)))
    : TABS_TO_EXTRACT;
  if (opts.only) {
    const unknown = opts.only.filter(
      (n) => !TABS_TO_EXTRACT.some(
        (t) => t.tab === n || loose(t.tab) === loose(n)));
    if (unknown.length) {
      throw new Error(`Not a tab this extracts: ${unknown.join(', ')}\n`
        + `  Known: ${TABS_TO_EXTRACT.map((t) => JSON.stringify(t.tab)).join(', ')}`);
    }
  }

  let totalRows = 0, totalQuarantined = 0;
  const missing: string[] = [];
  /* Tabs the application writes but the Real workbook has never had.
     Reported, never counted against completeness. */
  const absentOptional: string[] = [];
  let failed = 0;

  for (const spec of wanted) {
    /* The live workbook spells the roll catalogue `Rolls Summury`. Resolved
       against the file, not guessed. */
    const title = [spec.tab, ...(spec.aliases ?? [])].find((t) => byTitle.has(t));
    if (!title) {
      if (spec.optional) {
        console.log(`  ${spec.tab.padEnd(22)} not in this workbook `
          + '(application tab, optional)');
        absentOptional.push(spec.tab);
      } else {
        console.log(
          `  ${spec.tab.padEnd(22)} MISSING — not a tab in this workbook`);
        missing.push(spec.tab);
      }
      continue;
    }

    const grid = byTitle.get(title)!.rowCount;
    process.stdout.write(`  ${spec.tab.padEnd(22)} `);
    try {
      const r = await extractTab(sheet, runId, spec, title, grid, opts.window);
      totalRows += r.rows;
      totalQuarantined += r.quarantined;
      console.log(`${String(r.rows).padStart(7)} rows`
        + (r.blank ? `  (${r.blank} blank)` : '')
        + (r.quarantined ? `  ${r.quarantined} quarantined` : '')
        + (title !== spec.tab ? `  [read as "${title}"]` : ''));
    } catch (e: any) {
      failed++;
      console.log(`FAILED — ${e?.message ?? e}`);
    }
  }

  const status = failed ? 'FAILED' : missing.length ? 'INCOMPLETE' : 'DONE';
  await query(
    `UPDATE wh_import_runs
        SET finished_at = now(), status = $2,
            error = $3
      WHERE id = $1`,
    [runId, status,
      missing.length ? `tabs not found: ${missing.join(', ')}` : null]);

  console.log(`\n  ${totalRows} rows into staging across ${wanted.length - missing.length - absentOptional.length - failed} tabs`);
  if (totalQuarantined) console.log(`  ${totalQuarantined} quarantined for a decision`);
  if (missing.length) console.log(`  not found: ${missing.join(', ')}`);
  if (absentOptional.length) {
    console.log('  application tabs this workbook has never had, which is '
      + `expected of the Real book: ${absentOptional.join(', ')}`);
  }
  if (DERIVED_TABS.length) {
    console.log(`  not extracted, because they are rebuilt from the rest: `
      + DERIVED_TABS.join(', '));
  }
  console.log(`  run ${runId} — ${status}\n`);

  await closeDb();
  process.exit(failed ? 1 : 0);
}

/* Only when run as the command. The pieces above are imported by the test,
   which drives them against a stub sheet rather than against Google. */
if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
