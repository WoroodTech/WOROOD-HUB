/**
 * Edits and deletes that wait for a manager — against an append-only ledger.
 *
 * Phase 5 step 2e. Somebody who can post a movement cannot quietly change
 * one afterwards: the ledger is what stock is counted against, and a
 * correction that nobody saw is indistinguishable from a mistake nobody
 * caught.
 *
 * **Wired to nothing.** `WarehouseApprovalsService` still owns the four
 * endpoints and still writes to the sheet.
 *
 * ---
 *
 * ## The one real difference from the Sheets path
 *
 * `wh_movements` is **append-only**. The Sheets implementation blanks a
 * row's quantity columns for a delete and overwrites cells for an edit;
 * neither is available here, and neither should be.
 *
 *   DELETE  → one **reversal**: a new movement with the quantities swapped
 *             and `reversal_of` pointing at the original.
 *   EDIT    → a reversal **and** a replacement carrying the corrected
 *             values. Both, or neither.
 *
 * The original row is never touched. What the ledger then says is: this
 * movement happened, it was wrong, and here is what it should have been —
 * which is more than the Sheet could say, because there the first of those
 * three facts was erased to record the third.
 *
 * ## What stops a correction happening twice
 *
 * Three things, each for a different failure:
 *
 * - **The claim.** `UPDATE … WHERE status = 'PENDING'` is one statement, so
 *   two managers pressing together produce one winner and one "already
 *   decided". Carried over unchanged.
 * - **The unique index** `wh_movements_one_reversal_idx`. A movement is
 *   reversed at most once, whatever reaches the database and however it gets
 *   there. A retry that slips past the claim still cannot take the stock out
 *   twice.
 * - **The transaction.** The reversal and the replacement are one
 *   transaction, so an edit cannot leave the stock removed and not put back.
 *
 * ## The target
 *
 * `target_ref` holds the **movement's uuid**, not a spreadsheet row number.
 * A row number is a position, and positions move; `source_row` is 0 for
 * every movement the application itself wrote, so it cannot identify one at
 * all. A movement that came from the Sheet is still findable by its
 * `(source_tab, source_row)` pair — explicitly, through `resolveSheetRow`,
 * and only where exactly one movement matches.
 *
 * The API contract change this implies is documented in
 * `ITEM_CODE_TRANSITION.md`'s sibling section of the roadmap; nothing here
 * touches a route or a screen.
 */
import {
  BadRequestException, ForbiddenException, Injectable, Logger,
  NotFoundException,
} from '@nestjs/common';
import { one, query, tx } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import {
  ApprovalRequestInput, assertIdentifiesAMovement, assertKind, requireReason,
} from './approvals-rules';
import {
  RETURN_LOCATION, RETURN_WAREHOUSES, WAREHOUSE_LOCATIONS,
} from '../sheets/tabs';

/** The fields an edit may change. Anything else is refused, not ignored. */
const EDITABLE = [
  'item', 'nationalOrder', 'globalOrder', 'patch',
  'stockIn', 'stockOut', 'warehouse', 'location',
] as const;
type Editable = (typeof EDITABLE)[number];

@Injectable()
export class WarehouseApprovalsPgService {
  private readonly log = new Logger('WarehouseApprovalsPg');

  constructor(private readonly audit?: AuditService) {}

  /* -------------------------------------------------------- request -- */

