/**
 * Do two records with the same number describe the same product?
 *
 * Pure functions, no database, no I/O — because this is the judgement the
 * whole merge rests on and it should be testable by writing two names and
 * reading the verdict.
 *
 * ## The rule being implemented
 *
 * A shared numeric is **evidence, not proof**. `WGS-100001` and `WLPOS-100001`
 * are one scarf listed in two channels; `SPPOS-400001` and `WLPOS-400001` are
 * a scarf and a brooch that collided because two channels issued numbers
 * without coordinating. Nothing about the digits tells those two cases apart.
 * The names do.
 *
 * So: match on the numeric, then **verify on the product**, and emit one of
 *
 *   CONFIRMED_DUPLICATE  same number, and the names agree about the product
 *   DIFFERENT_PRODUCTS   same number, and the names say they are not
 *   NEEDS_REVIEW         same number, and the names do not settle it
 *
 * ## Why fuzzy matching alone is refused
 *
 * "Alaria" and "Premium Brooch" are not similar, so fuzziness would separate
 * them correctly. But fuzziness is not *why* they must stay apart — `brooch`
 * is, and a similarity score cannot see that one word outranks the rest. So
 * the distinguishing words are checked first and separately: if one record
 * says `scarf` and the other says `brooch`, the answer is DIFFERENT_PRODUCTS
 * however alike the names look.
 *
 * Fuzziness is then used only where it is safe — on the design name, to
 * forgive the typographical drift the real files are full of: `Suger` for
 * `Sugar`, `Raspherry` for `Raspberry`, `Marshamllow` for `Marshmallow`,
 * `Royal Azur` for `Royal Azure`.
 *
 * ## Why an unmatched extra word is NEEDS_REVIEW and not a merge
 *
 * `Caribbean Cotton modal` against `Caribbean Green Modal Scarf`: the design
 * names overlap on `caribbean` and then one says `green` and the other does
 * not. That is probably the same item — and "probably" is exactly what a
 * person should be shown rather than what a script should act on.
 */

/* ------------------------------------------------- token vocabularies -- */

/**
 * Words that say what kind of thing this is. A disagreement here decides the
 * question on its own.
 *
 * Taken from the names actually present in the two files, not invented: these
 * are the nouns the exports use.
 */
const TYPE_WORDS = new Set([
  'scarf', 'scarves', 'mitzah', 'innercap', 'cap', 'bandana', 'brooch',
  'shawl', 'wrap', 'twilly', 'set', 'bundle', 'box',
]);

/** Words that say what shape it is. Also decisive when they disagree. */
const SHAPE_WORDS = new Set(['square', 'rectangle']);

/**
 * Words that describe the fabric or the grade rather than the product.
 *
 * Dropped before the names are compared, because the two files disagree about
 * them by convention rather than by fact: Shopify writes "Beau bleu Silk
 * Scarf" where the event sheet writes "Beau bleu Pure Silk-REC". Neither is
 * telling us about a different product.
 *
 * `mulberry` is deliberately **not** here, though mulberry is a silk. In this
 * catalogue it is a colour: `WGS-110014` is "Mulberry Modal Scarf", a plain
 * modal in that shade. Treating it as a fabric word emptied the design name
 * and left two identical products with nothing to compare.
 */
const MATERIAL_WORDS = new Set([
  'modal', 'silk', 'bamboo', 'cotton', 'chiffon', 'linen', 'wool',
]);

/** Marketing, channel and grading noise that carries no identity at all. */
const NOISE_WORDS = new Set([
  'premium', 'plain', 'printed', 'pure', 'luxury', 'the', 'a', 'an', 'of',
  'in', 'and', 'for', 'with', 'lucky', 'find', 'worood', 'new', 'grade',
  'collection', 'edition',
]);

/** Spelling variants collapsed before anything else looks at the words. */
const SYNONYMS: Record<string, string> = {
  sq: 'square',
  rec: 'rectangle',
  rect: 'rectangle',
  innercaps: 'innercap',
  caps: 'cap',
  sets: 'set',
};

/* ---------------------------------------------------------- normalise -- */

/**
 * Fold a product name down to comparable tokens.
 *
 * Deliberately conservative about what it removes. Colours stay — for a plain
 * product the colour *is* the identity, and dropping `navy` would make every
 * plain silk scarf look like every other one.
 */
