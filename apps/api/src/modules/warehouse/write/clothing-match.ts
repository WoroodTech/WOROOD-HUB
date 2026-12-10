/**
 * Which catalogue item a Shopify line is, when the SKUs do not line up.
 *
 * ## The problem this exists for
 *
 * Scarves have structured SKUs on both sides — `WGS-210007` in the catalogue
 * and the same string on the Shopify variant — so matching them is a map
 * lookup and always has been.
 *
 * Clothing does not. Those items came over from the sheet with an **Item
 * Code** and no SKU digits of their own, while the Shopify variant carries
 * whatever string whoever listed it typed into the SKU box — very often that
 * same item code, and sometimes nothing at all. The result on the patch
 * screen was a line that said the item was not in the catalogue, next to an
 * item that plainly was.
 *
 * ## What is added, and what is deliberately not
 *
 * Two more exact attempts, and no new guessing:
 *
 *   · **the Item Code**, compared with the Shopify SKU, for catalogue items
 *     that have no SKU digits of their own. An item with a real SKU is not
 *     reached this way: its SKU is the identifier, and a code that collides
 *     with somebody else's SKU must not quietly win.
 *
 *   · **the name, exactly**, when Shopify carries no SKU at all. Normalised
 *     for case and spacing only — the two sides are columns people type
 *     into — and the variant title is tried appended as well, because a
 *     listing splits "Linen Shirt" and "Beige" across two fields where the
 *     catalogue holds one name.
 *
 * Nothing here shortens, stems, scores or fuzzily compares anything. Two
 * strings are the same item or they are not.
 *
 * ## Where more than one answer is possible
 *
 * **Nothing is chosen.** The candidates come back as candidates and the
 * screen asks. Picking one would take stock off whichever item happened to
 * sort first, and a patch is what moves the inventory: pieces missing from a
 * shelf nobody reconciles for weeks, against a question somebody answers in
 * a moment.
 *
 * This is also why an answer is **persisted as an alias, never as a merge**.
 * Confirming that a Shopify SKU means a catalogue item adds that string to
 * `cat_item_skus` — the table that already holds every string an item has
 * ever been known by. Two catalogue items are never joined into one, whatever
 * anybody confirms: an alias says *this code names that item*, and a merge
 * would say *these two products were always the same*, which is a claim about
 * the catalogue that no order line is evidence for.
 */
import { CatalogueEntry, digitsOf, parseSku } from './set-expansion';

/** One catalogue item, as much of one as matching needs. */
export interface MatchableItem {
  /** The canonical SKU. Empty for an item that has none. */
  sku: string;
  /** The retired Item Code. Empty where there never was one. */
  code: string;
  name: string;
}

/** An item the screen may offer as the answer to an ambiguous line. */
export interface MatchCandidate {
  sku: string;
  name: string;
  /** Why it is a candidate: `code` or `name`. */
  by: string;
}

/** How a line was matched, for the screen and for the log. */
export type MatchHow =
  'sku' | 'alias' | 'channel' | 'code' | 'name' | 'prefix' | 'none';

export interface MatchOutcome {
  /** The one catalogue item this line is, or null. */
  item: CatalogueEntry | null;
  how: MatchHow;
  /**
   * The items it could be, when it could be more than one.
   *
   * Only ever set where `item` is null: a decided line has nothing to ask
   * about, and an undecided one is the whole reason this field exists.
   */
  candidates: MatchCandidate[];
  /**
   * A channel prefix the catalogue has never used, when the line wore one.
   *
   * Not a failure, and not the reason a line did or did not resolve. A SKU
   * may arrive from a channel opened before anybody registered it here --
   * `WGSA-100053` is the expected case -- and the digits still say which
   * product it is, so the line resolves on them. This is set so somebody can
   * be told the channel exists. See `docs/SKU-SCHEME.md`.
   */
  unknownChannel?: string;
}

/** Case and spacing only. Two strings are the same item or they are not. */
export function norm(s: unknown): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** A SKU string, as both sides' columns are compared. */
export function key(s: unknown): string {
  return String(s ?? '').trim().toUpperCase();
}

/** Does this item carry a SKU of its own? */
export const hasSku = (i: { sku?: unknown }): boolean => !!key(i.sku);

