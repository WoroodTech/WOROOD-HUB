/**
 * The workshop's own stages, inside a job order.
 *
 *   Cutting (metres) → In Production (lots) → Workshop Quality (count)
 *   → handed to the warehouse
 *
 * This sits alongside the roll cycle rather than replacing any of it: a job
 * order is still issued and still closed the same way. What this adds is
 * where the work is *between* those two, which is the question the workshop
 * is asked all day and the register cannot answer.
 *
 * A lot is the unit. Cutting releases metres as a lot; production sends a lot
 * on with a quantity; quality counts it and the difference between what
 * production said and what quality counted is kept, not reconciled away.
 */
import {
  BadRequestException, Inject, Injectable, Logger, NotFoundException,
  forwardRef,
} from '@nestjs/common';
import { WAREHOUSE_ROLLS, WarehouseRollsPort } from './write/ports';
import { DateTime } from 'luxon';
import { Principal } from '../../common/auth';
import { AuditService } from '../../core/core.module';
import { WarehouseSheetClient } from './sheets/warehouse-sheet.client';
import { sheetDate } from './sheets/parse-date';
import {
  ROLLS_REGISTER, ROLLS_REGISTER_TAB,
  ROLLS_WORKSHOP, ROLLS_WORKSHOP_TAB,
} from './sheets/tabs';

const TZ = 'Africa/Cairo';

export const STAGES_TAB = 'Rolls Stages';
export const LOTS_TAB = 'Rolls Lots';

/** One row per job order: when cutting started, how many metres, when it ended. */
export const STAGES = {
  operationOrder: 0, cutStartAt: 1, cutStartBy: 2, cutMeters: 3, cutEndAt: 4,
} as const;

/** One row per lot of metres released from cutting. */
export const LOTS = {
  lot: 0, operationOrder: 1, meters: 2,
  cutAt: 3, cutBy: 4,
  productionQty: 5, sentAt: 6, sentBy: 7,
  qualityCount: 8, qualityAt: 9, qualityBy: 10,
  difference: 11, status: 12,
  toWarehouseAt: 13, toWarehouseBy: 14, note: 15,
} as const;

/**
 * A lot's states — spelled the way `Stages.gs` spells them.
 *
 * These are not names we get to choose, and the portal had invented a set:
 * `Cut`, `In production`, `Counted`, `With warehouse` against a sheet that
 * writes `Production`, `Quality`, `Counted`, `Difference`, `Warehouse`. The
 * same mistake as the roll statuses, and it bites harder here because the
 * benches already filtered on the sheet's words while the guards and the
 * writes used ours:
 *
 * - `count()` asked to move a lot to `Counted` from `Quality`, which was in
 *   no map at all
 * - `handOver()` wrote `With warehouse`, so the lot vanished from every
 *   bench and the Apps Script stopped recognising it
 * - `Difference` existed nowhere, so a lot whose count disagreed with
 *   production could never be handed over — exactly the lot somebody most
 *   needs to move
 *
 * `Difference` is a sibling of `Counted`, not a step after it: quality has
 * counted either way, and the difference is what it found.
 */
export const LOT_STATUS = [
  'Production', 'Quality', 'Counted', 'Difference', 'Warehouse',
] as const;
export type LotStatus = (typeof LOT_STATUS)[number];

export const LOT_NEXT: Record<LotStatus, LotStatus[]> = {
  /* Cut, and waiting for somebody to make something from it. */
  Production: ['Quality'],
  /* A quantity has been claimed and is waiting to be counted. */
  Quality: ['Counted', 'Difference'],
  Counted: ['Warehouse'],
  Difference: ['Warehouse'],
  Warehouse: [],
};

/** The words the portal used to write, and what each one meant. */
const LOT_STATUS_ALIASES: Record<string, LotStatus> = {
  'cut': 'Production',
  'production': 'Production',
  'in production': 'Quality',
  'quality': 'Quality',
  'counted': 'Counted',
  'difference': 'Difference',
  'with warehouse': 'Warehouse',
  'warehouse': 'Warehouse',
};

