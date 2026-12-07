/**
 * Posting stock movements to PostgreSQL.
 *
 * Phase 5 step 2d, and the piece the rest of the write path waits on:
 * `rolls.service` and `qc.service` both post through
 * `WarehouseTransactionsService.post()`, so nothing in step 2e can move
 * until this exists.
 *
 * **Wired to nothing.** `POST /warehouse/post` still queues to the sheet.
 * This is in no module's providers and no route reaches it, which is what
 * keeps the rule that matters: **exactly one system allocates receiving
 * serials at any moment.** There is no dual-write and no flag.
 *
 * ---
 *
 * ## What changes, and what deliberately does not
 *
 * The rules are the same rules — literally, from `write/posting-rules.ts`,
 * which both writers import. What changes is where the answer comes from and
 * when the work becomes durable.
 *
 * ```
 *   today     validate against a cached sheet read
 *             → enqueue n rows on wh_sheet_events
 *             → a worker writes them to Google, later, maybe
 *
 *   here      BEGIN
 *               claim the op id            -- idempotency, before any work
 *               resolve items and places   -- against the catalogue
 *               lock the source balances   -- in a fixed order
 *               check the stock            -- under that lock
 *               allocate the serial        -- UPDATE … RETURNING
 *               INSERT n movements         -- trigger projects wh_balances
 *             COMMIT
 * ```
 *
 * The posting is durable when the request returns, and the balance cannot
 * disagree with the ledger because the trigger maintains it inside the same
 * transaction.
 *
 * ## Three things done better than the Sheets path, on purpose
 *
 * 1. **Idempotency is a claim, not a check.** Today `post()` reads
 *    `wh_sheet_events` for the op id, then writes — two tabs pressing at the
 *    same moment can both pass that read. Here the op id is `INSERT`ed
 *    first: the second caller blocks on the unique index until the first
 *    commits, then finds the row and is told the posting already happened.
 *    There is no window because there is no read.
 *
 * 2. **The stock check holds.** Today the balance is read before the
 *    transaction, so two issues of 5 against a balance of 8 both pass. Here
 *    the balance row is locked `FOR UPDATE` before it is read, so the second
 *    waits and then sees 3 and is refused.
 *
 * 3. **The serial is allocated, not derived.** Today it is "the highest in
 *    the ledger plus one", read before the write, which two receivings can
 *    read at the same time. Here it is a single `UPDATE … RETURNING` on the
 *    counter, in the posting's own transaction — §2.12, *"Serial allocation
 *    — same transaction, always"*. If the posting rolls back, so does the
 *    serial.
 *
 * ## `Cancelled`
 *
 * `wh_movements` refuses `qty_in = 0 AND qty_out = 0` by CHECK — *"a
 * movement that moves nothing is not a movement"* — and `Cancelled` is
 * exactly that: a row saying an order was raised and not fulfilled.
 *
 * It is recorded as a **`wh_operations` row with its lines in the payload**
 * and no movements. The record survives, the CHECK stands, and no balance
 * moves. That is the honest place for it: it is an operation that happened,
 * not a quantity that went anywhere.
 */
import {
  BadRequestException, ForbiddenException, Injectable, Logger,
  NotFoundException,
} from '@nestjs/common';
import { DateTime } from 'luxon';
import { tx } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import { RECEIVING_WAREHOUSE, TX_TYPES, TxType, orderNumber } from '../sheets/tabs';
import {
  MovementDraft, PostInput, PostLine, assertPlaces, assertReferences,
  buildMovements, cleanLines, directionOf, normalise,
} from './posting-rules';
import { WarehouseTxWriter, PostResult } from './warehouse-writers';

/** Cairo, because a movement is dated by the day it happened there. */
const TZ = 'Africa/Cairo';


/**
 * Posting, into PostgreSQL. The other implementation of `WarehouseTxWriter`.
 */
@Injectable()
export class WarehousePgLedgerWriter extends WarehouseTxWriter {
  private readonly log = new Logger('WarehousePgLedger');

  constructor(private readonly audit?: AuditService) { super(); }

