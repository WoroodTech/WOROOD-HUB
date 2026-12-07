/**
 * The workshop's stages, in PostgreSQL.
 *
 *   Cutting (metres) → In Production (lots) → Workshop Quality (count)
 *   → handed to the warehouse
 *
 * Phase 5 step 2e, against `wh_roll_stages` and `wh_roll_lots`.
 *
 * **Wired to nothing.** `WarehouseStagesService` still owns the eight
 * endpoints and still writes to the sheet.
 *
 * ---
 *
 * ## The status words are not ours to choose
 *
 * `Production`, `Quality`, `Counted`, `Difference`, `Warehouse` — spelled
 * the way `Stages.gs` spells them, and now enforced: `wh_roll_lots` carries
 * a composite foreign key into `wh_statuses`, so a lot cannot be written
 * with a word the benches do not filter on. The portal's invented set
 * (`Cut`, `In production`, `With warehouse`) is unreachable here rather than
 * merely discouraged.
 *
 * `Difference` is a **sibling** of `Counted`, not a step after it: quality
 * has counted either way, and the difference is what it found.
 *
 * ## Three things the tables make safe
 *
 * - **The lot number.** The Sheets path reads every lot of the order and
 *   takes `max + 1`, which two releases at once both pass. Here the stage
 *   row is locked first, so they serialise — and `UNIQUE (job_order_id,
 *   lot_no)` refuses a collision even if something else allocates one.
 * - **The running total of cut metres.** Written as a second call in the
 *   Sheets path, so a failure leaves the stage row disagreeing with its own
 *   lots. Here it is recomputed from the lots inside the same transaction.
 * - **The handover's ordering.** *"The batch first, the lot's own row
 *   second. If reporting fails nothing has been written and the lot is still
 *   counted and waiting."* Preserved exactly, and the lot's row is now
 *   written in a transaction that the batch report has already succeeded
 *   before.
 *
 * ## What it does not do yet
 *
 * `handOver` reports a batch against the job order — `rlReport_` in the Apps
 * Script, `WarehouseRollsService.report` here. That is the **rolls** cycle,
 * which is the next deliverable. So it is taken as a collaborator
 * (`BatchReporter`) rather than reimplemented: this provider does every part
 * that is the stages' own business, and the rolls provider supplies the rest
 * when it lands.
 */
