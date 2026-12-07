/**
 * The legacy item-name report, against a ledger built to be awkward.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-item-names.test.ts
 *
 * The fixture is small and deliberately nasty: a name that is in the items tab
 * and a name that is not, the same name typed three ways, a row with a date
 * the parser cannot read, movements spread across places, and a name already
 * decided. Every one of those is a thing §6c says the report must surface, and
 * on the Real Sheet they will arrive together rather than one at a time.
 *
 * The properties worth proving are about what the report does NOT do — it does
 * not merge variants, does not guess at unknown names, does not drop undated
 * rows, and writes nothing — because those are the ways a name resolution
 * loses data quietly.
 */
import { query, one, closeDb } from '../src/common/db';
import { buildReport, normaliseName, NameRow } from '../src/modules/warehouse/migration/item-name-report';
import { TX, TX_TAB, ITEMS, ITEMS_TAB } from '../src/modules/warehouse/sheets/tabs';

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

/** A ledger row in sheet column order, as staging holds it. */
function tx(f: {
  date?: string; item?: string; in?: number; out?: number;
  warehouse?: string; location?: string; kind?: string;
}): string[] {
  const a = new Array(15).fill('');
  a[TX.date] = f.date ?? '';
  a[TX.itemName] = f.item ?? '';
  a[TX.stockIn] = f.in === undefined ? '' : String(f.in);
  a[TX.stockOut] = f.out === undefined ? '' : String(f.out);
  a[TX.warehouse] = f.warehouse ?? '';
  a[TX.location] = f.location ?? '';
  a[TX.kind] = f.kind ?? '';
  return a;
}

function itemRow(description: string): string[] {
  const a = new Array(12).fill('');
  a[ITEMS.description] = description;
  return a;
}

