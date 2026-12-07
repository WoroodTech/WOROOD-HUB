/**
 * `QC Batches` → the quality tables. Report by default; `--apply` writes.
 *
 *   npx tsx src/modules/warehouse/migration/transform-qc.ts
 *   npx tsx src/modules/warehouse/migration/transform-qc.ts --apply
 *
 * The tab holds two JSON blobs per row — `lines` and `state` — and the whole
 * quality cycle is read-modify-write over them. Unpacking those into rows is
 * what stops two people confirming rounds at once from losing each other's
 * work, which §2.5 calls the one place in this domain where concurrent writes
 * genuinely corrupt data today.
 *
 * ## What it refuses to guess
 *
 * A QC line names an item by the same free text the ledger uses, so it
 * resolves through the **same decision map** — never a matcher run here.
 * A line whose item has no decision is quarantined with its batch serial and
 * the name, and the batch is still imported: losing the whole batch because
 * one of its lines names an item nobody has decided about would be worse than
 * importing it short and saying so.
 *
 * Malformed JSON is quarantined rather than guessed at. A blob that will not
 * parse is a row somebody has to look at.
 */
import { randomUUID } from 'node:crypto';
import { query, one, closeDb, tx } from '../../../common/db';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';
import { QC, QC_TAB, normaliseQcRoundStatus } from '../sheets/tabs';
import { isoDay } from './investigate-legacy-tabs';

