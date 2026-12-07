/**
 * The Warehouse read contract, proven against the implementation that exists.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-reader-contract.test.ts
 *
 * Phase 5 step 2a extracted `WarehouseReader` from `WarehouseReaderService`.
 * An extraction is only safe if it changed nothing, and "nothing changed" is
 * a claim a type-check cannot make: `tsc` proves the shapes line up, not that
 * the answers are the same.
 *
 * So this is a **contract suite**, not a unit test of the Sheets class. It is
 * written against the `WarehouseReader` abstract type and never names the
 * implementation except in one line at the bottom, which is the whole point:
 * when the PostgreSQL implementation arrives it is run here too, against
 * exactly these assertions, and comparison mode starts from a definition of
 * agreement rather than a hope of it.
 *
 * The sheet itself is faked. Fixture rows go in, so the expected answers are
 * arithmetic rather than whatever the Test Sheet happens to hold today — the
 * rule the whole migration works under: rehearsal data is not a requirement.
 * **No Google call is made and no spreadsheet is read.**
 *
 * It does use PostgreSQL, because the Sheets implementation caches in
 * `wh_cache`, and the caching behaviour is part of the contract: `movements`
 * and `nextReceivingSerial` must never be served from a cache.
 */
import { WarehouseReader } from '../src/modules/warehouse/read/warehouse-reader';
import { WarehouseReaderService } from '../src/modules/warehouse/sheets/warehouse-reader.service';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  WarehousePgReader, WarehouseReadNotModelled,
} from '../src/modules/warehouse/read/warehouse-pg.reader';
import { query, one, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];

/**
 * Clauses the implementation under test is declared unable to satisfy.
 *
 * Two implementations of one contract will not agree on everything, and the
 * useful question is **which** disagreements are known. A declared gap is one
 * somebody has looked at, understood and written a reason for; anything else
 * failing is a defect.
 *
 * So a declared gap that fails is reported as a difference and does not fail
 * the suite — and a declared gap that **passes** fails it, because the
 * declaration is then stale and the next person reads a difference that is no
 * longer there. A gap closes by deleting its entry, deliberately.
 */
let gaps = new Map<string, string>();
const differences: Array<{ impl: string; clause: string; why: string }> = [];
let impl = '';

function check(name: string, cond: boolean, detail = '') {
  const why = gaps.get(name);
  if (why !== undefined) {
    if (cond) {
      fail++;
      failures.push(`${name} — declared a gap, but it PASSED; remove the declaration`);
      console.log(`  STALE ${name} — declared a gap but passed`);
    } else {
      differences.push({ impl, clause: name, why });
      console.log(`  diff  ${name}`);
    }
    return;
  }
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}

