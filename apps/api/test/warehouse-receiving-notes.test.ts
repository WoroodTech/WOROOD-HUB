/**
 * One note per receiving, read by every item it brought in.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-receiving-notes.test.ts
 *
 * A receiving is one operation that becomes several movements -- one row per
 * item. The note a person writes when receiving ("short delivery, supplier to
 * complete", "replacement for the torn batch") describes the delivery, not
 * any one item in it. So it is entered once, stored once on the
 * `wh_operations` row (migration 0086), and reached from every movement
 * through `operation_id`.
 *
 * Not copied into `wh_movements.notes`. That column is ledger column Q from
 * the original workbook -- the per-row annotation that came with 35,520
 * imported rows and that the rolls and QC services still set to describe
 * what a row *is*. Writing one operation note into n rows would duplicate
 * one fact n times, make a correction an UPDATE over all of them, and blur
 * the two kinds of note into one column.
 *
 * What this proves, in the order the brief asked for it:
 *
 *   · one receiving of several items, every movement showing the same note
 *   · two receivings, neither showing the other's note
 *   · the note stored once, and not on any movement row
 *   · an empty note, which changes nothing
 *   · a receiving with no note behaving exactly as it did before
 *
 * **This rewrites the warehouse and catalogue tables.** Scratch only.
 */
import { randomUUID } from 'node:crypto';
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { WarehousePgReader } from '../src/modules/warehouse/read/warehouse-pg.reader';
import {
  OPERATION_NOTE_MAX, PostInput, cleanOperationNote,
} from '../src/modules/warehouse/write/posting-rules';
import { TX_TYPES } from '../src/modules/warehouse/domain';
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

const ledger = new WarehousePgLedgerWriter();
const reader = new WarehousePgReader();

/* The catalogue's real shape, double space and all. */
const SCARF = 'Dusty  Blush Square Silk';
const CAP = 'Ivory Printed Bamboo';
const PIN = 'Black Hijab Pins Magnetic';

let actor: Principal;

const post = (dto: PostInput) => ledger.post(actor, dto, false);

/** The ledger rows a posting left, with the note each one *shows*. */
async function rowsOf(patch: string) {
  return query<any>(
    `SELECT i.name                   AS item,
            m.qty_in::int            AS qty,
            m.notes                  AS row_note,
            o.note                   AS operation_note,
            m.operation_id::text     AS operation_id
       FROM wh_movements m
       JOIN cat_items i ON i.id = m.item_id
       LEFT JOIN wh_operations o ON o.id = m.operation_id
      WHERE m.patch = $1
      ORDER BY i.name`, [patch]);
}

async function balance(item: string, warehouse: string): Promise<number> {
  const r = await one<any>(
    `SELECT b.qty FROM wh_balances b
       JOIN cat_items i ON i.id = b.item_id
       JOIN wh_warehouses w ON w.id = b.warehouse_id
      WHERE lower(btrim(regexp_replace(i.name,'\\s+',' ','g'))) = $1
        AND w.code = $2 AND b.location_id IS NULL`,
    [item.replace(/\s+/g, ' ').trim().toLowerCase(), warehouse]);
  return r ? Number(r.qty) : 0;
}

const serialNext = async () =>
  Number((await one<any>(
    `SELECT next_value FROM wh_serials WHERE scope = 'receiving'`))!.next_value);

