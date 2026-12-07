/**
 * Quality check, in PostgreSQL: a chain of custody for stock in WH-05.
 *
 *   a transfer into WH-05 opens a batch → quality counts what arrived
 *   → quality hands some back, saying where each piece goes
 *   → the warehouse keeper counts it and confirms
 *   → **only then are the transfer rows written**
 *
 * Phase 5 step 2e, against `wh_qc_batches`, `wh_qc_lines`, `wh_qc_rounds`
 * and `wh_qc_round_lines`, posting through `WarehousePgLedgerWriter`.
 *
 * **Wired to nothing.** `WarehouseQcService` still owns the ten endpoints
 * and still writes to the sheet.
 *
 * ---
 *
 * ## The confirm step is the whole design
 *
 * Quality saying it handed back forty pieces and the warehouse finding
 * thirty-eight is normal, and the ledger should record what the warehouse
 * **counted**, not what quality intended. So nothing reaches the ledger
 * until somebody has physically counted it.
 *
 * Partial hand-backs are expected: the rest stays with quality and the batch
 * stays open. Nothing is ever hard-deleted — a recall keeps its history,
 * because *"where did those twelve pieces go"* is a question asked weeks
 * later.
 *
 * ## What the tables fix that the JSON blob could not
 *
 * The Sheets implementation keeps the lines and every round in a **JSON blob
 * in one cell**, read and rewritten whole on every change. Three consequences
 * end here:
 *
 * - **Two people confirming different rounds** both rewrote the whole blob,
 *   and the later write silently discarded the earlier one. Rounds are rows
 *   now, with `UNIQUE (batch_id, round_no)`, so different rounds touch
 *   different rows and the same round twice collides instead of overwriting.
 * - **`got` is nullable.** In the blob a line not yet counted and a line
 *   counted as zero were both `0`. Not counted is not counted zero, and the
 *   difference decides whether a batch has a shortfall at all.
 * - **The status is a view**, derived from the numbers underneath, so it
 *   cannot disagree with them. Only `New` and `Cancelled` are stored.
 */
