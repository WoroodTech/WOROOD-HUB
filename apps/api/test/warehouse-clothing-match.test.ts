/**
 * Matching a Shopify line to a catalogue item when the SKUs do not line up.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-clothing-match.test.ts
 *
 * Scarves share a structured SKU with Shopify, so matching them is a map
 * lookup. Clothing does not: those items came over from the sheet with an
 * Item Code and no SKU of their own, while the Shopify variant carries
 * whatever string whoever listed it typed — very often that same code, and
 * sometimes nothing at all. The patch screen said "not in the catalogue"
 * next to items that plainly were.
 *
 * Two more exact attempts are added and no new guessing. What this suite is
 * mostly about is the refusals:
 *
 *   · an Item Code never answers for an item that has a SKU of its own;
 *   · two possible answers are never one answer;
 *   · a confirmed answer is an **alias**, never a merge, and never takes a
 *     code off the item that already holds it.
 *
 * **This rewrites the catalogue tables.** Scratch only.
 */
import {
  buildMatchSources, matchShopifyLine, norm,
} from '../src/modules/warehouse/write/clothing-match';
import { WarehouseOrdersService } from '../src/modules/warehouse/orders.service';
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

/* The catalogue this suite matches against: two scarves with real SKUs,
   three clothing items with an Item Code and nothing else. */
const CATALOGUE = [
  { sku: 'WGS-210007', code: 'SC-7', name: 'Cool Mint Bamboo Scarf' },
  { sku: 'WGS-210008', code: 'SC-8', name: 'Deep Maroon Printed Cotton' },
  { sku: '', code: 'CL-100', name: 'Linen Shirt Beige' },
  { sku: '', code: 'CL-101', name: 'Linen Shirt Olive' },
  /* The collision: two clothing items given the same code years apart. */
  { sku: '', code: 'CL-200', name: 'Cotton Abaya Black' },
  { sku: '', code: 'CL-200', name: 'Cotton Abaya Navy' },
  /* A colour that names two items, which is why the prefix matcher has
     always refused to answer. */
  { sku: '', code: 'CL-300', name: 'Deep Maroon Plain Cotton' },
];

const src = (aliases: { sku: string; name: string }[] = []) =>
  buildMatchSources(CATALOGUE, aliases);

let orders: WarehouseOrdersService;
let keeper: Principal;

async function seed() {
  await query(`DELETE FROM cat_item_skus`);
  await query(`DELETE FROM cat_items`);
  await query(`DELETE FROM cat_sku_counters`);
  /* Seeded decisions and kind rules name a category by its three-digit
     code, and a category cannot go while one of them points at it. */
  await query(`DELETE FROM wh_ledger_name_decisions`);
  await query(`DELETE FROM wh_ledger_kind_rules`);
  await query(`DELETE FROM cat_categories`);
  await query(`DELETE FROM cat_materials`);
  await query(`DELETE FROM core_users WHERE email = 'keeper@test'`);

  keeper = {
    id: (await one<any>(
      `INSERT INTO core_users (email, password_hash, full_name)
       VALUES ('keeper@test','x','Rana') RETURNING id`))!.id,
    email: 'keeper@test', fullName: 'Rana',
  } as Principal;

  await query(`INSERT INTO cat_materials (code, name) VALUES (7,'Linen')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Linen Shirt','700' FROM cat_materials WHERE name='Linen'`);
  await query(`INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ('700',1)`);

  const item = (name: string, sku: string | null, code: string | null) => query(
    `INSERT INTO cat_items (name, material_id, category_id, sku, legacy_item_code)
     SELECT $1, c.material_id, c.id, $2, $3 FROM cat_categories c
      WHERE c.name = 'Linen Shirt'`, [name, sku, code]);

  await item('Linen Shirt Beige', null, 'CL-100');
  await item('Linen Shirt Olive', null, 'CL-101');
  await item('Cool Mint Bamboo Scarf', 'WGS-210007', 'SC-7');
  /* The canonical SKU also lives on `cat_item_skus` for the scarf, as the
     import left it. */
  await query(
    `INSERT INTO cat_item_skus (item_id, sku, is_canonical)
     SELECT id, 'WGS-210007', true FROM cat_items WHERE name = 'Cool Mint Bamboo Scarf'`);

  /* The service, with only what `confirmMatch` uses. */
  orders = new WarehouseOrdersService(
    {} as any, {} as any, { write: async () => undefined } as any);
}

