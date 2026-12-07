/**
 * One item per product, not one item per SKU.
 *
 *   npx tsx src/modules/warehouse/migration/reconcile-item-identity.ts
 *   npx tsx src/modules/warehouse/migration/reconcile-item-identity.ts --apply
 *   … --json=out.json
 *
 * The import created an item row per SKU string, which was right for a step
 * whose job was to lose nothing and wrong as a model: `WGS-100001` and
 * `WLPOS-100001` are one scarf in two channels, and two item rows for it means
 * two stock figures, two reorder points and two lines in every picker.
 *
 * This groups the imported records by their numeric identifier, verifies each
 * group against the product names, and merges only what the evidence confirms.
 *
 * ## What it will not do
 *
 * **It will not merge on the number alone.** That is the entire point. Block
 * 400 holds `SPPOS-400001` "Alaria – THE LUCKY FIND" and `WLPOS-400001`
 * "Premium Brooch": one numeric, two unrelated products, issued by two
 * channels that were not coordinating. A merge keyed on digits would fold a
 * brooch into a scarf and no later report would show it.
 *
 * **It will not delete anything.** A merged duplicate keeps its row, its name
 * and its source reference, gains a pointer to the item it was folded into,
 * and is retired. Every original SKU string survives on `cat_item_skus`,
 * verbatim, attached to the surviving item.
 *
 * **It will not resolve what it cannot.** NEEDS_REVIEW groups are left as
 * separate items and listed with the reason, because "probably the same" is
 * something to show a person, not something to act on.
 */