import {
  BadRequestException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { one, query, tx } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import { WAREHOUSE_LOCATIONS } from '../sheets/tabs';
import { WarehousePgLedgerWriter } from './ledger-writer';
import {
  HandedBackLine, QcAdjustment, QcAdjustmentInput, QcBatchView,
  ROWS_PER_CONFIRMED_LINE, assertCountedWasHandedBack, confirmDifference,
  countedLines, foundComment, requireReasonForDifference, shortageReason,
} from './qc-rules';

/** A shortage or recovery row, in the shape the quality screen reads. */
const adjustment = (a: any): QcAdjustment => ({
  item: String(a.item ?? ''),
  quantity: Number(a.quantity ?? 0),
  reason: String(a.reason ?? ''),
  at: a.at ?? '',
  by: String(a.by ?? ''),
});

/** Which location in WH-05 a serial belongs to. */
const locationOf = (serial: string) =>
  /^W\.Q/i.test(serial) ? 'Workshop Quality' : 'Worood Quality';

/** Which cycle a serial is. */
const cycleOf = (serial: string): 'Q' | 'W' =>
  /^W\.Q/i.test(serial) ? 'W' : 'Q';

@Injectable()
export class WarehouseQcPgService {
  private readonly log = new Logger('WarehouseQcPg');

  constructor(
    private readonly ledger: WarehousePgLedgerWriter,
    private readonly audit?: AuditService,
  ) {}

  /* ---------------------------------------------------------- reads -- */

  /** The batches of one cycle, newest first. `A` is both. */
  async batches(cycle: 'Q' | 'W' | 'A' = 'A'): Promise<QcBatchView[]> {
    const rows = await query<any>(
      `SELECT b.serial FROM wh_qc_batches b
        WHERE $1 = 'A' OR b.cycle = $1
        ORDER BY b.created_at DESC`, [cycle]);
    return Promise.all(rows.map((r) => this.batch(r.serial)));
  }

  /** One batch, with its lines and every round on it. */
  async batch(serial: string): Promise<QcBatchView> {
    const b = await one<any>(
      `SELECT b.id, b.serial, b.cycle, b.status AS stored_status,
              s.status AS derived_status,
              b.created_at, COALESCE(b.created_by_name,'') AS created_by,
              b.received_at, COALESCE(b.received_by_name,'') AS received_by,
              COALESCE(b.received_comment,'') AS receive_note,
              b.acknowledged_at, COALESCE(b.acknowledged_by_name,'') AS ack_by,
              COALESCE(b.acknowledged_note,'') AS ack_note,
              b.source_tx_ref, b.updated_at
         FROM wh_qc_batches b
         LEFT JOIN wh_qc_batch_status s ON s.batch_id = b.id
        WHERE lower(b.serial) = lower($1)`, [String(serial ?? '').trim()]);
    if (!b) throw new NotFoundException(`${serial} is not a quality batch.`);

    const lines = await query<any>(
      `SELECT i.name AS item, l.sent, l.got, l.done, l.short
         FROM wh_qc_lines l JOIN cat_items i ON i.id = l.item_id
        WHERE l.batch_id = $1 ORDER BY i.name`, [b.id]);

    const adjustments = await query<any>(
      `SELECT a.kind, i.name AS item, a.quantity, a.reason, a.at,
              COALESCE(a.by_name,'') AS by
         FROM wh_qc_adjustments a JOIN cat_items i ON i.id = a.item_id
        WHERE a.batch_id = $1 ORDER BY a.at`, [b.id]);

    const rounds = await query<any>(
      `SELECT r.id, r.round_no, r.status, r.created_at,
              COALESCE(r.created_by_name,'') AS by,
              r.done_at, COALESCE(r.done_by_name,'') AS done_by,
              COALESCE(r.note,'') AS note
         FROM wh_qc_rounds r WHERE r.batch_id = $1 ORDER BY r.round_no`, [b.id]);

    for (const r of rounds) {
      r.lines = (await query<any>(
        `SELECT i.name AS item, w.code AS warehouse,
                COALESCE(l.name,'') AS location,
                rl.planned_qty, rl.actual_qty
           FROM wh_qc_round_lines rl
           JOIN cat_items i ON i.id = rl.item_id
           JOIN wh_warehouses w ON w.id = rl.warehouse_id
           LEFT JOIN wh_locations l ON l.id = rl.location_id
          WHERE rl.round_id = $1 ORDER BY i.name`, [r.id]))
        .map((x) => ({
          item: x.item, warehouse: x.warehouse, location: x.location,
          quantity: Number(x.planned_qty),
          counted: x.actual_qty === null ? null : Number(x.actual_qty),
        }));
    }

    return {
      id: String(b.id),
      /* No sheet row exists for a batch PostgreSQL owns. `0` rather than a
         made-up number, the same answer `approvals.pending()` gives. */
      rowNumber: 0,
      serial: b.serial,
      cycle: b.cycle,
      /* Stored only when it is `Cancelled`; otherwise derived from the
         numbers, so it cannot disagree with them. */
      status: b.stored_status === 'Cancelled' ? 'Cancelled'
        : (b.derived_status ?? b.stored_status),
      stored: String(b.stored_status ?? ''),
      /* Both names for the same value, so a caller written against either
         service reads it. See `QcBatchView`. */
      created: b.created_at ?? '',
      createdAt: b.created_at ?? '',
      createdBy: b.created_by,
      txId: b.source_tx_ref ?? '',
      reference: b.source_tx_ref ?? '',
      /* Worood Quality or Workshop Quality. The quality screen prints this
         on every card; it was missing here entirely. */
      location: locationOf(b.serial),
      updated: b.updated_at ?? b.created_at ?? '',
      lines: lines.map((l) => ({
        item: l.item, sent: Number(l.sent),
        /* Null means not counted yet — which is not the same as zero. */
        got: l.got === null ? null : Number(l.got),
        done: Number(l.done), short: Number(l.short),
      })),
      state: {
        received: b.received_at ?? '',
        receivedBy: b.received_by,
        receiveNote: b.receive_note,
        ack: b.acknowledged_at
          ? { at: b.acknowledged_at, by: b.ack_by, note: b.ack_note } : null,
        rounds: rounds.map((r) => ({
          n: Number(r.round_no), status: r.status, at: r.created_at ?? '',
          by: r.by, doneAt: r.done_at ?? '', doneBy: r.done_by,
          note: r.note, lines: r.lines,
          /* What the keeper actually took, which is what the screen draws
             against what quality offered. */
          confirmedLines: r.lines
            .filter((l: any) => l.counted !== null)
            .map((l: any) => ({
              item: l.item, warehouse: l.warehouse, location: l.location,
              quantity: l.counted,
            })),
        })),
        /* Why pieces went missing, and why they came back — the reasons
           `wh_qc_adjustments` keeps and `short` alone cannot say. */
        shortages: adjustments.filter((a) => a.kind === 'short').map(adjustment),
        found: adjustments.filter((a) => a.kind === 'found').map(adjustment),
      },
    };
  }

  /* --------------------------------------------------------- writes -- */

  /** Quality counts what arrived. */
  async receive(p: Principal, dto: {
    serial: string; counted: { item: string; got: number }[]; note?: string;
  }) {
    const out = await tx(async (c) => {
      const b = await lockBatch(c, dto.serial);
      if (b.received_at) {
        throw new BadRequestException(
          `${b.serial} was already counted in, by `
          + `${b.received_by_name || 'somebody'}.`);
      }
      if (b.status === 'Cancelled') {
        throw new BadRequestException(`${b.serial} was cancelled.`);
      }

      const counted = new Map<string, number>();
      for (const x of dto.counted ?? []) {
        const item = String(x?.item ?? '').trim();
        if (!item) continue;
        counted.set(item.toLowerCase(), whole(x.got, `the count for "${item}"`));
      }

      const lines = (await c.query(
        `SELECT l.id, l.sent, i.name FROM wh_qc_lines l
           JOIN cat_items i ON i.id = l.item_id WHERE l.batch_id = $1`,
        [b.id])).rows;

      const shortfall: any[] = [];
      for (const l of lines) {
        const got = counted.get(String(l.name).toLowerCase()) ?? 0;
        await c.query(`UPDATE wh_qc_lines SET got = $2 WHERE id = $1`, [l.id, got]);
        if (got !== Number(l.sent)) {
          shortfall.push({ item: l.name, sent: Number(l.sent), got });
        }
      }

      await c.query(
        `UPDATE wh_qc_batches
            SET received_at = now(), received_by_name = $2,
                received_comment = $3, has_difference = $4
          WHERE id = $1`,
        [b.id, who(p), String(dto.note ?? '').trim() || null, shortfall.length > 0]);

      return { serial: b.serial, lines: lines.length, shortfall };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.qc.receive',
      entityType: 'warehouse_qc_batch', entityId: out.serial,
      /* Any discrepancy at the door is recorded here, where it happened,
         rather than discovered when the numbers fail to add up later. */
      payload: { lines: out.lines, shortfall: out.shortfall },
    });
    return { ok: true, shortfall: out.shortfall };
  }

  /**
   * The manager has seen the quantity difference.
   *
   * It changes no quantity and settles nothing. It records that the
   * difference was seen, by whom and when, so an unexplained gap can be told
   * apart from one somebody has already taken on.
   */
  async acknowledge(p: Principal, serial: string, note?: string) {
    const out = await tx(async (c) => {
      const b = await lockBatch(c, serial);
      if (b.status === 'Cancelled') {
        throw new BadRequestException('That batch was cancelled.');
      }
      const differs = (await c.query(
        `SELECT 1 FROM wh_qc_lines
          WHERE batch_id = $1 AND got IS NOT NULL AND got <> sent LIMIT 1`,
        [b.id])).rows[0];
      if (!differs) {
        throw new BadRequestException('Nothing on that batch disagrees.');
      }
      /* Said once. A second person pressing it would overwrite the first,
         and who looked first is the part worth keeping. */
      if (b.acknowledged_at) {
        throw new BadRequestException(
          `Already seen by ${b.acknowledged_by_name} on `
          + `${String(b.acknowledged_at).slice(0, 10)}.`);
      }
      const said = (await c.query(
        `UPDATE wh_qc_batches
            SET acknowledged_at = now(), acknowledged_by_name = $2,
                acknowledged_note = $3
          WHERE id = $1
      RETURNING acknowledged_at`, [b.id, who(p), String(note ?? '').trim()]))
        .rows[0];

      /* What the discrepancy actually was, read before the lock is let go
         so the audit entry says the same thing the Sheets one does. */
      const shortfall = (await c.query(
        `SELECT i.name AS item, l.sent, l.got
           FROM wh_qc_lines l JOIN cat_items i ON i.id = l.item_id
          WHERE l.batch_id = $1 AND l.got IS DISTINCT FROM l.sent
          ORDER BY i.name`, [b.id])).rows
        .map((r: any) => ({
          item: r.item, sent: Number(r.sent),
          got: r.got === null ? null : Number(r.got),
        }));

      return { serial: b.serial, at: said?.acknowledged_at ?? '', shortfall };
    });

    /* `{ by, at, note }` — the whole acknowledgement, which is what the
       screen puts on the card. It used to answer with `{ ok }` alone. */
    const ack = {
      by: who(p),
      at: String(out.at ?? ''),
      note: String(note ?? '').trim(),
    };

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.qc.acknowledge',
      entityType: 'warehouse_qc_batch', entityId: out.serial,
      payload: { note: ack.note, shortfall: out.shortfall },
    });
    return { ok: true, ack };
  }

  /**
   * Quality hands some back, saying where each piece goes.
   *
   * One hand-back at a time: a second while the first is uncounted would
   * leave the keeper confirming two piles as one.
   */
  async handBack(p: Principal, dto: {
    serial: string;
    lines: { item: string; quantity: number; warehouse: string; location?: string }[];
    note?: string;
  }) {
    const out = await tx(async (c) => {
      const b = await lockBatch(c, dto.serial);
      if (!b.received_at) {
        throw new BadRequestException(`${b.serial} has not been counted in yet.`);
      }
      if (b.status === 'Cancelled') {
        throw new BadRequestException(`${b.serial} was cancelled.`);
      }
      const waiting = (await c.query(
        `SELECT 1 FROM wh_qc_rounds
          WHERE batch_id = $1 AND status = 'Waiting' LIMIT 1`, [b.id])).rows[0];
      if (waiting) {
        throw new BadRequestException(
          `${b.serial} already has a hand-back waiting for the warehouse.`);
      }

      const lines = (dto.lines ?? []).map((l) => ({
        item: String(l?.item ?? '').trim(),
        quantity: whole(l?.quantity, 'The quantity'),
        warehouse: String(l?.warehouse ?? '').trim(),
        location: String(l?.location ?? '').trim(),
      })).filter((l) => l.item && l.quantity > 0);

      if (!lines.length) {
        throw new BadRequestException('Say what is going back, and where.');
      }

      /* Each line has to be something this batch actually holds, and there
         has to be enough of it left. */
      const held = new Map<string, { id: string; left: number }>();
      for (const r of (await c.query(
        `SELECT l.item_id, i.name, COALESCE(l.got,0) got, l.done, l.short
           FROM wh_qc_lines l JOIN cat_items i ON i.id = l.item_id
          WHERE l.batch_id = $1`, [b.id])).rows) {
        held.set(String(r.name).toLowerCase(), {
          id: r.item_id,
          left: Number(r.got) - Number(r.done) - Number(r.short),
        });
      }

      for (const l of lines) {
        const h = held.get(l.item.toLowerCase());
        if (!h) {
          throw new BadRequestException(
            `"${l.item}" is not on ${b.serial}.`);
        }
        if (l.quantity > h.left) {
          throw new BadRequestException(
            `${b.serial} has ${Math.max(0, h.left)} x "${l.item}" left with `
            + `quality, and ${l.quantity} were handed back.`);
        }
        assertPlace(l.warehouse, l.location);
      }

      const roundNo = Number((await c.query(
        `SELECT COALESCE(MAX(round_no),0) + 1 n FROM wh_qc_rounds
          WHERE batch_id = $1`, [b.id])).rows[0].n);

      const round = (await c.query(
        `INSERT INTO wh_qc_rounds
           (batch_id, round_no, status, created_by_name, note)
         VALUES ($1,$2,'Waiting',$3,$4) RETURNING id`,
        [b.id, roundNo, who(p), String(dto.note ?? '').trim() || null])).rows[0];

      for (const l of lines) {
        const place = await placeIds(c, l.warehouse, l.location);
        await c.query(
          `INSERT INTO wh_qc_round_lines
             (round_id, item_id, warehouse_id, location_id, planned_qty)
           VALUES ($1,$2,$3,$4,$5)`,
          [round.id, held.get(l.item.toLowerCase())!.id,
            place.warehouseId, place.locationId, l.quantity]);
      }
      return { serial: b.serial, round: roundNo, lines: lines.length };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.qc.handBack',
      entityType: 'warehouse_qc_batch', entityId: out.serial,
      payload: { round: out.round, lines: out.lines },
    });
    return { ok: true, round: out.round };
  }

  /**
   * Quality takes a hand-back back before the warehouse counted it.
   *
   * Recalled, not deleted: the round keeps its lines and its history.
   * Nothing reached the ledger, because nothing reaches it until a confirm.
   */
  async recall(p: Principal, serial: string, round: number, reason?: string) {
    const out = await tx(async (c) => {
      const b = await lockBatch(c, serial);
      const r = (await c.query(
        `SELECT id, status FROM wh_qc_rounds
          WHERE batch_id = $1 AND round_no = $2 FOR UPDATE`,
        [b.id, Number(round)])).rows[0];
      if (!r) {
        throw new NotFoundException(`Hand-back ${round} is not on ${b.serial}.`);
      }
      if (r.status !== 'Waiting') {
        throw new BadRequestException(
          `Hand-back ${round} is already ${String(r.status).toLowerCase()}.`);
      }
      await c.query(
        `UPDATE wh_qc_rounds
            SET status = 'Recalled', done_at = now(), done_by_name = $2,
                note = COALESCE(NULLIF($3,''), note)
          WHERE id = $1`, [r.id, who(p), String(reason ?? '').trim()]);
      return { serial: b.serial };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.qc.recall',
      entityType: 'warehouse_qc_batch', entityId: out.serial,
      payload: { round, reason: String(reason ?? '').trim() },
    });
    return { ok: true };
  }

  /**
   * The warehouse keeper counts the hand-back and confirms it.
   *
   * **This is where the ledger is written, and the only place.** What is
   * posted is what the keeper counted, not what quality said — and each
   * counted line has to be one quality named, to the same place, because
   * anything else is a different movement.
   *
   * The stock goes first. If a posting fails, the round is still Waiting and
   * the pieces are still with quality; the other order confirms the round
   * and loses the stock, which is the state nobody can see from any screen.
   */
  async confirm(p: Principal, dto: {
    serial: string; round: number;
    counted: { item: string; warehouse: string; location?: string; quantity: number }[];
    note?: string;
  }) {
    const counted = countedLines(dto.counted);
    const note = String(dto.note ?? '').trim();

    const ready = await tx(async (c) => {
      const b = await lockBatch(c, dto.serial);
      const r = (await c.query(
        `SELECT id, status FROM wh_qc_rounds
          WHERE batch_id = $1 AND round_no = $2 FOR UPDATE`,
        [b.id, Number(dto.round)])).rows[0];
      if (!r) {
        throw new NotFoundException(
          `Hand-back ${dto.round} is not on ${b.serial}.`);
      }
      if (r.status !== 'Waiting') {
        throw new BadRequestException(
          `Hand-back ${dto.round} is already ${String(r.status).toLowerCase()}.`);
      }

      const planned = (await c.query(
        `SELECT rl.id, i.name AS item, w.code AS warehouse,
                COALESCE(l.name,'') AS location, rl.planned_qty
           FROM wh_qc_round_lines rl
           JOIN cat_items i ON i.id = rl.item_id
           JOIN wh_warehouses w ON w.id = rl.warehouse_id
           LEFT JOIN wh_locations l ON l.id = rl.location_id
          WHERE rl.round_id = $1`, [r.id])).rows;

      /* What quality said it was handing back, in the shape the shared
         rules compare against. The rows keep their ids for the updates
         below; this is only the comparison view of them. */
      const handedBack: HandedBackLine[] = planned.map((l: any) => ({
        item: String(l.item ?? ''),
        warehouse: String(l.warehouse ?? ''),
        location: String(l.location ?? ''),
        quantity: Number(l.planned_qty ?? 0),
      }));

      assertCountedWasHandedBack(counted, handedBack, Number(dto.round));

      /* Everything that can refuse this confirm refuses it inside this
         transaction, before a single movement is posted. */
      const difference = confirmDifference(counted, handedBack);
      requireReasonForDifference(difference, note);

      return { batchId: b.id, serial: b.serial, roundId: r.id, planned, difference };
    });

    /* The stock, through the writer step 2d proved. One transfer per counted
       line, each with its own key so a retry posts it once. */
    for (const x of counted) {
      await this.ledger.post(p, {
        type: 'TRANSFER',
        warehouse: 'WH-05', location: locationOf(ready.serial),
        toWarehouse: x.warehouse, toLocation: x.location,
        patch: ready.serial.slice(0, 20),
        /* One transfer per counted line, all under the batch's serial. */
        partOf: `qc:${ready.serial}:${dto.round}`,
        notes: `${ready.serial} hand-back ${dto.round}`
          + (note ? ` — ${note}` : ''),
        lines: [{ item: x.item, quantity: x.quantity }],
        opId: `qc:${ready.serial}:${dto.round}:${x.item}:${x.warehouse}:${x.location}`
          .replace(/[^0-9a-zA-Z:.-]/g, '-'),
      }, true);
    }

    const out = await tx(async (c) => {
      const r = (await c.query(
        `SELECT id, status FROM wh_qc_rounds WHERE id = $1 FOR UPDATE`,
        [ready.roundId])).rows[0];
      /* Re-checked under the lock: posting is a gap somebody else could
         recall or confirm this round in. */
      if (r.status !== 'Waiting') {
        throw new BadRequestException(
          `Hand-back ${dto.round} is already ${String(r.status).toLowerCase()}.`);
      }

      for (const l of ready.planned) {
        const got = counted.find((x) =>
          x.item.toLowerCase() === String(l.item).toLowerCase()
          && x.warehouse === l.warehouse
          && (x.location ?? '') === String(l.location ?? ''));
        await c.query(
          `UPDATE wh_qc_round_lines SET actual_qty = $2 WHERE id = $1`,
          [l.id, got ? got.quantity : 0]);
      }

      await c.query(
        `UPDATE wh_qc_rounds
            SET status = 'Confirmed', done_at = now(), done_by_name = $2,
                note = COALESCE(NULLIF($3,''), note)
          WHERE id = $1`,
        [ready.roundId, who(p), note]);

      /*
       * What the keeper counted is what came off quality's pile. The
       * difference between what quality sent and what arrived is a shortage
       * on the line — not an error to argue down to one figure.
       */
      for (const l of ready.planned) {
        const got = counted.find((x) =>
          x.item.toLowerCase() === String(l.item).toLowerCase()
          && x.warehouse === l.warehouse
          && (x.location ?? '') === String(l.location ?? ''));
        const actual = got ? got.quantity : 0;
        const missing = Number(l.planned_qty) - actual;
        await c.query(
          `UPDATE wh_qc_lines
              SET done = done + $2, short = short + $3
            WHERE batch_id = $1
              AND item_id = (SELECT id FROM cat_items WHERE name = $4)`,
          [ready.batchId, actual, missing, l.item]);
      }
      return { serial: ready.serial };
    });

    /*
     * Two ledger rows per confirmed line — out of WH-05 and into the
     * destination — which is what each TRANSFER above posts. The same
     * number the Sheets implementation counts, and the same meaning, so a
     * caller reading `rows` reads the same thing either side of the switch.
     */
    const rows = counted.length * ROWS_PER_CONFIRMED_LINE;

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.qc.confirm',
      entityType: 'warehouse_qc_batch', entityId: out.serial,
      payload: { round: Number(dto.round), rows, difference: ready.difference },
    });
    return { ok: true, rows, difference: ready.difference };
  }

  /**
   * Pieces that never turned up are written off.
   *
   * The ledger already stopped counting them when they left WH-05 — this
   * records *that* they are gone, on the line, so the batch's own arithmetic
   * can close.
   */
  async markShort(p: Principal, dto: QcAdjustmentInput) {
    const item = String(dto.item ?? '').trim();
    const qty = whole(dto.quantity, 'The quantity');
    if (!item || qty < 1) {
      throw new BadRequestException('Say what is missing, and how many.');
    }
    const reason = shortageReason(dto);

    const out = await tx(async (c) => {
      const b = await lockBatch(c, dto.serial);
      const line = (await c.query(
        `SELECT l.id, COALESCE(l.got,0) got, l.done, l.short
           FROM wh_qc_lines l JOIN cat_items i ON i.id = l.item_id
          WHERE l.batch_id = $1 AND lower(i.name) = lower($2) FOR UPDATE`,
        [b.id, item])).rows[0];
      if (!line) throw new NotFoundException(`"${item}" is not on ${b.serial}.`);

      const left = Number(line.got) - Number(line.done) - Number(line.short);
      if (qty > left) {
        throw new BadRequestException(
          `Only ${Math.max(0, left)} x "${item}" are unaccounted for on `
          + `${b.serial}.`);
      }
      await c.query(
        `UPDATE wh_qc_lines SET short = short + $2 WHERE id = $1`,
        [line.id, qty]);

      /* The number and the reason for it are written together, so a batch
         can never carry a shortage nobody explained. */
      await c.query(
        `INSERT INTO wh_qc_adjustments
           (batch_id, item_id, kind, quantity, reason, by_id, by_name)
         SELECT $1, i.id, 'short', $3, $4, $5, $6
           FROM cat_items i WHERE lower(i.name) = lower($2)`,
        [b.id, item, qty, reason, p.id ?? null, who(p)]);

      return { serial: b.serial, left: left - qty };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.qc.short',
      entityType: 'warehouse_qc_batch', entityId: out.serial,
      payload: { item, quantity: qty, reason },
    });
    return { ok: true, outstanding: out.left };
  }

  /**
   * Pieces recorded missing have turned up.
   *
   * **The stock movement, before the batch row.** If the posting fails
   * nothing has been written and the shortage still stands; the other order
   * marks them found and leaves them out of stock.
   */
  async markFound(p: Principal, dto: QcAdjustmentInput) {
    const item = String(dto.item ?? '').trim();
    const comment = foundComment(dto);
    const qty = whole(dto.quantity, 'The quantity');
    if (!item || qty < 1) {
      throw new BadRequestException('Say what turned up, and how many.');
    }

    const ready = await tx(async (c) => {
      const b = await lockBatch(c, dto.serial);
      const line = (await c.query(
        `SELECT l.id, l.item_id, l.short FROM wh_qc_lines l
           JOIN cat_items i ON i.id = l.item_id
          WHERE l.batch_id = $1 AND lower(i.name) = lower($2)`,
        [b.id, item])).rows[0];
      if (!line) throw new NotFoundException(`"${item}" is not on ${b.serial}.`);
      const missing = Number(line.short);
      if (missing <= 0) {
        throw new BadRequestException(
          `Nothing is recorded missing for "${item}" on this receipt.`);
      }
      if (qty > missing) {
        throw new BadRequestException(
          `You can add at most ${missing} x ${item}: that is what was `
          + 'recorded missing.');
      }
      return {
        batchId: b.id, serial: b.serial,
        lineId: line.id, itemId: line.item_id, missing,
      };
    });

    await this.ledger.post(p, {
      type: 'SHORTAGE',
      direction: 'in',
      warehouse: 'WH-05',
      /* Back where it was counted — Worood Quality or Workshop Quality,
         whichever cycle this serial is. */
      location: locationOf(ready.serial),
      patch: ready.serial.slice(0, 20),
      notes: `${ready.serial}: ${qty} x ${item} found`
        + (comment ? ` — ${comment}` : ''),
      lines: [{ item, quantity: qty }],
      /* Derived from the receipt and the item, so a retry adds the pieces
         once however many times the button is pressed. */
      opId: `qcfound:${ready.serial}:${item}:${qty}`.replace(/[^0-9a-zA-Z:.-]/g, '-'),
    }, true);

    await tx(async (c) => {
      await c.query(
        `UPDATE wh_qc_lines SET short = GREATEST(0, short - $2), done = done + $2
          WHERE id = $1`, [ready.lineId, qty]);
      await c.query(
        `INSERT INTO wh_qc_adjustments
           (batch_id, item_id, kind, quantity, reason, by_id, by_name)
         VALUES ($1, $2, 'found', $3, $4, $5, $6)`,
        [ready.batchId, ready.itemId, qty, comment, p.id ?? null, who(p)]);
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.qc.found',
      entityType: 'warehouse_qc_batch', entityId: ready.serial,
      payload: { item, quantity: qty, stillMissing: ready.missing - qty },
    });
    return { ok: true, stillMissing: ready.missing - qty };
  }
}

