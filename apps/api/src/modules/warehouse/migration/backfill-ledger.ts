/**
 * The physical backfill: staged ledger rows → `wh_movements`.
 *
 *   # the Pre-Backfill Report. Writes nothing. This is the default.
 *   npx tsx src/modules/warehouse/migration/backfill-ledger.ts
 *   … --tabs="Scarves Inventory,Old Inventory"   choose the source tabs
 *   … --warehouses="WH-01,WH-02,WH-03,WH-04,WH-05"   limit the scope
 *   … --run=<uuid>                              a specific import run
 *   … --json=report.json
 *
 *   # the import itself
 *   npx tsx src/modules/warehouse/migration/backfill-ledger.ts --apply
 *
 *   # the import, against production: --confirm-production and --run are
 *   # both required, so it can neither default here nor import a run the
 *   # approved report did not describe
 *   … --apply --confirm-production --run=<uuid> --tabs=… --warehouses=…
 *
 * ## It is built for a spreadsheet it has never seen
 *
 * Nothing here is tuned to the Test Sheet, and nothing may be. The workbook
 * this eventually runs against will have different products, different row
 * counts, different dates and tabs that have grown since. So:
 *
 *   - **tabs are named by the operator**, not assumed;
 *   - **columns are found by header name**, so a tab whose columns have moved
 *     still imports and one whose columns are genuinely different is reported
 *     rather than read into the wrong fields;
 *   - **rows are whatever the tab contains** — the staging it reads from was
 *     itself bounded by the live grid height, not by a row count;
 *   - **places and items are resolved by lookup**, so a warehouse or product
 *     this code has never heard of is reported, never invented;
 *   - **no row count, product name, date or quantity is hard-coded anywhere.**
 *
 * The report prints what *this* run discovered. It never compares against a
 * remembered figure, because a figure from one workbook says nothing about
 * another.
 *
 * ## Safe to retry, and what "duplicate" means
 *
 * Every movement carries the spreadsheet, tab and row it came from, and a
 * unique index over those three is the idempotency key. Re-running inserts
 * only what is missing. A half-finished import is resumed, never undone.
 *
 * **Identical content is not a duplicate.** Two different sheet rows holding
 * the same item, quantity, place and day are two real movements — a warehouse
 * genuinely receives the same thing twice in a day — and collapsing them would
 * destroy stock silently. Only the *same source row* is ever treated as
 * already imported. The report counts content-identical rows so the operator
 * can see them, and imports them.
 *
 * ## Overlapping tabs
 *
 * If two tabs record the same real movements, importing both double-counts
 * them — and nothing in the rows themselves can say which is authoritative.
 * So the policy is explicit rather than clever: **the operator names the tabs
 * to import.** Before writing anything, the report measures the content
 * overlap between the tabs selected, so the choice is made on evidence. This
 * command never merges two tabs, never picks a winner and never drops a row
 * because another tab looks similar.
 */
import { writeFileSync } from 'node:fs';
import { query, one, closeDb, tx } from '../../../common/db';
import { TX, TX_SHAPE } from '../sheets/tabs';
import { isoDay, dateOrderOf, DateOrderEvidence } from './investigate-legacy-tabs';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';
const DEFAULT_TABS = ['Scarves Inventory'];

