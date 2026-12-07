/**
 * Reading from the Sheet and asking PostgreSQL the same question.
 *
 * Phase 5 step 2c. Both implementations exist and both pass one contract
 * suite against a fixture; what is worth having next is a count of where they
 * disagree on **real traffic**, classified, before anybody proposes switching
 * a read.
 *
 * ---
 *
 * ## The shape, and why it is this shape
 *
 * ```
 *   service → WarehouseReader ─┬─ WarehouseReaderService ──► the answer
 *                              │   (awaited, authoritative, unchanged)
 *                              └─ void compare(...)
 *                                  (not awaited; bounded; swallowed)
 * ```
 *
 * The Sheets call is awaited and its result returned, exactly as before. The
 * comparison is started **after** that result is in hand and is deliberately
 * **not awaited**, so nothing about it is on the request's critical path: not
 * its latency, not its failures, not its timeouts.
 *
 * `void` on that call is the whole safety argument in one character, so it is
 * worth stating plainly: the comparison's promise is never joined to the
 * caller's. If it rejects, `runComparison` has already caught it; if it
 * hangs, PostgreSQL cancels it; if it is slow, the user has long since had
 * their response.
 *
 * ## What it cannot do
 *
 * - **It cannot write.** Every PostgreSQL read runs inside
 *   `BEGIN TRANSACTION READ ONLY`, which the database enforces. A write
 *   fails with `25006`, including one hidden inside a function.
 * - **It cannot allocate a serial.** Same reason, and `nextReceivingSerial()`
 *   is a plain `SELECT` besides. The suite asserts `wh_serials.next_value` is
 *   unchanged by a comparison.
 * - **It cannot invalidate a cache.** `invalidate` and
 *   `invalidateBalancesAfter` are passed straight through to the Sheets
 *   implementation and are never compared — they are the two methods that
 *   change something, and comparing them would mean calling them twice.
 * - **It cannot run long.** `SET LOCAL statement_timeout` makes PostgreSQL
 *   cancel the query, rather than merely making this stop waiting for it.
 * - **It cannot pile up.** At most `maxConcurrent` comparisons run at once;
 *   past that they are dropped and counted, never queued. A queue under load
 *   is a slow-motion outage.
 *
 * ## Off by default
 *
 * `WAREHOUSE_READ_COMPARE=on` turns it on. With it off the module binds
 * `WarehouseReader` directly to `WarehouseReaderService` and this class is
 * never constructed, so the default path is not merely equivalent to what it
 * was — it is the same object.
 */
import { Logger } from '@nestjs/common';
import { readOnly } from '../../../common/db';
import { config } from '../../../common/config';
import {
  Balance, CodingTables, MovementFilter, MovementRow, PriorPosting,
  WarehouseItem, WarehousePlace, WarehouseReader,
} from './warehouse-reader';
import { WarehousePgReader } from './warehouse-pg.reader';
import {
  CAUSES, Cause, Category, Difference, brief, classifyError, compareRows,
  compareScalar, sameValue, zeroQuantityIsExpected,
} from './comparison';

/** What the comparison is allowed to cost. */
export interface CompareSettings {
  /** How much traffic to compare. 1 is all of it. */
  sampleRate: number;
  /** PostgreSQL cancels the query at this point. */
  timeoutMs: number;
  /** Past this many at once, a comparison is dropped rather than queued. */
  maxConcurrent: number;
  /** How many times one finding logs its actual values before it only counts. */
  valueSamples: number;
  /** A rolled-up summary every this many comparisons. 0 for never. */
  summaryEvery: number;
}

export const DEFAULT_COMPARE_SETTINGS: CompareSettings = {
  sampleRate: 1,
  timeoutMs: 2_000,
  maxConcurrent: 2,
  valueSamples: 3,
  summaryEvery: 200,
};

/* ========================================================= the tally === */

/**
 * What has been seen, in bounded space.
 *
 * Counters only, keyed by what the finding *is* rather than by which row
 * produced it — otherwise a ledger of thirty-five thousand rows becomes
 * thirty-five thousand map entries, and an observability feature becomes a
 * memory leak.
 */