import {
  BadRequestException, Inject, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { one, query, tx } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { WAREHOUSE_ROLLS } from './ports';
import { AuditService } from '../../../core/core.module';
import { LOT_NEXT, LOT_STATUS, LotStatus, normaliseLotStatus }
  from '../stages.service';

/**
 * What `handOver` needs from the rolls cycle.
 *
 * Narrow on purpose: this is the whole of the stages' dependency on rolls,
 * so when the PostgreSQL rolls provider arrives it satisfies one method
 * rather than being wired in wholesale.
 */
export interface BatchReporter {
  report(p: Principal, dto: {
    operationOrder: string; total: number;
    gradeA: number; gradeB: number; gradeC: number; global: number;
    note: string; fullyDelivered: boolean;
  }): Promise<any>;
}

@Injectable()
export class WarehouseStagesPgService {
  private readonly log = new Logger('WarehouseStagesPg');

  constructor(
    /*
     * Whichever rolls implementation the switch selected.
     *
     * `BatchReporter` is an interface and so has no runtime value for Nest
     * to resolve by — it has to be given the token. `WAREHOUSE_ROLLS` is
     * the right one rather than the PostgreSQL class directly: a lot sent
     * to the warehouse reports a batch, and that report must land in the
     * same store as everything else in the request.
     */
    @Inject(WAREHOUSE_ROLLS)
    private readonly rolls: BatchReporter,
    private readonly audit?: AuditService,
  ) {}

  /* ---------------------------------------------------------- reads -- */

  /** Where every lot of one job order is. */
  async lots(operationOrder?: string) {
    const rows = await query<any>(
      `SELECT j.serial AS operation_order, l.lot_no, l.metres,
              l.cut_at, COALESCE(l.cut_by,'') AS cut_by,
              COALESCE(l.production_qty,0) AS production_qty,
              l.sent_at, COALESCE(l.sent_by,'') AS sent_by,
              COALESCE(l.quality_count,0) AS quality_count,
              l.quality_at, COALESCE(l.quality_by,'') AS quality_by,
              COALESCE(l.difference,0) AS difference,
              l.status, l.to_warehouse_at,
              COALESCE(l.to_warehouse_by,'') AS to_warehouse_by,
              COALESCE(l.note,'') AS note, l.legacy_source_row
         FROM wh_roll_lots l
         JOIN wh_job_orders j ON j.id = l.job_order_id
        WHERE $1::text IS NULL OR lower(j.serial) = lower($1)
        ORDER BY l.lot_no`,
      [operationOrder?.trim() || null]);

    return rows.map((r) => ({
      rowNumber: r.legacy_source_row ?? 0,
      lot: Number(r.lot_no),
      operationOrder: r.operation_order,
      meters: Number(r.metres ?? 0),
      cutAt: r.cut_at ?? '', cutBy: r.cut_by,
      productionQty: Number(r.production_qty),
      sentAt: r.sent_at ?? '', sentBy: r.sent_by,
      qualityCount: Number(r.quality_count),
      qualityAt: r.quality_at ?? '', qualityBy: r.quality_by,
      /* What quality found less what production claimed. Negative means
         pieces went missing between the two; it stays visible. */
      difference: Number(r.difference),
      status: normaliseLotStatus(r.status),
      toWarehouseAt: r.to_warehouse_at ?? '',
      toWarehouseBy: r.to_warehouse_by,
      note: r.note,
    }));
  }

  /**
   * The whole workshop, sorted into the five stages it works in.
   *
   * `overview` answers for one job order, which is right once somebody has
   * picked one. This answers the opposite question — what is in front of
   * each bench today — and five separate calls would be five reads of the
   * same tables.
   *
   * The stages are not a status column. A job order is in cutting because
   * cutting started and has metres left, a lot is with quality because
   * production sent it; each is worked out from what has actually been
   * recorded, so a stage cannot disagree with the record it is drawn from.
   */
  async workshop() {
    const [rolls, jobs, lots, stageRows] = await Promise.all([
      query<any>(
        `SELECT r.roll_no, COALESCE(c.name, r.legacy_name, '') AS roll_name,
                COALESCE(r.ctn,'') AS ctn, COALESCE(r.metres,0) AS metres,
                r.status, COALESCE(j.serial,'') AS operation_order,
                COALESCE(r.expected_units,0) AS expected_units,
                r.issued_on, r.received_on
           FROM wh_rolls r
           LEFT JOIN wh_roll_catalogue c ON c.id = r.catalogue_id
           LEFT JOIN wh_job_orders j ON j.id = r.job_order_id`),
      query<any>(
        `SELECT j.serial AS operation_order,
                COALESCE(j.issued_on::text,'') AS issued,
                COALESCE(j.roll_count::text,'') AS rolls,
                COALESCE(j.metres,0) AS metres,
                COALESCE(j.expected_units,0) AS expected_units,
                j.status
           FROM wh_job_orders j`),
      this.lots(),
      query<any>(
        `SELECT j.serial AS operation_order,
                COALESCE(s.cut_metres,0) AS cut_metres, s.cut_ended_at
           FROM wh_roll_stages s
           JOIN wh_job_orders j ON j.id = s.job_order_id`),
    ]);

    const cutting = new Map<string, { cutMeters: number; endedAt: string }>();
    for (const s of stageRows) {
      cutting.set(String(s.operation_order).toLowerCase(), {
        cutMeters: Number(s.cut_metres) || 0,
        endedAt: s.cut_ended_at ? String(s.cut_ended_at) : '',
      });
    }

    const byOrder = new Map<string, any[]>();
    for (const l of lots) {
      const k = l.operationOrder.toLowerCase();
      byOrder.set(k, [...(byOrder.get(k) ?? []), l]);
    }

    /*
     * Open is rolls the warehouse handed over that nobody has started.
     *
     * Not job orders with no cutting on them: a job order only exists once
     * the workshop has picked a roll up, so counting those as "open" counts
     * work that has already been claimed and misses the fabric actually
     * sitting there waiting.
     */
    const open = rolls
      .filter((r) => String(r.status).trim() === 'Handed over' && !r.operation_order)
      .map((r) => ({
        rollId: r.roll_no,
        rollName: r.roll_name,
        ctn: r.ctn,
        metres: Number(r.metres) || 0,
        expectedUnits: Number(r.expected_units) || 0,
        waitingSince: r.issued_on ?? r.received_on ?? '',
      }));

    const inCutting: any[] = [];
    for (const j of jobs) {
      const job = {
        operationOrder: j.operation_order,
        issued: j.issued,
        rolls: j.rolls,
        meters: Number(j.metres) || 0,
        expectedUnits: Number(j.expected_units) || 0,
        status: String(j.status ?? '').trim(),
      };
      /* Closed and delivered orders are the workshop's past, and the fifth
         tab is where they live. */
      if (job.status === 'Closed' || job.status === 'Delivered') continue;

      const cut = cutting.get(job.operationOrder.toLowerCase());
      const mine = byOrder.get(job.operationOrder.toLowerCase()) ?? [];
      const metres = job.meters;
      const done = cut?.cutMeters ?? 0;

      if (!cut) {
        /* Started but not cut: the workshop has claimed the roll and opened
           a job order, which is cutting's queue rather than the warehouse's
           handover pile. */
        inCutting.push({ ...job, metres, cut: 0, left: metres, lots: 0 });
      } else if (!cut.endedAt) {
        inCutting.push({
          ...job, metres, cut: done,
          left: Math.round((metres - done) * 100) / 100,
          lots: mine.length,
        });
      }
      /* Fully cut: it is now its lots, and they appear in the stages below
         rather than as a job order of their own. */
    }

    /* A lot's stage is its own, because one job order can have a lot in
       production and another already counted. */
    const production = lots.filter((l) => l.status === 'Production');
    const quality = lots.filter((l) => l.status === 'Quality');
    const counted = lots.filter(
      (l) => l.status === 'Counted' || l.status === 'Difference');

    const finished = jobs
      .filter((j) => ['Closed', 'Delivered'].includes(String(j.status ?? '').trim()))
      .map((j) => ({
        operationOrder: j.operation_order, issued: j.issued, rolls: j.rolls,
        meters: Number(j.metres) || 0,
        expectedUnits: Number(j.expected_units) || 0,
        status: String(j.status ?? '').trim(),
      }));

    return {
      open,
      cutting: inCutting,
      production,
      /* Quality's bench holds what it has been sent and what it has counted
         but not yet passed on — both are still with quality. */
      quality: [...quality, ...counted],
      finished,
      counts: {
        open: open.length,
        cutting: inCutting.length,
        production: production.length,
        quality: quality.length + counted.length,
        finished: finished.length,
      },
    };
  }

  /** The cutting record for one job order, if it has started. */
  async stage(operationOrder: string) {
    const r = await one<any>(
      `SELECT j.serial AS operation_order, s.cut_started_at,
              COALESCE(s.cut_started_by,'') AS cut_started_by,
              COALESCE(s.cut_metres,0) AS cut_metres, s.cut_ended_at,
              s.legacy_source_row
         FROM wh_roll_stages s
         JOIN wh_job_orders j ON j.id = s.job_order_id
        WHERE lower(j.serial) = lower($1)`,
      [String(operationOrder ?? '').trim()]);
    if (!r) return null;
    return {
      rowNumber: r.legacy_source_row ?? 0,
      operationOrder: r.operation_order,
      cutStartAt: r.cut_started_at ?? '',
      cutStartBy: r.cut_started_by,
      cutMeters: Number(r.cut_metres),
      cutEndAt: r.cut_ended_at ?? '',
    };
  }

  /**
   * One job order's whole workshop picture.
   *
   * The question is never about one lot, it is whether the order is on
   * track, so the totals come with it.
   */
  async overview(operationOrder: string) {
    const [stage, lots] = await Promise.all([
      this.stage(operationOrder), this.lots(operationOrder),
    ]);
    return {
      operationOrder, stage, lots,
      totals: {
        metersCut: lots.reduce((n, l) => n + l.meters, 0),
        produced: lots.reduce((n, l) => n + l.productionQty, 0),
        counted: lots.reduce((n, l) => n + l.qualityCount, 0),
        /* Across the order, not per lot: a lot short here and a lot over
           there is a counting problem, not a loss. */
        difference: lots.reduce((n, l) => n + l.difference, 0),
        /*
         * `Warehouse`, not `With warehouse`.
         *
         * The Sheets implementation compares against `'With warehouse'`,
         * which `normaliseLotStatus` never produces — it maps that spelling
         * TO `Warehouse`. So on that path `withWarehouse` is always 0 and
         * `open` is always every lot. Reported rather than fixed there,
         * because this deliverable does not change live behaviour.
         */
        withWarehouse: lots.filter((l) => l.status === 'Warehouse').length,
        open: lots.filter((l) => l.status !== 'Warehouse').length,
      },
    };
  }

  /* --------------------------------------------------------- writes -- */

  /** Start cutting on a job order. */
  async startCutting(p: Principal, operationOrder: string) {
    const oo = String(operationOrder ?? '').trim();
    if (!oo) throw new BadRequestException('Which operation order?');

    await tx(async (c) => {
      const job = await mustFindJob(c, oo);
      const already = await c.query(
        `SELECT cut_started_by FROM wh_roll_stages
          WHERE job_order_id = $1 AND cut_started_at IS NOT NULL`, [job.id]);
      if (already.rows.length) {
        throw new BadRequestException(
          `Cutting on ${oo} already started, by `
          + `${already.rows[0].cut_started_by || 'somebody'}.`);
      }
      await c.query(
        `INSERT INTO wh_roll_stages
           (job_order_id, cut_started_at, cut_started_by, cut_metres)
         VALUES ($1, now(), $2, 0)
         ON CONFLICT (job_order_id) DO UPDATE
           SET cut_started_at = now(), cut_started_by = EXCLUDED.cut_started_by`,
        [job.id, who(p)]);
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.cutStart',
      entityType: 'warehouse_job_order', entityId: oo, payload: {},
    });
    return { ok: true };
  }

  /**
   * Release a lot of metres from cutting.
   *
   * Each release is its own lot, numbered in order, because production and
   * quality track what they are holding by lot — a single running total of
   * metres would leave nothing for them to point at.
   *
   * The stage row is locked first, so two releases on one order serialise
   * instead of both reading the same highest lot number.
   */
  async releaseLot(p: Principal, dto: {
    operationOrder: string; meters: number; note?: string;
  }) {
    const oo = String(dto.operationOrder ?? '').trim();
    const meters = Number(dto.meters);

    const lot = await tx(async (c) => {
      const job = await mustFindJob(c, oo);
      const stage = await lockStage(c, job.id, oo);
      if (!stage.cut_started_at) {
        throw new BadRequestException(`Cutting on ${oo} has not started.`);
      }
      if (stage.cut_ended_at) {
        throw new BadRequestException(`Cutting on ${oo} is finished.`);
      }
      if (!Number.isFinite(meters) || meters <= 0) {
        throw new BadRequestException('Enter how many metres this lot holds.');
      }

      const next = await c.query(
        `SELECT COALESCE(MAX(lot_no),0) + 1 AS n FROM wh_roll_lots
          WHERE job_order_id = $1`, [job.id]);
      const lotNo = Number(next.rows[0].n);

      await c.query(
        `INSERT INTO wh_roll_lots
           (job_order_id, lot_no, metres, cut_at, cut_by, status, note)
         VALUES ($1,$2,$3, now(), $4, 'Production', $5)`,
        [job.id, lotNo, meters, who(p), String(dto.note ?? '').trim() || null]);

      /* Recomputed from the lots rather than added to, inside the same
         transaction, so the stage row cannot drift from what it totals. */
      await c.query(
        `UPDATE wh_roll_stages SET cut_metres =
           (SELECT COALESCE(SUM(metres),0) FROM wh_roll_lots WHERE job_order_id = $1)
          WHERE job_order_id = $1`, [job.id]);

      return lotNo;
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.lotCut',
      entityType: 'warehouse_job_order', entityId: oo, payload: { lot, meters },
    });
    return { ok: true, lot };
  }

  /** Cutting is done on this order; no more lots. */
  async endCutting(p: Principal, operationOrder: string) {
    const oo = String(operationOrder ?? '').trim();

    await tx(async (c) => {
      const job = await mustFindJob(c, oo);
      const stage = await lockStage(c, job.id, oo);
      if (!stage.cut_started_at) {
        throw new BadRequestException(`Cutting on ${oo} has not started.`);
      }
      if (stage.cut_ended_at) {
        throw new BadRequestException(`Cutting on ${oo} is already finished.`);
      }
      const lots = await c.query(
        `SELECT 1 FROM wh_roll_lots WHERE job_order_id = $1 LIMIT 1`, [job.id]);
      if (!lots.rows.length) {
        /* Finishing with nothing cut means the metres went somewhere this
           cannot show — better asked about now than reconciled later. */
        throw new BadRequestException(
          `No lots were released on ${oo}, so there is nothing to finish.`);
      }
      await c.query(
        `UPDATE wh_roll_stages SET cut_ended_at = now() WHERE job_order_id = $1`,
        [job.id]);
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.cutEnd',
      entityType: 'warehouse_job_order', entityId: oo, payload: {},
    });
    return { ok: true };
  }

  /** Production claims a quantity made from a lot. */
  async sendToQuality(p: Principal, dto: {
    operationOrder: string; lot: number; quantity: number; note?: string;
  }) {
    const qty = whole(dto.quantity, 'The quantity');
    if (qty < 1) throw new BadRequestException('Enter how many pieces were made.');

    const lot = await tx(async (c) => {
      const row = await lockLot(c, dto.operationOrder, dto.lot);
      assertCanMoveTo(row, 'Quality');
      await c.query(
        `UPDATE wh_roll_lots
            SET production_qty = $2, sent_at = now(), sent_by = $3,
                status = 'Quality',
                note = COALESCE(NULLIF($4,''), note)
          WHERE id = $1`,
        [row.id, qty, who(p), String(dto.note ?? '').trim()]);
      return row;
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.prodSend',
      entityType: 'warehouse_job_order', entityId: lot.operation_order,
      payload: { lot: lot.lot_no, quantity: qty },
    });
    return { ok: true };
  }

  /**
   * Workshop quality counts a lot.
   *
   * The difference between what production claimed and what quality counted
   * is written and kept. It is not an error to be argued down to one figure:
   * it is the measurement, and it is what tells anybody later whether pieces
   * went missing between the two benches.
   */
  async count(p: Principal, dto: {
    operationOrder: string; lot: number; counted: number; note?: string;
  }) {
    const counted = whole(dto.counted, 'The count');

    const result = await tx(async (c) => {
      const row = await lockLot(c, dto.operationOrder, dto.lot);
      const difference = counted - Number(row.production_qty ?? 0);

      /*
       * The status records what was found, not just that counting happened.
       * A lot where the count matches and one where it does not are two
       * different things to everybody downstream.
       */
      const outcome: LotStatus = difference === 0 ? 'Counted' : 'Difference';
      assertCanMoveTo(row, outcome);

      await c.query(
        `UPDATE wh_roll_lots
            SET quality_count = $2, quality_at = now(), quality_by = $3,
                difference = $4, status = $5,
                note = COALESCE(NULLIF($6,''), note)
          WHERE id = $1`,
        [row.id, counted, who(p), difference, outcome,
          String(dto.note ?? '').trim()]);

      return { row, difference, outcome };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.qCount',
      entityType: 'warehouse_job_order', entityId: result.row.operation_order,
      payload: {
        lot: result.row.lot_no, counted,
        productionSaid: Number(result.row.production_qty ?? 0),
        difference: result.difference, outcome: result.outcome,
      },
    });
    return { ok: true, difference: result.difference, status: result.outcome };
  }

  /**
   * Hand a counted lot to the warehouse.
   *
   * **The batch first, the lot's own row second.** If reporting fails
   * nothing has been written and the lot is still counted and waiting. The
   * other order marks it handed over and leaves the warehouse with no batch
   * to receive — pieces on a trolley that no screen knows about.
   *
   * `last` is cutting finished **and** no other lot of this job order still
   * outstanding. Both halves matter: metres still in cutting will become
   * lots, and a lot still with production will become pieces.
   */
  async handOver(p: Principal, dto: {
    operationOrder: string; lot: number;
    gradeA?: number; gradeB?: number; gradeC?: number; global?: number;
    note?: string;
  }) {
    /* Validated before anything is reported, because a batch reported
       against a split that does not add up cannot be taken back. */
    const prepared = await tx(async (c) => {
      const row = await lockLot(c, dto.operationOrder, dto.lot);
      assertCanMoveTo(row, 'Warehouse');

      const counted = Number(row.quality_count) || 0;
      if (counted < 1) {
        throw new BadRequestException(
          `Count ${row.lot_no} first — there is nothing to hand over.`);
      }

      const a = whole(dto.gradeA ?? counted, 'Grade A');
      const b = whole(dto.gradeB ?? 0, 'Grade B');
      const c3 = whole(dto.gradeC ?? 0, 'Grade C');
      const global = whole(dto.global ?? 0, 'Global');

      /* The split has to be the count. A lot that reports more grades than
         it counted invents pieces; one that reports fewer loses them, and
         the loss shows up as a shortage on the job order weeks later. */
      if (a + b + c3 !== counted) {
        throw new BadRequestException(
          `The grades add up to ${a + b + c3} and ${row.lot_no} counted `
          + `${counted}. They have to match.`);
      }
      if (global > a) {
        throw new BadRequestException(
          `Global (${global}) cannot be more than Grade A (${a}).`);
      }

      const ended = await c.query(
        `SELECT cut_ended_at FROM wh_roll_stages WHERE job_order_id = $1`,
        [row.job_order_id]);
      const others = await c.query(
        `SELECT count(*)::int n FROM wh_roll_lots
          WHERE job_order_id = $1 AND id <> $2 AND status <> 'Warehouse'`,
        [row.job_order_id, row.id]);

      return {
        row, counted, a, b, c: c3, global,
        last: !!ended.rows[0]?.cut_ended_at && Number(others.rows[0].n) === 0,
      };
    });

    /* The batch, outside the lot's transaction and before it: a failure here
       must leave the lot counted and waiting rather than half handed over. */
    const reported = await this.rolls.report(p, {
      operationOrder: prepared.row.operation_order,
      total: prepared.counted,
      gradeA: prepared.a, gradeB: prepared.b, gradeC: prepared.c,
      global: prepared.global,
      note: String(dto.note ?? '').trim() || `Lot ${prepared.row.lot_no}`,
      fullyDelivered: prepared.last,
    });

    await tx(async (c) => {
      /* Re-checked under the lock: the batch call is a gap in which somebody
         else could have moved this lot. */
      const row = await lockLot(c, dto.operationOrder, dto.lot);
      assertCanMoveTo(row, 'Warehouse');
      await c.query(
        `UPDATE wh_roll_lots
            SET to_warehouse_at = now(), to_warehouse_by = $2,
                status = 'Warehouse'
          WHERE id = $1`, [row.id, who(p)]);
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.qSend',
      entityType: 'warehouse_job_order', entityId: prepared.row.operation_order,
      payload: {
        lot: prepared.row.lot_no, counted: prepared.counted,
        a: prepared.a, b: prepared.b, c: prepared.c, global: prepared.global,
        batch: (reported as any)?.batch, last: prepared.last,
      },
    });
    return { ok: true, batch: (reported as any)?.batch, last: prepared.last };
  }
}

/* ======================================================== plumbing === */

function who(p: Principal): string { return p.fullName ?? p.email ?? ''; }

function whole(v: unknown, what: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new BadRequestException(`${what} must be a whole number, 0 or more.`);
  }
  return n;
}

