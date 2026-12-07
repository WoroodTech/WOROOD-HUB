/**
 * What a cost update may say, and how it becomes rows — written once.
 *
 * Both implementations validated and keyed these values independently, and
 * they had diverged in the request body itself: the Sheets one took
 * `salary: { month, amount }` because that is what the screen sends, and the
 * PostgreSQL one took `salaries: { '2026-11': 4000 }` because saving a
 * year's figures one request at a time is silly. Neither is wrong. What was
 * wrong is that the same route accepted different bodies depending on a
 * setting nobody looking at the screen could see.
 *
 * So both forms are accepted by both, and the keying — `sal_2026-11`,
 * `ind_2026-11`, `p_ap` — happens here, once, where it can be read.
 */
import { BadRequestException } from '@nestjs/common';

export type Grade = 'gradeAPlus' | 'gradeA' | 'gradeB' | 'gradeC';

/** One month's figure, as the screen sends it. */
export interface MonthAmount { month: string; amount: number }

/** Everything a cost update may carry. Every field optional; at least one required. */
export interface CostUpdate {
  rent?: number;
  utilities?: number;
  fabric?: number;
  prices?: Partial<Record<Grade, number>>;
  /** One month of salaries — what the screen sends. */
  salary?: MonthAmount;
  /** One month of indirect costs — what the screen sends. */
  indirect?: MonthAmount;
  /** Many months of salaries at once, keyed `2026-11`. */
  salaries?: Record<string, number>;
  /** Many months of indirect costs at once, keyed `2026-11`. */
  indirects?: Record<string, number>;
}

/** The storage key for each grade's price. */
const PRICE_KEY: Record<string, string> = {
  gradeAPlus: 'p_ap', gradeA: 'p_a', gradeB: 'p_b', gradeC: 'p_c',
};

export function assertMonth(month: string): void {
  if (!/^\d{4}-\d{2}$/.test(String(month ?? '').trim())) {
    throw new BadRequestException('A month looks like 2026-11.');
  }
}

function amount(raw: unknown, what: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new BadRequestException(`${what} must be 0 or more.`);
  }
  return value;
}

/**
 * A cost update, flattened to the rows it means.
 *
 * Returns `[storageKey, value]` pairs **and** the `changed` map the Sheets
 * implementation answers with, so the two cannot disagree about either. The
 * order is deliberate and stable — simple costs, then prices, then salary
 * months, then indirect months — because the audit entry lists them and a
 * list that reshuffles between implementations is a list nobody can diff.
 */
export function costEntries(dto: CostUpdate): {
  entries: Array<[string, number]>;
  changed: Record<string, number>;
} {
  const entries: Array<[string, number]> = [];
  const changed: Record<string, number> = {};

  for (const key of ['rent', 'utilities', 'fabric'] as const) {
    if (dto[key] === undefined) continue;
    const value = amount(dto[key], `"${key}"`);
    entries.push([key, value]);
    changed[key] = value;
  }

  for (const [name, raw] of Object.entries(dto.prices ?? {})) {
    const key = PRICE_KEY[name];
    if (!key) throw new BadRequestException(`"${name}" is not a grade.`);
    const value = amount(raw, `The price for ${name}`);
    entries.push([key, value]);
    changed[name] = value;
  }

  /* The single-month form and the many-month form of the same thing. Both
     are folded into the same keys, so a caller may send either or both. */
  const months: Array<[string, MonthAmount | undefined, Record<string, number> | undefined]> = [
    ['sal_', dto.salary, dto.salaries],
    ['ind_', dto.indirect, dto.indirects],
  ];
  for (const [prefix, one, many] of months) {
    if (one) {
      const month = String(one.month ?? '').trim();
      assertMonth(month);
      const value = amount(one.amount, 'The amount');
      entries.push([prefix + month, value]);
      changed[prefix + month] = value;
    }
    for (const [month, raw] of Object.entries(many ?? {})) {
      assertMonth(month);
      const value = amount(raw, `${prefix === 'sal_' ? 'Salaries' : 'Indirect costs'} for ${month}`);
      entries.push([prefix + month, value]);
      changed[prefix + month] = value;
    }
  }

  if (!entries.length) throw new BadRequestException('Nothing to save.');
  return { entries, changed };
}