async function stage(runId: string, tab: string, rows: string[][], from = 1) {
  for (let i = 0; i < rows.length; i++) {
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,$2,$3,$4::jsonb)`,
      [runId, tab, from + i, JSON.stringify(rows[i])]);
  }
}

const find = (rows: NameRow[], name: string) => rows.find((r) => r.item_name === name)!;

async function main() {
  await query(`DELETE FROM wh_item_name_map_dev`);

  const runId = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ('test','fixture') RETURNING id`))!.id as string;

  /* ------------------------------------------------------- the fixture -- */
  const header = new Array(15).fill('');
  header[TX.itemName] = 'Item Name';
  header[TX.date] = 'Date';

  await stage(runId, TX_TAB, [
    header,
    /* In the items tab, two places, two kinds. */
    tx({ date: '01/03/2026', item: 'Moon Dust Scarf', in: 10, warehouse: 'WH-01', kind: 'Receiving' }),
    tx({ date: '05/03/2026', item: 'Moon Dust Scarf', out: 4, warehouse: 'WH-02', location: 'Local', kind: 'NEW ORDER' }),
    tx({ date: '09/03/2026', item: 'Moon Dust Scarf', out: 2, warehouse: 'WH-02', location: 'Local', kind: 'NEW ORDER' }),
    /* The same name with a double space — a different key in the ledger. */
    tx({ date: '11/03/2026', item: 'Moon Dust  Scarf', in: 3, warehouse: 'WH-01', kind: 'Receiving' }),
    /* And again in a different case. */
    tx({ date: '12/03/2026', item: 'moon dust scarf', out: 1, warehouse: 'WH-02', location: 'Local', kind: 'NEW ORDER' }),
    /* Not in the items tab at all, and carrying real stock. */
    tx({ date: '02/03/2026', item: 'Orphan Wrap', in: 40, warehouse: 'WH-01', kind: 'Receiving' }),
    tx({ date: '15 Nov 2026', item: 'Orphan Wrap', out: 5, warehouse: 'WH-02', location: 'Global', kind: 'NEW ORDER' }),
    /* A date in no format the parser knows. The row still counts. */
    tx({ date: 'last tuesday', item: 'Orphan Wrap', out: 1, warehouse: 'WH-02', location: 'Global', kind: 'NEW ORDER' }),
    /* A name that will already have been decided. */
    tx({ date: '03/03/2026', item: 'Retired Shawl', in: 7, warehouse: 'WH-03', kind: 'Receiving' }),
    /* Blank item name — not a name, and not an error either. */
    tx({ date: '04/03/2026', item: '', in: 1, warehouse: 'WH-01' }),
  ]);

  await stage(runId, ITEMS_TAB, [
    itemRow('Description'),
    itemRow('Moon Dust Scarf'),
  ], 2);

  await query(
    `INSERT INTO wh_item_name_map_dev (legacy_name, decision, note)
     VALUES ('Retired Shawl','CREATE_RETIRED','not sold since 2024')`);

  const rows = await buildReport(runId, 'wh_item_name_map_dev');

  /* --------------------------------------------------------- the shape -- */
  await section('Every name the ledger holds, and nothing else');
  {
    eq('one row per distinct name, exactly as written',
      rows.map((r) => r.item_name).sort(),
      ['Moon Dust  Scarf', 'Moon Dust Scarf', 'Orphan Wrap', 'Retired Shawl', 'moon dust scarf']);
    check('the header row is not reported as a name',
      !rows.some((r) => r.item_name === 'Item Name'));
    check('a row with no item name is not a name',
      !rows.some((r) => r.item_name === ''));
    eq('names are ordered by how much rests on them', rows[0].item_name, 'Moon Dust Scarf');
  }

  await section('The arithmetic a decision rests on');
  {
    const moon = find(rows, 'Moon Dust Scarf');
    eq('rows counted', moon.rows, 3);
    eq('stock in summed', moon.qty_in, 10);
    eq('stock out summed', moon.qty_out, 6);
    /* The number that makes an unmatched name expensive: what the balance
       would change by if the rows were excluded. */
    eq('net is in less out', moon.net, 4);
    eq('the kinds that used it', moon.kinds, ['NEW ORDER', 'Receiving']);

    /* Largest movement first, by magnitude: a name's biggest place is the one
       somebody deciding about it needs to see, whichever way it points. */
    eq('every place it appears, with its own net, biggest first',
      moon.places,
      [{ warehouse: 'WH-01', location: '', net: 10 },
       { warehouse: 'WH-02', location: 'Local', net: -6 }]);

    eq('first seen', moon.first_seen, '2026-03-01');
    eq('last seen', moon.last_seen, '2026-03-09');
  }

  await section('A date the parser cannot read is counted, not dropped');
  {
    const orphan = find(rows, 'Orphan Wrap');
    eq('all three rows are counted', orphan.rows, 3);
    /* The row still contributes to the balance — the quantity is readable
       even when the date is not, and dropping it would understate exactly
       the figure the reconciliation checks. */
    eq('and all three to the net', orphan.net, 34);
    eq('the unreadable one is reported as such', orphan.undated_rows, 1);
    /* `15 Nov 2026` is a shape the sheet really holds and the parser really
       accepts, so it must not land in undated_rows. */
    eq('a text date the parser does know is read', orphan.last_seen, '2026-11-15');
    eq('and the range starts at the readable earliest', orphan.first_seen, '2026-03-02');
  }

  await section('Variants are reported, never merged');
  {
    const spaced = find(rows, 'Moon Dust  Scarf');
    const lower = find(rows, 'moon dust scarf');
    const moon = find(rows, 'Moon Dust Scarf');

    eq('the double-spaced name keeps its own row and its own figures',
      [spaced.rows, spaced.net], [1, 3]);
    eq('so does the lower-case one', [lower.rows, lower.net], [1, -1]);
    /* Three strings, three keys, three rows — because that is what the
       ledger joins on. Merging them here would hide the decision. */
    eq('each names the others as variants',
      moon.variants_normalised, ['Moon Dust  Scarf', 'moon dust scarf']);
    eq('reported from every side', spaced.variants_normalised,
      ['Moon Dust Scarf', 'moon dust scarf']);
    check('a name with no twin reports none',
      find(rows, 'Orphan Wrap').variants_normalised.length === 0);

    eq('case, spacing and punctuation are what make a variant',
      normaliseName('Moon-Dust   SCARF!'), normaliseName('moon dust scarf'));
    check('two genuinely different names are not variants',
      normaliseName('Moon Dust Scarf') !== normaliseName('Moon Dust Wrap'));
  }

  await section('What is in the catalogue, and what is not');
  {
    check('a name in the items tab is marked so',
      find(rows, 'Moon Dust Scarf').in_items_sheet === true);
    /* The dangerous row: forty pieces of real stock hanging off a string
       that resolves to no item. */
    check('a name absent from it is marked so',
      find(rows, 'Orphan Wrap').in_items_sheet === false);
    check('and a variant is judged on its own exact string, not its family',
      find(rows, 'Moon Dust  Scarf').in_items_sheet === false);
  }

  await section('A settled decision is not asked again');
  {
    eq('the decided name carries its decision',
      find(rows, 'Retired Shawl').decision, 'CREATE_RETIRED');
    check('an undecided name carries none',
      find(rows, 'Orphan Wrap').decision === null);
  }

  await section('The report writes nothing');
  {
    const after = await one<any>(
      `SELECT
         (SELECT COUNT(*) FROM wh_item_name_map_dev)::int AS dev,
         (SELECT COUNT(*) FROM wh_item_name_map)::int     AS real_,
         (SELECT COUNT(*) FROM wh_warehouses)::int        AS warehouses`);
    eq('no decision was invented', after.dev, 1);
    /* A rehearsal must not be able to write a production decision at all. */
    eq('the production decision table is untouched', after.real_, 0);
    eq('and no domain row was created', after.warehouses, 12);
  }

  await section('The decision table refuses a decision that resolves to nothing');
  {
    let refused = false;
    try {
      await query(
        `INSERT INTO wh_item_name_map_dev (legacy_name, decision)
         VALUES ('x','MATCH')`);
    } catch (e: any) { refused = e.code === '23514'; }
    check('MATCH with no item is refused — it looks decided and resolves to nothing',
      refused);

    refused = false;
    try {
      await query(
        `INSERT INTO wh_item_name_map_dev (legacy_name, decision, item_id)
         VALUES ('y','EXCLUDE', gen_random_uuid())`);
    } catch (e: any) { refused = e.code === '23514'; }
    check('EXCLUDE naming an item is refused too', refused);

    refused = false;
    try {
      await query(
        `INSERT INTO wh_item_name_map_dev (legacy_name, decision)
         VALUES ('z','MAYBE')`);
    } catch (e: any) { refused = e.code === '23514'; }
    check('a decision outside the three is refused', refused);
  }

  /* --------------------------------------------------------------- tidy -- */
  await query(`DELETE FROM wh_import_runs WHERE id = $1`, [runId]);
  await query(`DELETE FROM wh_item_name_map_dev`);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
