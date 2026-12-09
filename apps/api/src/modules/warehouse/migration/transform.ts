/**
 * Step 4 — staging into the domain, for everything the Item Master does not
 * block.
 *
 *   npx tsx src/modules/warehouse/migration/transform.ts
 *   npx tsx src/modules/warehouse/migration/transform.ts --run=<import run id>
 *
 * Reads `wh_import_rows` from one extract run and writes the rolls cycle:
 * catalogue, settings, job orders, rolls, batches, stages, lots, plan log and
 * events. It reads no spreadsheet — the extractor already did that, and this
 * being a separate step is what lets it be re-run fifty times against the same
 * staged copy while the rules are argued about.
 *
 * Movements, balances, QC and costing are **not** here. Every one of them is
 * keyed by `item_id` and there is no item master yet (§1.3, §6b).
 *
 * ## The rule this is built around
 *
 * **No row is dropped silently.** A row that cannot be placed goes to
 * `wh_import_quarantine` with a reason, its source row number and its full
 * original content. At the end the run says how many, by reason. A transform
 * that quietly skipped the rows it did not understand would produce a database
 * that looks complete and is not, and the difference would first be noticed as
 * a balance that would not reconcile months later.
 *
 * Nothing is coerced into a value it did not have. An unrecognised status is
 * not mapped to the nearest one; a date the parser cannot read does not become
 * today; a reference to a job order that does not exist does not become null.
 * Each is a decision somebody takes, and the report is what puts it in front
 * of them.
 *
 * ## Re-runnable by truncation
 *
 * A rehearsal fills these tables and empties them again many times. §6a.1
 * sanctions exactly that: before the production backfill the domain tables are
 * test data and are truncated freely. So this rebuilds from staging rather
 * than trying to merge into what is already there — merging would make the
 * result depend on the order the rehearsals happened to run in.
 *
 * The same production guard the extractor carries applies here, for the same
 * reason and with more at stake: this one truncates.
 */
import { query, one, tx, closeDb } from '../../../common/db';
import { parseLedgerDate } from '../dates';
import {
  ROLLS_REGISTER, ROLLS_REGISTER_TAB, ROLLS_WORKSHOP, ROLLS_WORKSHOP_TAB,
  ROLLS_BATCHES, ROLLS_BATCHES_TAB, ROLLS_PLAN_LOG_TAB, ROLLS_EVENTS,
  ROLLS_EVENTS_TAB, SETTINGS_TAB,
  ROLLS_LEDGER, ROLLS_LEDGER_TAB, ROLLS_LEDGER_RECEIVING, ROLLS_LEDGER_ISSUE,
  WORKSHOP, WORKSHOP_TAB, normaliseWorkshopStatus,
  RETURN_ISSUES, RETURN_ISSUES_TAB, PATCH_LOG, PATCH_LOG_TAB,
  BATCH_COMMENTS, BATCH_COMMENTS_TAB, DOCS_REGISTER, DOCS_REGISTER_TAB,
  PRINT_DOCS, PRINT_DOCS_TAB,
  normaliseRollStatus, normaliseJobStatus,
} from '../sheets/tabs';
import { STAGES, STAGES_TAB, LOTS, LOTS_TAB } from '../sheets/tabs';
import { normaliseLotStatus } from '../write/stage-rules';

import { PRODUCTION_DB } from './production-guard';
import { isoDay, dateOrderOf } from './investigate-legacy-tabs';

/** The roll catalogue's tab, and the columns this workbook actually uses. */
const CATALOGUE_TAB = 'Rolls Summury';
const CATALOGUE = {
  code: 0,
  /*
   * Column C, not column B.
   *
   * `rolls.service.ts:catalogue()` reads column B as the name. In the live
   * workbook column B is `SKU Group` -- "Printed Cotton", "Plain Bamboo" --
   * and column C is `Roll SKU`, the roll's actual name. Checked against the
   * register rather than assumed: the register's Roll Name matches column C
   * and never column B.
   *
   * The running service is left alone. The Sheet is still the source of truth
   * and changing how it reads is a behaviour change, not a migration. It is
   * reported instead.
   */
  group: 1,
  name: 2,
} as const;

/* The settings tab holds two different things under one key column. */
const COST_KEYS = new Set(['rent', 'utilities', 'fabric', 'p_ap', 'p_a', 'p_b', 'p_c']);
const SETTING_KEYS = new Set([
  'unitsPerMeter', 'shortagePct', 'checkPct', 'wastePct', 'overdueDays',
]);

interface Options { runId: string | null; confirmProduction: boolean; }

function parseArgs(argv: string[]): Options {
  const get = (n: string) => {
    const hit = argv.find((a) => a === `--${n}` || a.startsWith(`--${n}=`));
    return hit === undefined ? undefined : (hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : '');
  };
  return { runId: get('run') || null, confirmProduction: get('confirm-production') !== undefined };
}

/* ----------------------------------------------------------- casting -- */
const str = (v: unknown): string => String(v ?? '').trim();
const txt = (v: unknown): string | null => { const s = str(v); return s === '' ? null : s; };

const num = (v: unknown): number | null => {
  const s = str(v).replace(/,/g, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const int = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n);
};
/**
 * A length where the unit is in the cell: `200M`, `170.5M`, `21`.
 *
 * `Workshop` column I writes the unit and `Rolls Inventory` does not, so a
 * plain `Number()` turns two thirds of the job orders' roll lengths into
 * `NaN` and then into null. The unit is stripped, nothing else is: a cell
 * that is not a number after that stays null and the row is reported.
 */
