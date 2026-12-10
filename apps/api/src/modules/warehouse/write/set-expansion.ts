/**
 * A set is two things, and the warehouse only ever holds the two things.
 *
 * Shopify sells `Cool Mint Bamboo Set`. The warehouse has never had a shelf
 * for it: what leaves the building is one `Cool Mint Bamboo Scarf` and one
 * `Cool Mint Bamboo Inner Cap`. Booking the set as an item takes stock off a
 * row that has none and leaves the two rows that do untouched — the order
 * ships, the ledger says nothing moved, and the shelf disagrees with the
 * portal by two pieces that nobody will reconcile for weeks.
 *
 * So a set line is replaced, here, by its two component lines.
 *
 * ## What decides that a line is a set
 *
 * **The SKU block, and nothing else.**
 *
 * SKUs are laid out in blocks of a hundred thousand within a family, and
 * the trailing three digits are the colour:
 *
 * ```
 *   WGS-200007   the set
 *   WGS-210007   the scarf        same family, same colour
 *   WGS-220007   the inner cap
 * ```
 *
 * The catalogue bears this out exactly. Of 509 items, 50 carry a 200-block
 * SKU and **all 50 are named as sets**; every item named as a set carries a
 * 200-block SKU, with one deliberate exception below. That is a biconditional,
 * not a heuristic, which is why no part of this reads the word "Set".
 *
 * Two things that the word would have caught and the block correctly does
 * not:
 *
 *   · `Hijab Magnet Set` — a Shopify product, not in the catalogue at all.
 *     It has no components to expand into and is left exactly as it is.
 *   · `Apple Green Bamboo Set-THE LUCKY FIND`, `SPPOS-400013` — a campaign
 *     bundle in the 400 block. It is stocked as itself.
 *
 * And the matching never crosses a family: `WGS-200012` is `Frappé` and
 * `WLPOS-200012` is `Frappe`, two different products whose SKUs differ only
 * in the family. A colour-prefix match would have had to choose between
 * them; this does not have to look at the colour at all.
 *
 * ## Seven sets have no components
 *
 * `WGS-200004`, `-200005`, `-200006`, `-200008`, `-200015`, `-200016` and
 * `-200018` — Butter Yellow, Caramel, Cinnamon, Crimson Berry, Indigo Blue,
 * Marshmallow and Navy — are sets whose 210 and 220 twins are not in the
 * catalogue. All 25 of the `WLPOS` sets are complete.
 *
 * **Those are reported, not guessed at and not quietly dropped.** The line
 * comes back unexpanded and marked unpostable, naming the two SKUs that are
 * missing, so somebody creates them and the order goes in correctly. Half an
 * order posted is worse than none: the keeper has no way to tell which half.
 */

/** A catalogue item, as much of one as any of this needs. */
export interface CatalogueEntry {
  sku: string;
  name: string;
}

/** The set block, and the two blocks a set is made of. */
export const SET_BLOCK = '200';
export const SCARF_BLOCK = '210';
export const INNER_CAP_BLOCK = '220';

/**
 * A structured SKU, split where it means something.
 *
 * `WGS-200007` is the family `WGS`, the block `200`, the colour `007`. A SKU
 * that is not this shape returns `null` and is simply not a set — which is
 * most of the catalogue and all of the legacy codes.
 */
export interface SkuParts {
  family: string;
  block: string;
  tail: string;
}

const STRUCTURED = /^([A-Za-z]+)-(\d{3})(\d{3})$/;

export function parseSku(sku: unknown): SkuParts | null {
  const m = STRUCTURED.exec(String(sku ?? '').trim());
  if (!m) return null;
  return { family: m[1].toUpperCase(), block: m[2], tail: m[3] };
}

/** Is this the SKU of a set? */
export function isSetSku(sku: unknown): boolean {
  return parseSku(sku)?.block === SET_BLOCK;
}

/** The SKU a set's component would carry, in the given block. */
export function componentSku(parts: SkuParts, block: string): string {
  return `${parts.family}-${block}${parts.tail}`;
}

/**
 * The six digits, without the channel.
 *
 * The digits are the product; the prefix is only the selling channel it is
 * listed in. `WGS-210007` and `WLS-210007` are one scarf sold in two places,
 * not two scarves. See `docs/SKU-SCHEME.md`.
 */
export function digitsOf(sku: unknown): string | null {
  const p = parseSku(sku);
  return p ? p.block + p.tail : null;
}