async function seed() {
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
  await query(`DELETE FROM core_users WHERE email = 'nour@test'`);

  actor = {
    id: (await one<any>(
      `INSERT INTO core_users (email, password_hash, full_name)
       VALUES ('nour@test','x','Nour') RETURNING id`))!.id,
    email: 'nour@test', fullName: 'Nour',
  } as Principal;

  await query(`INSERT INTO cat_materials (code, name) VALUES (3,'Silk'), (2,'Bamboo')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Square Silk Scarf','320' FROM cat_materials WHERE name='Silk'`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Printed Bamboo','210' FROM cat_materials WHERE name='Bamboo'`);
  await query(
    `INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ('320',1),('210',1)`);

  const item = (name: string, cat: string, sku: string) => query(
    `INSERT INTO cat_items (name, material_id, category_id, sku)
     SELECT $1, c.material_id, c.id, $2 FROM cat_categories c WHERE c.name = $3`,
    [name, sku, cat]);
  await item(SCARF, 'Square Silk Scarf', 'WGS-320001');
  await item(CAP, 'Printed Bamboo', 'WGS-210001');
  await item(PIN, 'Printed Bamboo', 'WGS-210002');

  await query(`UPDATE wh_serials SET next_value = 1 WHERE scope = 'receiving'`);
}

async function main() {
  await seed();

  /* ================================= the rule, before any database === */
  await section('The note is one string, checked once');
  {
    eq('it is trimmed', cleanOperationNote('  torn on arrival  '), 'torn on arrival');
    eq('an empty note is no note', cleanOperationNote(''), null);
    eq('and so is a note of spaces', cleanOperationNote('    '), null);
    eq('and so is nothing at all', cleanOperationNote(undefined), null);

    let threw = '';
    try { cleanOperationNote('x'.repeat(OPERATION_NOTE_MAX + 1)); }
    catch (e: any) { threw = String(e?.message ?? e); }
    check('too long is refused, not cut',
      /longer than 500/.test(threw), threw);
    eq('exactly the limit is allowed',
      cleanOperationNote('x'.repeat(OPERATION_NOTE_MAX))!.length, OPERATION_NOTE_MAX);
  }

  /* ========================= one receiving, several items, one note == */
  await section('Receiving several items with one note');
  {
    const r = await post({
      type: 'RECEIVING', warehouse: 'WH-01',
      operationNote: 'two cartons short, supplier to complete',
      lines: [
        { item: SCARF, quantity: 4 },
        { item: CAP, quantity: 6 },
        { item: PIN, quantity: 9 },
      ],
    });
    eq('three movements', r.rows, 3);

    const rows = await rowsOf('R.O 001');
    eq('three rows, one per item', rows.length, 3);

    eq('every row shows the same note',
      [...new Set(rows.map((x) => x.operation_note))],
      ['two cartons short, supplier to complete']);
    check('and every row belongs to the one operation',
      new Set(rows.map((x) => x.operation_id)).size === 1
      && !!rows[0].operation_id);

    /* The point of the whole change. */
    eq('the note was not copied onto any movement row',
      rows.map((x) => x.row_note), [null, null, null]);
    eq('it is stored exactly once',
      Number((await one<any>(
        `SELECT count(*)::int n FROM wh_operations WHERE note IS NOT NULL`))!.n),
      1);

    eq('and the stock moved as usual', await balance(CAP, 'WH-01'), 6);
  }

  /* ================================ two receivings, two notes ======== */
  await section('Two receivings never show each other\'s note');
  {
    await post({
      type: 'RECEIVING', warehouse: 'WH-01',
      operationNote: 'replacement for the torn batch',
      lines: [{ item: SCARF, quantity: 2 }, { item: CAP, quantity: 1 }],
    });
    await post({
      type: 'RECEIVING', warehouse: 'WH-01',
      operationNote: 'held back for the Ramadan shoot',
      lines: [{ item: SCARF, quantity: 5 }, { item: PIN, quantity: 3 }],
    });

    const second = await rowsOf('R.O 002');
    const third = await rowsOf('R.O 003');

    eq('the second receiving shows its own note, on both items',
      [...new Set(second.map((x) => x.operation_note))],
      ['replacement for the torn batch']);
    eq('the third shows its own, on both of its items',
      [...new Set(third.map((x) => x.operation_note))],
      ['held back for the Ramadan shoot']);
    check('and the same item in both shows a different note each time',
      second.find((x) => x.item === SCARF)!.operation_note
      !== third.find((x) => x.item === SCARF)!.operation_note);
  }

  /* ========================================= the empty note case ===== */
  await section('An empty note changes nothing');
  {
    await post({
      type: 'RECEIVING', warehouse: 'WH-01', operationNote: '   ',
      lines: [{ item: SCARF, quantity: 3 }, { item: CAP, quantity: 2 }],
    });
    const rows = await rowsOf('R.O 004');
    eq('two rows', rows.length, 2);
    eq('no note on the operation', rows[0].operation_note, null);
    eq('and none on the rows either', rows.map((x) => x.row_note), [null, null]);
    eq('the stock still moved', await balance(CAP, 'WH-01'), 9);
  }

  /* ============ the per-row annotation is a different thing ========== */
  await section('The per-row annotation is untouched by any of this');
  {
    await post({
      type: 'RECEIVING', warehouse: 'WH-01',
      notes: 'R000418 hand-back round 2',
      operationNote: 'the operation said this',
      lines: [{ item: SCARF, quantity: 1 }],
    });
    const rows = await rowsOf('R.O 005');
    eq('the row keeps the annotation its caller set',
      rows[0].row_note, 'R000418 hand-back round 2');
    eq('and the operation keeps its own note',
      rows[0].operation_note, 'the operation said this');
  }

  /* =================================== read back through the API ===== */
  await section('The movements API returns the operation note');
  {
    const seen = await reader.movements({ kind: TX_TYPES.RECEIVING.kind, limit: 200 });
    const noteFor = (patch: string, item: string) =>
      seen.find((m) => m.patch === patch && m.item === item)?.notes;

    check('the reader answers at all', seen.length >= 10, `${seen.length} rows`);
    eq('the scarf reads the receiving note',
      noteFor('R.O 001', SCARF), 'two cartons short, supplier to complete');
    eq('and so does the cap, word for word',
      noteFor('R.O 001', CAP), 'two cartons short, supplier to complete');
    eq('and so do the pins',
      noteFor('R.O 001', PIN), 'two cartons short, supplier to complete');
    eq('the second receiving reads its own',
      noteFor('R.O 002', SCARF), 'replacement for the torn batch');
    eq('a receiving with no note reads as empty, not as null',
      noteFor('R.O 004', SCARF), '');
    eq('the operation note wins over the row annotation',
      noteFor('R.O 005', SCARF), 'the operation said this');

    const card = await reader.movements({ item: SCARF, limit: 200 });
    check('the item card carries them too',
      card.every((m) => typeof m.notes === 'string'));
    eq('and it is the same note on the same row',
      card.find((m) => m.patch === 'R.O 001')?.notes,
      'two cartons short, supplier to complete');
  }

  /* ============================ nothing changed for the old path ===== */
  await section('A receiving with no note behaves exactly as before');
  {
    const before = await serialNext();
    const scarfBefore = await balance(SCARF, 'WH-01');
    const r = await post({
      type: 'RECEIVING', warehouse: 'WH-04', patch: 'ignored',
      lines: [{ item: SCARF, quantity: 40 }],
    });

    eq('one movement', r.rows, 1);
    check('durable when the call returns', r.events.length === 1);
    eq('the serial was allocated, not taken from the screen',
      await serialNext(), before + 1);
    eq('it landed in WH-01 whatever the screen said',
      await balance(SCARF, 'WH-01'), scarfBefore + 40);
    eq('and nowhere else', await balance(SCARF, 'WH-04'), 0);

    const rows = await rowsOf('R.O 006');
    eq('one row', rows.length, 1);
    eq('with no note anywhere', [rows[0].row_note, rows[0].operation_note],
      [null, null]);

    const m = await one<any>(
      `SELECT kind, entered_by_name FROM wh_movements WHERE patch = 'R.O 006'`);
    eq('the kind is the ledger\'s own word', m.kind, TX_TYPES.RECEIVING.kind);
    eq('and it carries who posted it', m.entered_by_name, 'Nour');
  }

  await section('Every posting has an operation, with or without a key');
  {
    /*
     * The note has nowhere to live on a movement whose `operation_id` is
     * null, and `post-status?opId=` has nothing to find. Both used to
     * happen to any posting made without an `opId`.
     */
    await post({
      type: 'RECEIVING', warehouse: 'WH-01', operationNote: 'no key sent',
      lines: [{ item: PIN, quantity: 1 }],
    });
    const noKey = await rowsOf('R.O 007');
    check('a posting with no opId still has an operation',
      !!noKey[0].operation_id);
    eq('and its note is readable', noKey[0].operation_note, 'no key sent');

    const opId = randomUUID();
    await post({
      type: 'RECEIVING', warehouse: 'WH-01', opId, operationNote: 'key sent',
      lines: [{ item: PIN, quantity: 2 }],
    });
    const keyed = await rowsOf('R.O 008');
    eq('a posting with one is keyed by it',
      (await one<any>(`SELECT op_id FROM wh_operations WHERE id = $1`,
        [keyed[0].operation_id]))!.op_id, opId);

    /* And the retry still answers with the first result rather than posting. */
    const again = await post({
      type: 'RECEIVING', warehouse: 'WH-01', opId, operationNote: 'key sent',
      lines: [{ item: PIN, quantity: 2 }],
    });
    eq('a retry on the same key posts nothing', again.alreadyPosted, true);
    eq('and no ninth receiving exists', (await rowsOf('R.O 009')).length, 0);
  }

  /* ======================================================= verdict === */
  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  · ${f}`);
  }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