/** A clause that only one implementation can be asked about. */
function only(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const section = (t: string) => console.log(`\n${t}`);
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/* ===================================================== the fixtures === */

/**
 * A catalogue of four.
 *
 * Column A mirrors H, E/F/G are lookups and H/I/J are formulas, which is why
 * the fixture fills them rather than deriving them: the reader reads the
 * computed values, deliberately, so that a change to a sheet formula does not
 * need a code change to follow it.
 *
 * Row 3 is a formula that has not resolved. Row 4 is half-typed. Neither is
 * an item, and the contract says so.
 */
const ITEMS_ROWS: any[][] = [
  /* The catalogue tab's real shape: a blank row 1, headers on row 2. The
     client's `headerRow()` knows it, which is why the fixture has to. */
  [],
  ['Item Code', 'Color', 'Products Kind', 'Material', 'CC', 'KC', 'MC',
    'Item Code', 'Description', 'Group', 'QR', 'Location'],
  ['100200300', 'Dusty Blush', 'Square', 'Silk', '100', '200', '300',
    '100200300', 'Dusty  Blush Square Silk', 'Square Silk', '', ''],
  ['#N/A', 'Broken', 'Square', 'Silk', '', '', '',
    '#N/A', '#N/A', '', '', ''],
  ['', 'Half typed', '', '', '', '', '', '', '', '', '', ''],
  ['110210310', 'Ivory', 'Printed', 'Bamboo', '110', '210', '310',
    '110210310', 'Ivory Printed Bamboo', 'Printed Bamboo', '', ''],
];

/** The item name as the catalogue computes it, double space and all. */
const DUSTY = 'Dusty  Blush Square Silk';
const IVORY = 'Ivory Printed Bamboo';

/**
 * A ledger with every case the contract has an opinion about.
 *
 * Columns: date, item, chPoint, national, chPointGlobal, global, patch,
 * chPo, in, out, warehouse, location, kind, (balance formula), enteredBy.
 */
const row = (
  date: any, item: string, national: string, global: string, patch: string,
  stockIn: number | '', stockOut: number | '', warehouse: string,
  location: string, kind: string, by: string,
): any[] => [date, item, '', national, '', global, patch, '',
  stockIn, stockOut, warehouse, location, kind, '=SUM()', by];

const TX_ROWS: any[][] = [
  ['Date', 'Item Name', 'Ch', 'National Order #', 'Ch', 'Global Order #',
    'Patch Nu.', 'Ch', 'Stock In', 'Stock Out', 'Warehouse', 'Location',
    'Tr. Kind', 'Balance', 'Entered By'],

  /* 20 in, 5 out of WH-02/Local: a balance of 15. */
  row(45000, DUSTY, '', '', 'R.O 004', 20, '', 'WH-02', 'Local', 'Receiving', 'amal'),
  row(45001, DUSTY, '#10168', '', '', '', 5, 'WH-02', 'Local', 'NEW ORDER', 'amal'),

  /* A retired warehouse. Real history, never counted towards a total. */
  row(45002, DUSTY, '', '', '', 7, '', 'WH-08', '', 'Open Balance', 'moataz'),

  /* More out than in. A NEGATIVE balance, which is allowed and must stay. */
  row(45003, IVORY, '', '', '', 2, '', 'WH-04', 'B', 'Receiving', 'amal'),
  row(45004, IVORY, '', 'G-77', '', '', 9, 'WH-04', 'B', 'NEW ORDER', 'amal'),

  /* Moves nothing: both quantities blank. Contributes to no balance. */
  row(45005, DUSTY, '#10169', '', '', '', '', 'WH-02', 'Local', 'Cancelled', 'amal'),

  /* No item name. Not a movement. */
  row(45006, '', '', '', '', 3, '', 'WH-02', 'Local', 'Receiving', 'amal'),

  /* A transfer: two rows, out of one place and into another. */
  row(45007, DUSTY, '', '', 'P-9', '', 4, 'WH-02', 'Local', 'Transfer', 'moataz'),
  row(45008, DUSTY, '', '', 'P-9', 4, '', 'WH-04', 'Sewing', 'Transfer', 'moataz'),

  /* The highest Receiving serial, so the next one is R.O 013. */
  row(45009, IVORY, '', '', 'R.O 012', 6, '', 'WH-01', '', 'Receiving', 'amal'),
];

const KEYS_ROWS: any[][] = [
  ['Color', 'Code', '', 'Kind', 'Code', '', 'Material', 'Code'],
  ['Dusty Blush', '100', '', 'Square', '200', '', 'Silk', '300'],
  ['Ivory', '110', '', 'Printed', '210', '', 'Bamboo', '310'],
  ['', '999', '', 'NoCode', '', '', 'Orphan', ''],
];

/**
 * A sheet client that answers from the fixtures and counts its reads.
 *
 * The read count is what proves the caching clauses of the contract: that
 * `items` is cached and `movements` is not cannot be observed from the return
 * value, only from whether the source was asked again.
 */
class FakeSheet {
  reads: Record<string, number> = {};
  shapeChecks = 0;

  private tab(name: string): any[][] {
    if (name === 'Scarves Inventory') return TX_ROWS;
    if (name === 'Creating New Item') return ITEMS_ROWS;
    if (name === 'Keys') return KEYS_ROWS;
    throw new Error(`the fake has no tab "${name}"`);
  }

  headerRow(tab: string): number { return tab === 'Creating New Item' ? 2 : 1; }

  async assertShape(): Promise<void> { this.shapeChecks++; }

  async read(tab: string): Promise<any[][]> {
    this.reads[tab] = (this.reads[tab] ?? 0) + 1;
    return this.tab(tab).map((r) => [...r]);
  }

  /** Columns by letter, as the real client returns them: one array each. */
  async readColumns(tab: string, columns: string[]): Promise<any[][]> {
    this.reads[tab] = (this.reads[tab] ?? 0) + 1;
    const rows = this.tab(tab);
    return columns.map((letter) => {
      const index = letter.charCodeAt(0) - 65;
      return rows.map((r) => r[index]);
    });
  }
}

/* ======================================================= the suite === */

/**
 * Everything the contract promises, asserted against any implementation.
 *
 * `label` names the implementation under test so a failure says which one.
 * `sheet` is null for an implementation that has no sheet to count reads on;
 * the caching clauses are then skipped rather than asserted falsely.
 */
async function contract(label: string, reader: WarehouseReader, sheet: FakeSheet | null) {
  console.log(`\n==== ${label} ====`);

  await section('The catalogue');
  {
    const items = await reader.items();
    check('returns only rows that are items', items.length === 2,
      `got ${items.length}: ${items.map((i) => i.code).join(', ')}`);
    check('an unresolved formula is not an item',
      !items.some((i) => i.code.startsWith('#') || i.name.startsWith('#')));
    check('a half-typed row is not an item',
      !items.some((i) => !i.code || !i.name));

    const dusty = items.find((i) => i.code === '100200300');
    check('carries the computed name, not a rebuilt one',
      dusty?.name === DUSTY, dusty?.name);
    /* The canonical identifier. The Sheet has no such column, so this is a
       gap on the SHEETS side — the first one, and the reason this suite can
       declare a gap against either implementation rather than only against
       PostgreSQL. */
    check('and the canonical SKU', !!dusty?.sku, JSON.stringify(dusty?.sku));
    /* Split into one clause per field, so a gap names exactly the field that
       is missing rather than hiding two working ones behind a third. */
    check('and the colour', dusty?.color === 'Dusty Blush', dusty?.color);
    check('and the kind', dusty?.kind === 'Square', dusty?.kind);
    check('and the material', dusty?.material === 'Silk', dusty?.material);
    check('and the computed group', dusty?.group === 'Square Silk', dusty?.group);
  }

  await section('The coding tables');
  {
    /*
     * An implementation may refuse this one rather than guess, and a refusal
     * is an answer about the contract, not a crash. Caught here so the
     * clauses below are reported as the differences they are instead of the
     * run stopping at the first of them.
     */
    let keys: Awaited<ReturnType<WarehouseReader['codingTables']>> | null = null;
    try { keys = await reader.codingTables(); } catch (e) {
      if (!(e instanceof WarehouseReadNotModelled)) throw e;
      for (const clause of [
        'three maps, name to code', 'colours', 'kinds', 'materials',
        'a name without a code is not in the map',
        'and a code without a name is not either',
      ]) check(clause, false, 'refused');
    }
    if (keys) codingClauses(keys);
  }

  function codingClauses(keys: Awaited<ReturnType<WarehouseReader['codingTables']>>) {
    check('three maps, name to code',
      eq(Object.keys(keys).sort(), ['colors', 'kinds', 'materials']));
    check('colours', keys.colors['Dusty Blush'] === '100');
    check('kinds', keys.kinds['Square'] === '200');
    check('materials', keys.materials['Silk'] === '300');
    /* A name with no code and a code with no name are both half-rows. */
    check('a name without a code is not in the map',
      !('NoCode' in keys.kinds) && !('Orphan' in keys.materials));
    check('and a code without a name is not either',
      !Object.values(keys.colors).includes('999'));
  }

  await section('Balances');
  {
    const balances = await reader.balances();
    const at = (item: string, w: string, l: string) =>
      balances.find((b) => b.item === item && b.warehouse === w && b.location === l);

    check('sums stock in minus stock out across every row', at(DUSTY, 'WH-02', 'Local')?.balance === 11,
      String(at(DUSTY, 'WH-02', 'Local')?.balance));
    check('a cancelled row moves nothing',
      balances.filter((b) => b.item === DUSTY && b.warehouse === 'WH-02').length === 1);
    check('a row with no item is not a balance',
      !balances.some((b) => !b.item));

    /* The clause that must survive every implementation. */
    check('a negative balance is kept, not clamped',
      at(IVORY, 'WH-04', 'B')?.balance === -7,
      String(at(IVORY, 'WH-04', 'B')?.balance));

    check('a retired warehouse is not counted',
      !balances.some((b) => b.warehouse === 'WH-08'));

    /* A transfer is two rows and needs no special handling. */
    check('a transfer leaves the source', at(DUSTY, 'WH-02', 'Local')!.balance === 11);
    check('and arrives at the destination',
      at(DUSTY, 'WH-04', 'Sewing')?.balance === 4);
  }

  await section('Balances including retired');
  {
    const all = await reader.balancesIncludingRetired();
    check('includes the retired warehouse',
      all.some((b) => b.warehouse === 'WH-08' && b.balance === 7));
    check('and still includes the counted ones',
      all.some((b) => b.warehouse === 'WH-02' && b.balance === 11));
    check('each place appears exactly once',
      new Set(all.map((b) => `${b.item}|${b.warehouse}|${b.location}`)).size === all.length);
  }

  await section('One item, every place');
  {
    const found = await reader.itemBalances(DUSTY);
    check('finds every place the item sits', found.length === 3,
      found.map((b) => `${b.warehouse}/${b.location}`).join(', '));
    check('retired included', found.some((b) => b.warehouse === 'WH-08'));

    /*
     * The catalogue's Description joins three cells, and a trailing space in
     * any of them makes a double space. 216 items have one. Matching the raw
     * string would make an item fail to find its own balances.
     */
    const loose = await reader.itemBalances('dusty blush   SQUARE silk');
    check('matches with spacing and case normalised', loose.length === 3,
      `got ${loose.length}`);

    check('an item with no movements has no balances',
      (await reader.itemBalances('Nothing At All')).length === 0);
  }

  await section('One exact place');
  {
    check('returns the balance there',
      await reader.balanceAt(DUSTY, 'WH-02', 'Local') === 11);
    check('zero where there is no row',
      await reader.balanceAt(DUSTY, 'WH-03', '') === 0);
    check('negative where the balance is negative',
      await reader.balanceAt(IVORY, 'WH-04', 'B') === -7);
    check('and matches loosely too',
      await reader.balanceAt('dusty  blush square silk', 'WH-02', 'Local') === 11);
  }

  await section('Warehouses and their locations');
  {
    const places = await reader.warehouses();
    const codes = places.map((p) => p.code);
    check('every configured warehouse is listed',
      ['WH-01', 'WH-02', 'WH-03', 'WH-04', 'WH-05'].every((c) => codes.includes(c)));
    check('sorted by code', eq(codes, [...codes].sort()));

    const wh04 = places.find((p) => p.code === 'WH-04');
    check('configured locations are offered',
      ['B', 'C', 'Sewing'].every((l) => wh04!.locations.includes(l)));
    check('a location a balance actually uses is offered too',
      wh04!.locations.includes('Sewing'));
    check('locations are sorted',
      eq(wh04!.locations, [...wh04!.locations].sort()));
    check('no duplicate location',
      new Set(wh04!.locations).size === wh04!.locations.length);
  }

  await section('Movements');
  {
    const all = await reader.movements();
    check('newest first', Number(all[0].date) > Number(all[all.length - 1].date),
      `${all[0].date} … ${all[all.length - 1].date}`);
    check('a row with no item is not a movement', !all.some((m) => !m.item));
    check('carries the source row number', all.every((m) => m.rowNumber > 1));

    /*
     * A row that records something happening without moving stock.
     *
     * `Cancelled` is the ledger's way of saying an order was raised and then
     * was not fulfilled: the row is history, and both quantities are blank.
     * It is a movement to the ledger and not a movement to the inventory, and
     * the two implementations hold opposite opinions about whether it exists.
     */
    check('a row that moves nothing is still in the ledger',
      all.some((m) => m.kind === 'Cancelled'
        && m.stockIn === 0 && m.stockOut === 0));

    check('filters by item',
      (await reader.movements({ item: DUSTY })).every((m) => m.item === DUSTY));
    check('matches the item loosely',
      (await reader.movements({ item: 'dusty  blush square silk' })).length
      === (await reader.movements({ item: DUSTY })).length);
    check('filters by warehouse',
      (await reader.movements({ warehouse: 'WH-04' })).every((m) => m.warehouse === 'WH-04'));
    check('filters by kind',
      (await reader.movements({ kind: 'Transfer' })).length === 2);
    check('filters by patch',
      (await reader.movements({ patch: 'P-9' })).length === 2);

    /*
     * The ledger holds `#10168`, as Shopify names orders, and somebody
     * looking for it types `10168`. An exact comparison found nothing and the
     * movement looked as though it had never been logged.
     */
    check('finds an order with the hash typed',
      (await reader.movements({ order: '#10168' })).length === 1);
    check('and without it',
      (await reader.movements({ order: '10168' })).length === 1);
    check('and matches the global order column too',
      (await reader.movements({ order: 'G-77' })).length === 1);

    check('honours a limit', (await reader.movements({ limit: 2 })).length === 2);
    check('and caps it at 2000',
      (await reader.movements({ limit: 99999 })).length === all.length);

    const one = all.find((m) => m.patch === 'R.O 004')!;
    check('quantities are numbers', one.stockIn === 20 && one.stockOut === 0);
    check('the date is left as it came, not reformatted',
      typeof one.date === 'number');
  }

  await section('The next Receiving serial');
  {
    const next = await reader.nextReceivingSerial();
    check('one past the highest already used', next === 'R.O 013', next);
    check('zero-padded to the width in use', /^R\.O \d{3}$/.test(next));
  }

  await section('Already posted');
  {
    const byPatch = await reader.alreadyPosted('patch', 'R.O 004', 'Receiving');
    check('finds a prior posting by patch', !!byPatch);
    check('and says who, when and what',
      byPatch?.enteredBy === 'amal' && byPatch?.item === DUSTY
      && !!byPatch?.date && byPatch!.rowNumber > 1);

    check('finds one by national order',
      !!(await reader.alreadyPosted('order', '#10168', 'NEW ORDER')));
    check('and by global order',
      !!(await reader.alreadyPosted('order', 'G-77', 'NEW ORDER')));

    /* The kind is part of the key: the same patch under a different kind is
       a different posting, and refusing it would block legitimate work. */
    check('the same reference under another kind is not a duplicate',
      (await reader.alreadyPosted('patch', 'R.O 004', 'Transfer')) === null);
    check('an unknown reference is null',
      (await reader.alreadyPosted('patch', 'R.O 999', 'Receiving')) === null);
    check('a blank reference is null, never a match',
      (await reader.alreadyPosted('patch', '   ', 'Receiving')) === null);
  }

  await section('What is cached and what must never be');
  if (sheet) {
    await reader.invalidate();
    sheet.reads = {};

    await reader.items();
    await reader.items();
    check('the catalogue is read once and remembered',
      sheet.reads['Creating New Item'] === 1, String(sheet.reads['Creating New Item']));

    await reader.balances();
    const afterFirst = sheet.reads['Scarves Inventory'] ?? 0;
    await reader.balances();
    check('balances are remembered too',
      (sheet.reads['Scarves Inventory'] ?? 0) === afterFirst);

    /*
     * The two that must never be served from a cache. A cached serial is a
     * serial two postings can share; a cached movement list is the one answer
     * that must never be five minutes old, because it is what somebody checks
     * straight after posting.
     */
    const before = sheet.reads['Scarves Inventory'] ?? 0;
    await reader.movements();
    check('movements are never cached',
      (sheet.reads['Scarves Inventory'] ?? 0) > before);

    const beforeSerial = sheet.reads['Scarves Inventory'] ?? 0;
    await reader.nextReceivingSerial();
    await reader.nextReceivingSerial();
    check('nor is the next serial, ever',
      (sheet.reads['Scarves Inventory'] ?? 0) === beforeSerial + 2);

    await section('Forgetting');
    {
      /* Invalidate first: the cache is warm from the clauses above, so a
         read taken before it is cleared counts nothing and the assertion
         would be off by one for a reason that has nothing to do with
         invalidation. */
      await reader.invalidate();
      sheet.reads = {};
      await reader.items();
      await reader.invalidate('items');
      await reader.items();
      check('invalidating a key makes the next read go to the source',
        sheet.reads['Creating New Item'] === 2,
        String(sheet.reads['Creating New Item']));

      await reader.invalidate();
      sheet.reads = {};
      await reader.balances();
      await reader.invalidate();
      await reader.balances();
      check('invalidating everything clears balances as well',
        (sheet.reads['Scarves Inventory'] ?? 0) === 2,
        String(sheet.reads['Scarves Inventory']));

      /* A snapshot older than a confirmed write is stale by definition. */
      await reader.balances();
      sheet.reads = {};
      await reader.invalidateBalancesAfter(new Date(Date.now() + 60_000));
      await reader.balances();
      check('a snapshot older than a write is dropped',
        (sheet.reads['Scarves Inventory'] ?? 0) === 1);

      await reader.balances();
      sheet.reads = {};
      await reader.invalidateBalancesAfter(new Date(Date.now() - 60 * 60_000));
      await reader.balances();
      check('a snapshot newer than a write is kept',
        (sheet.reads['Scarves Inventory'] ?? 0) === 0);
    }
  } else {
    console.log('  --    no source to count reads on; caching clauses skipped');
  }
}

/* ====================================================== the harness === */

/**
 * The contract is satisfiable by more than one class.
 *
 * Asserted structurally as well as behaviourally: every abstract method must
 * be present and callable. A `tsc` pass proves this for a class the compiler
 * can see; this proves it for whatever is actually wired up.
 */
function surface(reader: WarehouseReader) {
  const required = [
    'items', 'codingTables', 'balances', 'balancesIncludingRetired',
    'itemBalances', 'balanceAt', 'warehouses', 'movements',
    'nextReceivingSerial', 'alreadyPosted', 'invalidate',
    'invalidateBalancesAfter',
  ];
  for (const m of required) {
    check(`implements ${m}()`, typeof (reader as any)[m] === 'function');
  }
  check('is a WarehouseReader', reader instanceof WarehouseReader);
}

/**
 * What the container will actually inject.
 *
 * The extraction is only real if the services depend on the contract rather
 * than on the class. That is not something `tsc` can show: a constructor
 * parameter typed `WarehouseReader` and one typed `WarehouseReaderService`
 * both compile, and Nest resolves by the **runtime** type the decorator
 * emitted. So this reads the emitted metadata and asserts the token.
 *
 * Checked without booting the module, because a boot needs credentials and a
 * live Google client, and this question does not.
 *
 * The declared type is read from the **source**, not from
 * `design:paramtypes`. It is tempting to read the emitted metadata, and the
 * first version of this did — but the suite runs under `tsx`, whose esbuild
 * transform does not implement `emitDecoratorMetadata`, so every class came
 * back with no parameter types at all. The production build is `tsc`, which
 * does emit it, and `node dist/main.js` is what runs; reading `dist` instead
 * would assert against whatever was built last rather than what is written
 * now. The source is the thing that cannot be stale, and `tsc --noEmit`
 * passing is what proves the name in it resolves to the real contract.
 */
async function wiring() {
  await section('What the container will inject');

  const dir = join(__dirname, '..', 'src', 'modules', 'warehouse');
  const consumers = [
    'index.ts', 'transactions.service.ts', 'dashboard.service.ts',
    'items.service.ts', 'insights.service.ts', 'reports.service.ts',
    'orders.service.ts', 'qc.service.ts', 'rolls.service.ts',
    'costing.service.ts', 'documents.service.ts', 'approvals.service.ts',
    'sheets/warehouse-queue.service.ts',
  ];

  for (const file of consumers) {
    const src = readFileSync(join(dir, file), 'utf8');
    const asksForContract = /readonly reader: WarehouseReader[,)]/.test(src);
    const asksForClass = /readonly reader: WarehouseReaderService[,)]/.test(src);
    check(`${file} injects the contract`, asksForContract && !asksForClass,
      asksForClass ? 'still asks for WarehouseReaderService' : 'asks for neither');
  }

  /*
   * No consumer may import the implementation. The module itself must, to
   * bind it, and `warehouse-reader.service.ts` is it.
   */
  for (const file of consumers.filter((f) => f !== 'index.ts')) {
    const src = readFileSync(join(dir, file), 'utf8');
    check(`${file} does not import the Sheets class`,
      !src.includes('WarehouseReaderService'));
  }

  /* And the one line that says which implementation answers — real runtime
     metadata, which `@Module()` attaches as a plain object either way. */
  const mod = await import('../src/modules/warehouse/index');
  const providers: any[] = Reflect.getMetadata('providers', mod.WarehouseModule) ?? [];
  const bound = providers.find((p) => p && p.provide === WarehouseReader);
  check('the module binds the contract to an implementation', !!bound);
  check('the Sheets reader is what is injected into the binding',
    Array.isArray(bound?.inject) && bound.inject.includes(WarehouseReaderService));
  check('and the binding is constructed, not instantiated by Nest',
    typeof bound?.useFactory === 'function' && !('useClass' in (bound ?? {})));

  /*
   * The property the default path depends on: with comparison off, the
   * factory does not return a wrapper that forwards to the Sheets reader —
   * it returns **the Sheets reader**. Same object. Asserted by calling the
   * real factory, because "it should be equivalent" is the kind of claim
   * that stops being true quietly.
   */
  const sheetsInstance = new WarehouseReaderService({} as any);
  check('with comparison off the binding IS the Sheets reader, not a wrapper',
    bound.useFactory(sheetsInstance) === sheetsInstance);
}

