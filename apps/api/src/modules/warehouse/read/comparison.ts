/**
 * Deciding what a difference between the two readers *means*.
 *
 * Phase 5 step 2c. The comparison itself is mechanical; this is the part that
 * is not. Two implementations of one contract will differ, and a report that
 * says "41,206 differences" is worth nothing — the whole value is in
 * separating the differences somebody already understands from the ones
 * nobody does.
 *
 * So every difference comes out of here with a **category** and, where one
 * applies, a **cause**:
 *
 *   EXPECTED      a known difference, named, with the reason recorded
 *   MISMATCH      a value that differs and nobody has explained why
 *   PG_MISSING    the Sheet has a row PostgreSQL does not
 *   PG_EXTRA      PostgreSQL has a row the Sheet does not
 *   NOT_MODELLED  PostgreSQL declined to answer rather than guess
 *   PG_ERROR      it threw
 *   PG_TIMEOUT    the statement timeout cancelled it
 *   SKIPPED       sampled out, or dropped by the concurrency cap
 *
 * **A known cause is not a licence to stop looking.** Every expected
 * difference still carries the two values that produced it, truncated, so an
 * entry classified as `ITEM_KIND_IS_CATEGORY` can be checked rather than
 * taken on trust — and if one of them turns out to hold something the
 * explanation does not cover, the sample is there to see it.
 */
import { WarehouseReadNotModelled } from './warehouse-pg.reader';

/* ============================================================ types === */

export type Category =
  | 'EXPECTED' | 'MISMATCH' | 'PG_MISSING' | 'PG_EXTRA'
  | 'NOT_MODELLED' | 'PG_ERROR' | 'PG_TIMEOUT' | 'SKIPPED';

export interface Difference {
  method: string;
  category: Category;
  /** Which known cause, when the category is EXPECTED or NOT_MODELLED. */
  cause?: Cause;
  /** Which row, in the method's own terms. */
  key?: string;
  /** Which field of it. */
  field?: string;
  sheets?: string;
  postgres?: string;
}

/**
 * The known causes, each with the reason it is known.
 *
 * Adding one is a deliberate act: it moves a difference out of the list
 * somebody has to look at and into the list somebody has already decided
 * about, so the reason has to be good enough to read in six months.
 */
export const CAUSES = {
  ITEM_COLOUR_NOT_MODELLED:
    'cat_items has no colour column. Colour is a sheet attribute the '
    + 'catalogue tier does not model, and items.service builds the colour '
    + 'dropdown from it.',

  ITEM_KIND_IS_CATEGORY:
    'PostgreSQL answers with the catalogue CATEGORY name ("Square Silk '
    + 'Scarf"); the sheet\'s kind is a single word ("Square"). Related, not '
    + 'equal.',

  ITEM_GROUP_FROM_CATEGORY:
    'group is composed by the same rule the sheet uses -- kind, space, '
    + 'material -- but from the category name, so it differs for every item.',

  ITEM_SKU_SHEET_HAS_NONE:
    'The canonical SKU lives in cat_items.sku. The Sheet has no such column '
    + 'and never had one, so it answers empty while it is authoritative. A '
    + 'consumer reads `sku || code` for this transition release only.',

  ITEM_CODE_RETIRED:
    'The Google Sheets Item Code is being retired by design. The canonical '
    + 'identifier is the SKU, and a difference here is the migration doing '
    + 'what it is meant to do, not a data fault. See ITEM_CODE_TRANSITION.md.',

  CODING_TABLES_NOT_MODELLED:
    'codingTables() refuses rather than guessing: the catalogue tier holds '
    + 'no colour codes, and an empty map would tell the create-item screen '
    + 'that every colour is new.',

  LEDGER_ZERO_QTY_ABSENT:
    'wh_movements refuses qty_in = 0 AND qty_out = 0 by CHECK -- "a movement '
    + 'that moves nothing is not a movement" -- and the backfill skips such '
    + 'rows as NO_QUANTITY. The ledger\'s zero-quantity rows have no '
    + 'representation.',

  DATE_REPRESENTATION:
    'The same calendar day written two ways: business_date is a date, and '
    + 'the sheet returns the raw cell — a serial number for a real date, a '
    + 'string for a hand-typed one. Only the representation differs; a '
    + 'different DAY is reported as a MISMATCH.',
} as const;

