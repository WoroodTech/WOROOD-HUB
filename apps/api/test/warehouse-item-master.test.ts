/**
 * The Item Master: materials, categories, SKU generation.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-item-master.test.ts
 *
 * The properties under test are the ones that cost money to get wrong:
 *
 *   - a number is never issued twice, including under concurrency;
 *   - an existing Shopify SKU is never rewritten, re-prefixed or regenerated;
 *   - an item cannot exist without exactly one material, and the DATABASE is
 *     what refuses it — not a service check that the next script can bypass;
 *   - the three-digit limit fails loudly instead of producing a four-digit SKU;
 *   - two items may share a numeric when their prefixes differ, because in
 *     block 400 they genuinely do.
 *
 * Several assertions below attack the schema directly with SQL rather than
 * going through a service, because "the service would not do that" is not the
 * claim being made.
 *
 * **This rewrites the catalogue tables.** Scratch database only.
 */
import { query, one, closeDb, pool } from '../src/common/db';
import { CatalogueMaterialsService } from '../src/modules/catalogue/materials.service';
import { CatalogueItemsService } from '../src/modules/catalogue/items.service';
import { CatalogueSkuService, splitSku, format } from '../src/modules/catalogue/sku.service';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, a: any, b: any) =>
  check(name, JSON.stringify(a) === JSON.stringify(b),
    `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const section = (t: string) => console.log(`\n${t}`);

/** Did this throw, and did it say why? */
async function refuses(name: string, fn: () => Promise<any>, mentions?: RegExp) {
  try { await fn(); check(name, false, 'it was allowed'); }
  catch (e: any) {
    const msg = String(e?.message ?? e);
    check(name, !mentions || mentions.test(msg),
      mentions ? `message was "${msg}"` : '');
  }
}

const skus = new CatalogueSkuService();
const materials = new CatalogueMaterialsService();
const items = new CatalogueItemsService(skus);

const codeOf = async (material: string, category: string) =>
  (await one<any>(
    `SELECT c.id, c.sku_code FROM cat_categories c
       JOIN cat_materials m ON m.id = c.material_id
      WHERE m.name = $1 AND c.name = $2`, [material, category]))!;

async function main() {
  /* A clean catalogue, re-seeded exactly as the migration seeds it, so the
     suite can run twice and so the counters under test are the real ones. */
  await query(`TRUNCATE cat_items, cat_sku_counters, cat_categories, cat_materials
               RESTART IDENTITY CASCADE`);
  await query(
    `INSERT INTO cat_materials (code, name) VALUES
       (1,'Modal'),(2,'Bamboo'),(3,'Silk'),(4,'Accessories')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT m.id, v.name, v.sku_code FROM (VALUES
       ('Modal','Printed Modal','100'),('Modal','Plain Modal','110'),
       ('Bamboo','Scarf Set','200'),('Bamboo','Scarf','210'),
       ('Bamboo','Innercap','220'),('Silk','Rectangle Scarf','310'),
       ('Silk','Square Silk Scarf','320'),('Silk','Mitzah','330'),
       ('Accessories','Accessories','400')
     ) AS v(material,name,sku_code)
     JOIN cat_materials m ON m.name = v.material`);
  await query(
    `INSERT INTO cat_sku_counters (sku_code, next_value) VALUES
       ('100',56),('110',24),('200',26),('210',26),('220',27),
       ('310',18),('320',19),('330',4),('400',22)`);

  /* Chiffon and Satin, each with an Unclassified category, exactly as 0061
     and 0062 create them: materials 5 and 6, combinations 500 and 600,
     counters starting at 1 because nothing live uses those codes. */
  await query(`INSERT INTO cat_materials (code, name) VALUES (5,'Chiffon'),(6,'Satin')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code, is_unclassified)
     SELECT m.id, 'Unclassified',
            CASE WHEN m.name = 'Chiffon' THEN '500' ELSE '600' END, true
       FROM cat_materials m WHERE m.name IN ('Chiffon','Satin')`);
  await query(
    `INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ('500',1),('600',1)`);

  /* ------------------------------------------------- the seeded state -- */
  await section('The counters start where the live Shopify SKUs end');
  {
    /* The nine blocks the Shopify export occupies. Chiffon and Satin are
       deliberately excluded here: nothing live uses their codes, so they
       start at 1 and are checked for that below. */
    const SEEDED = ['100', '110', '200', '210', '220', '310', '320', '330', '400'];
    const rows = await query<any>(
      `SELECT sku_code, next_value FROM cat_sku_counters
        WHERE sku_code = ANY($1) ORDER BY sku_code`, [SEEDED]);
    eq('every block the export occupies has a counter', rows.length, SEEDED.length);
    eq('and each carries on from the measured highest count',
      Object.fromEntries(rows.map((r) => [r.sku_code, Number(r.next_value)])),
      { '100': 56, '110': 24, '200': 26, '210': 26, '220': 27,
        '310': 18, '320': 19, '330': 4, '400': 22 });

    /* The property, not the numbers: none of them starts at 1, because every
       one is already occupied from 001 upward by a live product. */
    check('not one of those blocks starts at 1',
      rows.every((r) => Number(r.next_value) > 1));

    /* And the converse, which is what makes the first claim mean something:
       a block with no live SKUs *does* start at 1. */
    const fresh = await query<any>(
      `SELECT s.sku_code, s.next_value FROM cat_sku_counters s
         JOIN cat_categories c ON c.sku_code = s.sku_code
        WHERE c.is_unclassified ORDER BY s.sku_code`);
    check('while a block nothing live uses starts at 1',
      fresh.length > 0 && fresh.every((r) => Number(r.next_value) === 1),
      JSON.stringify(fresh));
  }

  await section('The first generated SKU does not collide with a live one');
  {
    const cat = await codeOf('Modal', 'Printed Modal');
    const preview = await skus.preview(cat.sku_code);
    eq('the next Modal / Printed SKU', preview.sku, 'WLS-100056');
    /* WGS-100055 exists in Shopify today. 100056 is the first free number. */
    check('which is past the highest live count (055)',
      Number(preview.sku!.slice(-3)) > 55);

    const item = await items.create({ name: 'Test Printed One', categoryId: cat.id });
    eq('and creating an item takes exactly it', item.sku, 'WLS-100056');
    eq('the next one follows', (await skus.preview(cat.sku_code)).sku, 'WLS-100057');
  }

  await section('A number is never issued twice, even concurrently');
  {
    const cat = await codeOf('Bamboo', 'Scarf');
    /* Ten creations started together. If the allocator read-then-wrote, some
       of these would share a number; the unique index would then refuse some
       and the rest would be wrong. */
    const made = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        items.create({ name: `Concurrent Bamboo ${i}`, categoryId: cat.id })));
    const got = made.map((m) => m.sku).sort();
    eq('ten items, ten SKUs', new Set(got).size, 10);
    eq('numbered consecutively from the counter', got,
      Array.from({ length: 10 }, (_, i) => format('WLS', '210', 26 + i)).sort());
    eq('and the counter has moved by exactly ten',
      (await skus.preview('210')).sku, 'WLS-210036');
  }

  await section('A SKU takes its OWN combination code — never a general one');
  {
    /*
     * The rule stated as a property over every combination rather than as a
     * handful of examples: create one item in each of the nine pairs, and
     * each must come back numbered under *its own* persisted code.
     *
     * The failure this guards against is a general code — most plausibly 400,
     * since Accessories is the catch-all a careless implementation reaches
     * for — leaking onto Bamboo, Modal or Silk items.
     */
    const pairs = await query<any>(
      `SELECT c.id, c.sku_code, m.name AS material, c.name AS category,
              m.code AS material_code
         FROM cat_categories c JOIN cat_materials m ON m.id = c.material_id
        ORDER BY c.sku_code`);
    check('there are combinations to probe', pairs.length >= 9, `${pairs.length}`);

    const before = new Map<string, number>();
    for (const p of pairs) {
      before.set(p.sku_code, Number((await one<any>(
        `SELECT next_value FROM cat_sku_counters WHERE sku_code = $1`,
        [p.sku_code]))!.next_value));
    }

    const made: Array<{ pair: any; sku: string }> = [];
    for (const p of pairs) {
      const item = await items.create({
        name: `Combination probe ${p.sku_code}`, categoryId: p.id });
      made.push({ pair: p, sku: item.sku! });
    }

    for (const { pair, sku } of made) {
      check(`${pair.material} / ${pair.category} is numbered ${pair.sku_code}`,
        sku.startsWith(`WLS-${pair.sku_code}`), `got ${sku}`);
    }
    check('and not one of them used the Accessories code',
      made.filter((x) => x.sku.startsWith('WLS-400')).length === 1,
      made.filter((x) => x.sku.startsWith('WLS-400')).map((x) => x.sku).join(', '));

    /* Each combination's own counter moved by exactly one; no other did. */
    for (const p of pairs) {
      const now = Number((await one<any>(
        `SELECT next_value FROM cat_sku_counters WHERE sku_code = $1`,
        [p.sku_code]))!.next_value);
      eq(`counter ${p.sku_code} advanced by one`, now, before.get(p.sku_code)! + 1);
    }

    /* The count continues the combination's own series rather than restarting
       at 001 or sharing a global sequence. */
    const counts = made.map((x) => Number(x.sku.slice(-3)));
    check('no item restarted at 001',
      counts.every((n, i) => n === before.get(made[i].pair.sku_code)!));
    check('and the counts are not one global run',
      new Set(counts).size > 1, `counts were ${counts.join(', ')}`);

    /* A material's own id is NOT the combination code. Silk is material 3 and
       owns 310, 320, 330 — three codes, none of them "3". */
    const silk = pairs.filter((p) => p.material === 'Silk');
    check('a material with several categories has several codes',
      new Set(silk.map((p) => p.sku_code)).size === silk.length);
    check('and none of them is the material code itself',
      silk.every((p) => p.sku_code !== String(p.material_code)));
  }

  await section('Unclassified is a real category, one per material');
  {
    /*
     * Seven items in the sheet carry Kind `--` — its marker for "not stated".
     * `Unclassified` is where they go, and the thing that must hold is that
     * it is a *combination* like any other: its own persisted code, its own
     * counter, never shared between materials.
     *
     * Sharing one code across materials would collapse the one job the first
     * three digits do, which is to say which material it is.
     */
    const chiffon = await codeOf('Chiffon', 'Unclassified');
    const satin = await codeOf('Satin', 'Unclassified');

    check('Chiffon and Satin each have their own Unclassified code',
      chiffon.sku_code !== satin.sku_code,
      `both were ${chiffon.sku_code}`);
    eq('neither is the material code itself',
      [chiffon.sku_code.length, satin.sku_code.length], [3, 3]);

    /* Relative to wherever the counters stand: what matters is which code a
       SKU carries and which counter moves, not how many items earlier
       sections happened to create. */
    const chiffonNext = (await skus.preview(chiffon.sku_code)).sku!;
    const satinNext = (await skus.preview(satin.sku_code)).sku!;

    const a = await items.create({ name: 'Bella -- Chiffon', categoryId: chiffon.id });
    const b = await items.create({ name: 'Bloom -- Satin', categoryId: satin.id });
    eq('a Chiffon item is numbered under the Chiffon combination', a.sku, chiffonNext);
    eq('and a Satin item under the Satin one', b.sku, satinNext);
    check('so two items sharing a count do not share a SKU', a.sku !== b.sku);
    check('because the combination code differs, not the count',
      a.sku!.slice(-3) === b.sku!.slice(-3)
        && a.sku!.slice(0, -3) !== b.sku!.slice(0, -3),
      `${a.sku} vs ${b.sku}`);

    /* Independent counters: advancing one must not move the other. */
    const satinStill = (await skus.preview(satin.sku_code)).sku;
    await items.create({ name: 'Pearla -- Chiffon', categoryId: chiffon.id });
    eq('Chiffon moved on by one',
      (await skus.preview(chiffon.sku_code)).sku,
      format('WLS', chiffon.sku_code, Number(a.sku!.slice(-3)) + 2));
    eq('Satin did not move at all',
      (await skus.preview(satin.sku_code)).sku, satinStill);

    /* The material is carried through, which is the point of not sharing. */
    eq('the item knows its material', [a.materialName, b.materialName],
      ['Chiffon', 'Satin']);
  }

  await section('Unclassified is offered, but never instead of a real category');
  {
    /* What the Create New Item screen will read. */
    const silkId = (await materials.materials()).find((m) => m.name === 'Silk')!.id;
    const silkCats = await materials.categories(silkId);
    eq('Silk still offers its three real categories',
      silkCats.map((c) => c.name).sort(),
      ['Mitzah', 'Rectangle Scarf', 'Square Silk Scarf']);
    check('and Silk has no Unclassified, because it does not need one',
      !silkCats.some((c) => c.isUnclassified));

    const chiffonId = (await materials.materials()).find((m) => m.name === 'Chiffon')!.id;
    const chiffonCats = await materials.categories(chiffonId);
    eq('Chiffon offers Unclassified', chiffonCats.map((c) => c.name), ['Unclassified']);
    check('flagged as such, so no screen has to match on the word',
      chiffonCats[0].isUnclassified);

    /* Adding a real category later must not displace it, and it must not
       displace the real one either. */
    const made = await materials.createCategory(chiffonId, 'Square Scarf');
    const after = await materials.categories(chiffonId);
    eq('both are then offered', after.map((c) => c.name),
      ['Square Scarf', 'Unclassified']);
    check('with Unclassified last, so it is never the easy default',
      after[after.length - 1].isUnclassified);
    check('and the new category took a code of its own',
      made.skuCode !== chiffonCats[0].skuCode);
    /* Nothing already numbered under Unclassified moved. */
    eq('the Unclassified code is unchanged',
      (await codeOf('Chiffon', 'Unclassified')).sku_code, chiffonCats[0].skuCode);
  }

  await section('One Unclassified per material, enforced');
  {
    const chiffonId = (await materials.materials()).find((m) => m.name === 'Chiffon')!.id;
    await refuses('a second Unclassified under one material is refused',
      () => query(
        `INSERT INTO cat_categories (material_id, name, sku_code, is_unclassified)
         VALUES ($1, 'Unclassified Again', '590', true)`, [chiffonId]),
      /one_unclassified|duplicate key/i);
  }

  await section('Each block counts independently');
  {
    /* Relative, not absolute: what matters is that creating a Mitzah moves
       the Mitzah counter and leaves every other one alone. Pinning the
       numbers would only record how many items earlier sections happened to
       create. */
    const mitzahBefore = (await skus.preview('330')).sku!;
    const squareBefore = (await skus.preview('320')).sku!;
    const made = await items.create({
      name: 'Test Mitzah', categoryId: (await codeOf('Silk', 'Mitzah')).id });

    eq('the new item takes the number Mitzah was offering', made.sku, mitzahBefore);
    eq('and Mitzah moves on by one',
      (await skus.preview('330')).sku,
      format('WLS', '330', Number(mitzahBefore.slice(-3)) + 1));
    eq('while Square Silk is untouched by it',
      (await skus.preview('320')).sku, squareBefore);
  }

  /* ------------------------------------------------ existing SKUs ----- */
  await section('An existing Shopify SKU is preserved exactly as it is');
  {
    const cat = await codeOf('Modal', 'Printed Modal');
    const adopted = await items.adopt({
      name: 'Althea Modal Scarf', categoryId: cat.id, sku: 'WGS-100001',
      legacyItemName: 'Althea Printed Modal',
    });
    eq('the string is unchanged', adopted.sku, 'WGS-100001');
    eq('its original prefix is kept', adopted.skuPrefix, 'WGS-');
    eq('and the numeric is readable without storing it twice',
      adopted.skuDigits, '100001');

    /* Read back from the database, not from the return value. */
    const back = await one<any>(
      `SELECT sku, sku_prefix, sku_digits FROM cat_items WHERE id = $1`,
      [adopted.id]);
    eq('as stored', [back.sku, back.sku_prefix, back.sku_digits],
      ['WGS-100001', 'WGS-', '100001']);

    /* The generator must never later produce a SKU whose digits collide. */
    const after = await skus.preview('100');
    check('the counter was not dragged backwards by adopting an old number',
      Number(after.sku!.slice(-3)) > 56, `counter now ${after.sku}`);
  }

  await section('Adopting cannot be used to rewrite a SKU');
  {
    const cat = await codeOf('Modal', 'Printed Modal');
    await refuses('a SKU whose code contradicts its category is refused',
      () => items.adopt({ name: 'Misfiled', categoryId: cat.id, sku: 'WGS-320018' }),
      /carries code 320|cannot tell which/);
    await refuses('and the same SKU cannot belong to two items',
      () => items.adopt({ name: 'Althea Again', categoryId: cat.id, sku: 'WGS-100001' }),
      /already belongs|never reassigned/);
  }

  await section('Two items may share a numeric when their prefixes differ');
  {
    /* The real case from block 400: SPPOS-400001 is a scarf, WLPOS-400001 is
       a brooch. Matching on digits would merge them. */
    const cat = await codeOf('Accessories', 'Accessories');
    const a = await items.adopt({
      name: 'Alaria - THE LUCKY FIND', categoryId: cat.id, sku: 'SPPOS-400001' });
    const b = await items.adopt({
      name: 'Premium Brooch', categoryId: cat.id, sku: 'WLPOS-400001' });
    eq('both are stored', [a.sku, b.sku], ['SPPOS-400001', 'WLPOS-400001']);
    eq('sharing a numeric', [a.skuDigits, b.skuDigits], ['400001', '400001']);
    check('and they are different items', a.id !== b.id);

    const shared = await items.sharedNumerics();
    const four = shared.find((s) => s.digits === '400001');
    eq('reported for review rather than merged', four?.items.length, 2);
    eq('with both names kept', four?.items.map((i) => i.name).sort(),
      ['Alaria - THE LUCKY FIND', 'Premium Brooch']);
  }

  /* ------------------------------------------- the material relationship */
  await section('An item has exactly one material, and the database says so');
  {
    const cat = await codeOf('Silk', 'Mitzah');
    const modal = await one<any>(`SELECT id FROM cat_materials WHERE name='Modal'`);

    await refuses('an item with no material is refused by the schema',
      () => query(
        `INSERT INTO cat_items (name, category_id) VALUES ('No Material', $1)`,
        [cat.id]),
      /material_id|null value/i);

    /* The fault that a service check would miss: a category that belongs to
       Silk, filed under Modal. Written straight to the table. */
    await refuses('a category from another material is refused by the schema',
      () => query(
        `INSERT INTO cat_items (name, material_id, category_id)
         VALUES ('Wrong Material', $1, $2)`, [modal.id, cat.id]),
      /foreign key|cat_items_category_id/i);

    const ok = await query<any>(
      `SELECT i.id FROM cat_items i JOIN cat_categories c ON c.id = i.category_id
        WHERE i.material_id <> c.material_id`);
    eq('so no item anywhere disagrees with its category', ok.length, 0);
  }

  await section('Many items to one material');
  {
    const n = await one<any>(
      `SELECT count(*)::int AS n FROM cat_items i
         JOIN cat_materials m ON m.id = i.material_id WHERE m.name = 'Bamboo'`);
    check('one material carries many items', n.n >= 10, `got ${n.n}`);
  }

  /* --------------------------------------------- dynamic management ---- */
  await section('Adding a material allocates the next code, and never reuses one');
  {
    const highest = Math.max(...(await materials.materials(true)).map((m) => m.code));
    const made = await materials.createMaterial('Linen');
    eq('a new material gets the next code up', made.code, highest + 1);

    await refuses('and a duplicate name is refused',
      () => materials.createMaterial('linen'), /already exists/i);

    /* Retiring does not free the code: items created under Linen carry its
       hundred, and a second material there would make them ambiguous. */
    await materials.retireMaterial(made.id);
    const next = await materials.createMaterial('Wool');
    eq('a retired material does not free its code', next.code, highest + 2);
  }

  await section('Adding a category allocates a unique three-digit code');
  {
    const wool = (await materials.materials()).find((m) => m.name === 'Wool')!;
    const base = wool.code * 100;
    const first = await materials.createCategory(wool.id, 'Throw');
    eq('the first category takes the foot of its material\'s hundred',
      first.skuCode, String(base).padStart(3, '0'));
    eq('and it counts from 1, because nothing live uses it', first.nextCount, 1);

    const second = await materials.createCategory(wool.id, 'Blanket');
    eq('the second takes the next ten up',
      second.skuCode, String(base + 10).padStart(3, '0'));

    const sku = await skus.allocate(first.skuCode);
    eq('whose first SKU is 001', sku.sku, format('WLS', first.skuCode, 1));

    await refuses('a duplicate category under the same material is refused',
      () => materials.createCategory(wool.id, 'throw'), /already exists/i);

    /* The same word under a different material is a different pair and gets
       its own code -- which is why the uniqueness is per material. */
    const silk = (await materials.materials()).find((m) => m.name === 'Silk')!;
    const silkThrow = await materials.createCategory(silk.id, 'Throw');
    eq('but the same name under another material is fine', silkThrow.skuCode, '300');
    check('with a code of its own', silkThrow.skuCode !== first.skuCode);
  }

  await section('Codes are allocated, not computed — Silk proves it');
  {
    /* Silk's live codes are 310, 320, 330 and there is no 300. A formula
       deriving the code from its parts would have produced 300 for the first
       category and collided with nothing -- until it reached a material whose
       history had a different gap. The allocator just filled Silk's 300 above,
       which is only correct because the existing three were never recomputed. */
    const silkCodes = (await materials.categories(
      (await materials.materials()).find((m) => m.name === 'Silk')!.id))
      .map((c) => c.skuCode).sort();
    eq('Silk now holds the three seeded codes plus the newly allocated one',
      silkCodes, ['300', '310', '320', '330']);
    const seeded = await query<any>(
      `SELECT sku_code FROM cat_categories c JOIN cat_materials m
         ON m.id = c.material_id WHERE m.name='Silk' AND c.name='Mitzah'`);
    eq('and the seeded ones were not renumbered', seeded[0].sku_code, '330');
  }

  /* ------------------------------------------ the three-digit ceiling -- */
  await section('The three-digit limit fails loudly, not into four digits');
  {
    const wool = (await materials.materials()).find((m) => m.name === 'Wool')!;
    const cat = await materials.createCategory(wool.id, 'Edge Case');
    await query(`UPDATE cat_sku_counters SET next_value = 999 WHERE sku_code = $1`,
      [cat.skuCode]);

    const last = await skus.allocate(cat.skuCode);
    eq('999 is issuable, and is three digits', last.sku, `WLS-${cat.skuCode}999`);
    eq('the SKU is the expected length', last.sku.length, 'WLS-600999'.length);

    await refuses('the thousandth refuses rather than producing four digits',
      () => skus.allocate(cat.skuCode), /exhausted|three digits/i);

    const after = await skus.preview(cat.skuCode);
    eq('and the preview reports the block as exhausted',
      [after.sku, after.exhausted], [null, true]);

    /* The constraint, not just the guard: even bypassing the service. */
    await refuses('the column refuses an out-of-range counter directly',
      () => query(`UPDATE cat_sku_counters SET next_value = 1001 WHERE sku_code=$1`,
        [cat.skuCode]), /check constraint|cat_sku_counters/i);
  }

  await section('An unknown code is told apart from a full one');
  {
    await refuses('an unknown code says it is unknown',
      () => skus.allocate('999'), /No SKU counter/i);
    await refuses('and a malformed one says that instead',
      () => skus.allocate('10'), /not a Material\+Category code|three digits/i);
  }

  /* ------------------------------------------------- SKU parsing ------- */
  await section('Parsing a SKU keeps the prefix and reads the numeric');
  {
    eq('a live Shopify SKU', splitSku('WGS-100001'),
      { raw: 'WGS-100001', prefix: 'WGS', digits: '100001', skuCode: '100', count: 1 });
    eq('an event SKU with a longer prefix', splitSku('WLPOS-210022'),
      { raw: 'WLPOS-210022', prefix: 'WLPOS', digits: '210022', skuCode: '210', count: 22 });
    eq('the other event prefix', splitSku('SPPOS-400001').prefix, 'SPPOS');
    eq('a generated one', splitSku('WLS-100056'),
      { raw: 'WLS-100056', prefix: 'WLS', digits: '100056', skuCode: '100', count: 56 });

    /* The malformed value found in the real export: "The Deluxe Five -
       Bamboo" carries `'50`. Parsed, not crashed on, and not six digits -- so
       it yields no code and no count rather than a wrong one. */
    eq('the malformed real-world value yields no code',
      splitSku("'50"), { raw: "'50", prefix: "'", digits: '50', skuCode: null, count: null });
    eq('and something with no digits at all yields nothing',
      splitSku('no digits here').digits, null);
  }

  await section('Rollback returns an unused number rather than spending it');
  {
    const cat = await codeOf('Silk', 'Square Silk Scarf');
    const before = await skus.preview(cat.sku_code);
    /* A creation that fails after allocating: the legacy name collides. */
    await items.create({
      name: 'Square One', categoryId: cat.id, legacyItemName: 'Shared Legacy' });
    await refuses('the second creation fails on the legacy name',
      () => items.create({
        name: 'Square Two', categoryId: cat.id, legacyItemName: 'shared legacy' }),
      /legacy name/i);
    const after = await skus.preview(cat.sku_code);
    eq('and the number it had taken is back',
      Number(after.sku!.slice(-3)), Number(before.sku!.slice(-3)) + 1);
  }

  await section('Retired pairs cannot take new items');
  {
    const wool = (await materials.materials()).find((m) => m.name === 'Wool')!;
    const cat = await materials.createCategory(wool.id, 'Retired Soon');
    await materials.retireCategory(cat.id);
    await refuses('a retired category is refused',
      () => items.create({ name: 'Too Late', categoryId: cat.id }), /retired/i);
  }

  await query(`TRUNCATE cat_items, cat_sku_counters, cat_categories, cat_materials
               RESTART IDENTITY CASCADE`);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