const metres = (v: unknown): number | null => {
  const t = str(v).replace(/[Mm]$/, '').replace(/,/g, '').trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

/** A sheet date as an ISO date, or null if it is not one. */
const day = (v: unknown): string | null => parseLedgerDate(v)?.toISODate() ?? null;
/** A timestamp, accepting the ISO strings the stages tabs write. */
const stamp = (v: unknown): string | null => {
  const s = str(v);
  if (!s) return null;
  const d = parseLedgerDate(s);
  return d?.toISO() ?? null;
};
/** `1`, `TRUE`, `yes` -- the several ways the sheet writes a tick. */
const bool = (v: unknown): boolean => /^(1|true|yes|y)$/i.test(str(v));

/* --------------------------------------------------------- reporting -- */
interface Counts { [table: string]: number }
const quarantined: Array<{ tab: string; row: number; reason: string }> = [];

async function park(
  c: any, runId: string, tab: string, sourceRow: number,
  reason: string, detail: any, cells: any,
) {
  await c.query(
    `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, detail, cells)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)`,
    [runId, tab, sourceRow, reason, JSON.stringify(detail), JSON.stringify(cells)]);
  quarantined.push({ tab, row: sourceRow, reason });
}

export interface TransformResult {
  counts: Counts;
  quarantined: Array<{ tab: string; row: number; reason: string }>;
}

/** Rows of one staged tab, header excluded by its own row number. */
async function staged(c: any, runId: string, tab: string, headerRow = 1) {
  const r = await c.query(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE run_id = $1 AND tab = $2 AND source_row > $3
      ORDER BY source_row`, [runId, tab, headerRow]);
  return r.rows as Array<{ source_row: number; cells: any[] }>;
}

/**
 * One row, attempted, with its own savepoint.
 *
 * A unique violation is an expected outcome here, not a crash: §6 lists
 * duplicate CTNs on open rolls among the things the backfill will meet.

 * Without the savepoint the first one would abort the whole transaction and
 * the run would report nothing at all about the other nine thousand rows.
 */
async function attempt(
  c: any, runId: string, tab: string, sourceRow: number, cells: any,
  fn: () => Promise<void>,
): Promise<boolean> {
  await c.query('SAVEPOINT row');
  try {
    await fn();
    await c.query('RELEASE SAVEPOINT row');
    return true;
  } catch (e: any) {
    await c.query('ROLLBACK TO SAVEPOINT row');
    const reason = e?.code === '23505' ? 'DUPLICATE_KEY'
      : e?.code === '23503' ? 'FOREIGN_KEY'
      : e?.code === '23514' ? 'CHECK_FAILED' : 'INSERT_FAILED';
    await park(c, runId, tab, sourceRow, reason,
      { pgcode: e?.code, detail: e?.detail ?? e?.message, constraint: e?.constraint }, cells);
    return false;
  }
}


/**
 * The whole transform, in one transaction.
 *
 * One transaction because a half-transformed domain is worse than an
 * untransformed one: rolls pointing at job orders that were rolled back is a
 * state nobody can reason about, and a rehearsal that fails halfway should
 * leave the database exactly as it found it.
 *
 * Exported so the suite can drive it against a staged fixture it controls.
 */
/**
 * Every tab this transform parks rows against.
 *
 * The scope of its own quarantine reset -- see `transformRun`. Rows parked
 * by another step, against a tab that is not here, are not this transform's
 * to clear.
 */
const TRANSFORM_TABS = [
  ROLLS_LEDGER_TAB, WORKSHOP_TAB, ROLLS_WORKSHOP_TAB, ROLLS_REGISTER_TAB,
  ROLLS_BATCHES_TAB, ROLLS_PLAN_LOG_TAB, BATCH_COMMENTS_TAB, CATALOGUE_TAB,
  SETTINGS_TAB, STAGES_TAB, LOTS_TAB, RETURN_ISSUES_TAB, DOCS_REGISTER_TAB,
  PRINT_DOCS_TAB,
];

export async function transformRun(
  run: { id: string; source: string },
): Promise<TransformResult> {
  const counts: Counts = {};
  const bump = (t: string, n = 1) => { counts[t] = (counts[t] ?? 0) + n; };
  quarantined.length = 0;

  await tx(async (c) => {
    /*
     * Previous transforms of this import run only. A re-run replaces its own
     * output rather than adding to it.
     *
     * Scoped to the tabs this transform actually parks rows against, and not
     * to "every reason except two". That denylist was wrong the moment
     * another step started parking rows of its own: `backfill-ledger` parks
     * the 147 ledger rows it skips, the ledger runs before the transform,
     * and the transform deleted all 147 on its way past. The gate then read
     * "0 undecided" because the rows it would have counted no longer
     * existed, which is the worst way for an accounting check to pass.
     *
     * A tab list cannot go wrong the same way: this transform has never
     * parked a row against `Scarves Inventory` and could not start doing so
     * without the list being changed here too.
     */
    await c.query(
      `DELETE FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = ANY($2)
          AND reason NOT IN ('HEADER_SHAPE','NO_PROBE_VALUE')`,
      [run.id, TRANSFORM_TABS]);

    /*
     * Order matters: children before parents.
     *
     * `wh_roll_catalogue` is in here because it is filled entirely from the
     * sheet, so rebuilding it is what makes the transform deterministic -- an
     * upsert would leave a fabric that has since been removed from
     * `Rolls Summury` sitting in the table forever, and which rehearsal it
     * came from would be unanswerable.
     *
     * `wh_settings` and `wh_costs` are deliberately NOT here. 0052 seeds them
     * with the defaults the module falls back on, and the sheet carries only
     * some of those keys -- the Test Sheet has no `unitsPerMeter` at all.
     * Truncating would throw away a working default in exchange for nothing,
     * so those two are upserted.
     */
    await c.query(`TRUNCATE wh_roll_events, wh_roll_plan_log, wh_roll_lots,
                            wh_roll_stages, wh_roll_batches, wh_rolls,
                            wh_job_orders, wh_roll_catalogue,
                            wh_patch_comments, wh_patches,
                            wh_return_issues, wh_documents
                   RESTART IDENTITY CASCADE`);

    /*
     * The status vocabulary, read rather than listed here.
     *
     * 0052 made `wh_statuses` the one definition for exactly this reason: a
     * second copy of the list in application code is the thing that drifts,
     * and a status word the business writes and the code does not know
     * becomes a filter matching nothing. 0075 added two job-order states the
     * Real workbook has; this picks them up without being told.
     */
    const JOB_ORDER_STATUSES = new Set<string>(
      (await c.query(
        `SELECT code FROM wh_statuses WHERE domain = 'job_order'`)
      ).rows.map((r: any) => r.code as string));

    /* ------------------------------------------------------ catalogue -- */
    const catalogueByCode = new Map<string, string>();
    for (const { source_row, cells } of await staged(c, run.id, CATALOGUE_TAB)) {
      const code = str(cells[CATALOGUE.code]);
      const name = str(cells[CATALOGUE.name]);
      if (!code) continue;
      if (!name) {
        await park(c, run.id, CATALOGUE_TAB, source_row, 'CATALOGUE_NO_NAME',
          { code }, cells);
        continue;
      }
      if (catalogueByCode.has(code.toLowerCase())) continue;  // first wins, as catalogue() does

      const ok = await attempt(c, run.id, CATALOGUE_TAB, source_row, cells, async () => {
        const r = await c.query(
          `INSERT INTO wh_roll_catalogue (code, name, group_name)
           VALUES ($1,$2,$3)
           ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name,
                                            group_name = EXCLUDED.group_name
           RETURNING id`,
          [code, name, txt(cells[CATALOGUE.group])]);
        catalogueByCode.set(code.toLowerCase(), r.rows[0].id);
      });
      if (ok) bump('wh_roll_catalogue');
    }

    /* ------------------------------------------------------- settings -- */
    for (const { source_row, cells } of await staged(c, run.id, SETTINGS_TAB)) {
      const key = str(cells[0]);
      const value = num(cells[1]);
      if (!key) continue;
      if (value === null) {
        await park(c, run.id, SETTINGS_TAB, source_row, 'SETTING_NOT_NUMERIC',
          { key, raw: str(cells[1]) }, cells);
        continue;
      }

      /* Salaries are `sal_<month>` and indirect expenses `ind_<month>`, which
         is how one tab holds the constants and a year of monthly figures
         without a column per month. Both are money, so both are costs. */
      const isCost = COST_KEYS.has(key) || key.startsWith('sal_') || key.startsWith('ind_');
      const table = isCost ? 'wh_costs' : 'wh_settings';
      if (!isCost && !SETTING_KEYS.has(key)) {
        /* A key neither list knows. Recorded rather than guessed at, and
           still stored, because a planning constant somebody added to the
           sheet is a real value the module may be reading. */
        await park(c, run.id, SETTINGS_TAB, source_row, 'SETTING_UNKNOWN_KEY',
          { key, value }, cells);
      }

      const ok = await attempt(c, run.id, SETTINGS_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO ${table} (key, value) VALUES ($1,$2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value,
                                           updated_at = now()`,
          [key, value]);
      });
      if (ok) bump(table);
    }

    /* ----------------------------------------------------- job orders -- */
    const jobBySerial = new Map<string, string>();
    for (const { source_row, cells } of await staged(c, run.id, ROLLS_WORKSHOP_TAB)) {
      const serial = str(cells[ROLLS_WORKSHOP.operationOrder]);
      if (!serial) continue;

      /* `WS0125` and `J.O 001` both stand, exactly as written. Case and
         spacing are normalised for lookup only, never for storage. */
      const status = normaliseJobStatus(cells[ROLLS_WORKSHOP.status]);
      if (!status) {
        await park(c, run.id, ROLLS_WORKSHOP_TAB, source_row, 'JOB_NO_STATUS',
          { serial }, cells);
        continue;
      }

      const ok = await attempt(c, run.id, ROLLS_WORKSHOP_TAB, source_row, cells, async () => {
        const r = await c.query(
          `INSERT INTO wh_job_orders (
             serial, issued_on, issued_by, roll_count, metres, expected_units,
             grade_a, grade_b, grade_c, fabrication_waste, material_waste,
             dry_clean, delivered_on, delivered_by, variance, status, flag, note,
             workshop_total, workshop_a, workshop_b, workshop_c,
             workshop_by, workshop_at, workshop_note, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
                   $19,$20,$21,$22,$23,$24,$25,$26)
           RETURNING id`,
          [serial,
            day(cells[ROLLS_WORKSHOP.issued]), txt(cells[ROLLS_WORKSHOP.issuedBy]),
            int(cells[ROLLS_WORKSHOP.rolls]), num(cells[ROLLS_WORKSHOP.meters]),
            int(cells[ROLLS_WORKSHOP.expectedUnits]),
            int(cells[ROLLS_WORKSHOP.gradeA]), int(cells[ROLLS_WORKSHOP.gradeB]),
            int(cells[ROLLS_WORKSHOP.gradeC]),
            num(cells[ROLLS_WORKSHOP.fabricationWaste]),
            num(cells[ROLLS_WORKSHOP.materialWaste]),
            num(cells[ROLLS_WORKSHOP.dryClean]),
            day(cells[ROLLS_WORKSHOP.delivered]), txt(cells[ROLLS_WORKSHOP.deliveredBy]),
            num(cells[ROLLS_WORKSHOP.variance]), status,
            txt(cells[ROLLS_WORKSHOP.flag]), txt(cells[ROLLS_WORKSHOP.note]),
            int(cells[ROLLS_WORKSHOP.workshopTotal]), int(cells[ROLLS_WORKSHOP.workshopA]),
            int(cells[ROLLS_WORKSHOP.workshopB]), int(cells[ROLLS_WORKSHOP.workshopC]),
            txt(cells[ROLLS_WORKSHOP.workshopBy]), stamp(cells[ROLLS_WORKSHOP.workshopAt]),
            txt(cells[ROLLS_WORKSHOP.workshopNote]), source_row]);
        jobBySerial.set(serial.toLowerCase().replace(/\s+/g, ''), r.rows[0].id);
      });
      if (ok) bump('wh_job_orders');
    }

    /* ----------------------------- job orders, the Real workbook ------ */
    /*
     * `Workshop`. The same domain table, a different tab, because this is the
     * workbook the business actually keeps and `Rolls Workshop` above is the
     * one the application wrote into the Test copy. A run only ever has one
     * of the two staged, so they do not compete; if both were, the serial is
     * unique and the second one is quarantined as a duplicate rather than
     * silently overwriting the first.
     *
     * Reads from row 2: row 1 is the header for columns C onward and holds
     * two parked serials in A and B.
     */
    let emptySerials = 0;
    const workshopRows = await staged(c, run.id, WORKSHOP_TAB, 1);
    /*
     * Dates, read the way the rolls ledger's are.
     *
     * `parseLedgerDate` cannot read `3-Jan-2026` at all -- it knows
     * `3 Jan 2026` with spaces -- and every date on this tab is written with
     * hyphens. Using it here put a null in `issued_on` and `delivered_on`
     * for all 315 job orders, which is every date the Workshop screen has.
     */
    const workshopOrder = dateOrderOf(
      workshopRows.map((r) => (r.cells as string[])[WORKSHOP.fabricDate]));
    const wsDay = (v: unknown) => isoDay(v, workshopOrder.order).day;
    for (const { source_row, cells } of workshopRows) {
      const serial = str(cells[WORKSHOP.serial]);
      if (!serial) continue;

      const rawStatus = str(cells[WORKSHOP.status]);
      const product = str(cells[WORKSHOP.productName]);

      /*
       * The 699 pre-allocated empty serials, and how they are told from a
       * real row that is missing its status.
       *
       * `WS0440` to `WS1138` are the next seven hundred numbers, waiting.
       * Every cell on them is blank, the letter `M`, or `#N/A ()` where a
       * lookup has nothing to look up. A real row always has a status, and
       * a row with a product name but no status is a real row with a gap --
       * that one is reported, not counted as an empty serial.
       */
      if (!rawStatus) {
        if (!product || product.startsWith('#N/A')) {
          /* Quarantined rather than counted away. Every staged row has to be
             either in the domain or in quarantine for the row accounting in
             `reconcile.ts` to mean anything, and "we decided these are not
             job orders" is exactly the kind of decision it is there to show
             somebody. */
          await park(c, run.id, WORKSHOP_TAB, source_row,
            'WORKSHOP_UNUSED_SERIAL', { serial }, cells);
          emptySerials++;
          continue;
        }
        await park(c, run.id, WORKSHOP_TAB, source_row, 'JOB_NO_STATUS',
          { serial, product }, cells);
        continue;
      }

      const status = normaliseWorkshopStatus(rawStatus);
      if (!JOB_ORDER_STATUSES.has(status)) {
        /* Not coerced to the nearest one. 0075 added the two states this
           workbook has and 0052 did not; anything else is a word nobody has
           decided about yet. */
        await park(c, run.id, WORKSHOP_TAB, source_row, 'JOB_STATUS_UNKNOWN',
          { serial, status: rawStatus }, cells);
        continue;
      }

      const ok = await attempt(c, run.id, WORKSHOP_TAB, source_row, cells, async () => {
        const r = await c.query(
          `INSERT INTO wh_job_orders (
             serial, issued_on, roll_count, metres, expected_units,
             grade_a, grade_b, fabrication_waste, material_waste, dry_clean,
             delivered_on, variance, status, note,
             product_name, group_name, description, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           RETURNING id`,
          [serial,
            /* Fabric Date is when the fabric went out to be made up, which
               is what `issued_on` means on this table. */
            wsDay(cells[WORKSHOP.fabricDate]),
            int(cells[WORKSHOP.rollCount]),
            metres(cells[WORKSHOP.rollLength]),
            int(cells[WORKSHOP.expectedUnits]),
            int(cells[WORKSHOP.gradeA]), int(cells[WORKSHOP.gradeB]),
            num(cells[WORKSHOP.fabricationWaste]),
            num(cells[WORKSHOP.materialWaste]),
            num(cells[WORKSHOP.dryClean]),
            wsDay(cells[WORKSHOP.deliveredOn]),
            num(cells[WORKSHOP.variance]), status,
            txt(cells[WORKSHOP.notes]),
            txt(cells[WORKSHOP.productName]), txt(cells[WORKSHOP.group]),
            txt(cells[WORKSHOP.description]), source_row]);
        jobBySerial.set(serial.toLowerCase().replace(/[ ]+/g, ''), r.rows[0].id);
      });
      if (ok) bump('wh_job_orders');
    }
    if (emptySerials) bump('Workshop empty serials (not imported)', emptySerials);

    const findJob = (raw: unknown): string | null =>
      jobBySerial.get(str(raw).toLowerCase().replace(/\s+/g, '')) ?? null;

    /* ---------------------------------------------------------- rolls -- */
    const rollByNo = new Map<string, string>();
    for (const { source_row, cells } of await staged(c, run.id, ROLLS_REGISTER_TAB)) {
      const rollNo = str(cells[ROLLS_REGISTER.rollId]);
      if (!rollNo) continue;

      const status = normaliseRollStatus(cells[ROLLS_REGISTER.status]);
      if (!status) {
        await park(c, run.id, ROLLS_REGISTER_TAB, source_row, 'ROLL_NO_STATUS',
          { rollNo }, cells);
        continue;
      }

      const code = str(cells[ROLLS_REGISTER.rollCode]);
      const catalogueId = code ? catalogueByCode.get(code.toLowerCase()) ?? null : null;
      if (code && !catalogueId) {
        /* Recorded, and the roll is still imported: it physically exists and
           its history is real. What it is missing is a catalogue entry, which
           is a thing to add rather than a reason to lose the roll. */
        await park(c, run.id, ROLLS_REGISTER_TAB, source_row, 'ROLL_UNKNOWN_CATALOGUE_CODE',
          { rollNo, code }, cells);
      }

      const jobRef = str(cells[ROLLS_REGISTER.operationOrder]);
      const jobId = jobRef ? findJob(jobRef) : null;
      if (jobRef && !jobId) {
        await park(c, run.id, ROLLS_REGISTER_TAB, source_row, 'ROLL_UNKNOWN_JOB_ORDER',
          { rollNo, jobRef }, cells);
      }

      const ok = await attempt(c, run.id, ROLLS_REGISTER_TAB, source_row, cells, async () => {
        const r = await c.query(
          `INSERT INTO wh_rolls (
             roll_no, catalogue_id, legacy_code, legacy_name, ctn, metres,
             received_on, received_by, po_number, status, plan_priority,
             planned_date, plan_note, job_order_id, issued_on, expected_units,
             note, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           RETURNING id`,
          [rollNo, catalogueId, txt(code), txt(cells[ROLLS_REGISTER.rollName]),
            txt(cells[ROLLS_REGISTER.ctn]), num(cells[ROLLS_REGISTER.meters]),
            day(cells[ROLLS_REGISTER.received]), txt(cells[ROLLS_REGISTER.receivedBy]),
            txt(cells[ROLLS_REGISTER.poNumber]), status,
            int(cells[ROLLS_REGISTER.planPriority]), day(cells[ROLLS_REGISTER.plannedDate]),
            txt(cells[ROLLS_REGISTER.planNote]), jobId,
            day(cells[ROLLS_REGISTER.issued]), int(cells[ROLLS_REGISTER.expectedUnits]),
            txt(cells[ROLLS_REGISTER.note]), source_row]);
        rollByNo.set(rollNo.toLowerCase(), r.rows[0].id);
      });
      if (ok) bump('wh_rolls');
    }

    /* ---------------------------- rolls, the Real workbook ------------ */
    /*
     * `Rolls Inventory`: 896 rows of metres in and metres out, and the only
     * record of the fabric this business has ever held.
     *
     * It is a ledger, and `wh_rolls` is a register, so the two do not map row
     * for row. What the ledger describes is still exactly what the register
     * holds -- cartons of fabric arriving, and being drawn down by the
     * workshop -- so the transform replays the ledger in source order and
     * writes what it ends up with.
     *
     *   a `Receiving` row       one carton arrived. One roll.
     *   a `New Job Order` row   metres drawn for a job order.
     *
     * ## Which roll a draw comes off
     *
     * The carton number is the answer when there is one, and the measurements
     * say so: pairing a draw to an open roll of the same fabric **and the
     * same CTN** matches a whole roll exactly 302 times out of 374, where
     * pairing by fabric alone and taking the oldest matches only 193. The
     * carton is what the person writing the row had in front of them.
     *
     * So: same fabric, prefer the same CTN, then oldest first; a draw larger
     * than one roll continues into the next. 347 of the 374 draws come off a
     * single roll and 24 span two or more.
     *
     * ## Draws the ledger cannot account for
     *
     * Three rows issue fabric that was never received -- rows 281, 282 and
     * 884 -- and 27 draws leave a part-roll behind that a later draw of the
     * same fabric settles. Both are handled by a second pass that charges
     * whatever is left over to the remaining rolls of that fabric, and the
     * result is checked: metres on hand per fabric then equals the workbook's
     * own `Rolls Summury` for 153 of its 156 fabrics exactly, the three
     * exceptions being those same rows, which the workbook itself subtracts
     * from a balance it never added to.
     *
     * Nothing is dropped. A draw that cannot be charged at all is reported,
     * and a roll that ends up overdrawn is reported with it.
     */
    const ledgerRows = await staged(c, run.id, ROLLS_LEDGER_TAB, 2);
    if (ledgerRows.length) {
      /*
       * The same date reading as the ledger backfill, measured on this tab's
       * own rows: 71 of them can only be month-first, none can only be
       * day-first, and 80 could be either. It also writes
       * `23-December-2025` and `15-Oct-26`, neither of which
       * `parseLedgerDate` knows -- which is why only 49 of 521 rolls had a
       * received date before this.
       */
      const ledgerOrder = dateOrderOf(
        ledgerRows.map((r) => (r.cells as string[])[ROLLS_LEDGER.date]));
      const rlDay = (v: unknown) => isoDay(v, ledgerOrder.order).day;
      const catalogueByName = new Map<string, { id: string; code: string }>();
      for (const r of (await c.query(
        `SELECT id, code, name FROM wh_roll_catalogue`)).rows as any[]) {
        const k = str(r.name).toLowerCase().replace(/[ ]+/g, ' ');
        if (!catalogueByName.has(k)) catalogueByName.set(k, { id: r.id, code: r.code });
      }

      interface Carton {
        sourceRow: number; name: string; ctn: string; code: string | null;
        catalogueId: string | null; group: string | null;
        metres: number; issued: number;
        receivedOn: string | null; receivedBy: string | null; note: string | null;
        jobs: Set<string>; lastIssuedOn: string | null;
      }
      const cartons: Carton[] = [];
      const byFabric = new Map<string, Carton[]>();
      /* Metres a draw could not be charged for at the moment it happened,
         kept per fabric for the second pass. */
      /*
       * A draw the cartons on hand could not cover, with everything needed
       * to charge it later: which job order asked for it and when. The job
       * order is the part that used to be dropped — the metres were charged
       * to a carton that arrived afterwards, but the carton never learned
       * which job order had drawn them, so three job orders came out of the
       * transform with no roll against them at all.
       */
      const uncharged: Array<{
        row: number; name: string; metres: number;
        jobId: string | null; issuedOn: string | null;
      }> = [];
      let issuesOneRoll = 0, issuesSpanning = 0;

      const fabricKey = (v: unknown) =>
        str(v).toLowerCase().replace(/[ ]+/g, ' ');

      for (const { source_row, cells } of ledgerRows) {
        const name = str(cells[ROLLS_LEDGER.rollName]);
        const kind = str(cells[ROLLS_LEDGER.kind]);
        if (!name) {
          await park(c, run.id, ROLLS_LEDGER_TAB, source_row, 'ROLL_ROW_NO_NAME',
            { kind }, cells);
          continue;
        }
        const key = fabricKey(name);
        const cat = catalogueByName.get(key) ?? null;
        if (!cat) {
          /* Reported and still replayed: the fabric physically moved. What is
             missing is a `Rolls Summury` row, which is a thing to add. */
          await park(c, run.id, ROLLS_LEDGER_TAB, source_row,
            'ROLL_UNKNOWN_CATALOGUE_NAME', { name }, cells);
        }

        if (kind === ROLLS_LEDGER_RECEIVING) {
          const m = num(cells[ROLLS_LEDGER.metresIn]);
          if (m === null) {
            await park(c, run.id, ROLLS_LEDGER_TAB, source_row,
              'ROLL_RECEIPT_NOT_NUMERIC',
              { name, raw: str(cells[ROLLS_LEDGER.metresIn]) }, cells);
            continue;
          }
          const carton: Carton = {
            sourceRow: source_row, name, ctn: str(cells[ROLLS_LEDGER.ctn]),
            code: cat?.code ?? null, catalogueId: cat?.id ?? null,
            group: txt(cells[ROLLS_LEDGER.group]),
            metres: m, issued: 0,
            receivedOn: rlDay(cells[ROLLS_LEDGER.date]),
            receivedBy: txt(cells[ROLLS_LEDGER.enteredBy]),
            note: txt(cells[ROLLS_LEDGER.notes]),
            jobs: new Set<string>(), lastIssuedOn: null,
          };
          cartons.push(carton);
          const arr = byFabric.get(key) ?? [];
          arr.push(carton);
          byFabric.set(key, arr);
          continue;
        }

        if (kind !== ROLLS_LEDGER_ISSUE) {
          /* `Return` and `Open Balance` are in the tab's own dropdown list
             and no row has ever used either. If one appears, it is a new
             kind of event and not something to read as a draw. */
          await park(c, run.id, ROLLS_LEDGER_TAB, source_row,
            'ROLL_UNKNOWN_KIND', { name, kind }, cells);
          continue;
        }

        const want = num(cells[ROLLS_LEDGER.metresOut]);
        if (want === null || want <= 0) {
          /* A draw of nothing. One row in the Real workbook, and it moves no
             fabric either way, so there is nothing to charge. */
          if (want === null) {
            await park(c, run.id, ROLLS_LEDGER_TAB, source_row,
              'ROLL_DRAW_NOT_NUMERIC',
              { name, raw: str(cells[ROLLS_LEDGER.metresOut]) }, cells);
          }
          continue;
        }

        const jo = str(cells[ROLLS_LEDGER.jobOrder]);
        const jobId = jo ? findJob(jo) : null;
        if (jo && !jobId) {
          await park(c, run.id, ROLLS_LEDGER_TAB, source_row,
            'ROLL_UNKNOWN_JOB_ORDER', { name, jobRef: jo }, cells);
        }
        const issuedOn = rlDay(cells[ROLLS_LEDGER.date]);
        const ctn = str(cells[ROLLS_LEDGER.ctn]);

        const live = (byFabric.get(key) ?? []).filter((x) => x.metres - x.issued > 0.001);
        const sameCtn = ctn ? live.filter((x) => x.ctn === ctn) : [];
        const order = [...sameCtn, ...live.filter((x) => !sameCtn.includes(x))];

        let left = want, touched = 0;
        for (const carton of order) {
          const take = Math.min(carton.metres - carton.issued, left);
          if (take <= 0) continue;
          carton.issued += take;
          left -= take;
          touched++;
          if (jobId) carton.jobs.add(jobId);
          if (issuedOn) carton.lastIssuedOn = issuedOn;
          if (left <= 0.001) break;
        }
        if (left > 0.001) {
          uncharged.push({ row: source_row, name, metres: left, jobId, issuedOn });
        }
        if (touched === 1) issuesOneRoll++;
        else if (touched > 1) issuesSpanning++;
      }

      /*
       * The second pass: metres the ledger drew before they arrived.
       *
       * The workbook's balance is a `SUMIF` with no notion of which carton a
       * metre came off, so it happily subtracts a draw from a fabric whose
       * cartons all arrived later. Charging the leftovers here is what makes
       * metres on hand agree with the figure the warehouse reads.
       */
      const unsettled = new Map<string, number>();
      for (const u of uncharged) {
        const key = fabricKey(u.name);
        let left = u.metres;
        const arr = (byFabric.get(key) ?? []).filter((x) => x.metres - x.issued > 0.001);
        for (const carton of arr) {
          const take = Math.min(carton.metres - carton.issued, left);
          if (take <= 0) continue;
          carton.issued += take;
          left -= take;
          /*
           * The job order travels with its metres.
           *
           * Charged one draw at a time rather than one fabric at a time for
           * exactly this: a lump sum of debt per fabric has no job order on
           * it, and the carton that absorbed it ended up looking like fabric
           * nobody drew. The total charged is the same either way — the same
           * greedy fill over the same cartons in the same order.
           */
          if (u.jobId) carton.jobs.add(u.jobId);
          if (u.issuedOn && !carton.lastIssuedOn) carton.lastIssuedOn = u.issuedOn;
          if (left <= 0.001) break;
        }
        if (left > 0.001) {
          /* Nothing of this fabric is left to charge it to. The last carton
             carries it and goes overdrawn, which is visible rather than lost,
             and keeps metres on hand equal to the workbook's own figure. */
          const all = byFabric.get(key) ?? [];
          if (all.length) {
            all[all.length - 1].issued += left;
            if (u.jobId) all[all.length - 1].jobs.add(u.jobId);
          }
          unsettled.set(key, (unsettled.get(key) ?? 0) + left);
        }
      }

      /* ------------------------------------------------- write them out */
      const usedRollNo = new Set<string>();
      for (const carton of cartons) {
        /*
         * A roll number the workbook never wrote.
         *
         * `roll_no` is "the number painted on the physical roll", and this
         * workbook does not carry one: it identifies a carton by its fabric
         * and its CTN, which is the same identity written down differently.
         * So the number is composed from the two, and from the source row
         * where the pair recurs -- the supplier does reuse carton serials.
         * `legacy_source_row` points at the row either way.
         */
        const base = `${carton.code ?? carton.name}`
          + (carton.ctn ? `-CTN${carton.ctn}` : '');
        let rollNo = base;
        if (usedRollNo.has(rollNo.toLowerCase())) rollNo = `${base}-r${carton.sourceRow}`;
        usedRollNo.add(rollNo.toLowerCase());

        const remaining = carton.metres - carton.issued;
        const jobIds = [...carton.jobs];
        /*
         * One job order on the roll, or none.
         *
         * `wh_rolls.job_order_id` is a single reference because the
         * application issues a roll whole. Where this ledger drew one carton
         * for two different job orders it is left null rather than naming
         * one of the two and implying the other did not happen; the draws
         * themselves are reported below.
         */
        const jobId = jobIds.length === 1 ? jobIds[0] : null;

        let status: string;
        if (remaining > 0.001) status = 'In stock';
        else if (jobId) {
          const j = await c.query(
            `SELECT status FROM wh_job_orders WHERE id = $1`, [jobId]);
          const js = j.rows[0]?.status;
          status = (js === 'Delivered' || js === 'Closed') ? 'Closed' : 'At workshop';
        } else status = 'Closed';

        /*
         * The same two findings, twice over, on purpose.
         *
         * The quarantine entry is for whoever reviews the import: it carries
         * the detail and is counted. The note is for whoever opens the roll
         * in the application a year from now, who will never see the
         * quarantine and would otherwise find a roll with no job order on it
         * and no indication that this was a reading rather than a gap.
         */
        const notes: string[] = [];
        if (remaining < -0.001) {
          await park(c, run.id, ROLLS_LEDGER_TAB, carton.sourceRow,
            'ROLL_OVERDRAWN',
            { rollNo, metres: carton.metres, issued: carton.issued }, null);
          notes.push(`overdrawn by ${Math.round(-remaining * 100) / 100}m `
            + 'in the source ledger');
        }
        if (jobIds.length > 1) {
          await park(c, run.id, ROLLS_LEDGER_TAB, carton.sourceRow,
            'ROLL_SPLIT_BETWEEN_JOB_ORDERS',
            { rollNo, jobOrders: jobIds.length }, null);
          const serials = (await c.query(
            `SELECT serial FROM wh_job_orders WHERE id = ANY($1) ORDER BY serial`,
            [jobIds])).rows.map((r: any) => r.serial);
          notes.push(`cut for ${serials.length} job orders `
            + `(${serials.join(', ')})`);
        }

        const ok = await attempt(c, run.id, ROLLS_LEDGER_TAB, carton.sourceRow,
          null, async () => {
            await c.query(
              `INSERT INTO wh_rolls (
                 roll_no, catalogue_id, legacy_code, legacy_name, ctn,
                 metres, metres_issued, received_on, received_by, status,
                 job_order_id, issued_on, note, legacy_source_row)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
              [rollNo, carton.catalogueId, carton.code, carton.name,
                carton.ctn || null, carton.metres,
                Math.round(carton.issued * 100) / 100,
                carton.receivedOn, carton.receivedBy, status,
                jobId, carton.lastIssuedOn,
                /* The fabric store the workbook calls a warehouse, kept on
                   the roll because there is nowhere else it belongs. */
                [carton.note, carton.group ? `store: ${carton.group}` : null,
                  ...notes]
                  .filter(Boolean).join(' · ') || null,
                carton.sourceRow]);
          });
        if (ok) bump('wh_rolls');
      }

      /*
       * Reported after the second pass, not during the first.
       *
       * Most of these settle: a draw that ran ahead of its receipt is charged
       * to a carton that arrives a fortnight later, and saying so at the
       * moment it happened would put rows in front of somebody that need no
       * decision at all. What is left over is the real finding -- fabric the
       * workbook issues and never received.
       */
      for (const u of uncharged) {
        const left = unsettled.get(fabricKey(u.name)) ?? 0;
        await park(c, run.id, ROLLS_LEDGER_TAB, u.row, 'ROLL_DRAW_NOT_IN_STOCK',
          {
            name: u.name, metres: u.metres,
            settledByALaterReceipt: left <= 0.001,
            fabricStillUnaccounted: Math.round(left * 100) / 100,
          }, null);
      }
      bump('rolls ledger: draws off one roll', issuesOneRoll);
      if (issuesSpanning) bump('rolls ledger: draws spanning rolls', issuesSpanning);
    }

    /* -------------------------------------------------------- batches -- */
    for (const { source_row, cells } of await staged(c, run.id, ROLLS_BATCHES_TAB)) {
      const jobRef = str(cells[ROLLS_BATCHES.operationOrder]);
      const batchNo = int(cells[ROLLS_BATCHES.batch]);
      if (!jobRef && batchNo === null) continue;

      const jobId = findJob(jobRef);
      if (!jobId) {
        await park(c, run.id, ROLLS_BATCHES_TAB, source_row, 'BATCH_UNKNOWN_JOB_ORDER',
          { jobRef, batchNo }, cells);
        continue;
      }
      if (batchNo === null) {
        await park(c, run.id, ROLLS_BATCHES_TAB, source_row, 'BATCH_NO_NUMBER',
          { jobRef }, cells);
        continue;
      }
      const status = str(cells[ROLLS_BATCHES.status]);
      if (!status) {
        await park(c, run.id, ROLLS_BATCHES_TAB, source_row, 'BATCH_NO_STATUS',
          { jobRef, batchNo }, cells);
        continue;
      }

      const ok = await attempt(c, run.id, ROLLS_BATCHES_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_roll_batches (
             job_order_id, batch_no, reported_at, reported_by,
             workshop_total, workshop_a, workshop_b, workshop_c, workshop_global,
             workshop_note, status, received_on, received_by,
             received_a, received_b, received_c, received_global,
             receiving_note, flag, fully_delivered, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
          [jobId, batchNo, stamp(cells[ROLLS_BATCHES.reportedAt]),
            txt(cells[ROLLS_BATCHES.reportedBy]),
            int(cells[ROLLS_BATCHES.workshopTotal]), int(cells[ROLLS_BATCHES.workshopA]),
            int(cells[ROLLS_BATCHES.workshopB]), int(cells[ROLLS_BATCHES.workshopC]),
            int(cells[ROLLS_BATCHES.workshopGlobal]), txt(cells[ROLLS_BATCHES.workshopNote]),
            status, day(cells[ROLLS_BATCHES.receivedOn]), txt(cells[ROLLS_BATCHES.receivedBy]),
            int(cells[ROLLS_BATCHES.receivedA]), int(cells[ROLLS_BATCHES.receivedB]),
            int(cells[ROLLS_BATCHES.receivedC]), int(cells[ROLLS_BATCHES.receivedGlobal]),
            txt(cells[ROLLS_BATCHES.receivingNote]), txt(cells[ROLLS_BATCHES.flag]),
            bool(cells[ROLLS_BATCHES.fullyDelivered]), source_row]);
      });
      if (ok) bump('wh_roll_batches');
    }

    /* --------------------------------------------------------- stages -- */
    for (const { source_row, cells } of await staged(c, run.id, STAGES_TAB)) {
      const jobRef = str(cells[STAGES.operationOrder]);
      if (!jobRef) continue;
      const jobId = findJob(jobRef);
      if (!jobId) {
        await park(c, run.id, STAGES_TAB, source_row, 'STAGE_UNKNOWN_JOB_ORDER',
          { jobRef }, cells);
        continue;
      }

      const ok = await attempt(c, run.id, STAGES_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_roll_stages (
             job_order_id, cut_started_at, cut_started_by, cut_metres,
             cut_ended_at, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [jobId, stamp(cells[STAGES.cutStartAt]), txt(cells[STAGES.cutStartBy]),
            num(cells[STAGES.cutMeters]), stamp(cells[STAGES.cutEndAt]), source_row]);
      });
      if (ok) bump('wh_roll_stages');
    }

    /* ----------------------------------------------------------- lots -- */
    for (const { source_row, cells } of await staged(c, run.id, LOTS_TAB)) {
      const label = str(cells[LOTS.lot]);
      const jobRef = str(cells[LOTS.operationOrder]);
      if (!label && !jobRef) continue;

      const jobId = findJob(jobRef);
      if (!jobId) {
        await park(c, run.id, LOTS_TAB, source_row, 'LOT_UNKNOWN_JOB_ORDER',
          { label, jobRef }, cells);
        continue;
      }

      /* The sheet writes a lot as `WS0350-1` -- the job order and the lot's
         number within it. The number after the final dash is the lot number;
         the rest is the parent, which is already resolved. */
      const m = /-(\d+)\s*$/.exec(label);
      const lotNo = m ? Number(m[1]) : null;
      if (lotNo === null) {
        await park(c, run.id, LOTS_TAB, source_row, 'LOT_NO_NUMBER',
          { label, jobRef }, cells);
        continue;
      }

      const status = normaliseLotStatus(cells[LOTS.status]);
      if (!status) {
        await park(c, run.id, LOTS_TAB, source_row, 'LOT_NO_STATUS',
          { label }, cells);
        continue;
      }

      const ok = await attempt(c, run.id, LOTS_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_roll_lots (
             job_order_id, lot_no, metres, cut_at, cut_by, production_qty,
             sent_at, sent_by, quality_count, quality_at, quality_by,
             difference, status, to_warehouse_at, to_warehouse_by, note,
             legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [jobId, lotNo, num(cells[LOTS.meters]), stamp(cells[LOTS.cutAt]),
            txt(cells[LOTS.cutBy]), int(cells[LOTS.productionQty]),
            stamp(cells[LOTS.sentAt]), txt(cells[LOTS.sentBy]),
            int(cells[LOTS.qualityCount]), stamp(cells[LOTS.qualityAt]),
            txt(cells[LOTS.qualityBy]), int(cells[LOTS.difference]), status,
            stamp(cells[LOTS.toWarehouseAt]), txt(cells[LOTS.toWarehouseBy]),
            txt(cells[LOTS.note]), source_row]);
      });
      if (ok) bump('wh_roll_lots');
    }

    /* ------------------------------------------------------- plan log -- */
    const PL = { at: 0, byEmail: 1, byName: 2, rollId: 3, change: 4, before: 5, after: 6, txId: 7 };
    for (const { source_row, cells } of await staged(c, run.id, ROLLS_PLAN_LOG_TAB)) {
      const rollRef = str(cells[PL.rollId]);
      if (!str(cells[PL.at]) && !rollRef) continue;

      const rollId = rollRef ? rollByNo.get(rollRef.toLowerCase()) ?? null : null;
      if (rollRef && !rollId) {
        /* The entry is kept whichever way: the log is the record that
           something happened, and losing it because the roll it names has
           gone is how an audit trail acquires a hole. `legacy_roll` keeps
           what it said. */
        await park(c, run.id, ROLLS_PLAN_LOG_TAB, source_row, 'PLANLOG_UNKNOWN_ROLL',
          { rollRef }, cells);
      }

      const ok = await attempt(c, run.id, ROLLS_PLAN_LOG_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_roll_plan_log (
             at, by_email, by_name, roll_id, legacy_roll, change,
             before_value, after_value, op_id, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [stamp(cells[PL.at]), txt(cells[PL.byEmail]), txt(cells[PL.byName]),
            rollId, txt(rollRef), txt(cells[PL.change]), txt(cells[PL.before]),
            txt(cells[PL.after]), txt(cells[PL.txId]), source_row]);
      });
      if (ok) bump('wh_roll_plan_log');
    }

    /* --------------------------------------------------------- events -- */
    for (const { source_row, cells } of await staged(c, run.id, ROLLS_EVENTS_TAB)) {
      if (!str(cells[ROLLS_EVENTS.at]) && !str(cells[ROLLS_EVENTS.action])) continue;
      const ok = await attempt(c, run.id, ROLLS_EVENTS_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_roll_events (
             at, action, by_email, by_name, reference, detail, op_id, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [stamp(cells[ROLLS_EVENTS.at]), txt(cells[ROLLS_EVENTS.action]),
            txt(cells[ROLLS_EVENTS.byEmail]), txt(cells[ROLLS_EVENTS.byName]),
            txt(cells[ROLLS_EVENTS.reference]), txt(cells[ROLLS_EVENTS.detail]),
            txt(cells[ROLLS_EVENTS.txId]), source_row]);
      });
      if (ok) bump('wh_roll_events');
    }

    /* ------------------------------------------------- return issues -- */
    /* Places resolve to rows now. A return into WH-05 lands on Return Check,
       which is a location of WH-05 and of nowhere else -- the pair has to
       resolve or the row is naming a shelf that does not exist. */
    const places = await c.query(
      `SELECT w.code AS warehouse, w.id AS warehouse_id,
              l.name AS location, l.id AS location_id
         FROM wh_warehouses w LEFT JOIN wh_locations l ON l.warehouse_id = w.id`);
    const warehouseByCode = new Map<string, string>();
    const locationByPair = new Map<string, string>();
    for (const p of places.rows) {
      warehouseByCode.set(String(p.warehouse).toLowerCase(), p.warehouse_id);
      if (p.location) {
        locationByPair.set(
          `${String(p.warehouse).toLowerCase()}|${String(p.location).toLowerCase()}`,
          p.location_id);
      }
    }

    for (const { source_row, cells } of await staged(c, run.id, RETURN_ISSUES_TAB)) {
      const reference = str(cells[RETURN_ISSUES.issueId]);
      if (!reference) {
        if (str(cells[RETURN_ISSUES.order])) {
          await park(c, run.id, RETURN_ISSUES_TAB, source_row, 'RETURN_NO_ISSUE_ID',
            {}, cells);
        }
        continue;
      }

      const whCode = str(cells[RETURN_ISSUES.warehouse]);
      const locName = str(cells[RETURN_ISSUES.location]);
      const warehouseId = whCode ? warehouseByCode.get(whCode.toLowerCase()) ?? null : null;
      const locationId = whCode && locName
        ? locationByPair.get(`${whCode.toLowerCase()}|${locName.toLowerCase()}`) ?? null
        : null;
      if (whCode && !warehouseId) {
        await park(c, run.id, RETURN_ISSUES_TAB, source_row, 'RETURN_UNKNOWN_WAREHOUSE',
          { warehouse: whCode }, cells);
      } else if (locName && !locationId) {
        await park(c, run.id, RETURN_ISSUES_TAB, source_row, 'RETURN_UNKNOWN_LOCATION',
          { warehouse: whCode, location: locName }, cells);
      }

      const ok = await attempt(c, run.id, RETURN_ISSUES_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_return_issues (
             reference, reported_at, order_no, order_type, patch,
             shipped, returned, unexpected, warehouse_id, location_id,
             legacy_warehouse, legacy_location, reported_by, reported_by_email,
             legacy_attachment_url, status, comment, handled_by, handled_at,
             legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
          [reference, stamp(cells[RETURN_ISSUES.loggedAt]),
            txt(cells[RETURN_ISSUES.order]), txt(cells[RETURN_ISSUES.orderType]),
            txt(cells[RETURN_ISSUES.shippedPatch]),
            txt(cells[RETURN_ISSUES.shippedItems]), txt(cells[RETURN_ISSUES.returnedItems]),
            txt(cells[RETURN_ISSUES.unexpectedItems]),
            warehouseId, locationId, txt(whCode), txt(locName),
            txt(cells[RETURN_ISSUES.enteredBy]), txt(cells[RETURN_ISSUES.enteredByEmail]),
            txt(cells[RETURN_ISSUES.attachment]), txt(cells[RETURN_ISSUES.status]),
            txt(cells[RETURN_ISSUES.comment]), txt(cells[RETURN_ISSUES.handledBy]),
            stamp(cells[RETURN_ISSUES.handledAt]), source_row]);
      });
      if (ok) bump('wh_return_issues');
    }

    /* ------------------------------------------------------- patches -- */
    const patchByNo = new Map<string, string>();
    for (const { source_row, cells } of await staged(c, run.id, PATCH_LOG_TAB)) {
      const patchNo = str(cells[PATCH_LOG.patch]);
      if (!patchNo) continue;

      const ok = await attempt(c, run.id, PATCH_LOG_TAB, source_row, cells, async () => {
        const r = await c.query(
          `INSERT INTO wh_patches (
             patch_no, serial, first_sent_at, last_sent_at, sent_by, sent_by_email,
             times_sent, orders, units, status, closed_by, closed_at,
             comment_count, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING id`,
          [patchNo, int(cells[PATCH_LOG.serial]),
            stamp(cells[PATCH_LOG.firstSent]), stamp(cells[PATCH_LOG.lastSent]),
            txt(cells[PATCH_LOG.sentBy]), txt(cells[PATCH_LOG.sentByEmail]),
            int(cells[PATCH_LOG.timesSent]), int(cells[PATCH_LOG.orders]),
            int(cells[PATCH_LOG.units]), txt(cells[PATCH_LOG.status]),
            txt(cells[PATCH_LOG.closedBy]), stamp(cells[PATCH_LOG.closedAt]),
            int(cells[PATCH_LOG.comments]), source_row]);
        patchByNo.set(patchNo.toLowerCase(), r.rows[0].id);
      });
      if (ok) bump('wh_patches');
    }

    for (const { source_row, cells } of await staged(c, run.id, BATCH_COMMENTS_TAB)) {
      const patchNo = str(cells[BATCH_COMMENTS.patch]);
      const body = str(cells[BATCH_COMMENTS.comment]);
      if (!patchNo && !body) continue;

      const patchId = patchByNo.get(patchNo.toLowerCase()) ?? null;
      if (patchNo && !patchId) {
        await park(c, run.id, BATCH_COMMENTS_TAB, source_row, 'COMMENT_UNKNOWN_PATCH',
          { patchNo }, cells);
      }

      const ok = await attempt(c, run.id, BATCH_COMMENTS_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_patch_comments (
             patch_id, legacy_patch, at, by_email, by_name, body, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [patchId, txt(patchNo), stamp(cells[BATCH_COMMENTS.at]),
            txt(cells[BATCH_COMMENTS.byEmail]), txt(cells[BATCH_COMMENTS.by]),
            txt(body), source_row]);
      });
      if (ok) bump('wh_patch_comments');
    }

    /* ----------------------------------------------------- documents -- */
    /* Both tabs, into one table. They are the same thing kept apart only
       because they were built at different times. */
    for (const { source_row, cells } of await staged(c, run.id, DOCS_REGISTER_TAB)) {
      const serial = str(cells[DOCS_REGISTER.serial]);
      const kind = str(cells[DOCS_REGISTER.document]);
      if (!serial && !kind) continue;
      if (!serial || !kind) {
        await park(c, run.id, DOCS_REGISTER_TAB, source_row, 'DOCUMENT_INCOMPLETE',
          { serial, kind }, cells);
        continue;
      }

      const ok = await attempt(c, run.id, DOCS_REGISTER_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_documents (
             serial, document_kind, reference, patch, units,
             first_printed_by, first_printed_at, times_printed,
             last_printed_by, last_printed_at, source_tab, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [serial, kind, txt(cells[DOCS_REGISTER.operation]),
            txt(cells[DOCS_REGISTER.patch]), int(cells[DOCS_REGISTER.units]),
            txt(cells[DOCS_REGISTER.firstPrintedBy]),
            stamp(cells[DOCS_REGISTER.firstPrintedAt]),
            int(cells[DOCS_REGISTER.timesPrinted]),
            txt(cells[DOCS_REGISTER.lastPrintedBy]),
            stamp(cells[DOCS_REGISTER.lastPrintedAt]),
            DOCS_REGISTER_TAB, source_row]);
      });
      if (ok) bump('wh_documents');
    }

    for (const { source_row, cells } of await staged(c, run.id, PRINT_DOCS_TAB)) {
      const serial = str(cells[PRINT_DOCS.serial]);
      const kind = str(cells[PRINT_DOCS.type]);
      if (!serial && !kind) continue;
      if (!serial || !kind) {
        await park(c, run.id, PRINT_DOCS_TAB, source_row, 'DOCUMENT_INCOMPLETE',
          { serial, kind }, cells);
        continue;
      }

      const ok = await attempt(c, run.id, PRINT_DOCS_TAB, source_row, cells, async () => {
        await c.query(
          `INSERT INTO wh_documents (
             serial, document_kind, reference, units, items,
             first_printed_by, first_printed_at, times_printed,
             last_printed_by, last_printed_at, source_tab, legacy_source_row)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [serial, kind, txt(cells[PRINT_DOCS.ref]),
            int(cells[PRINT_DOCS.units]), int(cells[PRINT_DOCS.items]),
            txt(cells[PRINT_DOCS.createdBy]), stamp(cells[PRINT_DOCS.created]),
            int(cells[PRINT_DOCS.timesPrinted]),
            txt(cells[PRINT_DOCS.lastPrintedBy]), stamp(cells[PRINT_DOCS.lastPrinted]),
            PRINT_DOCS_TAB, source_row]);
      });
      if (ok) bump('wh_documents');
    }
  });

  return { counts, quarantined: [...quarantined] };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const db = (await one<any>('SELECT current_database() AS name'))!.name as string;
  if (PRODUCTION_DB.test(db) && !opts.confirmProduction) {
    throw new Error(
      `Refusing to transform into "${db}", which looks like production.\n`
      + '  This truncates the domain tables it owns. Point DATABASE_URL at a '
      + 'development\n  database, or pass --confirm-production if this is the backfill.');
  }

  const run = opts.runId
    ? await one<any>(`SELECT id, source, status FROM wh_import_runs WHERE id = $1`, [opts.runId])
    : await one<any>(
      `SELECT id, source, status FROM wh_import_runs
        ORDER BY started_at DESC LIMIT 1`);
  if (!run) {
    throw new Error('No extract run to transform. Run the extractor first.');
  }
  if (run.source === 'production' && !opts.confirmProduction) {
    throw new Error(
      'That extract is production data. Re-run with --confirm-production if '
      + 'this is the backfill.');
  }

  console.log(`\nWarehouse transform`);
  console.log(`  database     ${db}`);
  console.log(`  import run   ${run.id}`);
  console.log(`  source       ${run.source}`
    + (run.source === 'test' ? '   (a rehearsal — no figure from it is a baseline)' : ''));

  const transformId = (await one<any>(
    `INSERT INTO wh_transform_runs (import_run_id, source)
     VALUES ($1,$2) RETURNING id`, [run.id, run.source]))!.id as string;
  console.log(`  transform    ${transformId}\n`);

  const { counts, quarantined: parked } = await transformRun(run);

  /* ---------------------------------------------------------- report -- */
  for (const [table, n] of Object.entries(counts).sort()) {
    console.log(`  ${table.padEnd(22)} ${String(n).padStart(7)}`);
  }

  const byReason = new Map<string, number>();
  for (const q of quarantined) byReason.set(q.reason, (byReason.get(q.reason) ?? 0) + 1);

  if (byReason.size) {
    console.log(`\n  Quarantined — each one a decision, none of them lost:`);
    for (const [reason, n] of [...byReason].sort((a, b) => b[1] - a[1])) {
      console.log(`    ${reason.padEnd(32)} ${String(n).padStart(6)}`);
    }
  } else {
    console.log(`\n  Nothing quarantined.`);
  }

  await query(
    `UPDATE wh_transform_runs
        SET finished_at = now(), status = 'DONE', counts = $2::jsonb
      WHERE id = $1`,
    [transformId, JSON.stringify({ ...counts, quarantined: quarantined.length })]);

  console.log(`\n  transform ${transformId} — DONE\n`);
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
