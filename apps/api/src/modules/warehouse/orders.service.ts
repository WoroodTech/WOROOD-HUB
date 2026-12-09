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
import { query } from '../../common/db';
import { Principal } from '../../common/auth';
import { AuditService } from '../../core/core.module';
import { WarehouseReader } from './read/warehouse-reader';
import { WarehouseTxWriter } from './write/warehouse-writers';
import { orderNumber } from './domain';
import {
  CatalogueEntry, UnresolvedSet, bySku, expandSets, isSetSku,
  resolveShopifyLine,
} from './write/set-expansion';

/** Everything sold leaves from here. */
export const SELLING_WAREHOUSE = 'WH-02';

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
}

export interface PatchOrder {
  reference: string;
  /** Local or Global, which decides which order column the row carries. */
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
  ) {}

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
  async lookup(reference: string): Promise<PatchOrder & { found: true }> {
    const ref = String(reference ?? '').trim();
    if (!ref) throw new BadRequestException('Enter the order number.');

    /* Shopify order names carry a #; people type it either way. */
    const bare = ref.replace(/^#/, '');

    /* Only what the patch needs: the order's own id, the name to show, and
       the currency that decides its market. The shop was joined in for a
       `domain` column that does not exist on `sd_shops` — nothing read it,
       and every lookup failed on the join rather than on anything real. */
    const orders = await query<any>(
      `SELECT o.id, o.name, o.currency_code
         FROM sd_orders o
        WHERE o.name = $1 OR o.name = $2
        ORDER BY o.shopify_created_at DESC
        LIMIT 1`, [ref, `#${bare}`]);

    if (!orders.length) {
      throw new NotFoundException(
        `No order called ${ref}. Check the number on the sheet — it is the `
        + 'order name as Shopify shows it.');
    }

    const order = orders[0];

    const lines = await query<any>(
      `SELECT title, sku, COALESCE(current_quantity, quantity) AS qty
         FROM sd_order_line_items
        WHERE order_id = $1
        ORDER BY title`, [order.id]);

    if (!lines.length) {
      throw new BadRequestException(
        `${order.name} has no line items — nothing to book against a patch.`);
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

    const byName = new Map(
      items.map((i) => [loose(i.name), i.name]));

    /*
     * Shopify and the sheet do not share a code.
     *
     * An item in the sheet is `<colour> <kind> <material>`, built from three
     * cells — "Scarlet Rouge Printed Cotton". Shopify's own title for the
     * same thing is written by whoever listed it — "Scarlet Rouge Modal
     * Scarf" — and its SKU is not the sheet's item code. An exact match on
     * the full name therefore fails for almost everything, which is why a
     * patch of real orders came back as five items nobody could find.
     *
     * So the colour is matched instead: the leading words up to the kind,
     * which is the part both names agree on.
     *
     * Where that leaves a choice — "Deep Maroon" is the colour of both a
     * Plain Cotton and a Printed Cotton — nothing is matched at all. Picking
     * one would take the stock off whichever happened to sort first, and a
     * patch is what moves the inventory: a wrong guess here is pieces
     * missing from a shelf nobody will reconcile for weeks. Unmatched says
     * so on the screen and can be fixed in a moment; silently wrong cannot.
     */
    const byPrefix = new Map<string, string[]>();
    for (const i of items) {
      const words = loose(i.name).split(' ');
      /*
       * One and two words: the colour is sometimes one and sometimes two —
       * "Pink Plain Cotton" against "Chocolate cocoa Plain Cotton" — and it
       * is the colour alone that a Shopify title shares, since the words
       * after it are that listing's own ("Modal Scarf", not "Plain Cotton").
       */
      for (const n of [1, 2]) {
        if (words.length < n) continue;
        const key = words.slice(0, n).join(' ');
        const at = byPrefix.get(key) ?? [];
        if (!at.includes(i.name)) at.push(i.name);
        byPrefix.set(key, at);
      }
    }

    /** The sheet's name for a Shopify title, where there is exactly one. */
    const match = (title: string): string | null => {
      const exact = byName.get(loose(title));
      if (exact) return exact;

      const words = loose(title).split(' ');
      /* A bare colour is not a product. "Pink" on its own would match the
         one pink item in the sheet and quietly take its stock, so a title
         has to carry at least what it is as well. */
      if (words.length < 2) return null;

      /* Longest first: "chocolate cocoa" names one item where "chocolate"
         alone might name several. */
      for (const n of [2, 1]) {
        if (words.length < n) continue;
        const found = byPrefix.get(words.slice(0, n).join(' '));
        /* Exactly one, or none: see above. */
        if (found?.length === 1) return found[0];
      }
      return null;
    };

    const onHand = new Map<string, number>();
    for (const b of balances) {
      if (b.warehouse !== SELLING_WAREHOUSE) continue;
      onHand.set(loose(b.item), (onHand.get(loose(b.item)) ?? 0) + b.balance);
    }

    /*
     * The currency says which market, and which market says which order
     * column the ledger row carries — the sheet keeps local and global
     * order numbers apart.
     */
    const scope: 'local' | 'global' = order.currency_code === 'EGP'
      ? 'local' : 'global';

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
    const byItemName = new Map(items.map((i) => [loose(i.name), i]));

    /** The existing colour-prefix matcher, as a catalogue lookup. */
    const matchToCatalogue = (title: string): CatalogueEntry | null => {
      const matched = match(title);
      return matched
        ? (byItemName.get(loose(matched)) as CatalogueEntry) ?? null : null;
    };

    const expansion = expandSets(lines.map((l) => ({
      title: String(l.title ?? ''),
      quantity: Number(l.qty) || 0,
      resolved: resolveShopifyLine(l, catalogue, matchToCatalogue),
    })), catalogue);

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
      scope,
      lines: expansion.lines.map((l) => ({
        item: l.item,
        quantity: l.quantity,
        onHand: l.known ? (onHand.get(loose(l.item)) ?? 0) : 0,
        known: l.known && !l.problem,
        ...(l.fromSet ? { fromSet: l.fromSet } : {}),
        ...(l.problem ? { problem: l.problem } : {}),
      })),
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
      const key = o.reference.trim().toLowerCase();
      if (seen.has(key)) {
        throw new BadRequestException(`${o.reference} is on this patch twice.`);
      }
      seen.add(key);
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
      const posted = await this.txWriter.post(p, {
        type: 'NEW_ORDER',
        warehouse: SELLING_WAREHOUSE,
        patch,
        /* Local and global order numbers are different columns, and which
           one it is decides the market the sale is counted in. */
        ...(o.scope === 'global'
          ? { globalOrder: ref } : { nationalOrder: ref }),
        lines: o.lines.map((l) => ({ item: l.item, quantity: l.quantity })),
        /* Derived from the order itself, so a retry after a dropped
           connection posts it once however many times the button is
           pressed. The reference is what `NEW_ORDER` deduplicates on. */
        opId: `neworder:${ref}`.replace(/[^0-9a-zA-Z:.-]/g, '-'),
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