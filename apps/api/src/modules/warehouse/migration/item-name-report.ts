/**
 * Step 2 — every item name the ledger holds, and what rests on it.
 *
 *   npx tsx src/modules/warehouse/migration/item-name-report.ts
 *   npx tsx src/modules/warehouse/migration/item-name-report.ts --run=<uuid> --csv=out.csv
 *
 * Report only. It creates nothing, matches nothing, decides nothing and writes
 * no domain row. Run it as often as the answer needs revising.
 *
 * ## Why this is a step of its own
 *
 * The ledger stores the item as a name. `TX` column B is `itemName` and
 * `balances()` groups on `String(r[TX.itemName]).trim()`; there is no item
 * code column in the transactions tab at all. So the only link between a
 * movement and an item, across the whole history, is a free-text description
 * string — and every row written before somebody corrected a typo in the items
 * sheet now points at a name that no longer exists.
 *
 * That makes this the one step of the migration that can silently lose data.
 * Everything else is shape mapping. This is the part where a name resolves to
 * nothing and the answer has to be a decision rather than a default.
 *
 * ## What it will not do
 *
 * **It will not guess.** A name absent from the items tab might be a real item
 * under a different description, and ranking candidates for it needs the real
 * Items file and the agreed matching rules. Until those arrive there is no
 * `candidates` column, because a suggested match that nobody asked for is
 * indistinguishable from a decided one three weeks later. The report is more
 * useful incomplete than it is wrong.
 *
 * **It will not normalise anything away.** `variants_normalised` *reports*
 * that two strings differ only by case, spacing or punctuation. It does not
 * merge them. `Moon Dust Scarf` and `Moon Dust  Scarf` are almost certainly
 * one item and two strings, and that is worth seeing — but which of the two
 * survives, and whether they really are the same thing, is not arithmetic.
 *
 * **It will not re-ask a settled question.** Names already decided are read
 * from the decision table and reported as settled; only undecided names appear
 * in the list of work. So a second run after a day of decisions is short, and
 * no decision is made twice or quietly revisited.
 *
 * Rehearsals read and write `wh_item_name_map_dev`. The real table is only
 * used on a production run, so a decision taken against test names cannot
 * become an answer about production data.
 */
import { writeFileSync } from 'node:fs';
import { query, one, closeDb } from '../../../common/db';
import { parseSheetDate } from '../sheets/parse-date';
import { TX, TX_TAB, ITEMS, ITEMS_TAB } from '../sheets/tabs';

interface Options {
  runId: string | null;
  csv: string | null;
  json: string | null;
  all: boolean;
  limit: number;
}

function parseArgs(argv: string[]): Options {
  const get = (name: string): string | undefined => {
    const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (!hit) return undefined;
    return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : '';
  };
  const limit = Number(get('limit') ?? 40);
  if (!Number.isFinite(limit) || limit < 0) {
    throw new Error(`--limit must be a number, not "${get('limit')}".`);
  }
  return {
    runId: get('run') || null,
    csv: get('csv') || null,
    json: get('json') || null,
    /* By default the console shows the names that need a decision. --all
       prints every name, settled ones included. */
    all: get('all') !== undefined,
    limit,
  };
}

/**
 * The comparison that decides two strings are the same name typed twice.
 *
 * Case, runs of whitespace, and punctuation. Nothing cleverer: no stemming, no
 * synonyms, no edit distance. Those find pairs that are *similar*, and a
 * similar name is a different item until somebody says otherwise — the whole
 * value of this column is that everything in it is obviously the same name,
 * so it can be read quickly and trusted.
 */
export const normaliseName = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9؀-ۿ]+/gi, ' ').trim().replace(/\s+/g, ' ');

export interface NameRow {
  item_name: string;
  rows: number;
  qty_in: number;
  qty_out: number;
  net: number;
  places: Array<{ warehouse: string; location: string; net: number }>;
  kinds: string[];
  first_seen: string | null;
  last_seen: string | null;
  undated_rows: number;
  variants_normalised: string[];
  in_items_sheet: boolean;
  decision: string | null;
}

/**
 * Build the report from one extract run.
 *
 * Exported so the test can drive it against staged rows it controls, and so a
 * later step can reuse it rather than re-deriving the same grouping.
 */
