/**
 * Ledger rows that name no item.
 *
 *   npx tsx src/modules/warehouse/migration/quarantine-nameless-rows.ts
 *   npx tsx src/modules/warehouse/migration/quarantine-nameless-rows.ts --apply
 *
 * A movement with no item name moves nothing identifiable. There is no
 * mapping that could ever cover it, and no catalogue item it could post
 * against — so it cannot go into `wh_movements` and it must not quietly
 * vanish from the denominator either, which is what was happening: the
 * coverage figure was a percentage of the rows that *had* names.
 *
 * They go to `wh_import_quarantine` whole, with their source row and every
 * cell, which is the same place every other undecidable row goes. The
 * reconciliation gate already counts quarantine, so once they are here they
 * are accounted for rather than missing.
 *
 * **They are not excluded.** Exclusion is a decision that something was never
 * stock; this is a decision that it needs a person. Some of these may be real
 * movements somebody forgot to name, and the cells are kept so that can be
 * worked out from the date, quantity and place.
 *
 * ## Superseded, and kept
 *
 * `backfill-ledger.ts` now parks EVERY row it skips -- NO_ITEM_NAME,
 * NO_WAREHOUSE and ITEM_EXCLUDED alike -- at the moment it skips it, which
 * is the only place that cannot drift from what was actually imported. This
 * command is no longer part of the backfill sequence and `backfill.ts` does
 * not run it.
 *
 * It stays because it answers the question on its own, against a staging
 * run, without importing anything. Running it changes nothing either way:
 * both paths write the same (tab, source_row, reason) and both skip a row
 * that is already there.
 */
import { query, one, closeDb } from '../../../common/db';
import { TX } from '../sheets/tabs';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';

const LEDGER_TAB = 'Scarves Inventory';
const REASON = 'NO_ITEM_NAME';

const txt = (v: unknown) => String(v ?? '').trim();

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');

  /*
   * This is a step of the production migration, not a rehearsal convenience.
   * Without it a ledger row naming no item is skipped in passing and never
   * reaches quarantine, so the reconciliation counts a smaller population
   * than the sheet holds. It therefore has to be able to run on production —
   * deliberately, with --confirm-production, never by defaulting there.
   */
  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'write quarantine rows into');

  console.log('\nLedger rows with no item name');
  console.log(`  database  ${describeTarget(target)}`);
  console.log(`  mode      ${apply ? 'APPLY' : 'REPORT ONLY — nothing is written'}\n`);

  const rows = await query<any>(
    `SELECT run_id, source_row, cells FROM wh_import_rows
      WHERE tab = $1 AND source_row > 1 ORDER BY source_row`, [LEDGER_TAB]);
  if (!rows.length) {
    console.log('  nothing staged\n'); await closeDb(); return;
  }

  const nameless = rows.filter(
    (r: any) => !txt((r.cells as string[])[TX.itemName]));

  console.log(`  ledger rows staged      ${rows.length}`);
  console.log(`  rows with no item name  ${nameless.length}\n`);
  if (!nameless.length) { await closeDb(); return; }

  /* Shown with the values they do carry, because that is what somebody will
     use to work out what they were. */
  console.log('  what they do carry:');
  for (const r of nameless) {
    const c = r.cells as string[];
    console.log(`    row ${String(r.source_row).padStart(6)}`
      + `  date=${JSON.stringify(txt(c[TX.date]))}`
      + `  in=${JSON.stringify(txt(c[TX.stockIn]))}`
      + `  out=${JSON.stringify(txt(c[TX.stockOut]))}`
      + `  wh=${JSON.stringify(txt(c[TX.warehouse]))}`
      + `  loc=${JSON.stringify(txt(c[TX.location]))}`
      + `  kind=${JSON.stringify(txt(c[TX.kind]))}`
      + `  by=${JSON.stringify(txt(c[TX.enteredBy]))}`);
  }

  const already = await one<any>(
    `SELECT count(*)::int n FROM wh_import_quarantine
      WHERE tab = $1 AND reason = $2`, [LEDGER_TAB, REASON]);
  console.log(`\n  already quarantined under ${REASON}: ${already.n}`);

  if (!apply) {
    console.log(`\n  Nothing was written. --apply would quarantine `
      + `${nameless.length} rows for review.\n`);
    await closeDb();
    return;
  }

  let wrote = 0;
  for (const r of nameless) {
    const c = r.cells as string[];
    const res = await query<any>(
      `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, detail, cells)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [r.run_id, LEDGER_TAB, r.source_row, REASON,
        JSON.stringify({
          note: 'the ledger row names no item, so there is nothing to map it '
            + 'to and nothing it can post against',
          date: txt(c[TX.date]), stockIn: txt(c[TX.stockIn]),
          stockOut: txt(c[TX.stockOut]), warehouse: txt(c[TX.warehouse]),
          location: txt(c[TX.location]), kind: txt(c[TX.kind]),
          enteredBy: txt(c[TX.enteredBy]),
        }),
        JSON.stringify(c)]);
    if (res.length) wrote++;
  }

  const total = await one<any>(
    `SELECT count(*)::int n FROM wh_import_quarantine
      WHERE tab = $1 AND reason = $2`, [LEDGER_TAB, REASON]);
  console.log(`\n  ${wrote} newly quarantined; ${total.n} in quarantine under `
    + `${REASON} in total.`);
  console.log('  Every cell is kept. These are for review, not excluded.\n');
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.stack ?? e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
