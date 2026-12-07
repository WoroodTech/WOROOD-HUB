/**
 * The Create Item screen, answered by both readers and compared.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-create-item-contract.test.ts
 *
 * The reader contract suite proves the twelve `WarehouseReader` clauses. It
 * does not prove the thing that actually worried anybody: that the **screen**
 * keeps working. `items.service.options()` composes two reader calls into the
 * shape the create-item form consumes, and `preview()` composes one into the
 * code it shows before the button is pressed. Between them they were the
 * reason four of the twelve differences mattered at all.
 *
 * So this runs the service — the real one, not a reimplementation of it —
 * twice over, once against each reader, and asserts the two responses are
 * **identical**. Not "equivalent", not "close enough to the eye": the same
 * JSON. That is what makes switching the provider in step 3a a change of
 * storage rather than a change of behaviour.
 *
 * `options()` and `preview()` touch only the reader, so the queue and the
 * audit service are not constructed. A test that built them would be
 * asserting something about dependency injection, which is a different
 * question and is already covered in the contract suite's wiring section.
 *
 * The sheet is faked. No Google call is made and no spreadsheet is read.
 */
import { WarehouseItemsService } from '../src/modules/warehouse/items.service';
import { WarehouseReader } from '../src/modules/warehouse/read/warehouse-reader';
import { WarehouseReaderService } from '../src/modules/warehouse/sheets/warehouse-reader.service';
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

/**
 * The same two tabs the reader contract suite uses, carrying the same values.
 *
 * Deliberately a copy rather than an import: these are the *inputs* the two
 * implementations are compared on, and a suite that borrowed them from
 * another file would start agreeing with that file's idea of them rather than
 * with the Sheet's.
 */
const ITEMS_ROWS: any[][] = [
  [],
  ['Item Code', 'Color', 'Products Kind', 'Material', 'CC', 'KC', 'MC',
    'Item Code', 'Description', 'Group', 'QR', 'Location'],
  ['100200300', 'Dusty Blush', 'Square', 'Silk', '100', '200', '300',
    '100200300', DUSTY, 'Square Silk', '', ''],
  ['110210310', 'Ivory', 'Printed', 'Bamboo', '110', '210', '310',
    '110210310', 'Ivory Printed Bamboo', 'Printed Bamboo', '', ''],
];

const KEYS_ROWS: any[][] = [
  ['Color', 'Code', '', 'Kind', 'Code', '', 'Material', 'Code'],
  ['Dusty Blush', '100', '', 'Square', '200', '', 'Silk', '300'],
  ['Ivory', '110', '', 'Printed', '210', '', 'Bamboo', '310'],
];

class FakeSheet {
  private tab(name: string): any[][] {
    if (name === 'Creating New Item') return ITEMS_ROWS;
    if (name === 'Keys') return KEYS_ROWS;
    throw new Error(`the fake has no tab "${name}"`);
  }
  headerRow(tab: string): number { return tab === 'Creating New Item' ? 2 : 1; }
  async assertShape(): Promise<void> {}
  async read(tab: string): Promise<any[][]> {
    return this.tab(tab).map((r) => [...r]);
  }
  async readColumns(tab: string, columns: string[]): Promise<any[][]> {
    const rows = this.tab(tab);
    return columns.map((letter) =>
      rows.map((r) => r[letter.charCodeAt(0) - 65]));
  }
}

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

/** The service, built on one reader. The other two dependencies are unused. */
const serviceOn = (reader: WarehouseReader) =>
  new WarehouseItemsService(reader, null as any, null as any);

async function main() {
  await seedPg();

  const sheets = new WarehouseReaderService(new FakeSheet() as any);
  const postgres = new WarehousePgReader();

  /* ------------------------------------------------------------ options */
  section('options() — what the create-item form is offered');

  const fromSheets = await serviceOn(sheets).options();
  const fromPg = await serviceOn(postgres).options();

  /*
   * The whole response, compared whole.
   *
   * Field-by-field assertions would pass while a field nobody thought to
   * assert quietly changed shape, and the shape is the contract the frontend
   * is built against.
   */
  check('the two readers return an identical options() response',
    json(fromSheets) === json(fromPg),
    `\n      sheets: ${json(fromSheets)}\n      pg:     ${json(fromPg)}`);

  /* Named individually too, so a failure says which part moved rather than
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
    const s = await serviceOn(sheets).preview(dto);
    const p = await serviceOn(postgres).preview(dto);
    check(`preview agrees — ${name}`, json(s) === json(p),
      `\n      sheets: ${json(s)}\n      pg:     ${json(p)}`);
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