export class ComparisonTally {
  readonly counts = new Map<string, number>();
  private readonly sampled = new Map<string, number>();
  /** Methods that came back identical, per method. The result that matters
      most and the one nothing would otherwise record. */
  readonly agreed = new Map<string, number>();
  comparisons = 0;
  dropped = 0;
  skipped = 0;

  agree(method: string): void {
    this.agreed.set(method, (this.agreed.get(method) ?? 0) + 1);
  }

  /** The identity of a finding: not which row, but which kind of thing. */
  static key(d: Difference): string {
    return [d.method, d.category, d.cause ?? '-', d.field ?? '-'].join('|');
  }

  record(d: Difference): void {
    const k = ComparisonTally.key(d);
    this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
    this.sampled.set(k, (this.sampled.get(k) ?? 0) + 1);
  }

  /** Has this finding already shown its values `limit` times? */
  shouldSample(d: Difference, limit: number): boolean {
    return (this.sampled.get(ComparisonTally.key(d)) ?? 0) <= limit;
  }

  summary() {
    const rows = [...this.counts.entries()]
      .map(([k, n]) => {
        const [method, category, cause, field] = k.split('|');
        return { method, category, cause, field, count: n };
      })
      .sort((a, b) => b.count - a.count);
    return {
      comparisons: this.comparisons,
      dropped: this.dropped,
      skipped: this.skipped,
      agreed: Object.fromEntries(this.agreed),
      unexplained: rows
        .filter((r) => r.category === 'MISMATCH' || r.category === 'PG_MISSING'
          || r.category === 'PG_EXTRA' || r.category === 'PG_ERROR')
        .reduce((n, r) => n + r.count, 0),
      findings: rows,
    };
  }
}

/* ================================================== the reader itself === */

export class WarehouseComparingReader extends WarehouseReader {
  private readonly log = new Logger('WarehouseReadCompare');
  readonly tally = new ComparisonTally();
  private inFlight = 0;

  constructor(
    private readonly sheets: WarehouseReader,
    private readonly settings: CompareSettings = DEFAULT_COMPARE_SETTINGS,
    /**
     * How a comparison gets at PostgreSQL.
     *
     * Injectable so the suite can supply a reader that is slow, that throws,
     * or that returns a known wrong answer — the three things that have to be
     * proven harmless and cannot be proven with the real one.
     */
    private readonly pg: (run: any) => WarehousePgReader =
      (run) => new WarehousePgReader(run),
  ) { super(); }

  /* ------------------------------------------------------- the methods */

  async items(): Promise<WarehouseItem[]> {
    const actual = await this.sheets.items();
    this.compare('items', (pg) => pg.items(), (theirs) =>
      compareRows<any>('items', actual, theirs, (r) => r.name,
        ['code', 'name', 'group', 'color', 'kind', 'material']));
    return actual;
  }

  async codingTables(): Promise<CodingTables> {
    const actual = await this.sheets.codingTables();
    /* Expected to refuse. Compared anyway, because the day it stops refusing
       is a day somebody should hear about. */
    this.compare('codingTables', (pg) => pg.codingTables(), (theirs) =>
      (['colors', 'kinds', 'materials'] as const).flatMap((table) =>
        compareScalar('codingTables', table,
          JSON.stringify(actual[table]), JSON.stringify(theirs[table]))));
    return actual;
  }

  async balances(): Promise<Balance[]> {
    const actual = await this.sheets.balances();
    this.compare('balances', (pg) => pg.balances(), (theirs) =>
      compareRows<any>('balances', actual, theirs, placeKey, ['balance']));
    return actual;
  }

  async balancesIncludingRetired(): Promise<Balance[]> {
    const actual = await this.sheets.balancesIncludingRetired();
    this.compare('balancesIncludingRetired',
      (pg) => pg.balancesIncludingRetired(), (theirs) =>
        compareRows<any>('balancesIncludingRetired', actual, theirs,
          placeKey, ['balance']));
    return actual;
  }

  async itemBalances(itemName: string): Promise<Balance[]> {
    const actual = await this.sheets.itemBalances(itemName);
    this.compare('itemBalances', (pg) => pg.itemBalances(itemName), (theirs) =>
      compareRows<any>('itemBalances', actual, theirs, placeKey, ['balance']));
    return actual;
  }

