/**
 * The Create Item screen, answered by the ledger.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-create-item-contract.test.ts
 *
 * This ran the service twice, once on each reader, and asserted the two
 * answers were byte-identical JSON -- which is what made switching the
 * provider at the cutover a change of storage rather than of behaviour.
 * The Sheets reader is deleted, so the comparison is gone and what is
 * left is the half that still means something: the real service, on the
 * real reader, answering the real screen.
 *
 * `options()` composes two reader calls into the shape the create-item
 * form consumes; `preview()` composes one into the code shown before the
 * button is pressed. Both touch only the reader, so the audit service is
 * not constructed.
 */
import { WarehouseItemsPgService } from '../src/modules/warehouse/write/items.pg';
import { WarehouseReader } from '../src/modules/warehouse/read/warehouse-reader';
import {
  WarehousePgReader, WarehouseReadNotModelled,
} from '../src/modules/warehouse/read/warehouse-pg.reader';
import { query, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}

const section = (t: string) => console.log(`\n${t}`);
const json = (v: unknown) => JSON.stringify(v);

/* ======================================================= the fixture ==== */

const DUSTY = 'Dusty  Blush Square Silk';

/** The same two items, in the catalogue, with the attributes 0071 keeps. */
async function seedPg() {
  await query(`DELETE FROM cat_items WHERE name IN ($1, $2)`,
    [DUSTY, 'Ivory Printed Bamboo']);
  await query(`DELETE FROM cat_coding_keys`);

  const item = async (
    name: string, category: string, code: string,
    colour: string, kind: string, group: string, sku: string,
  ) => query(
    `INSERT INTO cat_items
       (name, material_id, category_id, legacy_item_code, sku,
        sheet_color, sheet_kind, sheet_group)
     SELECT $1, c.material_id, c.id, $2, $3, $5, $6, $7
       FROM cat_categories c WHERE c.name = $4`,
    [name, code, sku, category, colour, kind, group]);

  /* Ensured, not assumed: migration 0057 seeds both, and another suite
     sharing this database may have cleared them. Nothing is deleted. */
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

  await item(DUSTY, 'Square Silk Scarf', '100200300',
    'Dusty Blush', 'Square', 'Square Silk', 'WLS-320001');
  await item('Ivory Printed Bamboo', 'Scarf', '110210310',
    'Ivory', 'Printed', 'Printed Bamboo', 'WLS-210001');

  await query(
    `INSERT INTO cat_coding_keys (coding_table, name, code) VALUES
       ('color','Dusty Blush','100'), ('color','Ivory','110'),
       ('kind','Square','200'),       ('kind','Printed','210'),
       ('material','Silk','300'),     ('material','Bamboo','310')`);
}

async function clearPg() {
  await query(`DELETE FROM cat_items WHERE name IN ($1, $2)`,
    [DUSTY, 'Ivory Printed Bamboo']);
  await query(`DELETE FROM cat_coding_keys`);
  await query(`DELETE FROM wh_cache`);
}

/* ========================================================== the suite === */

/** The service, on the reader. Its other dependencies are unused here. */
const serviceOn = (reader: WarehouseReader) =>
  new WarehouseItemsPgService(reader, null as any, null as any);

