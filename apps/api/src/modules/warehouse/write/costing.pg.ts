/**
 * Planning constants, cost inputs, and the three reports built on them.
 *
 * Phase 5. `WarehouseCostingService` keeps every constant in one flat
 * key/value spreadsheet tab, read whole on every request and rewritten a
 * cell at a time. `wh_settings` and `wh_costs` are that tab as two tables,
 * and `put()` — the service's only write — becomes an upsert.
 *
 * **Wired to nothing.** `WarehouseCostingService` still owns its endpoints.
 *
 * ---
 *
 * ## Composed, not re-queried
 *
 * The three reports are arithmetic over things already implemented: the
 * settings above, `WarehouseRollsPgService.jobOrders()` and `.rolls()`, and
 * `WarehouseReader.movements()` / `.balances()`.
 *
 * It takes the **reader interface**, not a particular implementation, so the
 * same arithmetic runs over the Sheet or over PostgreSQL and a difference in
 * the answer is a difference in the data rather than in two copies of a
 * formula that drifted.
 *
 * ## Why two tables and not one
 *
 * `0052` splits them, and the split is meaningful: `wh_settings` holds what
 * the business plans *with* — how many units a metre yields, the thresholds
 * a reconciliation is measured against — and `wh_costs` holds what things
 * *cost*. Different people change them, which is why the service already
 * gates them differently: settings need an admin, costs need somebody who
 * can manage the ledger.
 */
import {
  BadRequestException, ForbiddenException, Inject, Injectable,
} from '@nestjs/common';
import { DateTime } from 'luxon';
import { query, tx } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import { WarehouseReader } from '../read/warehouse-reader';
import { counts } from '../sheets/tabs';
import { WAREHOUSE_ROLLS, WarehouseRollsPort } from './ports';
import { CostUpdate, costEntries } from './costing-rules';

const TZ = 'Africa/Cairo';

const COST_DEFAULTS = { rent: 75000, utilities: 7500, fabric: 168 };

/** Selling price of one piece by grade. 0 means nobody has entered it. */
const PRICE_KEYS = ['p_ap', 'p_a', 'p_b', 'p_c'] as const;

/**
 * Planning constants.
 *
 * `unitsPerMeter` is the one that matters: 1.43 pieces come out of a metre,
 * and every expected-units figure in the rolls cycle is built from it.
 */
const PLAN_DEFAULTS = {
  unitsPerMeter: 1.43,
  shortagePct: 5,
  checkPct: 2,
  wastePct: 5,
  overdueDays: 14,
};

/* How long a run takes from deciding to make it to pieces on the shelf —
   the wait the safety stock has to cover. */
const PRODUCTION_WEEKS = 2;

/** How far back the demand plan looks: 26 weeks, as the Apps Script does. */
const PLAN_WEEKS = 26;

@Injectable()
export class WarehouseCostingPgService {
  constructor(
    private readonly reader: WarehouseReader,
    /* The port, for the reason the Sheets service holds the port: this is
       the only dependency either costing service has on another domain, and
       it has to follow the same switch the rest of the request does. */
    @Inject(WAREHOUSE_ROLLS)
    private readonly rolls: WarehouseRollsPort,
    private readonly audit?: AuditService,
  ) {}

  /* ------------------------------------------------------ the store -- */

  /**
   * Every constant, with its default behind it.
   *
   * The same shape `readAll()` builds from the tab, and the same rules:
   * a zero overhead is a blank rather than a decision, so the default
   * stands; a zero **price** is meaningful — it means nobody has set one —
   * and is kept.
   */
  private async readAll(): Promise<Record<string, any>> {
    const out: Record<string, any> = {
      ...COST_DEFAULTS, ...PLAN_DEFAULTS,
      p_ap: 0, p_a: 0, p_b: 0, p_c: 0,
      salaries: {} as Record<string, number>,
      indirect: {} as Record<string, number>,
    };

    const rows = await query<any>(
      `SELECT key, value FROM wh_settings
       UNION ALL
       SELECT key, value FROM wh_costs`);

    for (const r of rows) {
      const key = String(r.key ?? '').trim();
      const value = Number(r.value);
      if (!key || !Number.isFinite(value)) continue;

      if (key.startsWith('sal_')) out.salaries[key.slice(4)] = value;
      else if (key.startsWith('ind_')) out.indirect[key.slice(4)] = value;
      else if (key in COST_DEFAULTS) { if (value > 0) out[key] = value; }
      else if ((PRICE_KEYS as readonly string[]).includes(key)) {
        if (value >= 0) out[key] = value;
      } else if (key in PLAN_DEFAULTS) { if (value > 0) out[key] = value; }
    }
    return out;
  }

