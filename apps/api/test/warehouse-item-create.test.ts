/**
 * Creating an item in PostgreSQL: allocation, concurrency, and the two ways
 * a SKU could be destroyed.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-item-create.test.ts
 *
 * Phase 5 step 2f. `warehouse-item-master.test.ts` proves the allocator; this
 * proves the **Warehouse's creation path over it** — the service a screen
 * will call — and the properties that only matter once a person is pressing
 * a button:
 *
 *   · a preview shows a number without taking it
 *   · two people creating at once get two numbers, never one
 *   · two people creating the SAME NAME at once -- one wins, and the loser
 *     does not spend a number on the way out
 *   · an existing SKU is never regenerated, renumbered or overwritten
 *   · every prefix in live use survives verbatim
 *   · a failure anywhere returns the number
 *
 * **Nothing here is wired to a route.** `POST /warehouse/items` still writes
 * to the sheet. That is deliberate and is the reason exactly one system
 * allocates SKUs at any moment.
 *
 * **This rewrites the catalogue tables.** Scratch database only.
 */
import { CatalogueSkuService, format, splitSku, NEW_SKU_PREFIX }
  from '../src/modules/catalogue/sku.service';
import { CatalogueItemsService } from '../src/modules/catalogue/items.service';
import { CatalogueMaterialsService } from '../src/modules/catalogue/materials.service';
import { WarehouseItemCreator } from '../src/modules/warehouse/write/item-creator';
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

const skus = new CatalogueSkuService();
const items = new CatalogueItemsService(skus);
const materials = new CatalogueMaterialsService(skus);
const creator = new WarehouseItemCreator(items, skus);

/** The counter's current value for a block, read without touching it. */
const counterOf = async (code: string) =>
  Number((await one<any>(
    `SELECT next_value FROM cat_sku_counters WHERE sku_code = $1`, [code]))!.next_value);

