/**
 * The fabric-roll cycle.
 *
 *   Received → Planned → Issued → Reported → Delivered → Closed
 *
 * A roll arrives, gets planned into a job order, goes to the workshop, comes
 * back as reported production, is received into stock, and the order is
 * closed. Each step belongs to a different part of the business, and the
 * permission for each is separate for that reason.
 *
 * The arithmetic rules are the Apps Script's own, and they matter: a job
 * order whose grades do not add up to its total is a count nobody can
 * reconcile against the fabric that went in.
 */
import {
  BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { DateTime } from 'luxon';
import { Principal } from '../../common/auth';
import { AuditService } from '../../core/core.module';
import { WarehouseSheetClient } from './sheets/warehouse-sheet.client';
import { WarehouseReader } from './read/warehouse-reader';
import { parseSheetDate, sheetDate } from './sheets/parse-date';
import { WarehouseTxWriter } from './write/warehouse-writers';
import {
  SavePlanResult, assertReadyToComplete, completionDetail, completionFlag,
  reconcile,
} from './write/rolls-rules';
import {
  ROLL_NEXT, ROLL_STATUS, RollStatus,
  ROLLS_CATALOGUE_TABS, ROLLS_CATALOGUE, normaliseJobStatus, normaliseRollStatus,
  WORKSHOP_GRADE_DESTINATIONS, WORKSHOP_RECEIVING_WAREHOUSE,
  ROLL_STAGE_WORDS,
  DOCS_REGISTER, DOCS_REGISTER_TAB,
  ROLLS_EVENTS, ROLLS_EVENTS_HEAD, ROLLS_EVENTS_TAB,
  ROLLS_PLAN_LOG_HEAD, ROLLS_PLAN_LOG_TAB,
  ROLLS_RECEIPTS_HEAD, ROLLS_RECEIPTS_TAB,
  ROLLS_TRACKER_HEAD, ROLLS_TRACKER_TAB,
  ROLLS_BATCHES, ROLLS_BATCHES_TAB,
  ROLLS_REGISTER, ROLLS_REGISTER_TAB,
  ROLLS_WORKSHOP, ROLLS_WORKSHOP_TAB,
  SETTINGS_TAB,
} from './sheets/tabs';

const TZ = 'Africa/Cairo';

export interface Roll {
  rowNumber: number;
  rollId: string;
  rollCode: string;
  rollName: string;
  ctn: string;
  /** The purchase order it arrived against — the sheet's P.O of Q.D. */
  poNumber: string;
  meters: number;
  received: string | number;
  receivedBy: string;
  status: RollStatus | string;
  planPriority: string;
  plannedDate: string | number;
  planNote: string;
  operationOrder: string;
  expectedUnits: number;
  note: string;
}

export interface JobOrder {
  rowNumber: number;
  operationOrder: string;
  issued: string | number;
  issuedBy: string;
  rolls: number;
  meters: number;
  expectedUnits: number;
  gradeA: number;
  gradeB: number;
  gradeC: number;
  workshopTotal: number;
  workshopA: number;
  workshopB: number;
  workshopC: number;
  fabricationWaste: number;
  materialWaste: number;
  dryClean: number;
  delivered: string | number;
  deliveredBy: string;
  variance: number;
  status: string;
  note: string;
  rollIds: string;
  flag: string;
}

@Injectable()
export class WarehouseRollsService {
  private readonly log = new Logger('WarehouseRolls');

  constructor(
    private readonly sheet: WarehouseSheetClient,
    private readonly reader: WarehouseReader,
    private readonly audit: AuditService,
    /* Receiving a patch moves stock, and stock is posted in one place. */
    /* The contract, not the Sheets class: this posting has to follow
       the same switch the controller's does, or stock would land in two
       different stores on the same day. */
    private readonly txs: WarehouseTxWriter,
    /*
     * `WarehouseDocumentsService` was injected here and never called once.
     *
     * It was listed in the write inventory as a third silent path back to
     * Google — rolls reserving document serials through the Sheets class
     * while the controller wrote to PostgreSQL. Reading the call sites
     * rather than the constructor shows there were none: this service
     * reserves its own handover serials in `nextHandoverSerial()`, off the
     * Documents Register tab. The dependency is gone rather than rewired,
     * because a port binding for a call nobody makes is a binding nobody
     * can test.
     */
  ) {}

  /* ---------------------------------------------------------- reads -- */

  /** Every roll in the register. */
  async rolls(filter: { status?: string; operationOrder?: string } = {}): Promise<Roll[]> {
    const rows = await this.sheet.read(ROLLS_REGISTER_TAB);
    const out: Roll[] = [];

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      const rollId = String(r[ROLLS_REGISTER.rollId] ?? '').trim();
      if (!rollId) continue;

      const roll: Roll = {
        rowNumber: i + 1,
        rollId,
        rollCode: String(r[ROLLS_REGISTER.rollCode] ?? '').trim(),
        rollName: String(r[ROLLS_REGISTER.rollName] ?? '').trim(),
        ctn: String(r[ROLLS_REGISTER.ctn] ?? '').trim(),
        poNumber: String(r[ROLLS_REGISTER.poNumber] ?? '').trim(),
        meters: num(r[ROLLS_REGISTER.meters]),
        received: r[ROLLS_REGISTER.received] ?? '',
        receivedBy: String(r[ROLLS_REGISTER.receivedBy] ?? '').trim(),
        status: normaliseRollStatus(r[ROLLS_REGISTER.status]),
        planPriority: String(r[ROLLS_REGISTER.planPriority] ?? '').trim(),
        plannedDate: r[ROLLS_REGISTER.plannedDate] ?? '',
        planNote: String(r[ROLLS_REGISTER.planNote] ?? '').trim(),
        operationOrder: String(r[ROLLS_REGISTER.operationOrder] ?? '').trim(),
        expectedUnits: num(r[ROLLS_REGISTER.expectedUnits]),
        note: String(r[ROLLS_REGISTER.note] ?? '').trim(),
      };

      if (filter.status && roll.status !== filter.status) continue;
      if (filter.operationOrder && roll.operationOrder !== filter.operationOrder) continue;
      out.push(roll);
    }

    return out;
  }

  /** Every job order. */
  async jobOrders(filter: { status?: string } = {}): Promise<JobOrder[]> {
    const rows = await this.sheet.read(ROLLS_WORKSHOP_TAB);
    const out: JobOrder[] = [];

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      const oo = String(r[ROLLS_WORKSHOP.operationOrder] ?? '').trim();
      if (!oo) continue;

      const job: JobOrder = {
        rowNumber: i + 1,
        operationOrder: oo,
        issued: r[ROLLS_WORKSHOP.issued] ?? '',
        issuedBy: String(r[ROLLS_WORKSHOP.issuedBy] ?? '').trim(),
        rolls: num(r[ROLLS_WORKSHOP.rolls]),
        meters: num(r[ROLLS_WORKSHOP.meters]),
        expectedUnits: num(r[ROLLS_WORKSHOP.expectedUnits]),
        gradeA: num(r[ROLLS_WORKSHOP.gradeA]),
        gradeB: num(r[ROLLS_WORKSHOP.gradeB]),
        gradeC: num(r[ROLLS_WORKSHOP.gradeC]),
        /* What the workshop said, before anybody counted it. The pair of
           figures is the whole point of the receiving note. */
        workshopTotal: num(r[ROLLS_WORKSHOP.workshopTotal]),
        workshopA: num(r[ROLLS_WORKSHOP.workshopA]),
        workshopB: num(r[ROLLS_WORKSHOP.workshopB]),
        workshopC: num(r[ROLLS_WORKSHOP.workshopC]),
        fabricationWaste: num(r[ROLLS_WORKSHOP.fabricationWaste]),
        materialWaste: num(r[ROLLS_WORKSHOP.materialWaste]),
        dryClean: num(r[ROLLS_WORKSHOP.dryClean]),
        delivered: r[ROLLS_WORKSHOP.delivered] ?? '',
        deliveredBy: String(r[ROLLS_WORKSHOP.deliveredBy] ?? '').trim(),
        variance: num(r[ROLLS_WORKSHOP.variance]),
        status: normaliseJobStatus(r[ROLLS_WORKSHOP.status]),
        note: String(r[ROLLS_WORKSHOP.note] ?? '').trim(),
        rollIds: String(r[ROLLS_WORKSHOP.rollIds] ?? '').trim(),
        /* The reconciliation verdict the Apps Script writes when the job
           order closes — "OK", "Shortage — investigate", "High waste 7%".
           It was read nowhere, so the one column that already says what is
           wrong with a job order never reached the screen. */
        flag: String(r[ROLLS_WORKSHOP.flag] ?? '').trim(),
      };

      if (filter.status && job.status !== filter.status) continue;
      out.push(job);
    }

    return out;
  }

  /** The batches reported against one job order. */
  async batches(operationOrder: string) {
    const rows = await this.sheet.read(ROLLS_BATCHES_TAB);
    const want = operationOrder.trim().toLowerCase();
    const out: any[] = [];

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      const oo = String(r[ROLLS_BATCHES.operationOrder] ?? '').trim();
      if (oo.toLowerCase() !== want) continue;

      out.push({
        rowNumber: i + 1,
        operationOrder: oo,
        batch: num(r[ROLLS_BATCHES.batch]),
        reportedAt: r[ROLLS_BATCHES.reportedAt] ?? '',
        reportedBy: String(r[ROLLS_BATCHES.reportedBy] ?? '').trim(),
        /* What the workshop said, and what the warehouse counted. Both are
           kept: the difference is the thing worth looking at. */
        workshop: {
          total: num(r[ROLLS_BATCHES.workshopTotal]),
          a: num(r[ROLLS_BATCHES.workshopA]),
          b: num(r[ROLLS_BATCHES.workshopB]),
          c: num(r[ROLLS_BATCHES.workshopC]),
          global: num(r[ROLLS_BATCHES.workshopGlobal]),
          note: String(r[ROLLS_BATCHES.workshopNote] ?? '').trim(),
        },
        received: {
          on: r[ROLLS_BATCHES.receivedOn] ?? '',
          by: String(r[ROLLS_BATCHES.receivedBy] ?? '').trim(),
          a: num(r[ROLLS_BATCHES.receivedA]),
          b: num(r[ROLLS_BATCHES.receivedB]),
          c: num(r[ROLLS_BATCHES.receivedC]),
          global: num(r[ROLLS_BATCHES.receivedGlobal]),
          note: String(r[ROLLS_BATCHES.receivingNote] ?? '').trim(),
        },
        status: String(r[ROLLS_BATCHES.status] ?? '').trim(),
        fullyDelivered: !!r[ROLLS_BATCHES.fullyDelivered],
      });
    }

    return out.sort((a, b) => a.batch - b.batch);
  }

  /**
   * Every batch in the sheet, newest receipt first.
   *
   * The warehouse screen needs two lists that span all job orders — what is
   * waiting to be counted, and the last receipts — and both were being
   * guessed at from the job orders instead. A job order is `At workshop`
   * the whole time production runs, so filtering job orders for 'Reported'
   * or 'Delivered' finds nothing and everything respectively. Reported and
   * Received are states of a *batch*, which is where the Apps Script keeps
   * them (`rlReport_` writes 'Reported', `rlDeliver_` writes 'Received').
   */
  async allBatches(filter: { status?: string; limit?: number } = {}) {
    const rows = await this.sheet.read(ROLLS_BATCHES_TAB);
    const out: any[] = [];

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      const oo = String(r[ROLLS_BATCHES.operationOrder] ?? '').trim();
      if (!oo) continue;

      const status = String(r[ROLLS_BATCHES.status] ?? '').trim();
      if (filter.status && status.toLowerCase() !== filter.status.toLowerCase()) {
        continue;
      }

      out.push({
        rowNumber: i + 1,
        operationOrder: oo,
        batch: num(r[ROLLS_BATCHES.batch]),
        reportedAt: r[ROLLS_BATCHES.reportedAt] ?? '',
        reportedBy: String(r[ROLLS_BATCHES.reportedBy] ?? '').trim(),
        workshop: {
          total: num(r[ROLLS_BATCHES.workshopTotal]),
          a: num(r[ROLLS_BATCHES.workshopA]),
          b: num(r[ROLLS_BATCHES.workshopB]),
          c: num(r[ROLLS_BATCHES.workshopC]),
          global: num(r[ROLLS_BATCHES.workshopGlobal]),
          note: String(r[ROLLS_BATCHES.workshopNote] ?? '').trim(),
        },
        received: {
          on: r[ROLLS_BATCHES.receivedOn] ?? '',
          by: String(r[ROLLS_BATCHES.receivedBy] ?? '').trim(),
          a: num(r[ROLLS_BATCHES.receivedA]),
          b: num(r[ROLLS_BATCHES.receivedB]),
          c: num(r[ROLLS_BATCHES.receivedC]),
          global: num(r[ROLLS_BATCHES.receivedGlobal]),
          note: String(r[ROLLS_BATCHES.receivingNote] ?? '').trim(),
        },
        status,
        flag: String(r[ROLLS_BATCHES.flag] ?? '').trim(),
        fullyDelivered: !!r[ROLLS_BATCHES.fullyDelivered],
      });
    }

    /*
     * Newest first, on whichever date the row has.
     *
     * A received batch sorts on the day the warehouse counted it; one still
     * waiting has no such date, so it sorts on when the workshop reported
     * it. Sorting everything on the receiving date would bury the waiting
     * rows at the bottom, which is where nobody looks.
     */
    const when = (b: any) =>
      parseSheetDate(b.received.on)?.toMillis()
      ?? parseSheetDate(b.reportedAt)?.toMillis()
      ?? 0;

    out.sort((a, b) => when(b) - when(a) || b.batch - a.batch);
    return filter.limit ? out.slice(0, filter.limit) : out;
  }

  /**
   * The roll catalogue — code and name, from `Rolls Summury`.
   *
   * Read only, and the one list a receiving line may name. The Apps Script
   * refuses a code that is not in it, and the portal offered free text
   * backed by whatever names the register already held — so a typo opened a
   * roll that no catalogue, purchase order or item card knows about.
   *
   * ## The name is column C, and used to be read from column B
   *
   * The tab's columns are `SKU Code`, `SKU Group`, `Roll SKU`. This read
   * column B, so every entry came back named for its group: 156 catalogue
   * entries sharing four names between them — "Printed Cotton", "Plain
   * Bamboo", "Innercap Bamboo", "RTW" — in a picker whose whole job is to
   * let somebody choose one roll rather than another.
   *
   * Checked against the register before changing it, because the picker
   * writes what it returns and a wrong fix would be worse than the bug: of
   * the 461 register rows carrying both a code and a name, 458 match column
   * C exactly and **none** match column B. The three that match neither are
   * the register's own typos ("Scarlet Rouge" for "Scarlet Rouge Roll", a
   * doubled space) and match C on every other word.
   *
   * Resolved by header rather than by position, so the two columns cannot
   * silently swap roles again if somebody inserts one. The documented
   * positions are the fallback for a tab whose headers have been renamed,
   * which is the case where guessing is all that is left.
   */
  async catalogue(): Promise<Array<{ code: string; name: string }>> {
    for (const tab of ROLLS_CATALOGUE_TABS) {
      const rows = await this.sheet.read(tab).catch(() => null);
      if (!rows || rows.length < 2) continue;

      const header = (rows[0] ?? []).map((h: unknown) =>
        String(h ?? '').trim().toLowerCase());
      /* `findIndex`, so the first of a repeated header wins: this tab
         repeats `SKU Group` and `Roll SKU` further along the row. */
      const at = (name: string, fallback: number) => {
        const i = header.findIndex((h: string) => h === name);
        return i >= 0 ? i : fallback;
      };
      const codeCol = at(ROLLS_CATALOGUE.codeHeader, ROLLS_CATALOGUE.code);
      const nameCol = at(ROLLS_CATALOGUE.nameHeader, ROLLS_CATALOGUE.name);

      const out: Array<{ code: string; name: string }> = [];
      const seen = new Set<string>();

      for (let i = 1; i < rows.length; i++) {
        const code = String(rows[i]?.[codeCol] ?? '').trim();
        const name = String(rows[i]?.[nameCol] ?? '').trim();
        if (!code || !name) continue;
        const key = code.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ code, name });
      }

      if (out.length) return out.sort((a, b) => a.name.localeCompare(b.name));
    }

    /* An empty catalogue is a sheet problem, not a reason to fail the
       screen: the picker says so and receiving stays blocked. */
    this.log.warn(
      `No roll catalogue found in ${ROLLS_CATALOGUE_TABS.join(' or ')}.`);
    return [];
  }

  /* --------------------------------------------------------- writes -- */

  /**
   * Record a roll arriving.
   *
   * The code comes from the catalogue and the id is generated, which is the
   * Apps Script's arrangement (`rlReceive_`) and the right way round. The
   * portal had it backwards: it demanded a roll id the receiving form never
   * collects, so every save failed, and it took the roll's name as free
   * text, so the code column — the only thing that joins a roll to its item,
   * its sales and its purchase order — was left empty.
   *
   * CTN and the purchase order are required for the same reason the Apps
   * Script requires them: without the supplier's carton serial two
   * shipments of the same fabric are one row, and without the P.O nothing
   * can be matched to what was ordered or invoiced.
   */
  async receive(p: Principal, dto: {
    rollCode?: string; rollName?: string;
    ctn?: string; meters: number; note?: string;
    /** The purchase order the roll arrived against — the sheet's P.O of Q.D. */
    poNumber?: string;
    /** The caller's own key, so a retry does not receive the roll twice. */
    txId?: string;
  }) {
    if (await this.alreadyDone(dto.txId)) return { ok: true, duplicate: true } as any;

    const code = String(dto.rollCode ?? '').trim();
    if (!code) throw new BadRequestException('Choose the roll from the list.');

    const catalogue = await this.catalogue();
    const entry = catalogue.find(
      (c) => c.code.toLowerCase() === code.toLowerCase());
    if (!entry) {
      throw new BadRequestException(
        `${code} is not in the roll catalogue. Add it to the Rolls Summury `
        + 'tab first, so every screen calls this fabric the same thing.');
    }

    const ctn = String(dto.ctn ?? '').trim().toUpperCase();
    if (!ctn) {
      throw new BadRequestException(`Enter the CTN for ${entry.name}.`);
    }

    const poNumber = String(dto.poNumber ?? '').trim();
    if (!poNumber) {
      throw new BadRequestException(
        `Enter the P.O number of Q.D for ${entry.name} · ${ctn}.`);
    }

    const meters = Number(dto.meters);
    if (!Number.isFinite(meters) || meters <= 0 || meters > 2000) {
      throw new BadRequestException(
        'Length in metres must be more than 0 and no more than 2000.');
    }

    const existing = await this.rolls();

    /*
     * The same carton of the same fabric, twice.
     *
     * A CTN may come round again once its roll is closed — the supplier
     * reuses serials — so only an open row blocks it.
     */
    const clash = existing.find((r) =>
      r.status !== 'Closed'
      && r.rollCode.toLowerCase() === entry.code.toLowerCase()
      && r.ctn.toLowerCase() === ctn.toLowerCase());
    if (clash) {
      throw new BadRequestException(
        `${entry.name} · ${ctn} is already in the register as ${clash.rollId} `
        + `(${clash.status}).`);
    }

    /* R000001, R000002 … continuing whatever the register already has. */
    let seq = 0;
    for (const r of existing) {
      const n = Number(String(r.rollId).replace(/\D/g, ''));
      if (Number.isFinite(n) && n > seq) seq = n;
    }
    const rollId = `R${String(seq + 1).padStart(6, '0')}`;

    const { unitsPerMeter } = await this.planSettings();

    const row = new Array(ROLLS_REGISTER.poNumber + 1).fill('');
    row[ROLLS_REGISTER.rollId] = WarehouseSheetClient.safe(rollId);
    row[ROLLS_REGISTER.rollCode] = WarehouseSheetClient.safe(entry.code);
    row[ROLLS_REGISTER.rollName] = WarehouseSheetClient.safe(entry.name);
    row[ROLLS_REGISTER.ctn] = WarehouseSheetClient.safe(ctn);
    row[ROLLS_REGISTER.meters] = Math.round(meters * 100) / 100;
    row[ROLLS_REGISTER.received] = sheetDate(DateTime.now().setZone(TZ));
    row[ROLLS_REGISTER.receivedBy] = WarehouseSheetClient.safe(who(p));
    row[ROLLS_REGISTER.status] = 'In stock';
    /* What the roll should yield, written now so the handover paper and
       the workshop both measure against the same figure. */
    row[ROLLS_REGISTER.expectedUnits] = Math.round(meters * unitsPerMeter);
    row[ROLLS_REGISTER.note] = WarehouseSheetClient.safe(dto.note ?? '');
    row[ROLLS_REGISTER.poNumber] = WarehouseSheetClient.safe(poNumber);

    await this.sheet.append(ROLLS_REGISTER_TAB, row);

    await this.logEvent(p, {
      action: 'Receive', reference: rollId, txId: dto.txId,
      detail: `${entry.name} ${ctn} ${Math.round(meters * 100) / 100}m`,
    });
    void this.refreshReadingTabs();

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.receive',
      entityType: 'warehouse_roll', entityId: rollId,
      payload: { code: entry.code, ctn, meters, poNumber },
    });

    return { ok: true, rollId, rollName: entry.name };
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
    /* One roll at a time, kept for the "+ Add to plan" button on a single
       row. The whole-plan save below is the one that carries the ordering. */
    const roll = await this.mustFind(dto.rollId);
    this.assertCanMoveTo(roll, 'Planned');

    const at = roll.rowNumber;
    await this.sheet.write(ROLLS_REGISTER_TAB, `I${at}:K${at}`, [[
      WarehouseSheetClient.safe(dto.priority ?? ''),
      dto.plannedDate ? sheetDate(DateTime.fromISO(dto.plannedDate, { zone: TZ })) : '',
      WarehouseSheetClient.safe(dto.note ?? ''),
    ]]);
    await this.setStatus(roll, 'Planned');

    await this.logEvent(p, {
      action: 'Plan', reference: roll.rollId,
      detail: `${roll.rollName} added to the plan`
        + (dto.priority ? ` at #${dto.priority}` : ''),
    });
    void this.refreshReadingTabs();

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.plan',
      entityType: 'warehouse_roll', entityId: roll.rollId,
      payload: { priority: dto.priority ?? null },
    });

    return { ok: true };
  }

  /**
   * Save the whole plan in one call — `rlPlanSave_`.
   *
   * The portal fired one write per row edit, which is wrong in three ways at
   * once. Reordering two rolls was two writes that could half-succeed and
   * leave both at the same priority. "Discard changes / Save plan" had
   * nothing to discard, because every keystroke was already saved. And
   * nothing recorded what had changed, so the History screen's "Plan
   * changes" toggle had no source at all.
   *
   * The list that arrives *is* the plan: anything planned and not in it is
   * taken out, and priorities are renumbered from one down the list, so the
   * numbers can never disagree with the order on screen.
   */
  async savePlan(p: Principal, dto: {
    items: Array<{ rollId: string; plannedDate?: string; note?: string }>;
    txId?: string;
  }): Promise<SavePlanResult> {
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

    const all = await this.rolls();
    const byId = new Map(all.map((r) => [r.rollId.toLowerCase(), r]));

    /* Check every row before writing any of them: a plan that half-applies
       is harder to put right than one that was refused. */
    for (const i of items) {
      const roll = byId.get(String(i.rollId).trim().toLowerCase());
      if (!roll) throw new NotFoundException(`${i.rollId} is not in the register.`);
      if (roll.status !== 'In stock' && roll.status !== 'Planned') {
        throw new BadRequestException(
          `${roll.rollId} is ${roll.status} and cannot be planned.`);
      }
    }

    const changes: any[][] = [];
    const now = DateTime.utc().toFormat('yyyy-LL-dd HH:mm:ss');
    const note = (change: string, roll: Roll, before: string, after: string) =>
      changes.push([
        now, p.email ?? '', who(p), roll.rollId, change,
        WarehouseSheetClient.safe(before || '—'),
        WarehouseSheetClient.safe(after || '—'),
        dto.txId ?? '',
      ]);

    /* In the plan: write its place, date and note. */
    for (let n = 0; n < items.length; n++) {
      const i = items[n];
      const roll = byId.get(String(i.rollId).trim().toLowerCase())!;
      const priority = String(n + 1);
      const date = i.plannedDate
        ? sheetDate(DateTime.fromISO(i.plannedDate, { zone: TZ })) : '';
      const planNote = String(i.note ?? '').trim();

      if (roll.status === 'In stock') note('Added to plan', roll, '', `#${priority}`);
      else {
        if (roll.planPriority !== priority) {
          note('Priority', roll, `#${roll.planPriority}`, `#${priority}`);
        }
        if (String(roll.plannedDate ?? '') !== date) {
          note('Planned date', roll, String(roll.plannedDate ?? ''), date);
        }
        if (roll.planNote !== planNote) note('Note', roll, roll.planNote, planNote);
      }

      const at = roll.rowNumber;
      await this.sheet.write(ROLLS_REGISTER_TAB, `H${at}:K${at}`, [[
        'Planned', priority, date, WarehouseSheetClient.safe(planNote),
      ]]);
    }

    /* Planned, and no longer in the list: back to stock. */
    for (const roll of all) {
      if (roll.status !== 'Planned') continue;
      if (seen.has(roll.rollId.toLowerCase())) continue;
      note('Removed from plan', roll, `#${roll.planPriority}`, '');
      const at = roll.rowNumber;
      await this.sheet.write(ROLLS_REGISTER_TAB, `H${at}:K${at}`, [[
        'In stock', '', '', '',
      ]]);
    }

    if (changes.length) {
      try {
        for (const row of changes) {
          await this.sheet.append(ROLLS_PLAN_LOG_TAB, row);
        }
      } catch (e) {
        this.log.warn(`Plan changes not logged: ${e}`);
      }
    }

    await this.logEvent(p, {
      action: 'Plan', txId: dto.txId,
      detail: `${changes.length} change${changes.length === 1 ? '' : 's'}, `
        + `${items.length} roll${items.length === 1 ? '' : 's'} in the plan`,
    });
    void this.refreshReadingTabs();

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.savePlan',
      entityType: 'warehouse_plan', entityId: String(items.length),
      payload: { changes: changes.length, rolls: items.length },
    });

    return {
      ok: true, duplicate: false,
      changes: changes.length, rolls: items.length,
    };
  }

  /** What the plan has recorded about itself. */
  async planLog(limit = 300) {
    const rows = await this.sheet.read(ROLLS_PLAN_LOG_TAB).catch(() => []);
    const out: any[] = [];
    for (let i = rows.length - 1; i >= 1 && out.length < limit; i--) {
      const r = rows[i] ?? [];
      if (!String(r[3] ?? '').trim()) continue;
      out.push({
        at: r[0] ?? '', byEmail: String(r[1] ?? ''), by: String(r[2] ?? ''),
        rollId: String(r[3] ?? ''), change: String(r[4] ?? ''),
        before: String(r[5] ?? ''), after: String(r[6] ?? ''),
      });
    }
    return out;
  }

  /** The rolls log itself, newest first. */
  async events(q?: string, limit = 300) {
    const rows = await this.sheet.read(ROLLS_EVENTS_TAB).catch(() => []);
    const needle = String(q ?? '').trim().toLowerCase();
    const out: any[] = [];
    for (let i = rows.length - 1; i >= 1 && out.length < limit; i--) {
      const r = rows[i] ?? [];
      if (!String(r[ROLLS_EVENTS.action] ?? '').trim()) continue;
      if (needle && !r.join(' ').toLowerCase().includes(needle)) continue;
      out.push({
        at: r[ROLLS_EVENTS.at] ?? '',
        action: String(r[ROLLS_EVENTS.action] ?? ''),
        byEmail: String(r[ROLLS_EVENTS.byEmail] ?? ''),
        by: String(r[ROLLS_EVENTS.byName] ?? ''),
        reference: String(r[ROLLS_EVENTS.reference] ?? ''),
        detail: String(r[ROLLS_EVENTS.detail] ?? ''),
      });
    }
    return out;
  }

  /**
   * Send rolls to the workshop as one job order.
   *
   * Several rolls at once, because that is how fabric is cut — and the job
   * order is what everything afterwards is reported against.
   */
  async issue(p: Principal, dto: {
    rollIds: string[]; note?: string; txId?: string;
  }) {
    if (await this.alreadyDone(dto.txId)) return { ok: true, duplicate: true } as any;

    /*
     * The warehouse hands rolls over; it does not open a job order.
     *
     * One paper, one serial (W.R 002), several rolls — and no operation
     * number on it, because the workshop assigns J.O 001 when it picks a
     * roll up. That is the Apps Script's own note on `rlIssue_`, and the
     * portal had the warehouse typing a job order for work it does not do.
     */
    const ids = (dto.rollIds ?? []).map((s) => String(s).trim()).filter(Boolean);
    if (!ids.length) throw new BadRequestException('Choose at least one roll.');
    /* One lorry, one paper. Thirty is the Apps Script's own ceiling. */
    if (ids.length > 30) {
      throw new BadRequestException('Thirty rolls at most on one paper.');
    }

    const all = await this.rolls();
    const chosen: Roll[] = [];
    for (const id of ids) {
      const roll = all.find((r) => r.rollId.toLowerCase() === id.toLowerCase());
      if (!roll) throw new NotFoundException(`${id} is not in the register.`);
      this.assertCanMoveTo(roll, 'Handed over');
      chosen.push(roll);
    }

    for (const roll of chosen) await this.setStatus(roll, 'Handed over');

    /*
     * Close the gaps the handover left in the plan.
     *
     * `rlIssue_` renumbers what is still planned from one. Without it the
     * plan reads 1, 4, 7 after three handovers, and the next person to
     * reorder it is working against numbers that no longer mean position —
     * which is how two rolls end up sharing one.
     */
    const stillPlanned = (await this.rolls())
      .filter((r) => r.status === 'Planned')
      .sort((x, y) =>
        (Number(x.planPriority) || 9e9) - (Number(y.planPriority) || 9e9));

    for (let i = 0; i < stillPlanned.length; i++) {
      const want = String(i + 1);
      if (stillPlanned[i].planPriority === want) continue;
      const at = stillPlanned[i].rowNumber;
      await this.sheet.write(ROLLS_REGISTER_TAB, `I${at}:I${at}`, [[want]]);
    }

    /*
     * The paper, and its serial.
     *
     * The button says "Approve & open the handover paper" and there was no
     * paper: the rolls changed status and that was all. A handover is signed
     * by the warehouse and the workshop, so it needs one fixed number both
     * copies carry — which is what `W.R 001` is, and what the documents
     * register exists to hand out.
     *
     * If the register cannot be written the handover still stands: the rolls
     * have physically left. Better a handover with no serial than fabric at
     * the workshop that the register thinks is on the shelf.
     */
    const units = chosen.reduce((n, r) => n + (Number(r.expectedUnits) || 0), 0);
    let serial: string | null = null;
    try {
      serial = await this.nextHandoverSerial();
      const now = DateTime.utc().toFormat('yyyy-LL-dd HH:mm:ss');
      const name = WarehouseSheetClient.safe(who(p));
      const doc = new Array(DOCS_REGISTER.lastPrintedAt + 1).fill('');
      doc[DOCS_REGISTER.serial] = serial;
      doc[DOCS_REGISTER.document] = 'Handover';
      /* The rolls, not a job order: at handover there is no job order yet —
         the workshop assigns one when it picks a roll up. */
      doc[DOCS_REGISTER.operation] =
        WarehouseSheetClient.safe(chosen.map((r) => r.rollId).join(', '));
      doc[DOCS_REGISTER.units] = units;
      doc[DOCS_REGISTER.firstPrintedBy] = name;
      doc[DOCS_REGISTER.firstPrintedAt] = now;
      /* Nought, not one: the paper exists, nobody has printed it yet. */
      doc[DOCS_REGISTER.timesPrinted] = 0;
      doc[DOCS_REGISTER.lastPrintedBy] = name;
      doc[DOCS_REGISTER.lastPrintedAt] = now;
      await this.sheet.append(DOCS_REGISTER_TAB, doc);
    } catch (e) {
      this.log.warn(`Handover serial could not be reserved: ${e}`);
      serial = null;
    }

    await this.logEvent(p, {
      action: 'Handover', reference: serial ?? '', txId: dto.txId,
      detail: `${chosen.map((r) => r.rollId).join(', ')} · `
        + `${chosen.length} roll${chosen.length === 1 ? '' : 's'} · `
        + `${units} units expected`
        + (dto.note ? ` · ${dto.note}` : ''),
    });
    void this.refreshReadingTabs();

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.issue',
      entityType: 'warehouse_roll', entityId: chosen.map((r) => r.rollId).join(', '),
      payload: { rolls: chosen.length, units, serial, note: dto.note ?? '' },
    });

    return { ok: true, rolls: chosen.length, units, serial };
  }

  /**
   * The workshop picks up one roll and opens a job order on it.
   *
   * The number and the expected pieces are both worked out rather than
   * typed: `J.O 001` is the next in the series, and the pieces are the
   * roll's metres times what a metre yields. Asking the workshop for either
   * invites a guess, and both are checked against later.
   */
  async startJobOrder(p: Principal, dto: { rollId: string; note?: string }) {
    const roll = await this.mustFind(dto.rollId);
    /* The sheet's word. A roll the workshop has picked up is `At workshop`
       in column H — there is no `Issued` state and never was. */
    this.assertCanMoveTo(roll, 'At workshop');

    /*
     * `unitsPerMeter` read from the settings tab, not from the costing
     * service.
     *
     * Costing already injects this service to price a job order, so taking
     * it as a dependency here would be a cycle Nest refuses at boot. The
     * constant is one cell, and both read it from the same place.
     */
    const [jobs, settings] = await Promise.all([
      this.jobOrders(), this.planSettings(),
    ]);

    /* The next in the series, by the highest number already used. */
    let highest = 0;
    for (const j of jobs) {
      const m = /^J\.O\s*(\d+)$/i.exec(j.operationOrder.trim());
      if (m) highest = Math.max(highest, Number(m[1]));
    }
    const next = String(highest + 1);
    const oo = `J.O ${next.padStart(Math.max(3, next.length), '0')}`;

    const metres = Number(roll.meters) || 0;
    const expected = Math.round(metres * (settings.unitsPerMeter || 0));

    const row = new Array(ROLLS_WORKSHOP.flag + 1).fill('');
    row[ROLLS_WORKSHOP.operationOrder] = WarehouseSheetClient.safe(oo);
    row[ROLLS_WORKSHOP.issued] = sheetDate(DateTime.now().setZone(TZ));
    row[ROLLS_WORKSHOP.issuedBy] = WarehouseSheetClient.safe(who(p));
    row[ROLLS_WORKSHOP.rolls] = 1;
    row[ROLLS_WORKSHOP.meters] = Math.round(metres * 100) / 100;
    row[ROLLS_WORKSHOP.expectedUnits] = expected;
    row[ROLLS_WORKSHOP.status] = 'At workshop';
    row[ROLLS_WORKSHOP.note] = WarehouseSheetClient.safe(dto.note ?? '');
    row[ROLLS_WORKSHOP.rollIds] = WarehouseSheetClient.safe(roll.rollId);

    await this.sheet.append(ROLLS_WORKSHOP_TAB, row);

    /* The roll carries its job order and what is expected off it, so the
       register alone answers "where is this roll and what for". */
    const at = roll.rowNumber;
    await this.sheet.write(ROLLS_REGISTER_TAB, `L${at}:N${at}`, [[
      WarehouseSheetClient.safe(oo),
      sheetDate(DateTime.now().setZone(TZ)),
      expected,
    ]]);
    await this.setStatus(roll, 'At workshop');

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.start',
      entityType: 'warehouse_job_order', entityId: oo,
      payload: { rollId: roll.rollId, metres, expected },
    });

    return { ok: true, operationOrder: oo, expectedUnits: expected };
  }

  /**
   * The workshop reports what it produced.
   *
   * Reported in batches, because production finishes in batches. The
   * arithmetic is the Apps Script's and it is strict for good reason: a batch
   * whose grades do not add up to its total cannot be reconciled against the
   * fabric that went in, and nobody will notice until the fabric is gone.
   */
  /**
   * How the rolls cycle has been performing over a period.
   *
   * Counted from the job orders rather than kept as running totals: a
   * stored figure drifts from the rows it came from, and the rows are the
   * thing anybody will check it against.
   *
   * The period filters on when a job order was issued, not when it closed —
   * "the last ninety days" means fabric that went out in them, and a job
   * order opened in August and finished in November belongs to August.
   */
  async performance(from: string, to: string) {
    const [jobs, rolls, settings] = await Promise.all([
      this.jobOrders(), this.rolls(), this.planSettings(),
    ]);

    const start = Date.parse(from);
    const end = Date.parse(to) + 86_400_000;
    /* The one date reader the module shares, so a shape it understands
       here is a shape it understands on every other screen. */
    const at = (when: unknown) => parseSheetDate(when)?.toMillis() ?? null;
    const within = (when: unknown) => {
      const t = at(when);
      return t !== null && t >= start && t < end;
    };

    const n = (v: unknown) => Number(v) || 0;
    const period = jobs.filter((j) => within(j.issued));
    const completed = period.filter(
      (j) => j.status === 'Closed' || j.status === 'Delivered');
    const live = period.filter((j) => j.status === 'At workshop');

    const expected = period.reduce((t, j) => t + n(j.expectedUnits), 0);
    const good = period.reduce((t, j) => t + n(j.gradeA), 0);
    const seconds = period.reduce((t, j) => t + n(j.gradeB), 0);
    /* Grade C had no column in the map, so every C piece counted as
       missing fabric rather than as a piece that came back. */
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
    const overdueAfter = 14;
    const now = Date.now();
    const overdue = live.filter((j) => {
      const t = at(j.issued);
      return t !== null && (now - t) / 86_400_000 > overdueAfter;
    });

    /* Fabric that has been sitting in the register a month or more. */
    const oldRolls = rolls.filter((r) => {
      if (r.status !== 'In stock' && r.status !== 'Planned') return false;
      const t = at(r.received);
      return t !== null && (now - t) / 86_400_000 > 30;
    });

    const inStockMetres = rolls
      .filter((r) => r.status === 'In stock' || r.status === 'Planned')
      .reduce((t, r) => t + n(r.meters), 0);

    const pct = (part: number, whole: number) =>
      whole ? Math.round((part / whole) * 1000) / 10 : 0;

    return {
      from, to,
      jobOrders: { total: period.length, completed: completed.length, live: live.length },
      rollsReceived: {
        count: rolls.filter((r) => within(r.received)).length,
        metres: Math.round(
          rolls.filter((r) => within(r.received))
            .reduce((t, r) => t + n(r.meters), 0) * 10) / 10,
      },
      pieces: { expected, good, seconds, thirds, received, waste },
      /* Good against everything that came back — the headline figure. */
      goodPct: pct(good, received),
      wastePct: pct(waste, received + waste),
      variance: received - expected,
      variancePct: pct(received - expected, expected),
      /* Pieces a metre actually produced, against what the constant says
         it should. A yield below standard is fabric being wasted in the
         cutting rather than in the sewing. */
      yieldPerMetre: metres ? Math.round((received / metres) * 100) / 100 : 0,
      standardYield: settings.unitsPerMeter,
      cycleDays,
      overdue: overdue.length,
      stockAge: oldRolls.length,
      fabricInStock: { metres: Math.round(inStockMetres * 10) / 10,
                       rolls: rolls.filter(
                         (r) => r.status === 'In stock' || r.status === 'Planned').length },
    };
  }

  async report(p: Principal, dto: {
    operationOrder: string;
    total: number; gradeA: number; gradeB: number; gradeC: number;
    global?: number; note?: string;
    /**
     * Correct a patch already reported, instead of adding a new one.
     *
     * `rlReport_` rewrites the row when a batch number is given, and only a
     * manager may. The portal could only append, so a typo in the
     * workshop's figures became a second patch and the job order read as
     * having produced twice — with the wrong figures still in its totals.
     */
    batch?: number;
    /**
     * This is the last of them — nothing more is coming.
     *
     * `rlReport_` takes `fin` from the caller, and the stages cycle works
     * it out: cutting finished and no other lot still short of the
     * warehouse. On a normal run that means nobody has to press "Close
     * rolls" at all — the workshop sending its last lot says it.
     */
    fullyDelivered?: boolean;
  }, canManage = false) {
    const job = await this.mustFindJob(dto.operationOrder);
    if (job.status !== 'At workshop') {
      throw new BadRequestException(
        `${job.operationOrder} is ${job.status} — no more batches can be reported.`);
    }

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

    const existing = await this.batches(job.operationOrder);
    if (existing.some((x) => x.fullyDelivered)) {
      throw new BadRequestException(
        `${job.operationOrder} was already marked fully delivered.`);
    }

    const editing = Number(dto.batch) || 0;
    let batch = editing;
    let at = 0;

    if (editing) {
      if (!canManage) {
        throw new BadRequestException(
          'A reported patch can only be changed by a manager.');
      }
      const target = existing.find((x) => x.batch === editing);
      if (!target) throw new NotFoundException(`Patch ${editing} is not there.`);
      if (target.status !== 'Reported') {
        throw new BadRequestException(
          `Patch ${editing} was already received and cannot be changed.`);
      }
      at = target.rowNumber;
    } else {
      batch = existing.reduce((m, x) => Math.max(m, x.batch), 0) + 1;
    }

    const row = new Array(ROLLS_BATCHES.fullyDelivered + 1).fill('');
    row[ROLLS_BATCHES.operationOrder] = WarehouseSheetClient.safe(job.operationOrder);
    row[ROLLS_BATCHES.batch] = batch;
    row[ROLLS_BATCHES.reportedAt] = sheetDate(DateTime.now().setZone(TZ));
    row[ROLLS_BATCHES.reportedBy] = WarehouseSheetClient.safe(who(p));
    row[ROLLS_BATCHES.workshopTotal] = total;
    row[ROLLS_BATCHES.workshopA] = a;
    row[ROLLS_BATCHES.workshopB] = b;
    row[ROLLS_BATCHES.workshopC] = c;
    row[ROLLS_BATCHES.workshopGlobal] = global;
    row[ROLLS_BATCHES.workshopNote] = WarehouseSheetClient.safe(dto.note ?? '');
    row[ROLLS_BATCHES.status] = 'Reported';
    /* The workshop saying this is the last of it. Set here when the stages
       cycle works it out, and by `finishJobOrder` when somebody says so by
       hand — the second is a fallback for a run that did not go through
       the benches. */
    row[ROLLS_BATCHES.fullyDelivered] = dto.fullyDelivered ? 1 : '';

    if (at) {
      const lastCol = String.fromCharCode(65 + ROLLS_BATCHES.fullyDelivered);
      await this.sheet.write(
        ROLLS_BATCHES_TAB, `A${at}:${lastCol}${at}`, [row]);
    } else {
      await this.sheet.append(ROLLS_BATCHES_TAB, row);
    }

    /* The job order's own totals follow the correction, or they keep
       counting the figures that were just replaced. */
    await this.resumJob(job.operationOrder);

    await this.logEvent(p, {
      action: editing ? 'Workshop report (edited)' : 'Workshop report',
      reference: `${job.operationOrder} #${batch}`,
      detail: `${total} pieces · A ${a} · B ${b} · C ${c}`
        + (global ? ` · ${global} global` : '')
        + (dto.fullyDelivered ? ' · last patch' : ''),
    });

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.report',
      entityType: 'warehouse_job_order', entityId: job.operationOrder,
      payload: { batch, total, a, b, c, global, last: !!dto.fullyDelivered },
    });

    return { ok: true, batch, last: !!dto.fullyDelivered };
  }

  /**
   * The warehouse receives a reported batch.
   *
   * What it counts can differ from what the workshop said, and both numbers
   * are kept. The difference is not an error to be resolved into one figure —
   * it is the thing anybody reviewing this wants to see.
   */
  async receiveBatch(p: Principal, dto: {
    operationOrder: string; batch: number;
    gradeA: number; gradeB: number; gradeC: number;
    global?: number; note?: string; fullyDelivered?: boolean;
    /** Which item these pieces are. The sheet books stock by item name. */
    item?: string;
    /** The caller's own key, so a retry books the stock once. */
    opId?: string;
  }, canManage = false) {
    const job = await this.mustFindJob(dto.operationOrder);
    const batches = await this.batches(dto.operationOrder);
    const row = batches.find((x) => x.batch === Number(dto.batch));
    if (!row) throw new NotFoundException('That batch is not there.');
    if (row.status !== 'Reported') {
      throw new BadRequestException(
        `Batch ${row.batch} is already ${row.status.toLowerCase()}.`);
    }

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

    /*
     * The note has to begin with the job order number.
     *
     * It travels onto the stock movement, and a movement whose note does not
     * name the order it came from cannot be traced back to this paper. The
     * Apps Script enforces the same thing in `rlDeliver_`.
     */
    const note = String(dto.note ?? '').trim();
    if (!note.toLowerCase().startsWith(job.operationOrder.toLowerCase())) {
      throw new BadRequestException(
        `The note must start with the job order number, ${job.operationOrder}.`);
    }

    /*
     * More than the order has left to give.
     *
     * Two rolls getting mixed up on the counter is the mistake this catches,
     * and counting it in is far more expensive than refusing it: the stock
     * goes up by pieces that do not exist and the variance on some other job
     * order goes down to match. A manager can still approve the exception,
     * because occasionally the count is right and the expectation was wrong.
     */
    const already = batches
      .filter((x) => x.status === 'Received')
      .reduce((n, x) => n + x.received.a + x.received.b + x.received.c, 0);
    const left = job.expectedUnits - already;
    if (total > left && !canManage) {
      throw new BadRequestException(
        `Over by ${total - left} piece${total - left === 1 ? '' : 's'}: `
        + `${job.operationOrder} should produce ${job.expectedUnits} and `
        + `${already} were already received, so only ${Math.max(0, left)} `
        + 'are left. Check the count — two rolls may be mixed. '
        + 'A supply chain manager can approve an exception.');
    }

    /*
     * Stock first, the batch row second.
     *
     * If the posting fails — an item that is not in the sheet, a warehouse
     * the validation refuses — nothing has been written and the patch is
     * still waiting to be counted. The other order books the receipt and
     * then loses the stock, which is the state nobody can see from any
     * screen: the batch reads Received and the pieces are not there.
     */
    const posted = await this.postWorkshopStock(p, {
      job, batch: row.batch, item: dto.item, note,
      a, b, c, global, opId: dto.opId,
    }, canManage);

    const at = row.rowNumber;
    await this.sheet.write(ROLLS_BATCHES_TAB, `K${at}:Q${at}`, [[
      sheetDate(DateTime.now().setZone(TZ)),
      WarehouseSheetClient.safe(who(p)),
      a, b, c,
      WarehouseSheetClient.safe(note),
      /* The Apps Script's own flag text, so the sheet reads the same
         whichever system wrote the row. */
      a !== row.workshop.a || b !== row.workshop.b || c !== row.workshop.c
        ? `Differs from workshop (A ${row.workshop.a} / B ${row.workshop.b}`
          + ` / C ${row.workshop.c})`
        : 'Matches workshop',
    ]]);
    await this.sheet.write(ROLLS_BATCHES_TAB, `J${at}:J${at}`, [['Received']]);
    await this.sheet.write(ROLLS_BATCHES_TAB, `S${at}:T${at}`, [[
      global, dto.fullyDelivered ? 1 : '',
    ]]);

    /* The job order's own totals, so Reconciliation does not have to add up
       the batches every time it draws. */
    await this.resumJob(job.operationOrder);

    await this.logEvent(p, {
      action: 'Receive patch', reference: `${job.operationOrder} #${row.batch}`,
      txId: dto.opId,
      detail: `A ${a} · B ${b} · C ${c} · stock posted: ${posted.item} ${total} `
        + `into ${WORKSHOP_RECEIVING_WAREHOUSE} → A ${a - global} WH-02/Local `
        + `+ ${global} WH-02/Global, B ${b} WH-04/B, C ${c} WH-04/C`,
    });
    void this.refreshReadingTabs();

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.receiveBatch',
      entityType: 'warehouse_job_order', entityId: row.operationOrder,
      payload: {
        batch: row.batch, a, b, c, global, item: posted.item,
        over: total > left ? total - left : 0,
        /* Recorded explicitly: a quiet discrepancy is the one that costs
           somebody a day reconciling later. */
        workshopSaid: row.workshop, difference: {
          a: a - row.workshop.a, b: b - row.workshop.b, c: c - row.workshop.c,
        },
      },
    });

    return {
      ok: true,
      item: posted.item,
      movements: posted.movements,
      difference: {
        a: a - row.workshop.a, b: b - row.workshop.b, c: c - row.workshop.c,
      },
    };
  }

  /**
   * Book a workshop receipt into the inventory ledger.
   *
   * This is `rlPostStock_`, and without it receiving was cosmetic: the batch
   * went to Received, the paper printed, the job order closed, and not one
   * piece ever reached the stock the business sells from. Every figure that
   * reads the ledger — the dashboard, sellable stock, the run-out forecast —
   * was short by everything the workshop had ever made.
   *
   * One Receiving into WH-03 for the total, then a Transfer out of it per
   * grade. The staging step is what makes the paper checkable: the total that
   * went in is one movement, and where the grades went afterwards is four
   * more that add up to it.
   */
  private async postWorkshopStock(p: Principal, v: {
    job: JobOrder; batch: number; item?: string; note: string;
    a: number; b: number; c: number; global: number; opId?: string;
  }, canManage: boolean) {
    const item = String(v.item ?? '').trim();
    if (!item) {
      /* The Apps Script asks the same question and for the same reason: a
         roll is named for its fabric and stock is counted by item, and the
         two are not the same word. */
      throw new BadRequestException(
        'Pick the item these pieces belong to. A roll\u2019s name is the '
        + 'fabric; stock is counted by item.');
    }

    const total = v.a + v.b + v.c;
    const localA = v.a - v.global;
    const D = WORKSHOP_GRADE_DESTINATIONS;

    /*
     * One key per leg, derived from the job order and batch.
     *
     * The five postings are not one transaction — each is its own row in the
     * ledger — so a retry after a half-finished run has to skip the legs that
     * already went in rather than double them. Deriving the key from the
     * patch rather than taking it from the browser means a retry from a
     * different tab is still the same key.
     */
    const key = (leg: string) =>
      `${v.opId || `${v.job.operationOrder}-${v.batch}`}:${leg}`
        .replace(/[^0-9a-zA-Z:.-]/g, '-');

    const common = {
      patch: v.job.operationOrder.slice(0, 20),
      notes: v.note,
      lines: [{ item, quantity: 0 }],
    };

    const legs: Array<{ leg: string; dto: any }> = [
      {
        leg: 'in',
        dto: {
          ...common, type: 'RECEIVING',
          warehouse: WORKSHOP_RECEIVING_WAREHOUSE, location: '',
          /* Keeps this out of the supplier receiving warehouse and off the
             supplier serial counter — see the patch note for the one
             change this needs in the transactions service. */
          intoWarehouse: WORKSHOP_RECEIVING_WAREHOUSE,
          lines: [{ item, quantity: total }],
        },
      },
    ];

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
      await this.txs.post(p, { ...dto, opId: key(leg) }, canManage);
      movements.push(leg);
    }

    this.log.log(
      `${v.job.operationOrder} #${v.batch}: ${total} ${item} into `
      + `${WORKSHOP_RECEIVING_WAREHOUSE}, then A ${localA} local / `
      + `${v.global} global, B ${v.b}, C ${v.c}`);

    return { item, movements };
  }

  /**
   * Re-total a job order from its batches.
   *
   * `rlSumWs_` does this after every report and every receipt, so the
   * workshop's columns and the warehouse's columns on `Rolls Workshop` always
   * agree with the batches underneath them. Nothing here recomputed them, so
   * those columns held whatever was last written by the Apps Script.
   */
  private async resumJob(operationOrder: string) {
    const job = await this.mustFindJob(operationOrder);
    const batches = await this.batches(operationOrder);
    const got = batches.filter((x) => x.status === 'Received');
    const sum = (pick: (x: any) => number, from = batches) =>
      from.reduce((n, x) => n + (pick(x) || 0), 0);

    const at = job.rowNumber;
    /* Received A / B, columns G and H. */
    await this.sheet.write(ROLLS_WORKSHOP_TAB, `G${at}:H${at}`, [[
      got.length ? sum((x) => x.received.a, got) : '',
      got.length ? sum((x) => x.received.b, got) : '',
    ]]);
    /* What the workshop reported, S through U, and its grade C at Y;
       received grade C at Z. */
    await this.sheet.write(ROLLS_WORKSHOP_TAB, `S${at}:U${at}`, [[
      sum((x) => x.workshop.total),
      sum((x) => x.workshop.a),
      sum((x) => x.workshop.b),
    ]]);
    await this.sheet.write(ROLLS_WORKSHOP_TAB, `Y${at}:Z${at}`, [[
      sum((x) => x.workshop.c),
      got.length ? sum((x) => x.received.c, got) : '',
    ]]);
  }

  /**
   * Close a job order.
   *
   * Only once every batch has been received: closing with a batch still
   * outstanding loses whatever the workshop is holding, and the register has
   * no way to show it again.
   */
  async close(p: Principal, operationOrder: string, note?: string) {
    const job = await this.mustFindJob(operationOrder);
    if (job.status !== 'Delivered') {
      throw new BadRequestException(
        `${job.operationOrder} is ${job.status}. Only a delivered job order `
        + 'can be closed — complete it first.');
    }

    await this.sheet.write(
      ROLLS_WORKSHOP_TAB, `O${job.rowNumber}:O${job.rowNumber}`, [['Closed']]);

    for (const roll of await this.rolls({ operationOrder: job.operationOrder })) {
      await this.setStatus(roll, 'Closed');
    }

    await this.logEvent(p, {
      action: 'Close', reference: job.operationOrder,
      detail: 'Reviewed and closed',
    });
    void this.refreshReadingTabs();

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.close',
      entityType: 'warehouse_job_order', entityId: job.operationOrder,
      payload: { note: note ?? '' },
    });

    return { ok: true };
  }

  /**
   * The warehouse completes a job order: everything is in, reconcile it.
   *
   * This step did not exist. `close()` did both halves of the Apps Script at
   * once and skipped the arithmetic in the middle, so no job order was ever
   * `Delivered`, the variance left the waste out, and column R — the sheet's
   * own verdict on how the order went — was never written. Reconciliation's
   * `Delivered` chip read nought on live data for exactly that reason.
   *
   * Two steps rather than one because they are two decisions. The warehouse
   * says the pieces are all in; a manager says the numbers are acceptable.
   * Collapsing them means nobody ever reviews a shortage.
   */
  async complete(p: Principal, operationOrder: string, note?: string) {
    const job = await this.mustFindJob(operationOrder);
    if (job.status !== 'At workshop') {
      throw new BadRequestException(
        `${job.operationOrder} is already ${job.status}.`);
    }

    const batches = await this.batches(job.operationOrder);
    assertReadyToComplete(batches, job.operationOrder);

    const got = batches.filter((x) => x.status === 'Received');
    const a = got.reduce((n, x) => n + x.received.a, 0);
    const b = got.reduce((n, x) => n + x.received.b, 0);
    const c = got.reduce((n, x) => n + x.received.c, 0);

    const settings = await this.reconcileSettings();
    const rc = reconcile({
      expected: job.expectedUnits, a, b, c,
      fabricationWaste: job.fabricationWaste,
      materialWaste: job.materialWaste,
      dryClean: job.dryClean,
    }, settings);

    const said = {
      a: got.reduce((n, x) => n + x.workshop.a, 0),
      b: got.reduce((n, x) => n + x.workshop.b, 0),
      c: got.reduce((n, x) => n + x.workshop.c, 0),
    };
    const flag = completionFlag(rc, batches.length, { a, b, c }, said);

    const at = job.rowNumber;
    await this.sheet.write(ROLLS_WORKSHOP_TAB, `L${at}:P${at}`, [[
      sheetDate(DateTime.now().setZone(TZ)),
      WarehouseSheetClient.safe(who(p)),
      rc.variance,
      'Delivered',
      WarehouseSheetClient.safe(note ?? job.note),
    ]]);
    await this.sheet.write(
      ROLLS_WORKSHOP_TAB, `R${at}:R${at}`, [[WarehouseSheetClient.safe(flag)]]);

    for (const roll of await this.rolls({ operationOrder: job.operationOrder })) {
      await this.setStatus(roll, 'Delivered');
    }

    await this.logEvent(p, {
      action: 'Close (warehouse)', reference: job.operationOrder,
      detail: completionDetail({ a, b, c }, job.expectedUnits, rc, flag),
    });
    void this.refreshReadingTabs();

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.complete',
      entityType: 'warehouse_job_order', entityId: job.operationOrder,
      payload: {
        a, b, c, expected: job.expectedUnits,
        variance: rc.variance, deficitPct: rc.deficitPct,
        wastePct: rc.wastePct, flag,
      },
    });

    return {
      ok: true, variance: rc.variance,
      deficitPct: rc.deficitPct, wastePct: rc.wastePct, flag,
    };
  }

  /**
   * The workshop says a job order is finished — no more patches are coming.
   *
   * `rlFinish_`. The column existed and nothing could set it, so the guard in
   * `complete()` above could never fire: the warehouse had no way to know
   * whether the workshop was done.
   */
  async finishJobOrder(p: Principal, operationOrder: string) {
    const job = await this.mustFindJob(operationOrder);
    if (job.status !== 'At workshop') {
      throw new BadRequestException(
        `${job.operationOrder} is already ${job.status}.`);
    }

    const batches = await this.batches(job.operationOrder);
    if (!batches.length) {
      throw new BadRequestException(
        'Record the quantity first, then close the job order.');
    }
    if (batches.some((x) => x.fullyDelivered)) {
      throw new BadRequestException(
        `${job.operationOrder} is already marked as closed.`);
    }

    /* The flag goes on the last patch, as the Apps Script has it — it is a
       statement about the run, and the last patch is where the run ends. */
    const last = batches.reduce((p2, x) => (x.batch > p2.batch ? x : p2), batches[0]);
    await this.sheet.write(
      ROLLS_BATCHES_TAB, `T${last.rowNumber}:T${last.rowNumber}`, [[1]]);

    await this.logEvent(p, {
      action: 'Job order closed (workshop)', reference: job.operationOrder,
      detail: `${batches.length} patch${batches.length === 1 ? '' : 'es'}`,
    });

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.finish',
      entityType: 'warehouse_job_order', entityId: job.operationOrder,
      payload: { patches: batches.length, lastBatch: last.batch },
    });

    return { ok: true, patches: batches.length };
  }

  /** The thresholds the verdict is measured against. */
  private async reconcileSettings() {
    const rows = await this.sheet.read(SETTINGS_TAB).catch(() => []);
    const out = { shortagePct: 5, checkPct: 2, wastePct: 5 };
    for (let i = 1; i < rows.length; i++) {
      const key = String(rows[i]?.[0] ?? '').trim();
      const n = Number(rows[i]?.[1]);
      if (key in out && Number.isFinite(n) && n > 0) (out as any)[key] = n;
    }
    return out;
  }


  /**
   * Expected against delivered, per job order — `rlExpected_`.
   *
   * Read-only, and its own route because it is the cross-check: whoever is
   * counting pieces onto a shelf can ask what the job order was supposed to
   * produce without loading the whole register to find out.
   */
  async expectedByJob(which: string[] = []) {
    const want = new Set(which.map((w) => w.trim().toLowerCase()).filter(Boolean));
    const [jobs, batches] = await Promise.all([
      this.jobOrders(), this.allBatches(),
    ]);

    const out: Record<string, any> = {};
    for (const j of jobs) {
      if (want.size && !want.has(j.operationOrder.toLowerCase())) continue;

      const mine = batches.filter(
        (b) => b.operationOrder.toLowerCase() === j.operationOrder.toLowerCase());
      const done = j.status === 'Delivered' || j.status === 'Closed';
      const reported = mine.reduce((n, b) => n + b.workshop.total, 0);

      out[j.operationOrder] = {
        expected: j.expectedUnits, meters: j.meters, rolls: j.rolls,
        status: j.status, issued: j.issued,
        /* Null rather than zero when the workshop has said nothing: the two
           are different answers and only one of them is a count. */
        report: reported
          ? {
              total: reported,
              a: mine.reduce((n, b) => n + b.workshop.a, 0),
              b: mine.reduce((n, b) => n + b.workshop.b, 0),
              c: mine.reduce((n, b) => n + b.workshop.c, 0),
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

  /**
   * Rename odd job order serials to `J.O ###` — `rlMigrateJo_`.
   *
   * Run once. The real workshop's own `WS####` numbers are left alone
   * forever: they are printed on papers the workshop still holds, and
   * renaming them would orphan every one of them. Anything that is neither
   * `J.O ###` nor `WS####` is something an earlier version wrote, and that
   * is what this puts right.
   *
   * The register, the batches and the documents all carry the serial, so all
   * three are rewritten together — a rename that moves only one of them
   * leaves a job order whose patches belong to a number that no longer
   * exists.
   */
  async migrateJobOrderSerials(p: Principal, dryRun = true) {
    const jobs = await this.jobOrders();
    const keep = (oo: string) =>
      /^J\.O\s*\d+$/i.test(oo.trim()) || /^WS\s*\d+$/i.test(oo.trim());

    const odd = jobs.filter((j) => j.operationOrder && !keep(j.operationOrder));
    if (!odd.length) return { ok: true, renamed: 0, map: {} as Record<string, string> };

    /* Continue the J.O series rather than starting again. */
    let highest = 0;
    for (const j of jobs) {
      const m = /^J\.O\s*(\d+)$/i.exec(j.operationOrder.trim());
      if (m) highest = Math.max(highest, Number(m[1]));
    }

    const digits = (v: string) => Number(String(v).replace(/\D/g, '')) || 0;
    const map: Record<string, string> = {};
    for (const j of [...odd].sort(
      (a, b) => digits(a.operationOrder) - digits(b.operationOrder))) {
      highest += 1;
      map[j.operationOrder] = `J.O ${String(highest).padStart(3, '0')}`;
    }

    if (dryRun) return { ok: true, renamed: 0, dryRun: true, map };

    /* The job orders themselves. */
    for (const j of odd) {
      const to = map[j.operationOrder];
      await this.sheet.write(
        ROLLS_WORKSHOP_TAB, `A${j.rowNumber}:A${j.rowNumber}`,
        [[WarehouseSheetClient.safe(to)]]);
    }

    /* The rolls that point at them. */
    for (const roll of await this.rolls()) {
      const to = map[roll.operationOrder];
      if (!to) continue;
      await this.sheet.write(
        ROLLS_REGISTER_TAB, `L${roll.rowNumber}:L${roll.rowNumber}`,
        [[WarehouseSheetClient.safe(to)]]);
    }

    /* And the patches. */
    for (const b of await this.allBatches()) {
      const to = map[b.operationOrder];
      if (!to) continue;
      await this.sheet.write(
        ROLLS_BATCHES_TAB, `A${b.rowNumber}:A${b.rowNumber}`,
        [[WarehouseSheetClient.safe(to)]]);
    }

    await this.logEvent(p, {
      action: 'Migrate',
      detail: `${odd.length} operation(s) renamed to job orders: `
        + Object.entries(map).map(([a, b]) => `${a}→${b}`).join(', '),
    });
    void this.refreshReadingTabs();

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.rolls.migrate',
      entityType: 'warehouse_job_order', entityId: String(odd.length),
      payload: { map },
    });

    return { ok: true, renamed: odd.length, map };
  }

  /**
   * The serial on a printed paper, and the count of reprints — `rlDocPrint_`.
   *
   * Every document has ONE fixed serial. Printing it again returns the same
   * number and adds one to the count, with who and when. That is the point
   * of the register: a signed paper that exists in four copies, all of them
   * looking official, is a problem — and knowing there are four is the
   * difference between a reprint and a forgery.
   *
   * The portal called `window.print()` and registered nothing, so every
   * reprint of a receiving note was invisible.
   *
   * The serial is derived, never handed out: a receiving paper carries the
   * job order and the patch (`J.O 001/1`), an issue paper the job order.
   * Deriving it means a reprint computes the same number without having to
   * find the row first — the row is only there to count the prints.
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
      const job = await this.mustFindJob(dto.operationOrder ?? '');
      const n = kind === 'Receiving' ? Number(dto.batch) || 0 : 0;
      operation = job.operationOrder;

      if (kind === 'Receiving') {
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

    const rows = await this.sheet.read(DOCS_REGISTER_TAB).catch(() => []);
    let at = 0;
    let row: any[] = [];
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      if (String(r[DOCS_REGISTER.serial] ?? '').trim().toLowerCase()
          === serial.toLowerCase()
          && String(r[DOCS_REGISTER.document] ?? '').trim() === kind) {
        at = i + 1;
        row = r;
        break;
      }
    }

    const now = DateTime.utc().toFormat('yyyy-LL-dd HH:mm:ss');
    const name = WarehouseSheetClient.safe(who(p));

    if (!at) {
      const fresh = new Array(DOCS_REGISTER.lastPrintedAt + 1).fill('');
      fresh[DOCS_REGISTER.serial] = WarehouseSheetClient.safe(serial);
      fresh[DOCS_REGISTER.document] = kind;
      fresh[DOCS_REGISTER.operation] = WarehouseSheetClient.safe(operation);
      fresh[DOCS_REGISTER.patch] = patch;
      fresh[DOCS_REGISTER.units] = units;
      fresh[DOCS_REGISTER.firstPrintedBy] = name;
      fresh[DOCS_REGISTER.firstPrintedAt] = now;
      fresh[DOCS_REGISTER.timesPrinted] = 1;
      fresh[DOCS_REGISTER.lastPrintedBy] = name;
      fresh[DOCS_REGISTER.lastPrintedAt] = now;
      await this.sheet.append(DOCS_REGISTER_TAB, fresh);

      await this.logEvent(p, {
        action: 'Print document', reference: serial,
        detail: `${kind} · ${operation || serial}${patch ? ` #${patch}` : ''}`,
      });

      return { ok: true, serial, prints: 1, first: true };
    }

    const prints = (Number(row[DOCS_REGISTER.timesPrinted]) || 0) + 1;
    await this.sheet.write(
      DOCS_REGISTER_TAB, `H${at}:J${at}`, [[prints, name, now]]);

    await this.logEvent(p, {
      action: 'Print document', reference: serial,
      detail: `${kind} · ${operation || serial}${patch ? ` #${patch}` : ''}`
        + ` · reprint ${prints}`,
    });

    return { ok: true, serial, prints, first: false };
  }

  /** `W.R 001`, `W.R 002` … the warehouse's own handover serial. */
  private async nextHandoverSerial(): Promise<string> {
    const rows = await this.sheet.read(DOCS_REGISTER_TAB).catch(() => []);
    let highest = 0;
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      if (String(r[DOCS_REGISTER.document] ?? '').trim() !== 'Handover') continue;
      const m = /^W\.R\s*(\d+)$/i.exec(
        String(r[DOCS_REGISTER.serial] ?? '').trim());
      if (m) highest = Math.max(highest, Number(m[1]));
    }
    return `W.R ${String(highest + 1).padStart(3, '0')}`;
  }

  /* ------------------------------------------------- the rolls log ---- */

  /**
   * One line in `Rolls Events`.
   *
   * Never allowed to fail a write that has already happened. A log that can
   * roll back the thing it is logging is worse than no log: the roll has
   * physically moved either way, and refusing the request afterwards leaves
   * the sheet and the warehouse floor disagreeing.
   */
  private async logEvent(p: Principal, v: {
    action: string; reference?: string; detail?: string; txId?: string;
  }) {
    try {
      await this.sheet.append(ROLLS_EVENTS_TAB, eventRow({
        action: v.action,
        email: p.email ?? '',
        name: who(p),
        reference: WarehouseSheetClient.safe(v.reference ?? ''),
        detail: WarehouseSheetClient.safe(v.detail ?? ''),
        txId: v.txId ?? '',
      }));
    } catch (e) {
      this.log.warn(`Rolls event not logged (${v.action}): ${e}`);
    }
  }

  /**
   * Has this exact request already been done?
   *
   * `rlWrite_` refuses a repeat of a transaction id it has seen, which is
   * what makes a double-tapped button on a slow connection safe. The log is
   * the record, so the log is also the check — one source rather than a
   * second table that can disagree with it.
   */
  private async alreadyDone(txId?: string): Promise<boolean> {
    const id = String(txId ?? '').trim();
    if (!id) return false;
    try {
      const rows = await this.sheet.read(ROLLS_EVENTS_TAB);
      /* The last few hundred only: a transaction id is a few seconds old by
         the time it is retried, and reading the whole log on every write
         would cost more than the duplicate it prevents. */
      const from = Math.max(1, rows.length - 500);
      for (let i = from; i < rows.length; i++) {
        if (String(rows[i]?.[ROLLS_EVENTS.txId] ?? '').trim() === id) return true;
      }
    } catch (e) {
      this.log.warn(`Could not check the rolls log for ${id}: ${e}`);
    }
    return false;
  }

  /**
   * Rebuild `Rolls Tracker` and `Rolls Receipts` from the register.
   *
   * Nothing is ever typed in them, so they are safe to overwrite whole. Done
   * after a write rather than on a schedule, because the person who just
   * moved a roll is the one most likely to go and look.
   *
   * Never allowed to fail the write that triggered it, for the same reason
   * the log is not.
   */
  async refreshReadingTabs(): Promise<{ tracker: number; receipts: number } | null> {
    try {
      const [rolls, jobs, batches] = await Promise.all([
        this.rolls(), this.jobOrders(), this.allBatches(),
      ]);
      const built = trackerRows(rolls, jobs, batches);

      await this.writeWholeTab(
        ROLLS_TRACKER_TAB, ROLLS_TRACKER_HEAD, built.tracker.map((x) => x.row));
      await this.writeWholeTab(
        ROLLS_RECEIPTS_TAB, ROLLS_RECEIPTS_HEAD, built.receipts.map((x) => x.row));

      return { tracker: built.tracker.length, receipts: built.receipts.length };
    } catch (e) {
      this.log.warn(`Reading tabs not rebuilt: ${e}`);
      return null;
    }
  }

  private async writeWholeTab(tab: string, head: string[], rows: any[][]) {
    const existing = await this.sheet.read(tab).catch(() => []);
    const lastCol = String.fromCharCode(64 + head.length);
    /* Clear whatever was there before: a rebuild that leaves the tail of a
       longer previous run behind is worse than no rebuild, because the
       stale rows look exactly like fresh ones. */
    const clearTo = Math.max(existing.length, rows.length + 1) + 50;
    const blank = new Array(head.length).fill('');
    const body = [
      head,
      ...rows,
      ...Array.from({ length: Math.max(0, clearTo - rows.length - 1) }, () => blank),
    ];
    await this.sheet.write(tab, `A1:${lastCol}${body.length}`, body);
  }

  /* --------------------------------------------------------- helpers -- */

  private async mustFind(rollId: string): Promise<Roll> {
    const id = String(rollId ?? '').trim();
    if (!id) throw new BadRequestException('Which roll?');
    const roll = (await this.rolls()).find(
      (r) => r.rollId.toLowerCase() === id.toLowerCase());
    if (!roll) throw new NotFoundException(`${id} is not in the register.`);
    return roll;
  }

  private async mustFindJob(operationOrder: string): Promise<JobOrder> {
    const oo = String(operationOrder ?? '').trim();
    if (!oo) throw new BadRequestException('Which operation order?');
    const job = (await this.jobOrders()).find(
      (j) => j.operationOrder.toLowerCase() === oo.toLowerCase());
    if (!job) throw new NotFoundException(`${oo} is not a job order.`);
    return job;
  }

  /**
   * Whether a roll may make this move.
   *
   * A map rather than a condition per entry point: an impossible move is a
   * lookup, and a new step added later cannot quietly skip a check somebody
   * forgot to copy.
   */
  /**
   * What a metre yields, from the settings tab.
   *
   * One cell, read directly: the costing service owns the whole of that
   * tab but already depends on this one, and pointing them at each other
   * would be a cycle for a single number.
   */
  private async planSettings(): Promise<{ unitsPerMeter: number }> {
    const rows = await this.sheet.read(SETTINGS_TAB).catch(() => []);
    for (let i = 1; i < rows.length; i++) {
      const key = String(rows[i]?.[0] ?? '').trim().toLowerCase();
      if (key === 'unitspermeter' || key === 'units per meter') {
        const n = Number(rows[i]?.[1]);
        if (Number.isFinite(n) && n > 0) return { unitsPerMeter: n };
      }
    }
    /* The Apps Script's own default: 1.43 pieces out of a metre. */
    return { unitsPerMeter: 1.43 };
  }

  private assertCanMoveTo(roll: Roll, next: RollStatus) {
    const now = roll.status as RollStatus;

    if (!ROLL_STATUS.includes(now)) {
      throw new BadRequestException(
        `${roll.rollId} has an unexpected status in the sheet ("${roll.status}"), `
        + 'so nothing here can move it. Put it right in the register first.');
    }

    if (!(ROLL_NEXT[now] ?? []).includes(next)) {
      throw new BadRequestException(
        `${roll.rollId} is ${now} and cannot go straight to ${next}.`);
    }
  }

  private async setStatus(roll: Roll, status: RollStatus) {
    await this.sheet.write(
      ROLLS_REGISTER_TAB, `H${roll.rowNumber}:H${roll.rowNumber}`, [[status]]);
  }
}