/** Every way in, built once per lookup. */
export interface MatchSources {
  /** Canonical SKU to item. */
  bySku: Map<string, CatalogueEntry>;
  /** Every other string an item is known by, from `cat_item_skus`. */
  byAlias: Map<string, CatalogueEntry>;
  /** Item Code to the items carrying it that have no SKU of their own. */
  byCode: Map<string, CatalogueEntry[]>;
  /** Normalised catalogue name to items. */
  byName: Map<string, CatalogueEntry[]>;
  /**
   * The six digits, without the channel, to the items carrying them.
   *
   * The digits are the product and the prefix is only where it is sold, so
   * this is the index that answers "which product is this?" regardless of
   * which channel's SKU arrived. A list, because two live items sharing a
   * product code is a catalogue error this must see rather than resolve.
   */
  byDigits: Map<string, CatalogueEntry[]>;
  /** Every channel prefix the catalogue actually uses. */
  channels: Set<string>;
  /** The colour prefix, one and two words, to items. */
  byPrefix: Map<string, CatalogueEntry[]>;
}

/**
 * Index the catalogue every way a line may be recognised.
 *
 * `aliases` is what has already been confirmed — a Shopify SKU somebody has
 * said names a particular item. They are kept apart from the canonical SKUs
 * so the log can say which answered, and so a confirmed alias can never
 * displace an item's own SKU.
 */
export function buildMatchSources(
  items: MatchableItem[],
  aliases: { sku: string; name: string }[] = [],
): MatchSources {
  const bySku = new Map<string, CatalogueEntry>();
  const byAlias = new Map<string, CatalogueEntry>();
  const byCode = new Map<string, CatalogueEntry[]>();
  const byName = new Map<string, CatalogueEntry[]>();
  const byPrefix = new Map<string, CatalogueEntry[]>();
  const byDigits = new Map<string, CatalogueEntry[]>();
  const channels = new Set<string>();

  const entry = (i: MatchableItem): CatalogueEntry => ({
    sku: i.sku, name: i.name,
  });
  const push = (
    m: Map<string, CatalogueEntry[]>, k: string, e: CatalogueEntry,
  ) => {
    if (!k) return;
    const at = m.get(k) ?? [];
    if (!at.some((x) => norm(x.name) === norm(e.name))) at.push(e);
    m.set(k, at);
  };

  const byItemName = new Map<string, CatalogueEntry>();

  for (const i of items) {
    const e = entry(i);
    byItemName.set(norm(i.name), e);
    if (key(i.sku)) bySku.set(key(i.sku), e);

    /*
     * The Item Code is a way in only for an item with no SKU of its own.
     *
     * An item that has a SKU is identified by it. Letting its retired code
     * answer as well would let a code that happens to equal another item's
     * SKU decide a line, which is the one way this could reach the wrong
     * product while looking exact.
     */
    if (key(i.code) && !key(i.sku)) push(byCode, key(i.code), e);

    push(byName, norm(i.name), e);

    /* The product, and the channel it is listed in, kept apart. */
    const d = digitsOf(i.sku);
    if (d) push(byDigits, d, e);
    const parts = parseSku(i.sku);
    if (parts) channels.add(parts.family);

    const words = norm(i.name).split(' ');
    /* One and two words: the colour is sometimes one and sometimes two —
       "Pink Plain Cotton" against "Chocolate cocoa Plain Cotton" — and it
       is the colour alone a Shopify title shares, since the words after it
       are that listing's own. Unchanged from where this used to live. */
    for (const n of [1, 2]) {
      if (words.length < n) continue;
      push(byPrefix, words.slice(0, n).join(' '), e);
    }
  }

  for (const a of aliases) {
    const item = byItemName.get(norm(a.name));
    if (item && key(a.sku) && !bySku.has(key(a.sku))) {
      byAlias.set(key(a.sku), item);
    }
  }

  return { bySku, byAlias, byCode, byName, byPrefix, byDigits, channels };
}

const decided = (item: CatalogueEntry, how: MatchHow): MatchOutcome =>
  ({ item, how, candidates: [] });

const asking = (candidates: MatchCandidate[]): MatchOutcome =>
  ({ item: null, how: 'none', candidates });

