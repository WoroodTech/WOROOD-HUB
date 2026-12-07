/**
 * Run the read comparison against the Test Sheet, once, and report.
 *
 *   npx tsx src/modules/warehouse/migration/compare-test-sheet.ts
 *   npx tsx src/modules/warehouse/migration/compare-test-sheet.ts --json=out.json
 *
 * Phase 5 step 2c, validated. The comparison mechanism was built and tested
 * against fixtures; this is the first time both implementations answer the
 * **same question about the same real data** and the differences are counted
 * rather than predicted.
 *
 * **Read-only on both sides.** The Sheet is read through the same client
 * every screen reads it with, and PostgreSQL through
 * `readOnly()` — a `BEGIN TRANSACTION READ ONLY` with a statement timeout,
 * so a write is refused by the database rather than by convention. Nothing
 * is written anywhere.
 *
 * It refuses to run against a production database, and it names the
 * spreadsheet it read so a figure can never be quoted without its source.
 */
import { writeFileSync } from 'node:fs';
import { one, closeDb } from '../../../common/db';
import { config } from '../../../common/config';
import { WarehouseSheetClient } from '../sheets/warehouse-sheet.client';
import { WarehouseReaderService } from '../sheets/warehouse-reader.service';
import {
  WarehouseComparingReader, DEFAULT_COMPARE_SETTINGS,
} from '../read/warehouse-comparing.reader';

const args = process.argv.slice(2);
const jsonOut = args.find((a) => a.startsWith('--json='))?.slice(7);
import { PRODUCTION_DB } from './production-guard';

async function main() {
  const db = await one<{ current_database: string }>('SELECT current_database()');
  if (PRODUCTION_DB.test(db!.current_database)) {
    throw new Error(
      `Refusing to run against "${db!.current_database}".`);
  }

  /* Read-only. This command compares; it does not correct. */
  const sheet = new WarehouseSheetClient(undefined, true);
  if (!sheet.configured) {
    throw new Error(
      'No spreadsheet is configured. WAREHOUSE_SPREADSHEET_ID and '
      + 'WAREHOUSE_SA_KEY_B64 are both needed to read the Test Sheet.');
  }

  console.log('\nRead comparison · Test Sheet against PostgreSQL\n');
  console.log(`  spreadsheet  ${sheet.spreadsheetId}`);
  console.log(`  database     ${db!.current_database}`);
  console.log('  Nothing is written. Both sides are read-only.\n');

  const sheets = new WarehouseReaderService(sheet);
  /* Every read compared, and the values logged, because this run is the
     evidence rather than a sample of it. */
  const reader = new WarehouseComparingReader(sheets, {
    ...DEFAULT_COMPARE_SETTINGS,
    sampleRate: 1, maxConcurrent: 1, timeoutMs: 60_000,
    valueSamples: 3, summaryEvery: 0,
  });

  /* The catalogue first: every other read matches items by name, so a
     difference there explains differences everywhere else. */
  const items = await reader.items();
  await reader.settle();
  console.log(`  items                      ${items.length}`);

  const balances = await reader.balances();
  await reader.settle();
  console.log(`  balances                   ${balances.length}`);

  const retired = await reader.balancesIncludingRetired();
  await reader.settle();
  console.log(`  balances incl. retired     ${retired.length}`);

  const places = await reader.warehouses();
  await reader.settle();
  console.log(`  warehouses                 ${places.length}`);

  const movements = await reader.movements({ limit: 2000 });
  await reader.settle();
  console.log(`  movements (newest 2000)    ${movements.length}`);

  const serial = await reader.nextReceivingSerial();
  await reader.settle();
  console.log(`  next receiving serial      ${serial}`);

  /* One item's balances, and one duplicate check, so those two paths are
     exercised against real values rather than only in the suite. */
  if (items.length) {
    await reader.itemBalances(items[0].name);
    await reader.settle();
    await reader.balanceAt(items[0].name, 'WH-02', 'Local');
    await reader.settle();
    console.log(`  item balances / balanceAt  "${items[0].name}"`);
  }
  const withPatch = movements.find((m) => m.patch);
  if (withPatch) {
    await reader.alreadyPosted('patch', withPatch.patch, withPatch.kind);
    await reader.settle();
    console.log(`  alreadyPosted              patch "${withPatch.patch}"`);
  }

  /* Expected to refuse on the PostgreSQL side; compared so the day it stops
     refusing is a day somebody hears about. */
  try { await reader.codingTables(); } catch { /* the Sheet answers it */ }
  await reader.settle();

  /* ------------------------------------------------------------ report */
  const snap = reader.snapshot();
  console.log(`\n  ${snap.comparisons} comparisons run`
    + (snap.dropped ? `, ${snap.dropped} dropped` : '')
    + (snap.skipped ? `, ${snap.skipped} sampled out` : ''));

  const agreed = Object.entries(snap.agreed);
  if (agreed.length) {
    console.log('\n  agreed outright:');
    for (const [method, n] of agreed) console.log(`    ${method} (${n})`);
  }

  const explained = snap.findings.filter((f) => f.category === 'EXPECTED'
    || f.category === 'NOT_MODELLED');
  const unexplained = snap.findings.filter((f) => f.category === 'MISMATCH'
    || f.category === 'PG_MISSING' || f.category === 'PG_EXTRA'
    || f.category === 'PG_ERROR' || f.category === 'PG_TIMEOUT');

  if (explained.length) {
    console.log('\n  explained differences:');
    for (const f of explained) {
      console.log(`    ${String(f.count).padStart(6)}  ${f.method}.${f.field}`
        + `  ${f.cause}`);
    }
  }

  console.log(`\n  UNEXPLAINED: ${snap.unexplained}`);
  if (unexplained.length) {
    for (const f of unexplained) {
      console.log(`    ${String(f.count).padStart(6)}  [${f.category}] `
        + `${f.method}.${f.field}${f.cause ? ` (${f.cause})` : ''}`);
    }
    console.log('\n  The values for the first few of each are in the log');
    console.log('  lines above, tagged warehouse.read.compare.');
  } else {
    console.log('  Nothing the classifier could not account for.');
  }

  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify({
      spreadsheet: sheet.spreadsheetId,
      database: db!.current_database,
      at: new Date().toISOString(),
      counts: {
        items: items.length, balances: balances.length,
        movements: movements.length, warehouses: places.length,
      },
      ...snap,
    }, null, 2), 'utf8');
    console.log(`\n  Written: ${jsonOut}`);
  }

  await closeDb();
  /* Unexplained differences are the finding, not a crash. */
  process.exit(0);
}

/*
 * Only when run as the command.
 *
 * Without the guard this runs on import -- and "the backfill must never be
 * part of a release" is a property of the code, not of the deploy script.
 * Nothing imports this file today; the guard is what keeps that from
 * mattering if something ever does.
 */
if (require.main === module) {
  main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
}
