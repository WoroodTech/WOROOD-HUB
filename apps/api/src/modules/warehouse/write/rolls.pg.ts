/**
 * The roll cycle, in PostgreSQL.
 *
 *   received → planned → handed over → at workshop
 *   → reported batch by batch → received batch by batch → delivered → closed
 *
 * Phase 5 step 2e. Against `wh_rolls`, `wh_job_orders`, `wh_roll_batches`,
 * `wh_roll_events` and `wh_roll_plan_log`, posting stock through
 * `WarehousePgLedgerWriter` — the writer step 2d built and proved.
 *
 * **Wired to nothing.** `WarehouseRollsService` still owns the twenty-two
 * endpoints and still writes to the sheet.
 *
 * ---
 *
 * ## `receiveBatch` is the whole reason this is the hard one
 *
 * It is `rlPostStock_`, and without it receiving is cosmetic: the batch goes
 * to Received, the paper prints, the job order closes, and not one piece
 * reaches the stock the business sells from.
 *
 * One Receiving into WH-03 for the total, then a Transfer out of it per
 * grade. The staging step is what makes the paper checkable: the total that
 * went in is one movement, and where the grades went afterwards is four more
 * that add up to it.
 *
 * **The five postings are not one transaction.** Each is its own ledger
 * entry, so a retry after a half-finished run has to skip the legs that
 * already went in rather than double them — which is what the per-leg op id
 * is for, derived from the job order and batch so a retry from a different
 * tab is still the same key.
 *
 * **Stock first, the batch row second.** If the posting fails, nothing has
 * been written and the patch is still waiting to be counted. The other order
 * books the receipt and then loses the stock, which is the state nobody can
 * see from any screen: the batch reads Received and the pieces are not there.
 *
 * ## Three allocators, all of them counters now
 *
 * The roll id, the job order serial and the handover serial are all
 * `MAX(…) + 1` over a tab in the Sheets path — read then written, which two
 * callers at once both pass. Here all three are `wh_serials` rows advanced
 * by one `UPDATE … RETURNING` inside the caller's transaction.
 *
 * The J.O allocator takes its maximum over the `J.O ###` pattern only, so
 * the workshop's own legacy `WS####` serials cannot perturb it — they are
 * numbers on papers people still hold and are never extended.
 */