  /** The planning constants, and what each one is for. */
  async settings() {
    const all = await this.readAll();
    return {
      unitsPerMeter: all.unitsPerMeter,
      shortagePct: all.shortagePct,
      checkPct: all.checkPct,
      wastePct: all.wastePct,
      overdueDays: all.overdueDays,
      defaults: PLAN_DEFAULTS,
    };
  }

  /**
   * Change a planning constant. Admin only, as it is there.
   *
   * `unitsPerMeter` in particular feeds every expected-units figure in the
   * rolls cycle, so changing it changes what every open job order is
   * measured against.
   *
   * Every key in one transaction: a half-applied change to a set of
   * thresholds is a reconciliation measured against two different rules.
   */
  async setSettings(p: Principal, isAdmin: boolean, patch: Record<string, number>) {
    if (!isAdmin) {
      throw new ForbiddenException(
        'Only an admin can change the planning constants — they decide what '
        + 'every open job order is measured against.');
    }
    const changed: Record<string, number> = {};
    for (const [key, raw] of Object.entries(patch ?? {})) {
      if (!(key in PLAN_DEFAULTS)) {
        throw new BadRequestException(`"${key}" is not a planning constant.`);
      }
      const value = Number(raw);
      /* The Apps Script's own bounds: anything outside them is a typo, and
         a typo here silently rewrites every expectation in the module. */
      if (!Number.isFinite(value) || value <= 0 || value > 1000) {
        throw new BadRequestException(
          `"${key}" must be more than 0 and no more than 1000.`);
      }
      changed[key] = value;
    }

    await upsertAll('wh_settings', Object.entries(changed), p);
    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.costing.settings',
      entityType: 'warehouse_settings', entityId: 'planning', payload: changed,
    });
    return { ok: true, changed };
  }

  /** The overheads, salaries, indirect expenses and selling prices. */
  async costs() {
    const all = await this.readAll();
    return {
      rent: all.rent,
      utilities: all.utilities,
      fabric: all.fabric,
      salaries: all.salaries,
      indirect: all.indirect,
      prices: {
        gradeAPlus: all.p_ap, gradeA: all.p_a, gradeB: all.p_b, gradeC: all.p_c,
      },
      defaults: COST_DEFAULTS,
    };
  }

  /**
   * Change a cost or a price. Manager or admin, as it is there.
   *
   * Salaries and indirect expenses are per month, keyed `YYYY-MM`, and go
   * in namespaced so a month cannot collide with a cost of the same name.
   */
  async setCosts(p: Principal, canManage: boolean, dto: CostUpdate) {
    if (!canManage) {
      throw new ForbiddenException('Only a manager or an admin can change the costs.');
    }

    const { entries, changed } = costEntries(dto);
    await upsertAll('wh_costs', entries, p);

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.costing.costs',
      entityType: 'warehouse_costs', entityId: 'costs', payload: changed,
    });
    return { ok: true, changed, saved: entries.length };
  }

  /* ----------------------------------------------------- the reports -- */

  /**
   * What a month cost and what it made.
   *
   * Only job orders **closed in that month** count: an open order has no
   * final count, and counting it would move the figure every time anything
   * is reported.
   */
  async costReport(month?: string) {
    const all = await this.readAll();
    const at = month && /^\d{4}-\d{2}$/.test(month)
      ? month
      : DateTime.now().setZone(TZ).toFormat('yyyy-LL');

    const jobs = await this.rolls.jobOrders();
    const produced = { a: 0, b: 0, c: 0 };
    let metres = 0;

    for (const j of jobs) {
      if (monthOf(j.delivered) !== at) continue;
      produced.a += j.gradeA;
      produced.b += j.gradeB;
      metres += j.meters;
    }

    const pieces = produced.a + produced.b + produced.c;
    const salaries = Number(all.salaries[at] ?? 0);
    const indirect = Number(all.indirect[at] ?? 0);
    const overhead = all.rent + all.utilities + salaries + indirect;

    const fabricPerPiece = all.unitsPerMeter > 0
      ? all.fabric / all.unitsPerMeter : 0;
    const overheadPerPiece = pieces > 0 ? overhead / pieces : 0;
    const costPerPiece = fabricPerPiece + overheadPerPiece;

    const revenue = produced.a * all.p_a + produced.b * all.p_b
      + produced.c * all.p_c;
    const cost = pieces * costPerPiece;

    return {
      month: at,
      pieces, metres, produced,
      overhead: {
        rent: all.rent, utilities: all.utilities, salaries, indirect,
        total: overhead,
      },
      perPiece: {
        fabric: round(fabricPerPiece),
        overhead: round(overheadPerPiece),
        total: round(costPerPiece),
      },
      prices: {
        gradeAPlus: all.p_ap, gradeA: all.p_a, gradeB: all.p_b, gradeC: all.p_c,
      },
      revenue: round(revenue),
      cost: round(cost),
      margin: round(revenue - cost),
      /*
       * Said plainly rather than shown as a zero.
       *
       * A margin of zero because nobody entered the selling prices looks
       * exactly like a margin of zero because the month broke even.
       */
      pricesMissing: PRICE_KEYS.filter((k) => !Number(all[k])).length
        === PRICE_KEYS.length,
      noProduction: pieces === 0,
    };
  }

  /**
   * How much to make, from what has sold.
   *
   * 26 weeks of `NEW ORDER` rows give a weekly rate per item; the gap
   * between that rate and what is in WH-02 is what to plan for, with the
   * shortage, quality-check and waste allowances added on top.
   *
   * Those three allowances are why this is not simply "sales minus stock":
   * pieces go missing, pieces fail a check, and fabric is wasted, and a plan
   * that ignores all three is short by about a tenth every time.
   */
  async demandPlan(weeks = PLAN_WEEKS, safetyDays = 30, boostPct = 0) {
    const all = await this.readAll();
    const [movements, balances] = await Promise.all([
      this.reader.movements({ limit: 40000 }),
      this.reader.balances(),
    ]);

    const since = DateTime.now().setZone(TZ).minus({ weeks }).startOf('day');
    const sold = new Map<string, number>();

    for (const m of movements) {
      if (m.kind !== 'NEW ORDER' || !m.stockOut) continue;
      if (!counts(m.warehouse)) continue;
      const d = asDate(m.date);
      if (!d || d < since) continue;
      sold.set(m.item, (sold.get(m.item) ?? 0) + m.stockOut);
    }

    const onHand = new Map<string, number>();
    for (const b of balances) {
      if (b.warehouse !== 'WH-02' || b.balance <= 0) continue;
      onHand.set(b.item, (onHand.get(b.item) ?? 0) + b.balance);
    }

    const allowance = 1
      + all.shortagePct / 100 + all.checkPct / 100 + all.wastePct / 100;

    const rows = [...sold.entries()]
      .map(([item, qty]) => {
        /* The pace, lifted for the season if somebody has said so. Ramadan
           and Eid are most of the year's selling, and a plan built on the
           quiet weeks before them orders half of what is needed. */
        const perWeek = (qty / weeks) * (1 + boostPct / 100);
        const have = onHand.get(item) ?? 0;
        /* Enough to cover the wait, plus the safety stock behind it. */
        const target = perWeek * (PRODUCTION_WEEKS + safetyDays / 7);
        const gap = Math.max(0, target - have);
        const make = Math.ceil(gap * allowance);

        return {
          item,
          sold: qty,
          perWeek: round(perWeek),
          onHand: have,
          weeksOfCover: perWeek > 0 ? round(have / perWeek) : null,
          make,
          /* What that is in fabric, at the rate everything else uses. */
          metres: all.unitsPerMeter > 0 ? round(make / all.unitsPerMeter) : 0,
        };
      })
      .filter((r) => r.make > 0)
      .sort((a, b) => (a.weeksOfCover ?? 999) - (b.weeksOfCover ?? 999));

    /* Cannot cover even the production lead time: these are late already. */
    const makeNow = rows.filter(
      (r) => r.weeksOfCover !== null && r.weeksOfCover < PRODUCTION_WEEKS);
    const planSoon = rows.filter((r) => !makeNow.includes(r));

    const selling = [...sold.keys()];
    const covered = selling.filter((item) => {
      const qty = sold.get(item) ?? 0;
      const perWeek = (qty / weeks) * (1 + boostPct / 100);
      if (perWeek <= 0) return true;
      const have = onHand.get(item) ?? 0;
      return have / perWeek >= PRODUCTION_WEEKS + safetyDays / 7;
    });

    const pacePerWeek = [...sold.values()]
      .reduce((t, q) => t + (q / weeks) * (1 + boostPct / 100), 0);
    const sellable = [...onHand.values()].reduce((t, n) => t + n, 0);

    /* Where the fabric is, so "order more" and "plan what we have" stay two
       different answers. */
    const register = await this.rolls.rolls();
    const inStock = register.filter((r) => r.status === 'In stock');
    const planned = register.filter((r) => r.status === 'Planned');
    const metresOf = (list: typeof register) =>
      round(list.reduce((t, r) => t + (Number(r.meters) || 0), 0));

    /* Pieces still owed by the workshop. */
    const jobs = await this.rolls.jobOrders();
    const live = jobs.filter((j) => j.status === 'At workshop');
    const coming = live.reduce((t, j) => {
      const back = (Number(j.gradeA) || 0) + (Number(j.gradeB) || 0)
        + (Number(j.gradeC) || 0);
      return t + Math.max(0, (Number(j.expectedUnits) || 0) - back);
    }, 0);

    const metresNeeded = round(rows.reduce((t, r) => t + r.metres, 0));
    const metresAvailable = metresOf(inStock) + metresOf(planned);
    /* What is short, in rolls, at the size a roll actually arrives in — an
       average rather than a constant, because suppliers vary. */
    const averageRoll = register.length ? metresOf(register) / register.length : 0;
    const shortMetres = Math.max(0, metresNeeded - metresAvailable);

    return {
      weeks, safetyDays, boostPct,
      allowance: {
        shortagePct: all.shortagePct,
        checkPct: all.checkPct,
        wastePct: all.wastePct,
        total: round((allowance - 1) * 100),
      },
      unitsPerMeter: all.unitsPerMeter,
      rows,
      totals: {
        pieces: rows.reduce((n, r) => n + r.make, 0),
        metres: round(rows.reduce((n, r) => n + r.metres, 0)),
      },
      headline: {
        makeNow: makeNow.length,
        itemsSelling: selling.length,
        coveredPct: selling.length
          ? Math.round((covered.length / selling.length) * 100) : 100,
      },
      cards: {
        makeNow: {
          items: makeNow.length,
          pieces: makeNow.reduce((t, r) => t + r.make, 0),
        },
        planSoon: {
          items: planSoon.length,
          pieces: planSoon.reduce((t, r) => t + r.make, 0),
        },
        /* Weeks the whole sellable shelf would last at today's pace. */
        stockCover: pacePerWeek > 0 ? round(sellable / pacePerWeek) : null,
        rollsToPlan: { rolls: inStock.length, metres: metresOf(inStock) },
        /*
         * The six cards below were computed here and never returned.
         *
         * Every figure was already in scope — `planned`, `shortMetres`,
         * `averageRoll`, `live`, `metresNeeded`, `metresAvailable` are all
         * used by the `fabric` block underneath — but `cards` only carried
         * five of the eleven the screen renders. Switching writes would have
         * emptied six tiles on the demand-plan dashboard with no error
         * anywhere. `comingBack` was the same figure as `comingFromWorkshop`
         * under a name the screen does not read.
         */
        rollsToHold: { rolls: planned.length, metres: metresOf(planned) },
        rollsToOrder: {
          metres: round(shortMetres),
          rolls: averageRoll > 0 ? Math.ceil(shortMetres / averageRoll) : 0,
        },
        expectedNext30: Math.round(pacePerWeek * (30 / 7)),
        sellableStock: sellable,
        comingFromWorkshop: { pieces: coming, jobOrders: live.length },
        fabricToUse: { needed: metresNeeded, available: round(metresAvailable) },
      },
      fabric: {
        needed: metresNeeded,
        available: metresAvailable,
        short: round(shortMetres),
        averageRoll: round(averageRoll),
        rollsShort: averageRoll > 0 ? Math.ceil(shortMetres / averageRoll) : 0,
      },
    };
  }

  /**
   * What a day in the workshop costs, and what each open job order carries.
   *
   * Thirty days flat, whatever the month is — the Apps Script's divisor.
   */
  async workshopDayCost(month?: string) {
    const all = await this.readAll();
    const at = month && /^\d{4}-\d{2}$/.test(month)
      ? month
      : DateTime.now().setZone(TZ).toFormat('yyyy-LL');

    const salaries = Number(all.salaries?.[at] ?? 0);
    const indirect = Number(all.indirect?.[at] ?? 0);
    const monthly = all.rent + all.utilities + salaries + indirect;
    const perDay = monthly / 30;

    const jobs = await this.rolls.jobOrders();
    const open = jobs.filter((j) => j.status === 'At workshop');
    const perJobOrder = open.length ? perDay / open.length : 0;

    return {
      month: at,
      monthly: {
        rent: all.rent, utilities: all.utilities, salaries, indirect,
        total: round(monthly),
      },
      perDay: round(perDay),
      openJobOrders: open.length,
      perJobOrder: round(perJobOrder),
      /* Said plainly, because a figure with no salaries behind it reads as
         a cheap month rather than an unfilled one. */
      salariesMissing: !salaries,
    };
  }
}

