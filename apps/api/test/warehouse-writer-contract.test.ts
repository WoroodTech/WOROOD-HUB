/**
 * The Warehouse **write** contract, proven against both implementations.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-writer-contract.test.ts
 *
 * The sibling of `warehouse-reader-contract.test.ts`, and here for the same
 * reason. Step 1 proved the two readers answer alike. Nothing yet proved
 * that the two *writers* do, and they did not: `PostResult` was declared
 * beside one of them, so the Sheets path could return a result with no
 * `rows` field on its duplicate branch and nothing objected. The frontend
 * would have found that out.
 *
 * So the operations are run through **both** implementations with the same
 * input, and the answers are compared. What is asserted is the contract —
 * the response shape, the idempotency, which inputs are refused — and never
 * the storage, because the storage is the thing that is supposed to differ.
 *
 * The Sheets side gets stubs for the reader and the queue, as
 * `warehouse-sheets-post.test.ts` does; the PostgreSQL side gets a real
 * catalogue and a real ledger. That asymmetry is deliberate. A suite that
 * gave both sides the same fake would be comparing two fakes.
 *
 * **No Google call is made and no spreadsheet is read.**
 */
import { randomUUID } from 'node:crypto';
import { WarehouseTransactionsService } from '../src/modules/warehouse/transactions.service';
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import type {
  WarehouseTxWriter, PostInput, PostResult,
} from '../src/modules/warehouse/write/warehouse-writers';
import { Principal } from '../src/common/auth';
import { query, one, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];

/** Which implementation the current clause is running against. */
let impl = '';

/**
 * Clauses an implementation is declared unable to satisfy.
 *
 * Empty, and that is the claim: after this file there is no known difference
 * between how the two writers answer. A declared gap that starts passing
 * fails the suite, exactly as on the read side, so this cannot quietly
 * refill.
 */
const GAPS: Record<string, Map<string, string>> = {
  'Google Sheets': new Map(),
  PostgreSQL: new Map(),
};
const differences: Array<{ impl: string; clause: string; why: string }> = [];

function check(name: string, cond: boolean, detail = '') {
  const why = GAPS[impl]?.get(name);
  if (why) {
    if (cond) {
      fail++;
      failures.push(`${impl} — ${name} — declared a gap, but it PASSED`);
      console.log(`  STALE ${name}`);
    } else {
      differences.push({ impl, clause: name, why });
      console.log(`  diff  ${name} ${detail}`);
    }
    return;
  }
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else {
    fail++;
    failures.push(`${impl} — ${name} ${detail}`);
    console.log(`  FAIL  ${name} ${detail}`);
  }
}