import {
  BadRequestException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { one, query, tx } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import {
  ROLL_NEXT, ROLL_STATUS, RollStatus,
  WORKSHOP_GRADE_DESTINATIONS, WORKSHOP_RECEIVING_WAREHOUSE,
} from '../sheets/tabs';
import { WarehousePgLedgerWriter } from './ledger-writer';
import { BatchReporter } from './stages.pg';
import { WarehouseDocumentsPgService } from './documents.pg';
import {
  RECONCILE_DEFAULTS, SavePlanResult, assertReadyToComplete, completionDetail,
  completionFlag, reconcile,
} from './rolls-rules';

@Injectable()
export class WarehouseRollsPgService implements BatchReporter {
  private readonly log = new Logger('WarehouseRollsPg');

  constructor(
    private readonly ledger: WarehousePgLedgerWriter,
    /* Serials and printed papers are the documents domain, and that is
       where the table is. See `documentPrint` below. */
    private readonly documents: WarehouseDocumentsPgService,
    private readonly audit?: AuditService,
  ) {}

  /* ---------------------------------------------------------- reads -- */

  /** Every roll in the register. */
  async rolls(filter: { status?: string; operationOrder?: string } = {}) {
    const rows = await query<any>(
      `SELECT r.roll_no, COALESCE(c.code, r.legacy_code, '') AS roll_code,
              COALESCE(c.name, r.legacy_name, '')            AS roll_name,
              COALESCE(r.ctn,'') AS ctn, COALESCE(r.po_number,'') AS po_number,
              COALESCE(r.metres,0) AS metres,
              r.received_on, COALESCE(r.received_by,'') AS received_by,
              r.status, r.plan_priority, r.planned_date,
              COALESCE(r.plan_note,'') AS plan_note,
              COALESCE(j.serial,'') AS operation_order,
              COALESCE(r.expected_units,0) AS expected_units,
              COALESCE(r.note,'') AS note, r.legacy_source_row
         FROM wh_rolls r
         LEFT JOIN wh_roll_catalogue c ON c.id = r.catalogue_id
         LEFT JOIN wh_job_orders j ON j.id = r.job_order_id
        WHERE ($1::text IS NULL OR r.status = $1)
          AND ($2::text IS NULL OR lower(COALESCE(j.serial,'')) = lower($2))
        ORDER BY r.roll_no`,
      [filter.status ?? null, filter.operationOrder ?? null]);

    return rows.map((r) => ({
      rowNumber: r.legacy_source_row ?? 0,
      rollId: r.roll_no,
      rollCode: r.roll_code,
      rollName: r.roll_name,
      ctn: r.ctn,
      poNumber: r.po_number,
      meters: Number(r.metres),
      received: r.received_on ?? '',
      receivedBy: r.received_by,
      status: r.status,
      planPriority: r.plan_priority === null ? '' : String(r.plan_priority),
      plannedDate: r.planned_date ?? '',
      planNote: r.plan_note,
      operationOrder: r.operation_order,
      expectedUnits: Number(r.expected_units),
      note: r.note,
    }));
  }

  /** Every job order, with the totals its batches add up to. */
  async jobOrders(filter: { status?: string } = {}) {
    const rows = await query<any>(
      `SELECT j.serial, j.issued_on, COALESCE(j.issued_by,'') AS issued_by,
              COALESCE(j.roll_count,0) AS roll_count,
              COALESCE(j.metres,0) AS metres,
              COALESCE(j.expected_units,0) AS expected_units,
              COALESCE(j.grade_a,0) AS grade_a,
              COALESCE(j.grade_b,0) AS grade_b,
              COALESCE(j.grade_c,0) AS grade_c,
              COALESCE(j.fabrication_waste,0) AS fabrication_waste,
              COALESCE(j.material_waste,0)    AS material_waste,
              COALESCE(j.dry_clean,0)         AS dry_clean,
              j.delivered_on, COALESCE(j.delivered_by,'') AS delivered_by,
              COALESCE(j.variance,0) AS variance, COALESCE(j.flag,'') AS flag,
              j.status, COALESCE(j.note,'') AS note, j.legacy_source_row,
              COALESCE(b.ws_total,0) AS ws_total, COALESCE(b.ws_a,0) AS ws_a,
              COALESCE(b.ws_b,0) AS ws_b, COALESCE(b.ws_c,0) AS ws_c,
              (SELECT string_agg(r.roll_no, ', ' ORDER BY r.roll_no)
                 FROM wh_rolls r WHERE r.job_order_id = j.id) AS roll_ids
         FROM wh_job_orders j
         LEFT JOIN LATERAL (
           SELECT SUM(workshop_total) ws_total, SUM(workshop_a) ws_a,
                  SUM(workshop_b) ws_b, SUM(workshop_c) ws_c
             FROM wh_roll_batches WHERE job_order_id = j.id) b ON true
        WHERE $1::text IS NULL OR j.status = $1
        ORDER BY j.serial`, [filter.status ?? null]);

    return rows.map((r) => ({
      rowNumber: r.legacy_source_row ?? 0,
      operationOrder: r.serial,
      issued: r.issued_on ?? '',
      issuedBy: r.issued_by,
      rolls: Number(r.roll_count),
      meters: Number(r.metres),
      expectedUnits: Number(r.expected_units),
      gradeA: Number(r.grade_a), gradeB: Number(r.grade_b),
      gradeC: Number(r.grade_c),
      workshopTotal: Number(r.ws_total), workshopA: Number(r.ws_a),
      workshopB: Number(r.ws_b), workshopC: Number(r.ws_c),
      /* The three the performance report measures waste with, and the
         delivery figures `expectedByJob` reads once an order is done. */
      fabricationWaste: Number(r.fabrication_waste),
      materialWaste: Number(r.material_waste),
      dryClean: Number(r.dry_clean),
      delivered: r.delivered_on ?? '',
      deliveredBy: r.delivered_by,
      variance: Number(r.variance),
      flag: r.flag,
      status: r.status,
      note: r.note,
      rollIds: r.roll_ids ?? '',
    }));
  }

  /** Every batch on one job order. */
  async batches(operationOrder: string) {
    const rows = await query<any>(
      `SELECT b.batch_no, b.reported_at, COALESCE(b.reported_by,'') AS reported_by,
              COALESCE(b.workshop_total,0) ws_total, COALESCE(b.workshop_a,0) ws_a,
              COALESCE(b.workshop_b,0) ws_b, COALESCE(b.workshop_c,0) ws_c,
              COALESCE(b.workshop_global,0) ws_global,
              COALESCE(b.workshop_note,'') ws_note,
              b.status, b.received_on, COALESCE(b.received_by,'') AS received_by,
              COALESCE(b.received_a,0) got_a, COALESCE(b.received_b,0) got_b,
              COALESCE(b.received_c,0) got_c,
              COALESCE(b.received_global,0) got_global,
              COALESCE(b.receiving_note,'') got_note,
              b.fully_delivered, b.legacy_source_row
         FROM wh_roll_batches b
         JOIN wh_job_orders j ON j.id = b.job_order_id
        WHERE lower(j.serial) = lower($1)
        ORDER BY b.batch_no`, [String(operationOrder ?? '').trim()]);

    return rows.map(shapeBatch);
  }

  /** Every batch across every job order, newest first. */
  async allBatches(filter: { status?: string; limit?: number } = {}) {
    const rows = await query<any>(
      `SELECT j.serial AS operation_order, b.batch_no, b.reported_at,
              COALESCE(b.reported_by,'') AS reported_by,
              COALESCE(b.workshop_total,0) ws_total, COALESCE(b.workshop_a,0) ws_a,
              COALESCE(b.workshop_b,0) ws_b, COALESCE(b.workshop_c,0) ws_c,
              COALESCE(b.workshop_global,0) ws_global,
              COALESCE(b.workshop_note,'') ws_note,
              b.status, b.received_on, COALESCE(b.received_by,'') AS received_by,
              COALESCE(b.received_a,0) got_a, COALESCE(b.received_b,0) got_b,
              COALESCE(b.received_c,0) got_c,
              COALESCE(b.received_global,0) got_global,
              COALESCE(b.receiving_note,'') got_note,
              b.fully_delivered, b.legacy_source_row
         FROM wh_roll_batches b
         JOIN wh_job_orders j ON j.id = b.job_order_id
        WHERE $1::text IS NULL OR b.status = $1
        ORDER BY b.reported_at DESC NULLS LAST, b.created_at DESC
        LIMIT $2`,
      [filter.status ?? null, Math.min(filter.limit ?? 300, 2000)]);

    return rows.map((r) => ({
      ...shapeBatch(r), operationOrder: r.operation_order,
    }));
  }

  /** The fabrics a roll may be. */
  async catalogue() {
    const rows = await query<any>(
      `SELECT code, name FROM wh_roll_catalogue
        WHERE retired_at IS NULL ORDER BY name`);
    return rows.map((r) => ({ code: r.code, name: r.name }));
  }

  /** What happened, newest first. */
  async events(q?: string, limit = 300) {
    const want = (q ?? '').trim().toLowerCase();
    const rows = await query<any>(
      `SELECT at, COALESCE(action,'') action, COALESCE(by_email,'') by_email,
              COALESCE(by_name,'') by_name, COALESCE(reference,'') reference,
              COALESCE(detail,'') detail, COALESCE(op_id,'') tx_id
         FROM wh_roll_events
        WHERE $1::text IS NULL
           OR lower(COALESCE(action,'') || ' ' || COALESCE(reference,'')
                 || ' ' || COALESCE(detail,'') || ' '
                 || COALESCE(by_name,'')) LIKE '%' || $1 || '%'
        ORDER BY at DESC NULLS LAST, id DESC
        LIMIT $2`, [want || null, Math.min(limit, 2000)]);
    return rows.map((r) => ({
      at: r.at ?? '', action: r.action, by: r.by_name || r.by_email,
      reference: r.reference, detail: r.detail, txId: r.tx_id,
    }));
  }

  /** What changed in the plan, and what it was before. */
  async planLog(limit = 300) {
    const rows = await query<any>(
      `SELECT l.at, COALESCE(l.by_name,'') by_name, COALESCE(r.roll_no,'') roll_no,
              COALESCE(l.change,'') change, COALESCE(l.before_value,'') before_value,
              COALESCE(l.after_value,'') after_value
         FROM wh_roll_plan_log l
         LEFT JOIN wh_rolls r ON r.id = l.roll_id
        ORDER BY l.at DESC NULLS LAST, l.id DESC
        LIMIT $1`, [Math.min(limit, 2000)]);
    return rows.map((r) => ({
      at: r.at ?? '', by: r.by_name, rollId: r.roll_no,
      change: r.change, before: r.before_value, after: r.after_value,
    }));
  }

  /**
   * How the floor is moving, between two dates — `rlPerf_`.
   *
   * Every figure is derived from the job orders issued in the period and
   * the register behind them; nothing is stored, so a number here cannot
   * disagree with the rows it is drawn from.
   *
   * Composed rather than re-queried: `jobOrders()` and `rolls()` above are
   * the same reads every other screen uses, which is what keeps one
   * definition of what a job order's totals are.
   */
  async performance(from: string, to: string) {
    const [jobs, register, unitsPerMeter] = await Promise.all([
      this.jobOrders(), this.rolls(), this.setting('unitsPerMeter', 1.43),
    ]);

    /*
     * Compared as calendar days, not as instants.
     *
     * `pg` hands a `date` back as a JS Date at **local** midnight, while
     * `Date.parse('2026-10-01')` reads the bound as **UTC** midnight. East
     * of Greenwich those are different days, so a job order issued on the
     * first day of the window fell outside it — which the suite caught.
     * A day is a day; compare the days.
     */
    const within = (when: unknown) => {
      const d = calendarDay(when);
      return d !== null && d >= from && d <= to;
    };
    const at = (when: unknown) => {
      const d = calendarDay(when);
      return d === null ? null : Date.parse(`${d}T00:00:00Z`);
    };
    const n = (v: unknown) => Number(v) || 0;

    const period = jobs.filter((j) => within(j.issued));
    const completed = period.filter(
      (j) => j.status === 'Closed' || j.status === 'Delivered');
    const live = period.filter((j) => j.status === 'At workshop');

    const expected = period.reduce((t, j) => t + n(j.expectedUnits), 0);
    const good = period.reduce((t, j) => t + n(j.gradeA), 0);
    const seconds = period.reduce((t, j) => t + n(j.gradeB), 0);
    /* Grade C counts as a piece that came back, not as missing fabric. */
    const thirds = period.reduce((t, j) => t + n(j.gradeC), 0);
    const waste = period.reduce(
      (t, j) => t + n(j.fabricationWaste) + n(j.materialWaste), 0);
    const received = good + seconds + thirds;
    const metres = period.reduce((t, j) => t + n(j.meters), 0);

    /* How long fabric took from entering the warehouse to a finished job
       order — the number that says whether the floor is moving. */
    const cycles: number[] = [];
    for (const j of completed) {
      const a = at(j.issued);
      const b = at(j.delivered);
      if (a !== null && b !== null && b >= a) {
        cycles.push(Math.round((b - a) / 86_400_000));
      }
    }
    const cycleDays = cycles.length
      ? Math.round((cycles.reduce((t, d) => t + d, 0) / cycles.length) * 10) / 10
      : 0;

    /* Out past the agreed days with nothing back. */
    const overdueAfter = await this.setting('overdueDays', 14);
    const now = Date.now();
    const overdue = live.filter((j) => {
      const t = at(j.issued);
      return t !== null && (now - t) / 86_400_000 > overdueAfter;
    });

    /* Fabric that has been sitting in the register a month or more. */
    const waiting = (r: any) => r.status === 'In stock' || r.status === 'Planned';
    const oldRolls = register.filter((r) => {
      if (!waiting(r)) return false;
      const t = at(r.received);
      return t !== null && (now - t) / 86_400_000 > 30;
    });
    /*
     * Metres on hand, asked of the table rather than summed off `register`.
     *
     * `rolls()` returns `meters` -- the roll's length, which is what the
     * Rolls screen shows and must keep showing. Fabric *on hand* is not the
     * same number once a roll can be drawn down in parts: the Real workbook's
     * ledger leaves a remainder on 27 of its 374 draws, and summing lengths
     * would report fabric that has already gone to the workshop.
     *
     * `metres_issued` is zero on every roll the application creates, so this
     * is the same arithmetic as before for anything but a backfilled roll.
     * Migration 0075.
     *
     * Read off `wh_roll_availability` rather than `wh_rolls` since 0084.
     * Fabric on hand is now the agreed opening balance plus what has arrived
     * since, less what has been issued -- and the backfilled rolls are
     * excluded from that sum because their fabric is already inside the
     * opening figure. Summing `wh_rolls` here would report the opening
     * balance twice over.
     */
    const inStockMetres = Number((await one<any>(
      `SELECT COALESCE(SUM(metres), 0) AS m FROM wh_roll_availability`))?.m ?? 0);

    const pct = (part: number, whole: number) =>
      whole ? Math.round((part / whole) * 1000) / 10 : 0;

    return {
      from, to,
      jobOrders: {
        total: period.length, completed: completed.length, live: live.length,
      },
      rollsReceived: {
        count: register.filter((r) => within(r.received)).length,
        metres: Math.round(register.filter((r) => within(r.received))
          .reduce((t, r) => t + n(r.meters), 0) * 10) / 10,
      },
      pieces: { expected, good, seconds, thirds, received, waste },
      /* Good against everything that came back — the headline figure. */
      goodPct: pct(good, received),
      wastePct: pct(waste, received + waste),
      variance: received - expected,
      variancePct: pct(received - expected, expected),
      /* Pieces a metre actually produced, against what the constant says it
         should. A yield below standard is fabric wasted in the cutting
         rather than in the sewing. */
      yieldPerMetre: metres ? Math.round((received / metres) * 100) / 100 : 0,
      standardYield: unitsPerMeter,
      cycleDays,
      overdue: overdue.length,
      stockAge: oldRolls.length,
      fabricInStock: {
        metres: Math.round(inStockMetres * 10) / 10,
        rolls: register.filter(waiting).length,
      },
    };
  }

  /**
   * Expected against delivered, per job order — `rlExpected_`.
   *
   * The cross-check: whoever is counting pieces onto a shelf can ask what
   * the job order was supposed to produce without loading the whole
   * register to find out.
   */
  async expectedByJob(which: string[] = []) {
    const want = new Set(which.map((w) => w.trim().toLowerCase()).filter(Boolean));
    const [jobs, batches] = await Promise.all([
      this.jobOrders(), this.allBatches({ limit: 2000 }),
    ]);

    const out: Record<string, any> = {};
    for (const j of jobs) {
      if (want.size && !want.has(j.operationOrder.toLowerCase())) continue;

      const mine = batches.filter(
        (b: any) => String(b.operationOrder).toLowerCase()
          === j.operationOrder.toLowerCase());
      const done = j.status === 'Delivered' || j.status === 'Closed';
      const reported = mine.reduce((n, b: any) => n + b.workshop.total, 0);

      out[j.operationOrder] = {
        expected: j.expectedUnits, meters: j.meters, rolls: j.rolls,
        status: j.status, issued: j.issued,
        /* Null rather than zero when the workshop has said nothing: the two
           are different answers and only one of them is a count. */
        report: reported
          ? {
              total: reported,
              a: mine.reduce((n, b: any) => n + b.workshop.a, 0),
              b: mine.reduce((n, b: any) => n + b.workshop.b, 0),
              c: mine.reduce((n, b: any) => n + b.workshop.c, 0),
            }
          : null,
        delivered: done
          ? {
              a: j.gradeA, b: j.gradeB, c: j.gradeC,
              fabricationWaste: j.fabricationWaste,
              materialWaste: j.materialWaste, dryClean: j.dryClean,
              date: j.delivered, variance: j.variance,
            }
          : null,
      };
    }
    return { ok: true, jobs: out };
  }

  /** One planning constant, with the Apps Script's own default behind it. */
  private async setting(key: string, fallback: number): Promise<number> {
    const r = await one<any>(
      `SELECT value FROM wh_settings WHERE key = $1`, [key]);
    const n = Number(r?.value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  /* --------------------------------------------------------- writes -- */

  /**
   * A roll arrives from the supplier.
   *
   * The roll id continues whatever the register already has, from a counter
   * rather than from `MAX(roll_no) + 1` over the rows — the latter re-issues
   * a number the moment the highest roll is deleted, and these numbers are
   * written on cartons.
   */
  async receive(p: Principal, dto: {
    rollCode?: string; rollName?: string; ctn?: string; meters: number;
    note?: string; poNumber?: string; txId?: string;
  }) {
    if (dto.txId && await this.alreadyDone(dto.txId)) {
      return { ok: true, duplicate: true } as any;
    }

    const code = String(dto.rollCode ?? '').trim();
    if (!code) throw new BadRequestException('Choose the roll from the list.');

    const ctn = String(dto.ctn ?? '').trim().toUpperCase();
    const poNumber = String(dto.poNumber ?? '').trim();
    const meters = Number(dto.meters);

    const made = await tx(async (c) => {
      const entry = (await c.query(
        `SELECT id, code, name FROM wh_roll_catalogue
          WHERE lower(code) = lower($1) AND retired_at IS NULL`, [code])).rows[0];
      if (!entry) {
        throw new BadRequestException(
          `${code} is not in the roll catalogue. Add it to the Rolls Summury `
          + 'tab first, so every screen calls this fabric the same thing.');
      }
      if (!ctn) throw new BadRequestException(`Enter the CTN for ${entry.name}.`);
      if (!poNumber) {
        throw new BadRequestException(
          `Enter the P.O number of Q.D for ${entry.name} · ${ctn}.`);
      }
      if (!Number.isFinite(meters) || meters <= 0 || meters > 2000) {
        throw new BadRequestException(
          'Length in metres must be more than 0 and no more than 2000.');
      }

      /*
       * The same carton of the same fabric, twice.
       *
       * A CTN may come round again once its roll is closed — the supplier
       * reuses serials — so only an open row blocks it.
       */
      const clash = (await c.query(
        `SELECT roll_no, status FROM wh_rolls
          WHERE catalogue_id = $1 AND lower(COALESCE(ctn,'')) = lower($2)
            AND status <> 'Closed' LIMIT 1`, [entry.id, ctn])).rows[0];
      if (clash) {
        throw new BadRequestException(
          `${entry.name} · ${ctn} is already in the register as `
          + `${clash.roll_no} (${clash.status}).`);
      }

      const rollId = await allocate(c, 'roll');
      const unitsPerMeter = await settingOf(c, 'unitsPerMeter', 1.43);

      await c.query(
        `INSERT INTO wh_rolls
           (roll_no, catalogue_id, legacy_code, legacy_name, ctn, metres,
            received_on, received_by, po_number, status, expected_units, note)
         VALUES ($1,$2,$3,$4,$5,$6, current_date, $7,$8,'In stock',$9,$10)`,
        [rollId, entry.id, entry.code, entry.name, ctn,
          Math.round(meters * 100) / 100, who(p), poNumber,
          Math.round(meters * unitsPerMeter), dto.note ?? null]);

      await logEvent(c, p, {
        action: 'Receive', reference: rollId, txId: dto.txId,
        detail: `${entry.name} ${ctn} ${Math.round(meters * 100) / 100}m`,
      });
      return { rollId, rollName: entry.name };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.receive',
      entityType: 'warehouse_roll', entityId: made.rollId,
      payload: { code, ctn, meters, poNumber },
    });
    return { ok: true, ...made };
  }

  /**
   * Set a roll's priority and planned date.
   *
   * Planning does not move fabric, so it is the one step that can be undone
   * freely — a priority is a statement of intent, and intent changes.
   */
  async plan(p: Principal, dto: {
    rollId: string; priority?: string; plannedDate?: string; note?: string;
  }) {
    await tx(async (c) => {
      const roll = await lockRoll(c, dto.rollId);
      if (roll.status === 'In stock') assertCanMoveTo(roll, 'Planned');
      else if (roll.status !== 'Planned') {
        throw new BadRequestException(
          `${roll.roll_no} is ${roll.status} and cannot be planned.`);
      }

      const priority = dto.priority === undefined || dto.priority === ''
        ? null : Number(dto.priority);
      const planned = String(dto.plannedDate ?? '').trim() || null;

      await planChange(c, p, roll, 'Priority',
        roll.plan_priority, priority);
      await planChange(c, p, roll, 'Planned date',
        roll.planned_date, planned);
      if (dto.note !== undefined) {
        await planChange(c, p, roll, 'Note', roll.plan_note, dto.note);
      }

      await c.query(
        `UPDATE wh_rolls
            SET status = 'Planned', plan_priority = $2, planned_date = $3::date,
                plan_note = COALESCE($4, plan_note)
          WHERE id = $1`,
        [roll.id, priority, planned, dto.note ?? null]);
    });
    return { ok: true };
  }

  /** Reorder the plan in one go. */
  async savePlan(p: Principal, dto: {
    items: Array<{ rollId: string; plannedDate?: string; note?: string }>;
    txId?: string;
  }): Promise<SavePlanResult> {
    /*
     * The list *is* the plan.
     *
     * This took `{ rolls: [{ rollId, priority, remove }] }` and the planning
     * screen sends `{ items: [{ rollId, plannedDate, note }], txId }` — so
     * `dto.rolls` was always undefined and every save answered "Nothing to
     * save." The screen would have stopped working outright on the day
     * writes switched, with a message that reads like the user's fault.
     *
     * Two consequences of taking the real body, beyond the field name:
     * priority is the roll's **position in the list**, not a number the
     * caller sends, and a roll that is Planned but absent from the list goes
     * back to stock. Dragging a roll out of the plan is how the plan is
     * emptied; there is no remove flag because the screen has no such
     * control.
     */
    if (await this.alreadyDone(dto.txId)) {
      return { ok: true, duplicate: true, changes: 0, rolls: 0 };
    }

    const items = dto.items ?? [];
    if (items.length > 500) {
      throw new BadRequestException('Too many rolls in one plan.');
    }

    const seen = new Set<string>();
    for (const i of items) {
      const id = String(i.rollId ?? '').trim();
      if (!id) throw new BadRequestException('A row in the plan has no roll.');
      if (seen.has(id.toLowerCase())) {
        throw new BadRequestException(`${id} is listed twice in the plan.`);
      }
      seen.add(id.toLowerCase());
    }

    const out = await tx(async (c) => {
      /*
       * Every roll in the plan, locked in one stable order.
       *
       * Sorted by id rather than by the order the screen sent, so two people
       * saving overlapping plans take the locks the same way round and
       * cannot deadlock. The *plan's* order is still the order sent — that
       * is what `priority` records.
       */
      const locked = new Map<string, any>();
      for (const id of [...seen].sort()) {
        const roll = await lockRoll(c, id);
        locked.set(id, roll);
      }

      /* Checked before anything is written: a plan that half-applies is
         harder to put right than one that was refused. */
      for (const roll of locked.values()) {
        if (roll.status !== 'In stock' && roll.status !== 'Planned') {
          throw new BadRequestException(
            `${roll.roll_no} is ${roll.status} and cannot be planned.`);
        }
      }

      let changes = 0;
      const logged = async (
        roll: any, change: string, before: unknown, after: unknown,
      ) => {
        const b = before === null || before === undefined ? '' : String(before);
        const a = after === null || after === undefined ? '' : String(after);
        if (b === a) return;
        await planChange(c, p, roll, change, b, a);
        changes++;
      };

      for (let n = 0; n < items.length; n++) {
        const i = items[n];
        const roll = locked.get(String(i.rollId).trim().toLowerCase())!;
        const priority = n + 1;
        const date = String(i.plannedDate ?? '').trim();
        const planNote = String(i.note ?? '').trim();

        if (roll.status === 'In stock') {
          await logged(roll, 'Added to plan', '', `#${priority}`);
        } else {
          await logged(roll, 'Priority',
            roll.plan_priority === null ? '' : `#${roll.plan_priority}`,
            `#${priority}`);
          await logged(roll, 'Planned date',
            roll.planned_date ? String(roll.planned_date).slice(0, 10) : '',
            date);
          await logged(roll, 'Note', roll.plan_note ?? '', planNote);
        }

        /* The date and the note are written as given, blank included: the
           screen's empty field means "clear it", not "leave it". */
        await c.query(
          `UPDATE wh_rolls
              SET status = 'Planned', plan_priority = $2,
                  planned_date = $3::date, plan_note = $4
            WHERE id = $1`,
          [roll.id, priority, date || null, planNote]);
      }

      /* Planned, and no longer in the list: back to stock. */
      const dropped = (await c.query(
        `SELECT id, roll_no, plan_priority FROM wh_rolls
          WHERE status = 'Planned'
            AND NOT (lower(roll_no) = ANY($1::text[]))
          ORDER BY roll_no FOR UPDATE`,
        [[...seen]])).rows;

      for (const roll of dropped) {
        await logged(roll, 'Removed from plan',
          roll.plan_priority === null ? '' : `#${roll.plan_priority}`, '');
        await c.query(
          `UPDATE wh_rolls
              SET status = 'In stock', plan_priority = NULL,
                  planned_date = NULL, plan_note = ''
            WHERE id = $1`, [roll.id]);
      }

      await logEvent(c, p, {
        action: 'Plan', txId: dto.txId,
        detail: `${changes} change${changes === 1 ? '' : 's'}, `
          + `${items.length} roll${items.length === 1 ? '' : 's'} in the plan`,
      });

      return { changes, rolls: items.length };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.savePlan',
      entityType: 'warehouse_plan', entityId: String(out.rolls),
      payload: { changes: out.changes, rolls: out.rolls },
    });

    return {
      ok: true, duplicate: false, changes: out.changes, rolls: out.rolls,
    };
  }

  /**
   * The warehouse hands rolls over.
   *
   * One paper, one serial (`W.R 002`), several rolls — and **no operation
   * number on it**, because the workshop assigns `J.O 001` when it picks a
   * roll up.
   *
   * Closing the gaps in the plan afterwards is `rlIssue_`'s own step: without
   * it the plan reads 1, 4, 7 after three handovers, and the next person to
   * reorder it is working against numbers that no longer mean position.
   */
  async issue(p: Principal, dto: { rollIds: string[]; note?: string; txId?: string }) {
    if (dto.txId && await this.alreadyDone(dto.txId)) {
      return { ok: true, duplicate: true } as any;
    }

    const ids = (dto.rollIds ?? []).map((s) => String(s).trim()).filter(Boolean);
    if (!ids.length) throw new BadRequestException('Choose at least one roll.');
    /* One lorry, one paper. Thirty is the Apps Script's own ceiling. */
    if (ids.length > 30) {
      throw new BadRequestException('Thirty rolls at most on one paper.');
    }

    const out = await tx(async (c) => {
      const chosen: any[] = [];
      for (const id of [...ids].sort()) {
        const roll = await lockRoll(c, id);
        assertCanMoveTo(roll, 'Handed over');
        chosen.push(roll);
      }

      for (const roll of chosen) {
        await c.query(
          `UPDATE wh_rolls SET status = 'Handed over' WHERE id = $1`, [roll.id]);
      }

      /* Renumber what is still planned from one. */
      await c.query(
        `WITH ordered AS (
           SELECT id, row_number() OVER (
                    ORDER BY plan_priority NULLS LAST, roll_no) AS rn
             FROM wh_rolls WHERE status = 'Planned')
         UPDATE wh_rolls r SET plan_priority = o.rn
           FROM ordered o WHERE o.id = r.id AND r.plan_priority IS DISTINCT FROM o.rn`);

      const units = chosen.reduce((n, r) => n + (Number(r.expected_units) || 0), 0);

      /*
       * The paper, and its serial. A handover is signed by the warehouse and
       * the workshop, so it needs one fixed number both copies carry.
       */
      const serial = await allocate(c, 'handover');
      await c.query(
        `INSERT INTO wh_documents
           (serial, document_kind, reference, units, first_printed_by,
            first_printed_at, times_printed, last_printed_by, last_printed_at,
            source_tab)
         VALUES ($1,'Handover',$2,$3,$4, now(), 0, $4, now(), 'Print Documents')`,
        [serial, chosen.map((r) => r.roll_no).join(', '), units, who(p)]);

      await logEvent(c, p, {
        action: 'Handover', reference: serial, txId: dto.txId,
        detail: `${chosen.map((r) => r.roll_no).join(', ')} · `
          + `${chosen.length} roll${chosen.length === 1 ? '' : 's'} · `
          + `${units} units expected${dto.note ? ` · ${dto.note}` : ''}`,
      });

      return { rolls: chosen.length, units, serial };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.issue',
      entityType: 'warehouse_roll', entityId: ids.join(', '),
      payload: { rolls: out.rolls, units: out.units, serial: out.serial },
    });
    return { ok: true, ...out };
  }

  /**
   * The workshop picks up one roll and opens a job order on it.
   *
   * The number and the expected pieces are both worked out rather than
   * typed: `J.O 001` is the next in the series, and the pieces are the
   * roll's metres times what a metre yields.
   */
  async startJobOrder(p: Principal, dto: { rollId: string; note?: string }) {
    const out = await tx(async (c) => {
      const roll = await lockRoll(c, dto.rollId);
      /* The sheet's word. A roll the workshop has picked up is `At workshop`
         — there is no `Issued` state and never was. */
      assertCanMoveTo(roll, 'At workshop');

      const serial = await allocate(c, 'job_order');
      const unitsPerMeter = await settingOf(c, 'unitsPerMeter', 1.43);
      const metres = Number(roll.metres) || 0;
      const expected = Number(roll.expected_units)
        || Math.round(metres * unitsPerMeter);

      const job = (await c.query(
        `INSERT INTO wh_job_orders
           (serial, issued_on, issued_by, roll_count, metres, expected_units,
            status, note)
         VALUES ($1, current_date, $2, 1, $3, $4, 'At workshop', $5)
         RETURNING id`,
        [serial, who(p), metres, expected, dto.note ?? null])).rows[0];

      await c.query(
        `UPDATE wh_rolls
            SET status = 'At workshop', job_order_id = $2, issued_on = current_date
          WHERE id = $1`, [roll.id, job.id]);

      await logEvent(c, p, {
        action: 'Job order opened', reference: serial,
        detail: `${roll.roll_no} · ${metres}m · ${expected} units expected`,
      });
      return { operationOrder: serial, expectedUnits: expected };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.start',
      entityType: 'warehouse_job_order', entityId: out.operationOrder,
      payload: { rollId: dto.rollId, expected: out.expectedUnits },
    });
    return { ok: true, ...out };
  }

  /**
   * The workshop reports a batch. **This is the `BatchReporter` stages
   * `handOver` needs.**
   *
   * A batch number given instead of taken corrects a patch already reported,
   * and only a manager may: without it a typo in the workshop's figures
   * becomes a second patch and the job order reads as having produced twice.
   */
  async report(p: Principal, dto: {
    operationOrder: string;
    total: number; gradeA: number; gradeB: number; gradeC: number;
    global?: number; note?: string; batch?: number; fullyDelivered?: boolean;
  }, canManage = false) {
    const total = whole(dto.total, 'the total');
    const a = whole(dto.gradeA, 'Grade A');
    const b = whole(dto.gradeB, 'Grade B');
    const c = whole(dto.gradeC, 'Grade C');
    const global = whole(dto.global ?? 0, 'Global');

    if (total < 1) throw new BadRequestException('Enter the total produced.');
    if (a + b + c !== total) {
      throw new BadRequestException(
        `The total (${total}) must equal A + B + C (${a + b + c}).`);
    }
    if (global > a) {
      /* Global is a subset of Grade A, not a fourth grade. */
      throw new BadRequestException(
        `Global (${global}) cannot be more than Grade A (${a}).`);
    }

    const out = await tx(async (cx) => {
      const job = await lockJob(cx, dto.operationOrder);
      if (job.status !== 'At workshop') {
        throw new BadRequestException(
          `${job.serial} is ${job.status} — no more batches can be reported.`);
      }

      const done = (await cx.query(
        `SELECT 1 FROM wh_roll_batches
          WHERE job_order_id = $1 AND fully_delivered LIMIT 1`, [job.id])).rows[0];
      if (done) {
        throw new BadRequestException(
          `${job.serial} was already marked fully delivered.`);
      }

      const editing = Number(dto.batch) || 0;
      let batchNo = editing;

      if (editing) {
        if (!canManage) {
          throw new BadRequestException(
            'A reported patch can only be changed by a manager.');
        }
        const target = (await cx.query(
          `SELECT id, status FROM wh_roll_batches
            WHERE job_order_id = $1 AND batch_no = $2`, [job.id, editing])).rows[0];
        if (!target) throw new NotFoundException(`Patch ${editing} is not there.`);
        if (target.status !== 'Reported') {
          throw new BadRequestException(
            `Patch ${editing} was already received and cannot be changed.`);
        }
        await cx.query(
          `UPDATE wh_roll_batches
              SET reported_at = now(), reported_by = $2, workshop_total = $3,
                  workshop_a = $4, workshop_b = $5, workshop_c = $6,
                  workshop_global = $7, workshop_note = $8, fully_delivered = $9
            WHERE id = $1`,
          [target.id, who(p), total, a, b, c, global,
            dto.note ?? null, !!dto.fullyDelivered]);
      } else {
        const next = (await cx.query(
          `SELECT COALESCE(MAX(batch_no),0) + 1 AS n FROM wh_roll_batches
            WHERE job_order_id = $1`, [job.id])).rows[0];
        batchNo = Number(next.n);
        await cx.query(
          `INSERT INTO wh_roll_batches
             (job_order_id, batch_no, reported_at, reported_by, workshop_total,
              workshop_a, workshop_b, workshop_c, workshop_global,
              workshop_note, status, fully_delivered)
           VALUES ($1,$2, now(), $3,$4,$5,$6,$7,$8,$9,'Reported',$10)`,
          [job.id, batchNo, who(p), total, a, b, c, global,
            dto.note ?? null, !!dto.fullyDelivered]);
      }

      /* The job order's totals follow the correction, or they keep counting
         the figures that were just replaced. */
      await resumJob(cx, job.id);

      await logEvent(cx, p, {
        action: editing ? 'Workshop report (edited)' : 'Workshop report',
        reference: `${job.serial} #${batchNo}`,
        detail: `${total} pieces · A ${a} · B ${b} · C ${c}`
          + (global ? ` · ${global} global` : '')
          + (dto.fullyDelivered ? ' · last patch' : ''),
      });
      return { batch: batchNo, serial: job.serial };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.report',
      entityType: 'warehouse_job_order', entityId: out.serial,
      payload: { batch: out.batch, total, a, b, c, global,
        last: !!dto.fullyDelivered },
    });
    return { ok: true, batch: out.batch, last: !!dto.fullyDelivered };
  }

  /**
   * The warehouse receives a reported batch, and the stock moves.
   *
   * **Stock first, the batch row second.** See the header.
   */
  async receiveBatch(p: Principal, dto: {
    operationOrder: string; batch: number;
    gradeA: number; gradeB: number; gradeC: number;
    global?: number; note?: string; fullyDelivered?: boolean;
    item?: string; opId?: string;
  }, canManage = false) {
    const a = whole(dto.gradeA, 'Grade A');
    const b = whole(dto.gradeB, 'Grade B');
    const c = whole(dto.gradeC, 'Grade C');
    const global = whole(dto.global ?? 0, 'Global');
    if (global > a) {
      throw new BadRequestException(
        `Global (${global}) cannot be more than Grade A (${a}).`);
    }
    const total = a + b + c;
    if (total < 1) {
      throw new BadRequestException(
        'Nothing to receive — enter at least one piece.');
    }

    /* Checked before anything is posted, because the stock cannot be taken
       back once it is in. */
    const ready = await tx(async (cx) => {
      const job = await lockJob(cx, dto.operationOrder);
      const row = (await cx.query(
        `SELECT id, batch_no, status,
                COALESCE(workshop_a,0) AS workshop_a,
                COALESCE(workshop_b,0) AS workshop_b,
                COALESCE(workshop_c,0) AS workshop_c
           FROM wh_roll_batches
          WHERE job_order_id = $1 AND batch_no = $2`,
        [job.id, Number(dto.batch)])).rows[0];
      if (!row) throw new NotFoundException('That batch is not there.');
      if (row.status !== 'Reported') {
        throw new BadRequestException(
          `Batch ${row.batch_no} is already ${String(row.status).toLowerCase()}.`);
      }

      /*
       * The note has to begin with the job order number. It travels onto the
       * stock movement, and a movement whose note does not name the order it
       * came from cannot be traced back to this paper.
       */
      const note = String(dto.note ?? '').trim();
      if (!note.toLowerCase().startsWith(job.serial.toLowerCase())) {
        throw new BadRequestException(
          `The note must start with the job order number, ${job.serial}.`);
      }

      /*
       * More than the order has left to give. Two rolls getting mixed up on
       * the counter is the mistake this catches, and counting it in is far
       * more expensive than refusing it.
       */
      const already = Number((await cx.query(
        `SELECT COALESCE(SUM(COALESCE(received_a,0) + COALESCE(received_b,0)
                            + COALESCE(received_c,0)),0) AS n
           FROM wh_roll_batches
          WHERE job_order_id = $1 AND status = 'Received'`,
        [job.id])).rows[0].n);
      const left = Number(job.expected_units ?? 0) - already;
      if (total > left && !canManage) {
        throw new BadRequestException(
          `Over by ${total - left} piece${total - left === 1 ? '' : 's'}: `
          + `${job.serial} should produce ${job.expected_units} and `
          + `${already} were already received, so only ${Math.max(0, left)} `
          + 'are left. Check the count — two rolls may be mixed. '
          + 'A supply chain manager can approve an exception.');
      }
      return {
        job, batchId: row.id, batchNo: row.batch_no, note,
        workshopSaid: {
          a: Number(row.workshop_a), b: Number(row.workshop_b),
          c: Number(row.workshop_c),
        },
      };
    });

    /* The stock, through the writer step 2d proved. */
    const posted = await this.postWorkshopStock(p, {
      serial: ready.job.serial, batch: ready.batchNo, item: dto.item,
      note: ready.note, a, b, c, global, opId: dto.opId,
    }, canManage);

    /*
     * What the warehouse counted against what the workshop said it sent.
     *
     * Recorded explicitly, because a quiet discrepancy is the one that costs
     * somebody a day reconciling later — and because `complete()` reads
     * these same two figures to decide whether the job order's own verdict
     * carries the "Differs from workshop" sentence.
     */
    const difference = {
      a: a - ready.workshopSaid.a,
      b: b - ready.workshopSaid.b,
      c: c - ready.workshopSaid.c,
    };
    const flag = (difference.a || difference.b || difference.c)
      ? `Differs from workshop (A ${ready.workshopSaid.a} / B `
        + `${ready.workshopSaid.b} / C ${ready.workshopSaid.c})`
      : 'Matches workshop';

    await tx(async (cx) => {
      const job = await lockJob(cx, dto.operationOrder);
      const row = (await cx.query(
        `SELECT id, status FROM wh_roll_batches WHERE id = $1 FOR UPDATE`,
        [ready.batchId])).rows[0];
      /* Re-checked under the lock: posting is a gap somebody else could
         receive this batch in. */
      if (row.status !== 'Reported') {
        throw new BadRequestException(
          `Batch ${ready.batchNo} is already ${String(row.status).toLowerCase()}.`);
      }
      await cx.query(
        `UPDATE wh_roll_batches
            SET received_on = current_date, received_by = $2,
                received_a = $3, received_b = $4, received_c = $5,
                received_global = $6, receiving_note = $7, status = 'Received',
                fully_delivered = fully_delivered OR $8, flag = $9
          WHERE id = $1`,
        [row.id, who(p), a, b, c, global, ready.note, !!dto.fullyDelivered,
          flag]);

      await resumJob(cx, job.id);
      await logEvent(cx, p, {
        action: 'Patch received', reference: `${job.serial} #${ready.batchNo}`,
        txId: dto.opId,
        detail: `${total} pieces into ${WORKSHOP_RECEIVING_WAREHOUSE} → `
          + `A ${a - global} local / ${global} global, B ${b}, C ${c}`,
      });
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.receiveBatch',
      entityType: 'warehouse_job_order', entityId: ready.job.serial,
      payload: {
        batch: ready.batchNo, a, b, c, global, item: posted.item,
        workshopSaid: ready.workshopSaid, difference,
      },
    });
    return {
      ok: true, batch: ready.batchNo, received: total, difference, ...posted,
    };
  }

  /**
   * Mark the run finished from the workshop's side.
   *
   * The flag goes on the last patch, as the Apps Script has it — it is a
   * statement about the run, and the last patch is where the run ends.
   */
  async finishJobOrder(p: Principal, operationOrder: string) {
    const out = await tx(async (c) => {
      const job = await lockJob(c, operationOrder);
      if (job.status !== 'At workshop') {
        throw new BadRequestException(`${job.serial} is already ${job.status}.`);
      }
      const rows = (await c.query(
        `SELECT id, batch_no, fully_delivered FROM wh_roll_batches
          WHERE job_order_id = $1 ORDER BY batch_no`, [job.id])).rows;
      if (!rows.length) {
        throw new BadRequestException(
          'Record the quantity first, then close the job order.');
      }
      if (rows.some((x: any) => x.fully_delivered)) {
        throw new BadRequestException(
          `${job.serial} is already marked as closed.`);
      }
      const last = rows[rows.length - 1];
      await c.query(
        `UPDATE wh_roll_batches SET fully_delivered = true WHERE id = $1`,
        [last.id]);
      await logEvent(c, p, {
        action: 'Job order closed (workshop)', reference: job.serial,
        detail: `${rows.length} patch${rows.length === 1 ? '' : 'es'}`,
      });
      return { patches: rows.length, serial: job.serial, lastBatch: last.batch_no };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.finish',
      entityType: 'warehouse_job_order', entityId: out.serial,
      payload: { patches: out.patches, lastBatch: out.lastBatch },
    });
    return { ok: true, patches: out.patches };
  }

  /**
   * The warehouse marks the job order delivered.
   *
   * Only once every reported batch has been received: completing with one
   * outstanding loses whatever the workshop is holding.
   */
  async complete(p: Principal, operationOrder: string, note?: string) {
    /*
     * The three tolerances, read before the lock is taken.
     *
     * They are settings, not state: nothing in this transaction can change
     * them, and holding the job order's lock while querying another table
     * buys nothing.
     */
    const limits = {
      shortagePct: await this.setting(
        'shortagePct', RECONCILE_DEFAULTS.shortagePct),
      checkPct: await this.setting('checkPct', RECONCILE_DEFAULTS.checkPct),
      wastePct: await this.setting('wastePct', RECONCILE_DEFAULTS.wastePct),
    };

    const out = await tx(async (c) => {
      const job = await lockJob(c, operationOrder);
      if (job.status !== 'At workshop') {
        throw new BadRequestException(`${job.serial} is already ${job.status}.`);
      }

      const rows = (await c.query(
        `SELECT batch_no, status, fully_delivered,
                COALESCE(received_a,0) AS received_a,
                COALESCE(received_b,0) AS received_b,
                COALESCE(received_c,0) AS received_c,
                COALESCE(workshop_a,0) AS workshop_a,
                COALESCE(workshop_b,0) AS workshop_b,
                COALESCE(workshop_c,0) AS workshop_c
           FROM wh_roll_batches
          WHERE job_order_id = $1 ORDER BY batch_no`, [job.id])).rows;

      assertReadyToComplete(
        rows.map((x: any) => ({
          batch_no: Number(x.batch_no), status: x.status,
          fullyDelivered: x.fully_delivered === true,
        })),
        job.serial);

      /*
       * What the warehouse counted in, and what the workshop said it sent.
       *
       * Only received patches count towards the first: a patch the workshop
       * reported and nobody has counted is not stock, and including it would
       * make the variance agree with the workshop by construction — which is
       * the one thing this arithmetic exists to check.
       */
      const got = rows.filter((x: any) => x.status === 'Received');
      const sum = (xs: any[], f: string) =>
        xs.reduce((t: number, x: any) => t + Number(x[f] ?? 0), 0);

      const received = {
        a: sum(got, 'received_a'),
        b: sum(got, 'received_b'),
        c: sum(got, 'received_c'),
      };
      const workshopSaid = {
        a: sum(got, 'workshop_a'),
        b: sum(got, 'workshop_b'),
        c: sum(got, 'workshop_c'),
      };

      const expected = Number(job.expected_units ?? 0);
      const rc = reconcile({
        expected, ...received,
        fabricationWaste: Number(job.fabrication_waste ?? 0),
        materialWaste: Number(job.material_waste ?? 0),
        dryClean: Number(job.dry_clean ?? 0),
      }, limits);

      const flag = completionFlag(rc, rows.length, received, workshopSaid);

      /*
       * The verdict is stored, not derived on read.
       *
       * `variance` and `flag` are columns `0054` created for this and the
       * PostgreSQL implementation never wrote: a job order closed forty
       * pieces short looked exactly like one that balanced.
       */
      await c.query(
        `UPDATE wh_job_orders
            SET status = 'Delivered', delivered_on = current_date,
                delivered_by = $2, note = COALESCE($3, note),
                variance = $4, flag = $5
          WHERE id = $1`,
        [job.id, who(p), note ?? null, rc.variance, flag]);

      /* The rolls follow the order they were issued against. */
      await c.query(
        `UPDATE wh_rolls SET status = 'Delivered'
          WHERE job_order_id = $1 AND status = 'At workshop'`, [job.id]);

      await logEvent(c, p, {
        action: 'Close (warehouse)', reference: job.serial,
        detail: completionDetail(received, expected, rc, flag),
      });

      return {
        serial: job.serial, patches: rows.length, expected,
        ...received, rc, flag,
      };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.complete',
      entityType: 'warehouse_job_order', entityId: out.serial,
      payload: {
        a: out.a, b: out.b, c: out.c, expected: out.expected,
        variance: out.rc.variance, deficitPct: out.rc.deficitPct,
        wastePct: out.rc.wastePct, flag: out.flag,
      },
    });

    return {
      ok: true, variance: out.rc.variance,
      deficitPct: out.rc.deficitPct, wastePct: out.rc.wastePct, flag: out.flag,
    };
  }

  /**
   * Reserve a document's number and record that the paper was printed.
   *
   * The Sheets service does this work inline against the Documents Register
   * tab. On this side the register is `wh_documents` and the documents
   * domain owns it, so this derives *which* paper is being printed — the
   * part that needs job orders and patches — and hands the rest to
   * `WarehouseDocumentsPgService`. It is an adapter, not a second
   * implementation: nothing about a printed paper is decided twice.
   *
   * The answer is translated back to the Sheets service's field names
   * (`prints`, `first` rather than `copy`, `created`) because the print
   * screen reads those and the route must answer the same either side of
   * the switch.
   */
  async documentPrint(p: Principal, dto: {
    kind: 'Issue' | 'Receiving' | 'Handover';
    operationOrder?: string; batch?: number; serial?: string;
  }) {
    const kind = dto.kind;
    if (!['Issue', 'Receiving', 'Handover'].includes(kind)) {
      throw new BadRequestException('Unknown document.');
    }

    let serial: string;
    let operation = '';
    let patch = '';
    let units = 0;

    if (kind === 'Handover') {
      /* A handover is numbered when it is approved, never here. */
      serial = String(dto.serial ?? '').trim();
      if (!serial) throw new BadRequestException('Which handover?');
    } else {
      const job = (await this.jobOrders())
        .find((j) => j.operationOrder.toLowerCase()
          === String(dto.operationOrder ?? '').trim().toLowerCase());
      if (!job) {
        throw new NotFoundException(
          `${dto.operationOrder} is not a job order.`);
      }
      operation = job.operationOrder;

      if (kind === 'Receiving') {
        const n = Number(dto.batch) || 0;
        const got = (await this.batches(job.operationOrder))
          .find((x) => x.batch === n && x.status === 'Received');
        if (!got) {
          throw new BadRequestException(
            'This patch has not been received yet — there is nothing to print.');
        }
        patch = String(n);
        units = got.received.a + got.received.b + got.received.c;
        serial = `${job.operationOrder}/${n}`;
      } else {
        units = job.expectedUnits;
        serial = job.operationOrder;
      }
    }

    const out = await this.documents.documentPrint(p, {
      kind, serial, operation, patch, units,
    });
    return {
      ok: true as const, serial: out.serial,
      prints: out.copy, first: out.created,
    };
  }

  /**
   * Nothing to rebuild.
   *
   * `Rolls Tracker` and `Rolls Receipts` are not data — they are the other
   * tabs read back in a shape a person can scan, rewritten after every
   * write. Migration `0056_warehouse_reading_views.sql` is the replacement:
   * the same two readings as database views, computed on demand and never
   * written, so there is nothing here that could be stale.
   *
   * `null` rather than a fake count, which is what the Sheets service also
   * answers when the rebuild could not run.
   */
  async refreshReadingTabs(): Promise<{ tracker: number; receipts: number } | null> {
    return null;
  }

  /** Close the job order and the rolls on it. */
  async close(p: Principal, operationOrder: string, note?: string) {
    const out = await tx(async (c) => {
      const job = await lockJob(c, operationOrder);
      if (job.status !== 'Delivered') {
        throw new BadRequestException(
          `${job.serial} is ${job.status} — only a delivered job order closes.`);
      }
      await c.query(
        `UPDATE wh_job_orders SET status = 'Closed',
                note = COALESCE($2, note) WHERE id = $1`, [job.id, note ?? null]);
      /*
       * Every roll on the order, whatever it is on now.
       *
       * This matched only `At workshop`, which was right while `complete()`
       * left the rolls alone. It does not any more — completing moves them
       * to `Delivered`, as the Sheets implementation always did — so
       * matching one status left every roll on a completed order stuck on
       * `Delivered` for ever, and the carton could never be received again.
       */
      const rolls = (await c.query(
        `UPDATE wh_rolls SET status = 'Closed'
          WHERE job_order_id = $1 AND status <> 'Closed'
          RETURNING roll_no`, [job.id])).rows;
      await logEvent(c, p, {
        action: 'Job order closed', reference: job.serial,
        detail: rolls.map((r: any) => r.roll_no).join(', '),
      });
      return { serial: job.serial, rolls: rolls.length };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.close',
      entityType: 'warehouse_job_order', entityId: out.serial,
      payload: { rolls: out.rolls },
    });
    return { ok: true, rolls: out.rolls };
  }

  /* ========================================================= the stock */

  /**
   * `rlPostStock_`: one Receiving into WH-03 for the total, then a Transfer
   * out of it per grade.
   *
   * Each leg carries its own op id, derived from the job order and batch, so
   * a retry after a half-finished run skips the legs that already went in
   * rather than doubling them.
   */
  private async postWorkshopStock(p: Principal, v: {
    serial: string; batch: number; item?: string; note: string;
    a: number; b: number; c: number; global: number; opId?: string;
  }, canManage: boolean) {
    const item = String(v.item ?? '').trim();
    if (!item) {
      /* A roll is named for its fabric and stock is counted by item, and the
         two are not the same word. */
      throw new BadRequestException(
        'Pick the item these pieces belong to. A roll’s name is the '
        + 'fabric; stock is counted by item.');
    }

    const total = v.a + v.b + v.c;
    const localA = v.a - v.global;
    const D = WORKSHOP_GRADE_DESTINATIONS;

    const key = (leg: string) =>
      `${v.opId || `${v.serial}-${v.batch}`}:${leg}`
        .replace(/[^0-9a-zA-Z:.-]/g, '-');

    const common = {
      patch: v.serial.slice(0, 20),
      notes: v.note,
      /* All five legs carry the job order as their patch; the reference
         check does not apply to a multi-leg operation. */
      partOf: `jo:${v.serial}:${v.batch}`,
    };

    const legs: Array<{ leg: string; dto: any }> = [{
      leg: 'in',
      dto: {
        ...common, type: 'RECEIVING',
        warehouse: WORKSHOP_RECEIVING_WAREHOUSE, location: '',
        /* Keeps this out of the supplier receiving warehouse and off the
           supplier serial counter. */
        intoWarehouse: WORKSHOP_RECEIVING_WAREHOUSE,
        lines: [{ item, quantity: total }],
      },
    }];

    const out = (leg: string, qty: number, to: { warehouse: string; location: string }) => {
      if (qty > 0) {
        legs.push({
          leg,
          dto: {
            ...common, type: 'TRANSFER',
            warehouse: WORKSHOP_RECEIVING_WAREHOUSE, location: '',
            toWarehouse: to.warehouse, toLocation: to.location,
            lines: [{ item, quantity: qty }],
          },
        });
      }
    };

    out('local', localA, D.localA);
    out('global', v.global, D.globalA);
    out('b', v.b, D.gradeB);
    out('c', v.c, D.gradeC);

    const movements: string[] = [];
    for (const { leg, dto } of legs) {
      await this.ledger.post(p, { ...dto, opId: key(leg) }, canManage);
      movements.push(leg);
    }

    this.log.log(
      `${v.serial} #${v.batch}: ${total} ${item} into `
      + `${WORKSHOP_RECEIVING_WAREHOUSE}, then A ${localA} local / `
      + `${v.global} global, B ${v.b}, C ${v.c}`);

    return { item, movements };
  }

  /** Has this caller's key already been used? */
  private async alreadyDone(txId?: string): Promise<boolean> {
    if (!txId) return false;
    const hit = await one<any>(
      `SELECT 1 FROM wh_roll_events WHERE op_id = $1 LIMIT 1`, [txId]);
    return !!hit;
  }
}

/* ======================================================== plumbing === */

const who = (p: Principal) => p.fullName ?? p.email ?? '';

/**
 * The calendar day something happened on, as `YYYY-MM-DD`.
 *
 * Takes what any of the readers might hand over: a JS `Date` from a
 * PostgreSQL `date` column (local midnight, so its own Y/M/D are the
 * stored day), an ISO string, or a spreadsheet serial. Returns null for
 * anything it cannot read, because a date it had to guess at is worse than
 * no date.
 */
function calendarDay(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const n = Number(v);
  if (Number.isFinite(n) && n > 1000) {
    /* A spreadsheet serial: days since 1899-12-30. */
    const ms = Date.UTC(1899, 11, 30) + n * 86_400_000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  const iso = /^(d{4}-d{2}-d{2})/.exec(s);
  if (iso) return iso[1];
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime())
    ? null : parsed.toISOString().slice(0, 10);
}

function whole(v: unknown, what: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new BadRequestException(`${what} must be a whole number, 0 or more.`);
  }
  return n;
}

const shapeBatch = (r: any) => ({
  rowNumber: r.legacy_source_row ?? 0,
  batch: Number(r.batch_no),
  reportedAt: r.reported_at ?? '',
  reportedBy: r.reported_by,
  workshop: {
    total: Number(r.ws_total), a: Number(r.ws_a), b: Number(r.ws_b),
    c: Number(r.ws_c), global: Number(r.ws_global), note: r.ws_note,
  },
  status: r.status,
  receivedAt: r.received_on ?? '',
  receivedBy: r.received_by,
  received: {
    a: Number(r.got_a), b: Number(r.got_b), c: Number(r.got_c),
    global: Number(r.got_global), note: r.got_note,
  },
  fullyDelivered: !!r.fully_delivered,
});

/**
 * Take the next number in a series.
 *
 * `MAX(…) + 1` over a tab in the Sheets path, which two callers at once both
 * pass and which re-issues a number the moment the highest row is deleted.
 * These numbers go on cartons and signed papers.
 */
async function allocate(c: any, scope: string): Promise<string> {
  const r = await c.query(
    `UPDATE wh_serials SET next_value = next_value + 1
      WHERE scope = $1 RETURNING prefix, pad_width, next_value - 1 AS taken`,
    [scope]);
  if (!r.rows.length) {
    throw new Error(`The "${scope}" counter is missing from wh_serials.`);
  }
  const { prefix, pad_width, taken } = r.rows[0];
  return `${prefix}${String(taken).padStart(Number(pad_width), '0')}`;
}

async function settingOf(c: any, key: string, fallback: number): Promise<number> {
  const r = await c.query(`SELECT value FROM wh_settings WHERE key = $1`, [key]);
  const n = Number(r.rows[0]?.value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function lockRoll(c: any, rollId: string) {
  const r = await c.query(
    `SELECT * FROM wh_rolls WHERE lower(roll_no) = lower($1) FOR UPDATE`,
    [String(rollId ?? '').trim()]);
  if (!r.rows.length) {
    throw new NotFoundException(`${rollId} is not in the register.`);
  }
  return r.rows[0];
}

async function lockJob(c: any, serial: string) {
  const r = await c.query(
    `SELECT * FROM wh_job_orders WHERE lower(serial) = lower($1) FOR UPDATE`,
    [String(serial ?? '').trim()]);
  if (!r.rows.length) {
    throw new NotFoundException(`No job order ${serial}.`);
  }
  return r.rows[0];
}

/** A roll moves only where its state allows. */
function assertCanMoveTo(roll: any, next: RollStatus) {
  const now = String(roll.status) as RollStatus;
  if (!ROLL_STATUS.includes(now)) {
    throw new BadRequestException(
      `${roll.roll_no} has an unexpected status ("${roll.status}").`);
  }
  if (!(ROLL_NEXT[now] ?? []).includes(next)) {
    throw new BadRequestException(
      `${roll.roll_no} is "${now}" and cannot go straight to "${next}".`);
  }
}

/**
 * Re-total a job order from its batches — `rlSumWs_`.
 *
 * Run after every report and every receipt, so the workshop's figures and
 * the warehouse's always agree with the batches underneath them.
 */
async function resumJob(c: any, jobId: string) {
  await c.query(
    `UPDATE wh_job_orders j SET
        grade_a = t.got_a, grade_b = t.got_b, grade_c = t.got_c
       FROM (SELECT COALESCE(SUM(received_a) FILTER (WHERE status='Received'),0) got_a,
                    COALESCE(SUM(received_b) FILTER (WHERE status='Received'),0) got_b,
                    COALESCE(SUM(received_c) FILTER (WHERE status='Received'),0) got_c
               FROM wh_roll_batches WHERE job_order_id = $1) t
      WHERE j.id = $1`, [jobId]);
}

/** Every write in this cycle leaves one of these. */
async function logEvent(c: any, p: Principal, e: {
  action: string; reference?: string; detail?: string; txId?: string;
}) {
  await c.query(
    `INSERT INTO wh_roll_events (at, action, by_email, by_name, reference, detail, op_id)
     VALUES (now(), $1,$2,$3,$4,$5,$6)`,
    [e.action, p.email ?? null, who(p), e.reference ?? null,
      e.detail ?? null, e.txId ?? null]);
}

/** What changed in the plan, and what it was before. */
async function planChange(
  c: any, p: Principal, roll: any, change: string,
  before: unknown, after: unknown,
) {
  const b = before === null || before === undefined ? '' : String(before);
  const a = after === null || after === undefined ? '' : String(after);
  if (b === a) return;
  await c.query(
    `INSERT INTO wh_roll_plan_log
       (at, by_email, by_name, roll_id, change, before_value, after_value)
     VALUES (now(), $1,$2,$3,$4,$5,$6)`,
    [p.email ?? null, who(p), roll.id, change, b, a]);
}
