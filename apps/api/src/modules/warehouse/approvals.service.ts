/**
 * Edits and deletes that wait for a manager.
 *
 * Somebody who can post a movement cannot quietly change one afterwards: the
 * ledger is what stock is counted against, and a correction that nobody saw
 * is indistinguishable from a mistake nobody caught.
 *
 * Two faults in the Apps Script's version are closed here. A requester could
 * approve their own request — now a database constraint, not a convention in
 * code somebody can forget. And the lock was released before the final status
 * was written, so two near-simultaneous approvals could both apply — now the
 * request moves to `PROCESSING` in the same statement that claims it.
 */
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { one, query } from '../../common/db';
import { Principal } from '../../common/auth';
import { AuditService } from '../../core/core.module';
import { WarehouseReader } from './read/warehouse-reader';
import { WarehouseSheetClient } from './sheets/warehouse-sheet.client';
import {
  ApprovalRequestInput, assertIdentifiesAMovement, assertKind, requireReason,
} from './write/approvals-rules';
import {
  CHANGE, CHANGE_TAB, RETURN_LOCATION, RETURN_WAREHOUSES, TX, TX_TAB,
  WAREHOUSE_LOCATIONS,
} from './sheets/tabs';

@Injectable()
export class WarehouseApprovalsService {
  private readonly log = new Logger('WarehouseApprovals');

  constructor(
    private readonly sheet: WarehouseSheetClient,
    private readonly reader: WarehouseReader,
    private readonly audit: AuditService,
  ) {}

