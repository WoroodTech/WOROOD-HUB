/**
 * Return issues and the patch log, in PostgreSQL.
 *
 * Phase 5 step 2e. Every operation `WarehouseReturnsService` performs, against
 * `wh_return_issues`, `wh_patches` and `wh_patch_comments` instead of against
 * three spreadsheet tabs.
 *
 * **Wired to nothing.** `WarehouseReturnsService` still owns the twelve
 * endpoints and still writes to the sheet. No dual write, no flag.
 *
 * ---
 *
 * ## What the sheet made hard, and the schema makes easy
 *
 * The Sheets implementation reads a whole tab to find one row, writes a
 * cell range by row number, and keeps a `comment_count` column in step with
 * a separate tab by hand. Three of its four known sharp edges come from
 * that, and none of them survives the move:
 *
 * - **`updateIssue` reads column B alone** to find a row number, because
 *   reading every column of every row to locate one was passing nginx's
 *   sixty seconds and returning 504 while the change had gone through. Here
 *   it is a `WHERE reference = $1`.
 * - **`comment()` increments `comment_count` as a second write.** If it
 *   fails, the count and the conversation disagree for ever. Here they are
 *   one transaction, and the count is checkable against
 *   `count(wh_patch_comments)` whenever anybody doubts it.
 * - **The patch serial is `MAX(serial) + 1` over the tab**, read then
 *   written, which two sends at once both pass. Here it is
 *   `wh_serials.patch_log`, advanced by a single `UPDATE … RETURNING` inside
 *   the transaction that uses it.
 *
 * ## What is carried over exactly
 *
 * Every refusal, every state machine, every default. In particular:
 *
 * - a comment is required to resolve an issue — *"an issue marked Resolved
 *   with nothing said is indistinguishable from one somebody clicked by
 *   accident"*;
 * - anything that is not the word `Resolved` is Open, including a blank;
 * - `save` opens or reopens a patch row, `print` only counts a reprint and
 *   never creates one;
 * - reopening clears the two settlement columns, because a patch reading
 *   Complete with new orders on it tells Quality somebody has checked work
 *   nobody has seen;
 * - the four status words, moved in the Apps Script's order: `Sent` →
 *   `Complete`, `Sent` → `Issue reported`, `Issue reported` → `Resolved`.
 */
