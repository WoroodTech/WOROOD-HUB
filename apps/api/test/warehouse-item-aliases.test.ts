/**
 * `cat_item_names` — one item, many names (0068).
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-item-aliases.test.ts
 *
 * The Items tab, the ledger and the SKU reference files each spell a product
 * their own way, and before 0068 there were exactly two columns to put a name
 * in, both single-valued and both uniquely indexed. The Items-tab mapper
 * therefore tried to `UPDATE cat_items.legacy_item_name`, which could only do
 * one of two things: nothing at all, or overwrite the key tens of thousands of
 * movements resolve through.
 *
 * So the properties worth proving here are mostly about what must NOT happen:
 *
 *   - a third spelling does not disturb `legacy_item_name`;
 *   - one name can never resolve to two items;
 *   - a merged duplicate's name folds onto its canonical owner rather than
 *     colliding with it;
 *   - recording a name twice is a no-op, not an error, because the mapper is
 *     expected to be re-run;
 *   - a ledger join through `legacy_item_name` resolves exactly as it did.
 *
 * The last one is the regression that matters. A rehearsal that re-ran the
 * mapper and quietly broke 35,000 ledger joins would still reconcile — the
 * projection is built from the ledger, so both sides would move together —
 * and would first be noticed as stock against the wrong product.
 */