  /**
   * Ask for a movement to be corrected or removed.
   *
   * The snapshot is stored with the request: a manager deciding it tomorrow
   * should see what the requester saw. In the Sheet that mattered because
   * the row could change underneath; here the movement is immutable, so the
   * snapshot is a convenience — and the hazard it guarded against becomes
   * *"has this already been reversed"*, which is checked at apply time.
   */
  async request(p: Principal, dto: ApprovalRequestInput) {
    assertKind(dto.kind);
    assertIdentifiesAMovement(dto);

    /*
     * A movement id if one was given; otherwise the movement that came from
     * that sheet row.
     *
     * The fallback is what keeps the existing screen working on the day
     * writes switch. It sends `rowNumber`, and every movement the backfill
     * imported still carries the row it came from, so the handle it has is
     * still a handle. A movement the application wrote has no sheet row —
     * but nothing posted after the switch is reachable by row anyway, and by
     * then `pending()` and the movement list both carry the id.
     */
    let movementId = String(dto.movementId ?? '').trim();
    if (!movementId && Number.isInteger(dto.rowNumber)) {
      const hit = await one<any>(
        `SELECT id FROM wh_movements WHERE source_row = $1
          ORDER BY posted_at DESC LIMIT 1`, [dto.rowNumber]);
      if (!hit) {
        throw new NotFoundException(
          `No movement came from ledger row ${dto.rowNumber}.`);
      }
      movementId = hit.id as string;
    }
    if (!isUuid(movementId)) {
      throw new BadRequestException(
        'That is not a movement. A correction names the movement it changes '
        + 'by its id.');
    }

    const reason = requireReason(dto.reason);

    const current = await this.movement(movementId);
    if (!current) throw new NotFoundException('That movement is not in the ledger.');

    if (dto.kind === 'EDIT') {
      const changes = dto.changes ?? {};
      const unknown = Object.keys(changes)
        .filter((k) => !(EDITABLE as readonly string[]).includes(k));
      if (unknown.length) {
        /* Refused rather than dropped. The Sheets path skips a field it does
           not recognise, so a request to change something uneditable is
           approved and then silently does nothing. */
        throw new BadRequestException(
          `Cannot change ${unknown.join(', ')}. An edit may change: `
          + `${EDITABLE.join(', ')}.`);
      }
      if (!Object.keys(changes).length) {
        throw new BadRequestException('An edit has to change something.');
      }
    }

    const row = await one<any>(
      `INSERT INTO wh_approvals (kind, requested_by, target_ref, payload, reason)
       VALUES ($1,$2,$3,$4::jsonb,$5) RETURNING id`,
      [dto.kind, p.id, movementId,
        JSON.stringify({ changes: dto.changes ?? {}, snapshot: current }),
        reason]);

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.approval.request',
      entityType: 'warehouse_approval', entityId: row!.id,
      payload: { kind: dto.kind, movementId },
    });
    return { ok: true, id: row!.id as string };
  }

  /* --------------------------------------------------------- reads --- */

  /** What is waiting. */
  async pending() {
    const rows = await query<any>(
      `SELECT a.id, a.kind, a.target_ref, a.payload, a.reason, a.requested_at,
              COALESCE(u.full_name,'') AS requested_by_name, a.requested_by
         FROM wh_approvals a
         LEFT JOIN core_users u ON u.id = a.requested_by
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
   * What was edited, or what was deleted.
   *
   * Read from `wh_movement_corrections`, which assembles it from the
   * approval and the movements it produced. The Sheet keeps a separate
   * `App Change Log` tab; a second copy of who decided what is a second
   * thing to keep in step, and the approval already holds all of it.
   */
  async changes(action: 'Edit' | 'Delete', limit = 200) {
    const rows = await query<any>(
      `SELECT c.*, COALESCE(ru.full_name,'') AS requested_by_name,
              COALESCE(du.full_name,'') AS decided_by_name,
              COALESCE(i.name,'') AS item
         FROM wh_movement_corrections c
         LEFT JOIN core_users ru ON ru.id = c.requested_by
         LEFT JOIN core_users du ON du.id = c.decided_by
         LEFT JOIN wh_movements m ON m.id = c.original_id
         LEFT JOIN cat_items i ON i.id = m.item_id
        WHERE c.status = 'APPROVED' AND c.kind = $1
        ORDER BY c.decided_at DESC NULLS LAST
        LIMIT $2`, [action.toUpperCase(), Math.min(limit, 1000)]);

    return rows.map((r) => ({
      at: r.decided_at ?? '',
      action: r.kind === 'EDIT' ? 'Edit' : 'Delete',
      by: r.decided_by_name,
      kind: r.original_kind ?? '',
      reference: r.original_id ?? '',
      item: r.item,
      before: `${r.original_in ?? 0} in / ${r.original_out ?? 0} out`,
      after: r.replacement_id
        ? `${r.replacement_in ?? 0} in / ${r.replacement_out ?? 0} out`
        : 'removed',
      requestedBy: r.requested_by_name,
      approvedBy: r.decided_by_name,
      approvedAt: r.decided_at ?? '',
      reversalId: r.reversal_id ?? '',
      replacementId: r.replacement_id ?? '',
    }));
  }

  /**
   * Find the movement a Sheet row became.
   *
   * For the cutover only, and deliberately strict: it resolves a
   * `(tab, row)` pair to exactly one movement, and refuses rather than
   * guessing if there is none or more than one. An old approval naming row
   * 4,521 must not be allowed to silently mean whatever is at that index
   * now.
   */
  async resolveSheetRow(tab: string, row: number): Promise<string> {
    const hits = await query<any>(
      `SELECT id FROM wh_movements
        WHERE source_tab = $1 AND source_row = $2`,
      [String(tab ?? '').trim(), Number(row)]);
    if (!hits.length) {
      throw new NotFoundException(
        `No movement was imported from ${tab} row ${row}.`);
    }
    if (hits.length > 1) {
      throw new BadRequestException(
        `${tab} row ${row} produced ${hits.length} movements, so it does not `
        + 'identify one. Name the movement itself.');
    }
    return hits[0].id as string;
  }

  /* --------------------------------------------------------- decide -- */

  /**
   * Decide one.
   *
   * The claim and the status change are one statement: two managers pressing
   * together produce one winner and one "already decided", rather than two
   * applications of the same change.
   */
  async decide(p: Principal, id: string, approve: boolean, note?: string) {
    /*
     * Refuse a self-decision **before** claiming it.
     *
     * `wh_approvals` has a constraint that refuses `decided_by =
     * requested_by`, which is the real guard and the right place for it. But
     * the claim statement is what sets `decided_by`, so the constraint fires
     * *inside* the claim — and a check written after it is unreachable. The
     * requester gets a raw constraint violation instead of a sentence.
     *
     * Read first, then claim. The constraint still has the last word if
     * anything slips between the two.
     */
    const asked = await one<any>(
      `SELECT requested_by, status FROM wh_approvals WHERE id = $1`, [id]);
    if (!asked) throw new NotFoundException('No such request.');
    if (asked.requested_by === p.id) {
      throw new ForbiddenException(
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
        throw new ForbiddenException(
          'You raised this request, so somebody else has to decide it.');
      }
      throw new BadRequestException('That request has already been decided.');
    }

    /* The constraint is the real guard; this catches it before the write so
       the message is one somebody can act on. */
    if (claimed.requested_by === p.id) {
      await query(
        `UPDATE wh_approvals SET status='PENDING', decided_by=NULL WHERE id=$1`,
        [id]);
      throw new ForbiddenException(
        'You raised this request, so somebody else has to decide it.');
    }

    const text = String(note ?? '').trim();

    if (!approve) {
      await query(
        `UPDATE wh_approvals
            SET status='REJECTED', decided_at=now(), decision_note=$2
          WHERE id=$1`, [id, text || null]);
      await this.audit?.write({
        actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.approval.reject',
        entityType: 'warehouse_approval', entityId: id, payload: { note: text },
      });
      return { ok: true, status: 'REJECTED' as const };
    }

    let applied: { reversalId: string; replacementId: string | null };
    try {
      applied = await this.apply(p, claimed);
    } catch (e: any) {
      /*
       * Recorded as failed rather than left in `PROCESSING`.
       *
       * A request stuck mid-apply is invisible: not pending, so nobody sees
       * it, and not decided, so nothing happened. Saying it failed puts it
       * back in front of a person.
       */
      await query(
        `UPDATE wh_approvals
            SET status='FAILED', decided_at=now(), decision_note=$2
          WHERE id=$1`,
        [id, `Could not apply: ${String(e?.message ?? e).slice(0, 400)}`]);
      throw new BadRequestException(
        `Approved, but it could not be applied: ${e?.message ?? e}`);
    }

    await query(
      `UPDATE wh_approvals
          SET status='APPROVED', decided_at=now(), decision_note=$2,
              payload = payload || $3::jsonb
        WHERE id=$1`,
      [id, text || null, JSON.stringify({
        reversalId: applied.reversalId,
        replacementId: applied.replacementId,
      })]);

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.approval.approve',
      entityType: 'warehouse_approval', entityId: id,
      payload: {
        kind: claimed.kind, movementId: claimed.target_ref,
        reversalId: applied.reversalId, replacementId: applied.replacementId,
      },
    });

    /* No cache to invalidate: the balance came from the table the reversal
       just went into. */
    return {
      ok: true, status: 'APPROVED' as const,
      reversalId: applied.reversalId, replacementId: applied.replacementId,
    };
  }

  /* ---------------------------------------------------------- apply -- */

  /**
   * Write the correction.
   *
   * **One transaction.** A delete is a reversal; an edit is a reversal and a
   * replacement, and an edit that wrote one without the other would either
   * remove stock that is still there or double stock that is not.
   *
   * The approving manager's identity goes on both new movements, not the
   * requester's: they are the person who decided the stock should move.
   */
  private async apply(p: Principal, req: any) {
    const movementId = String(req.target_ref ?? '');
    if (!isUuid(movementId)) {
      throw new Error(
        `this request names "${movementId}", which is not a movement id. `
        + 'Requests raised against a spreadsheet row have to be resolved '
        + 'first — see resolveSheetRow.');
    }

    return tx(async (c) => {
      const orig = (await c.query(
        `SELECT * FROM wh_movements WHERE id = $1 FOR UPDATE`,
        [movementId])).rows[0];
      if (!orig) throw new Error('that movement is no longer in the ledger');

      /*
       * Already corrected.
       *
       * This is the append-only equivalent of the Sheets path's snapshot
       * check: there, rows could be inserted and row 4,521 become a
       * different movement; here the movement cannot change, but it can
       * already have been reversed — by this request applied twice, or by
       * another request raised against the same row.
       *
       * The unique index refuses the second reversal regardless. This is the
       * message that says why, instead of a constraint violation.
       */
      const already = (await c.query(
        `SELECT id FROM wh_movements WHERE reversal_of = $1`, [movementId])).rows[0];
      if (already) {
        throw new Error(
          'that movement has already been corrected, so this would reverse '
          + 'it twice. Raise a new request against the corrected movement.');
      }

      const by = p.fullName ?? p.email ?? '';

      /* The reversal: the same movement, the other way round. */
      const reversal = (await c.query(
        `INSERT INTO wh_movements
           (business_date, item_id, warehouse_id, location_id, kind,
            qty_in, qty_out, checkpoint, national_order, global_order, patch,
            ch_po, notes, entered_by_id, entered_by_name, reversal_of)
         SELECT business_date, item_id, warehouse_id, location_id, kind,
                qty_out, qty_in, checkpoint, national_order, global_order,
                patch, ch_po, $2, $3, $4, id
           FROM wh_movements WHERE id = $1
         RETURNING id`,
        [movementId,
          `Reversed by approval ${req.id}: ${String(req.reason ?? '').slice(0, 200)}`,
          p.id ?? null, by])).rows[0];

      if (req.kind === 'DELETE') {
        return { reversalId: reversal.id as string, replacementId: null };
      }

      /* The replacement: the original, with the approved changes applied. */
      const changes = (req.payload?.changes ?? {}) as Record<Editable, unknown>;
      const next = await this.corrected(c, orig, changes);

      const replacement = (await c.query(
        `INSERT INTO wh_movements
           (business_date, item_id, warehouse_id, location_id, kind,
            qty_in, qty_out, checkpoint, national_order, global_order, patch,
            ch_po, notes, entered_by_id, entered_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING id`,
        [orig.business_date, next.itemId, next.warehouseId, next.locationId,
          orig.kind, next.qtyIn, next.qtyOut, orig.checkpoint,
          next.nationalOrder, next.globalOrder, next.patch, orig.ch_po,
          `Corrected by approval ${req.id}: `
            + `${String(req.reason ?? '').slice(0, 200)}`,
          p.id ?? null, by])).rows[0];

      return {
        reversalId: reversal.id as string,
        replacementId: replacement.id as string,
      };
    });
  }

  /**
   * The original, with the approved changes applied and checked.
   *
   * The return rule is carried over exactly: a return goes to WH-02 or WH-05
   * only, and inside WH-05 it lands on Return Check whatever was chosen.
   */
  private async corrected(
    c: any, orig: any, changes: Record<string, unknown>,
  ) {
    const has = (f: Editable) => changes[f] !== undefined;
    const str = (f: Editable, fallback: string) =>
      has(f) ? String(changes[f] ?? '').trim() : fallback;

    /* The place as it will be. */
    const currentPlace = (await c.query(
      `SELECT w.code AS warehouse, COALESCE(l.name,'') AS location
         FROM wh_warehouses w
         LEFT JOIN wh_locations l ON l.id = $2
        WHERE w.id = $1`, [orig.warehouse_id, orig.location_id])).rows[0];

    let warehouse = str('warehouse', currentPlace.warehouse);
    let location = str('location', currentPlace.location);

    if (String(orig.kind ?? '').trim().toUpperCase() === 'RETURN'
        && (has('warehouse') || has('location'))) {
      if (!RETURN_WAREHOUSES.includes(warehouse)) {
        throw new Error(
          `A return goes to ${RETURN_WAREHOUSES.join(' or ')} only.`);
      }
      if (warehouse === 'WH-05') {
        location = RETURN_LOCATION;
      } else if (!WAREHOUSE_LOCATIONS[warehouse]?.includes(location)) {
        throw new Error(
          `Choose a valid location inside ${warehouse} for this return.`);
      }
    }

    const known = WAREHOUSE_LOCATIONS[warehouse];
    if (known === undefined) throw new Error(`${warehouse} is not a warehouse.`);
    if (known.length === 0 && location) {
      throw new Error(`${warehouse} has no locations inside it.`);
    }
    if (known.length && location && !known.includes(location)) {
      throw new Error(`"${location}" is not a location in ${warehouse}.`);
    }

    const place = (await c.query(
      `SELECT w.id AS warehouse_id, l.id AS location_id
         FROM wh_warehouses w
         LEFT JOIN wh_locations l
                ON l.warehouse_id = w.id AND l.name = NULLIF($2,'')
        WHERE w.code = $1`, [warehouse, location])).rows[0];
    if (!place) throw new Error(`${warehouse} is not a warehouse.`);

    /* The item, if it is being changed. */
    let itemId = orig.item_id;
    if (has('item')) {
      const name = str('item', '');
      const hit = (await c.query(
        `SELECT COALESCE(merged_into, id) AS id FROM cat_items
          WHERE lower(btrim(regexp_replace(name,'\\s+',' ','g')))
              = lower(btrim(regexp_replace($1,'\\s+',' ','g')))
            AND excluded_at IS NULL`, [name])).rows[0];
      if (!hit) throw new Error(`"${name}" is not an item in the catalogue.`);
      itemId = hit.id;
    }

    const num = (f: Editable, fallback: number) => {
      if (!has(f)) return fallback;
      const n = Number(changes[f]);
      if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
        throw new Error(`${f} must be a whole number, 0 or more.`);
      }
      return n;
    };
    const qtyIn = num('stockIn', Number(orig.qty_in));
    const qtyOut = num('stockOut', Number(orig.qty_out));

    /* The table's own rules, stated here so the message names the field
       rather than the constraint. */
    if (qtyIn > 0 && qtyOut > 0) {
      throw new Error('A movement goes one way. Both at once is two movements.');
    }
    if (qtyIn === 0 && qtyOut === 0) {
      throw new Error(
        'A corrected movement that moves nothing is a delete — raise one.');
    }

    return {
      itemId,
      warehouseId: place.warehouse_id,
      locationId: place.location_id ?? null,
      qtyIn, qtyOut,
      nationalOrder: has('nationalOrder')
        ? (hash(str('nationalOrder', '')) || null) : orig.national_order,
      globalOrder: has('globalOrder')
        ? (hash(str('globalOrder', '')) || null) : orig.global_order,
      patch: has('patch') ? (str('patch', '') || null) : orig.patch,
    };
  }

  /** One movement, as the screen and the snapshot see it. */
  private async movement(id: string) {
    return one<any>(
      `SELECT m.id, m.business_date AS date, i.name AS item,
              COALESCE(m.national_order,'') AS "nationalOrder",
              COALESCE(m.global_order,'')   AS "globalOrder",
              COALESCE(m.patch,'')          AS patch,
              m.qty_in AS "stockIn", m.qty_out AS "stockOut",
              w.code AS warehouse, COALESCE(l.name,'') AS location,
              COALESCE(m.kind,'') AS kind,
              COALESCE(m.entered_by_name,'') AS "enteredBy",
              m.source_tab AS "sourceTab", m.source_row AS "sourceRow"
         FROM wh_movements m
         JOIN cat_items i ON i.id = m.item_id
         JOIN wh_warehouses w ON w.id = m.warehouse_id
         LEFT JOIN wh_locations l ON l.id = m.location_id
        WHERE m.id = $1`, [id]);
  }
}

/* ======================================================== plumbing === */

const isUuid = (s: string) => /^[0-9a-fA-F-]{36}$/.test(s);

/** With the hash, as Shopify names them and as the ledger holds them. */
const hash = (v: string) => (v && !v.startsWith('#') ? `#${v}` : v);