export function tokenise(name: unknown): string[] {
  const s = String(name ?? '')
    .toLowerCase()
    .replace(/[‘’ʼ']/g, '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')   // é -> e
    .replace(/\binner\s+cap\b/g, 'innercap')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!s) return [];
  return s.split(' ')
    .map((t) => SYNONYMS[t] ?? t)
    .filter(Boolean);
}

export interface NameParts {
  raw: string;
  tokens: string[];
  /** What kind of thing it is. */
  type: Set<string>;
  /** What shape it is. */
  shape: Set<string>;
  /** The design name: what is left once kind, shape, fabric and noise go. */
  core: string[];
}

export function parseName(name: unknown): NameParts {
  const tokens = tokenise(name);
  const type = new Set<string>();
  const shape = new Set<string>();
  const core: string[] = [];
  for (const t of tokens) {
    if (TYPE_WORDS.has(t)) { type.add(t); continue; }
    if (SHAPE_WORDS.has(t)) { shape.add(t); continue; }
    if (MATERIAL_WORDS.has(t) || NOISE_WORDS.has(t)) continue;
    core.push(t);
  }
  return { raw: String(name ?? ''), tokens, type, shape, core };
}

/* ------------------------------------------------------------- fuzzy --- */

/** Levenshtein distance, capped — we only ever care whether it is small. */
export function distance(a: string, b: string, cap = 3): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u', 'y']);

/**
 * Is this the same word, allowing for a typist?
 *
 * The tolerance scales with the word, because an edit means less the longer
 * the word is: three edits in `Ishibilliah` still leaves one name, one edit in
 * `pink` leaves `pins`.
 *
 * The short-word rule is the one worth explaining. At four or five letters a
 * single edit is as likely to produce a different word as to fix a typo, and
 * both failures were real here: `pink` matched `pins` and `Rayan` matched
 * `Bayan` — two designs the catalogue genuinely holds side by side. So at that
 * length an edit is only forgiven when it is the kind typists actually make:
 *
 *   - a letter added or dropped — `Azur` for `Azure`;
 *   - one vowel written for another — `Suger` for `Sugar`.
 *
 * A swapped consonant is not forgiven, which is exactly what separates
 * `Rayan` from `Bayan` and `pink` from `pins`.
 */
export function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const len = Math.min(a.length, b.length);
  if (len < 4) return false;

  if (len <= 5) {
    if (distance(a, b, 1) > 1) return false;
    /* An insertion or a deletion: the lengths differ. */
    if (a.length !== b.length) return true;
    /* A substitution: forgiven only between vowels. */
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return VOWELS.has(a[i]) && VOWELS.has(b[i]);
    }
    return true;
  }

  const allowed = len >= 10 ? 3 : len >= 9 ? 2 : 1;
  return distance(a, b, allowed) <= allowed;
}

/* ---------------------------------------------------------- classify --- */

export type Verdict = 'CONFIRMED_DUPLICATE' | 'DIFFERENT_PRODUCTS' | 'NEEDS_REVIEW';

export interface PairVerdict {
  verdict: Verdict;
  confidence: 'high' | 'medium' | 'low';
  evidence: string;
}

/** Do two sets of decisive words contradict each other? */
function contradicts(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;       // silence is not disagreement
  for (const x of a) if (b.has(x)) return false;
  return true;
}

/**
 * Compare two names that already share a numeric identifier.
 *
 * The order of the checks is the policy. Decisive words first, because they
 * override similarity; then the design name, where similarity is allowed to
 * forgive a typo; and anything that neither confirms nor refutes falls to
 * NEEDS_REVIEW rather than to a default.
 */