/**
 * One lot status, as the portal should see it.
 *
 * `In production` maps to `Quality` rather than to `Production`, which
 * reads backwards until you see what each system meant by it: the portal
 * wrote `In production` at the point the Apps Script writes `Quality` —
 * when a quantity has been claimed and is waiting to be counted.
 */
export function normaliseLotStatus(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return LOT_STATUS_ALIASES[raw.toLowerCase()] ?? raw;
}

@Injectable()
export class WarehouseStagesService {
  private readonly log = new Logger('WarehouseStages');

  constructor(
    private readonly sheet: WarehouseSheetClient,
    private readonly audit: AuditService,
    /*
     * Sending a lot to the warehouse reports a batch against the job order,
     * which is the rolls cycle's business, not the stages'.
     *
     * Through the port, so the report lands wherever the switch says. The
     * `forwardRef` is gone with the class reference it existed for: the
     * token is a string and needs no module-load ordering.
     */
    @Inject(WAREHOUSE_ROLLS)
    private readonly rolls: WarehouseRollsPort,
  ) {}

  /* ---------------------------------------------------------- reads -- */

  /** Where every lot of one job order is. */
  async lots(operationOrder?: string) {
    const rows = await this.readLots();
    const want = operationOrder?.trim().toLowerCase();
    const out: any[] = [];

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      const oo = String(r[LOTS.operationOrder] ?? '').trim();
      if (!oo) continue;
      if (want && oo.toLowerCase() !== want) continue;

      out.push({
        rowNumber: i + 1,
        lot: num(r[LOTS.lot]),
        operationOrder: oo,
        meters: num(r[LOTS.meters]),
        cutAt: r[LOTS.cutAt] ?? '', cutBy: String(r[LOTS.cutBy] ?? '').trim(),
        productionQty: num(r[LOTS.productionQty]),
        sentAt: r[LOTS.sentAt] ?? '', sentBy: String(r[LOTS.sentBy] ?? '').trim(),
        qualityCount: num(r[LOTS.qualityCount]),
        qualityAt: r[LOTS.qualityAt] ?? '', qualityBy: String(r[LOTS.qualityBy] ?? '').trim(),
        /* What production claimed, less what quality counted. Negative means
           pieces went missing between the two; it stays visible. */
        difference: num(r[LOTS.difference]),
        status: normaliseLotStatus(r[LOTS.status]),
        toWarehouseAt: r[LOTS.toWarehouseAt] ?? '',
        toWarehouseBy: String(r[LOTS.toWarehouseBy] ?? '').trim(),
        note: String(r[LOTS.note] ?? '').trim(),
      });
    }