async function main() {
  await seed();

  /* ========================================= the matcher, on its own === */
  section('What is matched, exactly');
  {
    eq('normalising touches case and spacing only',
      norm('  Linen   SHIRT Beige '), 'linen shirt beige');

    const s = src();

    eq('a catalogue SKU answers for its own item',
      matchShopifyLine({ sku: 'WGS-210007', title: 'anything at all' }, s),
      { item: { sku: 'WGS-210007', name: 'Cool Mint Bamboo Scarf' }, how: 'sku', candidates: [] });

    eq('case and spacing on the code do not matter',
      matchShopifyLine({ sku: ' wgs-210007 ', title: '' }, s).how, 'sku');

    const code = matchShopifyLine({ sku: 'CL-100', title: 'Beige Linen Shirt' }, s);
    eq('an Item Code answers for an item with no SKU', code.how, 'code');
    eq('and names that item', code.item?.name, 'Linen Shirt Beige');

    const noSkuName = matchShopifyLine({ sku: '', title: 'Linen Shirt Olive' }, s);
    eq('an exact name answers when Shopify sent no code', noSkuName.how, 'name');
    eq('for that item', noSkuName.item?.name, 'Linen Shirt Olive');

    const variant = matchShopifyLine(
      { sku: '', title: 'Linen Shirt', variantTitle: 'Beige' }, s);
    eq('a title and its variant together are one name', variant.how, 'name');
    eq('and name one item', variant.item?.name, 'Linen Shirt Beige');

    const prefix = matchShopifyLine({ sku: '', title: 'Cool Mint Modal Scarf' }, s);
    eq('the colour prefix still answers where it always did', prefix.how, 'prefix');
    eq('with the item it always gave', prefix.item?.name, 'Cool Mint Bamboo Scarf');
  }

  /* ============================================== what it will not do === */
  section('What it refuses to decide');
  {
    const s = src();

    const shared = matchShopifyLine({ sku: 'CL-200', title: 'Abaya' }, s);
    eq('a code on two items decides nothing', shared.item, null);
    eq('and offers both',
      shared.candidates.map((c) => c.name),
      ['Cotton Abaya Black', 'Cotton Abaya Navy']);

    const colour = matchShopifyLine({ sku: '', title: 'Deep Maroon Scarf' }, s);
    eq('a colour naming two items decides nothing', colour.item, null);
    eq('and offers both of those',
      colour.candidates.map((c) => c.name).sort(),
      ['Deep Maroon Plain Cotton', 'Deep Maroon Printed Cotton']);

    /* `SC-7` is the retired code of an item that has a real SKU. Answering
       from it would let a code decide a line for a product identified by
       something else. */
    const retired = matchShopifyLine({ sku: 'SC-7', title: 'Something else' }, s);
    eq('an Item Code does not answer for an item that has a SKU', retired.item, null);
    eq('and does not pretend to have candidates', retired.candidates, []);

    const bare = matchShopifyLine({ sku: '', title: 'Pink' }, s);
    eq('a bare colour is not a product', bare.item, null);

    const unknownSku = matchShopifyLine(
      { sku: 'ZZ-999', title: 'Linen Shirt Olive' }, s);
    eq('a line with an unrecognised code is not answered from its title',
      unknownSku.item, null);

    const nothing = matchShopifyLine({ sku: '', title: 'Velvet Opera Cloak' }, s);
    eq('and something nobody has heard of is simply unmatched',
      [nothing.item, nothing.how, nothing.candidates.length], [null, 'none', 0]);
  }

  /* ================================================= confirmed aliases == */
  section('A confirmed answer, and what it changes');
  {
    const answered = src([{ sku: 'CL-200', name: 'Cotton Abaya Navy' }]);
    const now = matchShopifyLine({ sku: 'CL-200', title: 'Abaya' }, answered);
    eq('the code that asked now answers', now.how, 'alias');
    eq('with the item somebody chose', now.item?.name, 'Cotton Abaya Navy');

    /* An alias can never displace an item's own SKU. */
    const sneaky = src([{ sku: 'WGS-210007', name: 'Linen Shirt Beige' }]);
    eq('an alias cannot take over a canonical SKU',
      matchShopifyLine({ sku: 'WGS-210007', title: '' }, sneaky).item?.name,
      'Cool Mint Bamboo Scarf');

    /* An alias naming an item the catalogue does not have is ignored. */
    const stale = src([{ sku: 'CL-999', name: 'An Item That Went Away' }]);
    eq('an alias for an item that is gone answers nothing',
      matchShopifyLine({ sku: 'CL-999', title: 'x' }, stale).item, null);
  }

  /* ====================================== confirming, against the table == */
  section('Confirming writes an alias and nothing else');
  {
    const r = await orders.confirmMatch(keeper, {
      sku: 'SHOP-ABAYA-NAVY', item: 'Linen Shirt Olive',
    });
    eq('it says what it saved', [r.ok, r.already, r.item], [true, false, 'Linen Shirt Olive']);

    const row = await one<any>(
      `SELECT s.sku, s.is_canonical, i.name, s.source_file
         FROM cat_item_skus s JOIN cat_items i ON i.id = s.item_id
        WHERE s.sku = 'SHOP-ABAYA-NAVY'`);
    eq('as one more string that item is known by',
      [row.name, row.is_canonical, row.source_file],
      ['Linen Shirt Olive', false, 'shopify-match']);

    const item = await one<any>(
      `SELECT COALESCE(sku,'') AS sku, legacy_item_code
         FROM cat_items WHERE name = 'Linen Shirt Olive'`);
    eq('the item itself is untouched', [item.sku, item.legacy_item_code], ['', 'CL-101']);

    const again = await orders.confirmMatch(keeper, {
      sku: 'SHOP-ABAYA-NAVY', item: 'Linen Shirt Olive',
    });
    eq('saying it twice is not an error', [again.ok, again.already], [true, true]);
    eq('and does not write it twice',
      Number((await one<any>(
        `SELECT count(*) n FROM cat_item_skus WHERE sku = 'SHOP-ABAYA-NAVY'`))!.n),
      1);

    const count = Number((await one<any>(
      `SELECT count(*) n FROM cat_items WHERE merged_into IS NULL`))!.n);
    eq('and no item was merged into another', count, 3);
  }

  /* ============================================== what confirming refuses */
  section('What confirming will not do');
  {
    await refuses('a code that names another item is not taken off it',
      () => orders.confirmMatch(keeper, {
        sku: 'SHOP-ABAYA-NAVY', item: 'Linen Shirt Beige',
      }), /already the code for "Linen Shirt Olive"/);

    await refuses('nor is a canonical SKU',
      () => orders.confirmMatch(keeper, {
        sku: 'WGS-210007', item: 'Linen Shirt Beige',
      }), /already the code for "Cool Mint Bamboo Scarf"/);

    await refuses('an item the catalogue does not have is not created here',
      () => orders.confirmMatch(keeper, {
        sku: 'SHOP-NEW', item: 'Velvet Opera Cloak',
      }), /is not an item in the catalogue/);

    await refuses('a line with no code has nothing to save',
      () => orders.confirmMatch(keeper, { sku: '  ', item: 'Linen Shirt Beige' }),
      /carries no Shopify code/);

    await refuses('and an answer has to name an item',
      () => orders.confirmMatch(keeper, { sku: 'SHOP-X', item: '' }),
      /Choose which item it is/);

    eq('nothing was written by any of that',
      Number((await one<any>(
        `SELECT count(*) n FROM cat_item_skus WHERE source_file = 'shopify-match'`))!.n),
      1);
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