import {
  BadRequestException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { DateTime } from 'luxon';
import { one, query, tx } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import { WAREHOUSE_LOCATIONS } from '../sheets/tabs';

const TZ = 'Africa/Cairo';

/** The four words the patch column holds, in the order they are reached. */
export const PATCH_STATUS = ['Sent', 'Complete', 'Issue reported', 'Resolved'] as const;
export type PatchStatus = (typeof PATCH_STATUS)[number];

@Injectable()
export class WarehouseReturnsPgService {
  private readonly log = new Logger('WarehouseReturnsPg');

  constructor(private readonly audit?: AuditService) {}

  /* -------------------------------------------------- return issues -- */

  /**
   * Issues, newest first, capped at 300.
   *
   * The cap is the Sheets implementation's: this is a working list, and
   * anybody who needs the hundredth-oldest issue is looking for something
   * specific and should search for it.
   */
  async issues(filter: { status?: string; q?: string } = {}) {
    const q = (filter.q ?? '').trim().toLowerCase();
    const rows = await query<any>(
      `SELECT r.reference, r.reported_at, r.order_no, r.order_type, r.patch,
              r.shipped, r.returned, r.unexpected,
              COALESCE(w.code, r.legacy_warehouse, '')  AS warehouse,
              COALESCE(l.name, r.legacy_location, '')   AS location,
              COALESCE(r.reported_by, '')               AS entered_by,
              COALESCE(r.legacy_attachment_url, '')     AS attachment,
              r.status, COALESCE(r.comment, '') AS comment,
              COALESCE(r.handled_by, '') AS handled_by, r.handled_at,
              r.legacy_source_row
         FROM wh_return_issues r
         LEFT JOIN wh_warehouses w ON w.id = r.warehouse_id
         LEFT JOIN wh_locations  l ON l.id = r.location_id
        ORDER BY r.reported_at DESC NULLS LAST, r.created_at DESC`);

    const out: any[] = [];
    for (const r of rows) {
      const issue = {
        /* The sheet's row number, where this came from one. Kept in the
           shape because the response contract holds across the migration. */
        rowNumber: r.legacy_source_row ?? 0,
        id: r.reference,
        loggedAt: r.reported_at ?? '',
        order: r.order_no ?? '',
        orderType: r.order_type ?? '',
        shippedPatch: r.patch ?? '',
        shippedItems: r.shipped ?? '',
        returnedItems: r.returned ?? '',
        unexpectedItems: r.unexpected ?? '',
        warehouse: r.warehouse,
        location: r.location,
        enteredBy: r.entered_by,
        attachment: r.attachment,
        /* Anything that is not the word Resolved is open. A blank status on
           a hand-added row should not hide an issue nobody has looked at. */
        status: String(r.status ?? '').trim() === 'Resolved' ? 'Resolved' : 'Open',
        comment: r.comment,
        handledBy: r.handled_by,
        handledAt: r.handled_at ?? '',
      };

      if (filter.status && issue.status !== filter.status) continue;
      if (q) {
        const haystack = [
          issue.order, issue.shippedPatch, issue.shippedItems,
          issue.returnedItems, issue.unexpectedItems, issue.enteredBy,
        ].join(' ').toLowerCase();
        if (!haystack.includes(q)) continue;
      }
      out.push(issue);
      if (out.length >= 300) break;
    }
    return out;
  }

  /** How many are still open — the number on the tab. */
  async openCount() {
    const r = await one<any>(
      `SELECT count(*)::int n FROM wh_return_issues
        WHERE COALESCE(btrim(status),'') <> 'Resolved'`);
    return { open: Number(r!.n) };
  }

  /**
   * Log an issue.
   *
   * Three counts rather than one description, because "the return was wrong"
   * is not something anybody can act on later.
   */
  async logIssue(p: Principal, dto: {
    order: string; orderType?: string; shippedPatch?: string;
    shippedItems: string; returnedItems: string; unexpectedItems?: string;
    warehouse: string; location?: string; attachment?: string;
  }) {
    const order = String(dto.order ?? '').trim();
    if (!order) throw new BadRequestException('Enter the order number.');

    const shipped = String(dto.shippedItems ?? '').trim();
    const returned = String(dto.returnedItems ?? '').trim();
    if (!shipped && !returned) {
      throw new BadRequestException(
        'Say what was shipped and what came back — otherwise there is no issue to look at.');
    }

    const warehouse = String(dto.warehouse ?? '').trim();
    const location = String(dto.location ?? '').trim();
    const known = WAREHOUSE_LOCATIONS[warehouse];
    if (known === undefined) {
      throw new BadRequestException(`${warehouse} is not a warehouse.`);
    }
    if (known.length && location && !known.includes(location)) {
      throw new BadRequestException(`"${location}" is not a location in ${warehouse}.`);
    }

    /* `RI-20261113-4821`: the date makes it readable, the suffix makes two
       logged in the same second distinct. The unique index on `reference`
       is what makes that a guarantee rather than a hope. */
    const now = DateTime.now().setZone(TZ);
    const id = `RI-${now.toFormat('yyyyLLdd')}-`
      + String(Math.floor(Math.random() * 10000)).padStart(4, '0');

    await tx(async (c) => {
      const place = await resolvePlace(c, warehouse, location);
      await c.query(
        `INSERT INTO wh_return_issues
           (reference, reported_at, order_no, order_type, patch,
            shipped, returned, unexpected,
            warehouse_id, location_id, legacy_warehouse, legacy_location,
            reported_by, reported_by_email, legacy_attachment_url, status)
         VALUES ($1, now(), $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'Open')`,
        [id, order, dto.orderType ?? null, dto.shippedPatch ?? null,
          shipped, returned, dto.unexpectedItems ?? null,
          place.warehouseId, place.locationId, warehouse, location || null,
          p.fullName ?? null, p.email ?? null, dto.attachment || null]);
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.returns.log',
      entityType: 'warehouse_return_issue', entityId: id,
      payload: { order, warehouse, hasPhoto: !!dto.attachment },
    });

    return { ok: true, id };
  }

  /**
   * Which patch an order went out on.
   *
   * The newest matching movement wins: an order sent twice was reshipped,
   * and a return is almost always against the later patch.
   *
   * Reads the ledger, which after step 2d is `wh_movements`. Local and
   * global order numbers live in different columns and a return knows only
   * the number it was given, so both are tried, with the hash ignored.
   */
  async patchForOrder(order: string) {
    const want = String(order ?? '').trim().replace(/^#/, '').toLowerCase();
    if (!want) return { patch: null as string | null };

    const r = await one<any>(
      `SELECT m.patch, COALESCE(m.kind,'') AS kind
         FROM wh_movements m
        WHERE COALESCE(btrim(m.patch),'') <> ''
          AND (lower(btrim(regexp_replace(COALESCE(m.national_order,''),'^#',''))) = $1
            OR lower(btrim(regexp_replace(COALESCE(m.global_order,''),'^#',''))) = $1)
        ORDER BY m.business_date DESC NULLS LAST, m.posted_at DESC
        LIMIT 1`, [want]);

    return r ? { patch: r.patch as string, kind: r.kind as string }
      : { patch: null as string | null };
  }

  /**
   * Close an issue with a comment, or reopen one.
   *
   * A comment is required to close. Reopening keeps whatever comment is
   * already there rather than clearing it — the same `comment || existing`
   * the Sheets path writes, expressed as `COALESCE(NULLIF($2,''), comment)`.
   */
  async updateIssue(p: Principal, dto: {
    id: string; status: 'Open' | 'Resolved'; comment?: string;
  }) {
    const want = String(dto.id ?? '').trim();
    if (!want) throw new BadRequestException('Which issue?');

    const comment = String(dto.comment ?? '').trim();
    if (dto.status === 'Resolved' && !comment) {
      throw new BadRequestException('Say what was done before closing it.');
    }

    const updated = await one<any>(
      `UPDATE wh_return_issues
          SET status     = $2,
              comment    = COALESCE(NULLIF($3,''), comment),
              handled_by = $4,
              handled_at = now()
        WHERE lower(reference) = lower($1)
        RETURNING reference`,
      [want, dto.status === 'Resolved' ? 'Resolved' : 'Open',
        comment, p.fullName ?? p.email ?? '']);

    if (!updated) throw new NotFoundException('No such issue.');

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse',
      action: dto.status === 'Resolved'
        ? 'warehouse.returns.resolve' : 'warehouse.returns.reopen',
      entityType: 'warehouse_return_issue', entityId: updated.reference,
      payload: { comment },
    });

    return { ok: true };
  }

  /* ------------------------------------------------------ patch log -- */

  /** Batch sheets sent out, newest activity first. */
  async patches(filter: { status?: string } = {}) {
    const rows = await query<any>(
      `SELECT p.patch_no, p.first_sent_at, p.last_sent_at,
              COALESCE(p.sent_by,'') AS sent_by,
              COALESCE(p.times_sent,0) AS times_sent,
              COALESCE(p.orders,0) AS orders,
              COALESCE(p.units,0) AS units,
              COALESCE(NULLIF(btrim(p.status),''),'Open') AS status,
              COALESCE(p.closed_by,'') AS closed_by, p.closed_at,
              COALESCE(p.comment_count,0) AS comment_count,
              COALESCE(p.serial::text,'') AS serial,
              p.legacy_source_row
         FROM wh_patches p
        ORDER BY p.last_sent_at DESC NULLS LAST, p.created_at DESC`);

    return rows
      .map((r) => ({
        rowNumber: r.legacy_source_row ?? 0,
        patch: r.patch_no,
        firstSent: r.first_sent_at ?? '',
        lastSent: r.last_sent_at ?? '',
        sentBy: r.sent_by,
        /* More than one send is usually a reprint, and occasionally a
           mistake worth noticing. */
        timesSent: Number(r.times_sent),
        orders: Number(r.orders),
        units: Number(r.units),
        status: r.status,
        closedBy: r.closed_by,
        closedAt: r.closed_at ?? '',
        comments: Number(r.comment_count),
        serial: r.serial,
      }))
      .filter((e) => !filter.status || e.status === filter.status);
  }

  /**
   * Register a patch sheet as sent.
   *
   * Two different events share this call, and the difference matters:
   *
   * - `save` — the keeper saved orders onto the patch. This opens the row,
   *   and reopens one Quality had already closed, because more orders on a
   *   closed patch is work nobody has checked.
   * - `print` — somebody printed the sheet. It counts a reprint and never
   *   opens a row: printing a patch is not the same as producing one, and a
   *   log where printing creates entries fills up with patches that were
   *   only ever looked at.
   */
  async recordPatchSent(p: Principal, dto: {
    patch: string; how?: 'save' | 'print'; orders?: number; units?: number;
  }) {
    const patch = String(dto.patch ?? '').trim().replace(/^#/, '');
    if (!patch) throw new BadRequestException('Which patch?');
    const how = dto.how === 'print' ? 'print' : 'save';
    const name = p.fullName ?? p.email ?? '';

    const out = await tx(async (c) => {
      /* Locked, so two sends of one patch serialise rather than both
         reading the same times_sent and both writing it back plus one. */
      const found = await c.query(
        `SELECT id, status, times_sent, orders, units, serial
           FROM wh_patches WHERE lower(patch_no) = lower($1) FOR UPDATE`,
        [patch]);
      const row = found.rows[0];

      /* Printing a patch that is not in the log leaves the log alone and
         says so, rather than inventing a row for a sheet nobody saved. */
      if (!row && how === 'print') {
        return { ok: true, status: '', serial: 0, times: 0, created: false };
      }

      if (!row) {
        const serial = await allocatePatchSerial(c);
        await c.query(
          `INSERT INTO wh_patches
             (patch_no, serial, first_sent_at, last_sent_at,
              sent_by, sent_by_email, times_sent, orders, units,
              status, comment_count)
           VALUES ($1,$2, now(), now(), $3,$4, 0,$5,$6,'Sent',0)`,
          [patch, serial, name, p.email ?? null,
            Number(dto.orders) || 0, Number(dto.units) || 0]);
        return { ok: true, status: 'Sent', serial, times: 0, created: true };
      }

      const was = String(row.status ?? '').trim();

      /*
       * The keeper added orders to a patch Quality had already closed.
       *
       * It opens again, and the two settlement columns are cleared with it:
       * a patch that reads Complete with new orders on it tells Quality that
       * somebody has checked work nobody has seen.
       */
      const reopened = how === 'save' && (was === 'Complete' || was === 'Resolved');

      /* A row from before the serial column existed gets one now. */
      let mine = Number(row.serial) || 0;
      if (!mine) mine = await allocatePatchSerial(c);

      const times = (Number(row.times_sent) || 0) + (how === 'print' ? 1 : 0);

      await c.query(
        `UPDATE wh_patches
            SET last_sent_at = now(),
                times_sent   = $2,
                orders       = $3,
                units        = $4,
                serial       = $5,
                status       = CASE WHEN $6 THEN 'Sent' ELSE status END,
                first_sent_at = CASE WHEN $6 THEN now() ELSE first_sent_at END,
                sent_by      = CASE WHEN $6 THEN $7 ELSE sent_by END,
                closed_by    = CASE WHEN $6 THEN NULL ELSE closed_by END,
                closed_at    = CASE WHEN $6 THEN NULL ELSE closed_at END
          WHERE id = $1`,
        [row.id, times,
          Number(dto.orders) || Number(row.orders) || 0,
          Number(dto.units) || Number(row.units) || 0,
          mine, reopened, name]);

      return {
        ok: true, status: reopened ? 'Sent' : was,
        serial: mine, times, created: false, reopened,
      };
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.patch.sent',
      entityType: 'warehouse_patch', entityId: patch,
      payload: { how, created: out.created, serial: out.serial },
    });
    return out;
  }

  /** The conversation on one patch, oldest first. */
  async comments(patch: string) {
    const rows = await query<any>(
      `SELECT c.at, COALESCE(c.by_name,'') AS by, COALESCE(c.body,'') AS body
         FROM wh_patch_comments c
         LEFT JOIN wh_patches p ON p.id = c.patch_id
        WHERE lower(COALESCE(p.patch_no, c.legacy_patch)) = lower($1)
        ORDER BY c.at NULLS FIRST, c.id`,
      [String(patch ?? '').trim()]);
    return rows.map((r) => ({ at: r.at ?? '', by: r.by, comment: r.body }));
  }

  /**
   * Add a comment to a patch.
   *
   * The comment and the count on the patch row go in **one transaction**.
   * In the Sheets path they are two writes, and a failure between them
   * leaves the list showing a conversation the count denies for ever.
   */
  async comment(p: Principal, patch: string, text: string) {
    const name = String(patch ?? '').trim();
    const body = String(text ?? '').trim();
    if (!name) throw new BadRequestException('Which patch?');
    if (!body) throw new BadRequestException('Write something.');

    await tx(async (c) => {
      const found = await c.query(
        `SELECT id FROM wh_patches WHERE lower(patch_no) = lower($1) FOR UPDATE`,
        [name]);
      const patchId = found.rows[0]?.id ?? null;

      await c.query(
        `INSERT INTO wh_patch_comments
           (patch_id, legacy_patch, at, by_email, by_name, body)
         VALUES ($1,$2, now(), $3,$4,$5)`,
        [patchId, patchId ? null : name, p.email ?? null, p.fullName ?? null, body]);

      /*
       * Kept from the count rather than incremented, so the number cannot
       * drift from the rows it describes however this is reached.
       */
      if (patchId) {
        await c.query(
          `UPDATE wh_patches SET comment_count =
             (SELECT count(*) FROM wh_patch_comments WHERE patch_id = $1)
            WHERE id = $1`, [patchId]);
      }
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.patch.comment',
      entityType: 'warehouse_patch', entityId: name, payload: {},
    });
    return { ok: true };
  }

  /**
   * Move a patch along its cycle.
   *
   * `Sent` → `Complete` when the warehouse has checked it and everything was
   * right; `Sent` → `Issue reported` when it was not; `Issue reported` →
   * `Resolved` once a manager has dealt with it. Those are the four words
   * the sheet holds, and the Apps Script moves between them in that order.
   *
   * The order matters: completing a patch that already has a problem
   * reported on it would bury the problem rather than answer it.
   */
  async setPatchStatus(p: Principal, patch: string, status: PatchStatus) {
    const want = String(patch ?? '').trim();

    const entry = await tx(async (c) => {
      const found = await c.query(
        `SELECT id, patch_no, COALESCE(NULLIF(btrim(status),''),'') AS status
           FROM wh_patches WHERE lower(patch_no) = lower($1) FOR UPDATE`,
        [want]);
      if (!found.rows.length) {
        throw new NotFoundException('This patch was never sent.');
      }
      const row = found.rows[0];
      const from = row.status;

      if (status === 'Complete' && from !== 'Sent') {
        throw new BadRequestException(`That patch is ${from || 'not sent'}.`);
      }
      if (status === 'Issue reported' && from !== 'Sent') {
        throw new BadRequestException(`That patch is ${from || 'not sent'}.`);
      }
      if (status === 'Resolved' && from !== 'Issue reported') {
        throw new BadRequestException('Nothing was reported on that patch.');
      }

      /* Who settled it and when, for the two states that settle something. */
      const settles = status === 'Complete' || status === 'Resolved';
      await c.query(
        `UPDATE wh_patches
            SET status = $2,
                closed_by = CASE WHEN $3 THEN $4 ELSE NULL END,
                closed_at = CASE WHEN $3 THEN now() ELSE NULL END
          WHERE id = $1`,
        [row.id, status, settles, p.fullName ?? p.email ?? '']);
      return row;
    });

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.patch.status',
      entityType: 'warehouse_patch', entityId: entry.patch_no,
      payload: { status },
    });
    return { ok: true };
  }
}