async function wipe() {
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM cat_item_skus`);
  await query(`DELETE FROM cat_items`);
  await query(`DELETE FROM cat_sku_counters`);
  /*
   * The migrations seed 131 name decisions and a kind rule, each pointing
   * at a category by its three-digit code. This suite replaces the whole
   * catalogue with one it builds itself, so those references have to go
   * first or the delete below is refused by the foreign key.
   *
   * Cleared rather than worked around. They are seeded reference data in a
   * scratch database, and the alternative — leaving the seeded categories
   * in place — would mean this suite's figures depended on what the seed
   * happened to contain.
   */
  await query(`DELETE FROM wh_ledger_name_decisions`);
  await query(`DELETE FROM wh_ledger_kind_rules`);
  await query(`DELETE FROM cat_categories`);
  await query(`DELETE FROM cat_materials`);
}

async function main() {
  await wipe();

  /* A catalogue built the way the real one is: materials, then pairs, each
     pair allocated its own three-digit code by the same service a screen
     would call. Nothing here is a hand-written code. */
  const silk = await materials.createMaterial('Silk');
  const bamboo = await materials.createMaterial('Bamboo');
  const square = await materials.createCategory(silk.id, 'Square Silk Scarf');
  const scarf = await materials.createCategory(bamboo.id, 'Scarf');
  const cap = await materials.createCategory(bamboo.id, 'Innercap');

  await section('The pairs own their codes, and the codes are allocated');
  {
    check('every pair has a three-digit code',
      [square, scarf, cap].every((c) => /^[0-9]{3}$/.test(c.skuCode)));
    check('and they are distinct',
      new Set([square.skuCode, scarf.skuCode, cap.skuCode]).size === 3,
      [square.skuCode, scarf.skuCode, cap.skuCode].join(', '));
    check('the hundreds digit is the material\'s own code',
      square.skuCode[0] === String(silk.code)
      && scarf.skuCode[0] === String(bamboo.code));
    check('two pairs under one material differ below the hundreds',
      scarf.skuCode !== cap.skuCode && scarf.skuCode[0] === cap.skuCode[0]);
  }

  await section('A preview shows a number without taking it');
  {
    const before = await counterOf(square.skuCode);
    const p1 = await creator.preview({ categoryId: square.id, name: 'Aurelia' });
    const p2 = await creator.preview({ categoryId: square.id, name: 'Aurelia' });
    const after = await counterOf(square.skuCode);

    eq('the same number twice', p1.sku, p2.sku);
    eq('and the counter has not moved', after, before);
    eq('it is the pair\'s own block',
      p1.sku, format(NEW_SKU_PREFIX, square.skuCode, before));
    eq('with the pair named so the screen can show it',
      [p1.material, p1.category], ['Silk', 'Square Silk Scarf']);
    check('nothing blocks it', p1.blocked === null);
    check('and the name is free', p1.nameTaken === false);
  }

  await section('Creating takes the number the preview showed');
  {
    const shown = (await creator.preview({ categoryId: square.id, name: 'Aurelia' })).sku;
    const made = await creator.create({ categoryId: square.id, name: 'Aurelia' });
    eq('the SKU is the one on the screen', made.sku, shown);
    eq('under its own pair', [made.materialName, made.categoryName],
      ['Silk', 'Square Silk Scarf']);
    eq('and the counter advanced by exactly one',
      await counterOf(square.skuCode), Number(shown!.slice(-3)) + 1);

    const back = await one<any>(
      `SELECT sku, sku_prefix, sku_digits, legacy_item_code
         FROM cat_items WHERE id = $1`, [made.id]);
    eq('as stored, prefix and digits derived not duplicated',
      [back.sku, back.sku_prefix, back.sku_digits],
      [shown, `${NEW_SKU_PREFIX}-`, shown!.replace(`${NEW_SKU_PREFIX}-`, '')]);
    /* The retired identifier is not invented for a new item. */
    check('and no Google Sheets item code is fabricated',
      back.legacy_item_code === null);
  }

  await section('The preview says when a name is already taken');
  {
    const p = await creator.preview({ categoryId: square.id, name: 'Aurelia' });
    check('the clash is visible before the button', p.nameTaken === true);
    const spaced = await creator.preview(
      { categoryId: square.id, name: '  aurelia   ' });
    check('and spacing and case do not hide it', spaced.nameTaken === true);
  }

  await section('One item per name, enforced by the database');
  {
    await refuses('the same name is refused',
      () => creator.create({ categoryId: square.id, name: 'Aurelia' }),
      /already exists/i);
    await refuses('and so is the same name typed differently',
      () => creator.create({ categoryId: scarf.id, name: 'aurelia' }),
      /already exists/i);
    await refuses('a double space is the same name too',
      () => creator.create({ categoryId: scarf.id, name: 'Aurelia  ' }),
      /already exists/i);

    /* The rule and the reason, together: the ledger joins on the name. */
    const before = await counterOf(scarf.skuCode);
    try { await creator.create({ categoryId: scarf.id, name: 'AURELIA' }); } catch { /* expected */ }
    eq('and a refused creation spends no number',
      await counterOf(scarf.skuCode), before);
  }

  await section('Two creations at once get two numbers');
  {
    const before = await counterOf(cap.skuCode);
    const made = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        creator.create({ categoryId: cap.id, name: `Cap ${i}` })));
    const got = made.map((m) => m.sku!).sort();
    eq('twelve items, twelve SKUs', new Set(got).size, 12);
    eq('consecutive from where the counter stood', got,
      Array.from({ length: 12 }, (_, i) =>
        format(NEW_SKU_PREFIX, cap.skuCode, before + i)).sort());
    eq('and the counter moved by exactly twelve',
      await counterOf(cap.skuCode), before + 12);
  }

  await section('Two people creating the SAME name at once');
  {
    /*
     * The race the unique index exists for. Both allocate -- they serialise
     * on the counter's row lock and get different numbers -- then both try to
     * insert the same name. One commits; the other's insert waits on the
     * index, finds the row, and rolls back.
     *
     * The property worth proving is the second half: the loser must not leave
     * its number spent. A gap here would be invisible and permanent.
     */
    const before = await counterOf(scarf.skuCode);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        creator.create({ categoryId: scarf.id, name: 'Contested Name' })));

    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    eq('exactly one wins', won.length, 1);
    eq('and four are refused', lost.length, 4);
    check('each refusal says why',
      lost.every((r: any) => /already exists/i.test(String(r.reason?.message))));

    eq('one row exists for that name',
      Number((await one<any>(
        `SELECT count(*)::int n FROM cat_items WHERE name = 'Contested Name'`))!.n), 1);
    eq('and exactly one number was spent',
      await counterOf(scarf.skuCode), before + 1);
  }

  await section('Two blocks allocate independently and do not interfere');
  {
    const squareBefore = await counterOf(square.skuCode);
    const capBefore = await counterOf(cap.skuCode);
    await Promise.all([
      ...Array.from({ length: 6 }, (_, i) =>
        creator.create({ categoryId: square.id, name: `Parallel Square ${i}` })),
      ...Array.from({ length: 6 }, (_, i) =>
        creator.create({ categoryId: cap.id, name: `Parallel Cap ${i}` })),
    ]);
    eq('the Silk block moved by six',
      await counterOf(square.skuCode), squareBefore + 6);
    eq('the Bamboo block moved by six, and only by six',
      await counterOf(cap.skuCode), capBefore + 6);
  }

  /* ------------------------------------------- the existing SKUs ----- */

  await section('Every prefix in live use survives exactly');
  {
    /*
     * The four prefixes the real catalogue holds today. The whole point of
     * `adopt` is that it has no path to the generator, so each of these goes
     * in as the string it is.
     */
    /* The block is the one the pair was ALLOCATED, read back rather than
       typed: codes are allocated, not computed, and the first draft of this
       test hardcoded 320 and was refused by the very rule that says so. */
    const block = square.skuCode;
    const live: Array<[string, string, string]> = [
      [`WGS-${block}001`, 'Adopted WGS', square.id],
      [`WLPOS-${block}002`, 'Adopted WLPOS', square.id],
      [`SPPOS-${block}003`, 'Adopted SPPOS', square.id],
      /*
       * Well above the counter, unlike the three above it.
       *
       * `WLS-` is the prefix the generator itself issues, so a low number
       * under it is one this block has already handed out — the first draft
       * used 004 and was refused as "already belongs to another item",
       * which is the unique index doing exactly its job. The other three
       * prefixes can sit on low numbers precisely because the index is on
       * the whole string and `WGS-100001` is not `WLS-100001`.
       */
      [`WLS-${block}801`, 'Adopted WLS', square.id],
    ];
    for (const [sku, name, categoryId] of live) {
      const got = await items.adopt({ sku, name, categoryId });
      eq(`${sku} is stored verbatim`, got.sku, sku);
      eq('  with its own prefix kept distinct',
        got.skuPrefix, splitSku(sku).prefix + '-');
    }

    const stored = await query<any>(
      `SELECT sku, sku_prefix FROM cat_items
        WHERE name LIKE 'Adopted %' ORDER BY sku`);
    eq('four prefixes, four distinct values',
      new Set(stored.map((r) => r.sku_prefix)).size, 4);
    check('and none was normalised towards another',
      stored.every((r) => r.sku.startsWith(r.sku_prefix)));
  }

  await section('An existing SKU is never regenerated or overwritten');
  {
    const existing = await one<any>(
      `SELECT id, sku FROM cat_items WHERE sku = $1`, [`WGS-${square.skuCode}001`]);

    /* Creating more items in the same block must not touch it. */
    await creator.create({ categoryId: square.id, name: 'After Adoption' });
    const after = await one<any>(
      `SELECT sku FROM cat_items WHERE id = $1`, [existing.id]);
    eq('the adopted SKU is unchanged', after.sku, `WGS-${square.skuCode}001`);

    await refuses('and the same SKU cannot be taken by a second item',
      () => items.adopt({
        sku: `WGS-${square.skuCode}001`, name: 'Impostor', categoryId: square.id }),
      /already belongs|never reassigned/i);
  }

  await section('Adopting drags the counter forward, never backward');
  {
    const before = await counterOf(square.skuCode);
    /* A number far ahead of the counter. */
    await items.adopt({
      sku: `WGS-${square.skuCode}900`, name: 'Far Ahead', categoryId: square.id });
    const ahead = await counterOf(square.skuCode);
    check('a higher adopted number raises it', ahead === 901, String(ahead));

    /* And one far behind must not pull it back. */
    await items.adopt({
      sku: `WLPOS-${square.skuCode}005`, name: 'Far Behind', categoryId: square.id });
    eq('a lower one leaves it alone', await counterOf(square.skuCode), ahead);

    const next = await creator.create({ categoryId: square.id, name: 'After Far Ahead' });
    eq('so the next generated SKU cannot collide with either',
      next.sku, format(NEW_SKU_PREFIX, square.skuCode, 901));
    check('and it is above every adopted number in the block',
      Number(next.sku!.slice(-3)) > 900);
    void before;
  }

  /* -------------------------------------------------- failure paths -- */

  await section('A failure returns the number rather than spending it');
  {
    const before = await counterOf(scarf.skuCode);
    await refuses('a creation with no name is refused',
      () => creator.create({ categoryId: scarf.id, name: '   ' }), /needs a name/i);
    eq('and nothing was allocated', await counterOf(scarf.skuCode), before);

    await refuses('a creation with no pair is refused',
      () => creator.create({ categoryId: '', name: 'Nowhere' }),
      /Material and Category/i);
    eq('still nothing allocated', await counterOf(scarf.skuCode), before);

    await refuses('an unknown pair is refused',
      () => creator.create({
        categoryId: '00000000-0000-0000-0000-000000000000', name: 'Ghost' }),
      /No such category|No such Material/i);
    eq('and still nothing', await counterOf(scarf.skuCode), before);
  }

  await section('A retired pair takes no new items');
  {
    const doomed = await materials.createCategory(bamboo.id, 'Retired Pair');
    const before = await counterOf(doomed.skuCode);
    await materials.retireCategory(doomed.id);

    await refuses('creating under it is refused',
      () => creator.create({ categoryId: doomed.id, name: 'Too Late' }), /retired/i);
    eq('and its counter is untouched', await counterOf(doomed.skuCode), before);

    const p = await creator.preview({ categoryId: doomed.id, name: 'Too Late' })
      .catch((e) => e);
    check('the preview refuses it too, before the button',
      /retired/i.test(String((p as any)?.message)));
  }

  await section('A full block fails loudly, not into four digits');
  {
    const full = await materials.createCategory(silk.id, 'Nearly Full');
    await query(
      `UPDATE cat_sku_counters SET next_value = 999 WHERE sku_code = $1`,
      [full.skuCode]);

    const last = await creator.create({ categoryId: full.id, name: 'The Last One' });
    eq('999 is issuable', last.sku, format(NEW_SKU_PREFIX, full.skuCode, 999));
    check('and it is still three digits', /^[A-Z]+-[0-9]{6}$/.test(last.sku!));

    await refuses('the thousandth is refused',
      () => creator.create({ categoryId: full.id, name: 'One Too Many' }),
      /exhausted|full/i);

    const p = await creator.preview({ categoryId: full.id, name: 'One Too Many' });
    check('and the preview says the block is full', !!p.blocked && p.sku === null,
      String(p.blocked));
    eq('with nothing created', Number((await one<any>(
      `SELECT count(*)::int n FROM cat_items WHERE name = 'One Too Many'`))!.n), 0);
  }

  await section('The counter survives a restart, because it is a row');
  {
    /* A fresh service instance holds no state of its own: the number comes
       from the table, which is what makes a redeploy harmless. */
    const fresh = new WarehouseItemCreator(
      new CatalogueItemsService(new CatalogueSkuService()), new CatalogueSkuService());
    const expected = await counterOf(cap.skuCode);
    const made = await fresh.create({ categoryId: cap.id, name: 'After Restart' });
    eq('it continues where the table says',
      made.sku, format(NEW_SKU_PREFIX, cap.skuCode, expected));
  }

  await section('Deleting the highest item does not free its number');
  {
    const before = await counterOf(cap.skuCode);
    const made = await creator.create({ categoryId: cap.id, name: 'Short Lived' });
    await query(`DELETE FROM cat_items WHERE id = $1`, [made.id]);
    const next = await creator.create({ categoryId: cap.id, name: 'The Next One' });
    check('the next item gets a new number, not the deleted one',
      next.sku !== made.sku, `${made.sku} / ${next.sku}`);
    eq('the counter kept going', await counterOf(cap.skuCode), before + 2);
  }

  await wipe();
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
