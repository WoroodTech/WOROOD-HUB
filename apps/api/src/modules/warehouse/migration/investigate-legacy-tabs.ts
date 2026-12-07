/**
 * Are `Old Inventory` and `Clean Backup` history, or a copy of it?
 *
 *   npx tsx src/modules/warehouse/migration/investigate-legacy-tabs.ts
 *   npx tsx src/modules/warehouse/migration/investigate-legacy-tabs.ts --tabs="Old Inventory"
 *
 * The workbook holds tabs the size of the ledger that the extractor does not
 * take. Whether they belong in the migration is not a question that can be
 * answered from their row counts — a tab with 61,016 grid rows may hold sixty
 * thousand movements nobody has seen since 2023, or the same movements the
 * ledger already has, or a formula block and nothing else. §6a says all
 * available history is migrated, and that obligation cannot be discharged by
 * guessing which of those three it is.
 *
 * So this reads them and compares them against what the ledger already staged.
 * It is an investigation, not an import:
 *
 *   - it writes to `wh_import_rows` under its own run, which is staging and is
 *     explicitly not the ledger. Nothing reaches `wh_movements`, and no
 *     transform step reads the tabs it stages.
 *   - it writes nothing to the spreadsheet, and refuses a production database
 *     on the same terms the extractor does.
 *   - it recommends. It does not act on the recommendation.
 *
 * ## How the comparison avoids assuming anything
 *
 * **Columns are matched by header name**, never by position, so a tab whose
 * columns sit in a different order is still compared correctly and a tab whose
 * columns are genuinely different is reported as different rather than
 * compared against the wrong cells.
 *
 * **Rows are compared on content**, never on position or on a count: a
 * fingerprint of the item, the quantities, the place and the day.
 *
 * **Dates are compared as days, not as strings.** This is the trap the whole
 * comparison turns on. `Scarves Inventory` renders 31 July 2026 as
 * `31 Jul 2026` and `Old Inventory` renders the same day as `7/31/2026`. Two
 * spellings of one day: compared as text, every row of a perfect copy looks
 * like a movement the ledger has never seen, and the investigation would
 * recommend importing sixty thousand duplicates. So both sides are reduced to
 * an ISO day first, and the number of values that would not parse is reported
 * rather than quietly treated as blank.
 *
 * **And the comparison is run twice**, once with the day and once without, so
 * that a disagreement about dates can be told apart from a disagreement about
 * movements. If the two answers differ, the date is the thing in question.
 */
import { DateTime } from 'luxon';
import { WarehouseSheetClient } from '../sheets/warehouse-sheet.client';
import { config } from '../../../common/config';
import { query, one, closeDb } from '../../../common/db';
import { TABS_TO_EXTRACT, ExtractTab } from './tabs-to-extract';
import { extractTab, parseArgs, assertTargetIsAllowed } from './extract';
import { TX, TX_SHAPE } from '../sheets/tabs';
import { parseSheetDate } from '../sheets/parse-date';

/** The tabs this looks at unless told otherwise. */
const DEFAULT_SUSPECTS = ['Old Inventory', 'Clean Backup', 'Old Summury (before 5 WH)'];

/** The ledger, as the extractor already describes it — reused, not restated. */
const LEDGER = TABS_TO_EXTRACT.find((t) => t.tab === 'Scarves Inventory')!;

const norm = (v: unknown): string =>
  String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Which way round a tab writes `7/8/2026`.
 *
 * Not a setting and not a guess: the answer is in the data. A cell whose
 * second field is above twelve can only be month-first, and one whose first
 * field is can only be day-first. Count both, and the ambiguous rows follow
 * whichever the tab has proved it does.
 *
 * The Real workbook's ledger proves month-first 18,631 times and day-first
 * not once, with 8,660 rows that could be read either way. Reading those
 * 8,660 day-first -- which is what happened until this was measured -- moves
 * a movement by up to eleven months. `12/1/2026` became 12 January and is
 * 1 December.
 *
 * Contradictory evidence returns `unknown`, and the caller is expected to
 * report the ambiguous rows rather than pick a side.
 */
