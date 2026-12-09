/**
 * The opening stock, from the tabs the warehouse has agreed.
 *
 *   npx tsx src/modules/warehouse/migration/opening-balance.ts --run=<uuid>
 *   … --apply --confirm-production --as-of=2026-12-08
 *
 * Two sources, one idea. Stock is no longer reconstructed by replaying the
 * ledger; it is read from the position the warehouse has signed off:
 *
 *   ` Warehouses Summury`   items, by warehouse and location
 *   `Rolls Summury` A-D     fabric, in metres, per roll SKU
 *
 * The two differ in how they land. Items go in as `Open Balance` movements,
 * because `wh_balances` is a projection of the ledger and writing it directly
 * would be erased by the next `wh_rebuild_balances()`. Fabric goes into
 * `wh_roll_balances`, which is not a projection of anything -- it is the
 * agreed figure, stored once, and the physical rolls keep their cartons.
 *
 * ---------------------------------------------------------------- the traps
 *
 * Four things on these tabs will produce a wrong number if taken at face
 * value, and all four are handled here rather than left to whoever runs it:
 *
 *   Column H, `Defects WH-04`, is the TOTAL of columns I-M. Importing both
 *   double-counts 12,323 units. Only I-M are read.
 *
 *   `Rolls Summury` F-H is a pivot of A-D -- the same 155 rolls with the
 *   same metres. Adding both doubles the fabric. Only A-D is read.
 *
 *   18 rows at the foot of each tab evaluate to `#N/A`. They carry no stock
 *   and are discarded, by name, so the count appears in the report.
 *
 *   `17AR16` appears on two rows of ` Warehouses Summury` with identical
 *   figures. It is counted once.
 *
 * WH-09 is not on the summary at all, and its 28 units are real. They are
 * taken from the movement history -- the only place they exist -- item by
 * item rather than as a total, and added to the same item's WH-04 /
 * Photoshots figure.
 *
 * Re-running is safe. Every posted row carries a content key, so the unique
 * index on (spreadsheet, tab, key, seq) refuses a second copy; the fabric
 * balances are keyed on the catalogue entry and left alone if present.
 *
 * ------------------------------------------------- what else this changes
 *
 * This is also the moment the ledger stops building the balances. Every
 * movement already in the database is marked `affects_balance = false` and
 * the projection is rebuilt, in the same transaction as the postings above,
 * because the two are one decision: the opening figure replaces the
 * replayed history rather than sitting on top of it. Split them and there
 * is a window where the warehouse reads zero or reads double, and neither
 * looks like an error from the outside.
 *
 * Nothing is deleted. All 56,000 movements stay in the ledger, stay
 * queryable, and still answer "what happened to this item" — they just no
 * longer answer "how much is there".
 */
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';
import { query, one, tx, closeDb } from '../../../common/db';
import { loadCodeIndex } from './legacy-codes';

export const txt = (v: unknown) => String(v ?? '').trim();
export const isNA = (v: string) => v.startsWith('#N/A');

/** A number as the sheet writes it, or 0. Never NaN. */
export function num(v: unknown): number {
  const t = txt(v).replace(/,/g, '');
  if (!t) return 0;
  const n = Number(t);
  return Number.isFinite(n) ? n : 0;
}

/**
 * ` Warehouses Summury`, column by column, 0-based.
 *
 * Every column that carries stock, where it goes, and -- just as important
 * -- every column that does not, with the reason. A column missing from this
 * list would be silently dropped; a column wrongly in it would be silently
 * double-counted.
 */
export const PLACES: Array<{ col: number; warehouse: string; location: string | null;
  header: string }> = [
  { col: 4,  warehouse: 'WH-01', location: null,               header: 'Receiving WH-01' },
  { col: 5,  warehouse: 'WH-02', location: 'Local',            header: 'Stander WH-02' },
  { col: 6,  warehouse: 'WH-03', location: null,               header: 'Workshop WH-03' },
  { col: 8,  warehouse: 'WH-04', location: 'B',                header: 'WH-04 Credits of B' },
  { col: 9,  warehouse: 'WH-04', location: 'C',                header: 'WH-04 Credits of C' },
  { col: 10, warehouse: 'WH-04', location: 'Hold for Revision', header: 'WH-04 Credits of Hold Items' },
  { col: 11, warehouse: 'WH-04', location: 'Sewing',           header: 'WH-04 Credits of Sewing' },
  { col: 12, warehouse: 'WH-04', location: 'Photoshots',       header: 'WH-04 Credits of Photoshots' },
  { col: 16, warehouse: 'WH-05', location: 'Worood Quality',   header: 'Quality Pending WH-08' },
  { col: 17, warehouse: 'WH-02', location: 'Global',           header: 'GLOBAL' },
];