  /**
   * Post a movement.
   *
   * The order of the checks is the Sheets path's order, for the same reason:
   * everything decidable without touching the ledger is decided first.
   */
  async post(p: Principal, dto: PostInput, canManage: boolean): Promise<PostResult> {
    const type = TX_TYPES[dto.type];
    if (!type) throw new BadRequestException('That is not a kind of movement this posts.');

    if (type.managerOnly && !canManage) {
      /* Open Balance and Shortage & Over are the two that can move a balance
         with no physical movement behind them. */
      throw new ForbiddenException(
        `${type.kind} can only be posted by somebody who can manage the ledger.`);
    }

    /*
     * A Receiving always lands in WH-01 — unless it is a workshop receipt,
     * which names its own warehouse and keeps its own patch as the
     * reference. Both overwrite whatever the screen sent.
     *
     * The serial is NOT taken here. Unlike the Sheets path, which reads it
     * before the write, it is allocated inside the transaction below.
     */
    if (dto.type === 'RECEIVING') {
      dto = dto.intoWarehouse
        ? { ...dto, warehouse: dto.intoWarehouse, location: '' }
        : { ...dto, warehouse: RECEIVING_WAREHOUSE, location: '' };
    }

    /* A supplier Receiving has its serial handed out below, inside the
       transaction, so the patch is legitimately empty at this point. */
    const serverIssuesPatch = dto.type === 'RECEIVING' && !dto.intoWarehouse;

    const lines = cleanLines(dto.lines);
    assertPlaces(type, dto);
    assertReferences(type, dto, serverIssuesPatch);
    const direction = directionOf(type, dto);

    const opId = (dto.opId ?? '').trim() || null;
    const drafts = buildMovements(type, dto, lines, direction);
    const day = DateTime.now().setZone(TZ).startOf('day').toISODate();
    const by = (p.fullName ?? p.email ?? '').trim();

    const result = await tx(async (c) => {
      /* ------------------------------------------------ idempotency -- */
      if (opId) {
        const claimed = await c.query(
          `INSERT INTO wh_operations (op_id, kind, actor_id, payload)
           VALUES ($1,$2,$3,$4::jsonb)
           ON CONFLICT (op_id) DO NOTHING
           RETURNING id`,
          [opId, type.kind, p.id ?? null, JSON.stringify({
            type: dto.type, warehouse: dto.warehouse,
            location: dto.location ?? null,
            toWarehouse: dto.toWarehouse ?? null,
            lines: lines.length,
          })]);

        if (!claimed.rows.length) {
          /*
           * Somebody else has this op id. Blocked on their insert until they
           * committed, so by the time we are here their result is stored.
           *
           * Not an error: the first press worked. Saying so is friendlier
           * than a refusal that makes somebody check whether it went in.
           */
          const prior = await c.query(
            `SELECT result FROM wh_operations WHERE op_id = $1`, [opId]);
          const stored = prior.rows[0]?.result ?? {};
          return {
            ok: true as const, alreadyPosted: true,
            events: Array.isArray(stored.events) ? stored.events : [],
            rows: Number(stored.rows ?? 0),
          };
        }
      }

      /* ------------------------------------- the reference check ---- */
      const dupe = await this.findDuplicate(c, type, dto);
      if (dupe) {
        throw new BadRequestException(
          `${type.kind} for ${type.dup === 'patch' ? 'patch' : 'order'} `
          + `${(type.dup === 'patch' ? dto.patch : dto.nationalOrder || dto.globalOrder)} `
          + `was already posted on ${dupe.day} by ${dupe.by || 'somebody'}. `
          + 'Nothing was posted again.');
      }

      /* ----------------------------------------- items and places --- */
      const items = await this.resolveItems(c, lines);
      const places = await this.resolvePlaces(c, drafts);

      /* ------------------------------------------- the stock guard -- */
      if (direction === 'out' || type.mode === 'transfer') {
        await this.assertEnoughStock(c, lines, items,
          places.get(placeKey(dto.warehouse, dto.location ?? ''))!,
          dto.warehouse, dto.location ?? '');
      }

      /* --------------------------------------------- the serial ----- */
      let patch = String(dto.patch ?? '').trim();
      if (dto.type === 'RECEIVING' && !dto.intoWarehouse) {
        patch = await allocateReceivingSerial(c);
      }

      /* ------------------------------------------- the movements ---- */
      if (direction === 'none') {
        /* Nothing moved. The operation row above is the record, and for a
           posting with no op id there is one written here so the record is
           never lost. */
        const recorded = opId ? null : await c.query(
          `INSERT INTO wh_operations (op_id, kind, actor_id, payload)
           VALUES (gen_random_uuid()::text, $1, $2, $3::jsonb) RETURNING id`,
          [type.kind, p.id ?? null, JSON.stringify({
            type: dto.type, warehouse: dto.warehouse,
            nationalOrder: dto.nationalOrder ?? null,
            globalOrder: dto.globalOrder ?? null,
            lines: lines.map((l) => ({ item: l.item, quantity: l.quantity })),
            movedNothing: true,
          })]);
        const out = {
          ok: true as const, alreadyPosted: false,
          events: recorded ? [recorded.rows[0].id as string] : [],
          rows: 0,
        };
        if (opId) await storeResult(c, opId, out);
        return out;
      }

      const ids: string[] = [];
      for (const d of drafts) {
        const place = places.get(placeKey(d.warehouse, d.location))!;
        const row = await c.query(
          `INSERT INTO wh_movements
             (business_date, item_id, warehouse_id, location_id, kind,
              qty_in, qty_out, national_order, global_order, patch,
              notes, entered_by_id, entered_by_name, operation_id)
           VALUES ($1::date,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING id`,
          [day, items.get(normalise(d.item)), place.warehouseId, place.locationId,
            type.kind, d.qtyIn, d.qtyOut,
            orderNumber(dto.nationalOrder) || null,
            orderNumber(dto.globalOrder) || null,
            patch || null,
            String(dto.notes ?? '').trim() || null,
            p.id ?? null, by || null, null]);
        ids.push(row.rows[0].id);
      }

      const out = {
        ok: true as const, alreadyPosted: false, events: ids, rows: ids.length,
      };
      if (opId) await storeResult(c, opId, out);
      return out;
    });

    if (!result.alreadyPosted) {
      this.log.log(JSON.stringify({
        evt: 'warehouse.movement.posted',
        kind: type.kind, warehouse: dto.warehouse, rows: result.rows,
        units: lines.reduce((n, l) => n + l.quantity, 0),
      }));
      await this.audit?.write({
        actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.tx.post',
        entityType: 'warehouse_movement', entityId: result.events[0] ?? '',
        payload: {
          kind: type.kind, warehouse: dto.warehouse,
          location: dto.location ?? null,
          toWarehouse: dto.toWarehouse ?? null, lines: lines.length,
          units: lines.reduce((n, l) => n + l.quantity, 0),
        },
      });
    }

    /* No cache to invalidate. The balance came from the table the movement
       just went into, which is the whole point of the change. */
    return result;
  }