const txt = (v: unknown) => String(v ?? '').trim();
const norm = (v: unknown) => txt(v).toLowerCase().replace(/\s+/g, ' ');
const num = (v: unknown) => {
  const s = txt(v).replace(/,/g, '');
  if (!s) return 0;
  const n = Number(s.replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : NaN;
};

/** Why a row is not being imported. Every one is reported, never silent. */
type Skip =
  | 'NO_ITEM_NAME'
  | 'ITEM_NAME_UNRESOLVED'
  | 'ITEM_EXCLUDED'
  | 'NO_QUANTITY'
  | 'BAD_QUANTITY'
  | 'NEGATIVE_QUANTITY'
  | 'BOTH_DIRECTIONS'
  | 'UNKNOWN_WAREHOUSE'
  | 'UNKNOWN_LOCATION'
  | 'WAREHOUSE_OUT_OF_SCOPE'
  | 'NO_WAREHOUSE'
  | 'BAD_DATE'
  | 'ALREADY_IMPORTED';

/**
 * The quarantine reasons this command owns, and nothing else's.
 *
 * `extract.ts`, `transform.ts` and `transform-qc.ts` all park rows of their
 * own under their own reasons, sometimes on the very same source row. The
 * rebuild below deletes before it writes, so the set it is allowed to delete
 * has to be stated rather than inferred — a rebuild that cleared the whole
 * tab would take the extractor's findings with it.
 *
 * `ALREADY_IMPORTED` is absent because it is never parked: it is a re-run
 * resuming, not a row with a question against it.
 */
const LEDGER_REASONS: Skip[] = [
  'NO_ITEM_NAME', 'ITEM_NAME_UNRESOLVED', 'ITEM_EXCLUDED', 'NO_QUANTITY',
  'BAD_QUANTITY', 'NEGATIVE_QUANTITY', 'BOTH_DIRECTIONS', 'UNKNOWN_WAREHOUSE',
  'UNKNOWN_LOCATION', 'WAREHOUSE_OUT_OF_SCOPE', 'NO_WAREHOUSE', 'BAD_DATE',
];

interface Candidate {
  tab: string;
  sourceRow: number;
  itemName: string;
  itemId?: string;
  warehouseId?: string;
  locationId?: string | null;
  qtyIn: number;
  qtyOut: number;
  day: string | null;
  /** The date cell exactly as the Sheet held it, before parsing. */
  dateRaw: string;
  /**
   * The two quantity cells as typed, set only where the import read them as
   * something other than what they say. Migration 0074.
   */
  qtyRaw?: string;
  cells: string[];
  skip?: Skip;
  detail?: string;
  /** The descriptive columns, read with this tab's own mapping. */
  extra?: {
    kind: string; by: string; checkpoint: string; national: string;
    checkpointGlobal: string; global: string; patch: string; chPo: string;
    notes: string;
  };
}

/**
 * How the two quantity cells are read, given their values.
 *
 * Pure, exported and tested, because this is the only place in the backfill
 * where a number that lands in the ledger is not the number in the cell, and
 * a rule of that kind has to be checkable without a workbook and a database.
 * `test/warehouse-source-reading.test.ts`.
 */
export type QtyReading =
  | { kind: 'ok' }
  | { kind: 'normalised'; qtyIn: number; qtyOut: number }
  | { kind: 'reject'; skip: 'BAD_QUANTITY' | 'BOTH_DIRECTIONS' | 'NEGATIVE_QUANTITY' };

export function readQuantities(qtyIn: number, qtyOut: number): QtyReading {
  if (Number.isNaN(qtyIn) || Number.isNaN(qtyOut)) {
    return { kind: 'reject', skip: 'BAD_QUANTITY' };
  }
  if (qtyIn > 0 && qtyOut > 0) {
    return { kind: 'reject', skip: 'BOTH_DIRECTIONS' };
  }
  /*
   * A negative Stock Out is that many units **in**.
   *
   * Not a guess, and not charity towards a typo -- it is what the workbook
   * itself does with the cell. Columns N, R and S are `SUMIF` over this
   * ledger by item and warehouse, so a Stock Out of -6 raises the
   * warehouse's own balance by six, and has done since the day it was
   * typed. The one row this rule exists for, `Scarves Inventory` 15947,
   * sits in a block of seventeen Transfers out of WH-04 on 11 Sep 2026, and
   * the sheet reads Fairy Garden Printed Cotton at WH-04 as IN 482, OUT
   * 470, balance 12 -- which the staged rows reproduce exactly, with the -6
   * summed as -6.
   *
   * So importing it as six in is the only one of the three available
   * readings that agrees with the source. As six out gives 6; dropped it
   * gives 18. Both leave PostgreSQL disagreeing with the warehouse it is
   * replacing, in a figure nobody would think to check. Migration 0074.
   */
  if (qtyOut < 0 && qtyIn === 0) return { kind: 'normalised', qtyIn: -qtyOut, qtyOut: 0 };
  /* The mirror image, by the same arithmetic. The Real workbook has no row
     of this shape today; the rule is symmetric because the formula is. */
  if (qtyIn < 0 && qtyOut === 0) return { kind: 'normalised', qtyIn: 0, qtyOut: -qtyIn };
  /*
   * A negative facing a number in the other column, or two negatives. The
   * arithmetic above says nothing about these and neither will this:
   * `wh_movements_qty_sign` forbids them and the row goes to the report for
   * somebody to answer.
   *
   * Caught here rather than at the INSERT, because the database rejecting it
   * is the worst place to find out: it aborts the whole transaction, so one
   * typed minus sign cost 499 good rows and the log blamed `batch at row
   * <first row of the batch>` -- a row with nothing wrong with it.
   */
  if (qtyIn < 0 || qtyOut < 0) return { kind: 'reject', skip: 'NEGATIVE_QUANTITY' };
  return { kind: 'ok' };
}

/**
 * Rows whose quantity cells were read against their sign.
 *
 * Collected rather than counted so the report can name every one of them:
 * a rule that silently rewrites a number is a rule nobody can audit, and
 * there is exactly one row in the Real workbook it applies to.
 */
const normalisedQty: Candidate[] = [];

/** What each tab's own dates proved about the order it writes them in. */
const dateOrders: Array<DateOrderEvidence & { tab: string }> = [];

interface TabReport {
  tab: string;
  headerRow: number;
  header: string[];
  mapping: Record<string, number | null>;
  missingColumns: string[];
  totalRows: number;
  ready: number;
  skipped: Record<string, number>;
}

/**
 * One movement, inserted. The only copy of this statement.
 *
 * Pulled out of the batch loop so the row-by-row retry after a failed
 * batch runs exactly the same insert, rather than a second one that could
 * drift from it. `ON CONFLICT DO NOTHING` keeps a retry idempotent: a row
 * the failed batch had already written before the rollback, or one a
 * previous run imported, is skipped rather than duplicated.
 */
async function insertOne(
  c: any, m: any, run: { id: string; spreadsheet_id: string },
): Promise<void> {
          const e = m.extra ?? { kind: '', by: '', checkpoint: '', national: '',
            checkpointGlobal: '', global: '', patch: '', chPo: '', notes: '' };
          await c.query(
            `INSERT INTO wh_movements
               (business_date, source_date_raw, item_id, warehouse_id,
                location_id, kind,
                qty_in, qty_out, checkpoint, national_order,
                checkpoint_global, global_order,
                patch, ch_po, entered_by_name, notes, source_qty_raw,
                source_spreadsheet_id, source_tab, source_row, import_run_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
                     $18,$19,$20,$21)
             ON CONFLICT DO NOTHING`,
            /*
             * The parsed day and the cell it was parsed from, both kept.
             * Every query uses the first; the second is what lets a date
             * that turns out to be wrong be checked against what it was
             * read from, without going back to the staging tables or the
             * Sheet. Migration 0071.
             */
            [m.day, m.dateRaw || null,
              m.itemId, m.warehouseId, m.locationId, e.kind || null,
              m.qtyIn, m.qtyOut, e.checkpoint || null, e.national || null,
              e.checkpointGlobal || null, e.global || null,
              e.patch || null, e.chPo || null, e.by || null, e.notes || null,
              m.qtyRaw || null,
              run.spreadsheet_id, m.tab, m.sourceRow, run.id]);
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const arg = (n: string) =>
    argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const tabs = (arg('tabs') ?? DEFAULT_TABS.join(','))
    .split(',').map((s) => s.trim()).filter(Boolean);
  /*
   * Which warehouses the migration is for.
   *
   * **Named by the operator, never assumed.** Same rule as `--tabs`, and for
   * the same reason: the workbook this eventually runs against has its own
   * set of places, and a list compiled into this file would quietly decide
   * the scope of a sheet nobody here has seen. Omitted, every warehouse in
   * the source is in scope, which is what a reader expects of a migration.
   *
   * A row naming a warehouse outside the scope is skipped and counted under
   * `WAREHOUSE_OUT_OF_SCOPE`, like every other skip — the staged row keeps
   * its cells and stays queryable, so narrowing the scope loses no evidence
   * and widening it later is one re-run.
   */
  const scope = (arg('warehouses') ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const inScope = new Set(scope.map(norm));
  const runArg = arg('run');
  const jsonAt = arg('json');

  /*
   * Writing to production: allowed, but only on purpose.
   *
   * This used to refuse a production-named database outright, with no flag
   * to get past it. The intent was right — a backfill that *defaulted* into
   * production is the worst thing this command could do — but the effect was
   * that the one run it exists for could not happen without editing the
   * source, which is how a guard gets deleted at midnight instead of
   * satisfied. So the rule is now the same one `extract.ts` uses: an
   * explicit `--confirm-production`, typed out, every time.
   */
  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'import movements into');
  const db = target.db;

  /*
   * On production the run id is not optional.
   *
   * Without `--run` this command resolves the newest run holding the tabs
   * named. That is a convenience on a scratch database where there is one
   * run and re-extracting is free. On production it is the gap between the
   * report somebody approved and the import that follows it: re-extract in
   * between — or leave the small `Rolls Settings` probe run from step 1
   * sitting there — and the default silently resolves to a different run,
   * so the import is of a population nobody reviewed. The runbook has always
   * said to pass the id the report printed; here that stops being advice.
   */
  if (apply && target.looksProduction && !runArg) {
    throw new Error(
      `Refusing to import into "${db}" without --run.\n`
      + '  Pass the run id the Pre-Backfill Report printed, so the import '
      + 'and the report describe the same rows.\n'
      + '  Without it this resolves the newest matching run, which may not '
      + 'be the one that was approved.');
  }

  /* ---------------------------------------------- which import run ----- */
  const run = runArg
    ? await one<any>(
      `SELECT id, source, spreadsheet_id, started_at, status
         FROM wh_import_runs WHERE id = $1`, [runArg])
    : await one<any>(
      `SELECT r.id, r.source, r.spreadsheet_id, r.started_at, r.status
         FROM wh_import_runs r
        WHERE EXISTS (SELECT 1 FROM wh_import_rows x
                       WHERE x.run_id = r.id AND x.tab = ANY($1))
        ORDER BY r.started_at DESC LIMIT 1`, [tabs]);
  if (!run) {
    throw new Error(
      `No import run holds any of: ${tabs.join(', ')}.\n`
      + '  Run the extractor first — the backfill reads staging, never the '
      + 'spreadsheet directly, so that what is imported is exactly what was '
      + 'read and can be re-read.');
  }

  console.log('\n' + '='.repeat(74));
  console.log('  PRE-BACKFILL REPORT' + (apply ? '   (then: APPLY)' : ''));
  console.log('='.repeat(74));
  console.log(`  database        ${describeTarget(target)}`);
  console.log(`  import run      ${run.id}`);
  console.log(`  spreadsheet     ${run.spreadsheet_id}`);
  console.log(`  run source      ${run.source}`
    + (run.source === 'test'
      ? '   — a rehearsal. No figure below is a production baseline.'
      : '   — PRODUCTION SOURCE'));
  console.log(`  extracted at    ${run.started_at?.toISOString?.() ?? run.started_at}`);
  console.log(`  source tabs     ${tabs.join(', ')}`);
  console.log(`  mode            ${apply ? 'APPLY — movements will be written'
    : 'REPORT ONLY — nothing is written'}`);

  /* -------------------------------------------------- the resolvers ---- */
  /*
   * Item names resolve through the decision map, never through a matcher run
   * here. The matching is Phase 3b's job and its output is reviewed; a
   * backfill that re-derived its own answers could import something nobody
   * approved.
   *
   * §6a.1: rehearsal decisions live in `wh_item_name_map_dev` and are never
   * promoted. A production run reads the real table.
   */
  const mapTable = run.source === 'production'
    ? 'wh_item_name_map' : 'wh_item_name_map_dev';

  const byName = new Map<string, { itemId: string | null; decision: string }>();
  for (const r of await query<any>(
    `SELECT legacy_name, decision, item_id FROM ${mapTable}`)) {
    byName.set(norm(r.legacy_name), { itemId: r.item_id, decision: r.decision });
  }
  /*
   * Decisions recorded against a name, including items created for history.
   *
   * `create-historical-items` carries out both CREATE_RETIRED and
   * CREATE_UNSKUED, and both write the ledger name onto the new item as
   * `legacy_item_name` — that is the only handle either one has, because a
   * CREATE_UNSKUED item has no SKU by definition. So both resolve the same
   * way and the join must name both.
   *
   * Matching only CREATE_RETIRED here is what made every CREATE_UNSKUED name
   * report "decided CREATE_UNSKUED but has no item" and fall out as
   * ITEM_EXCLUDED, while the item it names was sitting in `cat_items` the
   * whole time.
   */
  for (const r of await query<any>(
    `SELECT d.ledger_name, d.decision,
            COALESCE(bysku.id, bycreated.id) AS item_id
       FROM wh_ledger_name_decisions d
       LEFT JOIN cat_items bysku ON d.sku IS NOT NULL
             AND lower(bysku.sku) = lower(d.sku)
             AND bysku.merged_into IS NULL AND bysku.excluded_at IS NULL
       LEFT JOIN cat_items bycreated
             ON d.decision IN ('CREATE_RETIRED', 'CREATE_UNSKUED')
             AND lower(bycreated.legacy_item_name) = lower(d.ledger_name)
             AND bycreated.merged_into IS NULL AND bycreated.excluded_at IS NULL`)) {
    if (!byName.has(norm(r.ledger_name)) || r.item_id) {
      byName.set(norm(r.ledger_name),
        { itemId: r.item_id, decision: r.decision });
    }
  }

  const warehouses = new Map<string, string>();
  for (const w of await query<any>(`SELECT id, code FROM wh_warehouses`)) {
    warehouses.set(norm(w.code), w.id);
  }
  const locations = new Map<string, string>();
  for (const l of await query<any>(
    `SELECT l.id, l.name, w.code FROM wh_locations l
       JOIN wh_warehouses w ON w.id = l.warehouse_id`)) {
    locations.set(`${norm(l.code)}\u0001${norm(l.name)}`, l.id);
  }

  /* A scope naming something that is not a warehouse is a typo, and a typo
     here silently narrows the import. Caught before anything is read. */
  const unknownScope = scope.filter((s) => !warehouses.has(norm(s)));
  if (unknownScope.length) {
    throw new Error(
      `--warehouses names ${unknownScope.map((s) => `"${s}"`).join(', ')}, `
      + 'which is not a warehouse in this database.\n  Known: '
      + [...warehouses.keys()].sort().join(', '));
  }

  console.log('');
  console.log(`  item-name map   ${mapTable}, ${byName.size} names resolved`);
  console.log(`  warehouse scope ${scope.length
    ? `${scope.join(', ')}  (rows naming any other warehouse are skipped)`
    : 'every warehouse in the source — none excluded'}`);
  console.log(`  places known    ${warehouses.size} warehouses, ${locations.size} locations`);
  if (!byName.size) {
    console.log('\n  ** The item-name map is empty. Every row will be skipped as');
    console.log('     unresolved. Run item-name-mapping.ts --apply-confirmed first.');
  }

  /* -------------------------------------------------- read each tab ---- */
  const already = new Set<string>();
  for (const m of await query<any>(
    `SELECT source_tab, source_row FROM wh_movements
      WHERE source_spreadsheet_id = $1`, [run.spreadsheet_id])) {
    already.add(`${m.source_tab}\u0001${m.source_row}`);
  }

  const reports: TabReport[] = [];
  const candidates: Candidate[] = [];
  /*
   * Rows that record something without moving stock — the `Cancelled` lines,
   * mostly. Counted across every tab and reported as its own line, because
   * "164 rows carrying no quantity were imported" is a sentence an operator
   * has to be able to read and judge. Buried in the total it says nothing.
   */
  let nonMoving = 0;

  for (const tab of tabs) {
    const rows = await query<any>(
      `SELECT source_row, cells FROM wh_import_rows
        WHERE run_id = $1 AND tab = $2 ORDER BY source_row`, [run.id, tab]);
    if (!rows.length) {
      console.log(`\n  ${tab}: nothing staged under this run`);
      continue;
    }

    /* The header is staged at its real position, so it is found rather than
       assumed to be the first row. */
    const headerRow = rows[0].source_row;
    const header: string[] = (rows[0].cells as string[]).map((h) => txt(h));
    const at = (name: string) => {
      const i = header.findIndex((h) => norm(h) === norm(name));
      return i >= 0 ? i : null;
    };
    const mapping: Record<string, number | null> = {};
    for (const name of Object.keys(TX_SHAPE)) mapping[name] = at(name);
    const required = ['Date', 'Item Name', 'Stock In', 'Stock Out', 'Warehouse'];
    const missing = required.filter((n) => mapping[n] === null);

    const C = {
      date: mapping['Date'] ?? TX.date,
      item: mapping['Item Name'] ?? TX.itemName,
      inQ: mapping['Stock In'] ?? TX.stockIn,
      outQ: mapping['Stock Out'] ?? TX.stockOut,
      wh: mapping['Warehouse'] ?? TX.warehouse,
      loc: mapping['Location'] ?? TX.location,
      kind: mapping['Tr. Kind'] ?? TX.kind,
      by: mapping['Data Entry By'] ?? TX.enteredBy,
      checkpoint: mapping['Ch. Point_'] ?? TX.chPoint,
      checkpointGlobal: mapping['Ch. Point Global'] ?? TX.chPointGlobal,
      notes: mapping['NOTES'] ?? TX.notes,
      national: mapping['National Order #'] ?? TX.nationalOrder,
      global: mapping['Global Order #'] ?? TX.globalOrder,
      patch: mapping['Patch Nu.'] ?? TX.patch,
      chPo: mapping['Ch. Po'] ?? TX.chPo,
    };

    const skipped: Record<string, number> = {};
    let ready = 0;
    const body = rows.slice(1);

    /*
     * Which way round this tab writes `7/8/2026`, decided by the tab.
     *
     * Not a setting and not an assumption: a second field above twelve can
     * only be a day, a first field above twelve can only be one, and the
     * rows that prove it outnumber the rows that need it. The Real
     * workbook's ledger proves month-first 18,631 times and day-first never,
     * with 8,660 rows that could be read either way.
     *
     * Those 8,660 are fifteen per cent of the ledger and were being read
     * day-first, because the module's own reader tries `dd/LL/yyyy` first
     * and that workbook had never contained a month-first date. `12/1/2026`
     * came out as 12 January and is 1 December. Balances were unharmed --
     * they sum whatever the date says -- but every report, dashboard panel
     * and `balanceAt` over a date range was reading a different ledger from
     * the warehouse's.
     */
    const dateOrder = dateOrderOf(body.map((r) => (r.cells as string[])[C.date]));
    dateOrders.push({ tab, ...dateOrder });

    for (const r of body) {
      const cells = r.cells as string[];
      const c: Candidate = {
        tab, sourceRow: r.source_row,
        itemName: txt(cells[C.item]),
        qtyIn: num(cells[C.inQ]), qtyOut: num(cells[C.outQ]),
        day: isoDay(cells[C.date], dateOrder.order).day,
        dateRaw: txt(cells[C.date]),
        cells,
      };

      const fail = (skip: Skip, detail?: string) => {
        c.skip = skip; c.detail = detail;
        skipped[skip] = (skipped[skip] ?? 0) + 1;
      };

      if (already.has(`${tab}\u0001${r.source_row}`)) fail('ALREADY_IMPORTED');
      else if (!c.itemName) fail('NO_ITEM_NAME');
      else if (!byName.has(norm(c.itemName))) {
        fail('ITEM_NAME_UNRESOLVED', `"${c.itemName}" has no decision`);
      } else {
        const d = byName.get(norm(c.itemName))!;
        if (d.decision === 'EXCLUDE' || !d.itemId) {
          fail('ITEM_EXCLUDED',
            d.decision === 'EXCLUDE'
              ? `"${c.itemName}" is decided EXCLUDE`
              : `"${c.itemName}" is decided ${d.decision} but has no item yet`);
        } else c.itemId = d.itemId;
      }

      if (!c.skip) {
        const read = readQuantities(c.qtyIn, c.qtyOut);
        if (read.kind === 'reject') {
          fail(read.skip, read.skip === 'BAD_QUANTITY'
            ? `in=${JSON.stringify(txt(cells[C.inQ]))} `
              + `out=${JSON.stringify(txt(cells[C.outQ]))}`
            : `in=${c.qtyIn} out=${c.qtyOut}`);
        } else if (read.kind === 'normalised') {
          c.qtyIn = read.qtyIn;
          c.qtyOut = read.qtyOut;
          /* The cells as typed are kept on the movement, so the reading is
             visible on the row rather than only in a comment. 0074. */
          c.qtyRaw = `in=${JSON.stringify(txt(cells[C.inQ]))} `
            + `out=${JSON.stringify(txt(cells[C.outQ]))}`;
          normalisedQty.push(c);
        }
        /*
         * A row that moves nothing is imported, not skipped.
         *
         * It used to fail as NO_QUANTITY, on the reasoning that a movement
         * which moves nothing is not a movement. True of the arithmetic and
         * false of the record: 164 such rows were measured on the Test
         * Sheet, 121 of them `Cancelled` and every one naming an item. They
         * are the trace of an order raised and then called off, and dropping
         * them took 121 entries out of the movement history that a person
         * had typed.
         *
         * They cannot affect a balance — they contribute zero to both sums —
         * so importing them changes no figure anywhere. Migration 0071
         * narrowed the CHECK to let history hold them while still refusing
         * one from the application, which is where that mistake could
         * actually be made.
         *
         * A row with no item name never reaches here; it has already failed
         * NO_ITEM_NAME above.
         */
        else if (c.qtyIn <= 0 && c.qtyOut <= 0) nonMoving++;
      }

      if (!c.skip) {
        const whCode = txt(cells[C.wh]);
        if (!whCode) fail('NO_WAREHOUSE');
        else if (!warehouses.has(norm(whCode))) {
          fail('UNKNOWN_WAREHOUSE', `"${whCode}" is not a warehouse`);
        } else if (inScope.size && !inScope.has(norm(whCode))) {
          /* A real warehouse the operator did not ask for. Distinguished
             from UNKNOWN_WAREHOUSE on purpose: one is a scope decision,
             the other is a place this code has never heard of, and reading
             a count of the first as the second would hide a typo. */
          fail('WAREHOUSE_OUT_OF_SCOPE', `"${whCode}" is outside --warehouses`);
        } else {
          c.warehouseId = warehouses.get(norm(whCode))!;
          const locName = txt(cells[C.loc]);
          if (!locName) c.locationId = null;
          else {
            const hit = locations.get(`${norm(whCode)}\u0001${norm(locName)}`);
            if (!hit) {
              fail('UNKNOWN_LOCATION', `"${locName}" is not a location of ${whCode}`);
            } else c.locationId = hit;
          }
        }
      }

      if (!c.skip && !c.day) {
        fail('BAD_DATE', `${JSON.stringify(txt(cells[C.date]))} is not a date`);
      }

      /* The descriptive columns, read with this tab's own mapping while it is
         still in scope — `apply` must not have to work out where they were. */
      c.extra = {
        kind: txt(cells[C.kind]), by: txt(cells[C.by]),
        checkpoint: txt(cells[C.checkpoint]), national: txt(cells[C.national]),
        checkpointGlobal: txt(cells[C.checkpointGlobal]), notes: txt(cells[C.notes]),
        global: txt(cells[C.global]), patch: txt(cells[C.patch]),
        chPo: txt(cells[C.chPo]),
      };

      if (!c.skip) ready++;
      candidates.push(c);
    }

    reports.push({
      tab, headerRow, header: header.filter(Boolean), mapping,
      missingColumns: missing, totalRows: body.length, ready, skipped,
    });
  }

  /* -------------------------------------------------- the report ------- */
  console.log('\n' + '-'.repeat(74));
  console.log('  PER TAB');
  console.log('-'.repeat(74));
  for (const t of reports) {
    console.log(`\n  ${t.tab}`);
    console.log(`    header on row     ${t.headerRow}`);
    console.log(`    columns found     ${t.header.length}`);
    console.log(`    column mapping    `
      + Object.entries(t.mapping)
        .map(([k, v]) => `${k}→${v === null ? 'MISSING' : v}`).join('  '));
    if (t.missingColumns.length) {
      console.log(`    ** REQUIRED COLUMNS MISSING: ${t.missingColumns.join(', ')}`);
      console.log('       positional fallbacks were used; verify before approving');
    }
    console.log(`    rows below header ${t.totalRows}`);
    console.log(`    ready to import   ${t.ready}`);
    const sk = Object.entries(t.skipped).sort((a, b) => b[1] - a[1]);
    if (sk.length) {
      console.log('    skipped:');
      for (const [why, n] of sk) console.log(`      ${why.padEnd(22)} ${n}`);
    }
  }

  const ready = candidates.filter((c) => !c.skip);
  const skippedAll = candidates.filter((c) => c.skip);

  /* duplicate findings — content-identical rows, which are NOT merged */
  const contentKey = (c: Candidate) =>
    [c.itemId, c.qtyIn, c.qtyOut, c.warehouseId, c.locationId ?? '', c.day].join('\u0001');
  const byContent = new Map<string, Candidate[]>();
  for (const c of ready) {
    const k = contentKey(c);
    if (!byContent.has(k)) byContent.set(k, []);
    byContent.get(k)!.push(c);
  }
  const repeated = [...byContent.values()].filter((v) => v.length > 1);
  const repeatedRows = repeated.reduce((n, g) => n + g.length - 1, 0);
  const crossTab = repeated.filter(
    (g) => new Set(g.map((c) => c.tab)).size > 1);

  /*
   * Its own line, not folded into the total. These rows are unusual enough
   * that an operator should see the number and decide whether it looks like
   * the shape of their Sheet.
   */
  console.log('\n' + '-'.repeat(74));
  console.log('  ROWS THAT RECORD SOMETHING WITHOUT MOVING STOCK');
  console.log('-'.repeat(74));
  console.log(`  rows carrying no quantity, imported anyway   ${nonMoving}`);
  console.log('  They name an item and change no balance — a cancelled order');
  console.log('  line, typically. Kept so the item\'s history still shows that');
  console.log('  it happened. If this number looks wrong for your Sheet, the');
  console.log('  quantity columns are probably mapped to the wrong place.');

  console.log('\n' + '-'.repeat(74));
  console.log('  DUPLICATE DETECTION');
  console.log('-'.repeat(74));
  console.log(`  rows already imported from this spreadsheet   `
    + `${skippedAll.filter((c) => c.skip === 'ALREADY_IMPORTED').length}`);
  console.log(`  content-identical groups among ready rows     ${repeated.length}`
    + `  (${repeatedRows} rows beyond the first)`);
  console.log(`  of those, groups spanning more than one tab   ${crossTab.length}`);
  console.log('');
  console.log('  Policy, applied as stated and not negotiable by the data:');
  console.log('    * the same source row is imported once — the unique index on');
  console.log('      (spreadsheet, tab, row) makes a re-run resume, not duplicate;');
  console.log('    * content-identical rows from DIFFERENT source rows are all');
  console.log('      imported, because a warehouse can receive the same thing');
  console.log('      twice in a day and collapsing them would destroy stock;');
  console.log('    * overlapping tabs are never merged. Only the tabs named on');
  console.log('      the command line are read.');
  if (crossTab.length) {
    console.log('');
    console.log(`  ** ${crossTab.length} movements appear in more than one of the tabs`);
    console.log('     you selected. Importing both tabs counts them twice. Nothing');
    console.log('     here can say which tab is authoritative — decide which tabs');
    console.log('     to import before approving.');
  }

  console.log('\n' + '-'.repeat(74));
  console.log('  ITEM MATCHING');
  console.log('-'.repeat(74));
  const names = new Map<string, number>();
  for (const c of candidates) {
    if (!c.itemName) continue;
    names.set(norm(c.itemName), (names.get(norm(c.itemName)) ?? 0) + 1);
  }
  const unresolved = [...names.keys()].filter((n) => !byName.has(n));
  console.log(`  distinct item names in the source   ${names.size}`);
  console.log(`  resolved to an item                 ${names.size - unresolved.length}`);
  console.log(`  NOT resolved                        ${unresolved.length}`);
  if (unresolved.length) {
    console.log('\n  needing a decision before they can be imported:');
    for (const n of unresolved.slice(0, 30)) {
      console.log(`    ${String(names.get(n)).padStart(6)} rows  "${n}"`);
    }
    if (unresolved.length > 30) console.log(`    … and ${unresolved.length - 30} more`);
  }

  console.log('\n' + '-'.repeat(74));
  console.log('  WHAT HAPPENS IF YOU APPROVE');
  console.log('-'.repeat(74));
  const inQ = ready.reduce((n, c) => n + c.qtyIn, 0);
  const outQ = ready.reduce((n, c) => n + c.qtyOut, 0);
  const days = ready.map((c) => c.day!).sort();
  console.log(`  movements written to wh_movements   ${ready.length}`);
  console.log(`  distinct items touched              `
    + new Set(ready.map((c) => c.itemId)).size);
  console.log(`  distinct places touched             `
    + new Set(ready.map((c) => `${c.warehouseId}/${c.locationId ?? ''}`)).size);
  console.log(`  stock in / out / net                ${inQ} / ${outQ} / ${inQ - outQ}`);
  if (days.length) console.log(`  business dates span                 ${days[0]} … ${days[days.length - 1]}`);
  console.log(`  rows skipped, every one reported    ${skippedAll.length}`);
  console.log('  wh_balances is rebuilt from the ledger in one pass afterwards.');

  console.log('\n' + '-'.repeat(74));
  console.log('  RISKS AND LIMITATIONS');
  console.log('-'.repeat(74));
  const risks: string[] = [];
  if (run.source === 'test') {
    risks.push('This is a TEST run. Nothing it reports is a production figure.');
  }
  if (!byName.size) risks.push('The item-name map is empty; nothing can import.');
  if (unresolved.length) {
    risks.push(`${unresolved.length} item names have no decision; their rows `
      + 'will be skipped and their stock will be missing from balances.');
  }
  for (const t of reports) {
    if (t.missingColumns.length) {
      risks.push(`"${t.tab}" is missing required columns `
        + `(${t.missingColumns.join(', ')}); positional fallbacks were used.`);
    }
  }
  if (crossTab.length) {
    risks.push(`${crossTab.length} movements appear in more than one selected `
      + 'tab and would be counted twice.');
  }
  const unknownWh = skippedAll.filter((c) => c.skip === 'UNKNOWN_WAREHOUSE');
  if (unknownWh.length) {
    const codes = [...new Set(unknownWh.map((c) => c.detail))];
    risks.push(`${unknownWh.length} rows name a warehouse the database does not `
      + `have: ${codes.slice(0, 5).join('; ')}`);
  }
  const unknownLoc = skippedAll.filter((c) => c.skip === 'UNKNOWN_LOCATION');
  if (unknownLoc.length) {
    risks.push(`${unknownLoc.length} rows name a location their warehouse does `
      + 'not have.');
  }
  if (dateOrders.length) {
    console.log('\n  HOW EACH TAB WRITES ITS DATES');
    for (const d of dateOrders) {
      console.log(`    ${d.tab}: ${d.order}  `
        + `(${d.monthFirst} rows can only be month-first, `
        + `${d.dayFirst} can only be day-first, `
        + `${d.ambiguous} could be either and follow the proof)`);
      if (d.order === 'unknown' && d.ambiguous) {
        console.log(`    ${' '.repeat(d.tab.length)}  the evidence does not `
          + 'agree, so the ambiguous rows are reported as BAD_DATE rather '
          + 'than guessed.');
      }
    }
  }

  if (normalisedQty.length) {
    console.log('\n  QUANTITIES READ AGAINST THEIR SIGN');
    console.log('  A negative in one quantity column, with the other empty, is '
      + 'that many\n  units the other way — which is what the sheet\'s own '
      + 'SUMIF balance does\n  with it. Each row keeps its cells in '
      + '`source_qty_raw`. Migration 0074.\n');
    for (const c of normalisedQty) {
      console.log(`    ${c.tab} row ${c.sourceRow}  ${c.qtyRaw}`
        + `  ->  in=${c.qtyIn} out=${c.qtyOut}   "${c.itemName}"`);
    }
  }

  const badDate = skippedAll.filter((c) => c.skip === 'BAD_DATE');
  if (badDate.length) {
    risks.push(`${badDate.length} rows carry a date that could not be read.`);
  }
  risks.push('A sheet row edited after import is NOT re-read: the ledger is '
    + 'append-only and the source key is the row, not its contents.');
  if (!risks.length) risks.push('None found beyond the skips listed above.');
  risks.forEach((r, i) => console.log(`  ${i + 1}. ${r}`));

  if (jsonAt) {
    writeFileSync(jsonAt, JSON.stringify({
      generatedAt: new Date().toISOString(),
      database: db, run, tabs, mapTable,
      perTab: reports,
      dateOrders,
      normalisedQuantities: normalisedQty.map((c) => ({
        tab: c.tab, row: c.sourceRow, raw: c.qtyRaw,
        readAs: { qtyIn: c.qtyIn, qtyOut: c.qtyOut }, itemName: c.itemName,
      })),
      totals: {
        ready: ready.length, skipped: skippedAll.length,
        qtyIn: inQ, qtyOut: outQ,
        items: new Set(ready.map((c) => c.itemId)).size,
        distinctNames: names.size, unresolvedNames: unresolved,
        contentIdenticalGroups: repeated.length, crossTabGroups: crossTab.length,
      },
      skippedRows: skippedAll.map((c) => ({
        tab: c.tab, row: c.sourceRow, reason: c.skip, detail: c.detail,
        itemName: c.itemName, qtyIn: c.qtyIn, qtyOut: c.qtyOut, day: c.day,
        cells: c.cells,
      })),
      risks,
    }, null, 2));
    console.log(`\n  full report written to ${jsonAt}`);
  }

  if (!apply) {
    console.log('\n' + '='.repeat(74));
    console.log('  NOTHING WAS WRITTEN. Review this report, then re-run with');
    console.log('  --apply to import the rows marked ready.');
    console.log('='.repeat(74) + '\n');
    await closeDb();
    return;
  }

  /* -------------------------------------------------------- apply ----- */
  console.log('\n' + '='.repeat(74));
  console.log('  IMPORTING');
  console.log('='.repeat(74));

  /*
   * Every row this import will not write, parked where decisions are made.
   *
   * Reporting a skip in the console is not an accounting of it. The
   * reconciliation gate counts `wh_import_quarantine`, so a row that is only
   * ever a number in a report is a row nobody has to decide about -- which
   * is how 146 skipped ledger rows sat outside the gate while it read
   * "0 undecided".
   *
   * ## Why this rebuilds rather than tops up
   *
   * This used to be an insert guarded by NOT EXISTS: idempotent, so a re-run
   * could not stack duplicates, but it could never take a row away either.
   * That is only harmless while a re-run skips the same rows as the run
   * before it. The moment a re-run resolves something the previous one could
   * not -- which is exactly what fixing the two resolver defects does -- the
   * old quarantine row stays behind describing a row that is now sitting in
   * `wh_movements`. 56,061 such rows would have survived the recovery, the
   * reconciliation gate counts quarantine, and it would have blocked on
   * rows that no longer had anything wrong with them.
   *
   * So the rows this invocation actually looked at have their ledger-side
   * quarantine cleared and rewritten from what it just found. Four things
   * bound the delete, and each one is load-bearing:
   *
   *   run_id      another run's findings are not this run's to discard
   *   tab         a tab this invocation did not select is not its business
   *   source_row  only rows it evaluated; `--warehouses` can narrow the set
   *   reason      only LEDGER_REASONS, so the extractor's and the transform's
   *               rows on the same source row survive untouched
   *
   * `wh_quarantine_decisions` is keyed by (tab, source_row, reason) and holds
   * no foreign key into this table, so a decision already taken -- the
   * NO_WAREHOUSE rule covering the 147-unit Innercap transfer among them --
   * cannot be orphaned by a rebuild. The row comes back under the same
   * reason, carrying the same cells, and the decision still finds it.
   *
   * Delete and insert go in one transaction so a failure leaves the previous
   * state rather than a half-rebuilt one, and the whole operation is safe to
   * retry: running it again recomputes the same answer from the same rows.
   */
  const toPark = skippedAll.filter((c) => c.skip !== 'ALREADY_IMPORTED');

  /* Every row evaluated, skipped or not. A row that imported this time is
     the whole point: its stale quarantine is what has to go. */
  const evaluated = new Map<string, number[]>();
  for (const c of candidates) {
    const list = evaluated.get(c.tab);
    if (list) list.push(c.sourceRow);
    else evaluated.set(c.tab, [c.sourceRow]);
  }

  let cleared = 0;
  await tx(async (client) => {
    for (const [tab, rowNumbers] of evaluated) {
      const gone = await client.query(
        `DELETE FROM wh_import_quarantine
          WHERE run_id = $1 AND tab = $2
            AND reason = ANY($3::text[]) AND source_row = ANY($4::int[])`,
        [run.id, tab, LEDGER_REASONS, rowNumbers]);
      cleared += gone.rowCount ?? 0;
    }
    for (const c of toPark) {
      await client.query(
        `INSERT INTO wh_import_quarantine
           (run_id, tab, source_row, reason, detail, cells)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
        [run.id, c.tab, c.sourceRow, c.skip,
          JSON.stringify({ item: c.itemName || null, detail: c.detail ?? null,
            qtyIn: c.qtyIn, qtyOut: c.qtyOut }),
          JSON.stringify(c.cells)]);
    }
  });
  console.log(`  quarantine rebuilt for this run: ${cleared} ledger row(s) `
    + `cleared, ${toPark.length} parked for a decision.`);
  if (cleared > toPark.length) {
    console.log(`  ${cleared - toPark.length} row(s) that were quarantined `
      + 'before no longer need a decision.');
  }

  let written = 0, failed = 0;
  /* Named individually, so a failure is a row and not a range. */
  const rowFailures: Array<{ sourceRow: number; reason: string }> = [];
  const BATCH = 500;
  /* The projection is rebuilt in one pass afterwards rather than fired once
     per row — §2.2 says so explicitly, and 30,000 trigger invocations is the
     difference between a minute and an hour. */
  await query('ALTER TABLE wh_movements DISABLE TRIGGER wh_movements_project');
  try {
    for (let i = 0; i < ready.length; i += BATCH) {
      const slice = ready.slice(i, i + BATCH);
      try {
        await tx(async (c) => {
          for (const m of slice) await insertOne(c, m, run);
        });
        written += slice.length;
        if (written % 5000 < BATCH) {
          console.log(`    ${written} / ${ready.length}`);
        }
      } catch (err: any) {
        /*
         * One bad row must cost one row, not five hundred.
         *
         * The batch is a transaction, so any single rejection rolls back
         * every row in it. The rehearsal lost 499 good movements to one
         * `Stock Out = -6`, and the log named the batch's first row, which
         * was fine — so the message sent whoever read it to the wrong
         * place. Known causes are now caught in the report, but the point
         * of this is the unknown one.
         *
         * So a failed batch is retried row by row. The good rows land, and
         * the log names the row that actually failed.
         */
        console.log(`    batch at row ${slice[0]?.sourceRow} failed `
          + `(${err?.message ?? err}) — retrying its `
          + `${slice.length} rows one at a time`);

        for (const m of slice) {
          try {
            await tx(async (c) => { await insertOne(c, m, run); });
            written++;
          } catch (rowErr: any) {
            failed++;
            rowFailures.push({
              sourceRow: m.sourceRow,
              reason: String(rowErr?.message ?? rowErr).split('\n')[0],
            });
          }
        }
      }
    }
  } finally {
    await query('ALTER TABLE wh_movements ENABLE TRIGGER wh_movements_project');
  }

  const built = await one<any>('SELECT wh_rebuild_balances() AS n');
  const total = await one<any>('SELECT count(*)::int n FROM wh_movements');

  console.log('');
  console.log(`  movements attempted   ${ready.length}`);
  console.log(`  rows that would not insert  ${failed}`);
  if (rowFailures.length) {
    console.log('');
    console.log('  EVERY ROW THAT FAILED, BY ITS OWN ROW NUMBER:');
    for (const f of rowFailures.slice(0, 50)) {
      console.log(`    row ${f.sourceRow}  ${f.reason}`);
    }
    if (rowFailures.length > 50) {
      console.log(`    … and ${rowFailures.length - 50} more`);
    }
    console.log('');
    console.log('  These are NOT in the ledger. They are not quarantined');
    console.log('  either, because they got past the report — which means');
    console.log('  the report has a gap, and that is the thing to fix.');
  }
  console.log(`  movements in ledger   ${total.n}`);
  console.log(`  balance rows built    ${built.n}`);
  console.log('\n  wh_balances was rebuilt from the ledger in one pass.');
  console.log('  Run reconcile.ts to check the projection against the source.\n');

  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.stack ?? e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