  async balanceAt(item: string, warehouse: string, location: string): Promise<number> {
    const actual = await this.sheets.balanceAt(item, warehouse, location);
    this.compare('balanceAt',
      (pg) => pg.balanceAt(item, warehouse, location),
      (theirs) => compareScalar('balanceAt', 'balance', actual, theirs));
    return actual;
  }

  async warehouses(): Promise<WarehousePlace[]> {
    const actual = await this.sheets.warehouses();
    this.compare('warehouses', (pg) => pg.warehouses(), (theirs) =>
      compareRows<any>('warehouses', actual, theirs, (r) => r.code, ['locations']));
    return actual;
  }

  async movements(filter: MovementFilter = {}): Promise<MovementRow[]> {
    const actual = await this.sheets.movements(filter);
    this.compare('movements', (pg) => pg.movements(filter), (theirs) =>
      compareRows<any>('movements', actual, theirs, (r) => String(r.rowNumber),
        ['item', 'nationalOrder', 'globalOrder', 'patch', 'stockIn', 'stockOut',
          'warehouse', 'location', 'kind', 'enteredBy', 'date'],
        zeroQuantityIsExpected));
    return actual;
  }

  async nextReceivingSerial(): Promise<string> {
    const actual = await this.sheets.nextReceivingSerial();
    /* Safe to compare precisely because neither side allocates: the Sheets
       one scans the ledger, the PostgreSQL one SELECTs the counter, and the
       READ ONLY transaction would refuse an UPDATE even if one appeared. */
    this.compare('nextReceivingSerial', (pg) => pg.nextReceivingSerial(),
      (theirs) => compareScalar('nextReceivingSerial', 'serial', actual, theirs));
    return actual;
  }

  async nextPatch(kind: string): Promise<string> {
    const actual = await this.sheets.nextPatch(kind);
    /* Worth comparing precisely: a patch number the two stores disagree
       about is a patch two postings can share. Neither side allocates — both
       read the highest already used — so comparing is free of side effects. */
    this.compare('nextPatch', (pg) => pg.nextPatch(kind),
      (theirs) => compareScalar('nextPatch', 'patch', actual, theirs));
    return actual;
  }

  async alreadyPosted(
    dupBy: 'order' | 'patch', reference: string, kind: string,
  ): Promise<PriorPosting | null> {
    const actual = await this.sheets.alreadyPosted(dupBy, reference, kind);
    this.compare('alreadyPosted',
      (pg) => pg.alreadyPosted(dupBy, reference, kind), (theirs) => {
        /* The only question that matters is whether each side found one at
           all: a disagreement there is a double posting or a false refusal,
           and either is serious. Which row it found is secondary. */
        if (!!actual !== !!theirs) {
          return [{
            method: 'alreadyPosted',
            category: 'MISMATCH' as Category,
            field: 'found',
            sheets: brief(!!actual), postgres: brief(!!theirs),
            key: `${dupBy}:${reference}:${kind}`,
          }];
        }
        if (!actual || !theirs) return [];
        return compareRows<any>('alreadyPosted', [actual], [theirs],
          () => 'hit', ['item', 'enteredBy', 'date']);
      });
    return actual;
  }

  /* ---------------------------------------------------------- the two
     that change something, and are therefore never compared ----------- */

  invalidate(...keys: string[]): Promise<void> {
    return this.sheets.invalidate(...keys);
  }

  invalidateBalancesAfter(writtenAt: Date): Promise<void> {
    return this.sheets.invalidateBalancesAfter(writtenAt);
  }

  /* ========================================================= the engine */

  /**
   * Start a comparison and forget about it.
   *
   * Returns `void`, synchronously, having started nothing the caller can
   * wait on. Everything that could go wrong past this point is handled
   * inside `runComparison`, which never rejects.
   */
  private compare<T>(
    method: string,
    read: (pg: WarehousePgReader) => Promise<T>,
    diff: (theirs: T) => Difference[],
  ): void {
    if (this.settings.sampleRate < 1 && Math.random() >= this.settings.sampleRate) {
      this.tally.skipped++;
      return;
    }
    if (this.inFlight >= this.settings.maxConcurrent) {
      /* Dropped, not queued. A queue that grows under load turns a
         diagnostic into the incident. */
      this.tally.dropped++;
      return;
    }
    this.inFlight++;
    void this.runComparison(method, read, diff)
      .finally(() => { this.inFlight--; });
  }

