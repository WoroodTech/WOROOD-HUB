/**
 * The item catalogue, taken straight from `Creating New Item`.
 *
 *   npx tsx src/modules/warehouse/migration/import-catalogue.ts --run=<uuid>
 *   … --apply --confirm-production
 *
 * The old route to the catalogue was to read item *names* off the ledger and
 * decide, one at a time, which catalogue row each one meant. That work is
 * what `item-name-mapping.ts` and `create-historical-items.ts` exist for, and
 * it was necessary while the ledger was the only source.
 *
 * It is not necessary any more. `Creating New Item` carries an `Item Code`
 * per row -- `02AC01`, `162BD19` -- and ` Warehouses Summury` carries the
 * same code in its first column. The two join exactly, on a value a person
 * typed, so the whole business of matching on a name that may have a double
 * space in it disappears.
 *
 * Four ways a sheet row meets the catalogue, in order, and the order is the
 * point: each tier only sees what the ones above it could not place.
 *
 *   1. by `legacy_item_code`   the code is already on a catalogue row
 *   2. by an approved mapping  the code is new but the *name* was already
 *                              decided, so the code is written onto the item
 *                              that decision named -- never a second row
 *   3. skipped on purpose      its Group is outside the warehouse migration,
 *                              and holds no stock -- which is verified
 *                              against the summary, not taken on trust
 *   4. created                 genuinely new, and created without a SKU
 *
 * Anything none of those four can place is BLOCKED. "Decided out of scope"
 * and "could not be classified" are deliberately different words for
 * deliberately different things: they look identical in a count and mean
 * opposite things, and only one of them should stop a migration.
 *
 * Tier 2 is the duplicate guard and it is not theoretical: `17AD10 Black
 * Innercap Bamboo` and `57AD10 White Innercap Bamboo` are both already in the
 * catalogue under an approved name decision, and matching on name alone finds
 * neither. Creating them again would put two rows in the catalogue for one
 * item and split its stock between them.
 *
 * No SKUs are allocated, with one ruled exception -- see `APPROVED_ITEMS`.
 * That is a separate piece of work and this must not pre-empt it: a number on
 * a label is harder to take back than a row.
 */
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';
import { query, one, tx, closeDb } from '../../../common/db';
import { CatalogueSkuService } from '../../catalogue/sku.service';
import { loadCodeIndex } from './legacy-codes';

/** `Creating New Item`, 0-based, as `tabs.ts` holds it. */
const C = {
  colour: 1, kind: 2, material: 3, code: 7, description: 8, group: 9,
} as const;

/** ` Warehouses Summury`, as `opening-balance.ts` reads it. */
const SUMMARY_TAB = ' Warehouses Summury';

/**
 * The columns of that tab that carry stock, 0-based.
 *
 * The same ten `opening-balance.ts` posts from, and listed here for the same
 * reason it lists them there: column 7 is the TOTAL of 8-12 and column 21 is
 * the total of everything, so a check that asked "is any number on this row
 * non-zero" would answer yes for a row holding nothing.
 */
const STOCK_COLUMNS = [4, 5, 6, 8, 9, 10, 11, 12, 16, 17];

/**
 * Groups that are outside this migration, by decision rather than by
 * accident.
 *
 * These three hold no warehouse stock -- they are packaging and bundles, not
 * scarves -- so there is nothing for an opening balance to be struck
 * against, and no category needs choosing for them. Six items in all.
 *
 * Named here rather than inferred, so that the report can say "skipped on
 * purpose" instead of "could not be classified": the two look identical in a
 * count and mean opposite things. A group that is merely unclassifiable
 * still blocks, which is the behaviour this list is carefully not weakening.
 *
 * The decision is checked, not taken on trust. Every item of these groups is
 * looked up on ` Warehouses Summury` and must carry zero across all ten
 * stock columns; one that does not is reported and blocks, because then the
 * premise -- that excluding them cannot change a balance -- is false.
 */
const SKIPPED_GROUPS = new Map<string, string>([
  ['bundles bamboo', 'packaging, not warehouse stock'],
  ['bundles cotton', 'packaging, not warehouse stock'],
  ['package bag', 'packaging, not warehouse stock'],
]);