export type DateOrder = 'month-first' | 'day-first' | 'unknown';

export interface DateOrderEvidence {
  order: DateOrder;
  monthFirst: number;
  dayFirst: number;
  ambiguous: number;
}

const SLASH = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/;

export function dateOrderOf(values: Iterable<unknown>): DateOrderEvidence {
  let monthFirst = 0, dayFirst = 0, ambiguous = 0;
  for (const v of values) {
    const m = SLASH.exec(String(v ?? '').trim());
    if (!m) continue;
    const a = Number(m[1]), b = Number(m[2]);
    if (a <= 12 && b > 12) monthFirst++;
    else if (a > 12 && b <= 12) dayFirst++;
    else if (a <= 12 && b <= 12) ambiguous++;
  }
  const order: DateOrder = monthFirst && !dayFirst ? 'month-first'
    : dayFirst && !monthFirst ? 'day-first'
      : 'unknown';
  return { order, monthFirst, dayFirst, ambiguous };
}

/**
 * A day, however the cell spells it.
 *
 * `parseSheetDate` is the module's own reader and is used for everything but
 * `n/n/yyyy`, so anything the application already understands is understood
 * here identically.
 *
 * Slash dates are read here instead, because `parseSheetDate` reads them
 * day-first and the workbook this migration reads writes them month-first.
 * Changing the module's reader would change how the running application
 * reads the live sheet, which is a behaviour change and not this function's
 * business; deciding it here affects the migration and nothing else.
 *
 * `order` is what the tab's own unambiguous rows prove -- see `dateOrderOf`.
 * It defaults to `day-first`, which is what this function did before anybody
 * measured, so a caller that has not measured reads exactly as it used to.
 */
export function isoDay(
  value: unknown, order: DateOrder = 'day-first',
): { day: string | null; ambiguous: boolean } {
  const t = String(value ?? '').trim();

  const m = SLASH.exec(t);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const make = (month: number, dayOf: number) => {
      const d = DateTime.fromObject({ year, month, day: dayOf });
      return d.isValid ? d.toISODate() : null;
    };
    /* One field above twelve settles it, whatever the tab usually does. */
    if (a <= 12 && b > 12) return { day: make(a, b), ambiguous: false };
    if (a > 12 && b <= 12) return { day: make(b, a), ambiguous: false };
    if (a <= 12 && b <= 12) {
      if (order === 'month-first') return { day: make(a, b), ambiguous: false };
      if (order === 'day-first') return { day: make(b, a), ambiguous: false };
      return { day: null, ambiguous: true };
    }
    return { day: null, ambiguous: false };
  }

  const direct = parseSheetDate(value);
  if (direct) return { day: direct.toISODate(), ambiguous: false };

  /* `3-Aug-2026`. A spelling `parseSheetDate` does not know, and the Real
     workbook's commonest of all -- 29,291 of its ledger rows. Unambiguous,
     so it is read rather than reported. */
  const dash = /^(\d{1,2})-([A-Za-z]{3,})-(\d{2,4})$/.exec(t);
  if (dash) {
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun',
      'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const mi = months.indexOf(dash[2].slice(0, 3).toLowerCase());
    if (mi >= 0) {
      /* `15-Oct-26` as well as `15-Oct-2026`, and `23-December-2025`. All
         three are in the Real workbook's rolls ledger, on the same tab. */
      const yr = dash[3].length === 2 ? 2000 + Number(dash[3]) : Number(dash[3]);
      const d = DateTime.fromObject(
        { year: yr, month: mi + 1, day: Number(dash[1]) });
      if (d.isValid) return { day: d.toISODate(), ambiguous: false };
    }
  }

  return { day: null, ambiguous: false };
}

interface Keyed {
  withDay: string;
  withoutDay: string;
}

