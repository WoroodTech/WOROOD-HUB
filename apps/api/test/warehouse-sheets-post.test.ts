/**
 * The Google Sheets posting path, still behaving exactly as it did.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-sheets-post.test.ts
 *
 * Step 2d moved `cleanLines`, `assertPlaces`, `assertReferences`,
 * `directionOf` and `normalise` out of `WarehouseTransactionsService` into
 * `write/posting-rules.ts` so both writers share one definition. The move was
 * verbatim and `tsc` was happy, but neither of those is evidence: this path
 * is what the Warehouse actually posts through today, and it had no direct
 * test at all.
 *
 * So this is a **regression suite for the live path**, written against the
 * service as the controller calls it. It is not a test of PostgreSQL.
 *
 * The sheet, the queue and the catalogue are all stubbed, so **nothing is
 * written to Google** and the rules are exercised against known data rather
 * than against whatever a Test Sheet holds today.
 *
 * The last section is the one that matters most after a refactor that
 * introduced a second writer: it proves the Sheets path still touches *only*
 * the queue — no movement, no balance, no serial taken.
 */
import { WarehouseTransactionsService } from '../src/modules/warehouse/transactions.service';
import { PostInput } from '../src/modules/warehouse/write/posting-rules';
import { WarehouseReader } from '../src/modules/warehouse/read/warehouse-reader';
import { Principal } from '../src/common/auth';
import { TX } from '../src/modules/warehouse/sheets/tabs';
import { query, one, closeDb } from '../src/common/db';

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

async function refuses(name: string, fn: () => Promise<unknown>, like: RegExp) {
  try { await fn(); check(name, false, 'it was allowed'); }
  catch (e: any) { check(name, like.test(String(e?.message ?? e)), String(e?.message ?? e)); }
}

const SCARF = 'Dusty  Blush Square Silk';
const CAP = 'Ivory Printed Bamboo';

/* ========================================================== stubs ==== */

/** A reader with a known catalogue and known balances. Counts its calls. */
class StubReader extends WarehouseReader {
  serialHandedOut = 0;
  invalidated = 0;
  priorPosting: any = null;
  balances: Record<string, number> = {};

  async items() {
    return [SCARF, CAP].map((name) => ({
      code: '', name, group: '', color: '', kind: '', material: '',
    }));
  }
  async codingTables() { return { colors: {}, kinds: {}, materials: {} }; }
  async balances_() { return []; }
  async balances() { return []; }
  async balancesIncludingRetired() { return []; }
  async itemBalances() { return []; }
  async balanceAt(item: string, warehouse: string, location: string) {
    return this.balances[`${item}|${warehouse}|${location}`] ?? 0;
  }
  async warehouses() { return []; }
  async movements() { return []; }
  async nextReceivingSerial() {
    this.serialHandedOut++;
    return 'R.O 007';
  }
  async alreadyPosted() { return this.priorPosting; }
  async invalidate() { this.invalidated++; }
  async invalidateBalancesAfter() { /* not used by post() */ }
}

/** The queue, recording what it was asked to write rather than writing it. */
class StubQueue {
  single: any[][] = [];
  batched: any[][][] = [];
  private n = 0;

  async enqueue(kind: string, row: any[]) {
    this.single.push(row);
    return await this.insertEvent(kind, [row]);
  }
  async enqueueRows(kind: string, rows: any[][]) {
    this.batched.push(rows);
    return await this.insertEvent(kind, rows);
  }
  /** A real `wh_sheet_events` row, because `post()` reads and stamps it. */
  private async insertEvent(kind: string, rows: any[][]) {
    this.n++;
    const r = await one<any>(
      `INSERT INTO wh_sheet_events (kind, payload, status)
       VALUES ($1, $2::jsonb, 'PENDING') RETURNING id`,
      [kind, JSON.stringify({ rows })]);
    return r!.id as string;
  }
  get rowsWritten() {
    return this.single.length + this.batched.reduce((n, b) => n + b.length, 0);
  }
}

class StubAudit {
  written: any[] = [];
  async write(entry: any) { this.written.push(entry); }
}