function who(p: Principal): string {
  return p.fullName ?? p.email ?? '';
}

function num(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/** A count of pieces. Fractions of a scarf do not exist. */
function whole(v: unknown, what: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new BadRequestException(`${what} must be a whole number, 0 or more.`);
  }
  return n;
}
/**
 * `reconcile()` now lives in `write/rolls-rules.ts`, where the PostgreSQL
 * implementation can reach it without importing this whole service. It is
 * re-exported here because this is where everything that reads it looks.
 */
export { reconcile } from './write/rolls-rules';


/* ============================= the log and the reading tabs ============= */

/**
 * One line of the rolls log, the way the Apps Script writes it.
 *
 * Pure, so the wording can be tested without a sheet — and the wording
 * matters: these lines are what somebody reads six months later trying to
 * work out where forty pieces went.
 */
export function eventRow(v: {
  action: string; email: string; name: string;
  reference?: string; detail?: string; txId?: string;
}): any[] {
  const row = new Array(ROLLS_EVENTS.txId + 1).fill('');
  /* GMT, as the Apps Script writes it — one timezone in the log whatever
     the sheet's own is set to, so two rows can always be ordered. */
  row[ROLLS_EVENTS.at] = DateTime.utc().toFormat('yyyy-LL-dd HH:mm:ss');
  row[ROLLS_EVENTS.action] = v.action;
  row[ROLLS_EVENTS.byEmail] = v.email;
  row[ROLLS_EVENTS.byName] = v.name;
  row[ROLLS_EVENTS.reference] = v.reference ?? '';
  row[ROLLS_EVENTS.detail] = v.detail ?? '';
  row[ROLLS_EVENTS.txId] = v.txId ?? '';
  return row;
}