import { writeFileSync } from 'node:fs';
import { query, one, closeDb, tx } from '../../../common/db';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';
import {
  classifyGroup, GroupVerdict, SkuRecord, Verdict,
  pickCanonical,
} from '../../catalogue/identity';

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const jsonAt = argv.find((a) => a.startsWith('--json='))?.slice('--json='.length);

  /* One item per product is a rule the production catalogue has to satisfy
     too, so this runs there — deliberately, with --confirm-production. */
  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'merge duplicate items in');
  const db = target.db;

  console.log('\nItem identity reconciliation');
  console.log(`  database   ${describeTarget(target)}`);
  console.log(`  mode       ${apply ? 'APPLY — confirmed duplicates will be merged'
    : 'REPORT ONLY — nothing is changed'}\n`);

  /* Only live items. A previous run's merges are already folded in, so this
     is re-runnable and converges rather than re-deciding. */
  const rows = await query<any>(
    `SELECT s.sku, s.sku_prefix, s.sku_digits, s.source_file, s.source_row,
            i.id AS item_id, i.name
       FROM cat_item_skus s
       JOIN cat_items i ON i.id = s.item_id
      WHERE s.sku_digits IS NOT NULL
        AND i.merged_into IS NULL
        AND i.excluded_at IS NULL
      ORDER BY s.sku_digits, s.sku`);

  const excludedCount = (await one<any>(
    `SELECT count(*)::int n FROM cat_items WHERE excluded_at IS NOT NULL`))!.n;

  /* Verdicts a person has settled. Read in place of the classifier's own
     comparison, never merged with it: a decision is not a tie-break. */
  const decided = new Map<string, { verdict: string; note: string }>();
  for (const d of await query<any>(
    `SELECT sku_digits, verdict, note FROM cat_identity_decisions`)) {
    decided.set(d.sku_digits, { verdict: d.verdict, note: d.note });
  }

  const groups = new Map<string, SkuRecord[]>();
  for (const r of rows) {
    const rec: SkuRecord = {
      sku: r.sku, prefix: r.sku_prefix, digits: r.sku_digits, name: r.name,
      sourceFile: r.source_file ?? undefined,
      sourceRow: r.source_row ?? undefined,
      itemId: r.item_id,
    };
    if (!groups.has(rec.digits)) groups.set(rec.digits, []);
    groups.get(rec.digits)!.push(rec);
  }

  /* A numeric held by one item needs no verdict. Only contested ones do. */
  const contested: GroupVerdict[] = [];
  let singles = 0;
  let byDecision = 0;
  for (const [digits, members] of groups) {
    const distinctItems = new Set(members.map((m) => m.itemId));
    if (distinctItems.size < 2) { singles++; continue; }

    const g = classifyGroup(digits, members);

    /*
     * A recorded decision replaces the verdict rather than nudging it.
     *
     * The classifier is left exactly as it is — loosening it until these
     * three agreed would quietly change every other verdict it has given, and
     * would lose the fact that a person who knows the products decided these
     * rather than a rule inferring it from spelling. The evidence trail keeps
     * the classifier's own reading beside the decision that overrode it.
     */
    const d = decided.get(digits);
    if (d && d.verdict !== g.verdict) {
      byDecision++;
      g.evidence.unshift(
        `DECIDED by review: ${d.verdict} — ${d.note} `
        + `(the comparison on its own said ${g.verdict})`);
      g.verdict = d.verdict as any;
      g.confidence = 'high';
      g.canonical = d.verdict === 'CONFIRMED_DUPLICATE'
        ? pickCanonical(members) : null;
    } else if (d) {
      g.evidence.unshift(`confirmed by review: ${d.note}`);
    }

    contested.push(g);
  }

  const by = (v: Verdict) => contested.filter((g) => g.verdict === v);
  const confirmed = by('CONFIRMED_DUPLICATE');
  const different = by('DIFFERENT_PRODUCTS');
  const review = by('NEEDS_REVIEW');

  console.log(`  SKU records          ${rows.length}`);
  console.log(`  excluded, kept for audit  ${excludedCount}`);
  console.log(`  distinct numerics    ${groups.size}`);
  console.log(`  held by one item     ${singles}`);
  console.log(`  contested            ${contested.length}`);
  if (byDecision) {
    console.log(`  settled by review    ${byDecision}`
      + '   (the comparison could not, a person did)');
  }
  console.log('');
  console.log(`    CONFIRMED_DUPLICATE  ${confirmed.length}`);
  console.log(`    DIFFERENT_PRODUCTS   ${different.length}`);
  console.log(`    NEEDS_REVIEW         ${review.length}`);

  /* ------------------------------------------------------- the report -- */
  const show = (title: string, gs: GroupVerdict[], withCanonical: boolean) => {
    if (!gs.length) return;
    console.log(`\n${'='.repeat(72)}\n${title}  (${gs.length})\n${'='.repeat(72)}`);
    for (const g of gs) {
      console.log(`\n  ${g.digits}   confidence: ${g.confidence}`);
      for (const m of g.members) {
        const mark = withCanonical && g.canonical?.sku === m.sku ? ' <- canonical' : '';
        console.log(`    ${m.sku.padEnd(15)} "${m.name}"`
          + (m.sourceFile ? `  (${m.sourceFile}:${m.sourceRow})` : '') + mark);
      }
      for (const e of g.evidence) console.log(`      ${e}`);
    }
  };

  show('CONFIRMED DUPLICATES — one product, several channel SKUs',
    confirmed, true);
  show('DIFFERENT PRODUCTS — genuine numeric collisions, kept apart',
    different, false);
  show('NEEDS REVIEW — the names do not settle it', review, false);

  if (jsonAt) {
    writeFileSync(jsonAt, JSON.stringify({
      database: db, generatedAt: new Date().toISOString(),
      counts: {
        skuRecords: rows.length, numerics: groups.size, uncontested: singles,
        confirmed: confirmed.length, different: different.length,
        needsReview: review.length,
      },
      confirmed, different, needsReview: review,
    }, null, 2));
    console.log(`\n  written to ${jsonAt}`);
  }

  /* -------------------------------------------------------- the merge -- */
  if (!apply) {
    const willFold = confirmed.reduce((n, g) => n + g.members.length - 1, 0);
    console.log(`\n  Nothing was changed. --apply would merge ${willFold} `
      + `duplicate item rows into ${confirmed.length} canonical items, and `
      + `leave ${different.length + review.length} numerics untouched.\n`);
    await closeDb();
    return;
  }

  let merged = 0, folded = 0;
  for (const g of confirmed) {
    const canonical = g.canonical!;
    const losers = g.members.filter((m) => m.itemId !== canonical.itemId);
    if (!losers.length) continue;

    await tx(async (c) => {
      for (const l of losers) {
        /* Every SKU the loser answered to moves to the canonical item. The
           strings are untouched; only which item they point at changes. */
        await c.query(
          `UPDATE cat_item_skus
              SET item_id = $1, is_canonical = false
            WHERE item_id = $2`, [canonical.itemId, l.itemId]);

        /* The row stays, retired and pointing at its survivor, so the
           decision is auditable and reversible. */
        await c.query(
          `UPDATE cat_items
              SET merged_into = $1,
                  retired_at = COALESCE(retired_at, now()),
                  merge_note = $3
            WHERE id = $2`,
          [canonical.itemId, l.itemId,
            `numeric ${g.digits}; ${g.confidence} confidence; ${g.evidence[0] ?? ''}`]);
        folded++;
      }
      /* Exactly one canonical SKU per item, which the partial unique index
         enforces — so clear first, then set. */
      await c.query(
        `UPDATE cat_item_skus SET is_canonical = false WHERE item_id = $1`,
        [canonical.itemId]);
      await c.query(
        `UPDATE cat_item_skus SET is_canonical = true WHERE sku = $1`,
        [canonical.sku]);
      await c.query(
        `UPDATE cat_items SET sku = $1 WHERE id = $2`,
        [canonical.sku, canonical.itemId]);
    });
    merged++;
  }

  const live = await one<any>(
    `SELECT count(*)::int n FROM cat_items
      WHERE merged_into IS NULL AND excluded_at IS NULL`);
  const ambiguous = await one<any>(
    `SELECT count(*)::int n FROM cat_sku_resolution WHERE ambiguous`);

  console.log(`\n  ${merged} groups merged, ${folded} duplicate item rows folded.`);
  console.log(`  live items now           ${live.n}`);
  console.log(`  numerics still ambiguous ${ambiguous.n}`
    + '   (the genuine collisions and anything awaiting review)');
  console.log('');
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.stack ?? e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