const actor = { id: null, email: 'amal@test', fullName: 'Amal' } as unknown as Principal;

let reader: StubReader;
let queue: StubQueue;
let audit: StubAudit;
let svc: WarehouseTransactionsService;

function build() {
  reader = new StubReader();
  queue = new StubQueue();
  audit = new StubAudit();
  svc = new WarehouseTransactionsService(reader as any, queue as any, audit as any);
}

const post = (dto: PostInput, canManage = false) => svc.post(actor, dto, canManage);

/** Everything in PostgreSQL that the Sheets path must never touch. */
async function domainSnapshot() {
  const n = async (t: string) =>
    Number((await one<any>(`SELECT count(*)::int n FROM ${t}`))!.n);
  return {
    movements: await n('wh_movements'),
    balances: await n('wh_balances'),
    operations: await n('wh_operations'),
    items: await n('cat_items'),
    serials: (await query<any>(
      `SELECT scope, next_value FROM wh_serials ORDER BY scope`))
      .map((r) => `${r.scope}=${r.next_value}`).join(','),
  };
}

async function main() {
  await query(`DELETE FROM wh_sheet_events`);

  /* ================================================ the shaped rows == */
  await section('A posting still becomes the rows it always did');
  {
    build();
    reader.balances[`${SCARF}|WH-02|Local`] = 50;
    const r = await post({
      type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 5 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '10168',
    });

    eq('the response contract is unchanged',
      Object.keys(r).sort(), ['alreadyPosted', 'events', 'ok', 'rows']);
    eq('ok', r.ok, true);
    eq('not already posted', r.alreadyPosted, false);
    eq('one row', r.rows, 1);
    eq('one queued event', r.events.length, 1);

    const row = queue.single[0];
    eq('the item goes in as the catalogue spells it', row[TX.itemName], SCARF);
    eq('the order carries its hash', row[TX.nationalOrder], '#10168');
    eq('stock out, not in', [row[TX.stockIn], row[TX.stockOut]], ['', 5]);
    eq('the place', [row[TX.warehouse], row[TX.location]], ['WH-02', 'Local']);
    eq('the kind is the ledger\'s word', row[TX.kind], 'NEW ORDER');
    eq('and who posted it', row[TX.enteredBy], 'Amal');
    check('column N is left for the sheet\'s own formula', row[13] === '');
    eq('the cache was cleared so the next read is fresh', reader.invalidated, 1);
    eq('and an audit row was written', audit.written.length, 1);
  }

  await section('A transfer is still two rows in one batched event');
  {
    build();
    reader.balances[`${SCARF}|WH-02|Local`] = 50;
    const r = await post({
      type: 'TRANSFER', lines: [{ item: SCARF, quantity: 12 }],
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'Sewing', patch: 'P-9',
    });
    eq('two rows', r.rows, 2);
    eq('written as one batch, not two events', queue.batched.length, 1);
    eq('and only one event id comes back', r.events.length, 1);

    const [outRow, inRow] = queue.batched[0];
    eq('out of the source', [outRow[TX.warehouse], outRow[TX.stockOut]], ['WH-02', 12]);
    eq('into the destination', [inRow[TX.warehouse], inRow[TX.stockIn]], ['WH-04', 12]);
  }

  /* ============================================= the server's serial == */
  await section('A supplier Receiving still gets its serial from the server');
  {
    build();
    const r = await post({
      type: 'RECEIVING', lines: [{ item: SCARF, quantity: 40 }],
      warehouse: 'WH-04', location: 'B', patch: 'typed-by-hand',
    });

    eq('the serial was asked for exactly once', reader.serialHandedOut, 1);
    const row = queue.single[0];
    eq('and it overwrites whatever was typed', row[TX.patch], 'R.O 007');
    eq('the warehouse is forced to WH-01', row[TX.warehouse], 'WH-01');
    eq('with no location', row[TX.location], '');
    eq('one row queued', r.rows, 1);
  }

  await section('A workshop receipt still keeps its own warehouse and patch');
  {
    build();
    await post({
      type: 'RECEIVING', lines: [{ item: SCARF, quantity: 10 }],
      warehouse: 'WH-01', intoWarehouse: 'WH-03', patch: 'J.O 044',
    });
    eq('no supplier serial was taken', reader.serialHandedOut, 0);
    eq('it keeps the job order', queue.single[0][TX.patch], 'J.O 044');
    eq('and lands where the receipt says', queue.single[0][TX.warehouse], 'WH-03');
  }

  /* ================================================= the refusals ==== */
  await section('Every refusal still refuses, with the same words');
  {
    build();
    reader.balances[`${SCARF}|WH-02|Local`] = 10;

    await refuses('an unknown kind',
      () => post({ type: 'NOPE', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local' }),
      /not a kind of movement this posts/);

    await refuses('a manager-only kind without the permission',
      () => post({ type: 'OPENBAL', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local' }),
      /can only be posted by somebody who can manage the ledger/);

    await refuses('no lines', () => post({ type: 'NEW_ORDER', lines: [],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '1' }),
      /Add at least one item/);

    await refuses('a line with no item',
      () => post({ type: 'NEW_ORDER', lines: [{ item: '  ', quantity: 1 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '1' }),
      /One of the lines has no item/);

    await refuses('a zero quantity',
      () => post({ type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 0 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '1' }),
      /the quantity must be 1 or more/);

    await refuses('a fraction',
      () => post({ type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 2.5 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '1' }),
      /stock is counted in whole pieces/);

    await refuses('a quantity that looks like a typo',
      () => post({ type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 200_000 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '1' }),
      /looks like a typo/);

    await refuses('an unknown warehouse',
      () => post({ type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-99', nationalOrder: '1' }),
      /WH-99 is not a warehouse/);

    await refuses('a location in a warehouse that has none',
      () => post({ type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-01', location: 'Nowhere', nationalOrder: '1' }),
      /has no locations inside it/);

    await refuses('a location that is not in that warehouse',
      () => post({ type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Sewing', nationalOrder: '1' }),
      /is not a location in WH-02/);

    await refuses('a kind that needs a location, without one',
      () => post({ type: 'RETURN', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', nationalOrder: '1' }),
      /Choose the location inside WH-02/);

    await refuses('an order kind with no order',
      () => post({ type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local' }),
      /Enter the order number/);

    await refuses('a patch kind with no patch',
      () => post({ type: 'TRANSFER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local',
        toWarehouse: 'WH-04', toLocation: 'B' }),
      /Enter the patch number/);

    await refuses('a transfer to the same place',
      () => post({ type: 'TRANSFER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local',
        toWarehouse: 'WH-02', toLocation: 'Local', patch: 'P-1' }),
      /has to go somewhere else/);

    await refuses('Shortage & Over without a direction',
      () => post({ type: 'SHORTAGE', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local' }, true),
      /stock in or stock out/);

    await refuses('a return anywhere but WH-02 or WH-05',
      () => post({ type: 'RETURN', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-04', location: 'B', nationalOrder: '1' }),
      /A return goes to WH-02 or WH-05 only/);

    await refuses('an item the catalogue does not have',
      () => post({ type: 'NEW_ORDER', lines: [{ item: 'Invented', quantity: 1 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '1' }),
      /is not an item in the sheet/);

    eq('and not one of them queued anything', queue.rowsWritten, 0);
  }

  await section('The stock guard still holds');
  {
    build();
    reader.balances[`${SCARF}|WH-02|Local`] = 3;
    await refuses('an empty place cannot be taken from',
      () => post({ type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '1' }),
      /has 0 in WH-02 \/ Local/);
    await refuses('and it cannot go below zero',
      () => post({ type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 4 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '1' }),
      /has only 3 in WH-02 \/ Local/);
    eq('nothing was queued', queue.rowsWritten, 0);
  }

  await section('A return into WH-05 is still filed under Return Check');
  {
    build();
    await post({
      type: 'RETURN', lines: [{ item: SCARF, quantity: 2 }],
      warehouse: 'WH-05', location: 'Worood Quality', nationalOrder: '10201',
    });
    eq('whatever the screen chose', queue.single[0][TX.location], 'Return Check');
  }

  await section('The same item twice is still added up into one row');
  {
    build();
    const r = await post({
      type: 'OPENBAL',
      lines: [{ item: CAP, quantity: 3 }, { item: CAP, quantity: 4 }],
      warehouse: 'WH-02', location: 'Local',
    }, true);
    eq('one row', r.rows, 1);
    eq('carrying the sum', queue.single[0][TX.stockIn], 7);
  }

  /* ========================================== duplicates and retries == */
  await section('A duplicate reference is still refused, in the same words');
  {
    build();
    reader.priorPosting = {
      rowNumber: 412, date: '45001', item: SCARF, enteredBy: 'Moataz',
    };
    await refuses('with the row, the day and the person named',
      () => post({ type: 'TRANSFER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local',
        toWarehouse: 'WH-04', toLocation: 'B', patch: 'P-9' }),
      /was already posted on 45001 by Moataz \(sheet row 412\)/);
    eq('and nothing was queued', queue.rowsWritten, 0);
  }

  await section('The same op id still posts once');
  {
    build();
    reader.balances[`${CAP}|WH-02|Local`] = 20;
    const dto = (): PostInput => ({
      type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '11001',
      opId: 'sheets-retry-1',
    });

    const first = await post(dto());
    const second = await post(dto());

    eq('the first posts', first.alreadyPosted, false);
    eq('the second says it was already posted', second.alreadyPosted, true);
    eq('and hands back the first one\'s event', second.events, first.events);
    eq('only one row reached the queue', queue.rowsWritten, 1);

    const stamped = await one<any>(
      `SELECT payload->>'opId' AS op FROM wh_sheet_events WHERE id = $1`,
      [first.events[0]]);
    eq('the event carries the op id, which is how the retry found it',
      stamped.op, 'sheets-retry-1');
  }

  /* ================================= nothing of PostgreSQL is touched = */
  await section('The Sheets path writes to the queue and nowhere else');
  {
    build();
    reader.balances[`${SCARF}|WH-02|Local`] = 100;
    const before = await domainSnapshot();

    await post({
      type: 'RECEIVING', lines: [{ item: SCARF, quantity: 9 }],
      warehouse: 'WH-01',
    });
    await post({
      type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 2 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '12345',
    });
    await post({
      type: 'TRANSFER', lines: [{ item: SCARF, quantity: 1 }],
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'B', patch: 'P-77',
    });

    const after = await domainSnapshot();
    eq('no movement was written', after.movements, before.movements);
    eq('no balance was touched', after.balances, before.balances);
    eq('no operation row was created', after.operations, before.operations);
    eq('no catalogue row was created', after.items, before.items);

    /*
     * The one that step 2d made worth asserting: the PostgreSQL writer
     * allocates receiving serials from `wh_serials`, and the Sheets path
     * derives its own from the ledger. If this path ever started taking
     * numbers from the counter as well, both systems would be handing out
     * the same series.
     */
    eq('and NO serial was allocated from wh_serials', after.serials, before.serials);
    check('the Receiving did take its serial — from the reader, not the counter',
      reader.serialHandedOut === 1, String(reader.serialHandedOut));
    eq('while the queue received all four rows', queue.rowsWritten, 4);
  }

  /* ====================================== the Sheets stages overview == */
  await section('Sheets overview counts lots by the status lots() returns');
  {
    /*
     * `normaliseLotStatus` maps the portal's old `With warehouse` **to**
     * `Warehouse`, so `lots()` can never return the former — and
     * `overview()` compared against it. `withWarehouse` read 0 however many
     * lots had been handed over, and `open` counted every lot including the
     * finished ones.
     *
     * The service is driven with a stubbed sheet holding one lot of each,
     * so the totals are arithmetic rather than whatever a tab contains.
     */
    const { WarehouseStagesService, LOTS } =
      await import('../src/modules/warehouse/stages.service');

    const header = new Array(LOTS.note + 1).fill('');
    const lot = (n: number, status: string) => {
      const r = new Array(LOTS.note + 1).fill('');
      r[LOTS.lot] = n;
      r[LOTS.operationOrder] = 'J.O 700';
      r[LOTS.meters] = 10;
      r[LOTS.qualityCount] = 5;
      r[LOTS.status] = status;
      return r;
    };

    const sheet = {
      async read(tab: string) {
        if (tab === 'Rolls Lots') {
          return [header,
            /* Both spellings of the same thing, which is the point: one is
               what the Apps Script writes, the other what the portal used
               to. */
            lot(1, 'Warehouse'), lot(2, 'With warehouse'),
            lot(3, 'Quality'), lot(4, 'Production')];
        }
        if (tab === 'Rolls Stages') return [[]];
        throw new Error(`the fake has no tab "${tab}"`);
      },
    };
    const svc = new WarehouseStagesService(
      sheet as any, { async write() {} } as any, {} as any);

    const o = await svc.overview('J.O 700');
    eq('both spellings read as Warehouse',
      o.lots.map((l: any) => l.status),
      ['Warehouse', 'Warehouse', 'Quality', 'Production']);
    eq('so two lots are with the warehouse', o.totals.withWarehouse, 2);
    eq('and two are still open', o.totals.open, 2);
    eq('with the counted total beside them', o.totals.counted, 20);
  }

  /* ================================ the Sheets approvals self-check == */
  await section('Deciding your own request is refused in words, not SQL');
  {
    /*
     * `wh_approvals` has a constraint refusing `decided_by = requested_by`,
     * and the claim statement in `decide()` is what sets `decided_by` — so
     * the constraint fired *inside* the claim and the check written after
     * it was unreachable. The requester got a raw constraint violation.
     *
     * Driven against the live service, with the sheet and the audit log
     * stubbed, so nothing reaches Google.
     */
    const { WarehouseApprovalsService } =
      await import('../src/modules/warehouse/approvals.service');

    const mk = async (email: string, name: string) => (await one<any>(
      `INSERT INTO core_users (email, password_hash, full_name)
       VALUES ($1,'x',$2) ON CONFLICT (email) DO UPDATE SET full_name = $2
       RETURNING id`, [email, name]))!.id as string;
    const asker = await mk('asker@sheetstest', 'Amal');
    const other = await mk('other@sheetstest', 'Moataz');

    const req = await one<any>(
      `INSERT INTO wh_approvals (kind, requested_by, target_ref, payload, reason)
       VALUES ('DELETE', $1, '4521', '{}'::jsonb, 'wrong row') RETURNING id`,
      [asker]);

    const svc = new WarehouseApprovalsService(
      { async read() { return [[]]; }, async write() {} } as any,
      { async invalidate() {} } as any,
      { async write() {} } as any);

    let message = '';
    let status = 0;
    try {
      await svc.decide({ id: asker, email: 'asker@sheetstest', fullName: 'Amal' } as any,
        req!.id, true);
    } catch (e: any) { message = String(e?.message ?? e); status = e?.status ?? 0; }

    check('the requester is told, in a sentence',
      /somebody else has to decide it/.test(message), message);
    check('and not with a database error',
      !/constraint|violates/i.test(message), message);
    eq('as a refusal, not a server fault', status, 400);

    const after = await one<any>(
      `SELECT status, decided_by FROM wh_approvals WHERE id = $1`, [req!.id]);
    eq('the request is left pending', after.status, 'PENDING');
    eq('and unclaimed', after.decided_by, null);

    /* Somebody else still gets through to the apply step. */
    let otherMessage = '';
    try {
      await svc.decide({ id: other, email: 'other@sheetstest', fullName: 'Moataz' } as any,
        req!.id, false, 'not needed');
    } catch (e: any) { otherMessage = String(e?.message ?? e); }
    eq('and another person can decide it', otherMessage, '');
    eq('rejected', (await one<any>(
      `SELECT status FROM wh_approvals WHERE id = $1`, [req!.id]))!.status,
      'REJECTED');

    await query(`DELETE FROM wh_approvals WHERE id = $1`, [req!.id]);
    await query(
      `DELETE FROM core_users WHERE email IN ('asker@sheetstest','other@sheetstest')`);
  }

  await query(`DELETE FROM wh_sheet_events`);
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
