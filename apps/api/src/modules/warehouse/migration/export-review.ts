/**
 * The three lists the catalogue decisions have to be reviewed from.
 *
 *   npx tsx src/modules/warehouse/migration/export-review.ts --out=docs/warehouse-migration/review
 *
 * Read-only. Writes CSVs and nothing else, so the files can be opened in a
 * spreadsheet, sorted, argued with and handed back.
 *
 *   canonical-items.csv     the proposed Item Master: one row per live item,
 *                           with every SKU it answers to
 *   sku-merge-groups.csv    which original SKUs were folded into which item,
 *                           and the evidence for each
 *   numeric-collisions.csv  numerics held by more than one item, which an
 *                           order must never be guessed at
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { query, closeDb } from '../../../common/db';

const esc = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header: string[], rows: any[][]) =>
  [header.join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');

async function main() {
  const outArg = process.argv.slice(2)
    .find((a) => a.startsWith('--out='))?.slice('--out='.length);
  const dir = outArg ?? 'docs/warehouse-migration/review';
  mkdirSync(dir, { recursive: true });

  /* ------------------------------------------- the proposed catalogue -- */
  const items = await query<any>(
    `SELECT i.sku AS canonical_sku, i.name, m.name AS material,
            c.name AS category, c.sku_code,
            CASE WHEN i.retired_at IS NULL THEN 'active' ELSE 'retired' END AS state,
            (SELECT string_agg(s.sku, ' | ' ORDER BY s.sku)
               FROM cat_item_skus s WHERE s.item_id = i.id) AS all_skus,
            (SELECT count(*) FROM cat_item_skus s WHERE s.item_id = i.id) AS sku_count,
            (SELECT count(*) FROM cat_items d WHERE d.merged_into = i.id) AS merged_in
       FROM cat_items i
       JOIN cat_materials m ON m.id = i.material_id
       JOIN cat_categories c ON c.id = i.category_id
      WHERE i.merged_into IS NULL AND i.excluded_at IS NULL
      ORDER BY c.sku_code, i.sku`);

  writeFileSync(join(dir, 'canonical-items.csv'), csv(
    ['canonical_sku', 'item_name', 'state', 'material', 'category', 'sku_code',
      'all_skus', 'sku_count', 'rows_merged_in'],
    items.map((r) => [r.canonical_sku, r.name, r.state, r.material, r.category,
      r.sku_code, r.all_skus, r.sku_count, r.merged_in])));

  /* ------------------------------------------------ what was folded in -- */
  const merges = await query<any>(
    `SELECT w.sku AS canonical_sku, w.name AS canonical_name,
            l.sku AS merged_sku, l.name AS merged_name,
            l.merge_note, s.source_file, s.source_row
       FROM cat_items l
       JOIN cat_items w ON w.id = l.merged_into
       LEFT JOIN cat_item_skus s ON s.sku = l.sku
      ORDER BY w.sku`);

  writeFileSync(join(dir, 'sku-merge-groups.csv'), csv(
    ['canonical_sku', 'canonical_name', 'merged_sku', 'merged_name',
      'evidence', 'source_file', 'source_row'],
    merges.map((r) => [r.canonical_sku, r.canonical_name, r.merged_sku,
      r.merged_name, r.merge_note, r.source_file, r.source_row])));

  /* ------------------------------------------------------- collisions -- */
  const collisions = await query<any>(
    `SELECT r.sku_digits, r.item_count,
            string_agg(i.sku || ' = ' || i.name, ' | ' ORDER BY i.sku) AS items
       FROM cat_sku_resolution r
       JOIN cat_item_skus s ON s.sku_digits = r.sku_digits
       JOIN cat_items i ON i.id = s.item_id AND i.merged_into IS NULL
      WHERE r.ambiguous
      GROUP BY r.sku_digits, r.item_count
      ORDER BY r.sku_digits`);

  writeFileSync(join(dir, 'numeric-collisions.csv'), csv(
    ['numeric', 'items_sharing_it', 'items'],
    collisions.map((r) => [r.sku_digits, r.item_count, r.items])));

  /* ----------------------------------------- kept, but not catalogue -- */
  /* Not deleted and not retired: source records that were never meant to be
     warehouse items. Listed so the exclusion is reviewable rather than
     merely absent. */
  const excluded = await query<any>(
    `SELECT i.sku, i.name, c.sku_code, i.exclusion_reason,
            s.source_file, s.source_row
       FROM cat_items i
       JOIN cat_categories c ON c.id = i.category_id
       LEFT JOIN cat_item_skus s ON s.sku = i.sku
      WHERE i.excluded_at IS NOT NULL
      ORDER BY i.sku`);

  writeFileSync(join(dir, 'excluded-records.csv'), csv(
    ['sku', 'name', 'sku_code', 'reason', 'source_file', 'source_row'],
    excluded.map((r) => [r.sku, r.name, r.sku_code, r.exclusion_reason,
      r.source_file, r.source_row])));

  console.log(`\n  ${items.length} canonical items   -> ${dir}/canonical-items.csv`);
  console.log(`  ${excluded.length} excluded records  -> ${dir}/excluded-records.csv`);
  console.log(`  ${merges.length} merged SKU rows   -> ${dir}/sku-merge-groups.csv`);
  console.log(`  ${collisions.length} numeric collisions -> ${dir}/numeric-collisions.csv\n`);
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