import { query, one, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, a: any, b: any) =>
  check(name, JSON.stringify(a) === JSON.stringify(b),
    `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
async function refuses(name: string, fn: () => Promise<unknown>, mentions?: RegExp) {
  try { await fn(); check(name, false, 'it was allowed'); }
  catch (e: any) {
    const msg = String(e?.message ?? e);
    check(name, !mentions || mentions.test(msg), `message was "${msg}"`);
  }
}
const section = (t: string) => console.log(`\n${t}`);

/** The same normalisation the generated column uses. */
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

async function wipe() {
  await query(`TRUNCATE cat_item_names, cat_items, cat_sku_counters,
                        cat_categories, cat_materials RESTART IDENTITY CASCADE`);
}

async function main() {
  await wipe();
  await query(`INSERT INTO cat_materials (code, name) VALUES (2,'Bamboo')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id, 'Innercap', '220' FROM cat_materials WHERE name='Bamboo'`);

  const cat = (await one<any>(`SELECT id, material_id FROM cat_categories LIMIT 1`))!;
  const mk = async (name: string, sku: string, legacy: string | null) =>
    (await one<any>(
      `INSERT INTO cat_items (name, material_id, category_id, sku, legacy_item_name)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [name, cat.material_id, cat.id, sku, legacy]))!.id;

  /* The real shape of the case: one product, four spellings, two of which
     already occupy the two single-valued columns. */
  const black = await mk('Black Bamboo Inner Cap', 'WGS-220003', 'Black Bamboo Inner Cap');
  const white = await mk('White Bamboo Inner Cap', 'WGS-220026', 'White Bamboo Inner Cap');

  const add = (item: string, name: string, source = 'items_tab') => query(
    `INSERT INTO cat_item_names (item_id, name, source) VALUES ($1,$2,$3)
     ON CONFLICT (name_key) DO NOTHING`, [item, name, source]);

  await section('A third spelling has somewhere to go');
  {
    await add(black, 'Black  Innercap --');
    await add(black, 'Black  Innercap Bamboo');
    const names = await query<any>(
      `SELECT name FROM cat_item_names WHERE item_id=$1 ORDER BY name`, [black]);
    eq('both Items-tab spellings are recorded against the one item',
      names.map((n) => n.name), ['Black  Innercap --', 'Black  Innercap Bamboo']);

    const item = (await one<any>(`SELECT legacy_item_name FROM cat_items WHERE id=$1`, [black]))!;
    eq('and legacy_item_name is exactly what it was',
      item.legacy_item_name, 'Black Bamboo Inner Cap');
  }

  await section('The spelling is kept verbatim, the lookup is normalised');
  {
    const row = (await one<any>(
      `SELECT name, name_key FROM cat_item_names WHERE name=$1`, ['Black  Innercap --']))!;
    eq('the double space survives, because that is how the cell reads',
      row.name, 'Black  Innercap --');
    eq('the key collapses it, so a lookup still finds it',
      row.name_key, norm('Black  Innercap --'));
    const found = await one<any>(
      `SELECT item_id FROM cat_item_names
        WHERE name_key = lower(btrim(regexp_replace($1,'\\s+',' ','g')))`,
      ['  BLACK   innercap --  ']);
    eq('found by a differently-spaced, differently-cased spelling',
      found?.item_id, black);
  }

  await section('One name may never mean two items');
  {
    await refuses('a second item cannot claim a name already taken',
      () => query(`INSERT INTO cat_item_names (item_id, name, source)
                   VALUES ($1,'black innercap --','items_tab')`, [white]),
      /duplicate key|unique/i);
    const owner = (await one<any>(
      `SELECT item_id FROM cat_item_names WHERE name_key=$1`, ['black innercap --']))!;
    eq('and the name still belongs to the item that had it', owner.item_id, black);
  }

  await section('Re-running the mapper is a no-op, not an error');
  {
    const before = (await one<any>(`SELECT count(*)::int n FROM cat_item_names`))!.n;
    await add(black, 'Black  Innercap --');
    await add(black, 'BLACK INNERCAP --');
    const after = (await one<any>(`SELECT count(*)::int n FROM cat_item_names`))!.n;
    eq('neither spelling added a row the second time', after, before);
  }

  await section('A merged duplicate folds its name onto the canonical item');
  {
    const dupe = await mk('Black Innercap- Bamboo', 'WLPOS-220003', null);
    await query(`UPDATE cat_items SET merged_into=$2 WHERE id=$1`, [dupe, black]);
    /* What the mapper's INSERT does: COALESCE(merged_into, id). */
    await query(
      `INSERT INTO cat_item_names (item_id, name, source)
       SELECT COALESCE(i.merged_into, i.id), i.name, 'canonical'
         FROM cat_items i WHERE i.id=$1
       ON CONFLICT (name_key) DO NOTHING`, [dupe]);
    const owner = (await one<any>(
      `SELECT item_id FROM cat_item_names WHERE name_key=$1`,
      [norm('Black Innercap- Bamboo')]))!;
    eq('the merged row\'s spelling resolves to the surviving item',
      owner.item_id, black);
    const stillThere = (await one<any>(
      `SELECT name, merged_into FROM cat_items WHERE id=$1`, [dupe]))!;
    eq('and the merged row keeps its own name, undeleted',
      stillThere.name, 'Black Innercap- Bamboo');
  }

  await section('Historical ledger joins are unaffected');
  {
    /* The join `backfill-ledger`, `item-name-mapping` and `transform-qc` all
       make. If 0068 or the mapper had touched legacy_item_name, this is the
       assertion that would have caught it. */
    const hit = await one<any>(
      `SELECT id FROM cat_items WHERE lower(legacy_item_name) = lower($1)`,
      ['Black Bamboo Inner Cap']);
    eq('the ledger name still resolves through legacy_item_name', hit?.id, black);

    const unique = await query<any>(
      `SELECT lower(legacy_item_name) k, count(*)::int n FROM cat_items
        WHERE legacy_item_name IS NOT NULL GROUP BY 1 HAVING count(*) > 1`);
    eq('and legacy_item_name is still unique across items', unique.length, 0);
  }

  await section('The names table never invents an item');
  {
    await refuses('a name for an item that does not exist is refused',
      () => query(`INSERT INTO cat_item_names (item_id, name, source)
                   VALUES (gen_random_uuid(),'Nobody','items_tab')`),
      /foreign key|violates/i);
    await refuses('an unknown source is refused',
      () => query(`INSERT INTO cat_item_names (item_id, name, source)
                   VALUES ($1,'Some Name','guessed')`, [white]),
      /source_known|check/i);
  }

  await wipe();
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