/**
 * Index a catalogue by product, ignoring the channel.
 *
 * A list rather than a single entry, because two live items sharing digits is
 * a catalogue error this must be able to see rather than silently resolve. It
 * does not happen today -- all 356 live codes carry exactly one item -- and
 * the day it does, the set reports it instead of picking.
 */
export function byDigits(items: CatalogueEntry[]): Map<string, CatalogueEntry[]> {
  const out = new Map<string, CatalogueEntry[]>();
  for (const i of items) {
    const d = digitsOf(i.sku);
    if (!d) continue;
    const at = out.get(d) ?? [];
    at.push(i);
    out.set(d, at);
  }
  return out;
}

/**
 * Which catalogue item a Shopify line is, if any.
 *
 * Two attempts, in this order, and the order is the whole of the change
 * this function was extracted to make reviewable:
 *
 *   1. **the line's own SKU, matched exactly.** Case and surrounding space
 *      are normalised because both sides come from columns people type
 *      into; nothing else is. `WGS-210007` resolves to `WGS-210007` and to
 *      nothing else, so this step cannot reach an unrelated product — a
 *      wrong answer here would mean two different products sharing a SKU,
 *      which is a catalogue error and not something matching can paper
 *      over.
 *
 *   2. **the name match that has always run**, unchanged, for every line
 *      whose SKU is absent or is not in the catalogue. That is the
 *      colour-prefix matcher in `orders.service.ts`, which refuses to
 *      answer where a colour names more than one item.
 *
 * So the SKU can only ever turn an unresolved line into a resolved one, or
 * a *differently* resolved one where Shopify and the colour prefix
 * disagreed — and where they disagree the canonical identifier is the one
 * to believe. Nothing that resolved by name before stops resolving.
 *
 * `byName` is passed in rather than imported so this stays testable without
 * a catalogue read; `orders.service.ts` gives it the existing matcher.
 */
export function resolveShopifyLine(
  line: { sku?: unknown; title?: unknown },
  catalogue: Map<string, CatalogueEntry>,
  byName: (title: string) => CatalogueEntry | null,
): CatalogueEntry | null {
  const sku = String(line.sku ?? '').trim().toUpperCase();
  const exact = sku ? catalogue.get(sku) : undefined;
  if (exact) return exact;
  return byName(String(line.title ?? '')) ?? null;
}

/** A line as it arrives: a Shopify title, a quantity, and what it resolved to. */
export interface ResolvedOrderLine {
  /** Shopify's own title, kept for the unmatched case and for messages. */
  title: string;
  quantity: number;
  /** The catalogue item it resolved to, by SKU or by name. `null` if none. */
  resolved: CatalogueEntry | null;
}

/** A line as it leaves: always a catalogue name where one is known. */
export interface ExpandedOrderLine {
  /** The catalogue's name, exactly — never a name this file made up. */
  item: string;
  quantity: number;
  /** Whether the catalogue knows it, which is what decides postability. */
  known: boolean;
  /** The set this came out of, when it came out of one. */
  fromSet?: string;
  /**
   * Why this line cannot be posted as it stands.
   *
   * Set on a set whose components are missing, which is the one case where
   * a line resolves to a real catalogue item and still must not be booked.
   */
  problem?: string;
}

/** A set that could not be taken apart, for the caller to report. */
export interface UnresolvedSet {
  set: string;
  sku: string;
  /** The component SKUs the catalogue does not have. */
  missing: string[];
}

/**
 * Index a catalogue by SKU.
 *
 * Case and surrounding space are normalised because they come from a
 * spreadsheet column that people have typed into for years. Nothing else is:
 * two different SKUs are two different items, always.
 */
export function bySku(items: CatalogueEntry[]): Map<string, CatalogueEntry> {
  const out = new Map<string, CatalogueEntry>();
  for (const i of items) {
    const key = String(i.sku ?? '').trim().toUpperCase();
    if (key) out.set(key, i);
  }
  return out;
}

/**
 * The scarf and the inner cap a set is made of.
 *
 * Returns both, or the SKUs of whichever is missing. Never one of two: a set
 * that goes out as a scarf alone is an inner cap that left the building with
 * no record, which is the same error as not expanding at all and harder to
 * find afterwards.
 */