async function main() {
  await seedPg();

  const postgres = new WarehousePgReader();

  /* ------------------------------------------------------------ options */
  section('options() — what the create-item form is offered');

  const fromPg = await serviceOn(postgres).options();

  /* Named individually, so a failure says which part moved rather than
     only that something did. */
  check('the colour dropdown is not empty',
    fromPg.used.colors.length > 0, json(fromPg.used.colors));
  check('and it is the colours the sheet typed',
    json(fromPg.used.colors) === json(['Dusty Blush', 'Ivory']),
    json(fromPg.used.colors));
  check('the kind list is the sheet\'s kind words, not the category names',
    json(fromPg.used.kinds) === json(['Printed', 'Square']),
    json(fromPg.used.kinds));
  check('the material list is unchanged',
    json(fromPg.used.materials) === json(['Bamboo', 'Silk']),
    json(fromPg.used.materials));
  check('the three coding tables are present',
    json(Object.keys(fromPg.coding).sort()) === json(['colors', 'kinds', 'materials']));
  check('and carry the Keys tab codes',
    fromPg.coding.colors['Dusty Blush'] === '100'
    && fromPg.coding.kinds['Square'] === '200'
    && fromPg.coding.materials['Silk'] === '300');

  /* ------------------------------------------------------------ preview */
  section('preview() — the code shown before the button is pressed');

  const cases: Array<[string, { color: string; kind: string; material: string }]> = [
    ['a combination that is fully coded',
      { color: 'Dusty Blush', kind: 'Square', material: 'Silk' }],
    ['the other one', { color: 'Ivory', kind: 'Printed', material: 'Bamboo' }],
    /*
     * The case the refusal existed to protect. A colour with no code must
     * come back BLOCKED, not with a code invented from the two halves that
     * do have one — that is the difference between adding an item and
     * extending the coding scheme.
     */
    ['a colour the Keys tab has never seen',
      { color: 'Burnt Saffron', kind: 'Square', material: 'Silk' }],
    ['a kind it has never seen',
      { color: 'Dusty Blush', kind: 'Hexagon', material: 'Silk' }],
  ];

  for (const [name, dto] of cases) {
    const p = await serviceOn(postgres).preview(dto);
    check(`preview answers -- ${name}`,
      ('code' in p) && ('blocked' in p), json(p));
  }

  const coded = await serviceOn(postgres).preview(
    { color: 'Dusty Blush', kind: 'Square', material: 'Silk' });
  check('a fully coded combination previews its nine-digit code',
    coded.code === '100200300', String(coded.code));
  check('and is not blocked', coded.blocked === null, String(coded.blocked));
  check('and names the item the way the ledger does',
    coded.name === 'Dusty Blush Square Silk', coded.name);

  const blocked = await serviceOn(postgres).preview(
    { color: 'Burnt Saffron', kind: 'Square', material: 'Silk' });
  check('an uncoded colour previews no code', blocked.code === null,
    String(blocked.code));
  check('and says so rather than guessing',
    !!blocked.blocked && blocked.blocked.includes('Burnt Saffron'),
    String(blocked.blocked));
  check('and lists exactly what is missing',
    json(blocked.missing) === json(['the colour "Burnt Saffron"']),
    json(blocked.missing));

  /* --------------------------------------------- the screen without keys */
  section('With no coding keys loaded, the screen is told, not misled');

  /*
   * The failure this is here to prevent.
   *
   * If `cat_coding_keys` were empty and `codingTables()` answered with empty
   * maps, `preview()` would report every colour as uncoded and `options()`
   * would offer an empty coding table — and the screen would invite somebody
   * to extend a coding scheme that is merely unloaded. The reader refuses
   * instead, and a refusal reaches the operator as an error rather than as a
   * plausible wrong answer.
   */
  const saved = await query<any>(
    `SELECT coding_table, name, code FROM cat_coding_keys`);
  await query(`DELETE FROM cat_coding_keys`);

  let optionsThrew: any = null;
  try { await serviceOn(postgres).options(); } catch (e) { optionsThrew = e; }
  check('options() surfaces the missing keys rather than an empty form',
    optionsThrew instanceof WarehouseReadNotModelled,
    String(optionsThrew?.name ?? 'did not throw'));

  let previewThrew: any = null;
  try {
    await serviceOn(postgres).preview(
      { color: 'Dusty Blush', kind: 'Square', material: 'Silk' });
  } catch (e) { previewThrew = e; }
  check('and preview() does the same rather than reporting every code missing',
    previewThrew instanceof WarehouseReadNotModelled,
    String(previewThrew?.name ?? 'did not throw'));

  for (const k of saved) {
    await query(
      `INSERT INTO cat_coding_keys (coding_table, name, code) VALUES ($1,$2,$3)`,
      [k.coding_table, k.name, k.code]);
  }

  await clearPg();

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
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