  private async runComparison<T>(
    method: string,
    read: (pg: WarehousePgReader) => Promise<T>,
    diff: (theirs: T) => Difference[],
  ): Promise<void> {
    const started = Date.now();
    let differences: Difference[];
    try {
      const theirs = await readOnly(this.settings.timeoutMs,
        (run) => read(this.pg(run)));
      differences = diff(theirs);
    } catch (e) {
      differences = [classifyError(method, e)];
    }

    try {
      this.tally.comparisons++;
      if (!differences.length) this.tally.agree(method);
      for (const d of differences) this.report(d, Date.now() - started);
      this.maybeSummarise();
    } catch (e) {
      /* The reporting failing must not be louder than what it was reporting,
         and must certainly not escape into an unhandled rejection. */
      this.log.warn(`comparison reporting failed: ${String(e)}`);
    }
  }

  /** One structured line, with values only while they are still news. */
  private report(d: Difference, ms: number): void {
    this.tally.record(d);

    const withValues = this.tally.shouldSample(d, this.settings.valueSamples);
    const line: Record<string, unknown> = {
      evt: 'warehouse.read.compare',
      method: d.method,
      category: d.category,
      ms,
    };
    if (d.cause) line.cause = d.cause;
    if (d.field) line.field = d.field;
    if (withValues) {
      if (d.key) line.key = d.key;
      if (d.sheets !== undefined) line.sheets = d.sheets;
      if (d.postgres !== undefined) line.postgres = d.postgres;
      if (d.cause) line.why = CAUSES[d.cause];
    }

    const json = JSON.stringify(line);
    if (d.category === 'MISMATCH' || d.category === 'PG_ERROR'
      || d.category === 'PG_EXTRA' || d.category === 'PG_MISSING') {
      this.log.warn(json);
    } else {
      this.log.log(json);
    }
  }

  private maybeSummarise(): void {
    const every = this.settings.summaryEvery;
    if (!every || this.tally.comparisons % every !== 0) return;
    this.log.log(JSON.stringify({
      evt: 'warehouse.read.compare.summary',
      ...this.tally.summary(),
    }));
  }

  /** What this process has found so far. For tests and for a log on demand. */
  snapshot(): ReturnType<ComparisonTally['summary']> { return this.tally.summary(); }

  /** Wait for comparisons already started. **Tests only** — nothing in a
      request path may ever call this, which is the point of the class. */
  async settle(): Promise<void> {
    for (let i = 0; i < 600 && this.inFlight > 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

/** One row of balances, identified the way a balance is identified. */
const placeKey = (r: any) => `${r.item}\u0000${r.warehouse}\u0000${r.location}`;

/**
 * The settings, from the environment, with every value bounded.
 *
 * Clamped rather than trusted: a typo in a deployment variable should not be
 * able to point a thousand concurrent comparisons at the database.
 */
export function compareSettingsFromConfig(): CompareSettings {
  const num = (v: string | undefined, fallback: number, lo: number, hi: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  };
  const c = config.warehouseReadCompare;
  return {
    sampleRate: num(c.sampleRate, DEFAULT_COMPARE_SETTINGS.sampleRate, 0, 1),
    timeoutMs: num(c.timeoutMs, DEFAULT_COMPARE_SETTINGS.timeoutMs, 50, 30_000),
    maxConcurrent: num(c.maxConcurrent, DEFAULT_COMPARE_SETTINGS.maxConcurrent, 1, 16),
    valueSamples: num(c.valueSamples, DEFAULT_COMPARE_SETTINGS.valueSamples, 0, 100),
    summaryEvery: num(c.summaryEvery, DEFAULT_COMPARE_SETTINGS.summaryEvery, 0, 100_000),
  };
}
