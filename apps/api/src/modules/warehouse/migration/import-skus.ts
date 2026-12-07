/**
 * Bring the existing SKUs into the Item Master without changing any of them.
 *
 *   npx tsx .../import-skus.ts --files=a.csv,b.tsv            # report
 *   npx tsx .../import-skus.ts --files=a.csv,b.tsv --apply    # write
 *
 *   --files=            required. The exports to read, comma-separated.
 *                       Order is irrelevant and re-running is safe.
 *   --allow-collisions  proceed even where one SKU carries two names.
 *
 * The xlsx export is read as TSV; convert it once with any spreadsheet tool,
 * or with the reader in `docs/warehouse-migration/`. CSV and TSV are both
 * accepted and the delimiter is taken from the extension.
 *
 * ## What it does, and what it refuses to do
 *
 * **It never writes a SKU it was not given.** Every row is adopted with its
 * string exactly as exported — `WGS-100001`, `WLPOS-210022`, `SPPOS-400001`,
 * prefix and all. The generator is not reachable from this path.
 *
 * **It places an item using the SKU's own code, and nothing else.** `100` is
 * Modal / Printed Modal because that is what the three digits mean; no name is
 * matched, no type column is consulted, no mapping is inferred. A code with no
 * Material+Category pair is reported, not guessed at.
 *
 * **It never merges two rows.** Where two SKUs share a numeric it adopts both
 * and lists the pair, because in block 400 `SPPOS-400001` is a scarf and
 * `WLPOS-400001` is a brooch. The numeric is a strong hint and a bad key, and
 * the difference between those is somebody looking at the two names.
 *
 * **It reports before it writes.** Without `--apply` nothing is inserted and
 * the report is the whole output, so the decisions it would make can be read
 * before any of them is taken.
 */
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { query, one, closeDb, tx } from '../../../common/db';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';
import { splitSku } from '../../catalogue/sku.service';

/**
 * There is no default file list, deliberately.
 *
 * The three exports are commercial product and pricing data and are kept
 * out of Git and out of every deployment; they are placed on the server by
 * hand when the backfill is prepared. A default list naming them in the
 * repository root is an invitation to put them there, and a path that
 * resolves to whatever happens to be in the working directory is the wrong
 * thing to hand a one-shot production import.
 *
 * So `--files=` is required, every path in it must exist and parse, and a
 * path that does not is a refusal rather than a line in the log.
 */
const USAGE = [
  'Give the exports explicitly:',
  '  --files=/srv/import/products.csv,/srv/import/event1.tsv',
  '',
  'They are read, never written. Without --apply nothing is inserted.',
].join('\n');

/**
 * Source records that are read and kept, but never become warehouse items.
 *
 * Code 400 is Accessories. The event system issued `SPPOS-400xxx` numbers to
 * scarves that already hold their own SKUs in blocks 100-330, so adopting
 * them would file the same scarf in the catalogue a second time under an
 * accessories code — and would make 400001 and 400002 look contested when
 * what actually owns those numbers is a brooch.
 *
 * They are still imported, still carry their SKU string and their source
 * reference, and are marked excluded on the way in. Dropping them at the door
 * would leave "why is there no item for SPPOS-400007" unanswerable.
 *
 * A pattern rather than a list, because the rule is about the series.
 */
const EXCLUDED: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /^SPPOS-400/i,
    reason:
      'Code 400 is Accessories. SPPOS-400xxx numbers were issued by the '
      + 'event system to scarves that already hold their own SKUs in blocks '
      + '100-330, so these are duplicate listings rather than accessories. '
      + 'Excluded by decision, kept for audit.',
  },
];

const excludedBy = (sku: string) =>
  EXCLUDED.find((e) => e.pattern.test(sku)) ?? null;

/** A header name we will accept for each thing we need. */
const SKU_HEADERS = ['variant sku', 'sku'];
const NAME_HEADERS = ['title', 'name', 'item name', 'product'];

interface Row {
  file: string;
  line: number;
  sku: string;
  name: string;
  /** The header the SKU was read from, so a misread column is visible. */
  skuHeader: string;
  /** The header the name was read from, or null when the export has none. */
  nameHeader: string | null;
}

interface Decision {
  row: Row;
  skuCode: string | null;
  categoryId: string | null;
  pair: string | null;
  action: 'ADOPT' | 'ADOPT_EXCLUDED' | 'DUPLICATE_ROW' | 'NO_PAIR'
    | 'MALFORMED' | 'ALREADY_PRESENT';
  note?: string;
}

/* ----------------------------------------------------------- reading -- */