/* ======================================================== plumbing === */

/**
 * The patch log's running number.
 *
 * `MAX(serial) + 1` over the tab in the Sheets path — a read then a write,
 * which two sends at once both pass. Here it is the counter `0052` already
 * seeds, advanced by one `UPDATE … RETURNING` inside the caller's
 * transaction, so a send that rolls back gives its number back.
 */
async function allocatePatchSerial(c: any): Promise<number> {
  const r = await c.query(
    `UPDATE wh_serials SET next_value = next_value + 1
      WHERE scope = 'patch_log' RETURNING next_value - 1 AS taken`);
  if (!r.rows.length) {
    throw new Error(
      'The patch log counter is missing from wh_serials. It is seeded by '
      + '0052 and re-seeded by the backfill.');
  }
  return Number(r.rows[0].taken);
}

/** A warehouse and location by name, with the legacy text kept either way. */
async function resolvePlace(c: any, warehouse: string, location: string) {
  const r = await c.query(
    `SELECT w.id AS warehouse_id, l.id AS location_id
       FROM wh_warehouses w
       LEFT JOIN wh_locations l
              ON l.warehouse_id = w.id AND l.name = NULLIF($2,'')
      WHERE w.code = $1`, [warehouse, location]);
  return {
    warehouseId: r.rows[0]?.warehouse_id ?? null,
    locationId: r.rows[0]?.location_id ?? null,
  };
}
