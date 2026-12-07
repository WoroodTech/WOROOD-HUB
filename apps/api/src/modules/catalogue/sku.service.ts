/**
 * SKU generation.
 *
 * One rule, and everything here exists to keep it: **a number, once issued, is
 * never issued again.** Not after a rollback, not under concurrency, not when
 * the highest item is deleted, and not when a new deployment starts up.
 *
 * ## Why a counter table and not `MAX(sku) + 1`
 *
 * `MAX` is the obvious implementation and it is wrong twice over. It re-issues
 * a number the moment the highest item is deleted or retired — and these
 * numbers end up on products and labels, so re-issuing one means two different
 * things answering to the same SKU. It is also a read followed by a write,
 * which two concurrent creations interleave: both read 55, both write 56.
 *
 * A counter row is read and advanced in a single `UPDATE … RETURNING`, which
 * holds a row lock for its duration. Two sessions allocating at once serialise
 * on that lock and get 56 and 57. There is no window between the read and the
 * write because there is no read.
 *
 * ## Why per-combination and not global
 *
 * The next Modal/Printed number has nothing to do with how many Silk items
 * exist. A global counter would make `WLS-100056` depend on unrelated work,
 * and the live data already proves the business does not think that way: each
 * of the nine blocks counts from 001 independently.
 *
 * ## The three-digit limit
 *
 * `YYY` is three digits, so 999 is the last number a block can issue. That is
 * handled in two places on purpose: the `UPDATE` matches only while
 * `next_value <= 999`, so the thousandth allocation updates no row and comes
 * back as a named error rather than a four-digit SKU; and a CHECK constraint
 * on the column refuses the value anyway if anybody allocates by another path.
 */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { one } from '../../common/db';

/** The prefix new SKUs are generated under. Existing SKUs keep their own. */
export const NEW_SKU_PREFIX = 'WLS';

/** The highest count a three-digit block can hold. */
export const MAX_COUNT = 999;

export interface AllocatedSku {
  sku: string;
  skuCode: string;
  count: number;
  prefix: string;
}

@Injectable()
export class CatalogueSkuService {
  private readonly log = new Logger('CatalogueSku');

  /**
   * Take the next number for a Material+Category code.
   *
   * `client` is the transaction this allocation belongs to, when there is one.
   * An item creation that fails after allocating must not leave the number
   * spent — the allocation and the insert are the same transaction, so a
   * rollback returns the number. (This is the one case where a gap is worse
   * than a reuse: nothing has been printed yet.)
   */
  async allocate(skuCode: string, client?: any,
    prefix = NEW_SKU_PREFIX): Promise<AllocatedSku> {
    if (!/^[0-9]{3}$/.test(skuCode)) {
      throw new BadRequestException(
        `"${skuCode}" is not a Material+Category code; three digits expected.`);
    }

    const run = client
      ? (text: string, params: any[]) =>
        client.query(text, params).then((r: any) => r.rows[0] ?? null)
      : (text: string, params: any[]) => one<any>(text, params);

    const row = await run(
      `UPDATE cat_sku_counters
          SET next_value = next_value + 1
        WHERE sku_code = $1 AND next_value <= $2
        RETURNING next_value - 1 AS count`,
      [skuCode, MAX_COUNT]);

    if (!row) {
      /* No row updated means one of two very different things, and the caller
         needs to be told which: there is no such block, or the block is full.
         Guessing between them would send somebody looking for a typo in a
         code that is correct. */
      const exists = await run(
        `SELECT next_value FROM cat_sku_counters WHERE sku_code = $1`, [skuCode]);
      if (!exists) {
        throw new BadRequestException(
          `No SKU counter for code ${skuCode}. A Material + Category pair is `
          + 'created with its counter, so a code with no counter is a code '
          + 'that was never allocated.');
      }
      throw new BadRequestException(
        `SKU block ${skuCode} is exhausted: ${MAX_COUNT} items have been `
        + 'numbered under it and the count is three digits. A new Material + '
        + 'Category pair, or a wider format, is a decision rather than '
        + 'something this can work around.');
    }

    const count = Number(row.count);
    return { sku: format(prefix, skuCode, count), skuCode, count, prefix };
  }

  /**
   * What the next SKU would be, without taking it.
   *
   * For the create screen, which shows the code before the button is pressed.
   * Explicitly not a reservation: two people looking at the same screen are
   * both shown 056 and whoever saves first gets it. Saying so here because a
   * preview that looks like a promise is how duplicate numbers get written by
   * hand.
   */
  async preview(skuCode: string, prefix = NEW_SKU_PREFIX):
  Promise<{ sku: string | null; exhausted: boolean }> {
    const row = await one<any>(
      `SELECT next_value FROM cat_sku_counters WHERE sku_code = $1`, [skuCode]);
    if (!row) return { sku: null, exhausted: false };
    const n = Number(row.next_value);
    if (n > MAX_COUNT) return { sku: null, exhausted: true };
    return { sku: format(prefix, skuCode, n), exhausted: false };
  }

  /**
   * Raise a counter to clear a number already in use. Never lowers it.
   *
   * The backfill's entry point, and the same rule `wh_serials` follows: a
   * counter already ahead of the data means numbers have been issued that this
   * scan cannot see, and lowering it to match would re-issue every one of
   * them.
   */
  async raiseTo(skuCode: string, highestUsed: number): Promise<number> {
    const row = await one<any>(
      `UPDATE cat_sku_counters
          SET next_value = GREATEST(next_value, $2)
        WHERE sku_code = $1
        RETURNING next_value`,
      [skuCode, Math.min(highestUsed + 1, MAX_COUNT + 1)]);
    if (!row) {
      throw new BadRequestException(`No SKU counter for code ${skuCode}.`);
    }
    return Number(row.next_value);
  }
}

/** `WLS-100056`. The count is always three digits. */
export function format(prefix: string, skuCode: string, count: number): string {
  return `${prefix}-${skuCode}${String(count).padStart(3, '0')}`;
}

/**
 * Split a SKU into the parts that can be compared across prefixes.
 *
 * Deliberately tolerant, because it is used on data this system did not write:
 * `WGS-100001`, `WLPOS-210022`, `SPPOS-400001` all parse. The numeric is taken
 * from the end, so a prefix containing digits does not confuse it.
 *
 * **The digits are not an identity.** In block 400 `SPPOS-400001` is a scarf
 * and `WLPOS-400001` is a brooch. Anything matching on `digits` alone is
 * producing candidates for somebody to confirm, never a merge.
 */
export function splitSku(raw: unknown): {
  raw: string; prefix: string | null; digits: string | null;
  skuCode: string | null; count: number | null;
} {
  const s = String(raw ?? '');
  const m = /^(.*?)[\s_-]*([0-9]+)\s*$/.exec(s.trim());
  if (!m) return { raw: s, prefix: null, digits: null, skuCode: null, count: null };
  const digits = m[2];
  const six = digits.length === 6;
  return {
    raw: s,
    prefix: m[1].replace(/[\s_-]+$/, ''),
    digits,
    skuCode: six ? digits.slice(0, 3) : null,
    count: six ? Number(digits.slice(3)) : null,
  };
}
