/**
 * The Sheet's own Items tab, matched against the approved SKU reference.
 *
 *   npx tsx src/modules/warehouse/migration/map-sheet-items.ts          # report
 *   npx tsx src/modules/warehouse/migration/map-sheet-items.ts --apply  # write
 *
 *   --out=<dir>   where the CSV goes (default docs/warehouse-migration/review)
 *
 * ## The gap this closes
 *
 * The catalogue was built from the two SKU reference files and from the
 * ledger's own names. The **Items tab** is a third population and was never
 * read into it: 202 names, of which 13 are in the catalogue.
 *
 * They are not 189 missing products. They are largely the *same* products
 * under the Sheet's own naming convention:
 *
 *   reference   `Moonlit Isles Square Silk Scarf`   WGS-320018
 *   Items tab   `Moonlit Isles Square Silk`
 *
 * So this matches them, and only then creates what genuinely has no SKU.
 *
 * ## The rules it works under
 *
 * **An approved SKU is never regenerated, renumbered or normalised.** A
 * match attaches the Sheet's name to the item that already holds the SKU;
 * it never writes a SKU.
 *
 * **Ambiguity is reported, not resolved.** Where more than one catalogue
 * item is a candidate, or the classifier is unsure, the row comes out as
 * `REVIEW` with its candidates listed and nothing is written. A scarf and a
 * brooch must stay separate however alike their names look.
 *
 * **Nothing is merged.** Two Sheet names that both match one item are both
 * recorded against it as alternate names; two items are never collapsed.
 *
 * **A new item gets a generated SKU, never the Sheet's item code.** The old
 * colour/kind code is retired; it is kept on `legacy_item_code` for
 * traceability and is not an identifier.
 *
 * **`Unclassified` is never automatic.** It is used only where the Material
 * is known and the Kind is the Sheet's own `--`, which is its marker for
 * "not stated" — inventing a category the source declines to give is the
 * one thing this must not do.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { query, closeDb, tx } from '../../../common/db';
import { compareNames } from '../../catalogue/identity';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const outDir = args.find((a) => a.startsWith('--out='))?.slice(6)
  ?? 'docs/warehouse-migration/review';

/* Columns on `Creating New Item`. */
const COL = {
  code: 7, colour: 1, kind: 2, material: 3, description: 8,
  /* M, N, O — typed by the business, never read by the application. The
     only per-item cost the Real workbook holds. See migration 0079. */
  weight: 12, productCost: 13, shippingCost: 14,
};

/**
 * Material + Kind, as the Sheet writes them, to the catalogue's Category.
 *
 * Written out rather than inferred. Every pair here was read off the tab —
 * there are twenty of them — and each one is a statement about what a
 * product *is*, which is not something a string match should be deciding.
 *
 * A pair that is absent is reported, not guessed. `--` is the Sheet's own
 * marker for "not stated" and is the only thing that may become
 * `Unclassified`, under the Material it names.
 */
const CATEGORY_OF: Record<string, string> = {
  /*
   * The Sheet's "Cotton" is the SKU scheme's **Modal**.
   *
   * This is not an inference from the fabric; the reference files say it.
   * The event file lists twenty-three items of `TYPE = Plain Cotton`, every
   * one named `… Cotton modal- THE LUCKY FIND`, and every one carrying a
   * `WLPOS-110xxx` SKU — and block **110 is Plain Modal**. The same names
   * are already in the catalogue under Modal, merged into their `WGS-110xxx`
   * counterparts.
   *
   * Taking the Sheet's word literally and creating a Cotton material would
   * have duplicated seventy-nine items that already hold approved SKUs —
   * which the first pass of this mapper did, and which is why it is written
   * down here rather than left to a string match.
   */
  'Cotton|Plain': 'Plain Modal',
  'Cotton|Printed': 'Printed Modal',
  /* `Cotton|Square` is one row and has no counterpart in either reference
     file. Deliberately unmapped, so it comes out as REVIEW. */
  /* Bamboo — the catalogue already has these three. */
  'Bamboo|Plain': 'Scarf',
  'Bamboo|Innercap': 'Innercap',
  'Bamboo|Set': 'Scarf Set',
  /* Silk — likewise. */
  'Silk|Square': 'Square Silk Scarf',
  'Silk|rectangle': 'Rectangle Scarf',
  'Silk|Mitzah': 'Mitzah',
  /* Accessories: the Sheet puts the thing itself in the Material column. */
  'Magnetic|Pins': 'Accessories',
  'Brooch|--': 'Accessories',
  'Bag|Plain': 'Accessories',
  'Bag|Package': 'Accessories',
};

/**
 * Pairs that are deliberately **not** mapped, with the reason.
 *
 * A bundle is several products sold together, not a product with a SKU of
 * its own, and filing one as an item would double every piece in it.
 */