/* ======================================================== plumbing === */

/** Money and rates, to two places. */
function round(n: number): number { return Math.round(n * 100) / 100; }

function assertMonth(month: string) {
  if (!/^\d{4}-\d{2}$/.test(String(month ?? '').trim())) {
    throw new BadRequestException(
      `"${month}" is not a month. Salaries and indirect costs are keyed YYYY-MM.`);
  }
}

/**
 * A date from whatever the reader gave.
 *
 * PostgreSQL answers with a `Date`; the Sheet answers with its raw cell —
 * a serial number for a real date, a string for a hand-typed one. Both have
 * to work, because this arithmetic runs over either.
 */
function asDate(v: unknown): DateTime | null {
  if (!v) return null;
  if (v instanceof Date) return DateTime.fromJSDate(v, { zone: TZ });
  const n = Number(v);
  if (Number.isFinite(n) && n > 1000) {
    /* A spreadsheet serial: days since 1899-12-30. */
    return DateTime.fromISO('1899-12-30', { zone: TZ }).plus({ days: n });
  }
  const parsed = DateTime.fromJSDate(new Date(String(v)), { zone: TZ });
  return parsed.isValid ? parsed : null;
}

function monthOf(v: unknown): string {
  const d = asDate(v);
  return d ? d.toFormat('yyyy-LL') : '';
}

async function upsertAll(
  table: string, entries: Array<[string, number]>, p: Principal,
) {
  if (!entries.length) return;
  await tx(async (c) => {
    for (const [key, value] of entries) {
      await c.query(
        `INSERT INTO ${table} (key, value, updated_by, updated_at)
         VALUES ($1,$2,$3, now())
         ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
        [key, value, p.id ?? null]);
    }
  });
}
