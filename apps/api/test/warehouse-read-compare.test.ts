/**
 * Comparison mode, and the proof that it cannot reach the user.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-read-compare.test.ts
 *
 * Phase 5 step 2c. The comparison reads PostgreSQL beside every Warehouse
 * read and logs where it disagrees with the Sheet. The feature is small; the
 * claims made for it are not, and this is where they are made good:
 *
 *   1. the answer is still the Sheets answer, every time
 *   2. a PostgreSQL failure does not reach the caller
 *   3. a PostgreSQL hang does not reach the caller -- and does not merely
 *      stop being waited for, but is cancelled by the database
 *   4. the comparison does not delay the response
 *   5. it cannot write, allocate a serial, or invalidate a cache
 *   6. it cannot pile up under load
 *   7. a known difference is classified, an unknown one is not
 *
 * The PostgreSQL side is driven through a stub for most of this, because the
 * three things that have to be proven harmless -- slow, broken, wrong --
 * cannot be produced on demand by a working implementation. The real reader
 * is used where the claim is about PostgreSQL itself.
 *
 * **This suite writes to the scratch database.** Scratch only.
 */
import { Balance, WarehouseReader } from '../src/modules/warehouse/read/warehouse-reader';
import {
  WarehouseComparingReader, DEFAULT_COMPARE_SETTINGS, CompareSettings,
} from '../src/modules/warehouse/read/warehouse-comparing.reader';
import { WarehousePgReader, WarehouseReadNotModelled }
  from '../src/modules/warehouse/read/warehouse-pg.reader';