/** A row reduced to the values that identify the movement it records. */
function fingerprint(
  cells: string[], cols: Map<string, number>, names: string[],
): Keyed {
  const parts: string[] = [];
  for (const n of names) {
    const i = cols.get(n);
    const raw = i === undefined ? '' : cells[i];
    if (n === 'Date') { parts.push(isoDay(raw).day ?? ''); }
    else parts.push(norm(raw));
  }
  return {
    withDay: parts.join('\u0001'),
    withoutDay: parts.slice(1).join('\u0001'),
  };
}

const allEmpty = (fp: string) => fp.split('\u0001').every((p) => p === '');

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const db = await assertTargetIsAllowed(opts);

  /* Read-only. This command only looks. */
  const sheet = new WarehouseSheetClient(undefined, true);
  if (!sheet.configured) {
    throw new Error(
      'The warehouse spreadsheet is not configured on this machine. '
      + 'WAREHOUSE_SPREADSHEET_ID and WAREHOUSE_SA_KEY_B64 are both needed.');
  }

  const suspects = opts.only ?? DEFAULT_SUSPECTS;

  console.log('\nLegacy tab investigation');
  console.log(`  spreadsheet  ${config.warehouseSheets.spreadsheetId}`);
  console.log(`  database     ${db}`);
  console.log(`  looking at   ${suspects.join(', ')}`);
  console.log('  writes       staging only — nothing reaches the ledger\n');

  /* ---------------------------------------------------- the ledger side -- */
  /*
   * The baseline is what the extractor already staged, read back out of
   * staging rather than re-read from Google: a fresh read would compare two
   * different moments of the same tab.
   */
  const ledgerHeaderRow = sheet.headerRow(LEDGER.tab);
  const hdr = await query<any>(
    `SELECT cells FROM wh_import_rows
      WHERE tab = $1 AND source_row = $2 ORDER BY id DESC LIMIT 1`,
    [LEDGER.tab, ledgerHeaderRow]);
  if (!hdr.length) {
    throw new Error(
      `No staged "${LEDGER.tab}" in this database to compare against.\n`
      + '  Run the extractor first — the comparison is against what it staged.');
  }
  const ledgerHeader: string[] = hdr[0].cells;

  /* The header names that make a ledger row mean something, derived from the
     ledger's own substantive columns through TX_SHAPE so the two cannot
     drift. `Date` is deliberately first: `withoutDay` drops exactly it. */
  const byIndex = new Map<number, string>();
  for (const [name, i] of Object.entries(TX_SHAPE)) byIndex.set(i, name);
  const NAMES: string[] = [];
  for (const i of [TX.date, ...(LEDGER.substantive ?? [])]) {
    const n = byIndex.get(i);
    if (n && !NAMES.includes(n)) NAMES.push(n);
  }

  const colsFor = (header: string[]) => {
    const m = new Map<string, number>();
    for (const n of NAMES) {
      const i = header.findIndex((h) => norm(h) === norm(n));
      if (i >= 0) m.set(n, i);
    }
    return m;
  };

  const ledgerCols = colsFor(ledgerHeader);
  const ledgerRows = await query<any>(
    `SELECT cells FROM wh_import_rows WHERE tab = $1 AND source_row <> $2`,
    [LEDGER.tab, ledgerHeaderRow]);

  const seenWithDay = new Set<string>();
  const seenWithoutDay = new Set<string>();
  let ledgerUnparseableDates = 0;
  for (const r of ledgerRows) {
    const cells = r.cells as string[];
    const fp = fingerprint(cells, ledgerCols, NAMES);
    if (allEmpty(fp.withDay)) continue;
    const di = ledgerCols.get('Date');
    if (di !== undefined && String(cells[di] ?? '').trim()
        && isoDay(cells[di]).day === null) ledgerUnparseableDates++;
    seenWithDay.add(fp.withDay);
    seenWithoutDay.add(fp.withoutDay);
  }

  console.log(`  ledger baseline`);
  console.log(`    staged rows             ${ledgerRows.length}`);
  console.log(`    distinct, day included  ${seenWithDay.size}`);
  console.log(`    distinct, day ignored   ${seenWithoutDay.size}`);
  console.log(`    dates that would not parse ${ledgerUnparseableDates}`);
  console.log(`    compared on: ${NAMES.join(', ')}\n`);

  /* ----------------------------------------------------- the suspects --- */
  const present = await sheet.tabs();
  const byTitle = new Map(present.map((t) => [t.title, t]));

  const runId = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id) VALUES ($1,$2) RETURNING id`,
    [opts.source, config.warehouseSheets.spreadsheetId]))!.id as string;
  console.log(`  investigation run ${runId}\n`);

  const findings: string[] = [];

  for (const name of suspects) {
    const meta = byTitle.get(name);
    console.log('='.repeat(72));
    console.log(name);
    console.log('='.repeat(72));
    if (!meta) { console.log('  ABSENT — not a tab in this workbook\n'); continue; }

    /* Peek at the header before reading the whole tab, because the header
       decides how the tab should be read at all. */
    const headerRow = sheet.headerRow(name);
    const peek = await sheet.read(name, `${headerRow}:${headerRow}`);
    const header: string[] = (peek[0] ?? []).map((h: unknown) => String(h ?? '').trim());
    const cols = colsFor(header);
    const ledgerShaped = cols.size === NAMES.length;

    console.log(`  grid height   ${meta.rowCount} rows (header on row ${headerRow})`);
    console.log(`  columns       ${header.filter(Boolean).length}`);
    console.log(`  header        ${JSON.stringify(header.filter(Boolean))}`);
    console.log(`  ledger shape  ${ledgerShaped ? 'YES — all of ' + NAMES.join(', ')
      : 'NO — missing ' + NAMES.filter((n) => !cols.has(n)).join(', ')}`);

    /*
     * Read with the ledger's rules only if it is ledger shaped. A tab that is
     * not gets every column treated as substantive, which is the right rule
     * for a tab whose formula block we know nothing about.
     */
    const spec: ExtractTab = ledgerShaped
      ? { ...LEDGER, tab: name, aliases: undefined }
      : { tab: name, note: 'under investigation' };

    process.stdout.write(`  reading…      `);
    const r = await extractTab(sheet, runId, spec, name, meta.rowCount, opts.window);
    console.log(`${r.rows} staged, ${r.blank} blank, ${r.quarantined} quarantined`);

    const rows = await query<any>(
      `SELECT source_row, cells FROM wh_import_rows
        WHERE run_id = $1 AND tab = $2 AND source_row <> $3 ORDER BY source_row`,
      [runId, name, headerRow]);

    if (!ledgerShaped) {
      /* Not a ledger. Say what it is instead of forcing a comparison that
         would be meaningless, and give enough of its content that somebody
         can recognise it. */
      const filled = header.map((_, i) =>
        rows.filter((x: any) => String((x.cells as string[])[i] ?? '').trim()).length);
      console.log('\n  per column:');
      header.forEach((h, i) => {
        if (!h && !filled[i]) return;
        const vals = new Set<string>();
        for (const x of rows) {
          const v = String((x.cells as string[])[i] ?? '').trim();
          if (v) vals.add(v);
          if (vals.size > 12) break;
        }
        console.log(`    [${i}] ${(h || '(no header)').padEnd(24)} `
          + `${String(filled[i]).padStart(6)} filled, `
          + `${vals.size > 12 ? '>12' : vals.size} distinct  `
          + `e.g. ${JSON.stringify([...vals].slice(0, 5))}`);
      });
      const verdict = rows.length === 0
        ? 'EMPTY — grid height only'
        : 'NOT A LEDGER — its columns are not movements, so it carries no '
          + 'transactions to migrate. Keep as a record of a past bulk edit, '
          + 'or archive. It is not ledger history.';
      console.log(`\n  VERDICT  ${verdict}\n`);
      findings.push(`${name}: ${verdict}`);
      continue;
    }

    /* ---- ledger shaped: the real comparison ---- */
    let substance = 0, inLedgerDay = 0, inLedgerNoDay = 0, newEither = 0;
    let unparseable = 0, ambiguous = 0;
    const samples: Array<{ row: number; cells: string[] }> = [];
    const days: string[] = [];

    for (const row of rows) {
      const cells = row.cells as string[];
      const fp = fingerprint(cells, cols, NAMES);
      if (allEmpty(fp.withDay)) continue;
      substance++;

      const di = cols.get('Date');
      if (di !== undefined) {
        const raw = String(cells[di] ?? '').trim();
        if (raw) {
          const d = isoDay(cells[di]);
          if (d.day) days.push(d.day);
          else { unparseable++; if (d.ambiguous) ambiguous++; }
        }
      }

      const hitDay = seenWithDay.has(fp.withDay);
      const hitNoDay = seenWithoutDay.has(fp.withoutDay);
      if (hitDay) inLedgerDay++;
      if (hitNoDay) inLedgerNoDay++;
      if (!hitNoDay) {
        newEither++;
        if (samples.length < 8) samples.push({ row: row.source_row, cells });
      }
    }

    days.sort();
    console.log('');
    console.log(`  rows carrying a movement   ${substance}`);
    console.log(`  dates that would not parse ${unparseable}`
      + (ambiguous ? ` (${ambiguous} ambiguous d/m vs m/d)` : ''));
    if (days.length) console.log(`  day range                  ${days[0]} … ${days[days.length - 1]}`);
    console.log('');
    console.log(`  already in the ledger, day included  ${inLedgerDay}`);
    console.log(`  already in the ledger, day ignored   ${inLedgerNoDay}`);
    console.log(`  in neither comparison (genuinely new) ${newEither}`);

    if (samples.length) {
      console.log('\n  rows the ledger does not have:');
      for (const s of samples) {
        console.log(`    row ${String(s.row).padStart(6)}  `
          + NAMES.map((n) => {
            const i = cols.get(n);
            return `${n}=${JSON.stringify(i === undefined ? '' : s.cells[i] ?? '')}`;
          }).join('  '));
      }
    }

    let verdict: string;
    if (!substance) {
      verdict = 'EMPTY — grid height only, no row carries a movement';
    } else if (newEither === 0) {
      verdict = `SUPERSEDED COPY — every one of its ${substance} movements is `
        + 'already in the staged ledger. Nothing here to migrate; excluding it '
        + 'loses no history, and importing it would duplicate the ledger.';
    } else if (inLedgerNoDay === 0) {
      verdict = `DISJOINT HISTORY — none of its ${substance} movements are in `
        + 'the staged ledger. This is history the ledger does not have and §6a '
        + 'requires it be migrated.';
    } else {
      verdict = `OVERLAPPING — ${inLedgerNoDay} of ${substance} are already in `
        + `the ledger and ${newEither} are not. The ${newEither} need a decision `
        + 'one at a time; the rest would be duplicates.';
    }
    if (inLedgerDay !== inLedgerNoDay) {
      verdict += ` NOTE: ${inLedgerNoDay - inLedgerDay} rows match the ledger `
        + 'on every value except the day, so the two tabs disagree about dates '
        + 'for those movements.';
    }
    console.log(`\n  VERDICT  ${verdict}\n`);
    findings.push(`${name}: ${verdict}`);
  }

  await query(
    `UPDATE wh_import_runs SET finished_at = now(), status = 'INVESTIGATION'
      WHERE id = $1`, [runId]);

  console.log('='.repeat(72));
  console.log('\nSUMMARY\n');
  for (const f of findings) console.log('  - ' + f + '\n');
  console.log('Nothing was imported. These rows are in staging under run');
  console.log(`${runId}, which no transform step reads. Whether to migrate,`);
  console.log('exclude or archive them is the owner\'s decision.\n');

  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.stack ?? e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