/**
 * Items the business has ruled on by name, overriding their group.
 *
 * The group rules above are generalisations, and the stock check proved one
 * of them wrong: `Package Bag` was excluded on the grounds that it holds
 * nothing, and `141AL12` holds 11 units at WH-02 / Local -- inside the
 * approved 28,689 there and inside the approved grand total of 42,262.
 * Dropping it would have posted 42,251 with nothing in any count to say why.
 *
 * So the decision came back the other way: it is a real item, it is filed
 * under Accessories, and it keeps its units. An entry here beats the group,
 * because a ruling on one item is more specific than a rule about its group.
 *
 * `sku: true` is the exception to this migration's standing rule that
 * nothing gets a SKU. It was asked for explicitly for this item, and the
 * number comes from `CatalogueSkuService` -- the same counter the create
 * screen allocates from -- rather than from anything chosen here. See the
 * apply loop for why that matters.
 *
 * An item listed here that is ALREADY in the catalogue by code is matched
 * like any other and this entry does nothing: that is what makes a second
 * run a no-op rather than a second item with a second number.
 */
const APPROVED_ITEMS = new Map<string, { skuCode: string; sku: boolean; why: string }>([
  ['141AL12', {
    skuCode: '400',
    sku: true,
    why: 'ruled a valid catalogue item: Accessories, with a SKU, keeping its '
      + 'units at WH-02 / Local',
  }],
]);

/**
 * Ledger names the business has decided map onto an existing item.
 *
 * `backfill-ledger.ts` resolves a movement by the name the ledger row
 * carries, through `wh_item_name_map`. Creating a catalogue item does not
 * populate that table, and it should not: "this product exists" and "this
 * ledger spelling means that product" are two different statements, and the
 * second is the one that decides which item a movement's stock lands on.
 *
 * Without these, 104 December rows across 19 names are skipped. No balance
 * moves -- every December movement is `affects_balance = false` -- so the
 * cost is reference history rather than stock, which is precisely why it
 * would have gone unnoticed.
 *
 * Approved 8 December 2026. Each name matched exactly one `Creating New
 * Item` row on its normalised spelling, and every code decodes to agree
 * with its name: `BD` is Elevated Casual Pants, `BE` is Defined Waist
 * Pants, and the trailing 16/17/18/19 are S/M/L/XL in the material table.
 *
 * The code is stored rather than an item id because ids differ between
 * databases, and because the code is what a reviewer can check against the
 * Sheet. It is resolved through the same index everything else uses.
 */
const APPROVED_LEDGER_NAMES: Array<{ name: string; code: string }> = [
  { name: 'Black  Elevated Casual Pants S', code: '17BD16' },
  { name: 'Black  Elevated Casual Pants M', code: '17BD17' },
  { name: 'Black  Elevated Casual Pants L', code: '17BD18' },
  { name: 'Black  Elevated Casual Pants XL', code: '17BD19' },
  { name: 'Brown Elevated Casual Pants S', code: '161BD16' },
  { name: 'Brown Elevated Casual Pants M', code: '161BD17' },
  { name: 'Brown Elevated Casual Pants L', code: '161BD18' },
  { name: 'Brown Elevated Casual Pants XL', code: '161BD19' },
  { name: 'Burgundy Elevated Casual Pants M', code: '162BD17' },
  { name: 'Burgundy Elevated Casual Pants L', code: '162BD18' },
  { name: 'Burgundy Elevated Casual Pants XL', code: '162BD19' },
  { name: 'Navy Defined Waist Pants S', code: '143BE16' },
  { name: 'Navy Defined Waist Pants M', code: '143BE17' },
  { name: 'Navy Defined Waist Pants L', code: '143BE18' },
  { name: 'Navy Defined Waist Pants XL', code: '143BE19' },
  { name: 'Off-white  Defined Waist Pants S', code: '26BE16' },
  { name: 'Off-white  Defined Waist Pants M', code: '26BE17' },
  { name: 'Off-white  Defined Waist Pants L', code: '26BE18' },
  { name: 'Off-white  Defined Waist Pants XL', code: '26BE19' },
];

const txt = (v: unknown) => String(v ?? '').trim();
const norm = (v: unknown) => txt(v).toLowerCase().replace(/\s+/g, ' ');
const num = (v: unknown) => {
  const t = txt(v).replace(/,/g, '');
  if (!t) return 0;
  const n = Number(t);
  return Number.isFinite(n) ? n : 0;
};

type Verdict = 'MATCHED' | 'ADOPT' | 'CREATE' | 'SKIPPED' | 'BLOCKED';