const NOT_AN_ITEM: Record<string, string> = {
  'Cotton|Bundles': 'a bundle is several products sold together, not an item',
  'Bamboo|Bundles': 'a bundle is several products sold together, not an item',
  'Bag|Bundles': 'a bundle is several products sold together, not an item',
};

/**
 * Rows somebody typed to see what the form did.
 *
 * Named one by one rather than matched on `/^test/i`, because a pattern
 * would eventually swallow a real product — and the cost is asymmetric: a
 * created item consumes a number from a live SKU block permanently, and the
 * block counter only ever goes up. `Testtttttt` would take an Accessories
 * number and `TEST Printed Cotton` a Printed Modal one, and neither could be
 * handed back.
 *
 * They stay in the report as SKIPPED with this reason, so the rows are still
 * accounted for and nothing is silently dropped.
 */
const NOT_A_PRODUCT: Record<string, string> = {
  'TEST Printed Cotton': 'a test row — creating it would consume a Printed '
    + 'Modal SKU, and a block counter never goes back',
  'Testtttttt': 'a test row — creating it would consume an Accessories SKU, '
    + 'and a block counter never goes back',
};

/** Which Material the Sheet's word means. `Magnetic`/`Brooch`/`Bag` are
    the accessory itself written in the Material column. */
const MATERIAL_OF: Record<string, string> = {
  /* "Cotton" is Modal — see CATEGORY_OF above. */
  Cotton: 'Modal', Bamboo: 'Bamboo', Silk: 'Silk',
  Satin: 'Satin', Chiffon: 'Chiffon',
  Magnetic: 'Accessories', Brooch: 'Accessories', Bag: 'Accessories',
};

/**
 * Matches the classifier would not confirm, settled against the reference
 * files and written out here with the evidence that settled each one.
 *
 * This exists for the same reason `CATEGORY_OF` does: the alternative is a
 * looser classifier, and a looser classifier decides the *next* hard case
 * silently. Each entry below is a statement somebody can check and reverse;
 * a threshold is not.
 *
 * **A SKU here is never allocated — only pointed at.** Every one is a string
 * that already exists in a reference file and is already held by a catalogue
 * item. Anything with no such item stays `REVIEW` and nothing is written.
 */
const RESOLVED: Record<string, { sku: string; why: string }> = {
  /*
   * "Beaux Blue" is "Beau bleu" half-anglicised.
   *
   * Every Silk design in the Items tab appears as a J/K pair -- `J` is
   * Square and `K` is rectangle in the legacy code -- and every pair but
   * this one matched a `WGS-320xxx`/`WGS-310xxx` pair of the same design.
   * `Beau bleu` is the only reference Silk design left unclaimed and these
   * are the only Silk rows left unmatched, so the pairing is forced on both
   * sides. The shape letters corroborate: 118A**K**09 is the rectangle,
   * 118A**J**09 the square, and the reference names say the same.
   */
  'Beaux Blue rectangle Silk': {
    sku: 'WGS-310001',
    why: 'the only unclaimed Silk design in the reference ("Beau bleu"), and '
      + 'legacy 118AK09 says rectangle, which WGS-310001 is',
  },
  'Beaux Blue Square Silk': {
    sku: 'WGS-320001',
    why: 'the only unclaimed Silk design in the reference ("Beau bleu"), and '
      + 'legacy 118AJ09 says square, which WGS-320001 is',
  },
  /*
   * `-- Innercap` is the same product with the Material cell left blank.
   *
   * The legacy code is `[design][A][kind][material]`. Design 17 holds both
   * `17AD08` ("Black  Innercap --") and `17AD10` ("Black  Innercap Bamboo"):
   * same design, same kind letter `D`, differing only in the material
   * digits, where `08` is the Sheet's own `--` and `10` is Bamboo. Every
   * Innercap in **both** reference files is Bamboo, block 220 -- there is
   * exactly one Innercap family -- so `--` here is an unfilled cell, not a
   * second product.
   *
   * Re-checked 2026-12-07 against the whole of both populations, and two
   * further facts settle it beyond the design-code argument:
   *
   *   1. The reference files themselves SKU an `Innercap --` name as
   *      Bamboo. `WLS-220027` is called, verbatim, "Beige Innercap --" and
   *      its material is Bamboo. The business has already made this exact
   *      mapping once, in its own SKU file.
   *   2. `--` appears in the Material column of **five** Items-tab rows in
   *      the entire tab, and all five are Innercaps (47AD08, 17AD08, 57AD08,
   *      58AD08, 59AD08). It is not a material that happens to be rare; it
   *      is an unfilled cell on one early block of rows.
   *
   * The arithmetic agrees too: against the workbook's own
   * ` Warehouses Summury`, which is SUMIF over the same ledger, our balance
   * for the merged item equals the SUM of the sheet's two rows exactly
   * (18 + 426 = 444 at WH-02). No stock moves either way; what is at stake
   * is only whether it sits under one heading or two.
   *
   * The ledger already agrees: `wh_item_name_map_dev` resolves both
   * spellings to this same item, a decision taken before this file existed.
   * Creating an item for the `--` spelling would split one product's stock
   * across two rows, which is the duplication this mapper is here to stop.
   */
  'Black  Innercap --': {
    sku: 'WGS-220003',
    why: 'legacy 17AD08 and 17AD10 are one design and one kind differing only '
      + 'in the material digits, where 08 is the Sheet\'s "--"; every '
      + 'reference Innercap is Bamboo, and the ledger map already resolves '
      + 'both spellings to this item',
  },
  'White Innercap --': {
    sku: 'WGS-220026',
    why: 'legacy 57AD08 and 57AD10 are one design and one kind differing only '
      + 'in the material digits, where 08 is the Sheet\'s "--"; every '
      + 'reference Innercap is Bamboo, and the ledger map already resolves '
      + 'both spellings to this item',
  },
};

