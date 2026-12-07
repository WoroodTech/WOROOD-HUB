/**
 * Which catalogue item does each ledger name mean?
 *
 *   npx tsx src/modules/warehouse/migration/item-name-mapping.ts
 *   npx tsx src/modules/warehouse/migration/item-name-mapping.ts --csv=out.csv --json=out.json
 *   npx tsx src/modules/warehouse/migration/item-name-mapping.ts --apply-confirmed
 *
 * Report only unless `--apply-confirmed` is given, and even then it writes
 * nothing but decisions into the run's decision table — `wh_item_name_map`
 * for a production run, `wh_item_name_map_dev` for a rehearsal — and no
 * movement is posted and no balance is computed. The backfill is a separate
 * step behind its own approval.
 *
 * ## Why this is the step that can lose data
 *
 * The ledger stores the item as a **name**. `TX` column B is `itemName`, there
 * is no item code column in the transactions tab at all, and `balances()`
 * groups on the string. So the only link between 35,520 movements and an item
 * is free text — and a row written before somebody corrected a typo in the
 * items sheet now points at a name that no longer exists anywhere.
 *
 * A name that resolves to nothing is not dropped and not guessed at. It is
 * listed, with how many rows and how much stock hang on it, and somebody
 * decides between
 *
 *   MATCH           this name is that item
 *   CREATE_RETIRED  it was a real item, no longer sold; give it a row so its
 *                   history has somewhere to hang
 *   EXCLUDE         not an item; keep the rows out of balances
 *
 * ## It maps to canonical items, not to SKU records
 *
 * The catalogue holds 382 SKU strings and 218 items, because `WGS-100001` and
 * `WLPOS-100001` are one scarf in two channels. A ledger name resolves to the
 * **item**; which channel's label it happens to match is irrelevant and would
 * be actively wrong to record, since the merged row is retired.
 *
 * Candidates are proposed with the same comparison that decided those merges,
 * so one rule governs both: decisive words first, then the design name, and
 * anything unsettled goes to a person rather than to a default.
 */
import { writeFileSync } from 'node:fs';
import { query, one, closeDb } from '../../../common/db';
import { TX } from '../sheets/tabs';
import { compareNames, parseName, tokenise, Verdict } from '../../catalogue/identity';

const LEDGER_TAB = 'Scarves Inventory';

/**
 * Words that say what kind of thing the ledger line means.
 *
 * Used only to penalise a candidate whose Material + Category cannot account
 * for them: a ledger name saying `innercap` must not land on a Scarf Set.
 */
const TYPE_ISH = new Set([
  'innercap', 'cap', 'set', 'scarf', 'mitzah', 'brooch', 'bandana',
]);

interface LedgerName {
  name: string;
  rows: number;
  stockIn: number;
  stockOut: number;
  firstRow: number;
}

interface Candidate {
  itemId: string;
  itemName: string;
  sku: string | null;
  pair: string;
  verdict: Verdict;
  confidence: string;
  evidence: string;
  /** Did the design name match letter for letter, or only approximately? */
  exact: boolean;
  /** How well the ledger name's trailing kind words fit this item's pair. */
  kindScore: number;
  why: string;
}

interface Mapping {
  ledgerName: string;
  rows: number;
  net: number;
  decision: 'MATCH' | 'CREATE_RETIRED' | 'EXCLUDE' | 'UNDECIDED';
  candidates: Candidate[];
  reason: string;
  /** The ledger's own kind words, e.g. `bamboo plain`. */
  kindKey?: string;
  /**
   * A MATCH whose weight is carried by the category rule rather than by the
   * names agreeing outright. Reported separately so it gets a glance.
   */
  ruleCarried?: boolean;
}

const num = (v: unknown) => {
  const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};

