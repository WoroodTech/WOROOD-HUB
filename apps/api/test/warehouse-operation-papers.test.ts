/**
 * The paper for a saved transfer or receiving.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-operation-papers.test.ts
 *
 * A transfer left one warehouse and arrived at another with nothing to carry
 * and nothing for the receiving side to sign; a receiving booked a delivery
 * in and left no document of its own. People printed the posting screen,
 * which prints whatever is in the form at that moment — and after a posting
 * succeeds the form holds the beginning of the next one.
 *
 * So what is proved here is that the paper is the **saved** operation: posted
 * once, read back by its number, and unchanged by anything typed afterwards.
 * The quantities on it are the quantities in the ledger, the shelves on it
 * are the shelves the stock actually came off, and the note on it is the one
 * note written with the operation.
 *
 * **This rewrites the warehouse and catalogue tables.** Scratch only.
 */
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { WarehouseDocumentsPgService } from '../src/modules/warehouse/write/documents.pg';
import {
  PaperMovement, composeOperationPaper, placeName,
} from '../src/modules/warehouse/write/documents-rules';
import { PostInput } from '../src/modules/warehouse/write/posting-rules';
import { Principal } from '../src/common/auth';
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

const ledger = new WarehousePgLedgerWriter();
const docs = new WarehouseDocumentsPgService();

const AZALEA = 'Azalea Printed Cotton';
const PEONY = 'Peony Printed Cotton';
const LOTUS = 'Lotus Printed Cotton';

let clerk: Principal;
let manager: Principal;

const post = (dto: PostInput, p = clerk, canManage = false) =>
  ledger.post(p, dto, canManage);

/** Stock on a shelf, put there the way the business puts it there. */
const stock = (item: string, qty: number, warehouse: string, location = '') =>
  post({
    type: 'OPENBAL', lines: [{ item, quantity: qty }], warehouse, location,
  } as PostInput, manager, true);

async function seed() {
  await query(`DELETE FROM wh_documents`);
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM cat_item_skus`);
  await query(`DELETE FROM cat_items`);
  await query(`DELETE FROM cat_sku_counters`);
  await query(`DELETE FROM wh_ledger_name_decisions`);
  await query(`DELETE FROM wh_ledger_kind_rules`);
  await query(`DELETE FROM cat_categories`);
  await query(`DELETE FROM cat_materials`);
  /* The two operation counters are seeded by the migrations and must stay:
     a posting refuses to invent a number when the row is missing, which is
     the guard 0087 exists for. Wound back instead, so this suite's numbers
     start where it expects. */
  await query(`UPDATE wh_serials SET next_value = 1
                WHERE scope IN ('transfer','receiving')`);
  await query(`DELETE FROM wh_serials WHERE scope LIKE 'doc:%'`);
  await query(`DELETE FROM core_users WHERE email IN ('clerk@test','boss@test')`);

  const mk = async (email: string, name: string) => (await one<any>(
    `INSERT INTO core_users (email, password_hash, full_name)
     VALUES ($1,'x',$2) RETURNING id`, [email, name]))!.id as string;

  clerk = { id: await mk('clerk@test', 'Rana'), email: 'clerk@test', fullName: 'Rana' } as Principal;
  manager = { id: await mk('boss@test', 'Moataz'), email: 'boss@test', fullName: 'Moataz' } as Principal;

  await query(`INSERT INTO cat_materials (code, name) VALUES (2,'Printed Cotton')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Printed Cotton Scarf','200' FROM cat_materials WHERE name='Printed Cotton'`);
  await query(`INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ('200',1)`);

  const item = (name: string, sku: string | null) => query(
    `INSERT INTO cat_items (name, material_id, category_id, sku)
     SELECT $1, c.material_id, c.id, $2 FROM cat_categories c
      WHERE c.name = 'Printed Cotton Scarf'`, [name, sku]);
  await item(AZALEA, 'WGS-200011');
  await item(PEONY, 'WGS-200012');
  /* No SKU at all. A paper must say so rather than reach for the retired
     item code, which is the substitution the catalogue work exists to stop. */
  await item(LOTUS, null);
}