  /* ========================================================= helpers == */

  /**
   * Every item has to be one the catalogue knows.
   *
   * Matched with runs of whitespace collapsed, because 216 items carry a
   * double space from the sheet's three-cell join and comparing the strings
   * as they are would reject an item somebody picked from our own list.
   *
   * A merged item resolves to the item it was merged into: the name is a
   * former name of a live item, and a movement against it belongs to that
   * item rather than to a row kept only so history resolves.
   */
  private async resolveItems(c: any, lines: PostLine[]): Promise<Map<string, string>> {
    const wanted = lines.map((l) => normalise(l.item));
    const rows = await c.query(
      `SELECT lower(btrim(regexp_replace(i.name, '\\s+', ' ', 'g'))) AS key,
              COALESCE(i.merged_into, i.id) AS id,
              i.excluded_at
         FROM cat_items i
        WHERE lower(btrim(regexp_replace(i.name, '\\s+', ' ', 'g'))) = ANY($1)`,
      [wanted]);

    const found = new Map<string, string>();
    for (const r of rows.rows) {
      if (r.excluded_at) continue;   // never stock; not postable against
      found.set(r.key, r.id);
    }

    const missing = lines.filter((l) => !found.has(normalise(l.item)))
      .map((l) => l.item);
    if (missing.length) {
      throw new BadRequestException(
        missing.length === 1
          ? `"${missing[0]}" is not an item in the sheet.`
          : `These are not items in the sheet: ${missing.slice(0, 5).join(', ')}`
            + (missing.length > 5 ? `, and ${missing.length - 5} more.` : '.'));
    }
    return found;
  }

  /** Every warehouse and location named by the drafts, resolved to ids. */
  private async resolvePlaces(c: any, drafts: MovementDraft[]) {
    const out = new Map<string, { warehouseId: string; locationId: string | null }>();
    for (const d of drafts) {
      const k = placeKey(d.warehouse, d.location);
      if (out.has(k)) continue;
      const r = await c.query(
        `SELECT w.id AS warehouse_id, l.id AS location_id
           FROM wh_warehouses w
           LEFT JOIN wh_locations l
                  ON l.warehouse_id = w.id AND l.name = NULLIF($2,'')
          WHERE w.code = $1`, [d.warehouse, d.location]);
      if (!r.rows.length) {
        throw new NotFoundException(`${d.warehouse} is not a warehouse.`);
      }
      if (d.location && !r.rows[0].location_id) {
        throw new BadRequestException(
          `"${d.location}" is not a location in ${d.warehouse}.`);
      }
      out.set(k, {
        warehouseId: r.rows[0].warehouse_id,
        locationId: r.rows[0].location_id ?? null,
      });
    }
    return out;
  }