/* ======================================================== plumbing === */

const who = (p: Principal) => p.fullName ?? p.email ?? '';

function whole(v: unknown, what: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new BadRequestException(`${what} must be a whole number, 0 or more.`);
  }
  return n;
}

async function lockBatch(c: any, serial: string) {
  const r = await c.query(
    `SELECT * FROM wh_qc_batches WHERE lower(serial) = lower($1) FOR UPDATE`,
    [String(serial ?? '').trim()]);
  if (!r.rows.length) {
    throw new NotFoundException(`${serial} is not a quality batch.`);
  }
  return r.rows[0];
}

function assertPlace(warehouse: string, location: string) {
  const known = WAREHOUSE_LOCATIONS[warehouse];
  if (known === undefined) {
    throw new BadRequestException(`${warehouse} is not a warehouse.`);
  }
  if (known.length === 0 && location) {
    throw new BadRequestException(`${warehouse} has no locations inside it.`);
  }
  if (known.length && location && !known.includes(location)) {
    throw new BadRequestException(`"${location}" is not a location in ${warehouse}.`);
  }
}

async function placeIds(c: any, warehouse: string, location: string) {
  const r = await c.query(
    `SELECT w.id AS warehouse_id, l.id AS location_id
       FROM wh_warehouses w
       LEFT JOIN wh_locations l
              ON l.warehouse_id = w.id AND l.name = NULLIF($2,'')
      WHERE w.code = $1`, [warehouse, location]);
  if (!r.rows.length) {
    throw new NotFoundException(`${warehouse} is not a warehouse.`);
  }
  return {
    warehouseId: r.rows[0].warehouse_id,
    locationId: r.rows[0].location_id ?? null,
  };
}

/** A new batch, opened by a transfer into WH-05. */
export async function openQcBatch(c: any, v: {
  serial: string; createdBy: string;
  reference?: string;
  lines: Array<{ itemId: string; sent: number }>;
}) {
  const b = (await c.query(
    `INSERT INTO wh_qc_batches (serial, cycle, status, created_by_name, source_tx_ref)
     VALUES ($1,$2,'New',$3,$4) RETURNING id`,
    [v.serial, cycleOf(v.serial), v.createdBy, v.reference ?? null])).rows[0];
  for (const l of v.lines) {
    await c.query(
      `INSERT INTO wh_qc_lines (batch_id, item_id, sent) VALUES ($1,$2,$3)`,
      [b.id, l.itemId, l.sent]);
  }
  return b.id as string;
}