type Outcome = 'EXACT' | 'CONFIDENT' | 'NEW' | 'REVIEW' | 'SKIPPED';

interface Row {
  sourceRow: number;
  sheetName: string;
  colour: string;
  kind: string;
  material: string;
  /** The Group cell the sheet computed, kept verbatim. See migration 0071. */
  group: string;
  legacyCode: string;
  /*
   * The three cost cells, as text, exactly as the Sheet held them.
   * Empty string means the cell was blank — which is not zero, and is
   * written as null. See migration 0079.
   */
  weight: string;
  productCost: string;
  shippingCost: string;
  outcome: Outcome;
  matchedName?: string;
  sku?: string;
  materialName?: string;
  categoryName?: string;
  note: string;
  candidates?: string[];
}

const norm = (s: unknown) =>
  String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * A money or weight cell, kept only if it really is a number.
 *
 * The Sheet's cost columns hold `144.215`, `650`, and in some rows a
 * thousands comma or a stray currency word. Anything that does not read as
 * a finite number is dropped rather than coerced, because a cost that was
 * not a number is not a cost of zero — it is a cell nobody filled in, and
 * 0079 stores that as null on purpose.
 *
 * Returns the cell as text so the caller can pass it straight to a
 * parameterised NULLIF; '' is "the Sheet had nothing here".
 */
const money = (cell: unknown): string => {
  const raw = String(cell ?? '').replace(/,/g, '').trim();
  if (!raw) return '';
  const n = Number(raw);
  return Number.isFinite(n) ? String(n) : '';
};