async function main() {
  const argv = process.argv.slice(2);
  const csvAt = argv.find((a) => a.startsWith('--csv='))?.slice('--csv='.length);
  const jsonAt = argv.find((a) => a.startsWith('--json='))?.slice('--json='.length);
  const applyConfirmed = argv.includes('--apply-confirmed');
  const runArg = argv.find((a) => a.startsWith('--run='))?.slice('--run='.length);

  const db = (await one<any>('SELECT current_database() AS name'))!.name as string;

  /*
   * Which decision table this run reads and writes.
   *
   * A rehearsal's decisions are kept apart from the real ones, and which
   * table is used follows the run rather than a flag somebody passes — the
   * same rule `item-name-report.ts` and `backfill-ledger.ts` already apply.
   *
   * This used to be hardcoded to `wh_item_name_map_dev`. On a production run
   * that wrote every decision into a table the ledger never reads, so the
   * ledger resolved almost nothing and the names looked undecided to it
   * while this command reported them settled. Following the run closes that.
   */
  const run = runArg
    ? await one<any>(
      `SELECT id, source FROM wh_import_runs WHERE id = $1`, [runArg])
    : await one<any>(
      `SELECT id, source FROM wh_import_runs ORDER BY started_at DESC LIMIT 1`);
  if (!run) {
    throw new Error(
      'No extract run in this database, so there is no way to tell a '
      + 'rehearsal from a production run and no safe table to write.\n'
      + '  Run the extractor first: '
      + 'npx tsx src/modules/warehouse/migration/extract.ts');
  }
  const decisionTable = run.source === 'production'
    ? 'wh_item_name_map' : 'wh_item_name_map_dev';

  console.log('\nLedger item-name mapping');
  console.log(`  database  ${db}`);
  console.log(`  run       ${run.id}   source: ${run.source}`);
  console.log(`  decisions ${decisionTable}`);

  /* ------------------------------------------------- the ledger names -- */
  const staged = await query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE tab = $1 AND source_row > 1 ORDER BY source_row`, [LEDGER_TAB]);
  if (!staged.length) {
    throw new Error(
      `No staged "${LEDGER_TAB}" in this database. Run the extractor first.`);
  }

  const names = new Map<string, LedgerName>();
  for (const r of staged) {
    const cells = r.cells as string[];
    const raw = String(cells[TX.itemName] ?? '').trim();
    if (!raw) continue;
    const key = raw.replace(/\s+/g, ' ');
    if (!names.has(key)) {
      names.set(key, { name: key, rows: 0, stockIn: 0, stockOut: 0, firstRow: r.source_row });
    }
    const e = names.get(key)!;
    e.rows++;
    e.stockIn += num(cells[TX.stockIn]);
    e.stockOut += num(cells[TX.stockOut]);
  }

  /* --------------------------------------------------- the catalogue -- */
  const items = await query<any>(
    `SELECT i.id, i.name, i.sku, i.legacy_item_name,
            m.name AS material, c.name AS category, c.sku_code,
            (SELECT string_agg(s.sku, ', ' ORDER BY s.sku)
               FROM cat_item_skus s WHERE s.item_id = i.id) AS all_skus
       FROM cat_items i
       JOIN cat_materials m ON m.id = i.material_id
       JOIN cat_categories c ON c.id = i.category_id
      WHERE i.merged_into IS NULL
        AND i.excluded_at IS NULL
      ORDER BY i.name`);
  /* Retired items are candidates. They are products that were in the
     warehouse and are not sold now — their movements are real and have to
     post somewhere. Excluded and merged rows are not, for opposite reasons:
     one was never an item, the other is another item already. */

  /*
   * Counted from what this run found, never compared against a figure from a
   * previous one.
   *
   * The Test Sheet happens to hold 35,520 ledger rows under 180 names. Those
   * are facts about one workbook on one day, not a shape the Real Sheet will
   * share, and nothing here is bounded by either: every distinct name in
   * whatever was staged is mapped, and a name this code has never seen is
   * reported rather than skipped. The run prints what it discovered so the
   * figures can be compared *afterwards* by a person, which is the only place
   * such a comparison belongs.
   */
  console.log(`  discovered in this run:`);
  console.log(`    ledger rows staged    ${staged.length}`);
  console.log(`    distinct item names   ${names.size}`);
  console.log(`    canonical items       ${items.length}`);
  /*
   * A row with no item name moves nothing identifiable, and there is no
   * mapping that could ever cover it. Counted here rather than silently
   * skipped, so the rows under the names below plus these add back up to the
   * rows staged — otherwise "99% mapped" is a percentage of an unknown.
   */
  const named = [...names.values()].reduce((n, e) => n + e.rows, 0);
  if (staged.length !== named) {
    console.log(`    rows with no item name ${staged.length - named}`
      + '   (nothing to map; they move no identifiable item)');
  }
  console.log('');

  const codeOfItem = new Map<string, string>(
    items.map((i: any) => [i.id, i.sku_code]));
  const pairOfCode = new Map<string, string>(
    items.map((i: any) => [i.sku_code, `${i.material} / ${i.category}`]));

  /* Decisions already taken are not re-asked. */
  const decided = new Map<string, any>();
  for (const d of await query<any>(
    `SELECT legacy_name, decision, item_id FROM ${decisionTable}`)) {
    decided.set(String(d.legacy_name).toLowerCase(), d);
  }

  /*
   * Decisions a person recorded, which outrank the comparison entirely.
   *
   * A `CREATE_RETIRED` whose item has since been created resolves to it by
   * the ledger name stored on the item, so this is re-runnable and converges:
   * the first run reports work to do, the second reports it done.
   */
  const byName = new Map<string, any>();
  for (const d of await query<any>(
    `SELECT d.ledger_name, d.decision, d.note,
            d.sku, d.create_sku_code,
            COALESCE(bysku.id, bycreated.id)     AS item_id,
            COALESCE(bysku.name, bycreated.name) AS item_name,
            COALESCE(bysku.sku, bycreated.sku)   AS item_sku,
            COALESCE(byc2.name, byc1.name)       AS category,
            COALESCE(bym2.name, bym1.name)       AS material
       FROM wh_ledger_name_decisions d
       LEFT JOIN cat_items bysku
              ON d.sku IS NOT NULL AND lower(bysku.sku) = lower(d.sku)
             AND bysku.merged_into IS NULL AND bysku.excluded_at IS NULL
       -- Both creating decisions resolve the same way: by the ledger name
       -- the creator stored on the item. CREATE_UNSKUED items have no SKU by
       -- design, so joining on one would never find them and every apparel
       -- name would report as outstanding work for ever.
       LEFT JOIN cat_items bycreated
              ON d.decision IN ('CREATE_RETIRED', 'CREATE_UNSKUED')
             AND lower(bycreated.legacy_item_name) = lower(d.ledger_name)
             AND bycreated.merged_into IS NULL AND bycreated.excluded_at IS NULL
       LEFT JOIN cat_categories byc1 ON byc1.id = bysku.category_id
       LEFT JOIN cat_materials  bym1 ON bym1.id = bysku.material_id
       LEFT JOIN cat_categories byc2 ON byc2.id = bycreated.category_id
       LEFT JOIN cat_materials  bym2 ON bym2.id = bycreated.material_id`)) {
    byName.set(String(d.ledger_name).toLowerCase().replace(/\s+/g, ' '), d);
  }

  /* ---------------------------------------------------- the matching -- */
  const mappings: Mapping[] = [];

  for (const led of [...names.values()].sort((a, b) => b.rows - a.rows)) {
    /* A recorded decision answers the question outright. */
    const call = byName.get(led.name.toLowerCase().replace(/\s+/g, ' '));
    if (call) {
      const base = {
        ledgerName: led.name, rows: led.rows, net: led.stockIn - led.stockOut,
      };
      if (call.decision === 'EXCLUDE') {
        mappings.push({
          ...base, decision: 'EXCLUDE', candidates: [],
          reason: `decided on review — EXCLUDE: ${call.note}`,
        });
        continue;
      }
      if (!call.item_id) {
        /* A creating decision whose item has not been created yet. Reported
           as outstanding work rather than as a resolution, because until the
           item exists the movements still have nowhere to go. */
        mappings.push({
          ...base, decision: 'CREATE_RETIRED', candidates: [],
          reason: `decided on review — ${call.decision} under code `
            + `${call.create_sku_code}, not yet created. `
            + 'Run create-historical-items.ts --apply. ' + call.note,
        });
        continue;
      }
      mappings.push({
        ...base,
        decision: 'MATCH',
        candidates: [{
          itemId: call.item_id, itemName: call.item_name, sku: call.item_sku,
          pair: `${call.material} / ${call.category}`,
          verdict: 'CONFIRMED_DUPLICATE', confidence: 'high',
          evidence: `decided on review: ${call.note}`,
          exact: true, kindScore: 0, why: 'decided on review',
        }],
        reason: call.decision === 'CREATE_RETIRED'
          ? `created as retired historical stock: ${call.note}`
          : `decided on review: ${call.note}`,
      });
      continue;
    }

    const already = decided.get(led.name.toLowerCase());
    if (already) {
      mappings.push({
        ledgerName: led.name, rows: led.rows, net: led.stockIn - led.stockOut,
        decision: already.decision, candidates: [],
        reason: 'already decided',
      });
      continue;
    }

    /*
     * Compared against both the item's own name and the product title it was
     * imported under. They differ: the catalogue calls it "Earth Mist Bamboo
     * Inner Cap" where the ledger says "Earth Mist Innercap Bamboo", and
     * either may be the closer form.
     */
    /*
     * The ledger name's own trailing words are evidence and were being thrown
     * away. "Sira Printed Cotton" is the sheet's Description — colour, kind,
     * material — and `Printed Cotton` is the kind. The design name "Sira"
     * alone confirms against both the printed modal scarf and an accessories
     * listing of the same design; the kind is what tells them apart.
     *
     * Compared against the item's own Material and Category rather than
     * translated through a lookup, so nothing is invented: the overlap
     * between "printed cotton" and "Printed Modal" is a fact about the two
     * strings.
     */
    const kindWords = new Set(
      tokenise(led.name).filter((t) => !parseName(led.name).core.includes(t)));

    const scored: Candidate[] = [];
    for (const it of items) {
      let best: { v: ReturnType<typeof compareNames>; against: string } | null = null;
      for (const against of [it.name, it.legacy_item_name]) {
        if (!against) continue;
        const v = compareNames(led.name, against);
        if (v.verdict === 'DIFFERENT_PRODUCTS') continue;
        if (!best
          || (v.verdict === 'CONFIRMED_DUPLICATE'
            && best.v.verdict !== 'CONFIRMED_DUPLICATE')) {
          best = { v, against };
        }
      }
      if (!best) continue;

      const pairWords = tokenise(`${it.material} ${it.category}`);
      let kindScore = 0;
      const hits: string[] = [];
      for (const w of pairWords) {
        if (kindWords.has(w)) { kindScore++; hits.push(w); }
      }
      /* A kind word the pair does not account for counts against it: a ledger
         name saying `innercap` should not land on a Scarf Set. */
      const missed = [...kindWords].filter(
        (w) => TYPE_ISH.has(w) && !pairWords.includes(w));
      kindScore -= missed.length;

      scored.push({
        itemId: it.id, itemName: it.name, sku: it.sku,
        pair: `${it.material} / ${it.category}`,
        verdict: best.v.verdict, confidence: best.v.confidence,
        evidence: best.v.evidence,
        exact: /identical/.test(best.v.evidence),
        kindScore,
        why: hits.length
          ? `kind words ${hits.join(', ')} fit ${it.material} / ${it.category}`
          : missed.length
            ? `${missed.join(', ')} is not part of ${it.material} / ${it.category}`
            : `nothing in the name distinguishes ${it.material} / ${it.category}`,
      });
    }

    /*
     * Ranked, not merely counted.
     *
     * An exact design-name match beats an approximate one. `Rayan Printed
     * Cotton` matched both Rayan and Bayan — one letter apart, and both real
     * designs in the catalogue. Treating those as equally confirmed made a
     * genuine match look ambiguous; a typo is only a typo when there is no
     * exact reading.
     */
    let pool = scored.filter((s) => s.verdict === 'CONFIRMED_DUPLICATE');
    if (pool.some((s) => s.exact)) pool = pool.filter((s) => s.exact);
    const topKind = pool.length ? Math.max(...pool.map((s) => s.kindScore)) : 0;
    const best = pool.filter((s) => s.kindScore === topKind);

    let decision: Mapping['decision'] = 'UNDECIDED';
    let reason: string;

    if (best.length === 1) {
      decision = 'MATCH';
      reason = `one catalogue item fits: ${best[0].evidence}; ${best[0].why}`;
    } else if (best.length > 1) {
      reason = `${best.length} catalogue items fit equally well; a name cannot `
        + 'mean two items, so this needs a decision';
    } else if (scored.length) {
      reason = `no confirmed match; ${scored.length} partial candidate(s)`;
    } else {
      reason = 'no catalogue item is compatible with this name';
    }

    const shown = best.length ? best
      : pool.length ? pool
        : scored.sort((a, b) => b.kindScore - a.kindScore);

    mappings.push({
      ledgerName: led.name, rows: led.rows, net: led.stockIn - led.stockOut,
      decision, candidates: shown.slice(0, 6), reason,
      kindKey: [...kindWords].sort().join(' '),
    });
  }

  /* ------------------------------------- what the ledger's kinds mean -- */
  /*
   * The ledger's Description is colour + kind + material: "Sira Printed
   * Cotton", "Black Plain Bamboo", "Earth Mist Innercap Bamboo". The kind is
   * real information and it maps onto the catalogue's Material + Category —
   * but that correspondence is **learned from the names that resolved on
   * their own**, not written down here. Writing it down would be inventing a
   * mapping between two vocabularies; counting it is reading one off the data.
   *
   * It matters because of what the ledger does distinguish: `Innercap Bamboo`
   * is its own kind, used for 26 designs, and 29 designs appear under both it
   * and `Plain Bamboo`. So "Black Plain Bamboo" is not the inner cap — the
   * ledger has a separate name for that — even though "Black" alone confirms
   * against all three Black bamboo items.
   */
  const learned = new Map<string, Map<string, number>>();
  for (const m of mappings) {
    if (m.decision !== 'MATCH' || !m.kindKey) continue;
    const code = codeOfItem.get(m.candidates[0].itemId);
    if (!code) continue;
    if (!learned.has(m.kindKey)) learned.set(m.kindKey, new Map());
    const t = learned.get(m.kindKey)!;
    t.set(code, (t.get(code) ?? 0) + 1);
  }

  const MIN_SUPPORT = 3;
  const rule = new Map<string,
  { code: string; support: number; total: number; decided?: string }>();
  for (const [key, counts] of learned) {
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const [code, support] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    /* Only a rule the data agrees on. A kind that lands in three different
       categories equally is not a rule, it is a coincidence. */
    if (support >= MIN_SUPPORT && support / total >= 0.8) {
      rule.set(key, { code, support, total });
    }
  }

  /*
   * Recorded rules outrank learned ones.
   *
   * `plain bamboo` cannot be learned: every design under it exists as a
   * Scarf, a Scarf Set and an Innercap, so no name of that kind ever resolved
   * unaided and there is nothing to count. It is in `wh_ledger_kind_rules`
   * because somebody decided it, and the reason is recorded with it.
   */
  for (const r of await query<any>(
    `SELECT kind_key, sku_code, note FROM wh_ledger_kind_rules`)) {
    rule.set(r.kind_key, {
      code: r.sku_code, support: 0, total: 0, decided: r.note,
    });
  }

  if (rule.size) {
    console.log('  what the ledger\'s kinds mean:');
    for (const [key, r] of [...rule.entries()].sort()) {
      const pair = pairOfCode.get(r.code) ?? r.code;
      console.log(`    "${key}"`.padEnd(26) + `-> ${pair.padEnd(28)} `
        + (r.decided ? '(decided on review)' : `(learned, ${r.support}/${r.total} agree)`));
    }
    console.log('');
  }

  /* Second pass: use the learned kinds on what the first pass could not
     settle. A name is only resolved this way when exactly one candidate
     survives, and the reason records the rule and how much supports it. */
  /*
   * A rule applies when its words are all in the name's kind words, not only
   * when the keys are equal.
   *
   * "Pure Pearl Plain Bamboo" yields the kind words `bamboo plain pure` —
   * `pure` belongs to the design, "Pure Pearl", but falls out with the
   * marketing words. An exact-key lookup missed the `bamboo plain` rule over
   * one extra word and left 310 ledger rows undecided for no reason. The most
   * specific matching rule wins, so a future `bamboo plain set` would still
   * beat `bamboo plain`.
   */
  const ruleFor = (kindKey: string) => {
    const words = new Set(kindKey.split(' ').filter(Boolean));
    let best: { key: string; r: typeof rule extends Map<string, infer V> ? V : never } | null = null;
    for (const [key, r] of rule) {
      const need = key.split(' ').filter(Boolean);
      if (!need.length || !need.every((w) => words.has(w))) continue;
      if (!best || need.length > best.key.split(' ').length) best = { key, r };
    }
    return best?.r ?? null;
  };

  for (const m of mappings) {
    if (m.decision !== 'UNDECIDED' || !m.kindKey) continue;
    const r = ruleFor(m.kindKey);
    if (!r) continue;
    const fits = m.candidates.filter(
      (c) => codeOfItem.get(c.itemId) === r.code);
    if (fits.length !== 1) continue;
    m.decision = 'MATCH';
    m.candidates = fits;
    /* The names did not agree outright; the category rule is what decided it.
       True of "Beaux Blue rectangle Silk" against "Beau bleu Silk Scarf" —
       almost certainly the same product, and still worth somebody's eye. */
    m.ruleCarried = fits[0].verdict !== 'CONFIRMED_DUPLICATE';
    m.reason = `${fits[0].evidence}; and "${m.kindKey}" means `
      + `${pairOfCode.get(r.code) ?? r.code} in this ledger `
      + (r.decided
        ? `(decided on review: ${r.decided})`
        : `(${r.support} of ${r.total} names that resolved on their own)`);
  }

  /* ------------------------------------------- what is already spoken for */
  /*
   * An item can only be what one ledger name means.
   *
   * "Black Plain Bamboo" confirms against the Black inner cap, the Black
   * scarf and the Black scarf set, because the design name is just "Black".
   * But the ledger has a *separate* name — "Black Innercap Bamboo" — which
   * resolved to the inner cap on its own. So the inner cap is spoken for, and
   * "Black Plain Bamboo" cannot also mean it.
   *
   * This removes only candidates claimed by a decided MATCH, so it can never
   * invent a resolution; it can only narrow one. Where narrowing leaves
   * exactly one candidate the name resolves, and where it leaves several it
   * stays undecided with a shorter, truer list.
   */
  const claimed = new Map<string, string>();
  for (const m of mappings) {
    if (m.decision === 'MATCH' && m.candidates[0]) {
      claimed.set(m.candidates[0].itemId, m.ledgerName);
    }
  }
  for (const m of mappings) {
    if (m.decision !== 'UNDECIDED' || m.candidates.length < 2) continue;
    const free = m.candidates.filter(
      (c) => !claimed.has(c.itemId) || claimed.get(c.itemId) === m.ledgerName);
    if (!free.length || free.length === m.candidates.length) continue;
    const taken = m.candidates.filter((c) => !free.includes(c))
      .map((c) => `${c.sku} is what "${claimed.get(c.itemId)}" means`);
    /*
     * Narrowing may shorten a list; it may never strengthen what is left.
     *
     * It promoted "Black Hijab Pins Magnetic" to the Black Bamboo Scarf Set,
     * because once the scarf and the inner cap were spoken for the set was
     * the only Black thing left — and "Black" is the only word the two names
     * share. Magnetic hijab pins are not a bamboo scarf set. Worse, "Rose
     * Gold Pins Magnetic" and "Rose Petals -- Chiffon" were both promoted
     * onto the *same* item, which is precisely what this pass exists to stop.
     *
     * Being the last candidate standing is not evidence. Only a candidate the
     * comparison already confirmed can be promoted; everything else is
     * narrowed and left undecided.
     */
    if (free.length === 1 && free[0].verdict === 'CONFIRMED_DUPLICATE') {
      m.decision = 'MATCH';
      m.reason = `${free[0].evidence}; the other candidates are already `
        + `spoken for (${taken.join('; ')})`;
    } else if (free.length === 1) {
      m.reason = `only ${free[0].sku} remains once the items already spoken `
        + `for are set aside (${taken.join('; ')}) — but the names only `
        + `partly agree (${free[0].evidence}), and being last is not evidence`;
    } else {
      m.reason = `${free.length} candidates remain once the items already `
        + `spoken for are set aside (${taken.join('; ')})`;
    }
    m.candidates = free;
  }

  /* ------------------------------------------------------- the report -- */
  const matched = mappings.filter((m) => m.decision === 'MATCH');
  const undecided = mappings.filter((m) => m.decision === 'UNDECIDED');
  const settled = mappings.filter((m) => m.reason === 'already decided');
  const noCandidate = undecided.filter((m) => !m.candidates.length);
  const ambiguous = undecided.filter((m) => m.candidates.length > 1
    && m.candidates.every((c) => c.verdict === 'CONFIRMED_DUPLICATE'));
  const partial = undecided.filter(
    (m) => m.candidates.length && !ambiguous.includes(m));

  const rowsOf = (ms: Mapping[]) => ms.reduce((n, m) => n + m.rows, 0);

  console.log('='.repeat(72));
  const excluded = mappings.filter((m) => m.decision === 'EXCLUDE');
  const toCreate = mappings.filter((m) => m.decision === 'CREATE_RETIRED');

  console.log(`  MATCH candidates (one confirmed item)   ${String(matched.length).padStart(4)}`
    + `   ${rowsOf(matched)} ledger rows`);
  if (excluded.length) {
    console.log(`  EXCLUDE — decided, not stock          ${String(excluded.length).padStart(6)}`
      + `   ${rowsOf(excluded)} ledger rows`);
  }
  if (toCreate.length) {
    console.log(`  CREATE_RETIRED — decided, not yet made ${String(toCreate.length).padStart(5)}`
      + `   ${rowsOf(toCreate)} ledger rows`);
  }
  console.log(`  ambiguous (several confirm)             ${String(ambiguous.length).padStart(4)}`
    + `   ${rowsOf(ambiguous)} ledger rows`);
  console.log(`  partial candidates only                 ${String(partial.length).padStart(4)}`
    + `   ${rowsOf(partial)} ledger rows`);
  console.log(`  no compatible item at all               ${String(noCandidate.length).padStart(4)}`
    + `   ${rowsOf(noCandidate)} ledger rows`);
  if (settled.length) {
    console.log(`  already decided                         ${String(settled.length).padStart(4)}`);
  }
  /*
   * Everything above, added up against what was read. A coverage figure
   * nobody can reconcile to the source is not a coverage figure.
   *
   * Counted over the mappings themselves rather than over the groups above,
   * because the groups overlap and the first version of this added the
   * overlap in twice. `settled` is the already-decided subset of `matched`
   * and `noCandidate`/`ambiguous`/`partial` are subsets of `undecided`, so a
   * second run -- where every name is already decided -- printed 110,989
   * rows under a name out of 56,581 staged, and `rows with no item name` as
   * **minus 54,408**, under the words "accounted for in full".
   *
   * The words were as wrong as the number. The old check added a figure to
   * its own complement and compared the result with the figure it was
   * derived from, which is true of any two numbers and so could never fail.
   * This one counts the nameless rows from the staged rows themselves and
   * leaves the arithmetic somewhere it can actually disagree.
   */
  const accounted = mappings.reduce((n, m) => n + m.rows, 0);
  const nameless = staged.filter(
    (r) => !String(((r.cells as string[]) ?? [])[TX.itemName] ?? '').trim()).length;
  console.log('-'.repeat(72));
  console.log(`  rows under a name                     ${String(accounted).padStart(6)}`);
  console.log(`  rows with no item name                ${String(nameless).padStart(6)}`);
  console.log(`  rows staged                           ${String(staged.length).padStart(6)}`
    + (accounted + nameless === staged.length
      ? '   accounted for in full'
      : `   MISMATCH — ${staged.length - accounted - nameless} unaccounted`));
  console.log('='.repeat(72));

  const list = (title: string, ms: Mapping[], limit: number) => {
    if (!ms.length) return;
    console.log(`\n${title}  (${ms.length})`);
    for (const m of ms.slice(0, limit)) {
      console.log(`\n  "${m.ledgerName}"   ${m.rows} rows, net ${m.net}`);
      console.log(`    ${m.reason}`);
      for (const c of m.candidates) {
        console.log(`      ${c.verdict === 'CONFIRMED_DUPLICATE' ? '->' : '  '} `
          + `${(c.sku ?? '(no sku)').padEnd(14)} "${c.itemName}"`
          + `   [${c.verdict}, ${c.confidence}]`);
        console.log(`         ${c.evidence}`);
      }
    }
    if (ms.length > limit) console.log(`\n  … and ${ms.length - limit} more (see --json)`);
  };

  const ruleCarried = matched.filter((m) => m.ruleCarried);
  if (ruleCarried.length) {
    console.log(`\nMATCHED, BUT ON THE CATEGORY RULE RATHER THAN THE NAMES`
      + `  (${ruleCarried.length})`);
    for (const m of ruleCarried) {
      console.log(`\n  "${m.ledgerName}"   ${m.rows} rows`);
      console.log(`    -> ${m.candidates[0].sku}  "${m.candidates[0].itemName}"`);
      console.log(`    ${m.reason}`);
    }
  }

  list('NO COMPATIBLE CATALOGUE ITEM — CREATE_RETIRED or EXCLUDE',
    noCandidate, 40);
  list('SEVERAL ITEMS CONFIRM THE SAME NAME — one must be chosen', ambiguous, 20);
  list('PARTIAL CANDIDATES ONLY — needs a decision', partial, 20);

  /* ------------------------------------------------------- the files -- */
  if (csvAt) {
    const esc = (s: unknown) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const out = ['ledger_name,rows,net,decision,reason,candidate_sku,candidate_item,verdict,confidence,evidence'];
    for (const m of mappings) {
      if (!m.candidates.length) {
        out.push([esc(m.ledgerName), m.rows, m.net, m.decision, esc(m.reason),
          '', '', '', '', ''].join(','));
        continue;
      }
      for (const c of m.candidates) {
        out.push([esc(m.ledgerName), m.rows, m.net, m.decision, esc(m.reason),
          esc(c.sku), esc(c.itemName), c.verdict, c.confidence, esc(c.evidence)].join(','));
      }
    }
    writeFileSync(csvAt, out.join('\n'));
    console.log(`\n  csv  ${csvAt}`);
  }
  if (jsonAt) {
    writeFileSync(jsonAt, JSON.stringify({
      database: db, generatedAt: new Date().toISOString(),
      ledgerRows: staged.length, distinctNames: names.size,
      canonicalItems: items.length,
      counts: {
        match: matched.length, ambiguous: ambiguous.length,
        partial: partial.length, noCandidate: noCandidate.length,
      },
      mappings,
    }, null, 2));
    console.log(`  json ${jsonAt}`);
  }

  /* ------------------------------------------- record the clear ones -- */
  if (!applyConfirmed) {
    console.log(`\n  Nothing was written. --apply-confirmed would record the `
      + `${matched.length} unambiguous MATCH decisions in `
      + `${decisionTable}. Everything else stays undecided.\n`);
    await closeDb();
    return;
  }

  let wrote = 0;
  /*
   * A name already in the decision table is reported as MATCH with no
   * candidate list, because the decision was taken on a previous run and
   * there is nothing left to choose between. Those are skipped here: the row
   * they would write is already there.
   *
   * Anything *else* that is MATCH without a candidate is a bug in the passes
   * above rather than a row to write. It used to be a TypeError on the first
   * one, which says nothing about which name or which pass, and which made
   * the tool unsafe to run twice.
   */
  const matchWithoutItem = matched.filter(
    (m) => !m.candidates[0] && m.reason !== 'already decided');
  for (const m of matchWithoutItem) {
    console.log(`  BUG: "${m.ledgerName}" is MATCH with no candidate — `
      + `not written. ${m.reason}`);
  }
  for (const m of matched) {
    if (!m.candidates[0]) continue;
    await query(
      `INSERT INTO ${decisionTable} (legacy_name, decision, item_id, note)
       VALUES ($1, 'MATCH', $2, $3)
       ON CONFLICT (legacy_name) DO NOTHING`,
      [m.ledgerName, m.candidates[0].itemId,
        `auto: ${m.candidates[0].evidence}`]);
    wrote++;
  }
  console.log(`\n  ${wrote} MATCH decisions recorded. `
    + `${undecided.length} names still undecided and no movement has been `
    + 'posted — the backfill is a separate step.\n');
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.stack ?? e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
