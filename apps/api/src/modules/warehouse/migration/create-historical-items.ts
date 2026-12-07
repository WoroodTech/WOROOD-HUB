/**
 * Give history somewhere to hang.
 *
 *   npx tsx src/modules/warehouse/migration/create-historical-items.ts
 *   npx tsx src/modules/warehouse/migration/create-historical-items.ts --apply
 *
 * Carries out the two creating decisions in `wh_ledger_name_decisions`.
 *
 * `CREATE_RETIRED` -- products that were genuinely in the warehouse, are no
 * longer sold, and have no catalogue item because the catalogue only lists
 * what is on sale now.
 *
 * Without them those movements have nothing to post against, and the choice
 * would be between dropping them — losing real stock history — and inventing
 * a match to something that is not the product. Neither is acceptable, so the
 * item is created, marked retired on the same transaction, and the ledger
 * name is recorded on it so the mapper finds it next run.
 *
 * `CREATE_UNSKUED` -- products that are on sale now and have no SKU anywhere
 * to match. Created **active** and **without a SKU**: see 0073. The apparel
 * line is the whole of this case today, and both halves matter -- retiring it
 * would hide 1,092 units of live stock, and allocating a SKU would invent an
 * identity the catalogue will later have to argue with.
 *
 * ## Retired, not excluded
 *
 * Three states, kept apart on purpose:
 *
 *   retired   was a product, is not sold now. Its history belongs to the
 *             warehouse and its balance is real. Hidden from pickers.
 *   excluded  was never a warehouse item — a source row that should not have
 *             become one. Kept for audit, out of matching entirely.
 *   merged    a duplicate of another item, folded into it.
 *
 * These are retired. The balances they carry are counted.
 *
 * ## No excluded record is revived
 *
 * Each `CREATE_RETIRED` item gets a **freshly generated** SKU from its pair's
 * counter, through the same allocator everything else uses. Nothing reaches for an existing
 * string, so the 21 excluded `SPPOS-400` records stay excluded and stay out
 * of matching — which is the whole reason the SKU is generated here rather
 * than taken from the source file.
 */