/** Columns deliberately not read, and why. Printed, so the list is checkable. */
const NOT_READ: Array<[number, string, string]> = [
  [7,  'Defects WH-04', 'the TOTAL of columns I-M — importing it as well would double-count'],
  [13, 'Location Check', 'the sheet checking itself, not stock'],
  [14, 'Transit WH-05', 'old WH-05, retired and empty'],
  [15, 'W.S Defects WH-06', 'retired and empty'],
  [18, 'BAZZAR', 'retired and empty'],
  [19, 'Available Credits of Good Stock', 'a total of the columns above'],
  [20, 'Available Credits of Destroyed Stock', 'a total of the columns above'],
  [21, 'Totall Stock', 'a total of the columns above'],
  [22, 'Check Points', 'a stock-count column, not stock'],
  [23, 'Actual Credit', 'a stock-count column, not stock'],
  [24, 'Variance', 'a stock-count column, not stock'],
];

export const SUMMARY_TAB = ' Warehouses Summury';
export const ROLLS_TAB = 'Rolls Summury';

/** `Rolls Summury` block A-D. F-H is the pivot and is never read. */
const R = { code: 0, group: 1, name: 2, metres: 3 } as const;

interface Posting {
  code: string; itemId: string; warehouse: string; location: string | null;
  qty: number; sourceRow: number; key: string;
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const arg = (n: string) =>
    argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
  const asOf = arg('as-of') ?? '2026-12-08';

  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'post opening balances into');

  const run = await one<any>(
    arg('run')
      ? `SELECT id, spreadsheet_id FROM wh_import_runs WHERE id = $1`
      : `SELECT id, spreadsheet_id FROM wh_import_runs
          ORDER BY started_at DESC LIMIT 1`,
    arg('run') ? [arg('run')] : []);
  if (!run) throw new Error('No import run to read. Run extract.ts first.');

  console.log('\n  Opening balances');
  console.log(`  database     ${describeTarget(target)}`);
  console.log(`  run          ${run.id}`);
  console.log(`  workbook     ${run.spreadsheet_id}`);
  console.log(`  as of        ${asOf}`);
  console.log(`  mode         ${apply ? 'APPLY' : 'dry run — nothing is written'}\n`);

  /* =============================================== items, by place ====== */

  const staged = await query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE run_id = $1 AND tab = $2 ORDER BY source_row`,
    [run.id, SUMMARY_TAB]);
  if (!staged.length) {
    throw new Error(
      `No "${SUMMARY_TAB}" rows are staged for that run.\n`
      + '  The tab name has a LEADING SPACE and is plural. If the extract '
      + 'predates\n  its addition to tabs-to-extract.ts, re-extract first.');
  }

  /*
   * Codes resolve through BOTH tables — see `legacy-codes.ts`.
   *
   * Reading only `cat_items.legacy_item_code` refused 514 units held against
   * `17AD10` and `57AD10`, which the catalogue reaches through
   * `cat_item_names.legacy_code` after a review in December 2026 decided
   * they name the same two items as `17AD08` and `57AD08`. The units were
   * never missing and the catalogue was never wrong; the lookup was reading
   * one of the two places the answer lives.
   */
  const { byCode, conflicts } = await loadCodeIndex();
  if (conflicts.length) {
    throw new Error(
      `${conflicts.length} legacy code(s) are claimed by more than one `
      + 'catalogue item, so there is no honest answer to which item holds '
      + 'their stock:\n  '
      + conflicts.map((c) => `${c.code}: ${c.itemIds.length} items`).join('\n  '));
  }
  const aliasedCodes = [...byCode.entries()].filter(([, m]) => m.via === 'alias');

  const places = new Map<string, { warehouseId: string; locationId: string | null }>();
  for (const p of PLACES) {
    const key = `${p.warehouse}|${p.location ?? ''}`;
    if (places.has(key)) continue;
    const w = await one<any>(
      `SELECT id FROM wh_warehouses WHERE code = $1`, [p.warehouse]);
    if (!w) throw new Error(`No warehouse ${p.warehouse}.`);
    let locationId: string | null = null;
    if (p.location) {
      const l = await one<any>(
        `SELECT id FROM wh_locations WHERE warehouse_id = $1 AND name = $2`,
        [w.id, p.location]);
      if (!l) {
        throw new Error(
          `No location "${p.location}" in ${p.warehouse}. `
          + 'Locations are reference data — this must not be created here.');
      }
      locationId = l.id;
    }
    places.set(key, { warehouseId: w.id, locationId });
  }

  const postings: Posting[] = [];
  const unknownCode: Array<{ code: string; name: string; row: number; qty: number }> = [];
  const seen = new Map<string, number>();
  let naRows = 0, duplicateRows = 0, blankRows = 0;

  for (const s of staged) {
    const cells = s.cells as any[];
    const code = txt(cells[0]);
    const name = txt(cells[3]);

    if (!code && !name) { blankRows++; continue; }
    if (isNA(code) || isNA(name)) { naRows++; continue; }

    const key = code.toUpperCase();
    if (seen.has(key)) {
      duplicateRows++;
      console.log(`  duplicate  ${code} on row ${s.source_row} — already read `
        + `at row ${seen.get(key)}, counted once`);
      continue;
    }
    seen.set(key, s.source_row);

    const itemId = byCode.get(key)?.itemId;
    const total = PLACES.reduce((t, p) => t + num(cells[p.col]), 0);
    if (!itemId) {
      if (total !== 0) unknownCode.push({ code, name, row: s.source_row, qty: total });
      continue;
    }

    for (const p of PLACES) {
      const qty = num(cells[p.col]);
      if (qty === 0) continue;
      postings.push({
        code, itemId, warehouse: p.warehouse, location: p.location, qty,
        sourceRow: s.source_row,
        key: `${key}|${p.warehouse}|${p.location ?? ''}`,
      });
    }
  }

  /* ------------------------------------------- WH-09, from the history -- */
  /*
   * Not on the summary, so it is read from the only record that has it: the
   * movements themselves. Summed over every movement rather than off
   * `wh_balances`, because by the time this runs the imported history is
   * flagged out of the projection and the balance table no longer mentions
   * WH-09 at all.
   *
   * Per item, never as a total. 28 units is not a figure anybody can act
   * on; 4 units each of seven named scarves is.
   */
  const wh09 = await query<any>(
    `SELECT i.legacy_item_code AS code, i.id AS item_id,
            SUM(m.qty_in - m.qty_out)::int AS qty
       FROM wh_movements m
       JOIN wh_warehouses w ON w.id = m.warehouse_id AND w.code = 'WH-09'
       JOIN cat_items i ON i.id = m.item_id
      GROUP BY 1, 2 HAVING SUM(m.qty_in - m.qty_out) <> 0
      ORDER BY 1`);

  let wh09Added = 0;
  const wh09Orphans: Array<{ code: string; qty: number }> = [];
  for (const r of wh09) {
    const code = txt(r.code).toUpperCase();
    const existing = postings.find(
      (p) => p.code.toUpperCase() === code
        && p.warehouse === 'WH-04' && p.location === 'Photoshots');
    if (existing) {
      existing.qty += Number(r.qty);
    } else {
      /*
       * The item is on the summary but its Photoshots cell is zero, so no
       * posting was made for that place and there is nothing to add to.
       *
       * The new posting takes the item's own summary row as its source.
       * That is not decoration: `wh_movements_source_complete` requires the
       * spreadsheet, tab and row to be present together or absent together,
       * and leaving all three out would also take the row out of the unique
       * index — which is what makes running this twice safe. So a posting
       * with no row on the summary to point at cannot be made honestly at
       * all, and is refused below rather than attached to a row it did not
       * come from.
       */
      const summaryRow = seen.get(code);
      if (summaryRow === undefined) {
        wh09Orphans.push({ code: txt(r.code), qty: Number(r.qty) });
        continue;
      }
      postings.push({
        code: txt(r.code), itemId: r.item_id, warehouse: 'WH-04',
        location: 'Photoshots', qty: Number(r.qty), sourceRow: summaryRow,
        key: `${code}|WH-04|Photoshots`,
      });
    }
    wh09Added += Number(r.qty);
  }

  /* ------------------------------------------------------------ report -- */
  console.log(`  ${staged.length} staged row(s): ${seen.size} item(s), `
    + `${naRows} #N/A discarded, ${duplicateRows} duplicate, ${blankRows} blank\n`);

  console.log('  columns NOT read:');
  for (const [c, header, why] of NOT_READ) {
    console.log(`    ${String(c).padStart(2)}  ${header.padEnd(38)} ${why}`);
  }

  /*
   * The aliases, named rather than applied quietly.
   *
   * A code reaching an item through `cat_item_names.legacy_code` means two
   * Sheet codes have been decided to be one product, so their stock adds up
   * on one item. That is a review's decision and it moves units between
   * rows of the report, so whoever approves this run should see it stated
   * and not have to work it out from a total.
   */
  const usedAliases = postings
    .filter((p) => byCode.get(p.code.toUpperCase())?.via === 'alias');
  if (usedAliases.length) {
    const byItem = new Map<string, { qty: number; codes: Set<string> }>();
    for (const p of usedAliases) {
      const e = byItem.get(p.itemId) ?? { qty: 0, codes: new Set<string>() };
      e.qty += p.qty; e.codes.add(p.code.toUpperCase());
      byItem.set(p.itemId, e);
    }
    console.log(`\n  ${usedAliases.length} posting(s) resolved through a `
      + `recorded code alias, ${aliasedCodes.length} alias(es) known:`);
    for (const [itemId, e] of byItem) {
      const it = await one<any>(
        `SELECT sku, name, legacy_item_code FROM cat_items WHERE id = $1`, [itemId]);
      console.log(`    ${[...e.codes].sort().join(' + ')} -> `
        + `${txt(it?.sku) || '(no SKU)'} "${txt(it?.name)}"  ${e.qty} unit(s)`);
      console.log('      the item carries '
        + `"${txt(it?.legacy_item_code)}"; the other code(s) reach it through `
        + 'cat_item_names.legacy_code');
    }
  }

  const totals = new Map<string, number>();
  for (const p of postings) {
    const k = `${p.warehouse} / ${p.location ?? '(none)'}`;
    totals.set(k, (totals.get(k) ?? 0) + p.qty);
  }
  console.log('\n  opening stock, by place:');
  let grand = 0;
  for (const [k, v] of [...totals].sort()) {
    console.log(`    ${k.padEnd(28)} ${String(v).padStart(8)}`);
    grand += v;
  }
  const byWarehouse = new Map<string, number>();
  for (const p of postings) {
    byWarehouse.set(p.warehouse, (byWarehouse.get(p.warehouse) ?? 0) + p.qty);
  }
  console.log('\n  by warehouse:');
  for (const [k, v] of [...byWarehouse].sort()) {
    console.log(`    ${k.padEnd(28)} ${String(v).padStart(8)}`);
  }
  console.log(`    ${'TOTAL'.padEnd(28)} ${String(grand).padStart(8)}`);
  console.log(`\n  ${postings.length} opening-balance movement(s) to post`);
  console.log(`  WH-09: ${wh09Added} unit(s) across `
    + `${wh09.length - wh09Orphans.length} item(s) folded into `
    + 'WH-04 / Photoshots');

  if (wh09Orphans.length) {
    console.log('\n  BLOCKED — WH-09 holds stock of item(s) that are not on '
      + `${SUMMARY_TAB}:`);
    for (const o of wh09Orphans) {
      console.log(`    ${o.code.padEnd(10)} ${o.qty} unit(s)`);
    }
    console.log('\n  There is no row on the agreed summary to carry them, so '
      + 'they cannot be posted\n  with honest provenance and would not be '
      + 'covered by the index that makes this\n  importer repeatable. This is '
      + 'a discrepancy between the history and the agreed\n  position, and it '
      + 'needs a decision rather than a default.');
    if (apply) { await closeDb(); process.exit(1); }
  }

  if (unknownCode.length) {
    console.log('\n  BLOCKED — stock against an item code the catalogue does '
      + 'not have:');
    for (const u of unknownCode) {
      console.log(`    ${u.code.padEnd(10)} "${u.name}"  row ${u.row}  `
        + `${u.qty} unit(s)`);
    }
    console.log('\n  Run import-catalogue.ts --apply first. Refusing to post '
      + 'stock against an item\n  that does not exist.');
    if (apply) { await closeDb(); process.exit(1); }
  }

  /* ================================================= fabric, in metres == */

  const rollRows = await query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE run_id = $1 AND tab = $2 ORDER BY source_row`, [run.id, ROLLS_TAB]);

  const fabricByCode = new Map<string, string>();
  for (const c of await query<any>(`SELECT id, code FROM wh_roll_catalogue`)) {
    fabricByCode.set(txt(c.code).toUpperCase(), c.id);
  }

  const fabrics: Array<{ code: string; id: string; metres: number; name: string }> = [];
  const unknownFabric: Array<{ code: string; name: string; metres: number }> = [];
  let rollNA = 0, rollHeader = 0;
  const fabricSeen = new Set<string>();

  for (const s of rollRows) {
    const cells = s.cells as any[];
    const code = txt(cells[R.code]);
    const name = txt(cells[R.name]);
    if (!name) continue;
    if (isNA(code) || isNA(name)) { rollNA++; continue; }
    if (name.toLowerCase() === 'roll sku') { rollHeader++; continue; }
    if (fabricSeen.has(code.toUpperCase())) continue;
    fabricSeen.add(code.toUpperCase());

    const metres = num(cells[R.metres]);
    const id = fabricByCode.get(code.toUpperCase());
    if (!id) {
      if (metres !== 0) unknownFabric.push({ code, name, metres });
      continue;
    }
    fabrics.push({ code, id, metres, name });
  }

  const fabricTotal = fabrics.reduce((t, f) => t + f.metres, 0);
  const withStock = fabrics.filter((f) => f.metres !== 0);
  console.log(`\n  fabric: ${fabrics.length} catalogue entr(ies), `
    + `${rollNA} #N/A discarded, ${rollHeader} header`);
  console.log(`  ${withStock.length} with stock, `
    + `${Math.round(fabricTotal * 100) / 100} metre(s) in total`);
  const byGroup = new Map<string, number>();
  for (const s of rollRows) {
    const cells = s.cells as any[];
    const code = txt(cells[R.code]).toUpperCase();
    if (!fabrics.some((f) => f.code.toUpperCase() === code)) continue;
    const g = txt(cells[R.group]) || '(blank)';
    byGroup.set(g, (byGroup.get(g) ?? 0) + num(cells[R.metres]));
  }
  for (const [g, v] of [...byGroup].sort()) {
    if (g === '(blank)') continue;
    console.log(`    ${g.padEnd(20)} ${(Math.round(v * 100) / 100).toFixed(2).padStart(10)}`);
  }
  if (unknownFabric.length) {
    console.log('\n  BLOCKED — fabric stock against a roll code the catalogue '
      + 'does not have:');
    for (const u of unknownFabric) {
      console.log(`    ${u.code.padEnd(10)} "${u.name}"  ${u.metres} metre(s)`);
    }
    if (apply) { await closeDb(); process.exit(1); }
  }

  /*
   * What the ledger currently contributes, said out loud before anything is
   * written. This is the figure the warehouse has been living with, and the
   * opening balance replaces it rather than adding to it — so an operator
   * who expected the two to be close, and finds they are not, should see
   * that here rather than afterwards.
   */
  const standing = await one<any>(
    `SELECT count(*)::int AS n, COALESCE(SUM(qty_in - qty_out), 0)::int AS q
       FROM wh_movements
      WHERE affects_balance AND NOT is_opening_position`);
  console.log(`\n  ${standing.n} historical movement(s) currently build the `
    + `balances, to ${standing.q} unit(s).`);
  console.log('  They will stop counting, in the same transaction that posts '
    + 'the figures above.\n  Nothing is deleted: every movement stays in the '
    + 'ledger and stays queryable.');

  if (!apply) {
    console.log('\n  --apply to post them.\n');
    await closeDb();
    return;
  }

  /* ================================================================ apply */

  let posted = 0, alreadyThere = 0, fabricWritten = 0, fabricKept = 0;
  let retired = 0;

  /*
   * One transaction, and the reason is the whole point of the design.
   *
   * Three things change together here: the history stops counting, the
   * agreed position is posted, and the projection is rebuilt from both.
   * Done separately, in any order, there is a window in which the figure is
   * wrong and nothing says so -- retire the history first and every balance
   * in the warehouse reads zero; post the opening balances first and every
   * one of them reads double. Neither looks like an error from the outside.
   *
   * So the ledger goes from "every movement replayed" to "the agreed
   * opening position, with the movements kept for reference" in a single
   * step that either happens or does not.
   */
  await tx(async (c) => {
    /*
     * The history stops counting.
     *
     * Migration 0082 added the flag with a default of `true`, which is the
     * safe default for new movements and leaves every movement already in
     * the database counting exactly as it did before. Flipping them is a
     * decision, taken here, once, deliberately -- and 0082's guard refuses
     * the change outright unless `wh.rebalancing` says a rebuild is coming,
     * which is the next statement but one.
     *
     * The predicate excludes the opening position itself, so that re-running
     * this does not retire the figures it posted the first time.
     *
     * It asks `is_opening_position`, a column this importer writes, and NOT
     * `kind = 'Open Balance'`. That distinction is the whole of migration
     * 0085 and it was bought twice:
     *
     *   `kind <> 'Open Balance'` missed every one of the 1,491 movements
     *   whose kind is NULL, because `NULL <> 'x'` is NULL rather than true.
     *   They were left counting on top of the position meant to replace
     *   them: 59,609 units over.
     *
     *   `kind IS DISTINCT FROM 'Open Balance'` fixed the nulls and was still
     *   wrong, because `Open Balance` is not ours. It is one of the
     *   warehouse's own transaction kinds, and production holds 134 real
     *   movements carrying it -- October, at `Global`, +3,226 units. Asked
     *   by kind, the retirement would have spared exactly those and the
     *   stock would have come out 45,488 against an agreed 42,262.
     *
     * Both are the same mistake: deciding what a row IS from a string the
     * source also writes. The column cannot be confused with the source's
     * vocabulary, so there is no third version of this bug to find. The
     * fixture carries a kindless movement AND a historical movement whose
     * kind is `Open Balance`, and both must be retired.
     */
    await c.query(`SET LOCAL wh.rebalancing = 'on'`);
    retired = (await c.query(
      `UPDATE wh_movements SET affects_balance = false
        WHERE affects_balance
          AND NOT is_opening_position`)).rowCount ?? 0;

    for (const p of postings) {
      const place = places.get(`${p.warehouse}|${p.location ?? ''}`)!;
      /*
       * Positive and negative both go in as a movement, because a negative
       * opening balance is a real figure the business permits -- 0063 is
       * explicit that stock "may be negative ... and must not be prevented
       * or clamped". The CHECK refuses both columns being positive at once,
       * so the sign chooses the column.
       */
      const done = await c.query(
        `INSERT INTO wh_movements
           (item_id, warehouse_id, location_id, kind, qty_in, qty_out,
            business_date, notes, affects_balance, is_opening_position,
            source_spreadsheet_id, source_tab, source_row, import_run_id,
            source_content_key, source_content_seq)
         VALUES ($1,$2,$3,'Open Balance',$4,$5,$6::date,$7,true,true,
                 $8,$9,$10,$12,$11,1)
         ON CONFLICT (source_spreadsheet_id, source_tab,
                      source_content_key, source_content_seq)
           WHERE source_content_key IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [p.itemId, place.warehouseId, place.locationId,
          p.qty > 0 ? p.qty : 0, p.qty < 0 ? -p.qty : 0, asOf,
          `opening balance from ${SUMMARY_TAB}`
          + (p.sourceRow ? ` row ${p.sourceRow}` : ', WH-09 consolidated'),
          run.spreadsheet_id, SUMMARY_TAB, p.sourceRow || null, p.key, run.id]);
      if (done.rows.length) posted++; else alreadyThere++;
    }

    for (const f of fabrics) {
      const done = await c.query(
        `INSERT INTO wh_roll_balances (catalogue_id, metres, as_of, source)
         VALUES ($1,$2,$3::date,$4)
         ON CONFLICT (catalogue_id) DO NOTHING
         RETURNING catalogue_id`,
        [f.id, f.metres, asOf, `${ROLLS_TAB} columns A-D`]);
      if (done.rows.length) fabricWritten++; else fabricKept++;
    }

    /* Both routes into `wh_balances` are now in play -- the trigger fired
       on the inserts above, and 56,000 movements just left the calculation
       -- so the projection is rebuilt from the ledger rather than patched. */
    await c.query(`SELECT wh_rebuild_balances()`);
  });

  console.log(`\n  ${retired} historical movement(s) no longer affect any `
    + 'balance');
  console.log(`  ${posted} movement(s) posted, ${alreadyThere} already present`);
  console.log(`  ${fabricWritten} fabric balance(s) written, `
    + `${fabricKept} already present`);

  const check = await one<any>(
    `SELECT COALESCE(SUM(qty), 0)::bigint AS q FROM wh_balances`);
  console.log(`  wh_balances now totals ${check.q}\n`);
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