/**
 * Which catalogue item this line is.
 *
 * In order, stopping at the first that answers with exactly one item:
 *
 *   1. the line's SKU, as a catalogue SKU;
 *   2. the line's SKU, as a confirmed alias;
 *   3. the line's SKU, as the Item Code of an item that has no SKU;
 *   4. the name, exactly, when the line carries no SKU at all;
 *   5. the colour prefix, which is the match that has always run.
 *
 * Steps 1 and 2 are a single identifier naming a single item, so they cannot
 * be ambiguous: two items sharing a SKU is a catalogue error, not something
 * matching should paper over. Steps 3, 4 and 5 can be, and where they are
 * the line comes back undecided with the candidates attached.
 */
export function matchShopifyLine(
  line: { sku?: unknown; title?: unknown; variantTitle?: unknown },
  src: MatchSources,
): MatchOutcome {
  const outcome = decide(line, src);

  /* Said once, where every path passes, so that noticing a new channel can
     never change which item a line resolved to. */
  const parts = parseSku(line.sku);
  if (parts && !src.channels.has(parts.family)) {
    outcome.unknownChannel = parts.family;
  }
  return outcome;
}

function decide(
  line: { sku?: unknown; title?: unknown; variantTitle?: unknown },
  src: MatchSources,
): MatchOutcome {
  const sku = key(line.sku);

  if (sku) {
    const own = src.bySku.get(sku);
    if (own) return decided(own, 'sku');

    const alias = src.byAlias.get(sku);
    if (alias) return decided(alias, 'alias');

    /*
     * The same product, listed in another channel.
     *
     * A SKU is `<CHANNEL>-<SIX DIGITS>`: the digits are the product and the
     * prefix is only where it is sold. `WGS-100053` and `WLS-100053` are one
     * scarf listed twice, so a line wearing a channel this catalogue does not
     * stock still names a product it does -- which is what happens the first
     * time an order arrives from a channel nobody has registered here yet.
     *
     * Below the exact SKU and the confirmed alias, because an item's own
     * identifier and a decision somebody has already made both outrank an
     * inference, however safe. Above the Item Code, which is retired.
     */
    const digits = digitsOf(sku);
    const product = digits ? src.byDigits.get(digits) ?? [] : [];
    if (product.length === 1) return decided(product[0], 'channel');
    if (product.length > 1) {
      /* One product code, two live items. Picking one would take stock off a
         row somebody else is counting. */
      return asking(product.map((c) => ({ sku: c.sku, name: c.name, by: 'code' as const })));
    }

    const coded = src.byCode.get(sku) ?? [];
    if (coded.length === 1) return decided(coded[0], 'code');
    if (coded.length > 1) {
      return asking(coded.map((c) => ({ sku: c.sku, name: c.name, by: 'code' })));
    }
  }

  /*
   * The name, exactly — only where Shopify gave no SKU.
   *
   * A line that carries a SKU nobody recognises is a listing problem, and
   * answering it from its title would hide exactly the case somebody needs
   * to see: a product whose code is wrong. It still falls through to the
   * colour prefix below, as it always did.
   */
  if (!sku) {
    const title = norm(line.title);
    const variant = norm(line.variantTitle);
    /* "Linen Shirt" + "Beige" where the catalogue holds "Linen Shirt
       Beige": one name split across two fields of a listing. */
    const tries = [title, variant ? `${title} ${variant}` : ''].filter(Boolean);

    for (const t of tries) {
      const named = src.byName.get(t) ?? [];
      if (named.length === 1) return decided(named[0], 'name');
      if (named.length > 1) {
        return asking(named.map((c) => ({ sku: c.sku, name: c.name, by: 'name' })));
      }
    }
  }

  /* The colour prefix. Longest first: "chocolate cocoa" names one item
     where "chocolate" alone might name several. */
  const words = norm(line.title).split(' ').filter(Boolean);
  /* A bare colour is not a product. "Pink" on its own would match the one
     pink item in the catalogue and quietly take its stock. */
  if (words.length >= 2) {
    for (const n of [2, 1]) {
      if (words.length < n) continue;
      const found = src.byPrefix.get(words.slice(0, n).join(' ')) ?? [];
      if (found.length === 1) return decided(found[0], 'prefix');
      if (found.length > 1) {
        /* It used to answer with nothing here, which is right — and said
           nothing about why, which is not. The candidates are what the
           screen needs to ask the only question that settles it. */
        return asking(found.map((c) => ({ sku: c.sku, name: c.name, by: 'name' })));
      }
    }
  }

  return { item: null, how: 'none', candidates: [] };
}