export async function buildReport(
  runId: string, decisionTable: string,
): Promise<NameRow[]> {
  /* The ledger, as staged. Cells are a jsonb array of text, in sheet column
     order, so the indexes are `TX`'s own. The header row is skipped by
     position rather than by looking at its content. */
  const staged = await query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE run_id = $1 AND tab = $2
      ORDER BY source_row`, [runId, TX_TAB]);

  /* The catalogue, for in_items_sheet. The item's name in the ledger is the
     catalogue's Description column — `=B&" "&C&" "&D` — which is the only
     string the two tabs have in common. */
  const items = await query<any>(
    `SELECT cells FROM wh_import_rows
      WHERE run_id = $1 AND tab = $2`, [runId, ITEMS_TAB]);
  const catalogue = new Set<string>();
  for (const r of items) {
    const name = String(r.cells?.[ITEMS.description] ?? '').trim();
    if (name) catalogue.add(name);
  }

  const decided = new Map<string, string>();
  for (const d of await query<any>(`SELECT legacy_name, decision FROM ${decisionTable}`)) {
    decided.set(d.legacy_name, d.decision);
  }

  const byName = new Map<string, NameRow>();
  const places = new Map<string, Map<string, number>>();
  const kinds = new Map<string, Set<string>>();

  for (const r of staged) {
    const cells: string[] = r.cells ?? [];
    /* The header is staged at its own row number alongside the data. It is
       the one row whose item column holds the column's name. */
    if (String(cells[TX.itemName] ?? '').trim() === 'Item Name') continue;

    /* The exact original string, unmodified — except for the trim the ledger
       itself applies when it groups. Anything more would report a name the
       ledger does not actually join on. */
    const name = String(cells[TX.itemName] ?? '').trim();
    if (!name) continue;

    const qtyIn = Number(cells[TX.stockIn]) || 0;
    const qtyOut = Number(cells[TX.stockOut]) || 0;

    let row = byName.get(name);
    if (!row) {
      row = {
        item_name: name, rows: 0, qty_in: 0, qty_out: 0, net: 0,
        places: [], kinds: [], first_seen: null, last_seen: null,
        undated_rows: 0, variants_normalised: [],
        in_items_sheet: catalogue.has(name),
        decision: decided.get(name) ?? null,
      };
      byName.set(name, row);
      places.set(name, new Map());
      kinds.set(name, new Set());
    }

    row.rows++;
    row.qty_in += qtyIn;
    row.qty_out += qtyOut;
    row.net += qtyIn - qtyOut;

    const warehouse = String(cells[TX.warehouse] ?? '').trim() || '(none)';
    const location = String(cells[TX.location] ?? '').trim();
    const key = location ? `${warehouse} / ${location}` : warehouse;
    const p = places.get(name)!;
    p.set(key, (p.get(key) ?? 0) + qtyIn - qtyOut);

    const kind = String(cells[TX.kind] ?? '').trim();
    if (kind) kinds.get(name)!.add(kind);

    /* A date the parser does not recognise is counted, not dropped and not
       guessed at. A name whose every row is undated is a different problem
       from one with a clean date range, and the report should say which. */
    const at = parseSheetDate(cells[TX.date]);
    if (!at) {
      row.undated_rows++;
    } else {
      const iso = at.toISODate();
      if (iso) {
        if (!row.first_seen || iso < row.first_seen) row.first_seen = iso;
        if (!row.last_seen || iso > row.last_seen) row.last_seen = iso;
      }
    }
  }

  /* Names that differ only by case, spacing or punctuation. Reported on both
     sides, so whichever one is being looked at names the other. */
  const families = new Map<string, string[]>();
  for (const name of byName.keys()) {
    const k = normaliseName(name);
    families.set(k, [...(families.get(k) ?? []), name]);
  }

  for (const [name, row] of byName) {
    row.places = [...places.get(name)!.entries()]
      .map(([k, net]) => {
        const [warehouse, location] = k.split(' / ');
        return { warehouse, location: location ?? '', net };
      })
      .sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
    row.kinds = [...kinds.get(name)!].sort();
    row.variants_normalised =
      (families.get(normaliseName(name)) ?? []).filter((n) => n !== name).sort();
  }

  /* Most rows first: the name with ten thousand movements behind it is the
     one whose decision matters most, and it should not be on page four. */
  return [...byName.values()].sort((a, b) => b.rows - a.rows);
}

function toCsv(rows: NameRow[]): string {
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = [
    'item_name', 'rows', 'qty_in', 'qty_out', 'net', 'places',
    'kinds', 'first_seen', 'last_seen', 'undated_rows',
    'variants_normalised', 'in_items_sheet', 'decision',
  ];
  const lines = [head.join(',')];
  for (const r of rows) {
    lines.push([
      esc(r.item_name), r.rows, r.qty_in, r.qty_out, r.net,
      esc(r.places.map((p) =>
        `${p.warehouse}${p.location ? ` / ${p.location}` : ''}: ${p.net}`).join(' | ')),
      esc(r.kinds.join(' | ')),
      esc(r.first_seen), esc(r.last_seen), r.undated_rows,
      esc(r.variants_normalised.join(' | ')),
      r.in_items_sheet ? 'yes' : 'no',
      esc(r.decision ?? ''),
    ].join(','));
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const run = opts.runId
    ? await one<any>(`SELECT id, source, started_at, status FROM wh_import_runs WHERE id = $1`,
      [opts.runId])
    : await one<any>(
      `SELECT id, source, started_at, status FROM wh_import_runs
        ORDER BY started_at DESC LIMIT 1`);

  if (!run) {
    throw new Error(
      'No extract run to report on. Run the extractor first:\n'
      + '  npx tsx src/modules/warehouse/migration/extract.ts');
  }

  /* A rehearsal's decisions are kept apart from the real ones, and which
     table is used follows the run rather than a flag somebody passes. */
  const decisionTable = run.source === 'production'
    ? 'wh_item_name_map' : 'wh_item_name_map_dev';

  const rows = await buildReport(run.id, decisionTable);

  console.log(`\nLegacy item names in the ledger`);
  console.log(`  run          ${run.id}`);
  console.log(`  source       ${run.source}`
    + (run.source === 'test'
      ? '   (a rehearsal — these names are test data, not production)' : ''));
  console.log(`  decisions    ${decisionTable}\n`);

  if (!rows.length) {
    console.log('  No ledger rows staged for this run. Nothing to report.\n');
    await closeDb();
    return;
  }

  const undecided = rows.filter((r) => !r.decision);
  const unknown = undecided.filter((r) => !r.in_items_sheet);
  const movements = rows.reduce((n, r) => n + r.rows, 0);

  console.log(`  ${rows.length} distinct names across ${movements} ledger rows`);
  console.log(`  ${rows.length - undecided.length} already decided, ${undecided.length} not`);
  console.log(`  ${unknown.length} are not in the items tab at all`);

  const families = rows.filter((r) => r.variants_normalised.length);
  if (families.length) {
    console.log(`  ${families.length} differ from another name only by case, spacing or punctuation`);
  }
  const undated = rows.filter((r) => r.undated_rows);
  if (undated.length) {
    console.log(`  ${undated.length} ${undated.length === 1 ? 'has' : 'have'} `
      + 'rows whose date could not be read');
  }

  /* The ones needing a decision, worst first. A name absent from the items
     tab with a non-zero net is the dangerous combination: real stock hanging
     off a string that resolves to nothing. */
  const work = (opts.all ? rows : unknown)
    .slice(0, opts.limit || undefined);

  if (work.length) {
    console.log(`\n  ${opts.all ? 'Every name' : 'Names not in the items tab'}`
      + (opts.limit && (opts.all ? rows : unknown).length > opts.limit
        ? `, first ${opts.limit} of ${(opts.all ? rows : unknown).length}` : '')
      + ':\n');
    console.log(`    ${'rows'.padStart(7)} ${'net'.padStart(9)}  name`);
    for (const r of work) {
      console.log(`    ${String(r.rows).padStart(7)} ${String(r.net).padStart(9)}  ${r.item_name}`
        + (r.in_items_sheet ? '' : '   [not in items tab]')
        + (r.variants_normalised.length
          ? `\n            also written as: ${r.variants_normalised.join(' · ')}` : '')
        + (r.undated_rows ? `\n            ${r.undated_rows} row(s) with an unreadable date` : ''));
    }
  }

  if (opts.csv) {
    writeFileSync(opts.csv, toCsv(rows), 'utf8');
    console.log(`\n  every name written to ${opts.csv}`);
  }
  if (opts.json) {
    writeFileSync(opts.json, JSON.stringify(rows, null, 2), 'utf8');
    console.log(`  every name written to ${opts.json}`);
  }

  console.log(
    `\n  Nothing was decided and nothing was written. A decision is a row in `
    + `${decisionTable}.`);
  /* Said plainly, because it is the question this report will immediately
     raise and the answer is a gate rather than an oversight. */
  console.log(
    `  Candidate matches for the unknown names need the real Items file and `
    + `the agreed\n  matching rules, and are deliberately absent until then.\n`);

  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