interface Row {
  sourceRow: number;
  code: string;
  description: string;
  group: string;
  kind: string;
  material: string;
  verdict: Verdict;
  itemId?: string;
  skuCode?: string;
  /** Allocate a SKU on creation. Only the approved exceptions set it. */
  allocateSku?: boolean;
  /** Matched through `cat_item_names.legacy_code` rather than the item's
   *  own column. Reported, because it means two codes share one item. */
  viaAlias?: boolean;
  why?: string;
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const arg = (n: string) =>
    argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'import the item catalogue into');

  /*
   * The run's `source` decides which name-decision table is written, by the
   * same rule `backfill-ledger.ts` uses to read one: a rehearsal's decisions
   * live in `wh_item_name_map_dev` and are never promoted. Writing the real
   * table from a rehearsal run would promote them by accident.
   */
  const run = arg('run')
    ? await one<any>(
      `SELECT id, source FROM wh_import_runs WHERE id = $1`, [arg('run')])
    : await one<any>(
      `SELECT id, source FROM wh_import_runs ORDER BY started_at DESC LIMIT 1`);
  if (!run) throw new Error('No import run to read. Run extract.ts first.');
  const runId = run.id as string;

  console.log('\n  Item catalogue, from `Creating New Item`');
  console.log(`  database     ${describeTarget(target)}`);
  console.log(`  run          ${runId}`);
  console.log(`  mode         ${apply ? 'APPLY' : 'dry run — nothing is written'}\n`);

  const staged = await query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE run_id = $1 AND tab = 'Creating New Item'
      ORDER BY source_row`, [runId]);
  if (!staged.length) {
    throw new Error('No `Creating New Item` rows are staged for that run.');
  }

  /*
   * The catalogue, the approved name decisions, and what each sheet Group
   * has been filed under before -- all read once rather than per row.
   */
  /*
   * Both tables — see `legacy-codes.ts`.
   *
   * A code the catalogue reaches only through `cat_item_names.legacy_code`
   * is still a code the catalogue has. Treating it as unknown would create
   * a second item for a product that is already there and split its stock,
   * which is the exact failure the ADOPT path exists to prevent.
   */
  const { byCode: codeIndex, conflicts } = await loadCodeIndex();
  if (conflicts.length) {
    throw new Error(
      `${conflicts.length} legacy code(s) are claimed by more than one `
      + 'catalogue item:\n  '
      + conflicts.map((c) => `${c.code}: ${c.itemIds.length} items`).join('\n  '));
  }

  /*
   * The approved name decisions, carrying the code each target already holds.
   *
   * The code matters as much as the id. An adopt writes a code onto an item,
   * and an item that already carries a DIFFERENT one is not a missing code
   * to fill in -- it is two codes claiming one item, which is a conflict
   * somebody has to resolve. The apply has always refused that; the code is
   * read here so the DRY RUN refuses it too. It did not, and the difference
   * was not academic: a dry run reported two clean adoptions and the apply
   * then failed on both, which is exactly the shape of surprise this
   * migration is not allowed to produce on production.
   */
  const byApprovedName = new Map<string, { id: string; code: string }>();
  for (const m of await query<any>(
    `SELECT n.legacy_name, n.item_id, COALESCE(btrim(i.legacy_item_code), '') AS code
       FROM wh_item_name_map n
       JOIN cat_items i ON i.id = n.item_id
      WHERE n.item_id IS NOT NULL`)) {
    byApprovedName.set(norm(m.legacy_name), { id: m.item_id, code: txt(m.code) });
  }

  /*
   * Which category a Group belongs in is not guessed and not configured
   * here: it is read off the items of that Group already in the catalogue.
   *
   * 114 RTW items are filed under 700, 24 Innercap Bamboo under 220, and so
   * on -- so a new RTW item goes where every RTW item already is. A Group
   * with no such precedent is BLOCKED rather than filed somewhere plausible,
   * because a wrong category is invisible: the item exists, stock posts
   * against it, and nothing looks broken until somebody reads a report by
   * category months later.
   */
  const groupCategory = new Map<string, { skuCode: string; seen: number }>();
  for (const g of await query<any>(
    `SELECT btrim(r.cells->>${C.group}) AS grp, cc.sku_code, count(*)::int AS seen
       FROM wh_import_rows r
       JOIN cat_items i
         ON upper(btrim(i.legacy_item_code)) = upper(btrim(r.cells->>${C.code}))
       JOIN cat_categories cc ON cc.id = i.category_id
      WHERE r.run_id = $1 AND r.tab = 'Creating New Item'
        AND COALESCE(btrim(r.cells->>${C.group}), '') <> ''
      GROUP BY 1, 2
      ORDER BY 3 DESC`, [runId])) {
    const key = norm(g.grp);
    /* Ordered by frequency, so the first seen is the established one. */
    if (!groupCategory.has(key)) {
      groupCategory.set(key, { skuCode: g.sku_code, seen: g.seen });
    }
  }

  const rows: Row[] = [];
  let header = 0;
  for (const s of staged) {
    const cells = s.cells as any[];
    const code = txt(cells[C.code]);
    const description = txt(cells[C.description]);

    /*
     * The tab's own header leaks into the data range -- row 2 reads
     * "Item Code" in the code column. Named rather than skipped by row
     * number, because a row number is the thing this migration has learned
     * not to trust.
     */
    if (!code || code.toLowerCase() === 'item code') { header++; continue; }

    const group = txt(cells[C.group]);
    const row: Row = {
      sourceRow: s.source_row, code, description, group,
      kind: txt(cells[C.kind]), material: txt(cells[C.material]),
      verdict: 'CREATE',
    };

    const existing = codeIndex.get(code.toUpperCase());
    if (existing) {
      row.verdict = 'MATCHED';
      row.itemId = existing.itemId;
      row.viaAlias = existing.via === 'alias';
      if (existing.via === 'alias') {
        row.why = `reached through a recorded code alias on "`
          + `${existing.aliasName ?? ''}" — the item carries another code and `
          + 'a review decided the two name one product';
      }
    } else {
      const approved = byApprovedName.get(norm(description));
      if (approved && approved.code && approved.code.toUpperCase() !== code.toUpperCase()) {
        /*
         * The name points at an item that already answers to another code.
         *
         * Not an adoption and not something to overwrite: the sheet says
         * this name is `code`, the catalogue says that item is
         * `approved.code`, and only the business knows which is right.
         * Overwriting would move every unit already posted against the old
         * code onto a row that now means something else, silently.
         */
        row.verdict = 'BLOCKED';
        row.itemId = approved.id;
        row.why = `an approved name decision points this name at an item that `
          + `already carries code "${approved.code}", not "${code}". Two codes `
          + 'claim one item and only one of them can be right';
      } else if (approved) {
        row.verdict = 'ADOPT';
        row.itemId = approved.id;
        row.why = 'an approved name decision already names this item';
      } else if (APPROVED_ITEMS.has(code.toUpperCase())) {
        /*
         * A ruling on this item by code, which beats any rule about its
         * group. Reached only when the code is not already in the catalogue,
         * so a re-run matches the item it created last time and never gets
         * here -- no second item, and no second SKU.
         */
        const a = APPROVED_ITEMS.get(code.toUpperCase())!;
        row.verdict = 'CREATE';
        row.skuCode = a.skuCode;
        row.allocateSku = a.sku;
        row.why = a.why;
      } else if (SKIPPED_GROUPS.has(norm(group))) {
        /*
         * Decided out of scope, before the category question is even asked.
         * Checked against the summary below rather than trusted: the whole
         * justification is that these carry no stock.
         */
        row.verdict = 'SKIPPED';
        row.why = SKIPPED_GROUPS.get(norm(group))!;
      } else {
        const cat = groupCategory.get(norm(group));
        if (cat) {
          row.verdict = 'CREATE';
          row.skuCode = cat.skuCode;
          row.why = `${cat.seen} existing item(s) of group "${group}" are `
            + `filed under ${cat.skuCode}`;
        } else {
          row.verdict = 'BLOCKED';
          row.why = `no item of group "${group}" is in the catalogue yet, so `
            + 'there is no precedent for which category it belongs to';
        }
      }
    }
    rows.push(row);
  }

  /* ------------------------- the skipped items must hold no stock ------ */
  /*
   * The decision to skip them rests entirely on their holding nothing, so
   * that is checked rather than assumed. If one of them does carry stock,
   * excluding it silently removes units from the opening balance -- which is
   * precisely the kind of quiet loss this migration exists to avoid -- so it
   * stops being skipped and becomes a blocker again.
   *
   * A missing summary tab is not treated as proof of zero. It is reported as
   * unverified, because "the tab was not staged" and "the row says zero"
   * cannot be allowed to look the same in the report.
   */
  const summary = await query<any>(
    `SELECT cells FROM wh_import_rows WHERE run_id = $1 AND tab = $2`,
    [runId, SUMMARY_TAB]);
  const stockByCode = new Map<string, number>();
  const nameByCode = new Map<string, string>();
  for (const s of summary) {
    const cells = s.cells as any[];
    const code = txt(cells[0]).toUpperCase();
    /* The tab's own header sits in the data range here too: column A of it
       reads "CODE". Dropped by what it says, not by its row number. */
    if (!code || code.startsWith('#N/A') || code === 'CODE') continue;
    const qty = STOCK_COLUMNS.reduce((t, c) => t + num(cells[c]), 0);
    stockByCode.set(code, (stockByCode.get(code) ?? 0) + qty);
    if (!nameByCode.has(code)) nameByCode.set(code, txt(cells[3]));
  }

  /*
   * Every code this workbook mentions, on either tab.
   *
   * The approved ledger-name decisions below are statements about the real
   * workbook's spellings. Run against a different workbook -- a test
   * fixture, or a second sheet -- their codes are simply absent, and that is
   * not a fault to fail on: it is a decision that does not apply here.
   * A code the workbook DOES mention and that still cannot be resolved is a
   * different matter and stays a failure.
   */
  const workbookCodes = new Set<string>([
    ...rows.map((r) => r.code.toUpperCase()),
    ...stockByCode.keys(),
  ]);

  const skippedWithStock: Row[] = [];
  for (const r of rows) {
    if (r.verdict !== 'SKIPPED') continue;
    const qty = stockByCode.get(r.code.toUpperCase()) ?? 0;
    if (qty !== 0) {
      r.verdict = 'BLOCKED';
      r.why = `group "${r.group}" was decided out of scope because it holds `
        + `no stock, but ${SUMMARY_TAB} gives this item ${qty} unit(s)`;
      skippedWithStock.push(r);
    }
  }

  /* --------- every code holding stock must end up in the catalogue ----- */
  /*
   * The question the opening balance will ask, asked here where it is still
   * cheap to answer.
   *
   * `opening-balance.ts` refuses to post stock against a code no catalogue
   * item carries, and rightly -- but finding that out there means finding it
   * out after the catalogue has been written, with half the work done. So
   * the same question is asked now, against the catalogue as it WILL BE:
   * what is already there, plus what this run would adopt or create.
   *
   * A code here with stock and no item is units that cannot be posted. The
   * figure is printed rather than the count alone, because "2 codes" and
   * "514 units of the approved 42,262" are the same fact told at very
   * different volumes, and only the second one tells you whether to stop.
   */
  const willExist = new Set(codeIndex.keys());
  for (const r of rows) {
    if (r.verdict === 'CREATE' || r.verdict === 'ADOPT') {
      willExist.add(r.code.toUpperCase());
    }
  }
  const unpostable: Array<{ code: string; qty: number }> = [];
  for (const [code, qty] of stockByCode) {
    if (qty !== 0 && !willExist.has(code)) unpostable.push({ code, qty });
  }
  unpostable.sort((a, b) => b.qty - a.qty);
  const unpostableUnits = unpostable.reduce((t, u) => t + u.qty, 0);

  const of = (v: Verdict) => rows.filter((r) => r.verdict === v);
  console.log(`  ${staged.length} staged row(s), ${header} header row(s) ignored, `
    + `${rows.length} item(s)\n`);
  console.log(`    matched by item code      ${String(of('MATCHED').length).padStart(5)}`);
  console.log(`    code adopted onto an item ${String(of('ADOPT').length).padStart(5)}`);
  const withSku = of('CREATE').filter((r) => r.allocateSku);
  console.log(`    to create                 ${String(of('CREATE').length).padStart(5)}`
    + (withSku.length ? `  (${withSku.length} with a SKU, the rest without)`
      : '  (none with a SKU)'));
  console.log(`    skipped on purpose        ${String(of('SKIPPED').length).padStart(5)}`);
  console.log(`    BLOCKED                   ${String(of('BLOCKED').length).padStart(5)}`);

  if (of('SKIPPED').length) {
    console.log('\n  Skipped on purpose — out of scope for the warehouse, '
      + 'not unclassified:');
    const byGroup = new Map<string, Row[]>();
    for (const r of of('SKIPPED')) {
      byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), r]);
    }
    for (const [g, list] of [...byGroup].sort()) {
      console.log(`    ${g.padEnd(18)} ${String(list.length).padStart(3)} item(s)`
        + `  — ${list[0].why}`);
      for (const r of list) {
        console.log(`      ${r.code.padEnd(10)} "${r.description}"  `
          + `${stockByCode.get(r.code.toUpperCase()) ?? 0} unit(s) on `
          + SUMMARY_TAB);
      }
    }
    console.log(`\n    verified: ${of('SKIPPED').length} skipped item(s) hold `
      + '0 units between them,');
    console.log('    so excluding them cannot change the opening balances.');
    if (!summary.length) {
      console.log('\n    ** UNVERIFIED. ' + SUMMARY_TAB + ' is not staged for '
        + 'this run, so the\n       figure above is the absence of a tab, not '
        + 'a reading of zero.\n       Re-extract before relying on it.');
    }
  }

  /*
   * Matches that came through an alias rather than the item's own column.
   *
   * Reported because they are the quiet kind of correct: nothing is created,
   * nothing changes, and two Sheet codes silently become one item's stock.
   * A reader totalling the summary by code and the balances by item would
   * otherwise find two figures that disagree with no visible reason.
   */
  const viaAlias = rows.filter((r) => r.viaAlias);
  if (viaAlias.length) {
    console.log(`\n  ${viaAlias.length} code(s) matched through a recorded `
      + 'alias, not the item\'s own code:');
    for (const r of viaAlias) {
      const it = await one<any>(
        `SELECT sku, name, legacy_item_code FROM cat_items WHERE id = $1`,
        [r.itemId]);
      console.log(`    ${r.code.padEnd(10)} "${r.description}"`);
      console.log(`               -> ${txt(it?.sku) || '(no SKU)'} `
        + `"${txt(it?.name)}", which carries "${txt(it?.legacy_item_code)}"`);
    }
    console.log('\n    Nothing is created for these. Their stock lands on the '
      + 'item named above,\n    together with the stock of the code it '
      + 'already carries.');
  }

  for (const r of of('ADOPT')) {
    console.log(`\n    adopt  ${r.code}  "${r.description}"`);
    console.log(`           ${r.why}`);
  }

  if (of('CREATE').length) {
    console.log('\n  to create:');
    const byGroup = new Map<string, Row[]>();
    for (const r of of('CREATE')) {
      byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), r]);
    }
    for (const [g, list] of [...byGroup].sort()) {
      console.log(`    ${g.padEnd(18)} ${String(list.length).padStart(3)} item(s)`
        + `  -> category ${list[0].skuCode}   (${list[0].why})`);
    }
  }

  /*
   * The ruled exceptions, shown with the stock that caused the ruling.
   *
   * Reported apart from the rest of `CREATE` because these are the ones a
   * reviewer has to agree with: they are in the catalogue because somebody
   * decided so, not because a group precedent put them there. The unit count
   * is printed from the same summary reading that contradicted the original
   * exclusion, so the figure the decision rests on is on the page rather
   * than in a commit message.
   */
  const ruled = rows.filter(
    (r) => r.verdict === 'CREATE' && APPROVED_ITEMS.has(r.code.toUpperCase()));
  if (ruled.length) {
    console.log('\n  Ruled in by decision, overriding their group:');
    for (const r of ruled) {
      const qty = stockByCode.get(r.code.toUpperCase()) ?? 0;
      console.log(`    ${r.code.padEnd(10)} "${r.description}"`);
      console.log(`               group "${r.group}" — ${r.why}`);
      console.log(`               category ${r.skuCode}, `
        + (r.allocateSku
          ? `next SKU in that block: ${await skuPreview(r.skuCode!)}`
          : 'no SKU')
        + `, ${qty} unit(s) on ${SUMMARY_TAB}`);
    }
    if (!summary.length) {
      console.log('\n    ** the unit counts above are the absence of a tab, '
        + 'not a reading.');
    }
  }

  if (of('BLOCKED').length) {
    console.log('\n  BLOCKED — these are not classified and will not be created:');
    for (const r of of('BLOCKED')) {
      console.log(`    ${r.code.padEnd(10)} "${r.description}"`);
      console.log(`               group "${r.group}" — ${r.why}`);
    }
    console.log('\n  Decide the category for each group above and add one item '
      + 'of it to the catalogue,\n  or map the group explicitly. Nothing here '
      + 'is guessed.');
  }

  if (skippedWithStock.length) {
    console.log(`\n  ** ${skippedWithStock.length} item(s) that were to be `
      + 'skipped carry stock on ' + SUMMARY_TAB + '.');
    console.log('     Skipping them was approved on the basis that they hold '
      + 'none, so that basis\n     is wrong and they are blocked instead. '
      + 'Excluding them now would quietly\n     remove those units from the '
      + 'opening balance.');
    if (apply) { await closeDb(); process.exit(1); }
  }

  if (unpostable.length) {
    console.log(`\n  ** ${unpostable.length} code(s) on ${SUMMARY_TAB} hold `
      + `${unpostableUnits} unit(s) that no catalogue item will carry,`);
    console.log('     even after this run. The opening balance cannot post '
      + 'them and will refuse:');
    for (const u of unpostable) {
      console.log(`       ${u.code.padEnd(10)} "${nameByCode.get(u.code) ?? ''}"`
        + `  ${u.qty} unit(s)`);
    }
    console.log('\n     Resolve the codes above before applying. Creating them '
      + 'blindly is not the\n     answer: a code the sheet holds stock '
      + 'against and the catalogue does not know\n     is usually a code '
      + 'sitting on the wrong item, and a new row would make two.');
    if (apply) { await closeDb(); process.exit(1); }
  }

  if (!apply) {
    /*
     * What the apply would write to the name map, counted now.
     *
     * The items these point at do not exist yet in a dry run, so a code
     * that is "not yet in the catalogue" here is the normal case and not a
     * fault; it is reported as pending rather than failed. What this does
     * catch, before anything is written, is a name already decided and
     * pointing somewhere else.
     */
    const mapTablePreview = run.source === 'production'
      ? 'wh_item_name_map' : 'wh_item_name_map_dev';
    const willCreateCode = new Set(
      of('CREATE').map((r) => r.code.toUpperCase()));
    let pending = 0, present = 0, clash = 0, na = 0;
    const clashes: string[] = [];
    for (const d of APPROVED_LEDGER_NAMES) {
      const held = await one<any>(
        `SELECT item_id FROM ${mapTablePreview}
          WHERE lower(legacy_name) = lower($1)`, [d.name]);
      const match = codeIndex.get(d.code.toUpperCase());
      if (held) {
        if (match && held.item_id === match.itemId) present++;
        else {
          clash++;
          clashes.push(`${d.code.padEnd(10)} "${d.name}" is already decided `
            + 'and points at a different item');
        }
        continue;
      }
      if (match || willCreateCode.has(d.code.toUpperCase())) pending++;
      else if (!workbookCodes.has(d.code.toUpperCase())) na++;
      else {
        clash++;
        clashes.push(`${d.code.padEnd(10)} "${d.name}" — no item carries this `
          + 'code and this run would not create one');
      }
    }
    console.log(`\n  ledger name decisions (${mapTablePreview}): `
      + `${pending} to add, ${present} already present, ${clash} problem(s)`
      + (na ? `, ${na} for codes this workbook does not use` : ''));
    for (const c of clashes) console.log(`    ** ${c}`);
    console.log('    These are what let the December backfill resolve the '
      + '104 rows\n    carrying those names.');

    console.log('\n  --apply to adopt the codes, create the new items and '
      + 'record the name decisions.\n');
    await closeDb();
    return;
  }

  let adopted = 0, created = 0, failed = 0;

  for (const r of of('ADOPT')) {
    try {
      await tx(async (c) => {
        /*
         * Only onto a row that has no code. An item that already carries a
         * different code is a conflict somebody has to look at, not
         * something to overwrite.
         */
        const done = await c.query(
          `UPDATE cat_items
              SET legacy_item_code = $2
            WHERE id = $1 AND COALESCE(btrim(legacy_item_code), '') = ''
            RETURNING id`, [r.itemId, r.code]);
        if (!done.rows.length) {
          const held = await c.query(
            `SELECT legacy_item_code FROM cat_items WHERE id = $1`, [r.itemId]);
          throw new Error(
            `it already carries code "${txt(held.rows[0]?.legacy_item_code)}"`);
        }
      });
      adopted++;
      console.log(`  adopted  ${r.code}  onto "${r.description}"`);
    } catch (e: any) {
      failed++;
      console.log(`  FAILED   ${r.code}: ${e?.message ?? e}`);
    }
  }

  const skus = new CatalogueSkuService();

  for (const r of of('CREATE')) {
    try {
      await tx(async (c) => {
        /*
         * The number comes from the counter, in this transaction.
         *
         * Not from `MAX(sku) + 1` and not from anything written down here.
         * The counter is advanced by a single `UPDATE … RETURNING`, so the
         * number cannot be issued twice however many of these run at once,
         * and because it shares this transaction, a failed insert below
         * gives the number back instead of burning it. Reading the highest
         * SKU and adding one would re-issue a number the moment an item is
         * retired -- and these end up on labels.
         */
        const allocated = r.allocateSku
          ? await skus.allocate(r.skuCode!, c) : null;

        const made = await c.query(
          `INSERT INTO cat_items
             (name, material_id, category_id, sku,
              legacy_item_name, legacy_item_code, merge_note)
           SELECT $1, cc.material_id, cc.id, $5, $1, $2, $4
             FROM cat_categories cc WHERE cc.sku_code = $3
           RETURNING id`,
          [r.description, r.code, r.skuCode,
            `created from the Creating New Item tab, row ${r.sourceRow}, `
            + `group "${r.group}" — `
            + (allocated ? `SKU ${allocated.sku} allocated from the `
              + `${r.skuCode} counter` : 'no SKU allocated'),
            allocated?.sku ?? null]);
        if (!made.rows.length) {
          throw new Error(`no category with sku_code ${r.skuCode}`);
        }
        if (allocated) {
          console.log(`  created  ${r.code.padEnd(10)} "${r.description}"  `
            + `category ${r.skuCode}, SKU ${allocated.sku}`);
        }
      });
      created++;
    } catch (e: any) {
      failed++;
      console.log(`  FAILED   ${r.code} "${r.description}": ${e?.message ?? e}`);
    }
  }

  /* ------------------------- the approved ledger name decisions ------- */
  /*
   * Written here, and only after the items exist.
   *
   * It is part of this step rather than a step of its own because a
   * separate one can be skipped, and skipping it loses 104 movements with
   * nothing failing: no balance changes, no check complains, and the gap
   * only shows up months later when somebody asks why a pair of trousers
   * has no December history.
   *
   * The index is reloaded first, because the items these names point at
   * were created a few lines ago and the index was read before that.
   */
  const { byCode: afterCreate } = await loadCodeIndex();
  const mapTable = run.source === 'production'
    ? 'wh_item_name_map' : 'wh_item_name_map_dev';
  let mapped = 0, mapAlready = 0, mapNA = 0;
  const mapFailed: string[] = [];

  for (const d of APPROVED_LEDGER_NAMES) {
    const match = afterCreate.get(d.code.toUpperCase());
    if (!match) {
      /* A code this workbook never mentions is a decision about another
         workbook, not a failure of this one. See `workbookCodes`. */
      if (!workbookCodes.has(d.code.toUpperCase())) { mapNA++; continue; }
      mapFailed.push(`${d.code.padEnd(10)} "${d.name}" — no catalogue item `
        + 'carries this code, so there is nothing to point the name at');
      continue;
    }
    try {
      const held = await one<any>(
        `SELECT item_id, decision FROM ${mapTable}
          WHERE lower(legacy_name) = lower($1)`, [d.name]);
      if (held) {
        /* Already decided. Left alone unless it points somewhere else, which
           is a disagreement between two approvals and not ours to settle. */
        if (held.item_id !== match.itemId) {
          mapFailed.push(`${d.code.padEnd(10)} "${d.name}" — already mapped `
            + `to a different item (${held.decision}); not overwritten`);
        } else mapAlready++;
        continue;
      }
      await query(
        `INSERT INTO ${mapTable} (legacy_name, decision, item_id, note)
         VALUES ($1, 'MATCH', $2, $3)`,
        [d.name, match.itemId,
          `approved 2026-12-08: the ledger spelling of ${d.code}, matched to `
          + 'the Creating New Item row of the same normalised name as part of '
          + 'the opening-balance migration']);
      mapped++;
    } catch (e: any) {
      mapFailed.push(`${d.code.padEnd(10)} "${d.name}" — ${e?.message ?? e}`);
    }
  }

  console.log(`\n  ledger name decisions in ${mapTable}: ${mapped} added, `
    + `${mapAlready} already present, ${mapFailed.length} failed`
    + (mapNA ? `, ${mapNA} for codes this workbook does not use` : ''));
  for (const f of mapFailed) console.log(`    FAILED  ${f}`);
  if (mapFailed.length) {
    console.log('\n    Without these, the December backfill skips the rows '
      + 'carrying those names.\n    No balance moves — those movements do not '
      + 'affect one — but the ledger\n    is short by exactly that many rows.');
  }

  console.log(`\n  ${adopted} code(s) adopted, ${created} item(s) created, `
    + `${failed} failed, ${of('SKIPPED').length} skipped on purpose, `
    + `${of('BLOCKED').length} blocked.\n`);
  if (failed || mapFailed.length) process.exitCode = 1;
  await closeDb();
}

/**
 * What the next SKU of a block would be, without taking it.
 *
 * The dry run has to show the number somebody is being asked to approve, and
 * it must not spend it doing so: a dry run that advanced the counter would
 * leave a gap in the numbering every time anybody looked. `preview()` is
 * explicitly not a reservation, which is right here — the number is only
 * fixed when `--apply` allocates it.
 */
async function skuPreview(skuCode: string): Promise<string> {
  const { sku, exhausted } = await new CatalogueSkuService().preview(skuCode);
  if (exhausted) return `the ${skuCode} block is exhausted`;
  return sku ?? `no counter for ${skuCode}`;
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