    return out.sort((a, b) => a.lot - b.lot);
  }

  /**
   * The whole workshop, sorted into the five stages it works in.
   *
   * `overview` answers for one job order, which is right once somebody has
   * picked one. The workshop screen asks the opposite question — what is in
   * front of each bench today — and five separate calls would be five
   * reads of the same two tabs.
   *
   * The stages are not a status column: a job order is "open" because the
   * warehouse handed it over and cutting has not touched it, "cutting"
   * because cutting started and has metres left, and so on. Each is worked
   * out from what has actually been recorded, so a stage cannot disagree
   * with the record it is drawn from.
   */
  async workshop() {
    /* The job-order tab read directly rather than through the rolls
       service: that service already depends on this one for a job order's
       stages, and pointing them at each other would be a cycle for one
       list. The columns are shared, so there is one definition either way. */
    const [jobRows, rollRows, lots, stages] = await Promise.all([
      this.sheet.read(ROLLS_WORKSHOP_TAB),
      this.sheet.read(ROLLS_REGISTER_TAB),
      this.lots(),
      this.readStages(),
    ]);

    const rolls: any[] = [];
    for (let i = 1; i < rollRows.length; i++) {
      const r = rollRows[i] ?? [];
      const id = String(r[ROLLS_REGISTER.rollId] ?? '').trim();
      if (!id) continue;
      rolls.push({
        rollId: id,
        rollName: String(r[ROLLS_REGISTER.rollName] ?? '').trim(),
        ctn: String(r[ROLLS_REGISTER.ctn] ?? '').trim(),
        meters: r[ROLLS_REGISTER.meters],
        status: String(r[ROLLS_REGISTER.status] ?? '').trim(),
        operationOrder: String(r[ROLLS_REGISTER.operationOrder] ?? '').trim(),
        expectedUnits: r[ROLLS_REGISTER.expectedUnits],
        issued: r[ROLLS_REGISTER.issued],
        received: r[ROLLS_REGISTER.received],
      });
    }

    const jobs: any[] = [];
    for (let i = 1; i < jobRows.length; i++) {
      const r = jobRows[i] ?? [];
      const oo = String(r[ROLLS_WORKSHOP.operationOrder] ?? '').trim();
      if (!oo) continue;
      jobs.push({
        operationOrder: oo,
        issued: String(r[ROLLS_WORKSHOP.issued] ?? '').trim(),
        rolls: String(r[ROLLS_WORKSHOP.rolls] ?? '').trim(),
        meters: Number(r[ROLLS_WORKSHOP.meters]) || 0,
        expectedUnits: Number(r[ROLLS_WORKSHOP.expectedUnits]) || 0,
        status: String(r[ROLLS_WORKSHOP.status] ?? '').trim(),
      });
    }

    /* The cutting record per job order, by its key. */
    const cutting = new Map<string, { cutMeters: number; endedAt: string }>();
    for (let i = 1; i < stages.length; i++) {
      const r = stages[i] ?? [];
      const oo = String(r[STAGES.operationOrder] ?? '').trim();
      if (!oo) continue;
      cutting.set(oo.toLowerCase(), {
        cutMeters: Number(r[STAGES.cutMeters]) || 0,
        endedAt: String(r[STAGES.cutEndAt] ?? '').trim(),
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
     * sitting there waiting. The Apps Script keeps the two apart —
     * `handed` is `status === 'Handed over' && no job order` — and this is
     * that list.
     */
    const open = rolls
      .filter((r) => r.status === 'Handed over' && !r.operationOrder)
      .map((r) => ({
        rollId: r.rollId,
        rollName: r.rollName,
        ctn: r.ctn,
        metres: Number(r.meters) || 0,
        expectedUnits: Number(r.expectedUnits) || 0,
        waitingSince: r.issued || r.received,
      }));

    const inCutting: any[] = [];

    for (const j of jobs) {
      /* Closed and delivered orders are the workshop's past, and the fifth
         tab is where they live. */
      if (j.status === 'Closed' || j.status === 'Delivered') continue;

      const cut = cutting.get(j.operationOrder.toLowerCase());
      const mine = byOrder.get(j.operationOrder.toLowerCase()) ?? [];
      const metres = Number(j.meters) || 0;
      const done = cut?.cutMeters ?? 0;

      if (!cut) {
        /* Started but not cut: the workshop has claimed the roll and
           opened a job order, which is cutting's queue rather than the
           warehouse's handover pile. */
        inCutting.push({ ...j, metres, cut: 0, left: metres, lots: 0 });
      } else if (!cut.endedAt) {
        /* Started, and there is fabric left on it. */
        inCutting.push({
          ...j, metres, cut: done,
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

    const finished = jobs.filter(
      (j) => j.status === 'Closed' || j.status === 'Delivered');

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
    const rows = await this.readStages();
    const want = operationOrder.trim().toLowerCase();

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      if (String(r[STAGES.operationOrder] ?? '').trim().toLowerCase() !== want) continue;
      return {
        rowNumber: i + 1,
        operationOrder: String(r[STAGES.operationOrder] ?? '').trim(),
        cutStartAt: r[STAGES.cutStartAt] ?? '',
        cutStartBy: String(r[STAGES.cutStartBy] ?? '').trim(),
        cutMeters: num(r[STAGES.cutMeters]),
        cutEndAt: r[STAGES.cutEndAt] ?? '',
      };
    }
    return null;
  }

  /**
   * One job order's whole workshop picture.
   *
   * The cutting record plus every lot, with the totals that say whether it
   * adds up — because the question is never about one lot, it is whether the
   * order is on track.
   */
  async overview(operationOrder: string) {
    const [stage, lots] = await Promise.all([
      this.stage(operationOrder), this.lots(operationOrder),
    ]);

    return {
      operationOrder,
      stage,
      lots,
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
         * `With warehouse` is one of the words the portal used to write, and
         * `normaliseLotStatus` maps it **to** `Warehouse` — so `lots()` can
         * never return it and this comparison was never true. `withWarehouse`
         * read 0 however many lots had been handed over, and `open` counted
         * every lot including the finished ones.
         *
         * The same mistake this file's own header describes, left in the one
         * place that reads the statuses rather than writes them.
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

    const already = await this.stage(oo);
    if (already?.cutStartAt) {
      throw new BadRequestException(
        `Cutting on ${oo} already started, by ${already.cutStartBy || 'somebody'}.`);
    }

    const row = new Array(STAGES.cutEndAt + 1).fill('');
    row[STAGES.operationOrder] = WarehouseSheetClient.safe(oo);
    row[STAGES.cutStartAt] = sheetDate(DateTime.now().setZone(TZ));
    row[STAGES.cutStartBy] = WarehouseSheetClient.safe(who(p));

    await this.sheet.append(STAGES_TAB, row);
    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.cutStart',
      entityType: 'warehouse_job_order', entityId: oo, payload: {},
    });

    return { ok: true };
  }

  /**
   * Release a lot of metres from cutting.
   *
   * Each release is its own lot, numbered in order, because production and
   * quality track what they are holding by lot — and a single running total
   * of metres would leave nothing for them to point at.
   */
  async releaseLot(p: Principal, dto: {
    operationOrder: string; meters: number; note?: string;
  }) {
    const oo = String(dto.operationOrder ?? '').trim();
    const stage = await this.stage(oo);
    if (!stage?.cutStartAt) {
      throw new BadRequestException(`Cutting on ${oo} has not started.`);
    }
    if (stage.cutEndAt) {
      throw new BadRequestException(`Cutting on ${oo} is finished.`);
    }

    const meters = Number(dto.meters);
    if (!Number.isFinite(meters) || meters <= 0) {
      throw new BadRequestException('Enter how many metres this lot holds.');
    }

    const existing = await this.lots(oo);
    const lot = existing.reduce((m, l) => Math.max(m, l.lot), 0) + 1;

    const row = new Array(LOTS.note + 1).fill('');
    row[LOTS.lot] = lot;
    row[LOTS.operationOrder] = WarehouseSheetClient.safe(oo);
    row[LOTS.meters] = meters;
    row[LOTS.cutAt] = sheetDate(DateTime.now().setZone(TZ));
    row[LOTS.cutBy] = WarehouseSheetClient.safe(who(p));
    row[LOTS.status] = 'Production';
    row[LOTS.note] = WarehouseSheetClient.safe(dto.note ?? '');

    await this.sheet.append(LOTS_TAB, row);

    /* The running total on the stage row, so the order's cut metres can be
       read without walking every lot. */
    const total = existing.reduce((n, l) => n + l.meters, 0) + meters;
    await this.sheet.write(
      STAGES_TAB, `D${stage.rowNumber}:D${stage.rowNumber}`, [[total]]);

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.lotCut',
      entityType: 'warehouse_job_order', entityId: oo, payload: { lot, meters },
    });

    return { ok: true, lot };
  }

  /** Cutting is done on this order; no more lots. */
  async endCutting(p: Principal, operationOrder: string) {
    const oo = String(operationOrder ?? '').trim();
    const stage = await this.stage(oo);
    if (!stage?.cutStartAt) {
      throw new BadRequestException(`Cutting on ${oo} has not started.`);
    }
    if (stage.cutEndAt) {
      throw new BadRequestException(`Cutting on ${oo} is already finished.`);
    }
    if (!(await this.lots(oo)).length) {
      /* Finishing with nothing cut means the metres went somewhere this
         cannot show — better asked about now than reconciled later. */
      throw new BadRequestException(
        `No lots were released on ${oo}, so there is nothing to finish.`);
    }

    await this.sheet.write(STAGES_TAB, `E${stage.rowNumber}:E${stage.rowNumber}`,
      [[sheetDate(DateTime.now().setZone(TZ))]]);

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.cutEnd',
      entityType: 'warehouse_job_order', entityId: oo, payload: {},
    });

    return { ok: true };
  }

  /** Production claims a quantity made from a lot. */
  async sendToQuality(p: Principal, dto: {
    operationOrder: string; lot: number; quantity: number; note?: string;
  }) {
    const lot = await this.mustFindLot(dto.operationOrder, dto.lot);
    this.assertCanMoveTo(lot, 'Quality');

    const qty = whole(dto.quantity, 'The quantity');
    if (qty < 1) throw new BadRequestException('Enter how many pieces were made.');

    const at = lot.rowNumber;
    await this.sheet.write(LOTS_TAB, `F${at}:H${at}`, [[
      qty, sheetDate(DateTime.now().setZone(TZ)), WarehouseSheetClient.safe(who(p)),
    ]]);
    await this.sheet.write(LOTS_TAB, `M${at}:M${at}`, [['Quality']]);
    if (dto.note) {
      await this.sheet.write(LOTS_TAB, `P${at}:P${at}`,
        [[WarehouseSheetClient.safe(dto.note)]]);
    }

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.prodSend',
      entityType: 'warehouse_job_order', entityId: lot.operationOrder,
      payload: { lot: lot.lot, quantity: qty },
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
    const lot = await this.mustFindLot(dto.operationOrder, dto.lot);

    const counted = whole(dto.counted, 'The count');
    const difference = counted - lot.productionQty;
    /*
     * The status records what was found, not just that counting happened.
     *
     * `Difference` is the whole reason quality counts at all: a lot where
     * the count matches and one where it does not are two different things
     * to everybody downstream, and the Apps Script writes them as two
     * different words. The portal wrote `Counted` either way and the
     * disagreement disappeared.
     */
    const outcome: LotStatus = difference === 0 ? 'Counted' : 'Difference';
    this.assertCanMoveTo(lot, outcome);

    const at = lot.rowNumber;
    await this.sheet.write(LOTS_TAB, `I${at}:L${at}`, [[
      counted, sheetDate(DateTime.now().setZone(TZ)),
      WarehouseSheetClient.safe(who(p)), difference,
    ]]);
    await this.sheet.write(LOTS_TAB, `M${at}:M${at}`, [[outcome]]);
    if (dto.note) {
      await this.sheet.write(LOTS_TAB, `P${at}:P${at}`,
        [[WarehouseSheetClient.safe(dto.note)]]);
    }

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.qCount',
      entityType: 'warehouse_job_order', entityId: lot.operationOrder,
      payload: {
        lot: lot.lot, counted, productionSaid: lot.productionQty, difference,
        outcome,
      },
    });

    return { ok: true, difference, status: outcome };
  }

  /**
   * Hand a counted lot to the warehouse — `stageQSend`.
   *
   * This did not just record a handover. In `Stages.gs` it calls
   * `rlReport_`, which is what **creates the batch** on the job order: the
   * grades quality split the count into, and `fin` when this is the last
   * lot. The portal wrote the lot's own row and stopped, so nothing ever
   * reached `Rolls Batches` from here — which means every lot quality sent
   * to the warehouse arrived invisibly. "Record receiving" had nothing in
   * it because nothing had been reported.
   *
   * `last` is cutting finished **and** no other lot of this job order still
   * outstanding. It sets `fullyDelivered`, which is what lets the warehouse
   * complete the order — so on a normal run nobody has to press "Close
   * rolls" at all; the workshop closing its last lot says it.
   *
   * The grades go here rather than at receiving because quality is who
   * sorted them. The warehouse counts them again on arrival, and the two
   * figures side by side are the point of the receiving note.
   */
  async handOver(p: Principal, dto: {
    operationOrder: string; lot: number;
    /** How quality split its count. A + B + C must be the count. */
    gradeA?: number; gradeB?: number; gradeC?: number;
    /** The part of grade A set aside for the global store. */
    global?: number;
    note?: string;
  }) {
    const lot = await this.mustFindLot(dto.operationOrder, dto.lot);
    this.assertCanMoveTo(lot, 'Warehouse');

    const counted = Number(lot.qualityCount) || 0;
    if (counted < 1) {
      throw new BadRequestException(
        `Count ${lot.lot} first — there is nothing to hand over.`);
    }

    const a = whole(dto.gradeA ?? counted, 'Grade A');
    const b = whole(dto.gradeB ?? 0, 'Grade B');
    const c = whole(dto.gradeC ?? 0, 'Grade C');
    const global = whole(dto.global ?? 0, 'Global');

    /* The split has to be the count. A lot that reports more grades than
       it counted invents pieces; one that reports fewer loses them, and
       the loss shows up as a shortage on the job order weeks later. */
    if (a + b + c !== counted) {
      throw new BadRequestException(
        `The grades add up to ${a + b + c} and ${lot.lot} counted ${counted}. `
        + 'They have to match.');
    }
    if (global > a) {
      throw new BadRequestException(
        `Global (${global}) cannot be more than Grade A (${a}).`);
    }

    /*
     * Is this the last of them?
     *
     * Cutting finished, and no other lot of this job order still short of
     * the warehouse. Both halves matter: metres still in cutting will
     * become lots, and a lot still with production will become pieces.
     */
    const all = await this.lots(lot.operationOrder);
    const stage = await this.stage(lot.operationOrder);
    const others = all.filter(
      (l) => l.lot !== lot.lot && l.status !== 'Warehouse');
    const last = !!stage?.cutEndAt && !others.length;

    /*
     * The batch first, the lot's own row second.
     *
     * If reporting fails nothing has been written and the lot is still
     * counted and waiting. The other order marks it handed over and leaves
     * the warehouse with no batch to receive — pieces on a trolley that no
     * screen knows about.
     */
    const reported = await this.rolls.report(p, {
      operationOrder: lot.operationOrder,
      total: counted, gradeA: a, gradeB: b, gradeC: c, global,
      note: String(dto.note ?? '').trim() || `Lot ${lot.lot}`,
      fullyDelivered: last,
    });

    const at = lot.rowNumber;
    await this.sheet.write(LOTS_TAB, `N${at}:O${at}`, [[
      sheetDate(DateTime.now().setZone(TZ)), WarehouseSheetClient.safe(who(p)),
    ]]);
    await this.sheet.write(LOTS_TAB, `M${at}:M${at}`, [['Warehouse']]);

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.stages.qSend',
      entityType: 'warehouse_job_order', entityId: lot.operationOrder,
      payload: {
        lot: lot.lot, counted, a, b, c, global,
        batch: (reported as any)?.batch, last,
      },
    });

    return { ok: true, batch: (reported as any)?.batch, last };
  }

  /* --------------------------------------------------------- helpers -- */

  /**
   * The tabs are created on first use by the Apps Script, so they may not
   * exist yet. A missing tab reads as empty rather than as an error: there
   * being no lots and the tab not existing are the same thing to anybody
   * asking what is in production.
   */
  private async readLots(): Promise<any[][]> {
    try { return await this.sheet.read(LOTS_TAB); } catch { return [[]]; }
  }

  private async readStages(): Promise<any[][]> {
    try { return await this.sheet.read(STAGES_TAB); } catch { return [[]]; }
  }

  private async mustFindLot(operationOrder: string, lotNumber: number) {
    const lots = await this.lots(operationOrder);
    const lot = lots.find((l) => l.lot === Number(lotNumber));
    if (!lot) {
      throw new NotFoundException(
        `Lot ${lotNumber} is not on ${operationOrder}.`);
    }
    return lot;
  }

  private assertCanMoveTo(lot: any, next: LotStatus) {
    const now = lot.status as LotStatus;

    if (!LOT_STATUS.includes(now)) {
      throw new BadRequestException(
        `Lot ${lot.lot} has an unexpected status in the sheet ("${lot.status}"), `
        + 'so nothing here can move it.');
    }
    if (!(LOT_NEXT[now] ?? []).includes(next)) {
      throw new BadRequestException(
        `Lot ${lot.lot} is "${now}" and cannot go straight to "${next}".`);
    }
  }
}


function who(p: Principal): string { return p.fullName ?? p.email ?? ''; }

function num(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function whole(v: unknown, what: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new BadRequestException(`${what} must be a whole number, 0 or more.`);
  }
  return n;
}