async function main() {
  /*
   * This was marked rehearsal tooling and refused production outright —
   * before it had even looked at whether it was being asked to write, so the
   * read-only report was blocked too. That is backwards twice over. The
   * report is the only way to see what the Items tab would do to a catalogue,
   * and the SKU allocator lives here: on production, a product that genuinely
   * has no SKU has no other path into `cat_items` than this command.
   *
   * So it runs anywhere in report mode, and writes to production only with
   * --confirm-production. What makes it safe there is not the refusal — it is
   * that an approved SKU is never regenerated, ambiguity comes out as REVIEW
   * with nothing written, and a new item's SKU comes from the same
   * Material/Category/counter allocator every other item went through.
   */
  const target = await assertWriteAllowed(
    APPLY, confirmsProduction(args), 'write catalogue items and names into');
  const db = target.db;

  console.log(`\nMapping the Items tab · ${describeTarget(target)}`
    + `${APPLY ? ' · APPLYING' : ' · report only'}\n`);

  /* ------------------------------------------------- what the Sheet has */
  const staged = await query<any>(
    `SELECT DISTINCT ON (lower(btrim(regexp_replace(cells->>8,'\\s+',' ','g'))))
            source_row,
            btrim(cells->>8) AS name,
            btrim(COALESCE(cells->>1,'')) AS colour,
            btrim(COALESCE(cells->>2,'')) AS kind,
            btrim(COALESCE(cells->>3,'')) AS material,
            btrim(COALESCE(cells->>7,'')) AS code,
            btrim(COALESCE(cells->>9,'')) AS grp,
            btrim(COALESCE(cells->>12,'')) AS weight,
            btrim(COALESCE(cells->>13,'')) AS product_cost,
            btrim(COALESCE(cells->>14,'')) AS shipping_cost
       FROM wh_import_rows
      WHERE tab = 'Creating New Item'
        AND source_row > 2
        AND btrim(COALESCE(cells->>8,'')) <> ''
        AND cells->>8 NOT LIKE '#%'
      ORDER BY lower(btrim(regexp_replace(cells->>8,'\\s+',' ','g'))), source_row`);

  if (!staged.length) {
    console.log('  The Items tab has not been staged. Run the extractor first.');
    await closeDb();
    process.exit(1);
  }

  /* --------------------------------------------- what the catalogue has */
  const catalogue = await query<any>(
    `SELECT i.id, i.name, i.sku, m.name AS material, c.name AS category,
            i.retired_at IS NOT NULL AS retired
       FROM cat_items i
       JOIN cat_materials m ON m.id = i.material_id
       JOIN cat_categories c ON c.id = i.category_id
      WHERE i.merged_into IS NULL AND i.excluded_at IS NULL`);

  const byName = new Map<string, any>();
  for (const i of catalogue) byName.set(norm(i.name), i);

  const rows: Row[] = [];

  for (const s of staged) {
    const base: Row = {
      sourceRow: Number(s.source_row),
      sheetName: s.name,
      colour: s.colour, kind: s.kind, material: s.material,
      group: s.grp && !s.grp.startsWith('#') ? s.grp : '',
      legacyCode: s.code && !s.code.startsWith('#') ? s.code : '',
      weight: money(s.weight),
      productCost: money(s.product_cost),
      shippingCost: money(s.shipping_cost),
      outcome: 'NEW', note: '',
    };

    /* 0a. Rows typed to test the form. Reported, never created. */
    if (NOT_A_PRODUCT[s.name]) {
      rows.push({ ...base, outcome: 'SKIPPED', note: NOT_A_PRODUCT[s.name] });
      continue;
    }

    /* 0. Settled by hand against the reference files, with the evidence
          recorded in RESOLVED. The item must already exist and already hold
          the SKU; if it does not, this falls through to the classifier
          rather than inventing anything. */
    const settled = RESOLVED[s.name];
    if (settled) {
      const target = catalogue.find((i: any) => i.sku === settled.sku);
      if (target) {
        rows.push({
          ...base, outcome: 'CONFIDENT', matchedName: target.name,
          sku: target.sku, materialName: target.material,
          categoryName: target.category,
          note: `settled by review: ${settled.why}`,
        });
        continue;
      }
      console.log(`  ! RESOLVED names ${settled.sku} for "${s.name}", but no `
        + 'item holds that SKU — falling through to the classifier');
    }

    /* 1. The same name, spacing and case aside. */
    const exact = byName.get(norm(s.name));
    if (exact) {
      rows.push({
        ...base, outcome: 'EXACT', matchedName: exact.name, sku: exact.sku,
        materialName: exact.material, categoryName: exact.category,
        note: 'the catalogue already holds this name',
      });
      continue;
    }

    /*
     * 2. The same product under the two conventions.
     *
     * The classifier is the one built for the SKU files: product type and
     * shape words are decisive, and only the design name is compared
     * loosely. A scarf never matches a brooch however alike the rest reads.
     */
    const confirmed: any[] = [];
    const unsure: any[] = [];
    for (const item of catalogue) {
      const v = compareNames(s.name, item.name);
      if (v.verdict === 'CONFIRMED_DUPLICATE') confirmed.push({ item, v });
      else if (v.verdict === 'NEEDS_REVIEW') unsure.push({ item, v });
    }

    /*
     * 3. The Sheet's own Kind column decides between them.
     *
     * `Apple Green Plain Bamboo` matches three catalogue items on the design
     * name — the scarf, the inner cap and the set — and the classifier
     * cannot choose, because the design name really is identical in all
     * three. But the Sheet *says which*: `Kind = Plain`, which is the
     * Scarf category. That is structured data the source gives, not a
     * guess, and using it is what the agreed Material + Category
     * classification is for.
     *
     * A candidate whose Material disagrees is not a weaker match, it is a
     * different product: one item has exactly one Material, so a Cotton
     * item and a Modal item of the same design are two things.
     */
    const pair = `${s.material}|${s.kind}`;
    const wantMaterial = MATERIAL_OF[s.material];
    const wantCategory = CATEGORY_OF[pair];

    const aligned = confirmed.filter(({ item }) =>
      wantMaterial && item.material === wantMaterial
      && wantCategory && item.category === wantCategory);

    if (aligned.length === 1) {
      const { item, v } = aligned[0];
      rows.push({
        ...base, outcome: 'CONFIDENT', matchedName: item.name, sku: item.sku,
        materialName: item.material, categoryName: item.category,
        note: `${v.evidence}; and the Sheet's own `
          + `"${s.material} / ${s.kind}" picks ${item.category} out of `
          + `${confirmed.length} candidate${confirmed.length === 1 ? '' : 's'}`,
      });
      continue;
    }

    /* One candidate, nothing to disambiguate against, and the Sheet's own
       classification agrees with it. */
    if (confirmed.length === 1 && aligned.length === 0
        && wantMaterial && confirmed[0].item.material === wantMaterial
        && !wantCategory) {
      const { item, v } = confirmed[0];
      rows.push({
        ...base, outcome: 'CONFIDENT', matchedName: item.name, sku: item.sku,
        materialName: item.material, categoryName: item.category,
        note: `${v.evidence}; same material, and the Sheet states no kind`,
      });
      continue;
    }

    /*
     * Candidates exist, but none under the Material the Sheet declares.
     *
     * This is a different product that happens to share a design name — the
     * same print on Cotton and on Modal are two items with two SKUs. It is
     * created as new, and the near misses are carried in the explanation so
     * the judgement can be objected to rather than discovered.
     */
    const sameMaterial = confirmed.filter(({ item }) =>
      wantMaterial && item.material === wantMaterial);

    if (confirmed.length && !sameMaterial.length && wantMaterial && wantCategory) {
      rows.push({
        ...base, outcome: 'NEW',
        materialName: wantMaterial, categoryName: wantCategory,
        note: `the design name exists in ${confirmed[0].item.material}, but `
          + `the Sheet says this one is ${s.material} — one item has one `
          + 'material, so these are two products',
        candidates: confirmed.slice(0, 4)
          .map((x) => `not this: ${x.item.name} [${x.item.sku}] (${x.item.material})`),
      });
      continue;
    }

    if (confirmed.length || unsure.length) {
      /* Still more than one, or nothing the classifier would confirm.
         Reported with its candidates; nothing is written. */
      const all = [...confirmed, ...unsure];
      rows.push({
        ...base, outcome: 'REVIEW',
        note: confirmed.length > 1
          ? `${confirmed.length} catalogue items match this name and the `
            + `Sheet's "${s.material} / ${s.kind}" does not pick one`
          : 'the classifier would not confirm the match',
        candidates: all.slice(0, 6)
          .map((x) => `${x.item.name} [${x.item.sku}] (${x.item.material} / `
            + `${x.item.category}) — ${x.v.evidence}`),
      });
      continue;
    }

    /* 4. Genuinely new, with nothing like it in the catalogue. */
    if (NOT_AN_ITEM[pair]) {
      rows.push({ ...base, outcome: 'SKIPPED', note: NOT_AN_ITEM[pair] });
      continue;
    }

    const materialName = MATERIAL_OF[s.material];
    if (!materialName) {
      rows.push({
        ...base, outcome: 'REVIEW',
        note: `"${s.material}" is not a material this knows. Add the mapping `
          + 'or say what it is.',
      });
      continue;
    }

    let categoryName = CATEGORY_OF[pair];
    if (!categoryName) {
      if (s.kind === '--') {
        /* The Sheet's own marker for "not stated". The only thing that may
           become Unclassified, and only under the Material it names. */
        categoryName = 'Unclassified';
      } else {
        rows.push({
          ...base, outcome: 'REVIEW',
          note: `no category for "${s.material} / ${s.kind}". Add the pair `
            + 'rather than letting it fall to Unclassified.',
        });
        continue;
      }
    }

    rows.push({
      ...base, outcome: 'NEW',
      materialName, categoryName,
      note: categoryName === 'Unclassified'
        ? 'the Sheet states no kind ("--"), so the category is not known'
        : `from the Sheet's own ${s.material} / ${s.kind}`,
    });
  }

  /* ------------------------------------------------------------ report */
  const by = (o: Outcome) => rows.filter((r) => r.outcome === o);
  console.log('  outcome      rows');
  console.log('  ' + '-'.repeat(30));
  for (const o of ['EXACT', 'CONFIDENT', 'NEW', 'REVIEW', 'SKIPPED'] as Outcome[]) {
    console.log(`  ${o.padEnd(12)} ${String(by(o).length).padStart(4)}`);
  }
  console.log(`  ${'total'.padEnd(12)} ${String(rows.length).padStart(4)}`);

  const newPairs = new Map<string, number>();
  for (const r of by('NEW')) {
    const k = `${r.materialName} / ${r.categoryName}`;
    newPairs.set(k, (newPairs.get(k) ?? 0) + 1);
  }
  if (newPairs.size) {
    console.log('\n  new items would be created under:');
    for (const [k, n] of [...newPairs].sort()) {
      console.log(`    ${String(n).padStart(4)}  ${k}`);
    }
  }

  if (by('REVIEW').length) {
    console.log(`\n  ${by('REVIEW').length} need a person:`);
    for (const r of by('REVIEW').slice(0, 12)) {
      console.log(`    row ${r.sourceRow}  "${r.sheetName}" — ${r.note}`);
      for (const c of r.candidates ?? []) console.log(`        · ${c}`);
    }
    if (by('REVIEW').length > 12) {
      console.log(`    … and ${by('REVIEW').length - 12} more in the CSV`);
    }
  }

  /* The CSV, which is what gets argued with. */
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, 'sku-mapping.csv');
  writeFileSync(file, [
    ['source_row', 'sheet_item_name', 'matched_reference_name', 'assigned_sku',
      'material', 'category', 'match_type', 'sheet_colour', 'sheet_kind',
      'sheet_material', 'legacy_item_code',
      'sheet_weight', 'sheet_product_cost', 'sheet_shipping_cost',
      'explanation', 'candidates'].join(','),
    ...rows.map((r) => [
      r.sourceRow, r.sheetName, r.matchedName ?? '', r.sku ?? '',
      r.materialName ?? '', r.categoryName ?? '', r.outcome,
      r.colour, r.kind, r.material, r.legacyCode,
      r.weight, r.productCost, r.shippingCost, r.note,
      (r.candidates ?? []).join(' | '),
    ].map(esc).join(',')),
  ].join('\n'), 'utf8');
  console.log(`\n  Written: ${file}`);

  if (!APPLY) {
    console.log('\n  Nothing was written. Re-run with --apply to write the');
    console.log('  matches and create the new items.');
    await closeDb();
    return;
  }

  /* ------------------------------------------------------------- apply */
  let attached = 0;
  let created = 0;
  /** Items given the colour, kind, group and code the Sheet typed. */
  let described = 0;
  /** Rows loaded into the three coding tables. */
  let codingKeys = 0;
  /** Names the Keys tab gives more than one code. */
  let collisions = 0;

  await tx(async (c) => {
    /* Materials and categories the new items need, created through the same
       allocator every other pair went through — codes are allocated, never
       computed. */
    for (const [pairKey] of newPairs) {
      const [materialName, categoryName] = pairKey.split(' / ');
      const material = (await c.query(
        `SELECT id, code FROM cat_materials WHERE lower(name) = lower($1)`,
        [materialName])).rows[0]
        ?? (await c.query(
          `INSERT INTO cat_materials (code, name)
           SELECT COALESCE(MAX(code),0) + 1, $1 FROM cat_materials
           RETURNING id, code`, [materialName])).rows[0];

      const exists = (await c.query(
        `SELECT 1 FROM cat_categories
          WHERE material_id = $1 AND lower(name) = lower($2)`,
        [material.id, categoryName])).rows[0];
      if (exists) continue;

      if (categoryName === 'Unclassified') {
        await c.query(
          `INSERT INTO cat_categories (material_id, name, sku_code, is_unclassified)
           SELECT $1, 'Unclassified',
                  lpad((SELECT min(cand)
                          FROM generate_series($2::int * 100, $2::int * 100 + 90, 10)
                               AS cand
                         WHERE NOT EXISTS (SELECT 1 FROM cat_categories c2
                                            WHERE c2.sku_code = lpad(cand::text,3,'0')))::text, 3, '0'),
                  true`, [material.id, material.code]);
      } else {
        await c.query(
          `INSERT INTO cat_categories (material_id, name, sku_code)
           SELECT $1, $2,
                  lpad((SELECT min(cand)
                          FROM generate_series($3::int * 100, $3::int * 100 + 90, 10)
                               AS cand
                         WHERE NOT EXISTS (SELECT 1 FROM cat_categories c2
                                            WHERE c2.sku_code = lpad(cand::text,3,'0')))::text, 3, '0')`,
          [material.id, categoryName, material.code]);
      }
      /* Every pair gets its own counter, starting at 1. */
      await c.query(
        `INSERT INTO cat_sku_counters (sku_code, next_value)
         SELECT sku_code, 1 FROM cat_categories
          WHERE material_id = $1 AND lower(name) = lower($2)
         ON CONFLICT (sku_code) DO NOTHING`, [material.id, categoryName]);
    }

    /*
     * The matches: the Sheet's name recorded against the item that already
     * holds the SKU. The SKU itself is never touched.
     *
     * This writes to `cat_item_names` (0068) and **not** to
     * `legacy_item_name`. That column is the ledger's join key, it is
     * single-valued and uniquely indexed, and every item already has it set
     * — so the write this replaced could only ever have matched nothing (its
     * `IS NULL` guard) or overwritten the key 35,000 movements resolve
     * through. An Items-tab name is a third spelling, and a third spelling
     * needs a row of its own, not a column somebody else is using.
     *
     * `ON CONFLICT DO NOTHING` on the normalised key: a name the catalogue
     * already answers to is already recorded, and re-running must be a
     * no-op rather than an error.
     */
    for (const r of [...by('EXACT'), ...by('CONFIDENT')]) {
      if (norm(r.sheetName) === norm(r.matchedName)) continue;
      const done = await c.query(
        `INSERT INTO cat_item_names
           (item_id, name, source, source_row, note, legacy_code)
         SELECT COALESCE(i.merged_into, i.id), $2, 'items_tab', $3, $4,
                NULLIF($5, '')
           FROM cat_items i
          WHERE lower(btrim(regexp_replace(i.name,'\\s+',' ','g'))) = $1
         ON CONFLICT (name_key) DO UPDATE
            -- Only ever fills a gap. A code already recorded against this
            -- spelling is what the Sheet issued it under, and a later run
            -- does not rewrite it. 0078.
            SET legacy_code = COALESCE(cat_item_names.legacy_code,
                                       EXCLUDED.legacy_code)`,
        [norm(r.matchedName), r.sheetName, r.sourceRow, r.note,
          r.legacyCode ?? '']);
      attached += done.rowCount ?? 0;
    }

    /* The new items, each through the allocator. */
    for (const r of by('NEW')) {
      const pair = (await c.query(
        `SELECT c.id, c.sku_code, c.material_id FROM cat_categories c
           JOIN cat_materials m ON m.id = c.material_id
          WHERE lower(m.name) = lower($1) AND lower(c.name) = lower($2)`,
        [r.materialName, r.categoryName])).rows[0];
      if (!pair) continue;

      const taken = (await c.query(
        `UPDATE cat_sku_counters SET next_value = next_value + 1
          WHERE sku_code = $1 AND next_value <= 999
          RETURNING next_value - 1 AS count`, [pair.sku_code])).rows[0];
      if (!taken) {
        console.log(`  ! block ${pair.sku_code} is full — "${r.sheetName}" not created`);
        continue;
      }

      const sku = `WLS-${pair.sku_code}${String(taken.count).padStart(3, '0')}`;
      const made = await c.query(
        `INSERT INTO cat_items
           (name, material_id, category_id, sku, legacy_item_code, legacy_item_name,
            sheet_color, sheet_kind, sheet_group,
            sheet_weight, sheet_product_cost, sheet_shipping_cost)
         VALUES ($1,$2,$3,$4,$5,$1,$6,$7,$8,
                 NULLIF($9,'')::numeric, NULLIF($10,'')::numeric,
                 NULLIF($11,'')::numeric)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [r.sheetName, pair.material_id, pair.id, sku, r.legacyCode || null,
          r.colour || null, r.kind || null, r.group || null,
          r.weight, r.productCost, r.shippingCost]);
      /* Its own name, recorded where every other name is, so one lookup
         finds it. */
      if (made.rows[0]) {
        await c.query(
          `INSERT INTO cat_item_names
             (item_id, name, source, source_row, note, legacy_code)
           VALUES ($1,$2,'items_tab',$3,$4,NULLIF($5,''))
           ON CONFLICT (name_key) DO NOTHING`,
          [made.rows[0].id, r.sheetName, r.sourceRow, r.note,
            r.legacyCode ?? '']);
      }
      created++;
      r.sku = sku;
    }

    /*
     * The typed attributes, onto the items that already existed.
     *
     * The create path above sets them inline, but it only runs for items the
     * catalogue did not have — 7 of 207 at the rehearsal. The other 200 were
     * matched to rows that already existed, and without this pass their
     * colour, kind and group stay null and `items()` answers with the
     * category for two of them and blank for the third. That is the
     * difference this whole step exists to close.
     *
     * Written only where the Sheet actually had a value, and never over a
     * value that is already there: re-running must not blank a column
     * because one run read a half-filled row. `legacy_item_code` is included
     * for the same reason it is on the insert — it was populated for 7 items
     * and the tab carries it for 202.
     */
    for (const r of [...by('EXACT'), ...by('CONFIDENT')]) {
      const done = await c.query(
        `UPDATE cat_items i
            SET sheet_color      = COALESCE(i.sheet_color,      NULLIF($2,'')),
                sheet_kind       = COALESCE(i.sheet_kind,       NULLIF($3,'')),
                sheet_group      = COALESCE(i.sheet_group,      NULLIF($4,'')),
                legacy_item_code = COALESCE(i.legacy_item_code, NULLIF($5,'')),
                sheet_weight        = COALESCE(i.sheet_weight,
                                       NULLIF($6,'')::numeric),
                sheet_product_cost  = COALESCE(i.sheet_product_cost,
                                       NULLIF($7,'')::numeric),
                sheet_shipping_cost = COALESCE(i.sheet_shipping_cost,
                                       NULLIF($8,'')::numeric)
          WHERE lower(btrim(regexp_replace(i.name,'\\s+',' ','g'))) = $1
            AND i.merged_into IS NULL
            AND (i.sheet_color IS NULL OR i.sheet_kind IS NULL
                 OR i.sheet_group IS NULL OR i.legacy_item_code IS NULL
                 OR i.sheet_weight IS NULL OR i.sheet_product_cost IS NULL
                 OR i.sheet_shipping_cost IS NULL)`,
        [norm(r.matchedName), r.colour, r.kind, r.group, r.legacyCode,
          r.weight, r.productCost, r.shippingCost]);
      described += done.rowCount ?? 0;
    }

    /*
     * The Keys tab, so `codingTables()` has something to answer with.
     *
     * Three maps in one tab, side by side rather than stacked: colours in
     * A/B, kinds in D/E, materials in G/H. Read the same way the Sheets
     * reader reads them — from row 2, skipping any pair where either half is
     * blank — so the two implementations agree by construction rather than
     * by coincidence.
     *
     * `ON CONFLICT ... DO UPDATE` rather than DO NOTHING: unlike an item,
     * a coding entry is a lookup and the sheet is its only source, so a code
     * that has been corrected there should be corrected here on the next
     * run. There is nothing local to protect.
     *
     * **One row per name, the last one.** The real Keys tab has colours
     * listed twice with different codes -- `Emerald Queen` as 34 and 41,
     * `Moon Dust` as 36 and 39 -- which is why this cannot be a plain
     * INSERT: PostgreSQL refuses to let one statement update the same key
     * twice. Last-by-row wins, because that is what the Sheets reader does.
     * It builds its map with `out[name] = code` while walking the rows in
     * order, so a later row silently replaces an earlier one, and the two
     * implementations have to disagree about nothing -- including about
     * which of two conflicting codes is the answer.
     *
     * Worth knowing rather than worth hiding: a name with two codes is
     * something somebody should look at, so it is counted and printed.
     */
    const KEYS_COLS: Array<[string, number, number]> = [
      ['color', 0, 1], ['kind', 3, 4], ['material', 6, 7],
    ];
    for (const [table, nameCol, codeCol] of KEYS_COLS) {
      const clash = await c.query(
        `SELECT btrim(cells->>($1::int)) AS name,
                count(DISTINCT btrim(cells->>($2::int)))::int AS codes
           FROM wh_import_rows
          WHERE tab = 'Keys' AND source_row > 1
            AND btrim(COALESCE(cells->>($1::int),'')) <> ''
            AND btrim(COALESCE(cells->>($2::int),'')) <> ''
          GROUP BY 1 HAVING count(DISTINCT btrim(cells->>($2::int))) > 1`,
        [nameCol, codeCol]);
      for (const row of clash.rows) {
        console.log(`  ! ${table} "${row.name}" has ${row.codes} different `
          + 'codes on the Keys tab; the last one wins, as it does in the sheet');
        collisions++;
      }

      const done = await c.query(
        `INSERT INTO cat_coding_keys
           (coding_table, name, code, source_spreadsheet_id, source_row)
         SELECT DISTINCT ON (btrim(r.cells->>($2::int)))
                $1,
                btrim(r.cells->>($2::int)),
                btrim(r.cells->>($3::int)),
                run.spreadsheet_id,
                r.source_row
           FROM wh_import_rows r
           JOIN wh_import_runs run ON run.id = r.run_id
          WHERE r.tab = 'Keys'
            AND r.source_row > 1
            AND btrim(COALESCE(r.cells->>($2::int),'')) <> ''
            AND btrim(COALESCE(r.cells->>($3::int),'')) <> ''
          ORDER BY btrim(r.cells->>($2::int)), r.source_row DESC
         ON CONFLICT (coding_table, name) DO UPDATE
            SET code = EXCLUDED.code,
                source_row = EXCLUDED.source_row,
                imported_at = now()`,
        [table, nameCol, codeCol]);
      codingKeys += done.rowCount ?? 0;
    }
  });

  console.log(`\n  Sheet names attached to existing items: ${attached}`);
  console.log(`  New items created with generated SKUs:  ${created}`);
  console.log(`  Items given colour / kind / group / code: ${described}`);
  /* What the Sheet's own cost columns carried across. Printed because a
     cost that silently stopped arriving would otherwise look like an item
     that never had one. */
  const withCost = (await query<any>(
    `SELECT count(*) FILTER (WHERE sheet_product_cost IS NOT NULL) AS cost,
            count(*) FILTER (WHERE sheet_shipping_cost IS NOT NULL) AS ship
       FROM cat_items`))[0];
  console.log(`  Items carrying the Sheet's Products Cost: ${withCost.cost}`
    + `  (shipping ${withCost.ship})`);
  console.log(`  Coding-key rows loaded from Keys:        ${codingKeys}`);
  console.log(`  Names with more than one code on Keys:   ${collisions}`);
  console.log(`  Left for review, nothing written:        ${by('REVIEW').length}`);

  await closeDb();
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