export function componentsOf(
  set: CatalogueEntry,
  catalogue: Map<string, CatalogueEntry>,
  digits?: Map<string, CatalogueEntry[]>,
): { parts: CatalogueEntry[] } | { missing: string[] } {
  const sku = parseSku(set.sku);
  if (!sku || sku.block !== SET_BLOCK) return { missing: [] };

  const blocks = [SCARF_BLOCK, INNER_CAP_BLOCK];
  const problems: string[] = [];

  const found = blocks.map((block): CatalogueEntry | null => {
    /* The set's own channel first. Where a product is listed whole in one
       channel this answers, and the behaviour is exactly what it was. */
    const same = catalogue.get(componentSku(sku, block));
    if (same) return same;

    /* Then the same product in any other channel.
     *
     * This file used to stop at the line above and call the component
     * missing, on the stated grounds that `WGS-200012` and `WLPOS-200012`
     * were different products -- Frappé against Frappe. They are not. The
     * prefix is the selling channel and the digits are the product, so those
     * two rows are one set listed twice, and the names drifted only because
     * the rows were created apart.
     *
     * Reading them as different products made seven Bamboo colours
     * unbookable: Shopify sold a set that existed as `WGS-2000NN` while the
     * only live scarf and inner cap wore `WLPOS-21/220NN`. The order
     * resolved, the expansion found nothing in `WGS`, and the line came back
     * refused with stock sitting on the shelf. */
    const across = digits?.get(block + sku.tail) ?? [];
    if (across.length === 1) return across[0];

    problems.push(across.length > 1
      /* Two live items for one product. Picking one would take stock off a
         row somebody else is counting; say so instead. */
      ? `${block}${sku.tail} (${across.length} live items share it)`
      : componentSku(sku, block));
    return null;
  });

  if (problems.length) return { missing: problems };
  return { parts: found as CatalogueEntry[] };
}

/**
 * Replace every set line with its components, and merge what collides.
 *
 * Quantities scale one for one — a set is one scarf and one inner cap, so
 * three sets are three of each. Merging matters because an order can carry a
 * set and the matching scarf separately, or two sets of the same colour as
 * two Shopify lines: left apart, the stock check would pass each line on its
 * own while the two together take more than WH-02 holds.
 *
 * Merging is by catalogue name, and only for lines the catalogue knows. Two
 * unmatched lines with the same Shopify title stay apart, because nothing
 * here knows whether they are the same thing.
 */
export function expandSets(
  lines: ResolvedOrderLine[],
  catalogue: Map<string, CatalogueEntry>,
  digits?: Map<string, CatalogueEntry[]>,
): { lines: ExpandedOrderLine[]; unresolved: UnresolvedSet[] } {
  const out: ExpandedOrderLine[] = [];
  const unresolved: UnresolvedSet[] = [];

  for (const line of lines) {
    const qty = Number(line.quantity) || 0;
    const item = line.resolved;

    if (!item || !isSetSku(item.sku)) {
      out.push({
        item: item ? item.name : String(line.title ?? '').trim(),
        quantity: qty,
        known: !!item,
      });
      continue;
    }

    const result = componentsOf(item, catalogue, digits);
    if ('missing' in result) {
      /*
       * Reported, and left on the order rather than dropped.
       *
       * `known` stays true — the catalogue does have this row — but
       * `problem` is what the caller refuses on. Dropping the line would
       * produce an order that looks complete and ships short.
       */
      unresolved.push({
        set: item.name, sku: item.sku, missing: result.missing,
      });
      out.push({
        item: item.name,
        quantity: qty,
        known: true,
        problem:
          `"${item.name}" is a set and the warehouse does not stock it. `
          + `It books as its scarf and its inner cap, and `
          + `${result.missing.length === 1
            ? `${result.missing[0]} is not`
            : `${result.missing.join(' and ')} are not`} in the catalogue. `
          + 'Create the missing item, or take this line off the patch.',
      });
      continue;
    }

    for (const part of result.parts) {
      out.push({
        item: part.name, quantity: qty, known: true, fromSet: item.name,
      });
    }
  }

  return { lines: merge(out), unresolved };
}

/** One line per known item, quantities added. See `expandSets`. */
function merge(lines: ExpandedOrderLine[]): ExpandedOrderLine[] {
  const out: ExpandedOrderLine[] = [];
  const at = new Map<string, number>();

  for (const line of lines) {
    if (!line.known) { out.push(line); continue; }
    const key = line.item.trim().toLowerCase();
    const seen = at.get(key);
    if (seen === undefined) {
      at.set(key, out.length);
      out.push({ ...line });
      continue;
    }
    const kept = out[seen];
    kept.quantity += line.quantity;
    /* A set's name survives a merge with a plain line of the same item, so
       the keeper can see where the extra piece came from. */
    if (!kept.fromSet && line.fromSet) kept.fromSet = line.fromSet;
    if (!kept.problem && line.problem) kept.problem = line.problem;
  }

  return out;
}