  /**
   * Ask for a ledger row to be changed or removed.
   *
   * The row number is taken as given and checked when the request is
   * approved, not now: rows can be inserted into the sheet by hand in the
   * meantime, and a number that was right at request time can be wrong by the
   * time somebody decides.
   */
  async request(p: Principal, dto: ApprovalRequestInput) {
    assertKind(dto.kind);
    assertIdentifiesAMovement(dto);
    /* This implementation needs the row; it has no other handle on the
       Sheet. A request naming only a movement id is one for the PostgreSQL
       implementation to answer, and saying so beats a confusing refusal
       about rows. */
    if (!Number.isInteger(dto.rowNumber) || Number(dto.rowNumber) < 2) {
      throw new BadRequestException(
        'That is not a row in the ledger. While the Sheet is authoritative a '
        + 'correction has to name the row it changes.');
    }

    const reason = requireReason(dto.reason);

    /* What the row says now, stored with the request. A manager deciding it
       tomorrow should see what the requester saw, not what it has become. */
    const current = await this.rowAt(dto.rowNumber!);
    if (!current) throw new NotFoundException('That row is not in the ledger.');

    const row = await one<any>(
      `INSERT INTO wh_approvals (kind, requested_by, target_ref, payload, reason)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [dto.kind, p.id, String(dto.rowNumber),
       JSON.stringify({ changes: dto.changes ?? {}, snapshot: current }), reason]);

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.approval.request',
      entityType: 'warehouse_approval', entityId: row.id,
      payload: { kind: dto.kind, rowNumber: dto.rowNumber ?? null },
    });

    return { ok: true, id: row.id as string };
  }

  /**
   * What was edited, or what was deleted — the two logs beside Approvals.
   *
   * An approval that leaves no record of what it actually changed is not
   * much of a control, which is why the Apps Script keeps `App Change Log`
   * append-only and shows it next to the queue. The portal named the tab
   * and read it nowhere.
   *
   * Newest first, because the question is almost always what happened
   * lately rather than what happened once.
   */
  async changes(action: 'Edit' | 'Delete', limit = 200) {
    const rows = await this.sheet.read(CHANGE_TAB);
    const out: any[] = [];

    for (let i = rows.length - 1; i >= 1 && out.length < limit; i--) {
      const r = rows[i] ?? [];
      const what = String(r[CHANGE.action] ?? '').trim();
      if (!what) continue;
      /* The column holds "Edit", "Delete" and "Create"; the two logs each
         show one of them, so a create does not fill both. */
      if (what.toLowerCase() !== action.toLowerCase()) continue;

      out.push({
        at: String(r[CHANGE.at] ?? '').trim(),
        action: what,
        by: String(r[CHANGE.enteredBy] ?? '').trim()
          || String(r[CHANGE.byEmail] ?? '').trim(),
        kind: String(r[CHANGE.kind] ?? '').trim(),
        reference: String(r[CHANGE.reference] ?? '').trim(),
        before: String(r[CHANGE.before] ?? '').trim(),
        after: String(r[CHANGE.after] ?? '').trim(),
        requestedBy: String(r[CHANGE.requestedBy] ?? '').trim(),
        approvedBy: String(r[CHANGE.approvedBy] ?? '').trim(),
        approvedAt: String(r[CHANGE.approvedAt] ?? '').trim(),
      });
    }

    return out;
  }

  /** What is waiting. */
  async pending() {
    const rows = await query<any>(
      `SELECT a.id, a.kind, a.target_ref, a.payload, a.reason, a.requested_at,
              u.full_name AS requested_by_name, u.id AS requested_by
         FROM wh_approvals a
         JOIN core_users u ON u.id = a.requested_by
        WHERE a.status = 'PENDING'
        ORDER BY a.requested_at`);

    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      /*
       * Both renderings of the same column, so neither consumer breaks.
       *
       * `target_ref` holds a sheet row number while the Sheet is
       * authoritative and a movement id afterwards. The screen was written
       * against `rowNumber`, so it keeps it — 0 where there is no sheet row,
       * exactly as `MovementRow.rowNumber` reports 0 for a movement the
       * application wrote. `movementId` carries the real reference and is
       * what anything new should read.
       */
      rowNumber: Number.isFinite(Number(r.target_ref)) ? Number(r.target_ref) : 0,
      movementId: String(r.target_ref ?? ''),
      changes: r.payload?.changes ?? {},
      snapshot: r.payload?.snapshot ?? null,
      reason: r.reason,
      requestedBy: r.requested_by,
      requestedByName: r.requested_by_name,
      requestedAt: r.requested_at,
    }));
  }

  /**
   * Decide one.
   *
   * The claim and the status change are one statement: `WHERE status =
   * 'PENDING'` means two managers pressing together produce one winner and
   * one "already decided", rather than two applications of the same change.
   */
  async decide(p: Principal, id: string, approve: boolean, note?: string) {
    /*
     * Refuse a self-decision **before** claiming it.
     *
     * `wh_approvals` has a constraint refusing `decided_by = requested_by`,
     * and that constraint is the real guard. But the claim below is the
     * statement that sets `decided_by`, so the constraint fires *inside* it
     * — and the check further down, which exists to turn it into a sentence
     * somebody can act on, was unreachable. A requester deciding their own
     * request got a raw constraint violation.
     *
     * Read first, then claim. The constraint still has the last word if
     * anything changes between the two.
     */
    const asked = await one<any>(
      `SELECT requested_by FROM wh_approvals WHERE id = $1`, [id]);
    if (!asked) throw new NotFoundException('No such request.');
    if (asked.requested_by === p.id) {
      throw new BadRequestException(
        'You raised this request, so somebody else has to decide it.');
    }

    const claimed = await one<any>(
      `UPDATE wh_approvals
          SET status = 'PROCESSING', decided_by = $2
        WHERE id = $1 AND status = 'PENDING'
        RETURNING *`, [id, p.id]);

    if (!claimed) {
      const exists = await one<any>(
        `SELECT status, requested_by FROM wh_approvals WHERE id = $1`, [id]);
      if (!exists) throw new NotFoundException('No such request.');
      if (exists.requested_by === p.id) {
        /* The constraint would refuse this anyway; saying so plainly beats a
           database error reaching the screen. */
        throw new BadRequestException(
          'You raised this request, so somebody else has to decide it.');
      }
      throw new BadRequestException('That request has already been decided.');
    }

    /* The constraint is the real guard; this catches it before the write so
       the message is one somebody can act on. */
    if (claimed.requested_by === p.id) {
      await query(
        `UPDATE wh_approvals SET status='PENDING', decided_by=NULL WHERE id=$1`, [id]);
      throw new BadRequestException(
        'You raised this request, so somebody else has to decide it.');
    }

    const text = String(note ?? '').trim();

    if (!approve) {
      await query(
        `UPDATE wh_approvals
            SET status='REJECTED', decided_at=now(), decision_note=$2
          WHERE id=$1`, [id, text || null]);
      await this.audit.write({
        actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.approval.reject',
        entityType: 'warehouse_approval', entityId: id, payload: { note: text },
      });
      return { ok: true, status: 'REJECTED' as const };
    }

    try {
      await this.apply(claimed);
    } catch (e: any) {
      /*
       * Recorded as failed rather than left in `PROCESSING`.
       *
       * A request stuck mid-apply is invisible: it is not pending, so nobody
       * sees it, and it is not decided, so nothing happened. Saying it failed
       * puts it back in front of a person.
       */
      await query(
        `UPDATE wh_approvals
            SET status='FAILED', decided_at=now(), decision_note=$2
          WHERE id=$1`, [id, `Could not apply: ${String(e?.message ?? e).slice(0, 400)}`]);
      throw new BadRequestException(
        `Approved, but it could not be applied: ${e?.message ?? e}`);
    }

    await query(
      `UPDATE wh_approvals
          SET status='APPROVED', decided_at=now(), decision_note=$2
        WHERE id=$1`, [id, text || null]);

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.approval.approve',
      entityType: 'warehouse_approval', entityId: id,
      payload: { kind: claimed.kind, rowNumber: Number(claimed.target_ref) },
    });

    await this.reader.invalidate();
    return { ok: true, status: 'APPROVED' as const };
  }

  /* --------------------------------------------------------- apply -- */

  /**
   * Make the change in the sheet.
   *
   * A delete blanks the quantity columns rather than removing the row.
   * Removing it would shift every row below by one, and every approval
   * waiting on a row number would then point at the wrong movement — the
   * Apps Script has the same problem and the same answer.
   */
  private async apply(req: any) {
    const rowNumber = Number(req.target_ref);
    const live = await this.rowAt(rowNumber);
    if (!live) throw new Error('that row is no longer in the ledger');

    /*
     * The row has to still be the row that was asked about.
     *
     * Somebody can insert rows into the sheet by hand between the request and
     * the decision, and then row 4,521 is a different movement entirely.
     * Applying the change anyway would edit an innocent row.
     */
    const snap = req.payload?.snapshot;
    if (snap && (snap.item !== live.item || snap.kind !== live.kind
                 || snap.date !== live.date)) {
      throw new Error(
        `row ${rowNumber} is no longer the movement this was raised against `
        + `(it now reads "${live.item}", ${live.kind}, ${live.date}) — `
        + 'rows were probably inserted in the sheet. Raise it again.');
    }

    if (req.kind === 'DELETE') {
      await this.sheet.write(TX_TAB, `I${rowNumber}:J${rowNumber}`, [['', '']]);
      return;
    }

    /* An edit changes only the columns it names, and only columns that are
       values. Nothing here can touch N (Balance) or anything past O, which
       are the sheet's own formulas. */
    const allowed: Record<string, number> = {
      item: TX.itemName,
      nationalOrder: TX.nationalOrder,
      globalOrder: TX.globalOrder,
      patch: TX.patch,
      stockIn: TX.stockIn,
      stockOut: TX.stockOut,
      warehouse: TX.warehouse,
      location: TX.location,
    };

    const changes: Record<string, unknown> = { ...(req.payload?.changes ?? {}) };
    if (live.kind.trim().toUpperCase() === 'RETURN'
        && (changes.warehouse !== undefined || changes.location !== undefined)) {
      const warehouse = String(changes.warehouse ?? live.warehouse).trim();
      const location = String(changes.location ?? live.location).trim();
      if (!RETURN_WAREHOUSES.includes(warehouse)) {
        throw new Error(
          `A return goes to ${RETURN_WAREHOUSES.join(' or ')} only.`);
      }

      if (warehouse === 'WH-05') {
        changes.location = RETURN_LOCATION;
      } else if (!WAREHOUSE_LOCATIONS[warehouse]?.includes(location)) {
        throw new Error(`Choose a valid location inside ${warehouse} for this return.`);
      }
    }

    for (const [field, value] of Object.entries(changes)) {
      const col = allowed[field];
      if (col === undefined) continue;

      const cell = (field === 'stockIn' || field === 'stockOut')
        ? (Number(value) || '')
        : WarehouseSheetClient.safe(value);

      await this.sheet.write(
        TX_TAB, `${colLetter(col)}${rowNumber}:${colLetter(col)}${rowNumber}`, [[cell]]);
    }
  }

  /** One ledger row, as the screen and the snapshot see it. */
  private async rowAt(rowNumber: number) {
    const values = await this.sheet.read(TX_TAB, `${rowNumber}:${rowNumber}`);
    const r = values[0];
    if (!r || !String(r[TX.itemName] ?? '').trim()) return null;
    return {
      rowNumber,
      date: String(r[TX.date] ?? ''),
      item: String(r[TX.itemName] ?? '').trim(),
      nationalOrder: String(r[TX.nationalOrder] ?? '').trim(),
      globalOrder: String(r[TX.globalOrder] ?? '').trim(),
      patch: String(r[TX.patch] ?? '').trim(),
      stockIn: Number(r[TX.stockIn] ?? 0) || 0,
      stockOut: Number(r[TX.stockOut] ?? 0) || 0,
      warehouse: String(r[TX.warehouse] ?? '').trim(),
      location: String(r[TX.location] ?? '').trim(),
      kind: String(r[TX.kind] ?? '').trim(),
      enteredBy: String(r[TX.enteredBy] ?? '').trim(),
    };
  }
}

/** 0 → A. */
function colLetter(index: number): string {
  let n = index, out = '';
  do { out = String.fromCharCode(65 + (n % 26)) + out; n = Math.floor(n / 26) - 1; }
  while (n >= 0);
  return out;
}