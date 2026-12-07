/**
 * `Old Inventory` against the ledger, in detail. Read-only.
 *
 *   npx tsx src/modules/warehouse/migration/old-inventory-reconcile.ts
 *   … --csv-dir=docs/warehouse-migration/review
 *
 * It imports nothing, merges nothing, discards nothing and chooses nothing.
 * It lays out what the two tabs say, where they agree, where they do not, and
 * **what each possible merge rule would do to the balances** — so the rule
 * can be chosen on its consequences rather than on a description of it.
 *
 * ## Why this cannot be decided by the tooling
 *
 * The two tabs are not a copy and an original. Each holds movements the other
 * does not, over overlapping months, under the same 178 item names. That is
 * the signature of two records kept in parallel, and which one is right where
 * they disagree is a question about how the warehouse was actually run — not
 * something inferable from the rows.
 *
 * ## The comparison
 *
 * Three keys, deliberately, because the difference between them is the whole
 * finding:
 *
 *   full      item + quantities + place + day
 *   dateless  item + quantities + place            (the day ignored)
 *   daily     item + quantities + place + day, but counting repeats
 *
 * A row matching on `dateless` but not on `full` is the same movement recorded
 * under a different date — 3,216 of them — and those are the rows any merge
 * rule has to say something about, because importing them adds stock that
 * already exists while excluding them drops a date somebody may have
 * corrected on purpose.
 *
 * Dates are compared as **days**, through the same reader the investigation
 * uses: the ledger writes `31 Jul 2026`, `Old Inventory` writes `7/31/2026`
 * and `3-Aug-2026` for the same day, and comparing those as text would make
 * every row look new.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DateTime } from 'luxon';
import { query, one, closeDb } from '../../../common/db';
import { TX, TX_SHAPE } from '../sheets/tabs';
import { isoDay } from './investigate-legacy-tabs';

const LEDGER = 'Scarves Inventory';
const OLD = 'Old Inventory';

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const num = (v: unknown) => {
  const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};

/** One more spelling the module's reader does not know: `3-Aug-2026`. */
function day(v: unknown): string | null {
  const direct = isoDay(v);
  if (direct.day) return direct.day;
  const m = /^(\d{1,2})-([A-Za-z]{3,})-(\d{4})$/.exec(String(v ?? '').trim());
  if (!m) return null;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun',
    'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const mi = months.indexOf(m[2].slice(0, 3).toLowerCase());
  if (mi < 0) return null;
  const d = DateTime.fromObject({ year: Number(m[3]), month: mi + 1, day: Number(m[1]) });
  return d.isValid ? d.toISODate() : null;
}

interface Row {
  tab: string; sourceRow: number;
  item: string; inQ: number; outQ: number;
  warehouse: string; location: string; kind: string;
  day: string | null; rawDate: string;
}

const dateless = (r: Row) =>
  [r.item, r.inQ, r.outQ, r.warehouse, r.location, r.kind].join('\u0001');
const full = (r: Row) => `${dateless(r)}\u0001${r.day ?? ''}`;

/** Group rows by a key, keeping every member. */
function group(rows: Row[], key: (r: Row) => string) {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const k = key(r);
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(r);
  }
  return m;
}