export type Cause = keyof typeof CAUSES;

/* ====================================================== field rules === */

/**
 * Fields whose difference is already understood, by method.
 *
 * Keyed `method.field`. Anything not in here that differs is a `MISMATCH`,
 * which is the behaviour that makes this useful: the default is "nobody has
 * explained this", and an explanation has to be written down to change it.
 */
const KNOWN_FIELD: Record<string, Cause> = {
  'items.color': 'ITEM_COLOUR_NOT_MODELLED',
  'items.kind': 'ITEM_KIND_IS_CATEGORY',
  'items.group': 'ITEM_GROUP_FROM_CATEGORY',
  'items.code': 'ITEM_CODE_RETIRED',
  'items.sku': 'ITEM_SKU_SHEET_HAS_NONE',
  /* Not an exemption — see `sameDay`. The cause applies only when the two
     sides agree on the calendar day; a different day is a MISMATCH. */
  'movements.date': 'DATE_REPRESENTATION',
  'alreadyPosted.date': 'DATE_REPRESENTATION',
};

/* ======================================================== utilities === */

/** Short enough to log, long enough to recognise. */
export function brief(v: unknown, max = 120): string {
  let s: string;
  if (v === null) s = 'null';
  else if (v === undefined) s = 'undefined';
  /* The LOCAL calendar day, not the UTC one. `toISOString()` on a Date at
     Cairo midnight reports the previous day — and in a date mismatch that
     is the very field being disputed, logged wrong. */
  else if (v instanceof Date) s = `Date(${calendarDay(v)})`;
  else if (typeof v === 'object') s = JSON.stringify(v);
  else s = String(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Are these the same value, allowing for how each side spells it?
 *
 * Not a loose comparison of substance — a `3` and a `4` are different however
 * they are spelled. It allows only for representation: a number the Sheet
 * returns as the string `"20"` and PostgreSQL as `20` is one value, and
 * treating it as two would fill the report with noise that hides the one
 * difference that matters.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined) return b === null || b === undefined || b === '';
  if (b === null || b === undefined) return a === '';
  if (typeof a === 'number' || typeof b === 'number') {
    const na = Number(a), nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  return String(a) === String(b);
}

/**
 * The calendar day something happened on, from whatever a reader gave.
 *
 * A PostgreSQL `date` arrives as a JS `Date` at local midnight, so its own
 * Y/M/D are the stored day. The Sheet gives its raw cell: a serial number
 * (days since 1899-12-30) for a real date, or a hand-typed string. Null for
 * anything unreadable — a day this had to guess at is worse than no day.
 */
export function calendarDay(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;

  /* The LOCAL day. A PostgreSQL date arrives as a Date at local midnight,
     and `toISOString()` on that reports the previous day anywhere east of
     Greenwich — Cairo included, which is where this runs. */
  const localDay = (d: Date): string =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    + `-${String(d.getDate()).padStart(2, '0')}`;

  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : localDay(v);

  const n = Number(v);
  if (Number.isFinite(n) && n > 1000) {
    /* A sheet serial is a count of days, so it is built in UTC and read in
       UTC. Going through local time here would move it by a day. */
    return new Date(Date.UTC(1899, 11, 30) + n * 86_400_000)
      .toISOString().slice(0, 10);
  }

  const s = String(v).trim();
  /* An ISO date is already the answer. The escapes matter: `d{4}` without
     the backslash matches four literal `d`s and this never fires. */
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];

  const parsed = new Date(s);
  /* Local again, for the same reason as above: `new Date('5/3/2024')` is
     local midnight, and reading it back as UTC would call it the 2nd. */
  return Number.isNaN(parsed.getTime()) ? null : localDay(parsed);
}