function splitLine(line: string, delim: string): string[] {
  if (delim === '\t') return line.split('\t');
  const out: string[] = [];
  let f = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(f); f = ''; }
    else f += c;
  }
  out.push(f);
  return out;
}

/**
 * Read one export.
 *
 * The columns are found by header name, because the three files do not agree
 * on their order — the Shopify export puts the SKU fourth and the event sheets
 * put it first or second. Reading by position would have worked on whichever
 * file was tried first.
 */
function readRows(path: string): Row[] {
  const delim = path.toLowerCase().endsWith('.tsv') ? '\t' : ',';
  const text = readFileSync(path, 'utf8');
  /* A quoted field may contain newlines, so the CSV is joined back up by
     counting quotes rather than split naively on \n. */
  const raw = text.split(/\r?\n/);
  const lines: string[] = [];
  let buf = '', quotes = 0;
  for (const l of raw) {
    buf = buf ? `${buf}\n${l}` : l;
    quotes += (l.match(/"/g) ?? []).length;
    if (quotes % 2 === 0) { lines.push(buf); buf = ''; quotes = 0; }
  }
  if (buf) lines.push(buf);

  const header = splitLine(lines[0] ?? '', delim).map((h) => h.trim().toLowerCase());
  const find = (names: string[]) => {
    for (const n of names) {
      const i = header.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  /* The TSV carries the sheet's row number in column 0; skip it when looking
     for headers by dropping empty leading cells from consideration. */
  const skuAt = find(SKU_HEADERS);
  const nameAt = find(NAME_HEADERS);
  if (skuAt < 0) {
    throw new Error(
      `${basename(path)} has no SKU column. Looked for: ${SKU_HEADERS.join(', ')}. `
      + `Found: ${header.filter(Boolean).join(', ')}`);
  }

  const out: Row[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cells = splitLine(lines[i], delim);
    const sku = String(cells[skuAt] ?? '').trim();
    if (!sku) continue;
    out.push({
      file: basename(path), line: i + 1, sku,
      name: String(nameAt >= 0 ? cells[nameAt] ?? '' : '').trim(),
      /* Which header each value came from, printed per file. The three
         exports disagree on their column names, and a run that silently
         read the wrong column would look exactly like a correct one. */
      skuHeader: header[skuAt],
      nameHeader: nameAt >= 0 ? header[nameAt] : null,
    });
  }
  return out;
}

/* ----------------------------------------------------------- main ----- */

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const allowCollisions = argv.includes('--allow-collisions');
  const filesArg = argv.find((a) => a.startsWith('--files='));
  const files = (filesArg ? filesArg.slice('--files='.length).split(',') : [])
    .map((f) => f.trim()).filter(Boolean);

  if (!files.length) throw new Error(`No files given.

${USAGE}`);

  /*
   * Every named file has to be there, before anything is read.
   *
   * A missing path used to be logged and skipped, which meant a typo in one
   * of three paths produced a complete-looking report built from two files
   * — and on `--apply`, two-thirds of an Item Master with no sign that
   * anything was left out.
   */
  const missing = files.filter((f) => !existsSync(f));
  if (missing.length) {
    throw new Error([
      'These files were named and are not there:',
      ...missing.map((f) => `  ${f}`),
      '',
      'Nothing was read.',
      '',
      USAGE,
    ].join('\n'));
  }

  /* The Item Master has to exist on production before a single ledger name
     can resolve, and this is what builds it from the approved reference
     files. It adopts every SKU exactly as exported and can never generate
     one, so the risk here is writing to the wrong database — not writing the
     wrong thing. Hence a confirmation rather than a refusal. */
  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'write catalogue items into');
  const db = target.db;

  console.log('\nSKU import');
  console.log(`  database   ${describeTarget(target)}`);
  console.log(`  mode       ${apply ? 'APPLY — rows will be written' : 'REPORT ONLY — nothing is written'}`);

  const rows: Row[] = [];
  for (const f of files) {
    const r = readRows(f);
    /* An export with a header but no rows is a file somebody exported
       wrongly, not an empty catalogue. Said per file, so which one is
       obvious. */
    if (!r.length) {
      throw new Error(
        `${basename(f)} has a header but no rows with a SKU in them. `
        + 'Nothing was read from any file.');
    }
    console.log(`  read       ${basename(f)}  ${r.length} rows`
      + `  (SKU from "${r[0].skuHeader}"`
      + `, name from ${r[0].nameHeader ? `"${r[0].nameHeader}"` : 'nowhere'})`);
    rows.push(...r);
  }

  /* The Material+Category pairs, by their three-digit code. */
  const pairs = new Map<string, { id: string; label: string }>();
  for (const c of await query<any>(
    `SELECT c.id, c.sku_code, m.name AS material, c.name
       FROM cat_categories c JOIN cat_materials m ON m.id = c.material_id`)) {
    pairs.set(c.sku_code, { id: c.id, label: `${c.material} / ${c.name}` });
  }
  console.log(`  pairs      ${pairs.size} Material+Category codes known\n`);

  const existing = new Set<string>(
    (await query<any>(`SELECT sku FROM cat_items WHERE sku IS NOT NULL`))
      .map((r) => r.sku));

  /* ------------------------------------------------------ classify --- */
  const decisions: Decision[] = [];
  const seen = new Map<string, Row>();

  /*
   * One SKU string, two different names, in the source files.
   *
   * Collected rather than only noted, because this is the one finding
   * that cannot be resolved by reading the report: whichever row is
   * adopted, the other item's name is lost, and the Item Master is then
   * authoritative about something nobody decided. It blocks `--apply`.
   */
  const collisions: Array<{ sku: string; kept: Row; dropped: Row }> = [];

  for (const row of rows) {
    const parsed = splitSku(row.sku);

    if (existing.has(row.sku)) {
      decisions.push({ row, skuCode: parsed.skuCode, categoryId: null, pair: null,
        action: 'ALREADY_PRESENT' });
      continue;
    }

    const prior = seen.get(row.sku);
    if (prior) {
      /* The same SKU string twice. Across the two event sheets this is a
         verbatim repeat of the same item, which is a duplicate row and not a
         second item. Taken once, with the repeat recorded. */
      decisions.push({ row, skuCode: parsed.skuCode, categoryId: null, pair: null,
        action: 'DUPLICATE_ROW',
        note: `same SKU as ${prior.file} line ${prior.line}`
          + (prior.name.toLowerCase() === row.name.toLowerCase()
            ? ', identical name' : `, DIFFERENT name "${prior.name}"`) });
      if (prior.name.trim().toLowerCase() !== row.name.trim().toLowerCase()) {
        collisions.push({ sku: row.sku, kept: prior, dropped: row });
      }
      continue;
    }
    seen.set(row.sku, row);

    if (!parsed.skuCode) {
      decisions.push({ row, skuCode: null, categoryId: null, pair: null,
        action: 'MALFORMED',
        note: parsed.digits
          ? `numeric is "${parsed.digits}", which is not six digits`
          : 'no numeric portion at all' });
      continue;
    }

    const pair = pairs.get(parsed.skuCode);
    if (!pair) {
      decisions.push({ row, skuCode: parsed.skuCode, categoryId: null, pair: null,
        action: 'NO_PAIR',
        note: `no Material+Category pair owns code ${parsed.skuCode}` });
      continue;
    }

    const exclude = excludedBy(row.sku);
    decisions.push({
      row, skuCode: parsed.skuCode, categoryId: pair.id, pair: pair.label,
      action: exclude ? 'ADOPT_EXCLUDED' : 'ADOPT',
      note: exclude?.reason,
    });
  }

  /* --------------------------------------- numerics shared by prefix -- */
  const byDigits = new Map<string, Row[]>();
  for (const row of seen.values()) {
    const d = splitSku(row.sku).digits;
    if (!d) continue;
    if (!byDigits.has(d)) byDigits.set(d, []);
    byDigits.get(d)!.push(row);
  }
  const shared = [...byDigits.entries()].filter(([, v]) => v.length > 1);

  /* --------------------------------------------------------- report -- */
  const counts = new Map<string, number>();
  for (const d of decisions) counts.set(d.action, (counts.get(d.action) ?? 0) + 1);
  console.log('  decisions:');
  for (const [k, v] of [...counts.entries()].sort()) {
    console.log(`    ${k.padEnd(16)} ${String(v).padStart(5)}`);
  }

  const byPair = new Map<string, number>();
  for (const d of decisions) {
    if (d.action !== 'ADOPT') continue;
    byPair.set(d.pair!, (byPair.get(d.pair!) ?? 0) + 1);
  }
  console.log('\n  would be placed as:');
  for (const [p, n] of [...byPair.entries()].sort()) {
    console.log(`    ${p.padEnd(32)} ${String(n).padStart(4)}`);
  }

  const problems = decisions.filter(
    (d) => d.action === 'MALFORMED' || d.action === 'NO_PAIR'
      || d.action === 'DUPLICATE_ROW');
  if (problems.length) {
    console.log('\n  NOT adopted, left for review:');
    for (const p of problems) {
      console.log(`    [${p.action}] ${p.row.file}:${p.row.line}  `
        + `${JSON.stringify(p.row.sku)}  "${p.row.name}"`);
      if (p.note) console.log(`        ${p.note}`);
    }
  }

  if (shared.length) {
    console.log('\n  numerics shared by more than one SKU — adopted separately,'
      + ' never merged:');
    for (const [digits, rs] of shared) {
      console.log(`    ${digits}`);
      for (const r of rs) console.log(`      ${r.sku.padEnd(14)} "${r.name}"  (${r.file}:${r.line})`);
    }
  }

  if (collisions.length) {
    console.log('\n  SAME SKU, DIFFERENT NAME — one of each pair would be'
      + ' dropped:');
    for (const c of collisions) {
      console.log(`    ${c.sku}`);
      console.log(
        `      kept     "${c.kept.name}"  (${c.kept.file}:${c.kept.line})`);
      console.log(
        `      dropped  "${c.dropped.name}"  `
        + `(${c.dropped.file}:${c.dropped.line})`);
    }

    /* A refusal on `--apply` only. The report exists to surface this,
       so producing it is not an error; adopting one name over another
       with nobody deciding which is. */
    if (apply && !allowCollisions) {
      /* The handler at the foot of this file closes the pool. */
      throw new Error([
        `${collisions.length} SKU${collisions.length > 1 ? 's carry' : ' carries'}`
        + ' two different names across the exports, listed above.',
        'Nothing was written.',
        '',
        'Correct them in the exports, or re-run with --allow-collisions',
        'to adopt the first name seen and drop the second.',
      ].join('\n'));
    }
  }

  /* ---------------------------------------------------------- apply -- */
  if (!apply) {
    console.log('\n  Nothing was written. Re-run with --apply to adopt the '
      + `${counts.get('ADOPT') ?? 0} rows above.\n`);
    await closeDb();
    return;
  }

  let adopted = 0, excluded = 0, failed = 0;
  for (const d of decisions) {
    if (d.action !== 'ADOPT' && d.action !== 'ADOPT_EXCLUDED') continue;
    try {
      /*
       * Inserted directly rather than through the service, because the
       * service's job is to create items and this one's is to record items
       * that already exist. The SKU is a parameter, so it goes in as the
       * string it is. The counter is raised afterwards, never lowered.
       */
      /*
       * One transaction for the three writes.
       *
       * They were three statements once, and the first run after
       * `cat_item_skus` was added inserted 382 items and no aliases before
       * failing — leaving a database that looked imported and was not. An
       * item without its SKU row is not a half-done import, it is a wrong one.
       */
      await tx(async (c) => {
        /* An excluded record is marked on the way in rather than afterwards,
           so there is no moment at which it is a live catalogue item. */
        const made = await c.query(
          `INSERT INTO cat_items (name, material_id, category_id, sku,
                                  legacy_item_name, excluded_at, exclusion_reason)
           SELECT $1, cc.material_id, cc.id, $2, $3,
                  CASE WHEN $5::text IS NULL THEN NULL ELSE now() END, $5
             FROM cat_categories cc WHERE cc.id = $4
           RETURNING id`,
          [d.row.name || d.row.sku, d.row.sku, d.row.name || null, d.categoryId,
            d.action === 'ADOPT_EXCLUDED' ? (d.note ?? 'excluded by rule') : null]);
        if (!made.rows.length) throw new Error('category vanished mid-import');

        /* The SKU is also recorded as one this item answers to, with where it
           was read from — so a disputed row can be looked up in its file
           rather than argued about. */
        await c.query(
          `INSERT INTO cat_item_skus (item_id, sku, is_canonical, source_file, source_row)
           VALUES ($1, $2, true, $3, $4)`,
          [made.rows[0].id, d.row.sku, d.row.file, d.row.line]);

        const count = splitSku(d.row.sku).count;
        if (count !== null) {
          await c.query(
            `UPDATE cat_sku_counters
                SET next_value = LEAST(GREATEST(next_value, $2), 1000)
              WHERE sku_code = $1`, [d.skuCode, count + 1]);
        }
      });
      if (d.action === 'ADOPT_EXCLUDED') excluded++; else adopted++;
    } catch (e: any) {
      failed++;
      console.log(`    FAILED ${d.row.sku}: ${e?.message ?? e}`);
    }
  }

  console.log(`\n  ${adopted} adopted, ${excluded} kept but excluded, `
    + `${failed} failed.`);
  const counters = await query<any>(
    `SELECT sku_code, next_value FROM cat_sku_counters ORDER BY sku_code`);
  console.log('  counters now:');
  for (const c of counters) {
    console.log(`    ${c.sku_code}  next ${String(c.next_value).padStart(4)}`);
  }
  console.log('');
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