  /**
   * Nothing leaves a place that does not have it.
   *
   * The rule from the Apps Script, which applies to every warehouse and not
   * only WH-02: a place holding zero or less cannot be taken from at all,
   * and a place holding some cannot be taken below zero.
   *
   * The balance row is **locked before it is read**, which the Sheets path
   * cannot do: there, the balance is a cached sheet read taken before the
   * write, so two issues of five against a balance of eight both pass. Here
   * the second waits for the first to commit and is then refused.
   *
   * Rows are locked in a fixed order — sorted by item — so two postings
   * touching the same two items take the locks the same way round and cannot
   * deadlock against each other.
   *
   * The ledger already has about a hundred negative balances from before any
   * of this existed. They are left alone; this stops new ones.
   */
  private async assertEnoughStock(
    c: any, lines: PostLine[], items: Map<string, string>,
    place: { warehouseId: string; locationId: string | null },
    warehouse: string, location: string,
  ) {
    const where = location ? `${warehouse} / ${location}` : warehouse;
    const ordered = [...lines].sort((a, b) =>
      normalise(a.item).localeCompare(normalise(b.item)));

    for (const l of ordered) {
      const itemId = items.get(normalise(l.item))!;
      const r = await c.query(
        `SELECT qty FROM wh_balances
          WHERE item_id = $1 AND warehouse_id = $2
            AND location_key = wh_location_key($3)
          FOR UPDATE`,
        [itemId, place.warehouseId, place.locationId]);
      const have = r.rows.length ? Number(r.rows[0].qty) : 0;

      if (have <= 0) {
        throw new BadRequestException(
          `"${l.item}" has ${have} in ${where} — it cannot be taken out.`);
      }
      if (l.quantity > have) {
        throw new BadRequestException(
          `"${l.item}" has only ${have} in ${where}, and ${l.quantity} were asked for.`);
      }
    }
  }

  /** Has this reference already gone in, under this kind? */
  private async findDuplicate(c: any, type: TxType, dto: PostInput) {
    if (!type.dup) return null;
    /*
     * A leg of a multi-leg operation the module composed itself. All five
     * legs of a workshop receipt carry the job order as their patch, which
     * is what ties them together — see `partOf` in `posting-rules.ts`. Each
     * leg's own `opId` is the duplicate guard here, and a stricter one.
     */
    if (dto.partOf) return null;
    const ref = type.dup === 'patch'
      ? String(dto.patch ?? '').trim()
      : String(dto.nationalOrder ?? '').trim() || String(dto.globalOrder ?? '').trim();
    if (!ref) return null;

    const match = type.dup === 'patch'
      ? `btrim(COALESCE(m.patch,'')) = $1`
      : `(btrim(COALESCE(m.national_order,'')) = $1
       OR btrim(COALESCE(m.global_order,'')) = $1
       OR btrim(COALESCE(m.national_order,'')) = '#' || $1
       OR btrim(COALESCE(m.global_order,'')) = '#' || $1)`;

    const r = await c.query(
      `SELECT to_char(m.business_date,'YYYY-MM-DD') AS day,
              COALESCE(m.entered_by_name,'') AS by
         FROM wh_movements m
        WHERE ${match} AND COALESCE(m.kind,'') = $2
        ORDER BY m.business_date DESC NULLS LAST, m.posted_at DESC
        LIMIT 1`,
      [ref.replace(/^#/, ''), type.kind]);
    return r.rows[0] ?? null;
  }
}

/* ======================================================== plumbing === */

const placeKey = (warehouse: string, location: string) =>
  `${warehouse}\u0000${location ?? ''}`;

/**
 * Take the next Receiving serial, inside the posting's transaction.
 *
 * `UPDATE … RETURNING` on the counter row: two receivings at once serialise
 * on that row lock and get different numbers, and a posting that rolls back
 * gives its number back rather than leaving a gap in the register.
 *
 * **This is the allocation.** `WarehouseReader.nextReceivingSerial()` is the
 * *read* of the same counter and must stay a plain SELECT — if both took
 * numbers, every serial a screen showed and nobody used would be a gap.
 */
async function allocateReceivingSerial(c: any): Promise<string> {
  const r = await c.query(
    `UPDATE wh_serials
        SET next_value = next_value + 1
      WHERE scope = 'receiving'
      RETURNING prefix, pad_width, next_value - 1 AS taken`);
  if (!r.rows.length) {
    throw new Error(
      'The receiving serial counter is missing from wh_serials. It is seeded '
      + 'by 0052 and re-seeded by the backfill; a database without it cannot '
      + 'hand out a receiving number.');
  }
  const { prefix, pad_width, taken } = r.rows[0];
  return `${prefix}${String(taken).padStart(Number(pad_width), '0')}`;
}

/** Remember what a posting produced, so a retry can be told about it. */
async function storeResult(c: any, opId: string, result: PostResult) {
  await c.query(
    `UPDATE wh_operations SET result = $2::jsonb WHERE op_id = $1`,
    [opId, JSON.stringify({ events: result.events, rows: result.rows })]);
}