/* ================================================ the PostgreSQL side === */

/**
 * The same fixture, in the domain tables.
 *
 * Row for row with `TX_ROWS`, with `source_row` carrying the sheet row
 * number each one stands for — which is what the backfill does, and why the
 * rehearsal database holds 35,063 imported movements and no application
 * ones.
 *
 * One row has no equivalent and is **deliberately absent**:
 *
 *   sheet row 8   no item name. Skipped by both implementations.
 *
 * Sheet row 7 -- the `Cancelled` line with both quantities blank -- used to
 * be absent too, because `wh_movements` refused it by CHECK and the backfill
 * skipped it as `NO_QUANTITY`. Migration 0071 narrowed that CHECK so history
 * may hold a row that moves nothing while the application still may not
 * write one, and the backfill imports it. It is here now, and the clause it
 * failed is a clause it passes.
 *
 * Warehouses and locations are not seeded here: `0052` already seeds the five
 * live places, the seven retired ones and the locations, which is exactly
 * what `WAREHOUSES` and `WAREHOUSE_LOCATIONS` hold on the Sheets side. Using
 * the migration's own seed rather than a copy of it is the point.
 */
async function seedPg() {
  await query(`DELETE FROM wh_movements`);
  await query(`SELECT wh_rebuild_balances()`);
  await query(`DELETE FROM cat_items WHERE name IN ($1, $2)`, [DUSTY, IVORY]);

  /*
   * Materials and categories are NOT created here, and that is a fix rather
   * than an omission.
   *
   * This used to delete `Silk`, `Bamboo`, `Square Silk Scarf` and
   * `Printed Bamboo` and insert its own. Three of those four are seeded by
   * migration 0057, and `cat_sku_counters` has a foreign key to
   * `cat_categories (sku_code)` — so on a database that had just been
   * migrated, the delete failed against the counter seeded beside the
   * category, and the suite could not run. It passed only on a database
   * where some earlier run had already removed them, which meant the
   * evidence depended on the state left by the run before it.
   *
   * So it ENSURES rather than replaces: each row is inserted only if it is
   * not already there, and none is ever deleted. That holds both ways round
   * — on a freshly migrated database the migration's own rows are found and
   * used, and on a shared scratch database where another suite has cleared
   * them, they come back. Nothing here depends on what ran before it.
   */
  await query(
    `INSERT INTO cat_materials (code, name)
     SELECT v.code, v.name FROM (VALUES (3,'Silk'), (2,'Bamboo')) AS v(code,name)
      WHERE NOT EXISTS (SELECT 1 FROM cat_materials m WHERE m.name = v.name)`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT m.id, v.name, v.sku FROM (VALUES
              ('Square Silk Scarf','320','Silk'),
              ('Scarf','210','Bamboo')) AS v(name,sku,material)
       JOIN cat_materials m ON m.name = v.material
      WHERE NOT EXISTS (
        SELECT 1 FROM cat_categories c
         WHERE c.name = v.name AND c.material_id = m.id)`);

  /*
   * `legacy_item_code` is populated here because the mechanism that reads it
   * is what this suite tests. That only 7 of 207 live items carry one in the
   * rehearsal database is a DATA gap, reported separately -- faking it away
   * in the fixture would hide a code path that works.
   */
  /*
   * The colour, kind and group the Sheet typed, kept by migration 0071.
   *
   * Set here because they are what `items()` now answers with. Before 0071
   * PostgreSQL had nowhere to put them, so it returned the category for
   * `kind` and `group` and an empty string for `color` -- three of the
   * twelve declared differences, all of them closed by the columns rather
   * than by changing what the screens expect.
   */
  const item = async (
    name: string, category: string, code: string,
    colour: string, kind: string, group: string,
  ) => query(
    `INSERT INTO cat_items
       (name, material_id, category_id, legacy_item_code, sku,
        sheet_color, sheet_kind, sheet_group)
     SELECT $1, c.material_id, c.id, $2, $3, $5, $6, $7
       FROM cat_categories c WHERE c.name = $4`,
    [name, code, `WLS-${code.slice(0, 6)}`, category, colour, kind, group]);

  await item(DUSTY, 'Square Silk Scarf', '100200300',
    'Dusty Blush', 'Square', 'Square Silk');
  /* `Scarf` is the seeded Bamboo category. Nothing asserts an item's
     category name any more — `kind` and `group` come from the columns 0071
     added — so the seeded one serves, and nothing has to be created. */
  await item(IVORY, 'Scarf', '110210310',
    'Ivory', 'Printed', 'Printed Bamboo');

  /*
   * The Keys tab, so `codingTables()` has something to answer with.
   *
   * The same three maps the Sheets fixture builds, with the same codes, so
   * the two implementations are compared on identical input rather than on
   * whatever each happened to be given. The half-rows the Sheets fixture
   * carries -- a name with no code, a code with no name -- are deliberately
   * absent: `cat_coding_keys` refuses them by CHECK, which is the same
   * outcome reached one layer lower down, and the clauses that assert their
   * absence hold for both readers.
   */
  await query(`DELETE FROM cat_coding_keys`);
  await query(
    `INSERT INTO cat_coding_keys (coding_table, name, code) VALUES
       ('color','Dusty Blush','100'), ('color','Ivory','110'),
       ('kind','Square','200'),       ('kind','Printed','210'),
       ('material','Silk','300'),     ('material','Bamboo','310')`);

  const move = async (
    day: string, name: string, qtyIn: number, qtyOut: number,
    wh: string, loc: string, kind: string, by: string,
    national: string, global: string, patch: string, sourceRow: number,
  ) => query(
    `INSERT INTO wh_movements
       (business_date, item_id, warehouse_id, location_id, kind,
        qty_in, qty_out, national_order, global_order, patch,
        entered_by_name, source_spreadsheet_id, source_tab, source_row)
     SELECT $1::date, i.id, w.id, l.id, $6, $4, $5,
            NULLIF($7,''), NULLIF($8,''), NULLIF($9,''), $10,
            'contract-fixture', 'Scarves Inventory', $11
       FROM cat_items i, wh_warehouses w
       LEFT JOIN wh_locations l ON l.warehouse_id = w.id AND l.name = $3
      WHERE i.name = $2 AND w.code = $12`,
    /* null, not a sentinel: `l.name = NULL` matches nothing, which is
       exactly "this movement has no location". A NUL byte would be a
       sentinel, and PostgreSQL refuses those in text. */
    [day, name, loc || null, qtyIn, qtyOut, kind, national, global, patch,
      by, sourceRow, wh]);

  /* Dates ascend with the sheet's serials, so "newest first" means the same
     thing on both sides without either depending on the other's clock. */
  await move('2026-11-01', DUSTY, 20, 0, 'WH-02', 'Local', 'Receiving', 'amal', '', '', 'R.O 004', 2);
  await move('2026-11-02', DUSTY, 0, 5, 'WH-02', 'Local', 'NEW ORDER', 'amal', '#10168', '', '', 3);
  await move('2026-11-03', DUSTY, 7, 0, 'WH-08', '', 'Open Balance', 'moataz', '', '', '', 4);
  await move('2026-11-04', IVORY, 2, 0, 'WH-04', 'B', 'Receiving', 'amal', '', '', '', 5);
  await move('2026-11-05', IVORY, 0, 9, 'WH-04', 'B', 'NEW ORDER', 'amal', '', 'G-77', '', 6);
  /* Sheet row 7: moves nothing, and is history all the same. */
  await move('2026-11-06', DUSTY, 0, 0, 'WH-02', 'Local', 'Cancelled', 'amal', '#10169', '', '', 7);
  await move('2026-11-08', DUSTY, 0, 4, 'WH-02', 'Local', 'Transfer', 'moataz', '', '', 'P-9', 9);
  await move('2026-11-09', DUSTY, 4, 0, 'WH-04', 'Sewing', 'Transfer', 'moataz', '', '', 'P-9', 10);
  await move('2026-11-10', IVORY, 6, 0, 'WH-01', '', 'Receiving', 'amal', '', '', 'R.O 012', 11);

  await query(`SELECT wh_rebuild_balances()`);

  /* The counter the Sheets implementation derives by scanning: highest in
     use is R.O 012, so the next is R.O 013. `seed-serials.ts` is what keeps
     these in step against real data. */
  await query(
    `UPDATE wh_serials SET next_value = 13, pad_width = 3 WHERE scope = 'receiving'`);
}

async function clearPg() {
  await query(`DELETE FROM wh_movements WHERE source_spreadsheet_id = 'contract-fixture'`);
  await query(`SELECT wh_rebuild_balances()`);
  await query(`DELETE FROM cat_items WHERE name IN ($1, $2)`, [DUSTY, IVORY]);
  /* The fixture's own rows and nothing else. Materials and categories are
     the migration's, not this suite's, and removing them is what left the
     next run with a database unlike a freshly migrated one. */
  await query(`DELETE FROM cat_coding_keys`);
  await query(`UPDATE wh_serials SET next_value = 1 WHERE scope = 'receiving'`);
}

/**
 * Every clause PostgreSQL is declared unable to satisfy, with its reason.
 *
 * There was one of these for each of step 2b's four findings, plus the
 * coding tables and the ledger's zero-quantity rows -- twelve clauses over
 * seven causes. Eleven are gone. They were closed by **keeping the
 * information**, not by agreeing the screens could do without it: migration
 * 0071 gave the Sheet's colour, kind and group somewhere to live, gave the
 * Keys tab a table, and narrowed the ledger CHECK so history may hold a row
 * that moves nothing.
 *
 * One remains, and it is a difference of representation rather than of
 * substance -- see below.
 */
/**
 * What the **Sheets** implementation cannot satisfy.
 *
 * Only one, and it is the whole of the canonical-SKU transition: the Items
 * tab never had a SKU column, so while the Sheet is authoritative there is
 * nothing canonical to return. Consumers read `sku || code` for this
 * release and not afterwards.
 */
const SHEETS_GAPS = new Map<string, string>([
  ['and the canonical SKU',
    'The Items tab has no SKU column and never had one. Filling it with the '
    + 'retired item code would be exactly the substitution the transition '
    + 'exists to stop, so it answers empty and consumers fall back to '
    + '`code` for one release. See ITEM_CODE_TRANSITION.md.'],
]);

const PG_GAPS = new Map<string, string>([
  /*
   * The last one, and it is about how a day is written rather than which day
   * it is.
   *
   * `business_date` is a date and the sheet's cell is not: a serial number
   * where somebody picked a date, a string where somebody typed `Jan 2023`.
   * The contract types this field `unknown` precisely because the sheet
   * already returns two shapes, so neither answer breaks a consumer.
   *
   * It is kept as a difference rather than closed by returning the serial,
   * because a Google Sheets day-count is an artefact of the thing being
   * migrated away from and carrying it forward would be the one place this
   * work preserved a format instead of a fact. The fact is preserved both
   * ways: 0071 stores the original cell in `source_date_raw`, the reader
   * falls back to it when the cell never parsed, and `comparison.ts`
   * classifies this field by calendar day -- so a genuinely wrong date is a
   * MISMATCH and only the spelling is forgiven.
   */
  ['the date is left as it came, not reformatted',
    'business_date is a date; the sheet returns its raw cell. A difference '
    + 'of representation, not of substance: the original cell is kept in '
    + 'source_date_raw, and comparison mode accepts this field only while '
    + 'both sides mean the same calendar day.'],
]);

/** The clauses that are about PostgreSQL specifically. */
async function postgresOnly(reader: WarehousePgReader) {
  await section('PostgreSQL specifics');

  /*
   * codingTables() answers now, and still refuses when it has nothing.
   *
   * It used to refuse outright, because an empty colour map does not read as
   * "unknown" to the create-item screen -- it reads as "every colour is
   * new", which is the one distinction that screen exists to draw. 0071 gave
   * it `cat_coding_keys` and the refusal became the wrong answer.
   *
   * The refusal is kept for the case that actually still warrants it: an
   * empty table. That is the original failure wearing a new hat -- the same
   * empty maps, the same wrong conclusion, but reached silently because
   * somebody skipped the catalogue mapping step. Asserted by emptying the
   * table rather than by reading the code, and put back afterwards so the
   * clauses after this one see the fixture they expect.
   */
  const saved = await query<any>(
    `SELECT coding_table, name, code FROM cat_coding_keys`);
  await query(`DELETE FROM cat_coding_keys`);
  let threw: any = null;
  try { await reader.codingTables(); } catch (e) { threw = e; }
  only('codingTables refuses when it has no coding keys to answer with',
    threw instanceof WarehouseReadNotModelled);
  const message = String(threw?.message ?? '');
  only('and the refusal names the table and the step that fills it',
    message.includes('cat_coding_keys') && message.includes('map-sheet-items'),
    message.slice(0, 80));

  for (const k of saved) {
    await query(
      `INSERT INTO cat_coding_keys (coding_table, name, code) VALUES ($1,$2,$3)`,
      [k.coding_table, k.name, k.code]);
  }
  const back = await reader.codingTables();
  only('and answers again once they are there',
    back.colors['Dusty Blush'] === '100' && back.kinds['Square'] === '200',
    `${back.colors['Dusty Blush']} / ${back.kinds['Square']}`);

  /*
   * The serial read must not allocate. This is the clause the whole method
   * was flagged for: a reader that consumes a number from the series would
   * leave a gap in the register for every serial a screen showed and nobody
   * used.
   */
  await section('Reading a serial is not allocating one');
  const before = await one<any>(
    `SELECT next_value FROM wh_serials WHERE scope = 'receiving'`);
  const first = await reader.nextReceivingSerial();
  const second = await reader.nextReceivingSerial();
  const after = await one<any>(
    `SELECT next_value FROM wh_serials WHERE scope = 'receiving'`);
  only('two reads return the same serial', first === second, `${first} / ${second}`);
  only('and the counter is untouched',
    String(before!.next_value) === String(after!.next_value),
    `${before!.next_value} → ${after!.next_value}`);
  only('which is the number the Sheets implementation derives', first === 'R.O 013', first);

  /*
   * The two cache methods are part of the contract because every write path
   * calls them. A no-op has to be a harmless no-op, not a method that throws
   * the first time a write path reaches it.
   */
  await section('Nothing to forget');
  const cacheRows = async () =>
    Number((await one<any>(`SELECT COUNT(*)::int n FROM wh_cache`))!.n);
  const cacheBefore = await cacheRows();
  const beforeInvalidate = await reader.balances();
  await reader.invalidate();
  await reader.invalidate('balances', 'items');
  await reader.invalidateBalancesAfter(new Date());
  const afterInvalidate = await reader.balances();
  only('invalidating is harmless and changes no answer',
    eq(beforeInvalidate, afterInvalidate));
  /* Counted rather than asserted empty: the Sheets run above leaves its own
     rows behind, and this is about what PostgreSQL adds, which is nothing. */
  only('and it neither writes nor clears a cache row',
    await cacheRows() === cacheBefore);

  /* A movement the application wrote has no sheet row to name. */
  await section('A movement with no source row');
  await query(
    `INSERT INTO wh_movements (business_date, item_id, warehouse_id, kind,
                               qty_in, entered_by_name)
     SELECT '2026-11-11'::date, i.id, w.id, 'Receiving', 1, 'app'
       FROM cat_items i, wh_warehouses w
      WHERE i.name = $1 AND w.code = 'WH-01'`, [IVORY]);
  const appWritten = (await reader.movements({ limit: 1 }))[0];
  only('an application-written movement reports row number 0',
    appWritten.rowNumber === 0, String(appWritten.rowNumber));
  only('and is otherwise a complete movement',
    appWritten.item === IVORY && appWritten.stockIn === 1);
  await query(`DELETE FROM wh_movements WHERE entered_by_name = 'app'`);
  await query(`SELECT wh_rebuild_balances()`);
}

async function main() {
  await query(`DELETE FROM wh_cache`);

  const sheet = new FakeSheet();
  /* The two lines in this file that name an implementation. */
  const sheets = new WarehouseReaderService(sheet as any);
  const postgres = new WarehousePgReader();

  await section('The contract surface');
  surface(sheets);
  surface(postgres);

  impl = 'Sheets';
  gaps = SHEETS_GAPS;
  await contract('Google Sheets — the authoritative implementation', sheets, sheet);

  await wiring();

  /*
   * The same assertions, against the other implementation. Not a copy of
   * them: the same function, called twice. That is what makes the step 2c
   * comparison a measurement rather than an opinion.
   */
  await seedPg();
  impl = 'PostgreSQL';
  gaps = PG_GAPS;
  await contract('PostgreSQL — not wired to anything', postgres, null);
  gaps = new Map();
  await postgresOnly(postgres);
  await clearPg();

  await query(`DELETE FROM wh_cache`);

  if (differences.length) {
    /* Grouped by cause: six clauses sharing one reason is one finding, and
       printing the reason six times buries it. */
    const byReason = new Map<string, Array<{ impl: string; clause: string }>>();
    for (const d of differences) {
      const key = `${d.impl}\u0000${d.why}`;
      (byReason.get(key) ?? byReason.set(key, []).get(key)!)
        .push({ impl: d.impl, clause: d.clause });
    }
    console.log(`\n${differences.length} declared differences, `
      + `${byReason.size} causes:\n`);
    let n = 0;
    for (const [key, clauses] of byReason) {
      const [implName, why] = key.split('\u0000');
      console.log(`  ${++n}. ${implName} — ${clauses.length} clause`
        + `${clauses.length === 1 ? '' : 's'}`);
      for (const c of clauses) console.log(`       · ${c.clause}`);
      console.log(`     ${why}\n`);
    }
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`
    + `, ${differences.length} declared differences`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