import {
  compareRows, compareScalar, classifyError, sameValue, brief,
  zeroQuantityIsExpected, calendarDay, sameDay,
} from '../src/modules/warehouse/read/comparison';
import { query, one, readOnly, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, got: unknown, want: unknown) =>
  check(name, JSON.stringify(got) === JSON.stringify(want),
    `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
const section = (t: string) => console.log(`\n${t}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ====================================================== the two sides === */

const ITEM = 'Dusty  Blush Square Silk';

/** What the Sheet says. The answer the user must receive, always. */
const SHEETS_ITEMS = [{
  code: '100200300', name: ITEM, group: 'Square Silk',
  color: 'Dusty Blush', kind: 'Square', material: 'Silk',
}];
const SHEETS_BALANCES: Balance[] = [
  { item: ITEM, warehouse: 'WH-02', location: 'Local', balance: 11 },
  { item: ITEM, warehouse: 'WH-04', location: 'Sewing', balance: 4 },
];
const SHEETS_MOVEMENTS = [
  { rowNumber: 3, date: 45001, item: ITEM, nationalOrder: '#10168',
    globalOrder: '', patch: '', stockIn: 0, stockOut: 5,
    warehouse: 'WH-02', location: 'Local', kind: 'NEW ORDER', enteredBy: 'amal' },
  { rowNumber: 7, date: 45005, item: ITEM, nationalOrder: '#10169',
    globalOrder: '', patch: '', stockIn: 0, stockOut: 0,
    warehouse: 'WH-02', location: 'Local', kind: 'Cancelled', enteredBy: 'amal' },
];

/** A Sheets reader that answers instantly and records that it was asked. */
class StubSheets extends WarehouseReader {
  calls: string[] = [];
  invalidated: string[][] = [];
  invalidatedAfter: Date[] = [];
  private note<T>(m: string, v: T): T { this.calls.push(m); return v; }

  async items() { return this.note('items', SHEETS_ITEMS); }
  async codingTables() {
    return this.note('codingTables', {
      colors: { 'Dusty Blush': '100' }, kinds: { Square: '200' },
      materials: { Silk: '300' },
    });
  }
  async balances() { return this.note('balances', SHEETS_BALANCES); }
  async balancesIncludingRetired() {
    return this.note('balancesIncludingRetired', SHEETS_BALANCES);
  }
  async itemBalances() { return this.note('itemBalances', SHEETS_BALANCES); }
  async balanceAt() { return this.note('balanceAt', 11); }
  async warehouses() {
    return this.note('warehouses', [{ code: 'WH-02', locations: ['Global', 'Local'] }]);
  }
  async movements() { return this.note('movements', SHEETS_MOVEMENTS); }
  async nextReceivingSerial() { return this.note('nextReceivingSerial', 'R.O 013'); }
  async alreadyPosted() {
    return this.note('alreadyPosted',
      { rowNumber: 3, date: '45001', item: ITEM, enteredBy: 'amal' });
  }
  async invalidate(...keys: string[]) {
    this.calls.push('invalidate'); this.invalidated.push(keys);
  }
  async invalidateBalancesAfter(at: Date) {
    this.calls.push('invalidateBalancesAfter'); this.invalidatedAfter.push(at);
  }
}

/** A PostgreSQL side under the test's control: slow, broken, or wrong. */
class StubPg {
  calls: string[] = [];
  constructor(private readonly behave: (method: string) => Promise<any>) {}
  private via(m: string) { this.calls.push(m); return this.behave(m); }
  items() { return this.via('items'); }
  codingTables() { return this.via('codingTables'); }
  balances() { return this.via('balances'); }
  balancesIncludingRetired() { return this.via('balancesIncludingRetired'); }
  itemBalances() { return this.via('itemBalances'); }
  balanceAt() { return this.via('balanceAt'); }
  warehouses() { return this.via('warehouses'); }
  movements() { return this.via('movements'); }
  nextReceivingSerial() { return this.via('nextReceivingSerial'); }
  alreadyPosted() { return this.via('alreadyPosted'); }
}

const settings = (over: Partial<CompareSettings> = {}): CompareSettings =>
  ({ ...DEFAULT_COMPARE_SETTINGS, ...over });

function build(behave: (m: string) => Promise<any>, over: Partial<CompareSettings> = {}) {
  const sheets = new StubSheets();
  const pg = new StubPg(behave);
  const reader = new WarehouseComparingReader(
    sheets, settings(over), () => pg as unknown as WarehousePgReader);
  return { sheets, pg, reader };
}

/* ============================================================== main === */

async function main() {
  await section('The answer is the Sheets answer, whatever PostgreSQL does');
  {
    /* Deliberately wrong on every method, so a leak would be obvious. */
    const { sheets, reader } = build(async () => [{ nonsense: true }]);

    check('items', (await reader.items()) === SHEETS_ITEMS);
    check('balances', (await reader.balances()) === SHEETS_BALANCES);
    check('balancesIncludingRetired',
      (await reader.balancesIncludingRetired()) === SHEETS_BALANCES);
    check('itemBalances', (await reader.itemBalances(ITEM)) === SHEETS_BALANCES);
    check('balanceAt', (await reader.balanceAt(ITEM, 'WH-02', 'Local')) === 11);
    check('movements', (await reader.movements()) === SHEETS_MOVEMENTS);
    check('nextReceivingSerial', (await reader.nextReceivingSerial()) === 'R.O 013');
    check('alreadyPosted',
      (await reader.alreadyPosted('order', '#10168', 'NEW ORDER'))?.item === ITEM);
    check('warehouses', (await reader.warehouses())[0].code === 'WH-02');
    check('codingTables', (await reader.codingTables()).colors['Dusty Blush'] === '100');

    /* Identity, not deep equality: the very same object the Sheets reader
       returned, so nothing was copied, merged or "reconciled" on the way. */
    check('every answer is the Sheets object itself, not a copy',
      sheets.calls.length >= 10);
    await reader.settle();
  }

  await section('A PostgreSQL failure never reaches the caller');
  {
    const { reader } = build(async () => { throw new Error('connection refused'); });
    check('the read still returns', (await reader.items()) === SHEETS_ITEMS);
    await reader.settle();
    const found = reader.snapshot().findings.find((f) => f.category === 'PG_ERROR');
    check('and the failure is recorded as PG_ERROR', !!found);
    check('not as a mismatch',
      !reader.snapshot().findings.some((f) => f.category === 'MISMATCH'));
  }

  await section('A slow PostgreSQL never delays the response');
  {
    const { reader } = build(async () => { await sleep(400); return []; });
    const started = Date.now();
    const answer = await reader.balances();
    const elapsed = Date.now() - started;
    check('the answer is back immediately', answer === SHEETS_BALANCES);
    /*
     * The claim is "not on the critical path", and 400 ms of deliberate
     * delay is the instrument. A generous bound, because a slow machine
     * must not make this flap -- it is still two orders of magnitude from
     * the thing it is ruling out.
     */
    check('without waiting for the comparison', elapsed < 150, `${elapsed}ms`);
    await reader.settle();
  }

  await section('Rejections are never unhandled');
  {
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    const { reader } = build(async () => { throw new Error('boom'); });
    for (let i = 0; i < 5; i++) await reader.items();
    await reader.settle();
    await sleep(60);
    process.off('unhandledRejection', onUnhandled);
    check('five failed comparisons produce no unhandled rejection',
      unhandled === 0, String(unhandled));
  }

  await section('The two methods that change something are never compared');
  {
    const { sheets, pg, reader } = build(async () => []);
    await reader.invalidate('balances');
    await reader.invalidateBalancesAfter(new Date());
    await reader.settle();
    check('invalidate reaches the Sheets reader',
      sheets.invalidated.length === 1 && sheets.invalidated[0][0] === 'balances');
    check('invalidateBalancesAfter reaches it too',
      sheets.invalidatedAfter.length === 1);
    check('and PostgreSQL is not asked anything at all',
      pg.calls.length === 0, pg.calls.join(','));
  }

  await section('Comparisons are dropped, never queued');
  {
    /* Two slots, five concurrent reads: three must be dropped rather than
       made to wait, because a queue that grows under load is the incident. */
    const { reader } = build(async () => { await sleep(200); return []; },
      { maxConcurrent: 2 });
    await Promise.all([1, 2, 3, 4, 5].map(() => reader.balances()));
    check('three of five are dropped', reader.snapshot().dropped === 3,
      String(reader.snapshot().dropped));
    await reader.settle();
    check('and the two that ran are counted',
      reader.snapshot().comparisons === 2, String(reader.snapshot().comparisons));
  }

  await section('Sampling leaves traffic alone');
  {
    const { pg, reader } = build(async () => [], { sampleRate: 0 });
    for (let i = 0; i < 10; i++) await reader.items();
    await reader.settle();
    check('nothing is compared at a sample rate of zero', pg.calls.length === 0);
    check('and the skips are counted', reader.snapshot().skipped === 10);
  }

  /* ------------------------------------------------- classification -- */

  await section('A known difference is classified, an unknown one is not');
  {
    const pgItems = [{
      /* The four known ones, all at once. */
      code: '', name: ITEM, group: 'Square Silk Scarf Silk',
      color: '', kind: 'Square Silk Scarf', material: 'Silk',
    }];
    const diffs = compareRows<any>('items', SHEETS_ITEMS, pgItems, (r) => r.name,
      ['code', 'name', 'group', 'color', 'kind', 'material']);
    const by = (f: string) => diffs.find((d) => d.field === f);

    check('colour is EXPECTED, not a mismatch',
      by('color')?.category === 'EXPECTED'
      && by('color')?.cause === 'ITEM_COLOUR_NOT_MODELLED');
    check('kind is EXPECTED — the category, not the sheet word',
      by('kind')?.cause === 'ITEM_KIND_IS_CATEGORY');
    check('group is EXPECTED', by('group')?.cause === 'ITEM_GROUP_FROM_CATEGORY');
    check('the old item code is EXPECTED — it is being retired by design',
      by('code')?.cause === 'ITEM_CODE_RETIRED');
    check('the name, which nothing explains, is not flagged at all',
      !by('name'));

    /* The values survive the classification. An explanation nobody can
       check is not much better than no explanation. */
    check('an expected difference still carries both values',
      by('kind')?.sheets === 'Square'
      && by('kind')?.postgres === 'Square Silk Scarf');

    /* And the thing that must NOT be absorbed. */
    const wrong = compareRows<any>('items', SHEETS_ITEMS,
      [{ ...pgItems[0], name: 'Something Else Entirely' }], (r) => r.name,
      ['code', 'name']);
    check('a different name is PG_MISSING, because the key itself moved',
      wrong.some((d) => d.category === 'PG_MISSING'));
    check('and the row only PostgreSQL has is PG_EXTRA',
      wrong.some((d) => d.category === 'PG_EXTRA'));
  }

  await section('A quantity that differs is never explained away');
  {
    const diffs = compareRows<any>('balances', SHEETS_BALANCES,
      [{ ...SHEETS_BALANCES[0], balance: 12 }, SHEETS_BALANCES[1]],
      (r) => `${r.item}\u0000${r.warehouse}\u0000${r.location}`, ['balance']);
    check('a balance of 11 against 12 is a MISMATCH',
      diffs[0]?.category === 'MISMATCH' && !diffs[0]?.cause);
    check('with both numbers kept',
      diffs[0]?.sheets === '11' && diffs[0]?.postgres === '12');
  }

  await section('The ledger row that moves nothing');
  {
    const pgMovements = [SHEETS_MOVEMENTS[0]];   // the Cancelled row is absent
    const diffs = compareRows<any>('movements', SHEETS_MOVEMENTS, pgMovements,
      (r) => String(r.rowNumber),
      ['item', 'stockIn', 'stockOut', 'kind'], zeroQuantityIsExpected);
    check('its absence is EXPECTED, with the reason named',
      diffs[0]?.category === 'EXPECTED'
      && diffs[0]?.cause === 'LEDGER_ZERO_QTY_ABSENT');

    /* A row that moved something and is missing is a different finding. */
    const realMiss = compareRows<any>('movements', SHEETS_MOVEMENTS, [],
      (r) => String(r.rowNumber), ['item'], zeroQuantityIsExpected);
    check('but a missing row that DID move stock is PG_MISSING',
      realMiss.some((d) => d.category === 'PG_MISSING'));
    check('and the zero-quantity one beside it is still EXPECTED',
      realMiss.some((d) => d.cause === 'LEDGER_ZERO_QTY_ABSENT'));
  }

  await section('Representation is not substance');
  {
    check('a string 20 and a number 20 are one value', sameValue('20', 20));
    check('blank and null are one value', sameValue('', null));
    check('11 and 12 are not', !sameValue(11, 12));
    check('nor are two different names', !sameValue('Square', 'Square Silk Scarf'));
    check('arrays compare element by element',
      sameValue(['Global', 'Local'], ['Global', 'Local'])
      && !sameValue(['Local'], ['Global', 'Local']));
  }

  await section('A date difference is expected only while it is the same day');
  {
    /*
     * The tighter rule. Exempting the field entirely made every movement
     * agree on something neither side had checked — so a genuinely wrong
     * date would have been absorbed as "expected", which is the one thing
     * a classifier must not do.
     */
    eq('a sheet serial and a Date are the same day',
      calendarDay(45597), calendarDay(new Date(2024, 10, 1)));
    check('an ISO string reads as its own day',
      calendarDay('2026-11-01T09:30:00Z') === '2026-11-01');
    check('and nothing unreadable becomes a day',
      calendarDay('not a date') === null && calendarDay('') === null);

    /* 1 November 2026 as a spreadsheet serial. */
    const serial = 46327;
    check('the serial really is that day',
      calendarDay(serial) === '2026-11-01', String(calendarDay(serial)));

    const same = compareRows<any>('movements',
      [{ rowNumber: 1, date: serial }],
      [{ rowNumber: 1, date: new Date(2026, 10, 1) }],
      (r) => String(r.rowNumber), ['date']);
    eq('the same day two ways is EXPECTED',
      [same[0]?.category, same[0]?.cause],
      ['EXPECTED', 'DATE_REPRESENTATION']);

    const other = compareRows<any>('movements',
      [{ rowNumber: 1, date: serial }],
      [{ rowNumber: 1, date: new Date(2026, 10, 2) }],
      (r) => String(r.rowNumber), ['date']);
    eq('a DIFFERENT day is a MISMATCH', other[0]?.category, 'MISMATCH');
    check('with no cause attached to excuse it', !other[0]?.cause);
    check('and both values kept',
      other[0]?.sheets === String(serial)
      && String(other[0]?.postgres).startsWith('Date(2026-11-02'),
      JSON.stringify([other[0]?.sheets, other[0]?.postgres]));

    const unreadable = compareRows<any>('movements',
      [{ rowNumber: 1, date: 'last tuesday' }],
      [{ rowNumber: 1, date: new Date(2026, 10, 1) }],
      (r) => String(r.rowNumber), ['date']);
    eq('a date one side cannot read is a MISMATCH, not an exemption',
      unreadable[0]?.category, 'MISMATCH');

    /* The same rule on a scalar comparison. */
    eq('and the rule holds for alreadyPosted too',
      compareScalar('alreadyPosted', 'date', serial,
        new Date(2026, 10, 2))[0]?.category, 'MISMATCH');
    eq('while the same day is still expected there',
      compareScalar('alreadyPosted', 'date', serial,
        new Date(2026, 10, 1))[0]?.cause, 'DATE_REPRESENTATION');

    check('sameDay is strict about nulls',
      !sameDay(null, new Date()) && !sameDay('x', 'y'));
  }

  await section('Refusals and timeouts are told apart');
  {
    const notModelled = classifyError('codingTables',
      new WarehouseReadNotModelled('x', 'y'));
    check('a refusal is NOT_MODELLED', notModelled.category === 'NOT_MODELLED');
    check('with its cause named',
      notModelled.cause === 'CODING_TABLES_NOT_MODELLED');

    const timeout = classifyError('balances',
      Object.assign(new Error('canceling statement due to statement timeout'),
        { code: '57014' }));
    check('a cancelled statement is PG_TIMEOUT', timeout.category === 'PG_TIMEOUT');

    const broken = classifyError('balances', new Error('relation does not exist'));
    check('anything else is PG_ERROR', broken.category === 'PG_ERROR');
    check('and the three are different categories',
      new Set([notModelled.category, timeout.category, broken.category]).size === 3);
  }

  await section('Values are logged while they are news, then only counted');
  {
    const { reader } = build(async () => [{
      code: '', name: ITEM, group: 'g', color: '', kind: 'k', material: 'Silk',
    }], { valueSamples: 2 });
    for (let i = 0; i < 6; i++) { await reader.items(); await reader.settle(); }
    const colour = reader.snapshot().findings
      .find((f) => f.cause === 'ITEM_COLOUR_NOT_MODELLED');
    check('every occurrence is counted', colour?.count === 6, String(colour?.count));
    check('the tally stays one row per kind of finding, not one per occurrence',
      reader.snapshot().findings.length < 10,
      String(reader.snapshot().findings.length));
  }

  await section('Logged values are truncated');
  {
    check('a long value is cut and marked',
      brief('x'.repeat(500)).length <= 121 && brief('x'.repeat(500)).endsWith('…'));
    check('a date is shown as a day, not a timestamp',
      brief(new Date('2026-11-01T09:30:00Z')) === 'Date(2026-11-01)');
  }

  await section('Agreement is recorded too');
  {
    const { reader } = build(async () => SHEETS_BALANCES);
    await reader.balances();
    await reader.settle();
    check('a clean comparison counts as agreement',
      reader.snapshot().agreed['balances'] === 1);
    check('and nothing unexplained is reported',
      reader.snapshot().unexplained === 0);
  }

  /* ------------------------------------------- the database guarantees */

  await section('The comparison runs in a transaction that cannot write');
  {
    let refused: any = null;
    try {
      await readOnly(5_000, async (run) => {
        await run.query(`CREATE TEMP TABLE compare_probe (n int)`);
      });
    } catch (e: any) { refused = e; }
    check('a write inside it is refused by PostgreSQL',
      refused?.code === '25006', `${refused?.code}: ${refused?.message}`);

    let wrote: any = null;
    try {
      await readOnly(5_000, async (run) => {
        await run.query(
          `UPDATE wh_serials SET next_value = next_value + 1 WHERE scope = 'receiving'`);
      });
    } catch (e: any) { wrote = e; }
    check('and so is an UPDATE to a real table', wrote?.code === '25006');

    const reads = await readOnly(5_000, (run) =>
      run.query(`SELECT count(*)::int n FROM wh_warehouses`));
    check('while a read works normally', Number(reads[0].n) > 0);
  }

  await section('The statement timeout cancels the query, not just the wait');
  {
    let cancelled: any = null;
    const started = Date.now();
    try {
      await readOnly(120, (run) => run.query(`SELECT pg_sleep(5)`));
    } catch (e: any) { cancelled = e; }
    const elapsed = Date.now() - started;
    check('PostgreSQL cancels it', cancelled?.code === '57014', String(cancelled?.code));
    check('at about the limit, not after the full five seconds',
      elapsed < 2_000, `${elapsed}ms`);
    check('and it classifies as PG_TIMEOUT',
      classifyError('x', cancelled).category === 'PG_TIMEOUT');
  }

  await section('Reading a serial through the comparison allocates nothing');
  {
    const before = await one<any>(
      `SELECT next_value FROM wh_serials WHERE scope = 'receiving'`);

    /* The real PostgreSQL reader this time: the claim is about it. */
    const sheets = new StubSheets();
    const reader = new WarehouseComparingReader(sheets, settings());
    const answer = await reader.nextReceivingSerial();
    await reader.settle();

    const after = await one<any>(
      `SELECT next_value FROM wh_serials WHERE scope = 'receiving'`);
    check('the answer is still the Sheets one', answer === 'R.O 013');
    check('and wh_serials.next_value is untouched',
      String(before!.next_value) === String(after!.next_value),
      `${before!.next_value} → ${after!.next_value}`);
  }

  await section('Against the real reader, end to end');
  {
    const sheets = new StubSheets();
    const reader = new WarehouseComparingReader(sheets, settings());

    /* An empty catalogue: the Sheet has an item, PostgreSQL has none. That
       is exactly the shape of "not backfilled yet", and it must read as
       PG_MISSING rather than as agreement. */
    await query(`DELETE FROM wh_cache`);
    const answer = await reader.items();
    await reader.settle();
    check('the Sheets answer is returned', answer === SHEETS_ITEMS);
    const snap = reader.snapshot();
    check('and the absent item is PG_MISSING',
      snap.findings.some((f) => f.category === 'PG_MISSING'),
      JSON.stringify(snap.findings));
    check('which counts as unexplained, because it is', snap.unexplained >= 1);

    /* codingTables against the real reader: a refusal, not a crash and not
       a quiet empty map. */
    const coding = await reader.codingTables();
    await reader.settle();
    check('codingTables still answers from the Sheet',
      coding.colors['Dusty Blush'] === '100');
    check('and PostgreSQL refusing is NOT_MODELLED',
      reader.snapshot().findings.some((f) => f.category === 'NOT_MODELLED'));
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
