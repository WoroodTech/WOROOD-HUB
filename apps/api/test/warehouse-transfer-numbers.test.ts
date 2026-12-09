/**
 * TRA-00001: a transfer's number, issued rather than typed.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-transfer-numbers.test.ts
 *
 * A supplier receiving has taken `R.O 001`, `R.O 002` from `wh_serials` since
 * migration 0052. A transfer had nothing: the reference was free text, and
 * the production ledger shows what free text produces -- `604`, `611`,
 * `Q-14`, `359 + 338`, and `611` against two unrelated transfers on
 * different days, because two people typed the same number.
 *
 * Migration 0087 adds the counter and 0086's sibling change in
 * `ledger-writer.ts` takes from it inside the posting transaction, exactly
 * where the receiving serial is taken.
 *
 * What this proves:
 *
 *   · the counter continues an existing TRA- series rather than restarting
 *   · a ledger with no TRA- number at all starts at one
 *   · old free-typed references are not counted, and cannot collide
 *   · each transfer gets a different number, and whatever the screen sent
 *     is overwritten
 *   · two transfers posting at the same moment get two numbers
 *   · a posting that rolls back gives its number back
 *   · the number is on both legs, and is what the movement list shows
 *
 * **This rewrites the warehouse and catalogue tables.** Scratch only.
 */
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { WarehousePgReader } from '../src/modules/warehouse/read/warehouse-pg.reader';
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

const ledger = new WarehousePgLedgerWriter();
const reader = new WarehousePgReader();

const SCARF = 'Dusty  Blush Square Silk';
const CAP = 'Ivory Printed Bamboo';

let actor: Principal;
let manager: Principal;

const post = (dto: PostInput, p = actor, canManage = false) =>
  ledger.post(p, dto, canManage);

/** The seeding migration 0087 runs, as a function, so it can be re-run. */
const SEED_TRANSFER_COUNTER = `
  INSERT INTO wh_serials (scope, prefix, pad_width, next_value)
  SELECT 'transfer', 'TRA-', 5,
         COALESCE(MAX((substring(patch from 5))::bigint), 0) + 1
    FROM wh_movements
   WHERE kind = 'Transfer'
     AND patch ~ '^TRA-[0-9]{1,16}$'
  ON CONFLICT (scope) DO NOTHING`;

const counter = async () =>
  Number((await one<any>(
    `SELECT next_value FROM wh_serials WHERE scope = 'transfer'`))!.next_value);

const nextFromCounter = () => reader.nextSerial('transfer');

/** Every transfer reference in the ledger, in the order they were posted. */
const transferPatches = async (): Promise<string[]> => (await query<any>(
  `SELECT DISTINCT ON (patch) patch, min(posted_at) AS at
     FROM wh_movements WHERE kind = 'Transfer' AND patch IS NOT NULL
    GROUP BY patch ORDER BY patch, at`)).map((r) => r.patch);

async function seedCatalogue() {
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
  await query(`DELETE FROM core_users WHERE email IN ('amal@test','moataz@test')`);

  const mk = async (email: string, name: string) => (await one<any>(
    `INSERT INTO core_users (email, password_hash, full_name)
     VALUES ($1,'x',$2) RETURNING id`, [email, name]))!.id as string;
  actor = { id: await mk('amal@test', 'Amal'), email: 'amal@test', fullName: 'Amal' } as Principal;
  manager = { id: await mk('moataz@test', 'Moataz'), email: 'moataz@test', fullName: 'Moataz' } as Principal;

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
}

/** Stock on the shelf, put there the way the business puts it there. */
const stock = (item: string, qty: number, warehouse: string, location = '') =>
  post({ type: 'OPENBAL', lines: [{ item, quantity: qty }], warehouse, location },
    manager, true);