import { query, one, closeDb, tx } from '../../../common/db';
import { CatalogueSkuService, NEW_SKU_PREFIX } from '../../catalogue/sku.service';
import { ITEMS } from '../sheets/tabs';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');

  /* Carrying out the CREATE_RETIRED decisions is a production step: without
     these items the movements that name them have nothing to post against,
     and the only alternatives are dropping real stock history or inventing a
     match. Deliberate, with --confirm-production — never by default. */
  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'create historical items in');
  const db = target.db;

  console.log('\nHistorical items');
  console.log(`  database  ${describeTarget(target)}`);
  console.log(`  mode      ${apply ? 'APPLY' : 'REPORT ONLY — nothing is created'}\n`);

  const wanted = await query<any>(
    `SELECT d.ledger_name, d.decision, d.create_sku_code, d.note, d.source_tab,
            m.name AS material, c.name AS category, c.is_unclassified
       FROM wh_ledger_name_decisions d
       JOIN cat_categories c ON c.sku_code = d.create_sku_code
       JOIN cat_materials m ON m.id = c.material_id
      WHERE d.decision IN ('CREATE_RETIRED', 'CREATE_UNSKUED')
      ORDER BY d.decision, d.create_sku_code, d.ledger_name`);

  /*
   * What the sheet's own items tab says about each name.
   *
   * Carried onto the item so the source classification survives the mapping:
   * `legacy_item_code` is the sheet's computed code — `67AA05` for Rose
   * Petals, whose middle segment `AA` *is* the Kind `--`. Without it, filing
   * an item under Unclassified would lose the fact that the source said
   * "not stated" rather than saying nothing at all.
   */
  const source = new Map<string, { code: string; kind: string; material: string }>();
  for (const r of await query<any>(
    `SELECT cells FROM wh_import_rows WHERE tab = 'Creating New Item'
      AND source_row > 2`)) {
    const c = r.cells as string[];
    const desc = String(c[ITEMS.description] ?? '').trim().toLowerCase()
      .replace(/\s+/g, ' ');
    if (!desc || source.has(desc)) continue;
    source.set(desc, {
      code: String(c[ITEMS.itemCode] ?? '').trim(),
      kind: String(c[ITEMS.kind] ?? '').trim(),
      material: String(c[ITEMS.material] ?? '').trim(),
    });
  }

  if (!wanted.length) {
    console.log('  No CREATE_RETIRED decisions to carry out.\n');
    await closeDb();
    return;
  }

  const skus = new CatalogueSkuService();
  const previewed = new Map<string, number>();
  let created = 0, already = 0;

  for (const w of wanted) {
    /* Re-runnable: an item already carrying this ledger name is this
       decision, already carried out. */
    const existing = await one<any>(
      `SELECT sku, name, retired_at FROM cat_items
        WHERE lower(legacy_item_name) = lower($1)`, [w.ledger_name]);
    if (existing) {
      already++;
      const wantsRetired = w.decision === 'CREATE_RETIRED';
      const state = existing.retired_at
        ? (wantsRetired ? '  (retired)' : '  (RETIRED — check this)')
        : (wantsRetired ? '  (NOT RETIRED — check this)' : '  (active)');
      console.log(`  ${'already exists'.padEnd(16)} "${w.ledger_name}"`
        + `  -> ${existing.sku ?? '(no SKU, as decided)'}` + state);
      continue;
    }

    if (!apply) {
      /* An unskued item has no number to preview and no counter to count
         ahead on: the decision is that it gets none. */
      if (w.decision === 'CREATE_UNSKUED') {
        console.log(`  ${'would create'.padEnd(16)} "${w.ledger_name}"`);
        console.log(`  ${''.padEnd(16)}   ${w.material} / ${w.category}`
          + '  with no SKU, active');
        console.log(`  ${''.padEnd(16)}   ${w.note}`);
        created++;
        continue;
      }
      /*
       * `preview` reserves nothing, so five items in one block would all be
       * previewed as the same number. True of the allocator and useless in a
       * report, so the run counts ahead for the ones it has already listed.
       */
      const seen = previewed.get(w.create_sku_code) ?? 0;
      previewed.set(w.create_sku_code, seen + 1);
      const preview = await skus.preview(w.create_sku_code);
      const shown = preview.sku
        ? preview.sku.replace(/(\d{3})$/, (d) =>
          String(Number(d) + seen).padStart(3, '0'))
        : '(block exhausted)';
      console.log(`  ${'would create'.padEnd(16)} "${w.ledger_name}"`);
      console.log(`  ${''.padEnd(16)}   ${w.material} / ${w.category}`
        + `  as ${shown}`);
      console.log(`  ${''.padEnd(16)}   ${w.note}`);
      created++;
      continue;
    }

    /*
     * Allocation, insert and retirement in one transaction.
     *
     * A created-but-not-retired item would appear in every picker as
     * something staff could receive against, which is precisely what a
     * retired product must not do. There is no moment at which it is live.
     */
    const src = source.get(
      String(w.ledger_name).toLowerCase().replace(/\s+/g, ' '));

    /*
     * No SKU, and active.
     *
     * Both halves are the decision, not an omission. The apparel line these
     * are is five weeks old and holds 1,092 units across four warehouses --
     * retiring it would hide live stock from every picker the day reads move
     * across, and allocating a SKU would put a number on labels that means
     * nothing to the catalogue it will one day be reconciled against.
     */
    if (w.decision === 'CREATE_UNSKUED') {
      await tx(async (c) => {
        const row = await c.query(
          `INSERT INTO cat_items
             (name, material_id, category_id, sku, legacy_item_name,
              legacy_item_code, merge_note)
           SELECT $1, cc.material_id, cc.id, NULL, $1, $4, $3
             FROM cat_categories cc WHERE cc.sku_code = $2
           RETURNING id`,
          [w.ledger_name, w.create_sku_code,
            `created from ledger history with no SKU: ${w.note}`,
            src?.code || null]);
        if (!row.rows.length) throw new Error(`no category for ${w.create_sku_code}`);
      });
      created++;
      console.log(`  ${'created'.padEnd(16)} "${w.ledger_name}"`
        + `  -> (no SKU)   ${w.material} / ${w.category}   (active)`);
      continue;
    }

    const made = await tx(async (c) => {
      const allocated = await skus.allocate(w.create_sku_code, c, NEW_SKU_PREFIX);
      const row = await c.query(
        `INSERT INTO cat_items
           (name, material_id, category_id, sku, legacy_item_name,
            legacy_item_code, retired_at, merge_note)
         SELECT $1, cc.material_id, cc.id, $2, $1, $5, now(), $4
           FROM cat_categories cc WHERE cc.sku_code = $3
         RETURNING id`,
        [w.ledger_name, allocated.sku, w.create_sku_code,
          `created as retired historical stock: ${w.note}`
          + (src ? `  [source items tab: Kind ${JSON.stringify(src.kind)}, `
            + `Material ${JSON.stringify(src.material)}, code `
            + `${JSON.stringify(src.code)}]` : ''),
          src?.code || null]);
      if (!row.rows.length) throw new Error(`no category for ${w.create_sku_code}`);

      await c.query(
        `INSERT INTO cat_item_skus (item_id, sku, is_canonical, source_file)
         VALUES ($1, $2, true, $3)`,
        [row.rows[0].id, allocated.sku, 'created from ledger history']);

      return allocated.sku;
    });

    created++;
    console.log(`  ${'created'.padEnd(16)} "${w.ledger_name}"`
      + `  -> ${made}   ${w.material} / ${w.category}   (retired)`);
  }

  console.log('');
  if (!apply) {
    console.log(`  ${created} would be created, ${already} already exist. `
      + 'Re-run with --apply.\n');
    await closeDb();
    return;
  }

  const counts = await one<any>(
    `SELECT count(*) FILTER (WHERE retired_at IS NOT NULL
                               AND merged_into IS NULL
                               AND excluded_at IS NULL)::int AS retired,
            count(*) FILTER (WHERE retired_at IS NULL
                               AND merged_into IS NULL
                               AND excluded_at IS NULL)::int AS active
       FROM cat_items`);
  console.log(`  ${created} created, ${already} already existed.`);
  console.log(`  catalogue now: ${counts.active} active, ${counts.retired} retired.\n`);
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.stack ?? e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
