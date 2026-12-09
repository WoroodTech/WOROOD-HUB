/**
 * Reading a date out of a PostgreSQL ledger.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-ledger-dates.test.ts
 *
 * ## The defect this exists to prevent
 *
 * `parseSheetDate` lived under `sheets/`, was named for the spreadsheet, and
 * understood the shapes a spreadsheet returns: a serial number, or text like
 * `15 Nov 2026`. When the reader was switched to PostgreSQL nobody asked
 * whether it could read what PostgreSQL returns, and it could not:
 * `wh_movements.business_date` comes back as a JavaScript `Date`, which
 * matched none of its shapes and parsed as `null`.
 *
 * Every caller is written `if (!d || d < since) continue;`, so a null date is
 * a skipped row. Four call sites filter on it -- the dashboard's movement
 * trend, the insights run-out forecast, and both of the reports' date ranges
 * -- which means that since the cutover all four were quietly answering from
 * no rows at all. Nothing failed; the charts were simply empty.
 *
 * Confirmed against the production rehearsal before the fix: every movement
 * read back parsed to null.
 *
 * The serial and text cases stay, and are asserted here too. 35,520 imported
 * rows carry `source_date_raw` exactly as the workbook held it, and the
 * reader falls back to that cell wherever the date never parsed -- so a
 * reader of this ledger still meets a Sheets serial, long after the last
 * write to Google.
 *
 * **This rewrites the warehouse and catalogue tables.** Scratch only.
 */
import { DateTime } from 'luxon';
import { parseLedgerDate, ledgerDate, WAREHOUSE_TZ }
  from '../src/modules/warehouse/dates';
import { WarehousePgReader } from '../src/modules/warehouse/read/warehouse-pg.reader';
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { WarehouseDashboardService } from '../src/modules/warehouse/dashboard.service';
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

const SCARF = 'Dusty  Blush Square Silk';
let actor: Principal;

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

  await query(`INSERT INTO cat_materials (code, name) VALUES (3,'Silk')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Square Silk Scarf','320' FROM cat_materials WHERE name='Silk'`);
  await query(
    `INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ('320',1)`);
  await query(
    `INSERT INTO cat_items (name, material_id, category_id, sku)
     SELECT $1, c.material_id, c.id, 'WGS-320001'
       FROM cat_categories c WHERE c.name = 'Square Silk Scarf'`, [SCARF]);
  await query(`UPDATE wh_serials SET next_value = 1 WHERE scope = 'receiving'`);
}

async function main() {
  await seed();

  await section('Every shape the ledger holds a date in');
  {
    const asDate = parseLedgerDate(new Date('2026-07-31T00:00:00Z'));
    check('a JavaScript Date, which is what PostgreSQL returns',
      !!asDate && asDate.toFormat('yyyy-LL-dd') === '2026-07-31',
      String(asDate));

    const serial = parseLedgerDate(46348);
    check('a Sheets serial, which the imported raw cells still carry',
      !!serial && serial.isValid, String(serial));

    const asText = parseLedgerDate('15 Nov 2026');
    check('text the Apps Script wrote',
      !!asText && asText.toFormat('yyyy-LL-dd') === '2026-11-15', String(asText));

    const iso = parseLedgerDate('2026-11-15');
    check('and an ISO day',
      !!iso && iso.toFormat('yyyy-LL-dd') === '2026-11-15', String(iso));

    eq('nothing is nothing', parseLedgerDate(null), null);
    eq('and so is a blank cell', parseLedgerDate('   '), null);

    eq('it reads in Cairo, where the warehouse is', WAREHOUSE_TZ, 'Africa/Cairo');
    eq('and writes the day-first order Egypt uses',
      ledgerDate(DateTime.fromISO('2026-11-15', { zone: WAREHOUSE_TZ })),
      '15/11/2026');
  }

  await section('A movement posted today reaches the dashboard');
  {
    /*
     * The end-to-end form of the same claim, and the one that actually
     * broke: post a movement, then ask the screen that filters by date
     * whether it can see it. Before the fix this answered with an empty
     * trend however much had been posted.
     */
    const reader = new WarehousePgReader();
    await new WarehousePgLedgerWriter().post(actor, {
      type: 'RECEIVING', warehouse: 'WH-01',
      lines: [{ item: SCARF, quantity: 7 }],
    }, false);

    const movements = await reader.movements({ limit: 50 });
    eq('the reader sees it', movements.length, 1);
    check('and its date is a value the parser understands',
      parseLedgerDate(movements[0].date)?.isValid === true,
      String(movements[0].date));

    const trend = await new WarehouseDashboardService(reader).movementTrend(60);
    const days = (trend as any)?.days ?? trend;
    const text = JSON.stringify(days);
    check('the movement trend is not empty', text.includes('7'), text);
  }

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