/** A historical transfer, written straight in as the import would have. */
async function historicTransfer(patch: string) {
  await query(
    `INSERT INTO wh_movements
       (business_date, item_id, warehouse_id, kind, qty_in, qty_out, patch,
        affects_balance)
     SELECT current_date, i.id, w.id, 'Transfer', 0, 1, $1, false
       FROM cat_items i, wh_warehouses w
      WHERE i.name = $2 AND w.code = 'WH-01' LIMIT 1`, [patch, SCARF]);
}

async function main() {
  await seedCatalogue();

  /* ========================================== where it starts from === */
  await section('The counter continues the series already in the ledger');
  {
    /* Rebuilt from scratch so the seeding rule is exercised, not assumed. */
    await query(`DELETE FROM wh_serials WHERE scope = 'transfer'`);
    await historicTransfer('TRA-00001');
    await historicTransfer('TRA-00005');
    /* Old free-typed references, of exactly the shapes production holds. */
    await historicTransfer('604');
    await historicTransfer('6590');
    await historicTransfer('Q-14');
    await historicTransfer('359 + 338');
    await query(SEED_TRANSFER_COUNTER);

    eq('it starts one past the highest TRA- number', await counter(), 6);
    eq('which reads as the next number', await nextFromCounter(), 'TRA-00006');
    check('and it is not 1, which would re-issue numbers already used',
      (await counter()) !== 1);
    check('nor 6591, which is an old free-typed reference and not this series',
      (await counter()) !== 6591);

    /* Re-running the migration must not move a counter already in use. */
    await query(`UPDATE wh_serials SET next_value = 9 WHERE scope = 'transfer'`);
    await query(SEED_TRANSFER_COUNTER);
    eq('re-running the migration leaves an existing counter alone',
      await counter(), 9);
  }

  await section('A ledger with no TRA- number starts at one');
  {
    await query(`DELETE FROM wh_serials WHERE scope = 'transfer'`);
    await query(`DELETE FROM wh_movements WHERE kind = 'Transfer'`);
    await historicTransfer('604');
    await historicTransfer('Q-14');
    await query(SEED_TRANSFER_COUNTER);
    eq('one, not zero and not six-hundred-and-five', await counter(), 1);
    eq('and the first number is TRA-00001', await nextFromCounter(), 'TRA-00001');
  }

  /* ================================================= issuing it ====== */
  await section('Every transfer takes the next number');
  {
    await query(`DELETE FROM wh_movements WHERE kind = 'Transfer'`);
    await stock(SCARF, 100, 'WH-01');
    await stock(CAP, 100, 'WH-01');

    const first = await post({
      type: 'TRANSFER', lines: [{ item: SCARF, quantity: 5 }],
      warehouse: 'WH-01',
      toWarehouse: 'WH-02', toLocation: 'Local',
    });
    eq('a transfer is two rows', first.rows, 2);

    const second = await post({
      type: 'TRANSFER', lines: [{ item: CAP, quantity: 3 }],
      warehouse: 'WH-01',
      toWarehouse: 'WH-02', toLocation: 'Local',
    });
    eq('two rows again', second.rows, 2);

    eq('the two transfers took the next two numbers',
      await transferPatches(), ['TRA-00001', 'TRA-00002']);
    eq('and the counter stands at three', await counter(), 3);
    eq('which is what the screen is told next', await nextFromCounter(), 'TRA-00003');
  }

  await section('Both legs carry the number');
  {
    const legs = await query<any>(
      `SELECT w.code AS warehouse, m.qty_in::int AS in_, m.qty_out::int AS out_
         FROM wh_movements m JOIN wh_warehouses w ON w.id = m.warehouse_id
        WHERE m.patch = 'TRA-00001' ORDER BY m.qty_in`);
    eq('two rows share it', legs.length, 2);
    eq('one out of where it was', [legs[0].warehouse, legs[0].out_], ['WH-01', 5]);
    eq('one into where it went', [legs[1].warehouse, legs[1].in_], ['WH-02', 5]);
  }

  await section('What the screen sent is overwritten');
  {
    await post({
      type: 'TRANSFER', lines: [{ item: SCARF, quantity: 1 }],
      warehouse: 'WH-01',
      toWarehouse: 'WH-02', toLocation: 'Local',
      patch: '999 typed by hand',
    });
    const patches = await transferPatches();
    check('the typed reference is nowhere in the ledger',
      !patches.includes('999 typed by hand'), patches.join(', '));
    check('and the issued one is', patches.includes('TRA-00003'), patches.join(', '));
  }

  await section('A transfer with no reference at all is still accepted');
  {
    /* `assertReferences` used to demand a patch for any kind whose duplicate
       rule is `patch`. It must not, now that the server issues one. */
    const r = await post({
      type: 'TRANSFER', lines: [{ item: CAP, quantity: 1 }],
      warehouse: 'WH-01',
      toWarehouse: 'WH-02', toLocation: 'Local',
    });
    eq('it posted', r.rows, 2);
    check('with a number of its own',
      (await transferPatches()).includes('TRA-00004'));
  }

  /* =============================================== two at once ======= */
  await section('Two transfers at the same moment get two numbers');
  {
    const before = await counter();
    const together = await Promise.all([
      post({
        type: 'TRANSFER', lines: [{ item: SCARF, quantity: 2 }],
        warehouse: 'WH-01',
        toWarehouse: 'WH-02', toLocation: 'Local',
      }),
      post({
        type: 'TRANSFER', lines: [{ item: CAP, quantity: 2 }],
        warehouse: 'WH-01',
        toWarehouse: 'WH-02', toLocation: 'Local',
      }),
      post({
        type: 'TRANSFER', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-01',
        toWarehouse: 'WH-05', toLocation: 'Return Check',
      }),
    ]);
    eq('all three posted', together.map((r) => r.rows), [2, 2, 2]);

    const issued = (await transferPatches()).filter((p) =>
      ['TRA-00005', 'TRA-00006', 'TRA-00007'].includes(p));
    eq('three different numbers, consecutive', issued,
      ['TRA-00005', 'TRA-00006', 'TRA-00007']);
    eq('and the counter moved by exactly three', await counter(), before + 3);

    const all = await transferPatches();
    eq('no number was handed out twice', all.length, new Set(all).size);
  }

  /* ============================================= rolled back ========= */
  await section('A transfer that fails gives its number back');
  {
    const before = await counter();
    let refused = '';
    try {
      await post({
        type: 'TRANSFER', lines: [{ item: SCARF, quantity: 100_000 }],
        warehouse: 'WH-01',
        toWarehouse: 'WH-02', toLocation: 'Local',
      });
    } catch (e: any) { refused = String(e?.message ?? e); }
    check('more than the shelf holds is refused', !!refused, refused);
    eq('and the counter did not move', await counter(), before);
    check('so the next real transfer takes that number',
      (await nextFromCounter()) === `TRA-${String(before).padStart(5, '0')}`);
  }

  /* ============================================ what is read back ==== */
  await section('The number is what the movement list shows');
  {
    const seen = await reader.movements({ kind: 'Transfer', limit: 200 });
    check('every transfer read back carries a TRA- reference',
      seen.length > 0 && seen.every((m) => /^TRA-\d{5,}$/.test(m.patch)),
      seen.map((m) => m.patch).join(', '));

    const byPatch = await reader.movements({ patch: 'TRA-00001', limit: 10 });
    eq('and it can be looked up by it', byPatch.length, 2);
  }

  await section('The padding widens rather than truncating');
  {
    await query(`UPDATE wh_serials SET next_value = 99999 WHERE scope = 'transfer'`);
    eq('the last five-digit number', await nextFromCounter(), 'TRA-99999');
    await query(`UPDATE wh_serials SET next_value = 100000 WHERE scope = 'transfer'`);
    eq('and the one after it is six digits, not a wrap',
      await nextFromCounter(), 'TRA-100000');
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