/**
 * Do these two mean the same day?
 *
 * The tighter rule, decided 2026-12-03. Exempting the date field entirely
 * made every movement agree on a field neither side had checked — so a
 * genuinely wrong date would have been absorbed as "expected". This accepts
 * only a difference of **representation**; a different day, or a day one
 * side cannot read at all, falls through to MISMATCH.
 */
export function sameDay(a: unknown, b: unknown): boolean {
  const x = calendarDay(a);
  const y = calendarDay(b);
  return x !== null && y !== null && x === y;
}

/* ======================================================= comparing ==== */

/**
 * Compare two collections row by row, matched on a key.
 *
 * `missing` lets a method explain an absence that is expected — the ledger's
 * zero-quantity rows are the case it exists for. It is given the Sheets row
 * and returns a cause, or null for "nobody has explained this".
 */
export function compareRows<T extends Record<string, any>>(
  method: string,
  sheets: T[], postgres: T[],
  key: (row: T) => string,
  fields: Array<keyof T & string>,
  missing?: (row: T) => Cause | null,
): Difference[] {
  const out: Difference[] = [];
  const pgByKey = new Map<string, T>();
  for (const r of postgres) pgByKey.set(key(r), r);
  const seen = new Set<string>();

  for (const s of sheets) {
    const k = key(s);
    seen.add(k);
    const p = pgByKey.get(k);
    if (!p) {
      const cause = missing?.(s) ?? null;
      out.push(cause
        ? { method, category: 'EXPECTED', cause, key: k, sheets: brief(s) }
        : { method, category: 'PG_MISSING', key: k, sheets: brief(s) });
      continue;
    }
    for (const f of fields) {
      if (sameValue(s[f], p[f])) continue;
      let cause = KNOWN_FIELD[`${method}.${f}`];
      /* A date difference is only expected while it is the same day. */
      if (cause === 'DATE_REPRESENTATION' && !sameDay(s[f], p[f])) {
        cause = undefined;
      }
      out.push({
        method,
        category: cause ? 'EXPECTED' : 'MISMATCH',
        cause,
        key: k, field: f,
        /* Kept whatever the category: an explanation nobody can check is
           not much better than no explanation. */
        sheets: brief(s[f]), postgres: brief(p[f]),
      });
    }
  }

  for (const p of postgres) {
    const k = key(p);
    if (!seen.has(k)) {
      out.push({ method, category: 'PG_EXTRA', key: k, postgres: brief(p) });
    }
  }
  return out;
}

/** One value against one value. */
export function compareScalar(
  method: string, field: string, sheets: unknown, postgres: unknown,
): Difference[] {
  if (sameValue(sheets, postgres)) return [];
  let cause = KNOWN_FIELD[`${method}.${field}`];
  if (cause === 'DATE_REPRESENTATION' && !sameDay(sheets, postgres)) {
    cause = undefined;
  }
  return [{
    method, category: cause ? 'EXPECTED' : 'MISMATCH', cause, field,
    sheets: brief(sheets), postgres: brief(postgres),
  }];
}

/**
 * What a thrown error means.
 *
 * `57014` is PostgreSQL's own code for a statement cancelled by
 * `statement_timeout`, which is a different finding from a query that broke:
 * one says the comparison is too slow, the other says it is wrong.
 */
export function classifyError(method: string, e: any): Difference {
  if (e instanceof WarehouseReadNotModelled) {
    return {
      method, category: 'NOT_MODELLED',
      cause: 'CODING_TABLES_NOT_MODELLED',
      postgres: brief(e.message, 200),
    };
  }
  if (e?.code === '57014' || /statement timeout|canceling statement/i.test(String(e?.message))) {
    return { method, category: 'PG_TIMEOUT', postgres: brief(e?.message, 200) };
  }
  return { method, category: 'PG_ERROR', postgres: brief(e?.message ?? e, 200) };
}

/** The rule for a ledger row the backfill could not carry across. */
export const zeroQuantityIsExpected = (row: { stockIn: number; stockOut: number }) =>
  (Number(row.stockIn) === 0 && Number(row.stockOut) === 0)
    ? ('LEDGER_ZERO_QTY_ABSENT' as Cause)
    : null;