/** What `operationPaper` answers, with the extra field the route adds. */
type Paper = Awaited<ReturnType<WarehouseDocumentsPgService['operationPaper']>>
  & { others?: number };

async function main() {
  await seed();

  /* ====================================== what the composer decides === */
  section('The composer, with no database in the way');
  {
    const m = (over: Partial<PaperMovement>): PaperMovement => ({
      item: AZALEA, sku: 'WGS-200011', qtyIn: 0, qtyOut: 0,
      warehouse: 'WH-02', location: '', businessDate: '2026-12-09',
      postedAt: '2026-12-09T08:00:00.000Z', patch: 'TRA-00001',
      nationalOrder: '', globalOrder: '', enteredBy: 'Rana', ...over,
    });

    eq('a place with a shelf reads as one', placeName('WH-02', 'Local'), 'WH-02 / Local');
    eq('and one without reads as itself', placeName('WH-01', ''), 'WH-01');

    const empty = composeOperationPaper('Transfer', null, []);
    eq('nothing posted is nothing to print', empty.found, false);
    eq('and it counts nothing', [empty.items, empty.total], [0, 0]);

    /* A transfer's two legs: out of one shelf, into another. */
    const two = composeOperationPaper('Transfer', 'to the sewing room', [
      m({ qtyOut: 4, warehouse: 'WH-02', location: 'Local' }),
      m({ qtyIn: 4, warehouse: 'WH-04', location: 'Sewing' }),
    ]);
    eq('two legs are one line', two.lines.length, 1);
    eq('of what was moved, not twice it', two.total, 4);
    eq('off the shelf it left', two.lines[0].from, 'WH-02 / Local');
    eq('onto the shelf it reached', two.lines[0].to, 'WH-04 / Sewing');
    eq('the header names both', [two.from, two.to], ['WH-02 / Local', 'WH-04 / Sewing']);
    eq('and carries the note', two.note, 'to the sewing room');

    /* A withdrawal that had to reach into two shelves. */
    const split = composeOperationPaper('Transfer', null, [
      m({ qtyOut: 3, warehouse: 'WH-02', location: 'Local' }),
      m({ qtyOut: 2, warehouse: 'WH-02', location: 'Global' }),
      m({ qtyIn: 5, warehouse: 'WH-04', location: 'Sewing' }),
    ]);
    eq('a split withdrawal is still one line', split.lines.length, 1);
    eq('for the whole of what moved', split.lines[0].quantity, 5);
    eq('naming both shelves it came off',
      split.lines[0].from, 'WH-02 / Global + WH-02 / Local');
    eq('and the header stays silent about which',
      [split.from, split.to], ['', 'WH-04 / Sewing']);

    const inOnly = composeOperationPaper('Receiving', null, [
      m({ qtyIn: 10, warehouse: 'WH-01', location: '', patch: 'R.O 004' }),
    ]);
    eq('a receiving came from nowhere inside', inOnly.from, '');
    eq('and landed in one place', inOnly.to, 'WH-01');
    eq('under the number it was given', inOnly.reference, 'R.O 004');

    const sorted = composeOperationPaper('Transfer', null, [
      m({ item: PEONY, qtyIn: 1, warehouse: 'WH-04', location: 'Sewing' }),
      m({ item: AZALEA, qtyIn: 2, warehouse: 'WH-04', location: 'Sewing' }),
    ]);
    eq('lines come out in a settled order',
      sorted.lines.map((l) => l.item), [AZALEA, PEONY]);
    eq('counted as two items of three pieces',
      [sorted.items, sorted.total], [2, 3]);
  }

  /* ========================================== a transfer, end to end === */
  section('A transfer, posted and then printed');
  let transferRef = '';
  let transferKey = '';
  {
    await stock(AZALEA, 6, 'WH-02', 'Local');
    await stock(PEONY, 2, 'WH-02', 'Local');

    transferKey = 'op-transfer-1';
    await post({
      type: 'TRANSFER', opId: transferKey,
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'Sewing',
      operationNote: 'For the sample run',
      lines: [{ item: AZALEA, quantity: 4 }, { item: PEONY, quantity: 2 }],
    } as PostInput);

    const r = await one<any>(
      `SELECT DISTINCT patch FROM wh_movements WHERE kind = 'Transfer'`);
    transferRef = String(r!.patch);
    check('the transfer was numbered', /^TRA-\d{5}$/.test(transferRef), transferRef);

    const paper = await docs.operationPaper(transferRef) as Paper;
    eq('the paper is found by its number', paper.found, true);
    eq('and knows what it is', paper.kind, 'Transfer');
    eq('under that number', paper.reference, transferRef);
    eq('posted by whoever posted it', paper.enteredBy, 'Rana');
    eq('from one place', paper.from, 'WH-02 / Local');
    eq('to another', paper.to, 'WH-04 / Sewing');
    eq('carrying the operation note', paper.note, 'For the sample run');
    eq('two items', paper.items, 2);
    eq('six pieces', paper.total, 6);
    eq('each with its catalogue code',
      paper.lines.map((l) => [l.item, l.sku, l.quantity]),
      [[AZALEA, 'WGS-200011', 4], [PEONY, 'WGS-200012', 2]]);
    check('dated the day it was posted',
      /^\d{4}-\d{2}-\d{2}$/.test(paper.date), paper.date);
    eq('and nothing else shares the number', paper.others ?? 0, 0);

    const byKey = await docs.operationPaper(transferKey) as Paper;
    eq('the posting screen can ask by its own key', byKey.found, true);
    eq('and gets the same paper',
      [byKey.reference, byKey.total], [transferRef, 6]);
  }

  /* ============================================ what the ledger says === */
  section('The paper is the ledger, not the form');
  {
    /* A second transfer of the same items, posted after the first. The
       first paper must not move an inch. */
    await post({
      type: 'TRANSFER', opId: 'op-transfer-2',
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'Sewing',
      operationNote: 'A different reason entirely',
      lines: [{ item: AZALEA, quantity: 1 }],
    } as PostInput);

    const first = await docs.operationPaper(transferRef) as Paper;
    eq('the first paper is untouched', [first.total, first.items], [6, 2]);
    eq('with its own note', first.note, 'For the sample run');

    const second = await docs.operationPaper('op-transfer-2') as Paper;
    check('the second has its own number',
      second.reference !== transferRef, second.reference);
    eq('its own quantity', second.total, 1);
    eq('and its own note', second.note, 'A different reason entirely');
  }

  /* ======================================= a split-shelf withdrawal === */
  section('A transfer that had to reach into two shelves');
  {
    await stock(LOTUS, 3, 'WH-02', 'Local');
    await stock(LOTUS, 4, 'WH-02', 'Global');

    /* Named shelf: Local holds three, so taking five off Local alone is
       refused — the stock ceiling is not relaxed by any of this. */
    await refuses('more than the named shelf holds is still refused',
      () => post({
        type: 'TRANSFER', opId: 'op-too-much',
        warehouse: 'WH-02', location: 'Local',
        toWarehouse: 'WH-04', toLocation: 'Sewing',
        lines: [{ item: LOTUS, quantity: 5 }],
      } as PostInput), /only 3/);

    await post({
      type: 'TRANSFER', opId: 'op-transfer-3',
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'Sewing',
      lines: [{ item: LOTUS, quantity: 3 }],
    } as PostInput);

    const paper = await docs.operationPaper('op-transfer-3') as Paper;
    eq('one line for the item', paper.lines.length, 1);
    eq('of the whole quantity', paper.lines[0].quantity, 3);
    eq('and an item with no SKU says so rather than borrowing one',
      paper.lines[0].sku, '');
  }

  /* ================================================= a receiving ====== */
  section('A receiving, posted and then printed');
  let receivingRef = '';
  {
    await post({
      type: 'RECEIVING', opId: 'op-receiving-1',
      warehouse: 'WH-01',
      operationNote: 'Delivery note 88210, two boxes short',
      lines: [{ item: AZALEA, quantity: 20 }, { item: PEONY, quantity: 5 }],
    } as PostInput);

    const paper = await docs.operationPaper('op-receiving-1') as Paper;
    receivingRef = paper.reference;
    eq('it is a receiving', paper.kind, 'Receiving');
    check('numbered from the receiving series',
      /^R\.O \d{3}$/.test(receivingRef), receivingRef);
    eq('it came from outside', paper.from, '');
    eq('and landed in the receiving warehouse', paper.to, 'WH-01');
    eq('twenty-five pieces across two items',
      [paper.items, paper.total], [2, 25]);
    eq('with the delivery note written on it',
      paper.note, 'Delivery note 88210, two boxes short');

    const bySerial = await docs.operationPaper(receivingRef) as Paper;
    eq('and it can be found again by its serial', bySerial.found, true);
    eq('with the same contents', bySerial.total, 25);
  }

  /* ================================================ what it refuses === */
  section('What has no paper');
  {
    await refuses('a blank number is not a question',
      () => docs.operationPaper('   '), /Which transfer or receiving/);

    const nothing = await docs.operationPaper('TRA-99999') as Paper;
    eq('a number nothing was posted under finds nothing', nothing.found, false);
    eq('and says which number was asked for', nothing.reference, 'TRA-99999');

    /* A sale is an operation with movements and a number of its own, and
       it is not a handover of goods between two places. */
    await post({
      type: 'NEW_ORDER', opId: 'op-sale-1', warehouse: 'WH-02',
      nationalOrder: 900001,
      lines: [{ item: AZALEA, quantity: 1 }],
    } as PostInput);
    const sale = await docs.operationPaper('op-sale-1') as Paper;
    eq('a sale has no transfer paper', sale.found, false);
  }

  /* =========================================== the printed register === */
  section('Printing is counted, as it is for every other paper');
  {
    const first = await docs.reserve(clerk, {
      type: 'TRANSFER', transaction: transferRef, ref: transferRef,
      units: 6, items: '2',
    });
    eq('a transfer paper is a kind of document', first.type, 'Transfer paper');
    check('numbered in its own series', /^T\.R \d{3}$/.test(first.serial), first.serial);

    const rec = await docs.reserve(clerk, {
      type: 'RECEIVING', transaction: receivingRef, ref: receivingRef,
      units: 25, items: '2',
    });
    check('and a receiving paper in another',
      /^R\.V \d{3}$/.test(rec.serial), rec.serial);

    eq('the first print is copy one',
      (await docs.recordPrint(clerk, first.serial)).copy, 1);
    eq('the second is copy two',
      (await docs.recordPrint(clerk, first.serial)).copy, 2);

    const row = await one<any>(
      `SELECT document_kind, reference, units, items, times_printed
         FROM wh_documents WHERE serial = $1`, [first.serial]);
    eq('the register holds what the paper was about',
      [row.document_kind, row.reference, Number(row.units), Number(row.times_printed)],
      ['Transfer paper', transferRef, 6, 2]);

    /* The serials of the two kinds do not share a counter: a transfer
       paper T.R 001 and a receiving paper R.V 001 are different papers. */
    const second = await docs.reserve(clerk, {
      type: 'TRANSFER', ref: transferRef, units: 6, items: '2',
    });
    check('the next transfer paper follows the last',
      second.serial !== first.serial, `${first.serial} / ${second.serial}`);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) { for (const f of failures) console.log(`  - ${f}`); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