async function read(tab: string): Promise<Row[]> {
  const header = await one<any>(
    `SELECT cells FROM wh_import_rows WHERE tab = $1 AND source_row = 1
      ORDER BY id DESC LIMIT 1`, [tab]);
  /* Columns by header name, so a tab whose columns moved is still read
     correctly rather than read into the wrong fields. */
  const h: string[] = header ? header.cells : [];
  const at = (name: string, fallback: number) => {
    const i = h.findIndex((x) => norm(x) === norm(name));
    return i >= 0 ? i : fallback;
  };
  const C = {
    date: at('Date', TX.date),
    item: at('Item Name', TX.itemName),
    inQ: at('Stock In', TX.stockIn),
    outQ: at('Stock Out', TX.stockOut),
    wh: at('Warehouse', TX.warehouse),
    loc: at('Location', TX.location),
    kind: at('Tr. Kind', TX.kind),
  };

  const rows = await query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE tab = $1 AND source_row > 1 ORDER BY source_row`, [tab]);

  const out: Row[] = [];
  for (const r of rows) {
    const c = r.cells as string[];
    const item = norm(c[C.item]);
    const inQ = num(c[C.inQ]), outQ = num(c[C.outQ]);
    if (!item && !inQ && !outQ) continue;      /* nothing to compare */
    out.push({
      tab, sourceRow: r.source_row, item, inQ, outQ,
      warehouse: norm(c[C.wh]), location: norm(c[C.loc]), kind: norm(c[C.kind]),
      day: day(c[C.date]), rawDate: String(c[C.date] ?? '').trim(),
    });
  }
  return out;
}

const net = (rows: Row[]) => rows.reduce((n, r) => n + r.inQ - r.outQ, 0);

async function main() {
  const csvDir = process.argv.slice(2)
    .find((a) => a.startsWith('--csv-dir='))?.slice('--csv-dir='.length);

  const db = (await one<any>('SELECT current_database() AS name'))!.name as string;
  console.log('\nOld Inventory reconciliation — READ ONLY');
  console.log(`  database  ${db}`);
  console.log('  imports nothing, merges nothing, chooses nothing\n');

  const ledger = await read(LEDGER);
  const old = await read(OLD);
  if (!ledger.length || !old.length) {
    throw new Error(
      'Both tabs must be staged. Run the extractor and '
      + 'investigate-legacy-tabs.ts first.');
  }

  console.log('  discovered in this run:');
  console.log(`    ${LEDGER.padEnd(20)} ${ledger.length} movements, net ${net(ledger)}`);
  console.log(`    ${OLD.padEnd(20)} ${old.length} movements, net ${net(old)}`);
  const lDays = ledger.map((r) => r.day).filter(Boolean).sort() as string[];
  const oDays = old.map((r) => r.day).filter(Boolean).sort() as string[];
  console.log(`    ${LEDGER} covers   ${lDays[0]} … ${lDays[lDays.length - 1]}`);
  console.log(`    ${OLD} covers      ${oDays[0]} … ${oDays[oDays.length - 1]}`);
  console.log(`    undated rows: ledger ${ledger.length - lDays.length}, `
    + `old ${old.length - oDays.length}\n`);

  /* ------------------------------------------------- the three buckets -- */
  const ledgerFull = group(ledger, full);
  const ledgerDateless = group(ledger, dateless);
  const oldFull = group(old, full);
  const oldDateless = group(old, dateless);

  const exact: Row[] = [];
  const sameButDay: Array<{ row: Row; ledgerRows: Row[] }> = [];
  const oldOnly: Row[] = [];
  for (const r of old) {
    if (ledgerFull.has(full(r))) { exact.push(r); continue; }
    const dl = ledgerDateless.get(dateless(r));
    if (dl) { sameButDay.push({ row: r, ledgerRows: dl }); continue; }
    oldOnly.push(r);
  }

  const ledgerOnly: Row[] = [];
  for (const r of ledger) {
    if (oldFull.has(full(r))) continue;
    if (oldDateless.has(dateless(r))) continue;
    ledgerOnly.push(r);
  }

  const line = (label: string, rows: Row[]) =>
    console.log(`  ${label.padEnd(44)} ${String(rows.length).padStart(6)}`
      + `   net ${String(net(rows)).padStart(8)}`);

  console.log('='.repeat(72));
  console.log('  WHERE THE TWO TABS STAND');
  console.log('='.repeat(72));
  line('exact matches (item, qty, place and day)', exact);
  line('same movement, different day', sameButDay.map((s) => s.row));
  line('in Old Inventory only', oldOnly);
  line('in the current ledger only', ledgerOnly);
  console.log('  ' + '-'.repeat(68));
  line('Old Inventory total', old);
  line('current ledger total', ledger);

  /* ------------------------------------------- duplicates within each -- */
  const dupsIn = (rows: Row[]) => {
    const g = group(rows, full);
    return [...g.values()].filter((v) => v.length > 1);
  };
  const oldDups = dupsIn(old), ledDups = dupsIn(ledger);
  console.log('');
  console.log(`  identical rows repeated inside Old Inventory   ${oldDups.length} groups, `
    + `${oldDups.reduce((n, g) => n + g.length - 1, 0)} extra rows`);
  console.log(`  identical rows repeated inside the ledger      ${ledDups.length} groups, `
    + `${ledDups.reduce((n, g) => n + g.length - 1, 0)} extra rows`);

  /* --------------------------------------------- conflicting records --- */
  /* Same item, place and day, but different quantities: the two tabs
     disagree about what happened, which is different from one of them simply
     not knowing about it. */
  const keyIPD = (r: Row) => [r.item, r.warehouse, r.location, r.day ?? ''].join('\u0001');
  const ledByIPD = group(ledger, keyIPD);
  const conflicts: Array<{ old: Row; ledger: Row[] }> = [];
  for (const r of old) {
    const same = ledByIPD.get(keyIPD(r));
    if (!same) continue;
    if (same.some((l) => l.inQ === r.inQ && l.outQ === r.outQ)) continue;
    conflicts.push({ old: r, ledger: same });
  }
  console.log(`  same item, place and day, different quantities ${conflicts.length}`);

  /* ------------------------------------------- what each rule would do -- */
  console.log('\n' + '='.repeat(72));
  console.log('  WHAT EACH MERGE RULE WOULD DO TO THE BALANCES');
  console.log('='.repeat(72));
  console.log('  Stated as the arithmetic, not as a recommendation. The net');
  console.log('  figure is stock in minus stock out across every row the rule');
  console.log(`  would admit. The ledger alone is net ${net(ledger)}.\n`);

  const sameButDayRows = sameButDay.map((s) => s.row);
  const rules: Array<{ name: string; rows: Row[]; note: string }> = [
    {
      name: 'A. Ledger only — leave Old Inventory out',
      rows: ledger,
      note: `drops ${oldOnly.length} movements the ledger has never held, `
        + `including every row in the five months it does not cover`,
    },
    {
      name: 'B. Ledger + Old-only rows',
      rows: [...ledger, ...oldOnly],
      note: `adds the ${oldOnly.length} movements only Old Inventory has; `
        + `treats the ${sameButDayRows.length} date disagreements as the `
        + 'ledger already having them, so the ledger\'s date wins',
    },
    {
      name: 'C. Ledger + Old-only + the date disagreements',
      rows: [...ledger, ...oldOnly, ...sameButDayRows],
      note: 'admits both copies of every movement whose date differs, so each '
        + `of those ${sameButDayRows.length} is counted twice`,
    },
    {
      name: 'D. Everything from both tabs',
      rows: [...ledger, ...old],
      note: `counts the ${exact.length} exact matches twice as well; shown `
        + 'for the shape of it, not as a candidate',
    },
    {
      name: 'E. Old Inventory only',
      rows: old,
      note: `drops the ${ledgerOnly.length} movements only the ledger has`,
    },
  ];

  for (const r of rules) {
    console.log(`  ${r.name}`);
    console.log(`     rows ${String(r.rows.length).padStart(6)}   `
      + `net ${String(net(r.rows)).padStart(8)}   `
      + `difference from the ledger alone ${net(r.rows) - net(ledger) >= 0 ? '+' : ''}`
      + `${net(r.rows) - net(ledger)}`);
    console.log(`     ${r.note}\n`);
  }

  /* ----------------------------------- per item, where it matters most -- */
  const byItem = new Map<string, { exact: number; dated: number; oldOnly: number;
    ledOnly: number; oldNet: number; ledNet: number }>();
  const touch = (k: string) => {
    if (!byItem.has(k)) {
      byItem.set(k, { exact: 0, dated: 0, oldOnly: 0, ledOnly: 0, oldNet: 0, ledNet: 0 });
    }
    return byItem.get(k)!;
  };
  for (const r of exact) touch(r.item).exact++;
  for (const s of sameButDay) touch(s.row.item).dated++;
  for (const r of oldOnly) { const e = touch(r.item); e.oldOnly++; e.oldNet += r.inQ - r.outQ; }
  for (const r of ledgerOnly) { const e = touch(r.item); e.ledOnly++; e.ledNet += r.inQ - r.outQ; }

  const worst = [...byItem.entries()]
    .sort((a, b) => (b[1].oldOnly + b[1].dated) - (a[1].oldOnly + a[1].dated))
    .slice(0, 15);
  console.log('='.repeat(72));
  console.log('  THE FIFTEEN ITEMS MOST AFFECTED');
  console.log('='.repeat(72));
  console.log('  item'.padEnd(42) + 'exact  dated  old-only  led-only   old net');
  for (const [item, v] of worst) {
    console.log('  ' + item.slice(0, 39).padEnd(40)
      + String(v.exact).padStart(5) + String(v.dated).padStart(7)
      + String(v.oldOnly).padStart(10) + String(v.ledOnly).padStart(10)
      + String(v.oldNet).padStart(10));
  }

  /* ------------------------------------------------------------- csv --- */
  if (csvDir) {
    mkdirSync(csvDir, { recursive: true });
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const dump = (name: string, header: string[], lines: any[][]) =>
      writeFileSync(join(csvDir, name),
        [header.join(','), ...lines.map((l) => l.map(esc).join(','))].join('\n'));

    dump('old-inventory-date-disagreements.csv',
      ['old_row', 'ledger_rows', 'item', 'stock_in', 'stock_out', 'warehouse',
        'location', 'kind', 'old_date_raw', 'old_day', 'ledger_days'],
      sameButDay.map((s) => [
        s.row.sourceRow, s.ledgerRows.map((l) => l.sourceRow).join(' '),
        s.row.item, s.row.inQ, s.row.outQ, s.row.warehouse, s.row.location,
        s.row.kind, s.row.rawDate, s.row.day,
        s.ledgerRows.map((l) => l.day ?? '?').join(' ')]));

    dump('old-inventory-only.csv',
      ['old_row', 'day', 'date_raw', 'item', 'stock_in', 'stock_out',
        'warehouse', 'location', 'kind'],
      oldOnly.map((r) => [r.sourceRow, r.day, r.rawDate, r.item, r.inQ, r.outQ,
        r.warehouse, r.location, r.kind]));

    dump('ledger-only.csv',
      ['ledger_row', 'day', 'date_raw', 'item', 'stock_in', 'stock_out',
        'warehouse', 'location', 'kind'],
      ledgerOnly.map((r) => [r.sourceRow, r.day, r.rawDate, r.item, r.inQ, r.outQ,
        r.warehouse, r.location, r.kind]));

    dump('old-inventory-conflicts.csv',
      ['old_row', 'ledger_rows', 'item', 'warehouse', 'location', 'day',
        'old_in', 'old_out', 'ledger_in_out'],
      conflicts.map((c) => [c.old.sourceRow,
        c.ledger.map((l) => l.sourceRow).join(' '), c.old.item, c.old.warehouse,
        c.old.location, c.old.day, c.old.inQ, c.old.outQ,
        c.ledger.map((l) => `${l.inQ}/${l.outQ}`).join(' ')]));

    dump('old-inventory-per-item.csv',
      ['item', 'exact', 'same_but_day', 'old_only', 'ledger_only',
        'old_only_net', 'ledger_only_net'],
      [...byItem.entries()].sort().map(([k, v]) =>
        [k, v.exact, v.dated, v.oldOnly, v.ledOnly, v.oldNet, v.ledNet]));

    console.log(`\n  csv written to ${csvDir}/`);
    console.log('    old-inventory-date-disagreements.csv  '
      + `(${sameButDay.length} rows, with both source row numbers)`);
    console.log(`    old-inventory-only.csv                (${oldOnly.length})`);
    console.log(`    ledger-only.csv                       (${ledgerOnly.length})`);
    console.log(`    old-inventory-conflicts.csv           (${conflicts.length})`);
    console.log(`    old-inventory-per-item.csv            (${byItem.size} items)`);
  }

  console.log('\n' + '='.repeat(72));
  console.log('  Nothing was imported, merged or discarded. No rule has been');
  console.log('  chosen and no date difference has been resolved.');
  console.log('='.repeat(72) + '\n');

  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.stack ?? e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