async function mustFindJob(c: any, serial: string) {
  const r = await c.query(
    `SELECT id, serial FROM wh_job_orders WHERE lower(serial) = lower($1)`,
    [serial]);
  if (!r.rows.length) throw new NotFoundException(`No job order ${serial}.`);
  return r.rows[0];
}

/** The stage row, locked, created empty if cutting has not started. */
async function lockStage(c: any, jobId: string, oo: string) {
  const r = await c.query(
    `SELECT cut_started_at, cut_ended_at FROM wh_roll_stages
      WHERE job_order_id = $1 FOR UPDATE`, [jobId]);
  if (!r.rows.length) {
    throw new BadRequestException(`Cutting on ${oo} has not started.`);
  }
  return r.rows[0];
}

/** One lot of one job order, locked for the length of the change. */
async function lockLot(c: any, operationOrder: string, lotNo: number) {
  const r = await c.query(
    `SELECT l.*, j.serial AS operation_order
       FROM wh_roll_lots l
       JOIN wh_job_orders j ON j.id = l.job_order_id
      WHERE lower(j.serial) = lower($1) AND l.lot_no = $2
      FOR UPDATE OF l`,
    [String(operationOrder ?? '').trim(), Number(lotNo)]);
  if (!r.rows.length) {
    throw new NotFoundException(`Lot ${lotNo} is not on ${operationOrder}.`);
  }
  return r.rows[0];
}

/**
 * A lot moves only where its state allows.
 *
 * The same guard the Sheets path uses, over the same table. The composite
 * foreign key stops an unknown word being *written*; this stops a known word
 * being reached out of order.
 */
function assertCanMoveTo(lot: any, next: LotStatus) {
  const now = normaliseLotStatus(lot.status) as LotStatus;
  if (!LOT_STATUS.includes(now)) {
    throw new BadRequestException(
      `Lot ${lot.lot_no} has an unexpected status ("${lot.status}"), so `
      + 'nothing here can move it.');
  }
  if (!(LOT_NEXT[now] ?? []).includes(next)) {
    throw new BadRequestException(
      `Lot ${lot.lot_no} is "${now}" and cannot go straight to "${next}".`);
  }
}
