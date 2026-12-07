/**
 * The sheet's approval history, into `wh_approvals_legacy`.
 *
 *   npx tsx src/modules/warehouse/migration/import-legacy-approvals.ts
 *   npx tsx src/modules/warehouse/migration/import-legacy-approvals.ts --apply
 *
 * Reads the staged `App Approvals` tab and records each row as what it is: a
 * thing that happened, with the identities the sheet wrote down.
 *
 * ## What it does not do
 *
 * **It does not touch `wh_approvals`.** The live table keeps its constraints,
 * including `wh_approvals_no_self_decision`, which this history violates —
 * the sheet contains a request approved by the person who raised it. Relaxing
 * a rule about what may happen next in order to describe what already
 * happened would be the wrong trade; the two get different tables.
 *
 * **It does not invent a user.** `requested_by_id` and `decided_by_id` are
 * filled only where the email matches an account that exists now. Null is the
 * honest answer for somebody who has left, and the text identity is kept
 * either way so the row still names a person.
 *
 * **It does not drop a row it cannot parse.** A date in an unexpected format
 * is kept as text with the parsed column left null.
 *
 * Columns are matched by **header name**, so a tab whose columns have moved
 * still imports correctly and one whose columns are genuinely different is
 * reported rather than read into the wrong fields.
 */
import { DateTime } from 'luxon';
import { query, one, closeDb, tx } from '../../../common/db';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';

const TAB = 'App Approvals';
/** Where each value lives, by the header the sheet writes. */
const COLUMNS = {
  request_ref: 'Request ID',
  requested_at_text: 'Requested At (GMT)',
  requested_by_email: 'Requested By (email)',
  requested_by_name: 'Requested By',
  action: 'Action',
  subject_ref: 'Tx ID',
  subject_kind: 'Kind',
  order_or_patch: 'Order # / Patch',
  before_text: 'Before',
  after_text: 'After',
  payload: 'Payload',
  status: 'Status',
  decided_by_email: 'Decided By (email)',
  decided_at_text: 'Decided At (GMT)',
  decision_note: 'Decision Note',
} as const;

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
const txt = (v: unknown) => {
  const s = String(v ?? '').trim();
  return s === '' ? null : s;
};

/** `2026-11-05 13:52:06` and the handful of other shapes a sheet writes. */
function stamp(v: unknown): Date | null {
  const s = txt(v);
  if (!s) return null;
  for (const fmt of ['yyyy-LL-dd HH:mm:ss', 'yyyy-LL-dd HH:mm',
    'dd/LL/yyyy HH:mm:ss', 'LL/dd/yyyy HH:mm:ss']) {
    const d = DateTime.fromFormat(s, fmt, { zone: 'utc' });
    if (d.isValid) return d.toJSDate();
  }
  const iso = DateTime.fromISO(s, { zone: 'utc' });
  return iso.isValid ? iso.toJSDate() : null;
}