/**
 * The two reading tabs, built from the register — `rlTrackerRows_`.
 *
 * Pure: rows in, rows out. The Apps Script also writes a colour per row;
 * that is carried here as a `tone` so the caller can apply it without this
 * function knowing anything about spreadsheets.
 */
export function trackerRows(
  rolls: Array<Roll>,
  jobs: Array<JobOrder>,
  batches: Array<any>,
) {
  const jobBy = new Map(jobs.map((j) => [key(j.operationOrder), j]));
  const batchBy = new Map<string, any[]>();
  for (const b of batches) {
    const k = key(b.operationOrder);
    batchBy.set(k, [...(batchBy.get(k) ?? []), b]);
  }

  const tracker: Array<{ row: any[]; tone: string }> = [];
  const receipts: Array<{ row: any[]; tone: string }> = [];

  for (const r of rolls) {
    const job = r.operationOrder ? jobBy.get(key(r.operationOrder)) : undefined;
    const mine = r.operationOrder ? (batchBy.get(key(r.operationOrder)) ?? []) : [];
    const got = mine
      .filter((b) => b.status === 'Received')
      .sort((a, b) => String(a.received.on).localeCompare(String(b.received.on))
        || a.batch - b.batch);

    const back = got.reduce(
      (n, b) => n + b.received.a + b.received.b + b.received.c, 0);
    const reported = mine.reduce((n, b) => n + b.workshop.total, 0);
    const done = r.status === 'Delivered' || r.status === 'Closed';
    const expected = r.expectedUnits || 0;

    tracker.push({
      tone: done ? 'done' : r.status === 'At workshop' ? 'out'
        : r.status === 'Planned' || r.status === 'Handed over' ? 'planned' : 'plain',
      row: [
        r.rollId, r.rollName, r.rollCode, r.ctn, r.poNumber, r.meters,
        r.received, r.receivedBy,
        ROLL_STAGE_WORDS[r.status] ?? r.status,
        r.operationOrder || '',
        job?.issued ?? '',
        r.operationOrder ? expected : '',
        r.operationOrder ? reported : '',
        r.operationOrder ? back : '',
        got.length,
        got.length ? got[got.length - 1].received.on : '',
        /* What is still out, never below nothing: more back than expected
           is a counting question rather than a debt. */
        r.operationOrder ? (done ? 0 : Math.max(0, expected - back)) : '',
        done && job ? job.delivered : '',
        r.note || '',
      ],
    });

    let running = 0;
    for (const b of [...mine].sort((x, y) => x.batch - y.batch)) {
      const ok = b.status === 'Received';
      const total = ok ? b.received.a + b.received.b + b.received.c : '';
      if (ok) running += total as number;
      receipts.push({
        tone: done ? 'done' : ok ? 'plain' : 'out',
        row: [
          ok ? b.received.on : '', r.operationOrder, r.rollName, r.ctn, b.batch,
          b.workshop.total,
          ok ? b.received.a : '', ok ? b.received.b : '', ok ? b.received.c : '',
          total,
          ok ? (total as number) - b.workshop.total : '',
          ok ? running : '',
          expected,
          ok ? Math.max(0, expected - running) : '',
          ok ? b.received.by : '',
          ok ? 'Received' : 'Reported by workshop — waiting for the warehouse',
          ok ? b.received.note : b.workshop.note,
        ],
      });
    }
  }

  /* Newest received first, as the Apps Script sorts them. */
  const newest = (a: any[], b: any[], at: number, id: number) =>
    String(b[at]).localeCompare(String(a[at]))
    || String(b[id]).localeCompare(String(a[id]));

  tracker.sort((a, b) => newest(a.row, b.row, 6, 0));
  receipts.sort((a, b) =>
    newest(a.row, b.row, 0, 1) || b.row[4] - a.row[4]);

  return { tracker, receipts };
}

function key(v: unknown): string {
  return String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}