export function compareNames(nameA: unknown, nameB: unknown): PairVerdict {
  const a = parseName(nameA);
  const b = parseName(nameB);

  /* 1. What kind of thing is it? A scarf is not a brooch, however alike the
        rest of the two names look. */
  if (contradicts(a.type, b.type)) {
    return {
      verdict: 'DIFFERENT_PRODUCTS',
      confidence: 'high',
      evidence: `product type differs: "${[...a.type].join(', ')}" vs `
        + `"${[...b.type].join(', ')}"`,
    };
  }

  /* 2. What shape is it? A square scarf and a rectangular one are two
        products with two SKUs, and the files say so explicitly (-SQ, -REC). */
  if (contradicts(a.shape, b.shape)) {
    return {
      verdict: 'DIFFERENT_PRODUCTS',
      confidence: 'high',
      evidence: `shape differs: "${[...a.shape].join(', ')}" vs `
        + `"${[...b.shape].join(', ')}"`,
    };
  }

  /* 3. A name with no design name of its own.
   *
   * "Premium Brooch" is nothing but a kind — `premium` is marketing and
   * `brooch` is the type — while "Alaria – THE LUCKY FIND" is a named design.
   * A generic accessory and a named scarf are not the same product, and the
   * type word on the generic side is the evidence for that. It is caught here
   * rather than by the type check above, which treats one side's silence as
   * agreement and so could not see it.
   */
  if (!a.core.length && !b.core.length) {
    const same = a.type.size === b.type.size
      && [...a.type].every((t) => b.type.has(t));
    return same
      ? {
        verdict: 'CONFIRMED_DUPLICATE',
        confidence: 'medium',
        evidence: 'neither name carries a design name, and both describe the '
          + `same kind of thing: "${[...a.type].join(', ') || 'unspecified'}"`,
      }
      : {
        verdict: 'NEEDS_REVIEW',
        confidence: 'low',
        evidence: 'neither name carries a design name to compare',
      };
  }
  if (!a.core.length || !b.core.length) {
    const generic = a.core.length ? b : a;
    const named = a.core.length ? a : b;
    if (generic.type.size) {
      return {
        verdict: 'DIFFERENT_PRODUCTS',
        confidence: 'high',
        evidence: `"${generic.raw}" is a generic `
          + `${[...generic.type].join('/')} with no design name, while `
          + `"${named.raw}" names a design ("${named.core.join(' ')}")`,
      };
    }
    return {
      verdict: 'NEEDS_REVIEW',
      confidence: 'low',
      evidence: `"${generic.raw}" has no design name left once kind, shape, `
        + 'fabric and marketing words are removed, so there is nothing to '
        + 'compare it on',
    };
  }

  /* 4. The same design name, spaced differently.
   *
   * `Starfall` and `Star Fall` tokenise to one word and two, so no token
   * matches and the comparison below would call them unrelated — which is the
   * opposite of true. Joining the design name back up catches it, and catches
   * nothing else: two genuinely different names do not concatenate equal.
   */
  const joinedA = a.core.join('');
  const joinedB = b.core.join('');
  if (sameWord(joinedA, joinedB) || joinedA === joinedB) {
    const sameWords = a.core.join(' ') === b.core.join(' ');
    return {
      verdict: 'CONFIRMED_DUPLICATE',
      confidence: 'high',
      evidence: sameWords
        ? `design names are identical: "${a.core.join(' ')}"`
        : `design names differ only in spacing or spelling: `
          + `"${a.core.join(' ')}" vs "${b.core.join(' ')}"`,
    };
  }

  const [small, large] = a.core.length <= b.core.length
    ? [a.core, b.core] : [b.core, a.core];
  const used = new Set<number>();
  const exact: string[] = [];
  const fuzzy: string[] = [];

  for (const t of small) {
    let hit = -1;
    for (let i = 0; i < large.length; i++) {
      if (used.has(i)) continue;
      if (large[i] === t) { hit = i; exact.push(t); break; }
    }
    if (hit < 0) {
      for (let i = 0; i < large.length; i++) {
        if (used.has(i)) continue;
        if (sameWord(large[i], t)) { hit = i; fuzzy.push(`${t}~${large[i]}`); break; }
      }
    }
    if (hit >= 0) used.add(hit);
  }

  const matched = exact.length + fuzzy.length;
  const extras = large.filter((_, i) => !used.has(i));

  if (matched === 0) {
    return {
      verdict: 'DIFFERENT_PRODUCTS',
      confidence: 'high',
      evidence: `design names share no words: "${small.join(' ')}" vs `
        + `"${large.join(' ')}"`,
    };
  }

  if (matched < small.length) {
    return {
      verdict: 'NEEDS_REVIEW',
      confidence: 'low',
      evidence: `design names only partly agree: matched `
        + `${[...exact, ...fuzzy].join(', ')}; unmatched in "${small.join(' ')}": `
        + small.filter((t) => !exact.includes(t)
          && !fuzzy.some((f) => f.startsWith(`${t}~`))).join(', '),
    };
  }

  /* Everything in the shorter name is accounted for. */
  if (!extras.length) {
    return fuzzy.length
      ? {
        verdict: 'CONFIRMED_DUPLICATE',
        confidence: 'high',
        evidence: `design names match, allowing for spelling: ${fuzzy.join(', ')}`,
      }
      : {
        verdict: 'CONFIRMED_DUPLICATE',
        confidence: 'high',
        evidence: `design names are identical: "${small.join(' ')}"`,
      };
  }

  /*
   * One name carries a word the other does not. `Caribbean` against
   * `Caribbean Green` is probably one item — and "probably" belongs in front
   * of a person, not inside an automatic merge.
   */
  return {
    verdict: 'NEEDS_REVIEW',
    confidence: 'medium',
    evidence: `"${small.join(' ')}" is contained in "${large.join(' ')}", but `
      + `"${extras.join(', ')}" appears in only one of them`,
  };
}