const txt = (v: unknown) => String(v ?? '').trim();
const norm = (v: unknown) => txt(v).toLowerCase().replace(/\s+/g, ' ');
const int = (v: unknown) => {
  const n = Number(txt(v).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
const nullableInt = (v: unknown) => (txt(v) === '' ? null : int(v));

/** A blob, or null if it will not parse. */
function parse(raw: unknown): any | null {
  const s = txt(raw);
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

/** `Q.C 004` and `W.Q 002` — which cycle a serial belongs to. */
function cycleOf(serial: string): 'Q' | 'W' | null {
  if (/^Q\.?C/i.test(serial)) return 'Q';
  if (/^W\.?Q/i.test(serial)) return 'W';
  return null;
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');

  /* The quality tables are part of the domain this migration carries over —
     the QC history is as much the asset as the ledger is — so this runs on
     production deliberately, with --confirm-production. */
  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'write quality rows into');
  const db = target.db;

  console.log('\nQC transform');
  console.log(`  database  ${describeTarget(target)}`);
  console.log(`  mode      ${apply ? 'APPLY' : 'REPORT ONLY — nothing is written'}\n`);

  const run = await one<any>(
    `SELECT r.id, r.spreadsheet_id FROM wh_import_runs r
      WHERE EXISTS (SELECT 1 FROM wh_import_rows x
                     WHERE x.run_id = r.id AND x.tab = $1)
      ORDER BY r.started_at DESC LIMIT 1`, [QC_TAB]);
  if (!run) { console.log(`  No staged "${QC_TAB}".\n`); await closeDb(); return; }

  const rows = await query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE run_id = $1 AND tab = $2 AND source_row > 1
      ORDER BY source_row`, [run.id, QC_TAB]);
  console.log(`  staged rows  ${rows.length}`);

  /* The same map the ledger backfill uses. One resolution, one answer. */
  const byName = new Map<string, string>();
  for (const r of await query<any>(
    `SELECT legacy_name, item_id FROM wh_item_name_map_dev
      WHERE decision = 'MATCH' AND item_id IS NOT NULL`)) {
    byName.set(norm(r.legacy_name), r.item_id);
  }
  for (const r of await query<any>(
    `SELECT d.ledger_name, COALESCE(s.id, c.id) AS item_id
       FROM wh_ledger_name_decisions d
       LEFT JOIN cat_items s ON d.sku IS NOT NULL
             AND lower(s.sku) = lower(d.sku) AND s.merged_into IS NULL
       LEFT JOIN cat_items c ON d.decision = 'CREATE_RETIRED'
             AND lower(c.legacy_item_name) = lower(d.ledger_name)
             AND c.merged_into IS NULL`)) {
    if (r.item_id) byName.set(norm(r.ledger_name), r.item_id);
  }
  console.log(`  item names resolvable  ${byName.size}`);

  const warehouses = new Map<string, string>();
  for (const w of await query<any>(`SELECT id, code FROM wh_warehouses`)) {
    warehouses.set(norm(w.code), w.id);
  }
  const locations = new Map<string, string>();
  for (const l of await query<any>(
    `SELECT l.id, l.name, w.code FROM wh_locations l
       JOIN wh_warehouses w ON w.id = l.warehouse_id`)) {
    locations.set(`${norm(l.code)}\u0001${norm(l.name)}`, l.id);
  }

  interface Plan {
    serial: string; cycle: 'Q' | 'W'; sourceRow: number;
    stored: string; createdBy: string; createdAt: string | null;
    txRef: string; received: any; state: any;
    lines: Array<{ name: string; itemId: string | null; sent: number;
      got: number | null; done: number; short: number }>;
    rounds: Array<{ no: number; status: string; note: string;
      doneBy: string; doneAt: string;
      lines: Array<{ name: string; itemId: string | null; wh: string;
        loc: string; planned: number; actual: number | null }> }>;
  }

  const plans: Plan[] = [];
  const problems: Array<{ row: number; reason: string; detail: string }> = [];

  for (const r of rows) {
    const c = r.cells as string[];
    const serial = txt(c[QC.serial]);
    if (!serial) continue;

    const cycle = cycleOf(serial);
    if (!cycle) {
      problems.push({ row: r.source_row, reason: 'UNKNOWN_QC_CYCLE',
        detail: `"${serial}" is neither a Q.C nor a W.Q serial` });
      continue;
    }

    const lines = parse(c[QC.lines]);
    const state = parse(c[QC.state]);
    if (txt(c[QC.lines]) && lines === null) {
      problems.push({ row: r.source_row, reason: 'BAD_JSON',
        detail: `${serial}: the lines blob does not parse` });
      continue;
    }
    if (txt(c[QC.state]) && state === null) {
      problems.push({ row: r.source_row, reason: 'BAD_JSON',
        detail: `${serial}: the state blob does not parse` });
      continue;
    }

    const planLines: Plan['lines'] = [];
    for (const l of Array.isArray(lines) ? lines : []) {
      const name = txt(l?.item);
      const itemId = byName.get(norm(name)) ?? null;
      if (!itemId) {
        problems.push({ row: r.source_row, reason: 'QC_LINE_ITEM_UNRESOLVED',
          detail: `${serial}: "${name}" has no item decision` });
      }
      planLines.push({
        name, itemId, sent: int(l?.sent), got: nullableInt(l?.got),
        done: int(l?.done), short: int(l?.short),
      });
    }

    const planRounds: Plan['rounds'] = [];
    const rounds = Array.isArray(state?.rounds) ? state.rounds : [];
    rounds.forEach((rd: any, i: number) => {
      const rl: Plan['rounds'][number]['lines'] = [];
      /*
       * The blob calls a round's lines `dist`, not `lines` — the Apps Script's
       * word for the distribution back to the warehouse. Reading only `lines`
       * found every round and none of its contents, which is worse than
       * finding nothing: the batch would have imported looking complete.
       */
      const parts = Array.isArray(rd?.dist) ? rd.dist
        : Array.isArray(rd?.lines) ? rd.lines : [];
      for (const l of parts) {
        const name = txt(l?.item);
        rl.push({
          name, itemId: byName.get(norm(name)) ?? null,
          wh: txt(l?.wh ?? l?.warehouse), loc: txt(l?.loc ?? l?.location),
          planned: int(l?.qty ?? l?.planned), actual: nullableInt(l?.actual),
        });
      }
      const status = normaliseQcRoundStatus(rd?.status);
      planRounds.push({
        no: int(rd?.round ?? rd?.no) || i + 1,
        status,
        note: txt(rd?.note), lines: rl,
        doneBy: txt(rd?.doneBy), doneAt: txt(rd?.doneAt),
      });
      if (!['Waiting', 'Confirmed', 'Recalled'].includes(status)) {
        problems.push({ row: r.source_row, reason: 'UNKNOWN_QC_ROUND_STATUS',
          detail: `${serial} round ${i + 1}: "${txt(rd?.status)}" is not a `
            + 'status this knows' });
      }
    });

    plans.push({
      serial, cycle, sourceRow: r.source_row,
      stored: txt(c[QC.status]) === 'Cancelled' ? 'Cancelled' : 'New',
      createdBy: txt(c[QC.createdBy]),
      createdAt: isoDay(c[QC.created]).day,
      txRef: txt(c[QC.txId]),
      received: state?.received ?? null,
      state,
      lines: planLines, rounds: planRounds,
    });
  }

  /* -------------------------------------------------------- report ---- */
  const unresolvedLines = problems.filter(
    (p) => p.reason === 'QC_LINE_ITEM_UNRESOLVED').length;
  console.log('');
  console.log(`  batches to write        ${plans.length}`);
  console.log(`  lines                   ${plans.reduce((n, p) => n + p.lines.length, 0)}`);
  console.log(`  rounds                  ${plans.reduce((n, p) => n + p.rounds.length, 0)}`);
  console.log(`  round lines             `
    + plans.reduce((n, p) => n + p.rounds.reduce((m, r) => m + r.lines.length, 0), 0));
  console.log(`  problems to quarantine  ${problems.length}`
    + (unresolvedLines ? `  (${unresolvedLines} unresolved line items)` : ''));
  const byCycle = plans.reduce((m: Record<string, number>, p) => {
    m[p.cycle] = (m[p.cycle] ?? 0) + 1; return m;
  }, {});
  console.log(`  by cycle                ${JSON.stringify(byCycle)}`);

  if (problems.length) {
    console.log('\n  problems:');
    for (const p of problems.slice(0, 20)) {
      console.log(`    row ${String(p.row).padStart(4)}  ${p.reason}  ${p.detail}`);
    }
    if (problems.length > 20) console.log(`    … and ${problems.length - 20} more`);
  }

  if (!apply) {
    console.log('\n  Nothing was written. Re-run with --apply.\n');
    await closeDb();
    return;
  }

  /* --------------------------------------------------------- apply ---- */
  /* Rebuilt rather than merged: the sheet is the source and a partial
     previous run must not leave half a batch behind. */
  await query('TRUNCATE wh_qc_round_lines, wh_qc_rounds, wh_qc_lines, wh_qc_batches CASCADE');
  /* And its quarantine goes with it. A problem from a previous run that this
     one no longer has is not a problem — leaving it behind made a fixed fault
     keep failing the gate, which teaches people to ignore the gate. */
  await query(
    `DELETE FROM wh_import_quarantine WHERE tab = $1 AND run_id = $2`,
    [QC_TAB, run.id]);

  let batches = 0, lines = 0, rounds = 0, roundLines = 0, skipped = 0;
  for (const p of plans) {
    try {
      await tx(async (c) => {
        const b = await c.query(
          `INSERT INTO wh_qc_batches
             (serial, cycle, status, created_by_name, source_tx_ref,
              received_at, received_by_name, received_comment,
              has_difference, source_tab, source_row, import_run_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           RETURNING id`,
          [p.serial, p.cycle, p.stored, p.createdBy || null, p.txRef || null,
            p.received ? new Date() : null,
            p.received ? txt(p.received?.by) || 'Imported' : null,
            txt(p.received?.comment) || null,
            !!p.state?.hasDifference,
            QC_TAB, p.sourceRow, run.id]);
        const batchId = b.rows[0].id;
        batches++;

        for (const l of p.lines) {
          if (!l.itemId) { skipped++; continue; }
          await c.query(
            `INSERT INTO wh_qc_lines (batch_id, item_id, sent, got, done, short)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (batch_id, item_id) DO UPDATE
               SET sent = wh_qc_lines.sent + EXCLUDED.sent`,
            [batchId, l.itemId, l.sent, l.got, l.done, l.short]);
          lines++;
        }

        for (const rd of p.rounds) {
          const done = rd.status !== 'Waiting';
          const rr = await c.query(
            `INSERT INTO wh_qc_rounds
               (batch_id, round_no, status, note, done_at, done_by_name)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
            [batchId, rd.no, rd.status, rd.note || null,
              done ? new Date() : null,
              done ? (rd.doneBy || 'Imported') : null]);
          rounds++;
          for (const l of rd.lines) {
            const whId = warehouses.get(norm(l.wh));
            if (!l.itemId || !whId) { skipped++; continue; }
            const locId = l.loc
              ? locations.get(`${norm(l.wh)}\u0001${norm(l.loc)}`) ?? null : null;
            await c.query(
              `INSERT INTO wh_qc_round_lines
                 (round_id, item_id, warehouse_id, location_id, planned_qty, actual_qty)
               VALUES ($1,$2,$3,$4,$5,$6)
               ON CONFLICT (round_id, item_id) DO NOTHING`,
              [rr.rows[0].id, l.itemId, whId, locId, l.planned, l.actual]);
            roundLines++;
          }
        }
      });
    } catch (e: any) {
      problems.push({ row: p.sourceRow, reason: 'INSERT_FAILED',
        detail: `${p.serial}: ${e?.message ?? e}` });
    }
  }

  for (const p of problems) {
    await query(
      `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, detail, cells)
       VALUES ($1,$2,$3,$4,$5::jsonb,'[]'::jsonb)
       ON CONFLICT DO NOTHING`,
      [run.id, QC_TAB, p.row, p.reason, JSON.stringify({ detail: p.detail })]);
  }

  console.log('');
  console.log(`  batches     ${batches}`);
  console.log(`  lines       ${lines}`);
  console.log(`  rounds      ${rounds}`);
  console.log(`  round lines ${roundLines}`);
  console.log(`  skipped     ${skipped}  (unresolved item or place)`);
  console.log(`  quarantined ${problems.length}`);

  const derived = await query<any>(
    `SELECT status, count(*)::int n FROM wh_qc_batch_status GROUP BY status ORDER BY status`);
  console.log('\n  derived status:');
  for (const d of derived) console.log(`    ${String(d.status).padEnd(24)} ${d.n}`);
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
