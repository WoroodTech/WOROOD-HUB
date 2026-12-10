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
import { RECEIVING_WAREHOUSE, TX_TYPES, TxType, orderNumber } from '../domain';
import {
  MovementDraft, PostInput, PostLine, assertPlaces, assertReferences,
  buildMovements, cleanLines, cleanOperationNote, directionOf, normalise,
} from './posting-rules';
import { WarehouseTxWriter, PostResult } from './warehouse-writers';
import {
  PriorReturn, checkReturn, returnFingerprint,
} from './return-rules';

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
    /*
     * Which kinds get their reference handed out rather than typed.
     *
     * A supplier Receiving takes `R.O nnn`, and every Transfer now takes
     * `TRA-nnnnn`. A workshop receipt is the exception on the Receiving
     * side: its reference is the job order number, which is what ties the
     * movement to the signed paper.
     */
    const serverIssuesPatch = dto.type === 'TRANSFER'
      || (dto.type === 'RECEIVING' && !dto.intoWarehouse);

    const lines = cleanLines(dto.lines);
    const operationNote = cleanOperationNote(dto.operationNote);
    assertPlaces(type, dto);
    assertReferences(type, dto, serverIssuesPatch);
    const direction = directionOf(type, dto);

    const opId = (dto.opId ?? '').trim() || null;
    const drafts = buildMovements(type, dto, lines, direction);
    const day = DateTime.now().setZone(TZ).startOf('day').toISODate();
    const by = (p.fullName ?? p.email ?? '').trim();

    const result = await tx(async (c) => {
      /*
       * The `wh_operations` row this posting belongs to, so every movement
       * it writes can carry it.
       *
       * `operation_id` was being inserted as `null` while the operation row
       * sat two statements away, which left no way to ask the ledger what a
       * posting produced — the question `post-status?opId=` has to answer
       * after a dropped connection.
       */
      /*
       * Written for every posting now, not only for one that sent an
       * `opId`.
       *
       * It used to be conditional, which left `operation_id` null on any
       * posting made without a key — an API caller, a service posting on
       * somebody's behalf — and a movement with no operation has nothing to
       * read its note from and nothing for `post-status?opId=` to find. A
       * posting with no key of its own is given one here; it can never
       * collide, and it costs one row.
       */
      const payload = JSON.stringify({
        type: dto.type, warehouse: dto.warehouse,
        location: dto.location ?? null,
        toWarehouse: dto.toWarehouse ?? null,
        /*
         * A posting that moves something is described by the movements it
         * wrote, so the count is enough here. A `Cancelled` writes none —
         * `wh_movements` refuses a row that moves nothing — so for that one
         * the operation row is the entire record of what was raised, and it
         * carries the lines themselves.
         */
        ...(direction === 'none'
          ? {
            lines: lines.map((l) => ({ item: l.item, quantity: l.quantity })),
            nationalOrder: dto.nationalOrder ?? null,
            globalOrder: dto.globalOrder ?? null,
            movedNothing: true,
          }
          : { lines: lines.length }),
        /* A deliberately created duplicate return is a thing somebody
           should be able to find afterwards, so it is recorded as what
           it is rather than inferred from two similar rows. */
        ...(dto.confirmDuplicateOf
          ? { confirmedDuplicateOf: String(dto.confirmDuplicateOf) }
          : {}),
      });

      let operationId: string;

      /* ------------------------------------------------ idempotency -- */
      {
        const claimed = await c.query(
          `INSERT INTO wh_operations (op_id, kind, actor_id, payload, note)
           VALUES (COALESCE($1, gen_random_uuid()::text),$2,$3,$4::jsonb,$5)
           ON CONFLICT (op_id) DO NOTHING
           RETURNING id`,
          [opId, type.kind, p.id ?? null, payload, operationNote]);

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
        operationId = claimed.rows[0].id as string;
      }

      /* ------------------------------------- the reference check ---- */
      /*
       * A Return is the one kind a person posts against an order more than
       * once, legitimately — split between WH-02 and WH-05, or arriving in
       * instalments. `return-rules.ts` holds what may and may not be posted
       * and why; the generic guard below would refuse every second leg.
       */
      if (dto.type === 'RETURN' && !dto.partOf) {
        /*
         * Resolved before the rules run, because every count they compare is
         * per item and an item is its id, not the string somebody picked.
         * It also means an unknown item is refused as an unknown item rather
         * than as a duplicate, which is the more useful of the two.
         */
        const forRules = await this.resolveItems(c, lines);
        const ruleLines = lines.map((l) => ({
          key: forRules.get(normalise(l.item))!,
          label: l.item,
          quantity: l.quantity,
        }));
        const history = await this.returnHistory(c, dto);
        const refusal = checkReturn({
          reference: history.reference,
          warehouse: dto.warehouse,
          location: dto.location ?? '',
          lines: ruleLines,
          shipped: history.shipped,
          alreadyReturned: history.alreadyReturned,
          priorReturns: history.priorReturns,
          confirmDuplicateOf: String(dto.confirmDuplicateOf ?? '').trim()
            || undefined,
        });
        if (refusal) {
          throw new BadRequestException({
            message: refusal.message,
            code: refusal.code,
            confirmable: refusal.confirmable,
            ...(refusal.priorToken ? { priorToken: refusal.priorToken } : {}),
          });
        }
      } else {
        const dupe = await this.findDuplicate(c, type, dto);
        if (dupe) {
          throw new BadRequestException(
            `${type.kind} for ${type.dup === 'patch' ? 'patch' : 'order'} `
            + `${(type.dup === 'patch' ? dto.patch : dto.nationalOrder || dto.globalOrder)} `
            + `was already posted on ${dupe.day} by ${dupe.by || 'somebody'}. `
            + 'Nothing was posted again.');
        }
      }

      /* ----------------------------------------- items and places --- */
      const items = await this.resolveItems(c, lines);
      const places = await this.resolvePlaces(c, drafts);

      /* ------------------------------------------- the stock guard -- */
      /*
       * Which shelf the sale is earmarked for, where the warehouse has
       * shelves and the posting did not name one.
       *
       * The two are not interchangeable to the business — `SELLABLE` is
       * WH-02's two shelves, the opening position filed "Stander WH-02"
       * onto Local and "GLOBAL" onto Global, and a workshop's grade A
       * splits between them — so a national order comes off Local and a
       * global order off Global whenever that shelf can cover it. It is a
       * preference, not a fence: when the earmarked shelf runs short the
       * rest comes off the other, because the stock is in the building and
       * refusing the sale would be the bug this whole change is about.
       */
      const preferredShelf = dto.globalOrder ? 'Global'
        : dto.nationalOrder ? 'Local' : null;

      let plan = new Map<string, Withdrawal[]>();
      if (direction === 'out' || type.mode === 'transfer') {
        plan = await this.planWithdrawals(c, lines, items,
          places.get(placeKey(dto.warehouse, dto.location ?? ''))!,
          dto.warehouse, dto.location ?? '', preferredShelf);
      }

      /* --------------------------------------------- the serial ----- */
      let patch = String(dto.patch ?? '').trim();
      if (dto.type === 'RECEIVING' && !dto.intoWarehouse) {
        patch = await allocateSerial(c, 'receiving');
      }
      /*
       * A transfer's number is issued, never typed.
       *
       * Allocated inside the transaction and from the counter row's own
       * lock, so two people transferring at the same moment get two
       * numbers — which free text could not promise, and the ledger shows
       * it did not: `611` appears against two unrelated transfers.
       * Whatever the screen sent is overwritten, exactly as a supplier
       * receiving's serial overwrites it.
       */
      if (dto.type === 'TRANSFER') {
        patch = await allocateSerial(c, 'transfer');
      }

      /* ------------------------------------------- the movements ---- */
      if (direction === 'none') {
        /* Nothing moved — a `Cancelled` posting. The operation row written
           above is the whole record, and its id is what the caller is told,
           because there is no movement to name. */
        const out = {
          ok: true as const, alreadyPosted: false,
          events: [operationId], rows: 0,
        };
        await storeResult(c, operationId, out);
        return out;
      }

      const ids: string[] = [];
      for (const d of drafts) {
        const place = places.get(placeKey(d.warehouse, d.location))!;
        /*
         * A row per shelf the stock actually comes off.
         *
         * Taking stock out of a warehouse without naming a shelf used to
         * write one row against the no-shelf bucket, whatever the pieces
         * were really standing on. The balance of the shelf holding them
         * never moved and the no-shelf row went negative to match — the
         * total stayed right, every per-place figure went wrong. The plan
         * says which shelves the quantity is coming off; each becomes its
         * own movement, carrying the same operation, patch and order
         * number, so one sale is still one operation however many shelves
         * it had to reach into.
         *
         * Everything else — a posting that named its shelf, a receipt, a
         * transfer's two legs, a warehouse with no shelves at all — has
         * exactly one slice and writes exactly one row, as before.
         */
        const slices: Withdrawal[] = d.qtyOut > 0
          ? plan.get(normalise(d.item))
            ?? [{ locationId: place.locationId, qty: d.qtyOut }]
          : [{ locationId: place.locationId, qty: d.qtyIn }];

        for (const s of slices) {
        const row = await c.query(
          `INSERT INTO wh_movements
             (business_date, item_id, warehouse_id, location_id, kind,
              qty_in, qty_out, national_order, global_order, patch,
              notes, entered_by_id, entered_by_name, operation_id)
           VALUES ($1::date,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING id`,
          [day, items.get(normalise(d.item)), place.warehouseId, s.locationId,
            type.kind, d.qtyIn ? s.qty : 0, d.qtyOut ? s.qty : 0,
            orderNumber(dto.nationalOrder) || null,
            orderNumber(dto.globalOrder) || null,
            patch || null,
            /*
             * The per-row annotation only — ledger column Q, as the rolls
             * and QC services set it to describe what a row is.
             *
             * The note a person types when receiving is NOT here. It
             * belongs to the operation, is written once on `wh_operations`,
             * and is read back through `operation_id`; copying it onto
             * every row would duplicate one fact n times and make a
             * correction an UPDATE over all of them.
             */
            String(dto.notes ?? '').trim() || null,
            p.id ?? null, by || null, operationId]);
          ids.push(row.rows[0].id);
        }
      }

      const out = {
        ok: true as const, alreadyPosted: false, events: ids, rows: ids.length,
      };
      await storeResult(c, operationId, out);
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
   * Rows are locked in a fixed order — sorted by item, and within an item by
   * location key — so two postings touching the same two items take the
   * locks the same way round and cannot deadlock against each other.
   *
   * **The place measured is the place the posting names, and no smaller.**
   * A posting that names a location is weighed against that location. A
   * posting that names none is weighed against the whole warehouse, every
   * location inside it included, because that is what the warehouse holds
   * and what every reader — the dashboard, the item card, the order screen
   * and the patch pre-check — already calls its balance.
   *
   * Reading only the no-location row instead was what refused a New Order
   * for stock the building really had. Balances are keyed per location, and
   * `wh_location_key` buckets "no location" under the nil uuid, so a piece
   * returned to WH-02 / Local sat in a row a sale out of WH-02 — which
   * names no location, as all 36,624 of the ledger's sales do — never
   * looked at. The screen said three, the writer said zero, and only the
   * writer was consulted before refusing.
   *
   * Only `NEW ORDER` reaches here without a location: every other kind that
   * takes stock out requires one. So this widens the measure for sales and
   * leaves every other posting weighed exactly where it was.
   *
   * **And it says which shelves the quantity comes off.** Measuring the
   * warehouse and then writing the movement against the no-shelf bucket
   * would keep the total honest and every per-place figure wrong — the
   * shelf holding the pieces unchanged, a negative beside it standing in
   * for them. So the same locked read that decides whether there is enough
   * also decides where it is taken from: the earmarked shelf first where
   * there is one, then the rest, fullest-shelf order broken by name so two
   * identical postings always choose identically. Nothing is drawn from a
   * bucket that has nothing, so a pre-existing negative is never deepened
   * and never counted as stock.
   *
   * The ledger already has about a hundred negative balances from before any
   * of this existed. They are left alone; this stops new ones.
   */
  private async planWithdrawals(
    c: any, lines: PostLine[], items: Map<string, string>,
    place: { warehouseId: string; locationId: string | null },
    warehouse: string, location: string, preferredShelf: string | null,
  ): Promise<Map<string, Withdrawal[]>> {
    const where = location ? `${warehouse} / ${location}` : warehouse;
    const ordered = [...lines].sort((a, b) =>
      normalise(a.item).localeCompare(normalise(b.item)));
    const plan = new Map<string, Withdrawal[]>();

    for (const l of ordered) {
      const itemId = items.get(normalise(l.item))!;

      /* A posting that named its shelf is weighed against that shelf and
         taken off it — the behaviour every kind but a sale has always had. */
      if (place.locationId) {
        const r = await c.query(
          `SELECT qty FROM wh_balances
            WHERE item_id = $1 AND warehouse_id = $2
              AND location_key = wh_location_key($3)
            FOR UPDATE`,
          [itemId, place.warehouseId, place.locationId]);
        const only = r.rows.length ? Number(r.rows[0].qty) : 0;
        enough(l, only, where);
        plan.set(normalise(l.item),
          [{ locationId: place.locationId, qty: l.quantity }]);
        continue;
      }

      /*
       * Every bucket of this item in this warehouse, locked in key order so
       * two postings reaching for the same shelves take them the same way
       * round. `FOR UPDATE OF b` because the shelf name comes from an outer
       * join, and the nullable side of one cannot be locked.
       */
      const r = await c.query(
        `SELECT b.location_id, b.qty, COALESCE(lo.name, '') AS loc
           FROM wh_balances b
           LEFT JOIN wh_locations lo ON lo.id = b.location_id
          WHERE b.item_id = $1 AND b.warehouse_id = $2
          ORDER BY b.location_key
          FOR UPDATE OF b`,
        [itemId, place.warehouseId]);

      const buckets = r.rows.map((row: any) => ({
        locationId: (row.location_id ?? null) as string | null,
        name: String(row.loc ?? ''),
        qty: Number(row.qty),
      }));

      /* What the warehouse holds: the net, negatives included, which is the
         figure the dashboard, the item card and the order screen all show. */
      const have = buckets.reduce((n: number, b: any) => n + b.qty, 0);
      enough(l, have, where);

      /* Only what a shelf actually has can come off it. */
      const drawable = buckets
        .filter((b: any) => b.qty > 0)
        .sort((a: any, b: any) => {
          const rank = (x: any) => (preferredShelf && x.name === preferredShelf ? 0 : 1);
          return rank(a) - rank(b) || b.qty - a.qty || a.name.localeCompare(b.name);
        });

      let need = l.quantity;
      const slices: Withdrawal[] = [];
      for (const b of drawable) {
        if (need <= 0) break;
        const take = Math.min(need, b.qty);
        slices.push({ locationId: b.locationId, qty: take });
        need -= take;
      }
      /*
       * Unreachable while the net is what was checked — the positives can
       * never add to less than the net. Kept because a sale that silently
       * posted less than it was asked for would be the worst of the
       * failures this method exists to prevent.
       */
      if (need > 0) {
        throw new BadRequestException(
          `"${l.item}" has ${have} in ${where}, but only `
          + `${l.quantity - need} of the ${l.quantity} asked for could be `
          + 'taken off a shelf. Nothing was posted.');
      }
      plan.set(normalise(l.item), slices);
    }
    return plan;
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

    /*
     * An order reference is matched against the column it was posted in, not
     * against both.
     *
     * The two columns are two different sequences. Shopify numbers each
     * store's orders from its own, so Local #1001 and Global #1001 are
     * different orders that happen to share a number -- and matching both
     * columns would refuse the second as a duplicate of the first, which is
     * a sale the warehouse cannot book and no message that explains why.
     *
     * This narrows the guard, so it was checked against the ledger before
     * being changed: 35,684 national and 4,178 global references, none of
     * them appearing as both, and no row with both columns set. Nothing that
     * is refused today stops being refused; what changes is only the case
     * that cannot arise until a second store exists.
     */
    const column = dto.globalOrder ? 'global_order' : 'national_order';
    const match = type.dup === 'patch'
      ? `btrim(COALESCE(m.patch,'')) = $1`
      : `(btrim(COALESCE(m.${column},'')) = $1
       OR btrim(COALESCE(m.${column},'')) = '#' || $1)`;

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

  /**
   * Everything `checkReturn` needs about an order, in one read.
   *
   * One query rather than three because all three answers come from the same
   * handful of rows — an order has a `NEW ORDER` and whatever has come back
   * since, which is single digits of rows in every case there has ever been —
   * and because three reads could see three different states of the ledger.
   * Inside the posting's transaction that is not possible here.
   *
   * The reference is matched the four ways `findDuplicate` matches it, with
   * and without the leading `#`, because the ledger holds both spellings: the
   * import took what the sheet had, and `orderNumber` has added the `#` since.
   *
   * ### Grouping the prior returns back into postings
   *
   * A posting is several movement rows. `operation_id` ties them together —
   * it is written from this method's own transaction now — but rows imported
   * from the sheet, and rows written before that column was populated, have
   * none. For those the posting time and place is the best available grouping,
   * and it is a good one: two separate returns of the same order to the same
   * place in the same microsecond is not a thing that happens.
   *
   * Grouping wrongly would only ever split one posting into two, never merge
   * two into one, so the failure mode is a missed duplicate warning rather
   * than a false one. The ceiling in rule 2 does not depend on the grouping
   * at all.
   */
  private async returnHistory(c: any, dto: PostInput): Promise<{
    reference: string;
    shipped: Map<string, number> | null;
    alreadyReturned: Map<string, number>;
    priorReturns: PriorReturn[];
  }> {
    const reference = (String(dto.nationalOrder ?? '').trim()
      || String(dto.globalOrder ?? '').trim()).replace(/^#/, '');

    /* No reference at all: `assertReferences` has already refused this for
       a kind that needs one, so there is nothing here to measure against. */
    if (!reference) {
      return {
        reference, shipped: null,
        alreadyReturned: new Map(), priorReturns: [],
      };
    }

    const r = await c.query(
      `SELECT m.item_id,
              COALESCE(m.kind,'')            AS kind,
              COALESCE(m.qty_in,0)           AS qty_in,
              COALESCE(m.qty_out,0)          AS qty_out,
              m.operation_id,
              m.posted_at,
              to_char(m.business_date,'YYYY-MM-DD') AS day,
              COALESCE(m.entered_by_name,'') AS by,
              COALESCE(w.code,'')            AS warehouse,
              COALESCE(l.name,'')            AS location
         FROM wh_movements m
         LEFT JOIN wh_warehouses w ON w.id = m.warehouse_id
         LEFT JOIN wh_locations  l ON l.id = m.location_id
        WHERE (btrim(COALESCE(m.national_order,'')) = $1
            OR btrim(COALESCE(m.global_order,''))   = $1
            OR btrim(COALESCE(m.national_order,'')) = '#' || $1
            OR btrim(COALESCE(m.global_order,''))   = '#' || $1)
          AND COALESCE(m.kind,'') = ANY($2)
        ORDER BY m.posted_at DESC NULLS LAST`,
      [reference, [TX_TYPES.NEW_ORDER.kind, TX_TYPES.RETURN.kind]]);

    const shipped = new Map<string, number>();
    const alreadyReturned = new Map<string, number>();
    let sold = false;

    /*
     * Keyed by posting, in the order the rows came back — newest first.
     *
     * The key is also the token a confirmation has to name, which is why it
     * is built from what the ledger holds rather than minted here: it has
     * to come out the same on the next request, from the same rows.
     */
    const postings = new Map<string, {
      posted: Date; day: string; by: string;
      warehouse: string; location: string;
      lines: Map<string, number>;
    }>();

    for (const row of r.rows) {
      const item = String(row.item_id);

      if (row.kind === TX_TYPES.NEW_ORDER.kind) {
        sold = true;
        shipped.set(item, (shipped.get(item) ?? 0) + Number(row.qty_out ?? 0));
        continue;
      }

      const back = Number(row.qty_in ?? 0);
      alreadyReturned.set(item, (alreadyReturned.get(item) ?? 0) + back);

      const posted: Date = row.posted_at instanceof Date
        ? row.posted_at : new Date(row.posted_at);
      const key = row.operation_id
        ? `op:${row.operation_id}`
        : `at:${posted.getTime()}\u0001${row.warehouse}\u0001${row.location}`;

      let group = postings.get(key);
      if (!group) {
        group = {
          posted, day: row.day ?? '', by: row.by ?? '',
          warehouse: row.warehouse ?? '', location: row.location ?? '',
          lines: new Map<string, number>(),
        };
        postings.set(key, group);
      }
      group.lines.set(item, (group.lines.get(item) ?? 0) + back);
    }

    const priorReturns: PriorReturn[] = [...postings.entries()].map(([token, g]) => ({
      token,
      fingerprint: returnFingerprint(reference, g.warehouse, g.location,
        [...g.lines].map(([key, quantity]) => ({ key, quantity }))),
      postedAt: g.posted,
      day: g.day,
      by: g.by,
    }));

    return {
      reference,
      /* `null`, not an empty map: an order the ledger never saw ship is rule
         3, and an order that shipped nothing is a different thing. */
      shipped: sold ? shipped : null,
      alreadyReturned,
      priorReturns,
    };
  }
}

/* ======================================================== plumbing === */

const placeKey = (warehouse: string, location: string) =>
  `${warehouse}\u0000${location ?? ''}`;

/** A quantity, and the shelf inside the warehouse it comes off. */
interface Withdrawal {
  /** Null for the bucket that names no shelf. */
  locationId: string | null;
  qty: number;
}

/**
 * The ceiling, in the one place both readings of a balance use it.
 *
 * The wording is the Apps Script's and is quoted in the tests, so it stays
 * exactly as it was: a place holding zero or less cannot be taken from at
 * all, and a place holding some cannot be taken below zero.
 */
function enough(l: PostLine, have: number, where: string) {
  if (have <= 0) {
    throw new BadRequestException(
      `"${l.item}" has ${have} in ${where} — it cannot be taken out.`);
  }
  if (l.quantity > have) {
    throw new BadRequestException(
      `"${l.item}" has only ${have} in ${where}, and ${l.quantity} were asked for.`);
  }
}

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
/**
 * Take the next number in a series.
 *
 * One `UPDATE ... RETURNING` on the counter row. Postgres takes a row lock
 * for the update and holds it to commit, so a second transaction asking for
 * the same scope waits and then reads the value this one wrote: two
 * simultaneous postings get two numbers, and a posting that rolls back
 * gives its number back with it. That is the whole of the concurrency
 * argument, and it is why the number is taken here rather than read first
 * and written after.
 *
 * `receiving` is seeded by 0052 and re-seeded to MAX + 1 by the backfill;
 * `transfer` is seeded by 0087 from the `TRA-` numbers already in the
 * ledger.
 */
async function allocateSerial(c: any, scope: 'receiving' | 'transfer'): Promise<string> {
  const r = await c.query(
    `UPDATE wh_serials
        SET next_value = next_value + 1
      WHERE scope = $1
      RETURNING prefix, pad_width, next_value - 1 AS taken`, [scope]);
  if (!r.rows.length) {
    throw new Error(
      `The ${scope} serial counter is missing from wh_serials. A database `
      + 'that has not been migrated to the current version cannot hand out '
      + 'a number, and a posting must not invent one.');
  }
  const { prefix, pad_width, taken } = r.rows[0];
  return `${prefix}${String(taken).padStart(Number(pad_width), '0')}`;
}

/**
 * Remember what a posting produced, so a retry can be told about it.
 *
 * Keyed on the operation's own id rather than the caller's `op_id`, because
 * a posting made without a key now has an operation row too and its key was
 * generated by the database — there is nothing here to look it up by.
 */
async function storeResult(c: any, operationId: string, result: PostResult) {
  await c.query(
    `UPDATE wh_operations SET result = $2::jsonb WHERE id = $1`,
    [operationId, JSON.stringify({ events: result.events, rows: result.rows })]);
}
