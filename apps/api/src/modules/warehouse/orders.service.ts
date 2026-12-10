/**
 * New orders: a patch of Shopify orders, posted together.
 *
 * The warehouse keeper gets a printed sheet of orders from Shopify and books
 * them against one patch. So the unit here is the patch, not the movement:
 * a reference is typed, its items come back from `sd_orders`, another order
 * is added, and the whole patch is saved at the end.
 *
 * Two things are fixed and not asked for. Stock always leaves WH-02 —
 * nothing is sold from anywhere else — and the patch number is the next one
 * after the highest already in the ledger. Both were pickers in the first
 * pass, which meant somebody could type a patch that already existed or ship
 * from a warehouse that never sells.
 */
import {
  BadRequestException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { one, query } from '../../common/db';
import type { Channel } from '../../common/config';
import { ShopContext } from '../sales-dashboard/analytics/snapshot.service';
import { Principal } from '../../common/auth';
import { AuditService } from '../../core/core.module';
import { WarehouseReader } from './read/warehouse-reader';
import { WarehouseTxWriter } from './write/warehouse-writers';
import { orderNumber } from './domain';
import {
  CatalogueEntry, UnresolvedSet, bySku, byDigits, expandSets, isSetSku,
} from './write/set-expansion';
import {
  MatchCandidate, MatchOutcome, buildMatchSources, matchShopifyLine,
} from './write/clothing-match';

/** Everything sold leaves from here. */
export const SELLING_WAREHOUSE = 'WH-02';

/**
 * The shelf a Global sale comes off, and the only one.
 *
 * Naming it on the posting is what makes the allocation strict: `post`
 * resolves a named location to a shelf id, and `planWithdrawals` weighs a
 * posting that named its shelf against that shelf alone and takes it off
 * that shelf alone. There is no second allocator for Global -- this is the
 * branch every kind of posting except a sale has always taken.
 */
export const GLOBAL_SHELF = 'Global';

/** How a store is named to somebody reading an error message. */
export const label = (channel: Channel) =>
  channel === 'GLOBAL' ? 'Global' : 'Local';

/**
 * An order pulled back in Shopify is not stock that left the building.
 *
 * Asked separately from the quantities below, because a cancelled order can
 * still read `FULFILLED` from before it was pulled back — the status is the
 * last thing that happened to the shipment, not to the order.
 */
export function assertNotCancelled(order: {
  name: string; cancelled_at?: Date | string | null;
}) {
  if (order.cancelled_at) {
    throw new BadRequestException(
      `${order.name} was cancelled in Shopify, so nothing on it can be `
      + 'booked out of the warehouse.');
  }
}

/** One line of the Shopify mirror, as the three columns that decide it. */
export interface MirrorLine {
  title: string;
  /** The listing's second field, where it has one. */
  variant_title?: string | null;
  /**
   * `LineItem.sku` — the code the line was *sold* under.
   *
   * Shopify freezes it at purchase and never revises it, so it is the record
   * of the sale rather than a way to find the product today.
   */
  sku?: string | null;
  /**
   * `LineItem.variant.sku` — the code the product carries *now*.
   *
   * What matching reads. Null where the line was written before this was
   * asked for, or where the variant has since been deleted; in both cases
   * the snapshot above is all there is.
   */
  variant_sku?: string | null;
  /** `LineItem.quantity` — ordered, INCLUDING refunded and removed units. */
  quantity: number;
  /** `LineItem.currentQuantity` — ordered, EXCLUDING them. */
  current_quantity: number;
  /** `LineItem.unfulfilledQuantity` — units not yet shipped. Null = unknown. */
  unfulfilled_quantity: number | null;
  /** `discountedTotalSet.shopMoney` — the whole line, covering `quantity`. */
  discounted_total: unknown;
}

/** What may actually be booked off a line, and what it is worth. */
export interface PostableLine {
  title: string;
  /** The listing's second field — "Beige" against "Linen Shirt". */
  variantTitle: string | null;
  sku: string | null;
  /** The shipped units — never what was ordered. */
  quantity: number;
  /** Those units' share of the line's value. */
  value: number;
  /** The price of one piece. */
  unitPrice: number;
}

/**
 * The units of each line that have actually shipped, and their value.
 *
 * Per line and per quantity, which is the only honest reading. An order is
 * `PARTIALLY_FULFILLED` when some of it has gone and some has not, and the
 * order's own status cannot say which — so taking the order whole books
 * stock off the shelf for pieces still standing on it, and refusing it whole
 * strands a shipment nobody can book. Shopify answers this per line and this
 * is that answer:
 *
 *     shipped = currentQuantity - unfulfilledQuantity
 *
 * `currentQuantity` has already had the refunded and removed units taken out
 * of it, so a cancelled, refunded or restocked quantity can never reach the
 * subtraction. Floored at nought because the two figures are read in one
 * row but written by Shopify at different moments.
 *
 * The value is allocated in proportion, from the one figure that is
 * divisible: `discountedTotalSet` is the whole line and covers `quantity`
 * units — refunded and removed ones included — so the price of one piece is
 * that total over `quantity`, and the shipped part is that price times the
 * shipped units. Dividing by `currentQuantity` instead would inflate the
 * price of every refunded line.
 *
 * **A line whose figure is unknown is refused, never assumed.** NULL means
 * the sync has not read that line since it learned to ask. Reading it as
 * nought-unfulfilled would post the whole of every unshipped order, and
 * reading it as all-unfulfilled would silently drop real shipments. Both are
 * worse than saying so.
 */
export function postableLines(
  orderName: string, rows: MirrorLine[],
): PostableLine[] {
  const out: PostableLine[] = [];
  const unknown: string[] = [];

  for (const r of rows) {
    const current = Number(r.current_quantity) || 0;
    const ordered = Number(r.quantity) || 0;

    if (r.unfulfilled_quantity === null || r.unfulfilled_quantity === undefined) {
      /* Only worth complaining about where there is something to lose: a
         line already cancelled down to nothing is not postable either way. */
      if (current > 0) unknown.push(r.title);
      continue;
    }

    const shipped = Math.max(0, current - Number(r.unfulfilled_quantity));
    if (shipped <= 0) continue;

    const price = unitPrice(r.discounted_total, ordered);
    const value = Math.round(price * shipped * 100) / 100;
    if (value <= 0) continue;

    out.push({
      title: r.title, variantTitle: r.variant_title ?? null,
      /* The live code first. Re-point a variant's SKU in Shopify and every
         order already taken keeps the old string on its line for ever, so
         reading the snapshot made a catalogue that had moved on look as
         though it had lost the product. The snapshot is the fallback, which
         is what remains when the variant has since been deleted. */
      sku: r.variant_sku ?? r.sku ?? null,
      quantity: shipped, value, unitPrice: price,
    });
  }

  if (unknown.length) {
    throw new BadRequestException(
      `${orderName} cannot be booked yet: Shopify has not told us how much `
      + `of ${unknown.length === 1 ? `"${unknown[0]}"` : `${unknown.length} of its lines`} `
      + 'has shipped. The order needs to be synced again before its stock '
      + 'can be taken off the shelf. Nothing was posted.');
  }
  return out;
}

/**
 * The price of one piece, from the figure Shopify actually gives.
 *
 * `discounted_total` is the **line total** — `discountedTotalSet.shopMoney`,
 * the whole line after its discounts — and `original_total` is the same
 * before them. Neither is a unit price, and reading either as one overstates
 * every line of more than one piece. Divided here, once, so nothing
 * downstream has to know which of the two it was handed.
 */
export function unitPrice(lineTotal: unknown, quantity: number): number {
  const total = Number(lineTotal);
  if (!Number.isFinite(total) || !quantity) return 0;
  return Math.round((total / quantity) * 100) / 100;
}

export interface OrderLine {
  item: string;
  quantity: number;
  /** What WH-02 holds, so the keeper sees it against what is being taken. */
  onHand?: number;
  /** Whether the catalogue knows this item at all. */
  known?: boolean;
  /**
   * The set this line came out of.
   *
   * Shopify sells `Cool Mint Bamboo Set`; the warehouse holds the scarf and
   * the inner cap and has never had a shelf for the set. The line is
   * replaced by its two components before it reaches the screen — see
   * `write/set-expansion.ts` — and this says where it came from, so the
   * keeper can see why the order has four lines and the invoice has two.
   */
  fromSet?: string;
  /**
   * Why this line cannot be posted as it stands.
   *
   * Only a set whose components are missing from the catalogue: the row is
   * real, so `known` is true, and it still must not be booked.
   */
  problem?: string;
  /**
   * The catalogue items this line could be, when it could be more than one.
   *
   * Never chosen between here. The screen asks, somebody answers, and the
   * answer is saved as an alias — see `write/clothing-match.ts`.
   */
  candidates?: MatchCandidate[];
  /** The Shopify code a confirmed answer would be saved against. */
  shopifySku?: string;
}

export interface PatchOrder {
  reference: string;
  /**
   * The store the keeper selected before searching.
   *
   * Sent back with the order so posting can resolve the same reference in
   * the same store the screen did. Optional on the wire for one release so a
   * patch saved before this field existed still posts, and absent means
   * LOCAL -- which is what every patch saved before now was.
   */
  store?: Channel;
  /**
   * Local or Global, which decides which order column the row carries.
   *
   * Derived from `store`, never from currency, and recomputed on the server
   * at posting time rather than taken from the body.
   */
  scope: 'local' | 'global';
  lines: OrderLine[];
  /**
   * Sets on this order that could not be taken apart.
   *
   * Said out loud rather than left for somebody to infer from a line that
   * will not post. Seven of the fifty sets have no components in the
   * catalogue today.
   */
  unresolvedSets?: UnresolvedSet[];
}

@Injectable()
export class WarehouseOrdersService {
  private readonly log = new Logger('WarehouseOrders');

  constructor(
    private readonly reader: WarehouseReader,
    /*
     * The writer contract, not a sheet queue.
     *
     * This is the whole of what makes `orders` storage-neutral: it reads
     * `sd_orders` from PostgreSQL already, and everything else it needs is
     * behind `WarehouseReader`. There is no `orders.pg.ts` because there is
     * nothing left for one to do differently.
     */
    private readonly txWriter: WarehouseTxWriter,
    private readonly audit: AuditService,
    /* The same resolver the sales module uses, rather than a second one
       here. It already knows how to refuse an ambiguous or missing store,
       and two implementations of that would be two chances to disagree. */
    private readonly shops: ShopContext,
  ) {}

  /**
   * Confirm which catalogue item a Shopify code means.
   *
   * The answer to the question an ambiguous line asks. Saved as one more
   * string the item is known by, in the table that already holds every
   * string it has ever been known by — not as a merge, and not as a change
   * to the item's own canonical SKU. An alias says *this code names that
   * item*; a merge would say *these two products were always the same*,
   * which is a claim about the catalogue that an order line is no evidence
   * for, and which this refuses to make however it is asked.
   *
   * A code that already names something is never re-pointed. Taking
   * `AB-12` off one item and giving it to another silently rewrites what
   * every past order on that code meant, so it is refused and named.
   */
  async confirmMatch(p: Principal, dto: { sku?: string; item?: string }) {
    const sku = String(dto?.sku ?? '').trim();
    const name = String(dto?.item ?? '').trim();

    if (!sku) {
      throw new BadRequestException(
        'That line carries no Shopify code, so there is nothing to save it '
        + 'against. The item has to be created in the catalogue instead.');
    }
    if (!name) throw new BadRequestException('Choose which item it is.');

    const item = await one<any>(
      `SELECT id, name, COALESCE(sku, '') AS sku
         FROM cat_items
        WHERE lower(btrim(regexp_replace(name, '\s+', ' ', 'g')))
              = lower(btrim(regexp_replace($1, '\s+', ' ', 'g')))
          AND merged_into IS NULL AND excluded_at IS NULL`, [name]);
    if (!item) {
      throw new BadRequestException(`"${name}" is not an item in the catalogue.`);
    }

    /* Both places a code can already live: an item's own SKU, and the
       aliases. Either one makes this somebody else's code. */
    const held = await one<any>(
      `SELECT i.id, i.name, true AS canonical
         FROM cat_items i
        WHERE upper(btrim(i.sku)) = upper(btrim($1))
          AND i.merged_into IS NULL
        UNION ALL
       SELECT i.id, i.name, s.is_canonical
         FROM cat_item_skus s JOIN cat_items i ON i.id = s.item_id
        WHERE upper(btrim(s.sku)) = upper(btrim($1))
        LIMIT 1`, [sku]);

    if (held) {
      if (String(held.id) === String(item.id)) {
        /* Already saved. Said as done rather than refused: pressing the
           button twice is not a mistake worth an error. */
        return { ok: true, already: true, item: item.name, sku };
      }
      throw new BadRequestException(
        `"${sku}" is already the code for "${held.name}". Two products cannot `
        + 'share one code, and this will not take it off one to give it to '
        + 'the other. Nothing was changed.');
    }

    await query(
      `INSERT INTO cat_item_skus (item_id, sku, is_canonical, source_file)
       VALUES ($1, $2, false, 'shopify-match')`, [item.id, sku]);

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.orders.match',
      entityType: 'catalogue_item', entityId: String(item.id),
      payload: { sku, item: item.name },
    });

    this.log.log(JSON.stringify({
      evt: 'warehouse.orders.match.confirmed', sku, item: item.name,
    }));

    return { ok: true, already: false, item: item.name, sku };
  }

  /**
   * The next patch number.
   *
   * The highest in the ledger plus one. Read fresh every time rather than
   * cached: a cached number is a number two people can both be given, and
   * the whole point of issuing it here is that they cannot.
   */
  async nextPatch(kind = 'NEW ORDER'): Promise<string> {
    return this.reader.nextPatch(kind);
  }

  /**
   * One Shopify order, with its lines matched to the catalogue.
   *
   * This is the point of the whole screen: the keeper types a reference and
   * the items arrive, rather than being read off a printed sheet and typed
   * back in one at a time.
   *
   * Lines the catalogue does not know are returned anyway, marked. Hiding
   * them would mean an order that looks complete and is not.
   */
  async lookup(
    reference: string, channel: Channel,
  ): Promise<PatchOrder & { found: true }> {
    const ref = String(reference ?? '').trim();
    if (!ref) throw new BadRequestException('Enter the order number.');

    /* Which store is asked for, never inferred.
     *
     * The same reference exists in both stores -- Shopify numbers each shop's
     * orders from its own sequence, so #1001 is an ordinary name in both --
     * and there is no property of the number that says which one is meant.
     * Guessing produces the wrong order's lines and books stock against them,
     * which is indistinguishable from a correct posting afterwards. */
    const shop = await this.shops.get(channel);

    /* Shopify order names carry a #; people type it either way. */
    const bare = ref.replace(/^#/, '');

    /* Scoped to the selected store, and shaped to match sd_orders_shop_name_idx
       -- (shop_id, lower(ltrim(name,'#'))) WHERE deleted_at IS NULL -- which
       0092 added for exactly this query.

       TWO rows are fetched where one is wanted. The old query took the newest
       of whatever matched and said nothing, so a duplicated name inside one
       store silently resolved to one of them. Within a store that is a
       data-integrity fault, not a choice to be made quietly; it is refused
       below. */
    const orders = await query<any>(
      `SELECT o.id, o.name, o.currency_code, o.fulfillment_status,
              o.cancelled_at, o.shopify_created_at
         FROM sd_orders o
        WHERE o.shop_id = $1
          AND lower(ltrim(o.name, '#')) = lower($2)
          AND o.deleted_at IS NULL
        ORDER BY o.shopify_created_at DESC
        LIMIT 2`, [shop.id, bare]);

    if (!orders.length) {
      throw new NotFoundException(
        `No order called ${ref} in the ${label(channel)} store. Check the `
        + 'number on the sheet, and that the right store is selected — it is '
        + 'the order name as Shopify shows it.');
    }

    if (orders.length > 1) {
      /* Two orders with one name inside a single store. Nothing here can
         decide which was meant, and booking the wrong one takes stock off
         the shelf for an order that did not ship. */
      throw new BadRequestException(
        `${ref} matches more than one order in the ${label(channel)} store. `
        + 'That should not be possible and needs looking at before anything '
        + 'is booked against it. Nothing was added to the patch.');
    }

    const order = orders[0];

    assertNotCancelled(order);

    /*
     * Every live line, with what shipped worked out from it.
     *
     * `current_quantity > 0` keeps out the lines Shopify left behind at nought
     * when they were cancelled, refunded or edited away — it leaves the row in
     * place rather than deleting it, and 18,643 of the mirror's lines are
     * exactly that. The column is NOT NULL, so the
     * `COALESCE(current_quantity, quantity)` that used to stand here never
     * once fell through; it only read as though it might.
     *
     * The rest — how much of the line shipped, and what that part is worth —
     * is `postableLines`, which is where the arithmetic and its reasons live.
     */
    const mirror = await query<any>(
      `SELECT title, variant_title, sku, variant_sku,
              quantity, current_quantity, unfulfilled_quantity,
              discounted_total, original_total
         FROM sd_order_line_items
        WHERE order_id = $1
          AND current_quantity > 0
        ORDER BY title`, [order.id]);

    const postable = postableLines(order.name, mirror);

    /* Shaped as the rest of this method has always expected: a title, a
       quantity and a SKU to resolve against the catalogue. The quantity is
       now the shipped part of the line rather than the whole of it. */
    const lines = postable.map((l) => ({
      title: l.title, variantTitle: l.variantTitle, sku: l.sku,
      qty: l.quantity, value: l.value, unitPrice: l.unitPrice,
    }));

    if (!lines.length) {
      throw new BadRequestException(
        `${order.name} has nothing to book yet — nothing on it has shipped, `
        + 'or every line is cancelled, refunded or of no value. Nothing was '
        + 'added to the patch.');
    }

    /*
     * What the catalogue calls each item, and what WH-02 holds of it.
     *
     * Both read the spreadsheet, which is the one part of this that can fail
     * for reasons outside the portal — a revoked key, a rate limit, a tab
     * renamed. Caught here so the screen says which, rather than turning
     * every one of them into "Something went wrong" at the top level and
     * leaving the number that was typed looking like the problem.
     */
    let items: Awaited<ReturnType<typeof this.reader.items>>;
    let balances: Awaited<ReturnType<typeof this.reader.balances>>;
    try {
      [items, balances] = await Promise.all([
        this.reader.items(), this.reader.balances(),
      ]);
    } catch (e: any) {
      throw new BadRequestException(
        `${order.name} was found, but the warehouse sheet could not be read: `
        + `${e?.message ?? 'no reason given'}`);
    }

    /*
     * Shopify and the catalogue do not share a code.
     *
     * A scarf does: `WGS-210007` on both sides, which is a map lookup.
     * Clothing does not — those items came over with an Item Code and no
     * SKU of their own, while the Shopify variant carries whatever string
     * whoever listed it typed. And a catalogue name is
     * `<colour> <kind> <material>` built from three cells, where Shopify's
     * title for the same thing is written by whoever listed it.
     *
     * Every way of recognising a line now lives in `write/clothing-match.ts`
     * — the SKU, a confirmed alias, the Item Code, the exact name, and the
     * colour prefix that has always run — in that order, each exact, and
     * none of them choosing between two possible answers. See the note at
     * the top of that file for why ambiguity is asked about rather than
     * resolved.
     */

    /*
     * What THIS order can actually draw on, which is not the same question
     * for the two stores.
     *
     * A Global order is posted against the Global shelf and weighed against
     * that shelf alone: `planWithdrawals` takes its strict branch and there
     * is no fallback. Summing the whole selling warehouse therefore put a
     * number on the screen that the posting would not honour -- Celeste
     * Modal Scarf read 15 against a Global order with 10 on the Global shelf
     * and 5 on Local, and the posting refuses at 11. Showing stock that
     * cannot be sold is worse than showing none: it sends someone to pick
     * pieces that are not theirs to pick.
     *
     * Local keeps the whole warehouse, and that is not an oversight. A
     * national order prefers the Local shelf but may spill onto Global, so
     * every piece in WH-02 genuinely is available to it. The two differ here
     * because the allocation rules differ there.
     */
    const onHand = new Map<string, number>();
    for (const b of balances) {
      if (b.warehouse !== SELLING_WAREHOUSE) continue;
      if (channel === 'GLOBAL' && b.location !== GLOBAL_SHELF) continue;
      onHand.set(loose(b.item), (onHand.get(loose(b.item)) ?? 0) + b.balance);
    }

    /*
     * The STORE says which market. Not the currency.
     *
     * This read `order.currency_code === 'EGP' ? 'local' : 'global'`, which
     * is wrong in both directions and quietly: a Local order priced in USD
     * was booked as global and came off the Global shelf, and a Global order
     * priced in EGP came off Local. Currency is a property of how an order
     * was paid for; the store is the property being asked about. A shop can
     * sell in several currencies and both can sell in one.
     *
     * The selected store decides it, which is also what makes the shelf
     * decision below defensible -- they are now the same fact, read once.
     */
    const scope: 'local' | 'global' = channel === 'GLOBAL' ? 'global' : 'local';

    /*
     * Resolve first, then take the sets apart.
     *
     * The SKU is tried before the name because it is exact and the name
     * match is a guess by construction — but it is tried as an exact
     * lookup only: a Shopify SKU that is not in the catalogue falls through
     * to the name match that has always run, so nothing that resolved
     * yesterday stops resolving today.
     *
     * Then `expandSets` replaces any line that resolved to a 200-block item
     * with its scarf and its inner cap. Nothing in it reads the word "Set";
     * see the note at the top of `write/set-expansion.ts` for why the block
     * is the better question and what it keeps out.
     */
    const catalogue = bySku(items as CatalogueEntry[]);

    /* The same catalogue indexed by product rather than by listing.
     *
     * A set and its components are not guaranteed to be listed in the same
     * channel: the prefix is where a thing is sold and the digits are what it
     * is, so `WGS-200016` and `WLPOS-210016` can be one set and its scarf.
     * `expandSets` tries the set's own channel first and falls back to this.
     * See `docs/SKU-SCHEME.md`. */
    const products = byDigits(items as CatalogueEntry[]);

    /*
     * What has already been confirmed.
     *
     * `cat_item_skus` is the table that holds every string an item has ever
     * been known by, and a Shopify code somebody has confirmed is one more
     * of those. Read here rather than carried on the catalogue row because
     * an item has one canonical SKU and any number of aliases.
     */
    const aliasRows = await query<any>(
      `SELECT s.sku, i.name
         FROM cat_item_skus s
         JOIN cat_items i ON i.id = s.item_id
        WHERE s.is_canonical = false
          AND i.merged_into IS NULL AND i.excluded_at IS NULL`);

    const sources = buildMatchSources(
      items.map((i) => ({
        sku: String((i as any).sku ?? ''),
        code: String((i as any).code ?? ''),
        name: i.name,
      })),
      aliasRows.map((r) => ({ sku: String(r.sku), name: String(r.name) })));

    /*
     * What each Shopify line resolved to, kept against its title.
     *
     * A line that resolved to nothing keeps its Shopify title all the way
     * to the screen, so the title is what ties the answer back to the
     * question the screen has to ask about it.
     */
    const outcomes = new Map<string, MatchOutcome & { sku: string }>();
    for (const l of lines) {
      const out = matchShopifyLine({
        sku: l.sku, title: l.title, variantTitle: (l as any).variantTitle,
      }, sources);
      outcomes.set(loose(String(l.title ?? '')),
        { ...out, sku: String(l.sku ?? '').trim() });

      /* A channel nobody has registered here yet.
       *
       * The line is not refused for it -- the digits say which product it is
       * whatever prefix they arrive under -- but a prefix the catalogue has
       * never used is either a channel that opened without the Hub being
       * told, or a SKU that is simply wrong. Both are worth somebody's
       * attention, and neither is worth stopping an order for. */
      if (out.unknownChannel) {
        this.log.warn(JSON.stringify({
          evt: 'warehouse.orders.sku.unknown_channel',
          order: order.name,
          channel: out.unknownChannel,
          sku: String(l.sku ?? '').trim(),
          resolved: out.item?.sku ?? null,
          how: out.how,
        }));
      }
    }

    const expansion = expandSets(lines.map((l) => ({
      title: String(l.title ?? ''),
      quantity: Number(l.qty) || 0,
      resolved: outcomes.get(loose(String(l.title ?? '')))?.item ?? null,
    })), catalogue, products);

    if (expansion.unresolved.length) {
      this.log.warn(JSON.stringify({
        evt: 'warehouse.orders.set.unresolved',
        order: order.name,
        sets: expansion.unresolved,
      }));
    }

    return {
      found: true,
      reference: order.name,
      /* Sent back so the patch can be posted against the same store it was
         found in, without the screen having to remember or re-assert it. */
      store: channel,
      scope,
      lines: expansion.lines.map((l) => {
        /* Only an unmatched line has a question attached: a line that
           resolved has nothing to ask about. */
        const asked = l.known ? undefined : outcomes.get(loose(l.item));
        return {
          item: l.item,
          quantity: l.quantity,
          onHand: l.known ? (onHand.get(loose(l.item)) ?? 0) : 0,
          known: l.known && !l.problem,
          ...(l.fromSet ? { fromSet: l.fromSet } : {}),
          ...(l.problem ? { problem: l.problem } : {}),
          ...(asked?.candidates.length
            ? { candidates: asked.candidates } : {}),
          /* The string a confirmation would be saved against. Absent when
             Shopify carried none, in which case there is nothing to alias
             and the catalogue needs the item itself. */
          ...(asked?.sku ? { shopifySku: asked.sku } : {}),
        };
      }),
      ...(expansion.unresolved.length
        ? { unresolvedSets: expansion.unresolved } : {}),
    };
  }

  /**
   * Post a whole patch.
   *
   * Everything is checked before anything is queued. A patch half-posted is
   * worse than one refused: the orders are on one printed sheet, and the
   * keeper has no way to tell which half went in.
   */
  async postPatch(p: Principal, dto: { orders: PatchOrder[] }) {
    const orders = (dto?.orders ?? []).filter((o) => o?.reference);
    if (!orders.length) throw new BadRequestException('Add at least one order.');

    const patch = await this.nextPatch();

    /* No reference twice on one patch. */
    const seen = new Set<string>();
    for (const o of orders) {
      /* Keyed by store as well as reference. The same number in two stores
         is two different orders and both may legitimately be on one patch;
         keying on the reference alone would refuse the second. */
      const key = `${o.store ?? 'LOCAL'}:${o.reference.trim().toLowerCase()}`;
      if (seen.has(key)) {
        throw new BadRequestException(
          `${o.reference} is on this patch twice for the `
          + `${label(o.store ?? 'LOCAL')} store.`);
      }
      seen.add(key);
    }

    /*
     * Nor unfulfilled, cancelled or unknown to Shopify.
     *
     * The lookup already refuses these, but the lookup is a screen and this
     * is the door. A patch can be saved and re-sent, a line can be typed by
     * hand, and an order can be refunded between the two — so the rule is
     * asked again here, against the mirror, with nothing posted if any
     * order on the patch fails it.
     */
    for (const o of orders) {
      /*
       * Worked out again from the mirror, by the same method the screen
       * used, and the patch is checked against the answer.
       *
       * `lookup` rather than a second copy of the rule: a patch can be
       * saved and re-sent, a line can be typed by hand, and an order can be
       * refunded or part-shipped between loading and posting. Asking the
       * same function again is the only way the door and the screen cannot
       * drift apart — and it is the door that matters.
       */
      /* In the store the screen used. `store` is the keeper's selection and
         is the only thing that says which #1001 is meant. */
      const live = await this.lookup(o.reference, o.store ?? 'LOCAL');

      const allowed = new Map<string, number>();
      for (const l of live.lines) {
        if (!l.known) continue;
        allowed.set(loose(l.item), (allowed.get(loose(l.item)) ?? 0) + l.quantity);
      }

      for (const l of o.lines ?? []) {
        const want = Number(l?.quantity);
        const may = allowed.get(loose(String(l?.item ?? ''))) ?? 0;
        if (may <= 0) {
          throw new BadRequestException(
            `${o.reference}: "${l?.item}" is not a shipped line on that `
            + 'order. Only what Shopify has fulfilled can be booked out of '
            + 'the warehouse. Nothing on this patch was posted.');
        }
        if (want > may) {
          throw new BadRequestException(
            `${o.reference}: only ${may} of "${l?.item}" ${may === 1 ? 'has' : 'have'} `
            + `shipped, and ${want} ${want === 1 ? 'was' : 'were'} on the patch. `
            + 'The rest is still in the building. Nothing was posted.');
        }
      }
    }

    /* Nor already in the ledger from an earlier patch. */
    for (const o of orders) {
      const dupe = await this.reader.alreadyPosted('order', o.reference, 'NEW ORDER');
      if (dupe) {
        throw new BadRequestException(
          `${o.reference} was already posted on ${dupe.date} by `
          + `${dupe.enteredBy || 'somebody'} (sheet row ${dupe.rowNumber}). `
          + 'Nothing on this patch was posted.');
      }
    }

    const items = await this.reader.items();
    const known = new Set(items.map((i) => loose(i.name)));
    /*
     * The sets, by name, so a set can never be booked as itself.
     *
     * `lookup` already replaces a set line with its two components, so in
     * normal use nothing reaches here carrying one. This is the guard for
     * everything that is not normal use: a line typed by hand, a saved
     * patch from before the expansion existed, a request built by something
     * other than the screen. A set has no shelf — booking it takes stock
     * off a row holding zero while the two rows that do hold it stay where
     * they are, and the ledger then disagrees with the building.
     */
    const sets = new Map<string, string>();
    for (const i of items) {
      if (isSetSku(i.sku)) sets.set(loose(i.name), i.sku);
    }
    const balances = await this.reader.balances();

    /* What WH-02 holds, counted down as the patch is checked — several
       orders on one patch can want the same item, and each one on its own
       might fit while together they do not. */
    const remaining = new Map<string, number>();
    for (const b of balances) {
      if (b.warehouse !== SELLING_WAREHOUSE) continue;
      remaining.set(loose(b.item), (remaining.get(loose(b.item)) ?? 0) + b.balance);
    }

    for (const o of orders) {
      for (const l of o.lines ?? []) {
        const item = String(l?.item ?? '').trim();
        const qty = Number(l?.quantity);

        if (!item) throw new BadRequestException(`${o.reference} has a line with no item.`);
        if (!Number.isInteger(qty) || qty < 1) {
          throw new BadRequestException(`${o.reference}: "${item}" needs a whole quantity of 1 or more.`);
        }
        if (!known.has(loose(item))) {
          throw new BadRequestException(
            `${o.reference}: "${item}" is not an item in the sheet. `
            + 'Create it first, or take the line off this patch.');
        }

        const setSku = sets.get(loose(item));
        if (setSku) {
          throw new BadRequestException(
            `${o.reference}: "${item}" (${setSku}) is a set, and the `
            + 'warehouse does not stock sets. It books as its scarf and its '
            + 'inner cap — look the order up again and the lines will come '
            + 'back split. Nothing on this patch was posted.');
        }

        const have = remaining.get(loose(item)) ?? 0;
        if (qty > have) {
          throw new BadRequestException(
            `"${item}": ${SELLING_WAREHOUSE} has ${have} left once the rest of `
            + `this patch is taken, and ${o.reference} wants ${qty}.`);
        }
        remaining.set(loose(item), have - qty);
      }
    }

    /*
     * Everything checks out; now it can be written — through the writer
     * contract, which is what makes this one method work against either
     * store.
     *
     * It used to build fifteen-cell rows and enqueue them itself. That is a
     * direct sheet write in the middle of a service that otherwise reads
     * PostgreSQL, and it would have gone on writing to the sheet after the
     * cutover while every other posting went to the ledger — orders missing
     * from the balances, and nothing failing loudly.
     *
     * One post per order rather than per line: an order is one movement
     * with several lines, its reference identifies it, and `NEW_ORDER`
     * refuses a reference the ledger already carries.
     */
    const events: string[] = [];
    let rows = 0;

    for (const o of orders) {
      const ref = orderNumber(o.reference);
      /* Re-derived here from the selected store rather than read off the
         body. `scope` arrives in the request and a request can say anything;
         the market a sale is counted in and the shelf it comes off are not
         things the browser gets to assert. The lookup above already proved
         this reference exists in this store. */
      const channel: Channel = o.store ?? 'LOCAL';
      const scope: 'local' | 'global' = channel === 'GLOBAL' ? 'global' : 'local';
      const posted = await this.txWriter.post(p, {
        type: 'NEW_ORDER',
        warehouse: SELLING_WAREHOUSE,
        patch,
        /* Local and global order numbers are different columns, and which
           one it is decides the market the sale is counted in.
         *
         * A global sale also NAMES ITS SHELF, and that is the whole of the
         * strict allocation. `post` resolves `location` to a shelf id, and
         * `planWithdrawals` takes the branch it has always taken for a
         * posting that named one: weigh the line against that shelf, take it
         * off that shelf, no fallback. So Global cannot spill onto Local --
         * not because a rule forbids it, but because the other shelves are
         * never looked at. Short stock raises before anything is written,
         * inside the same transaction as the rest of the patch, so there is
         * no partial deduction to unwind.
         *
         * A local sale names no shelf and keeps the spill it has always had:
         * Local first, then whatever else WH-02 holds. That behaviour is
         * shipped, the business asked for it to be preserved, and nothing
         * here touches it. */
        ...(scope === 'global'
          ? { globalOrder: ref, location: GLOBAL_SHELF }
          : { nationalOrder: ref }),
        lines: o.lines.map((l) => ({ item: l.item, quantity: l.quantity })),
        /* Derived from the order itself, so a retry after a dropped
           connection posts it once however many times the button is
           pressed. The reference is what `NEW_ORDER` deduplicates on. */
        /* Global gets its own prefix; Local keeps exactly the key it has
           always had. `neworder:1001` would be the same string for Local
           #1001 and Global #1001, and the second would be absorbed as a
           retry of the first and silently not posted. Giving BOTH stores a
           new prefix would be the worse fix: every Local order already in
           the ledger under the old key would become postable a second time. */
        opId: (scope === 'global'
          ? `neworder:global:${ref}` : `neworder:${ref}`)
          .replace(/[^0-9a-zA-Z:.-]/g, '-'),
      }, false);

      events.push(...posted.events);
      rows += posted.rows;
    }

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.orders.patch',
      entityType: 'warehouse_patch', entityId: patch,
      payload: {
        orders: orders.length,
        rows,
        pieces: orders.reduce(
          (n, o) => n + o.lines.reduce((m, l) => m + l.quantity, 0), 0),
      },
    });

    await this.reader.invalidate();

    return {
      ok: true,
      patch,
      orders: orders.length,
      /*
       * Ledger rows — one per line, or one per shelf where a line had to
       * come off more than one. `pieces` below is what was sold and is
       * what the screen reports; this is how many movements recording it
       * went in, which is the figure to compare against the ledger.
       */
      rows,
      pieces: orders.reduce(
        (n, o) => n + o.lines.reduce((m, l) => m + l.quantity, 0), 0),
    };
  }

  /**
   * The printable sheet for one patch.
   *
   * Orders only: transfers and quality checks on the same patch are left
   * out, which is what the Apps Script's own template does and for the same
   * reason — the paper is a list of what was sold, and a transfer on it
   * reads as another order.
   */
  async template(patch: string) {
    const name = String(patch ?? '').trim().replace(/^#/, '');
    if (!name) throw new BadRequestException('Which patch?');

    /*
     * The patch's own rows, through the reader rather than off the tab.
     *
     * `movements()` is newest-first and capped; one patch is a handful of
     * rows, so the cap is never reached by a real patch — and reading it
     * here means the paper is printed from whichever store the reads are
     * coming from, rather than always from the sheet.
     */
    const ledger = await this.reader.movements({ patch: name, limit: 2000 });
    const items = await this.reader.items();
    const groupOf = new Map(items.map((i) => [loose(i.name), i.group || 'Other']));

    const lines: any[] = [];
    const orders = new Set<string>();
    let entered = '';
    let date: any = '';

    /* Oldest first, so `entered` and `date` take the first row of the patch
       rather than the last — the paper says when the patch was made. */
    for (const r of [...ledger].reverse()) {
      const kind = String(r.kind ?? '').trim();
      if (kind === 'Transfer' || kind === 'Quality Check') continue;

      const item = String(r.item ?? '').trim();
      if (!item) continue;

      const qty = (Number(r.stockOut) || 0) || (Number(r.stockIn) || 0);
      if (!qty) continue;

      const ref = String(r.nationalOrder ?? '').trim()
        || String(r.globalOrder ?? '').trim();
      if (ref) orders.add(ref);

      entered ||= String(r.enteredBy ?? '').trim();
      date ||= r.date ?? '';

      lines.push({
        item, order: ref, quantity: qty, kind,
        group: groupOf.get(loose(item)) ?? 'Other',
      });
    }

    if (!lines.length) {
      return { patch: name, found: false, groups: [], orders: 0, items: 0, total: 0 };
    }

    /* Grouped by collection, as the paper is read: the person picking walks
       the shelves by group, not by order. */
    const byGroup = new Map<string, any[]>();
    for (const l of lines) {
      const g = byGroup.get(l.group) ?? [];
      g.push(l);
      byGroup.set(l.group, g);
    }

    return {
      patch: name,
      found: true,
      date,
      enteredBy: entered,
      orders: orders.size,
      items: new Set(lines.map((l) => loose(l.item))).size,
      total: lines.reduce((n, l) => n + l.quantity, 0),
      groups: [...byGroup.entries()]
        .map(([group, rows]) => ({
          group,
          total: rows.reduce((n: number, l: any) => n + l.quantity, 0),
          lines: rows.sort((a: any, b: any) => a.item.localeCompare(b.item)),
        }))
        .sort((a, b) => b.total - a.total),
    };
  }
}

/** Names are compared with their spacing collapsed; 216 have a double space. */
function loose(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}