const eq = (name: string, a: any, b: any) =>
  check(name, JSON.stringify(a) === JSON.stringify(b),
    `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const section = (t: string) => console.log(`\n${t}`);

/* ================================================= the Sheets side ===== */

const SCARF = 'Contract Scarf Silk';
const actor = { id: null, email: 'amal@test', fullName: 'Amal' } as unknown as Principal;

/** The reader, answering enough for `post()` and nothing more. */
class StubReader {
  invalidated = 0;
  balances: Record<string, number> = {};
  async items() {
    return [{ sku: '', code: '', name: SCARF, group: '', color: '', kind: '', material: '' }];
  }
  async codingTables() { return { colors: {}, kinds: {}, materials: {} }; }
  async balances() { return []; }
  async balancesIncludingRetired() { return []; }
  async itemBalances() { return []; }
  async balanceAt(item: string, warehouse: string, location: string) {
    return this.balances[`${item}|${warehouse}|${location}`] ?? 0;
  }
  async warehouses() { return []; }
  async movements() { return []; }
  async nextReceivingSerial() { return 'R.O 007'; }
  async alreadyPosted() { return null; }
  async invalidate() { this.invalidated++; }
  async invalidateBalancesAfter() { /* unused by post() */ }
}

/** The queue, writing real `wh_sheet_events` because `post()` reads them back. */
class StubQueue {
  async enqueue(kind: string, row: any[]) { return this.insert(kind, [row]); }
  async enqueueRows(kind: string, rows: any[][]) { return this.insert(kind, rows); }
  private async insert(kind: string, rows: any[][]) {
    const r = await one<any>(
      `INSERT INTO wh_sheet_events (kind, payload, status)
       VALUES ($1, $2::jsonb, 'PENDING') RETURNING id`,
      [kind, JSON.stringify({ rows })]);
    return r!.id as string;
  }
}

class StubAudit { async write(_: any) { /* recorded elsewhere */ } }

/* ================================================= the fixture ========= */

/** The catalogue row the PostgreSQL writer resolves `SCARF` through. */
async function seedPg() {
  await query(`DELETE FROM wh_movements`);
  await query(`SELECT wh_rebuild_balances()`);
  await query(`DELETE FROM cat_items WHERE name = $1`, [SCARF]);
  await query(
    `INSERT INTO cat_materials (code, name)
     SELECT 3,'Silk'
      WHERE NOT EXISTS (SELECT 1 FROM cat_materials WHERE name='Silk')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT m.id,'Square Silk Scarf','320' FROM cat_materials m
      WHERE m.name='Silk'
        AND NOT EXISTS (SELECT 1 FROM cat_categories c
                         WHERE c.name='Square Silk Scarf' AND c.material_id=m.id)`);
  await query(
    `INSERT INTO cat_items (name, material_id, category_id, sku, legacy_item_name)
     SELECT $1, c.material_id, c.id, 'WLS-320900', $1
       FROM cat_categories c WHERE c.name='Square Silk Scarf'`, [SCARF]);

  /* Stock to move out of, so a NEW_ORDER is not refused for want of it. */
  await query(
    `INSERT INTO wh_movements (business_date, item_id, warehouse_id, location_id,
                               kind, qty_in, qty_out, source_spreadsheet_id,
                               source_tab, source_row)
     SELECT '2026-01-01'::date, i.id, w.id, l.id, 'Open Balance', 500, 0,
            'writer-contract', 'Scarves Inventory', 1
       FROM cat_items i, wh_warehouses w
       LEFT JOIN wh_locations l ON l.warehouse_id = w.id AND l.name = 'Local'
      WHERE i.name = $1 AND w.code = 'WH-02'`, [SCARF]);
  await query(`SELECT wh_rebuild_balances()`);
}

async function clearPg() {
  await query(`DELETE FROM wh_movements WHERE source_spreadsheet_id = 'writer-contract'`);
  await query(`DELETE FROM wh_movements WHERE item_id IN
                 (SELECT id FROM cat_items WHERE name = $1)`, [SCARF]);
  await query(`SELECT wh_rebuild_balances()`);
  await query(`DELETE FROM wh_operations WHERE op_id LIKE 'writer-contract:%'`);
  await query(`DELETE FROM wh_sheet_events WHERE payload->>'opId' LIKE 'writer-contract:%'`);
  await query(`DELETE FROM cat_items WHERE name = $1`, [SCARF]);
}

/* ================================================= the clauses ========= */

/**
 * Everything both writers must do, run against whichever is passed in.
 *
 * Written against the `WarehouseTxWriter` type and never against a concrete
 * class, which is what makes "the same assertions" true rather than
 * approximately true.
 */
async function contract(title: string, writer: WarehouseTxWriter) {
  console.log(`\n${'='.repeat(70)}\n${title}\n${'='.repeat(70)}`);

  const op = (what: string) => `writer-contract:${what}:${randomUUID()}`;

  await section('A movement out of stock');
  {
    const r: PostResult = await writer.post(actor, {
      type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 5 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '10168',
      opId: op('order'),
    } as PostInput, false);

    /* The whole shape, not a field at a time: a key appearing on one side
       only is exactly the break this suite exists to catch. */
    eq('the response has the contract keys and no others',
      Object.keys(r).sort(), ['alreadyPosted', 'events', 'ok', 'rows']);
    eq('ok is true', r.ok, true);
    eq('it is not a duplicate', r.alreadyPosted, false);
    eq('one line is one row', r.rows, 1);
    check('and it names what it produced', Array.isArray(r.events) && r.events.length > 0,
      JSON.stringify(r.events));
  }

  await section('A transfer is two rows, one out and one in');
  {
    const r = await writer.post(actor, {
      type: 'TRANSFER', lines: [{ item: SCARF, quantity: 12 }],
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'Sewing', patch: 'P-9',
      opId: op('transfer'),
    } as PostInput, false);
    eq('two rows for one line', r.rows, 2);
    eq('still not a duplicate', r.alreadyPosted, false);
  }

  await section('The same operation posted twice posts once');
  {
    /*
     * A TRANSFER on purpose, not a simple order.
     *
     * A transfer is two ledger rows carried by ONE queue event, so `rows`
     * and `events.length` disagree — which is the only way this clause can
     * tell a real row count from a count of events. With a one-line order
     * the two numbers are both 1 and a wrong implementation passes.
     */
    const id = op('retry');
    const dto = {
      type: 'TRANSFER', lines: [{ item: SCARF, quantity: 3 }],
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'Sewing', patch: 'P-11',
      opId: id,
    } as PostInput;

    const first = await writer.post(actor, dto, false);
    const second = await writer.post(actor, dto, false);

    eq('the first press goes in', first.alreadyPosted, false);
    eq('and it is two rows, not two lines', first.rows, 2);
    /*
     * `events.length` is deliberately NOT asserted here.
     *
     * The two sides count different things and are documented as doing so:
     * on the Sheets path an event is a queued write, and a transfer's two
     * legs ride in one of them; on the PostgreSQL path an event IS a ledger
     * row, so a transfer names two. Pinning the number would be asserting
     * the storage, which is the one thing these two are supposed to differ
     * about. What is contractual is that the ids are real and that a retry
     * hands back the same ones — both asserted below.
     */
    eq('the second says so rather than refusing', second.alreadyPosted, true);
    /*
     * `rows` has to mean the same on the retry as on the first press.
     * It did not: the Sheets path returned no `rows` at all here, and the
     * PostgreSQL path returned the stored count. One of them was going to
     * surprise the screen that reads it.
     */
    eq('and reports the same row count the first press did',
      second.rows, first.rows);
    eq('it is still the contract shape',
      Object.keys(second).sort(), ['alreadyPosted', 'events', 'ok', 'rows']);
    /*
     * The retry hands back the ORIGINAL ids, not a fresh set. This is what
     * makes a timed-out request safe to repeat: the caller gets the same
     * answer it would have got, and nothing new exists.
     */
    eq('the retry names the same ids the first press did',
      [...second.events].sort(), [...first.events].sort());
  }

  await section('What both refuse');
  {
    const refuses = async (name: string, dto: any) => {
      let threw: any = null;
      try { await writer.post(actor, dto as PostInput, false); } catch (e) { threw = e; }
      check(name, threw !== null, 'it was accepted');
      return threw;
    };

    await refuses('a kind of movement that does not exist',
      { type: 'NOT_A_KIND', lines: [{ item: SCARF, quantity: 1 }], warehouse: 'WH-02' });
    await refuses('a posting with no lines',
      { type: 'NEW_ORDER', lines: [], warehouse: 'WH-02', location: 'Local' });
    await refuses('a quantity of zero',
      { type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 0 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '1' });
    await refuses('a negative quantity',
      { type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: -4 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '2' });
    await refuses('a warehouse that is not one',
      { type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-99', location: 'Local', nationalOrder: '3' });
    await refuses('a transfer with nowhere to go',
      { type: 'TRANSFER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local', patch: 'P-1' });
  }
}

/* ===================================================== the run ========= */

async function main() {
  await seedPg();

  const reader = new StubReader();
  /* The same opening stock the PostgreSQL fixture has, so neither side is
     refused for want of something to move and both answer the same clause. */
  reader.balances[`${SCARF}|WH-02|Local`] = 500;
  const sheets = new WarehouseTransactionsService(
    reader as any, new StubQueue() as any, new StubAudit() as any);
  const postgres = new WarehousePgLedgerWriter();

  impl = 'Google Sheets';
  await contract('Google Sheets — the authoritative implementation today', sheets);

  impl = 'PostgreSQL';
  await contract('PostgreSQL — not yet authoritative', postgres);

  /* The binding is a decision, and it is asserted rather than assumed. */
  impl = '';
  section('Where a posting lands is decided in one place');
  {
    const src = (await import('node:fs')).readFileSync(
      'src/modules/warehouse/index.ts', 'utf8');
    check('the module binds the write contract',
      src.includes('provide: WarehouseTxWriter'));
    check('and the controller posts through the contract, not the Sheets class',
      src.includes('this.txWriter.post(') && !src.includes('this.txs.post('));

    for (const f of ['qc.service.ts', 'rolls.service.ts']) {
      const s = (await import('node:fs')).readFileSync(
        `src/modules/warehouse/${f}`, 'utf8');
      check(`${f} posts through the contract too`,
        s.includes('WarehouseTxWriter')
        && !s.includes('WarehouseTransactionsService'));
    }

    const { config } = await import('../src/common/config');
    check('and the default is unchanged — writes still go to the Sheet',
      config.warehouseWrites.target === 'sheets', config.warehouseWrites.target);
  }

  await clearPg();

  if (differences.length) {
    console.log(`\n${differences.length} declared differences:\n`);
    for (const d of differences) console.log(`  ${d.impl} · ${d.clause}\n    ${d.why}`);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`
    + (differences.length ? `, ${differences.length} declared differences` : ''));
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  ${f}`);
  }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