function json(v: unknown): string | null {
  const s = txt(v);
  if (!s) return null;
  try { JSON.parse(s); return s; } catch { return null; }
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');

  /* The approval history is migrated like everything else, so this is a
     production step and needs a way through rather than a wall. */
  const target = await assertWriteAllowed(
    apply, confirmsProduction(argv), 'write legacy approvals into');
  const db = target.db;

  console.log('\nLegacy approvals');
  console.log(`  database  ${describeTarget(target)}`);
  console.log(`  mode      ${apply ? 'APPLY' : 'REPORT ONLY — nothing is written'}\n`);

  /* The newest staged copy of the tab. */
  const run = await one<any>(
    `SELECT run_id FROM wh_import_rows WHERE tab = $1
      ORDER BY id DESC LIMIT 1`, [TAB]);
  if (!run) {
    console.log(`  No staged "${TAB}". Run the extractor first.\n`);
    await closeDb();
    return;
  }

  const rows = await query<any>(
    `SELECT source_row, cells FROM wh_import_rows
      WHERE tab = $1 AND run_id = $2 ORDER BY source_row`, [TAB, run.run_id]);
  if (!rows.length) { console.log('  nothing staged\n'); await closeDb(); return; }

  const header = (rows[0].cells as string[]).map(norm);
  const at = (name: string) => header.indexOf(norm(name));
  const missing = Object.values(COLUMNS).filter((h) => at(h) < 0);
  if (missing.length) {
    console.log(`  columns not found, left null: ${missing.join(', ')}`);
  }

  const body = rows.slice(1);
  console.log(`  staged rows (excluding header)  ${body.length}`);

  /* Emails that match an account now. Everything else stays text. */
  const users = new Map<string, string>();
  for (const u of await query<any>(`SELECT id, email FROM core_users`)) {
    if (u.email) users.set(norm(u.email), u.id);
  }
  console.log(`  accounts available to link to   ${users.size}`);

  let selfApproved = 0, linkable = 0, unparsedDates = 0;
  const prepared = body.map((r: any) => {
    const c = r.cells as string[];
    const get = (h: string) => (at(h) >= 0 ? txt(c[at(h)]) : null);

    const reqEmail = get(COLUMNS.requested_by_email);
    const decEmail = get(COLUMNS.decided_by_email);
    const self = !!reqEmail && !!decEmail && norm(reqEmail) === norm(decEmail);
    if (self) selfApproved++;
    if (reqEmail && users.has(norm(reqEmail))) linkable++;

    const reqAtText = get(COLUMNS.requested_at_text);
    const decAtText = get(COLUMNS.decided_at_text);
    const reqAt = stamp(reqAtText);
    const decAt = stamp(decAtText);
    if ((reqAtText && !reqAt) || (decAtText && !decAt)) unparsedDates++;

    return {
      sourceRow: r.source_row,
      request_ref: get(COLUMNS.request_ref),
      requested_by_email: reqEmail,
      requested_by_name: get(COLUMNS.requested_by_name),
      requested_by_id: reqEmail ? users.get(norm(reqEmail)) ?? null : null,
      requested_at_text: reqAtText,
      requested_at: reqAt,
      action: get(COLUMNS.action),
      subject_ref: get(COLUMNS.subject_ref),
      subject_kind: get(COLUMNS.subject_kind),
      order_or_patch: get(COLUMNS.order_or_patch),
      before_text: get(COLUMNS.before_text),
      after_text: get(COLUMNS.after_text),
      payload: at(COLUMNS.payload) >= 0 ? json(c[at(COLUMNS.payload)]) : null,
      status: get(COLUMNS.status),
      decided_by_email: decEmail,
      decided_by_id: decEmail ? users.get(norm(decEmail)) ?? null : null,
      decided_at_text: decAtText,
      decided_at: decAt,
      decision_note: get(COLUMNS.decision_note),
      self_approved: self,
    };
  });

  console.log(`  self-approved                   ${selfApproved}`
    + '   (kept as a fact, not prevented)');
  console.log(`  requesters linkable to an account ${linkable} of ${prepared.length}`);
  if (unparsedDates) console.log(`  timestamps kept as text only    ${unparsedDates}`);

  console.log('\n  rows:');
  for (const p of prepared.slice(0, 10)) {
    console.log(`    ${String(p.sourceRow).padStart(4)}  ${p.action ?? '-'}`
      + `  ${p.requested_by_email ?? '-'} -> ${p.decided_by_email ?? '(undecided)'}`
      + `  ${p.status ?? '-'}` + (p.self_approved ? '   SELF-APPROVED' : ''));
  }
  if (prepared.length > 10) console.log(`    … and ${prepared.length - 10} more`);

  if (!apply) {
    console.log(`\n  Nothing was written. --apply would record ${prepared.length} `
      + 'rows in wh_approvals_legacy. wh_approvals is not touched either way.\n');
    await closeDb();
    return;
  }

  let wrote = 0;
  await tx(async (c) => {
    for (const p of prepared) {
      await c.query(
        `INSERT INTO wh_approvals_legacy
           (request_ref, requested_by_email, requested_by_name, requested_by_id,
            requested_at_text, requested_at, action, subject_ref, subject_kind,
            order_or_patch, before_text, after_text, payload, status,
            decided_by_email, decided_by_id, decided_at_text, decided_at,
            decision_note, self_approved, source_tab, source_row, import_run_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,
                 $17,$18,$19,$20,$21,$22,$23)
         ON CONFLICT (source_tab, source_row, import_run_id) DO NOTHING`,
        [p.request_ref, p.requested_by_email, p.requested_by_name, p.requested_by_id,
          p.requested_at_text, p.requested_at, p.action, p.subject_ref, p.subject_kind,
          p.order_or_patch, p.before_text, p.after_text, p.payload, p.status,
          p.decided_by_email, p.decided_by_id, p.decided_at_text, p.decided_at,
          p.decision_note, p.self_approved, TAB, p.sourceRow, run.run_id]);
      wrote++;
    }
  });

  const live = await one<any>(`SELECT count(*)::int n FROM wh_approvals`);
  console.log(`\n  ${wrote} rows recorded in wh_approvals_legacy.`);
  console.log(`  wh_approvals still holds ${live.n} rows — unchanged.\n`);
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.stack ?? e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