/* ------------------------------------------------------------ groups --- */

export interface SkuRecord {
  sku: string;
  prefix: string;
  digits: string;
  name: string;
  sourceFile?: string;
  sourceRow?: number;
  itemId?: string;
}

export interface GroupVerdict {
  digits: string;
  verdict: Verdict;
  confidence: 'high' | 'medium' | 'low';
  /** The record proposed to survive, when the group is a confirmed duplicate. */
  canonical: SkuRecord | null;
  members: SkuRecord[];
  evidence: string[];
}

/**
 * Which record should survive a merge.
 *
 * The live Shopify SKU, every time. It is the one on the storefront, the one
 * an order will quote and the one already printed on packaging — making the
 * event listing canonical would mean the webshop's own SKU became an alias of
 * a pop-up stall's. Where no Shopify SKU is present the longest name wins, on
 * the grounds that it is the one carrying the most information.
 */
const CHANNEL_RANK: Record<string, number> = { 'WGS-': 0, 'WLS-': 1 };

export function pickCanonical(members: SkuRecord[]): SkuRecord {
  return [...members].sort((x, y) => {
    const rx = CHANNEL_RANK[x.prefix] ?? 9;
    const ry = CHANNEL_RANK[y.prefix] ?? 9;
    if (rx !== ry) return rx - ry;
    if (y.name.length !== x.name.length) return y.name.length - x.name.length;
    return x.sku.localeCompare(y.sku);
  })[0];
}

/**
 * Classify a whole group sharing one numeric.
 *
 * Every pair is compared rather than only consecutive ones, and the strictest
 * answer wins: one DIFFERENT_PRODUCTS anywhere in the group keeps the whole
 * group apart, because a group is only a duplicate if all of it is.
 */
export function classifyGroup(digits: string, members: SkuRecord[]): GroupVerdict {
  if (members.length < 2) {
    return {
      digits, verdict: 'CONFIRMED_DUPLICATE', confidence: 'high',
      canonical: members[0] ?? null, members, evidence: ['single record'],
    };
  }

  const evidence: string[] = [];
  let worst: Verdict = 'CONFIRMED_DUPLICATE';
  let confidence: 'high' | 'medium' | 'low' = 'high';
  const rank: Record<Verdict, number> = {
    CONFIRMED_DUPLICATE: 0, NEEDS_REVIEW: 1, DIFFERENT_PRODUCTS: 2,
  };

  for (let i = 0; i < members.length; i++) {
    for (let j = i + 1; j < members.length; j++) {
      const v = compareNames(members[i].name, members[j].name);
      evidence.push(
        `${members[i].sku} vs ${members[j].sku}: ${v.verdict} — ${v.evidence}`);
      if (rank[v.verdict] > rank[worst]) { worst = v.verdict; confidence = v.confidence; }
      else if (v.verdict === worst && rank[v.confidence === 'high' ? 0 : 1] >= 0) {
        if (v.confidence === 'low') confidence = 'low';
        else if (v.confidence === 'medium' && confidence === 'high') confidence = 'medium';
      }
    }
  }

  return {
    digits,
    verdict: worst,
    confidence,
    canonical: worst === 'CONFIRMED_DUPLICATE' ? pickCanonical(members) : null,
    members,
    evidence,
  };
}
