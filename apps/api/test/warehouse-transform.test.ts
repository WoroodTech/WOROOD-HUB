/**
 * The transform, against a staged fixture built to be awkward.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-transform.test.ts
 *
 * The fixture carries, deliberately, every case §6 Phase 3 says the backfill
 * will meet: a status outside the vocabulary, a roll naming a job order that
 * does not exist, a batch under a missing parent, a duplicate CTN on two open
 * rolls, a date in a format the parser does not know, a legacy `WS####` serial
 * beside a `J.O ###` one, and a lot whose number has to be read out of
 * `WS0350-1`. On the real sheet those arrive together rather than one at a
 * time, and the thing worth proving is that each lands as a decision instead
 * of as a silent omission.
 *
 * **This truncates the rolls tables**, which is what the transform does on
 * every run by design. Against a scratch database that is free; §6a.1 says
 * domain tables are truncated freely until the production backfill.
 */
import { query, one, closeDb } from '../src/common/db';
import { transformRun } from '../src/modules/warehouse/migration/transform';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, a: any, b: any) =>
  check(name, JSON.stringify(a) === JSON.stringify(b),
    `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const section = (t: string) => console.log(`\n${t}`);

const pad = (cells: Record<number, string>, width: number): string[] => {
  const a = new Array(width).fill('');
  for (const [i, v] of Object.entries(cells)) a[Number(i)] = v;
  return a;
};

async function stage(runId: string, tab: string, rows: string[][]) {
  for (let i = 0; i < rows.length; i++) {
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,$2,$3,$4::jsonb)`, [runId, tab, i + 1, JSON.stringify(rows[i])]);
  }
}

const reasons = (qs: Array<{ reason: string }>) =>
  [...new Set(qs.map((q) => q.reason))].sort();

async function main() {
  const runId = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ('test','transform-fixture') RETURNING id`))!.id as string;

  /* ---------------------------------------------------------- fixture -- */
  /* Catalogue: code in A, group in B, the roll's name in C. */
  await stage(runId, 'Rolls Summury', [
    pad({ 0: 'SKU Code', 1: 'SKU Group', 2: 'Roll SKU' }, 4),
    pad({ 0: '74AB01', 1: 'Printed Cotton', 2: 'Seven Seas Roll' }, 4),
    pad({ 0: '88AD10', 1: 'Innercap Bamboo', 2: 'Vanilla Innercap Bamboo Roll' }, 4),
    /* A pivot column with no code in A — not a catalogue row. */
    pad({ 1: 'Plain Bamboo', 2: 'Something Roll' }, 4),
  ]);

  await stage(runId, 'Rolls Settings', [
    pad({ 0: 'Setting', 1: 'Value' }, 4),
    pad({ 0: 'rent', 1: '75000' }, 4),
    pad({ 0: 'unitsPerMeter', 1: '1.43' }, 4),
    pad({ 0: 'sal_2026-10', 1: '12000' }, 4),
    pad({ 0: 'mystery_key', 1: '5' }, 4),
    pad({ 0: 'broken', 1: 'not a number' }, 4),
  ]);

  /* Job orders: one legacy WS serial, one J.O serial, one bad status. */
  await stage(runId, 'Rolls Workshop', [
    pad({ 0: 'Operation Order', 14: 'Status' }, 26),
    pad({ 0: 'WS0125', 1: '2026-01-03', 4: '200', 5: '286', 6: '231', 7: '52',
      14: 'Closed', 18: '283', 25: '0' }, 26),
    pad({ 0: 'J.O 007', 1: '15 Nov 2026', 4: '150', 5: '214', 14: 'At workshop' }, 26),
    /* 'Issued' is a word the portal invented; the sheet never writes it. It
       normalises to 'At workshop', which is the behaviour being preserved. */
    pad({ 0: 'J.O 008', 14: 'Issued' }, 26),
    /* A status that normalises to nothing the vocabulary holds. */
    pad({ 0: 'J.O 009', 14: 'Marinated' }, 26),
  ]);

  await stage(runId, 'Rolls Register', [
    pad({ 0: 'Roll ID', 7: 'Status' }, 16),
    pad({ 0: 'RH0001', 1: '74AB01', 2: 'Seven Seas Roll', 3: '19', 4: '200',
      5: '2025-12-23', 7: 'Closed', 11: 'WS0125', 13: '286' }, 16),
    /* Two open rolls, one carton, same fabric — the duplicate the register
       really contains. */
    pad({ 0: 'R000196', 1: '88AD10', 3: '76', 4: '67.8', 7: 'In stock' }, 16),
    pad({ 0: 'R000197', 1: '88AD10', 3: '76', 4: '67.6', 7: 'In stock' }, 16),
    /* A code the catalogue does not have. */
    pad({ 0: 'R000198', 1: 'NOPE99', 3: '12', 7: 'In stock' }, 16),
    /* A job order that does not exist. */
    pad({ 0: 'R000199', 1: '74AB01', 3: '13', 7: 'At workshop', 11: 'WS9999' }, 16),
    /* The portal's old word for 'In stock'. */
    pad({ 0: 'R000200', 1: '74AB01', 3: '14', 7: 'Received' }, 16),
  ]);

  await stage(runId, 'Rolls Batches', [
    pad({ 0: 'Operation Order', 1: 'Batch', 9: 'Status' }, 20),
    pad({ 0: 'WS0125', 1: '1', 2: '2026-01-06', 4: '283', 5: '231', 6: '52',
      9: 'Received', 10: '2026-01-06', 12: '231', 13: '52', 19: '1' }, 20),
    pad({ 0: 'J.O 007', 1: '1', 9: 'Reported', 4: '100' }, 20),
    pad({ 0: 'WS9999', 1: '1', 9: 'Reported' }, 20),
  ]);

  await stage(runId, 'Rolls Stages', [
    pad({ 0: 'ws' }, 5),
    pad({ 0: 'WS0125', 1: '2026-09-28T08:00:00.000Z', 2: 'Imported', 3: '42',
      4: '2026-09-28T08:00:00.000Z' }, 5),
  ]);

  await stage(runId, 'Rolls Lots', [
    pad({ 0: 'lot', 1: 'ws' }, 16),
    pad({ 0: 'WS0125-1', 1: 'WS0125', 2: '42', 5: '60', 12: 'Quality' }, 16),
    pad({ 0: 'WS0125-2', 1: 'WS0125', 2: '40', 12: 'With warehouse' }, 16),
    /* No number to read out of the label. */
    pad({ 0: 'WS0125', 1: 'WS0125', 12: 'Quality' }, 16),
  ]);

  await stage(runId, 'Rolls Plan Log', [
    pad({ 0: 'At (GMT)', 3: 'Roll ID' }, 8),
    pad({ 0: '2026-11-05 15:43:55', 1: 'a@worood.co', 3: 'R000196',
      4: 'Added to plan', 6: '#1' }, 8),
    pad({ 0: '2026-11-05 15:44:00', 1: 'a@worood.co', 3: 'R0DELETED',
      4: 'Removed' }, 8),
  ]);

  await stage(runId, 'Rolls Events', [
    pad({ 0: 'At (GMT)', 1: 'Action' }, 7),
    pad({ 0: '2026-11-04 12:23:47', 1: 'Import', 2: 'a@worood.co', 5: 'Live import' }, 7),
  ]);

  /* Operations and documents. */
  await stage(runId, 'Return Issues', [
    pad({ 0: 'Logged At (GMT)', 1: 'Issue ID' }, 19),
    /* The pair that only resolves because Return Check is a location of
       WH-05. Under WH-02, where 0052 first put it, this row names a shelf
       the warehouse does not have. */
    pad({ 0: '2026-11-05 14:49:05', 1: 'issue-1', 2: '102026', 3: 'Local',
      4: '6314', 5: 'Vanilla Plain Bamboo, Sira Printed Cotton',
      6: 'Sira Printed Cotton', 7: 'Sira Printed Cotton',
      8: 'WH-05', 9: 'Return Check', 10: 'Finance', 11: 'f@worood.co',
      12: 'https://drive.google.com/file/d/abc/view', 13: 'Resolved',
      14: 'fixed', 15: 'SuperAdmin', 16: '25/11/2026' }, 19),
    /* A warehouse nobody has ever had. */
    pad({ 0: '2026-11-06 09:00:00', 1: 'issue-2', 2: '102027',
      8: 'WH-42', 9: 'Nowhere', 13: 'Open' }, 19),
  ]);

  await stage(runId, 'Patch Log', [
    pad({ 0: 'Patch', 5: 'Times Sent', 8: 'Status' }, 13),
    pad({ 0: '6294', 1: '2026-11-05 10:54:20', 2: '2026-11-05 11:22:31',
      3: 'f@worood.co', 4: 'Finance', 5: '4', 6: '60', 7: '99',
      8: 'Complete', 9: 'Finance', 10: '2026-11-05 11:14:39',
      11: '1', 12: '1' }, 13),
  ]);

  await stage(runId, 'Batch Comments', [
    pad({ 0: 'Patch', 1: 'At (GMT)' }, 5),
    pad({ 0: '6294', 1: '26/11/2026', 2: 'a@worood.co', 3: 'SuperAdmin', 4: 'note' }, 5),
    /* A comment about a patch the log never recorded. */
    pad({ 0: '9999', 1: '26/11/2026', 2: 'a@worood.co', 3: 'SuperAdmin', 4: 'orphan' }, 5),
  ]);

  await stage(runId, 'Documents Register', [
    pad({ 0: 'Serial', 1: 'Document' }, 10),
    pad({ 0: 'W.R 001', 1: 'Handover', 2: 'R000196, R000197', 4: '1246',
      5: 'Finance', 6: '2026-11-05 15:45:57', 7: '0', 8: 'Finance',
      9: '2026-11-05 15:45:57' }, 10),
  ]);

  await stage(runId, 'Print Documents', [
    pad({ 0: 'Serial', 1: 'Type' }, 11),
    /* Same serial number, different kind of paper. Both are real. */
    pad({ 0: 'W.R 001', 1: 'QC', 3: 'W.R 001', 4: '240', 5: '2',
      6: '2026-11-05 15:07:09', 7: 'Finance', 8: '0' }, 11),
    pad({ 0: 'Q.C 001', 1: 'QC', 3: 'Q.C 001', 4: '240', 5: '2',
      6: '2026-11-05 15:07:09', 7: 'Finance', 8: '3' }, 11),
  ]);

  /* ------------------------------------------------------------- run -- */
  const { counts, quarantined } = await transformRun({ id: runId, source: 'test' });

  await section('Everything staged is either loaded or quarantined');
  {
    /* The gate for this step: a row that is in neither place has been lost,
       and losing one quietly is the failure the whole design is built to
       prevent. */
    const tabs: Array<[string, string, number]> = [
      ['Rolls Workshop', 'wh_job_orders', 4],
      ['Rolls Register', 'wh_rolls', 6],
      ['Rolls Batches', 'wh_roll_batches', 3],
      ['Rolls Lots', 'wh_roll_lots', 3],
    ];
    for (const [tab, table, staged] of tabs) {
      const loaded = Number((await one<any>(`SELECT COUNT(*)::int n FROM ${table}`))!.n);
      const parked = quarantined.filter((q) => q.tab === tab && [
        'JOB_NO_STATUS', 'ROLL_NO_STATUS', 'DUPLICATE_KEY', 'CHECK_FAILED',
        'FOREIGN_KEY', 'INSERT_FAILED', 'BATCH_UNKNOWN_JOB_ORDER',
        'BATCH_NO_NUMBER', 'BATCH_NO_STATUS', 'LOT_UNKNOWN_JOB_ORDER',
        'LOT_NO_NUMBER', 'LOT_NO_STATUS',
      ].includes(q.reason)).length;
      eq(`${tab}: ${staged} staged = loaded + quarantined`, loaded + parked, staged);
    }
  }

  await section('Legacy serials are preserved exactly as the papers carry them');
  {
    const serials = (await query<any>(
      `SELECT serial FROM wh_job_orders ORDER BY serial`)).map((r) => r.serial);
    /* Not renumbered, not migrated to the J.O series, not tidied. Somebody in
       the workshop is holding a paper that says WS0125. */
    eq('WS#### and J.O ### stand side by side', serials, ['J.O 007', 'J.O 008', 'WS0125']);
  }

  await section('Statuses are normalised the way the services normalise them');
  {
    const job = await one<any>(`SELECT status FROM wh_job_orders WHERE serial = 'J.O 008'`);
    eq("the portal's 'Issued' becomes the sheet's 'At workshop'", job.status, 'At workshop');

    const roll = await one<any>(`SELECT status FROM wh_rolls WHERE roll_no = 'R000200'`);
    eq("and 'Received' becomes 'In stock'", roll.status, 'In stock');

    const lot = await one<any>(
      `SELECT status FROM wh_roll_lots WHERE lot_no = 2`);
    eq("'With warehouse' becomes 'Warehouse'", lot.status, 'Warehouse');

    /* A word no alias covers is not forced into the nearest one. */
    check('a status outside the vocabulary is quarantined, not coerced',
      quarantined.some((q) => q.tab === 'Rolls Workshop' && q.reason === 'JOB_NO_STATUS')
      || quarantined.some((q) => q.tab === 'Rolls Workshop' && q.reason === 'FOREIGN_KEY'),
      reasons(quarantined.filter((q) => q.tab === 'Rolls Workshop')).join(','));
    const marinated = await one<any>(
      `SELECT COUNT(*)::int n FROM wh_job_orders WHERE serial = 'J.O 009'`);
    eq('and it is not in the domain', marinated.n, 0);
  }

  await section('References that do not resolve are reported, and the row is kept');
  {
    const r199 = await one<any>(
      `SELECT job_order_id FROM wh_rolls WHERE roll_no = 'R000199'`);
    check('a roll naming a missing job order is still imported', !!r199);
    check('with the reference left null rather than invented',
      r199.job_order_id === null);
    check('and the problem recorded',
      quarantined.some((q) => q.reason === 'ROLL_UNKNOWN_JOB_ORDER'));

    const r198 = await one<any>(
      `SELECT catalogue_id, legacy_code FROM wh_rolls WHERE roll_no = 'R000198'`);
    check('a roll with an unknown fabric code is still imported', !!r198);
    eq('keeping the code it actually had', r198.legacy_code, 'NOPE99');
    check('and the problem recorded',
      quarantined.some((q) => q.reason === 'ROLL_UNKNOWN_CATALOGUE_CODE'));

    /* A batch has nowhere to live without its job order — unlike a roll, it is
       meaningless on its own — so it is quarantined whole. */
    check('a batch under a missing job order is quarantined',
      quarantined.some((q) => q.reason === 'BATCH_UNKNOWN_JOB_ORDER'));

    const pl = await query<any>(
      `SELECT roll_id, legacy_roll FROM wh_roll_plan_log`);
    eq('both plan log entries are kept', pl.length, 2);
    const gone = pl.find((r) => r.legacy_roll === 'R0DELETED');
    const kept = pl.find((r) => r.legacy_roll === 'R000196');
    check('the one whose roll is gone keeps what it said',
      !!gone && gone.roll_id === null);
    check('and the one that resolves is linked', !!kept && !!kept.roll_id);
  }

  await section('The duplicate carton the register really contains');
  {
    const open = (await query<any>(
      `SELECT roll_no FROM wh_rolls WHERE ctn = '76' ORDER BY roll_no`))
      .map((r) => r.roll_no);
    /*
     * Both, since 0075 narrowed `wh_rolls_open_ctn_idx` to app-issued rolls.
     *
     * The index is `receive()`'s rule lifted into the schema: two people
     * receiving at once cannot both open carton 76 of the same fabric. It
     * is a rule about what staff may enter now, and it was never a fact
     * about what the warehouse did in 2026. The Real workbook contradicts
     * it once, at row 649 of `Rolls Inventory`, and both of those cartons
     * physically hold metres today. Enforcing the rule over history
     * quarantined a roll that exists.
     */
    eq('both cartons of the same number are imported, neither lost',
      open, ['R000196', 'R000197']);
    check('and neither is quarantined, because neither was refused',
      !quarantined.some((q) => q.reason === 'DUPLICATE_KEY'),
      JSON.stringify(quarantined.filter((q) => q.reason === 'DUPLICATE_KEY')));

    /*
     * The rule itself, still in force where it was meant to be. Without
     * this the narrowing above would be indistinguishable from dropping the
     * index altogether.
     */
    const cat = await one<any>(
      `SELECT catalogue_id FROM wh_rolls WHERE roll_no = 'R000196'`);
    await query(
      `INSERT INTO wh_rolls (roll_no, catalogue_id, ctn, metres, status)
       VALUES ('RH9001', $1, '76', 10, 'In stock')`, [cat.catalogue_id]);
    let refused = false;
    try {
      await query(
        `INSERT INTO wh_rolls (roll_no, catalogue_id, ctn, metres, status)
         VALUES ('RH9002', $1, '76', 10, 'In stock')`, [cat.catalogue_id]);
    } catch { refused = true; }
    check('a second OPEN carton 76 entered by the application is still refused',
      refused);
    await query(`DELETE FROM wh_rolls WHERE roll_no IN ('RH9001','RH9002')`);
  }

  await section('Lot numbers are read out of the label');
  {
    const lots = (await query<any>(
      `SELECT lot_no FROM wh_roll_lots ORDER BY lot_no`)).map((r) => r.lot_no);
    /* `WS0125-1` is job order WS0125, lot 1 — the parent is already resolved
       by its own column, so only the suffix is wanted. */
    eq('WS0125-1 and WS0125-2 become lots 1 and 2', lots, [1, 2]);
    check('a label with no number is quarantined',
      quarantined.some((q) => q.reason === 'LOT_NO_NUMBER'));
  }

  await section('Dates, and the ones that cannot be read');
  {
    /* Formatted in SQL rather than by the driver: a `date` arrives as a JS
       Date at local midnight, and reading it back through the local timezone
       is how a migration quietly moves every date by a day. */
    const ws = await one<any>(
      `SELECT to_char(issued_on,'YYYY-MM-DD') d FROM wh_job_orders WHERE serial='WS0125'`);
    eq('an ISO date is read', ws.d, '2026-01-03');
    const jo = await one<any>(
      `SELECT to_char(issued_on,'YYYY-MM-DD') d FROM wh_job_orders WHERE serial='J.O 007'`);
    /* `15 Nov 2026` is a shape the sheet really writes and parseLedgerDate
       really accepts — the same parser the module uses, so a row that counts
       there counts here. */
    eq('and so is a text date the sheet writes', jo.d, '2026-11-15');
    const st = await one<any>(`SELECT cut_metres, cut_started_at FROM wh_roll_stages`);
    eq('stage metres survive as a number', Number(st.cut_metres), 42);
    check('and its timestamp is read', !!st.cut_started_at);
  }

  await section('Settings are split into constants and money');
  {
    const s = await one<any>(`SELECT value FROM wh_settings WHERE key='unitsPerMeter'`);
    eq('a planning constant is a setting', Number(s.value), 1.43);
    const rent = await one<any>(`SELECT value FROM wh_costs WHERE key='rent'`);
    eq('rent is money', Number(rent.value), 75000);
    const sal = await one<any>(`SELECT value FROM wh_costs WHERE key='sal_2026-10'`);
    eq('and so is a monthly salary line', Number(sal.value), 12000);
    check('a key neither list knows is reported',
      quarantined.some((q) => q.reason === 'SETTING_UNKNOWN_KEY'));
    check('a value that is not a number is reported',
      quarantined.some((q) => q.reason === 'SETTING_NOT_NUMERIC'));
    const broken = await one<any>(
      `SELECT COUNT(*)::int n FROM wh_settings WHERE key='broken'`);
    eq('and not stored as zero', broken.n, 0);
  }

  await section('The catalogue takes the roll name, not the group');
  {
    const c = await one<any>(`SELECT name, group_name FROM wh_roll_catalogue WHERE code='74AB01'`);
    /* Column C. The Sheets service read column B, which in the live
       workbook is the SKU Group, so every entry came back named for its
       family and the picker offered 156 rolls with four names between
       them. Checked against the register, whose Roll Name matches column C
       and never column B: of the rows holding both a code and a name, 458
       matched C exactly and none matched B. `wh_roll_catalogue.name` is
       what the picker reads now, and this is where that is held. */
    eq('the name is the Roll SKU', c.name, 'Seven Seas Roll');
    eq('and the group is kept beside it', c.group_name, 'Printed Cotton');
    const n = await one<any>(`SELECT COUNT(*)::int n FROM wh_roll_catalogue`);
    eq('a pivot column with no code is not a catalogue entry', n.n, 2);
  }

  await section('Return issues resolve to a real shelf, or say they cannot');
  {
    const ok = await one<any>(
      `SELECT w.code wh, l.name loc, ri.status, ri.shipped, ri.legacy_attachment_url url
         FROM wh_return_issues ri
         JOIN wh_warehouses w ON w.id = ri.warehouse_id
         JOIN wh_locations l ON l.id = ri.location_id
        WHERE ri.reference = 'issue-1'`);
    /* The 0052 seed first put Return Check under WH-02. This join is what
       that mistake would have broken, and it is the reason the seed is
       checked against the code rather than read over. */
    check('WH-05 / Return Check resolves to both rows', !!ok);
    eq('the warehouse', ok?.wh, 'WH-05');
    eq('the location', ok?.loc, 'Return Check');
    /* The three columns the architecture sketched as counts are lists of
       item names in the live tab, and are kept as written. */
    eq('shipped items are kept as the names they are',
      ok?.shipped, 'Vanilla Plain Bamboo, Sira Printed Cotton');
    check('the Drive link is preserved rather than discarded',
      String(ok?.url).startsWith('https://drive.google.com/'));

    const bad = await one<any>(
      `SELECT warehouse_id, location_id, legacy_warehouse
         FROM wh_return_issues WHERE reference = 'issue-2'`);
    check('a return naming a warehouse that does not exist is still imported', !!bad);
    check('with the reference null rather than invented',
      bad.warehouse_id === null && bad.location_id === null);
    eq('keeping what it said', bad.legacy_warehouse, 'WH-42');
    check('and the problem recorded',
      quarantined.some((q) => q.reason === 'RETURN_UNKNOWN_WAREHOUSE'));
  }

  await section('Patches, and the conversation on them');
  {
    const p = await one<any>(`SELECT id, times_sent, units FROM wh_patches WHERE patch_no='6294'`);
    eq('the patch is loaded with its reprint count', Number(p.times_sent), 4);
    eq('and its units', Number(p.units), 99);

    const linked = await one<any>(
      `SELECT patch_id FROM wh_patch_comments WHERE body = 'note'`);
    check('a comment is linked to its patch', linked.patch_id === p.id);

    const orphan = await one<any>(
      `SELECT patch_id, legacy_patch FROM wh_patch_comments WHERE body = 'orphan'`);
    /* Somebody's words about a real patch. Dropping them to satisfy a
       foreign key would be the migration deciding the conversation did not
       happen. */
    check('a comment on an unrecorded patch is kept', !!orphan);
    check('unlinked but not lost',
      orphan.patch_id === null && orphan.legacy_patch === '9999');
    check('and reported', quarantined.some((q) => q.reason === 'COMMENT_UNKNOWN_PATCH'));
  }

  await section('Both document tabs land in one table');
  {
    const n = await one<any>(`SELECT COUNT(*)::int n FROM wh_documents`);
    eq('three papers from two tabs', n.n, 3);

    const tabs = (await query<any>(
      `SELECT DISTINCT source_tab FROM wh_documents ORDER BY 1`)).map((r) => r.source_tab);
    eq('each remembers which tab it came from', tabs,
      ['Documents Register', 'Print Documents']);

    /* One serial, two kinds of paper: a handover W.R 001 and a quality note
       that happens to share the number. The unique key is the pair, so both
       survive -- and two handovers numbered W.R 001 would not. */
    const wr = await query<any>(
      `SELECT document_kind FROM wh_documents WHERE serial='W.R 001' ORDER BY document_kind`);
    eq('the same serial can be two different papers',
      wr.map((r) => r.document_kind), ['Handover', 'QC']);

    const qc = await one<any>(
      `SELECT times_printed FROM wh_documents WHERE serial='Q.C 001'`);
    /* A quality note printed three times is three pieces of paper that all
       look official. */
    eq('the reprint count survives', Number(qc.times_printed), 3);
  }

  await section('Running it again gives the same database');
  {
    const before = await one<any>(
      `SELECT (SELECT COUNT(*) FROM wh_rolls) r, (SELECT COUNT(*) FROM wh_job_orders) j,
              (SELECT COUNT(*) FROM wh_roll_batches) b, (SELECT COUNT(*) FROM wh_roll_lots) l`);
    const again = await transformRun({ id: runId, source: 'test' });
    const after = await one<any>(
      `SELECT (SELECT COUNT(*) FROM wh_rolls) r, (SELECT COUNT(*) FROM wh_job_orders) j,
              (SELECT COUNT(*) FROM wh_roll_batches) b, (SELECT COUNT(*) FROM wh_roll_lots) l`);
    /* Rebuilt from staging rather than merged into, so the result does not
       depend on how many times a rehearsal has run. */
    eq('a second transform of the same extract changes nothing', after, before);
    eq('and reports the same counts', again.counts, counts);
  }

  await section('The status backstop is real, not decorative');
  {
    let refused = false;
    try {
      await query(
        `INSERT INTO wh_job_orders (serial, status) VALUES ('J.O 999','Reported')`);
    } catch (e: any) { refused = e.code === '23503'; }
    /* 'Reported' is a batch word. A job order has never held it, and the
       database now says so rather than a filter quietly matching nothing. */
    check('a job order cannot be given a batch status', refused);

    let ok = true;
    try {
      await query(
        `INSERT INTO wh_job_orders (serial, status) VALUES ('J.O 998','Delivered')`);
    } catch { ok = false; }
    check('a status the vocabulary holds is accepted', ok);
    await query(`DELETE FROM wh_job_orders WHERE serial = 'J.O 998'`);
  }

  await section("The transform clears its own quarantine rows and nobody else's");
  {
    /*
     * The bug this is here for.
     *
     * The reset used to be "delete every quarantine row of this run except
     * HEADER_SHAPE and NO_PROBE_VALUE" — a denylist of reasons. That was
     * correct while the transform was the only step parking rows. It stopped
     * being correct when `backfill-ledger` started parking the ledger rows it
     * skips: the ledger runs first, the transform ran past and deleted all
     * 147 of them, and the reconciliation gate then reported "0 undecided"
     * because the rows it would have counted no longer existed.
     *
     * An accounting check that passes by losing the evidence is worse than
     * one that fails, so this asserts the scope directly.
     */
    await query(
      `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, detail, cells)
       VALUES ($1,'Scarves Inventory',99001,'NO_WAREHOUSE','{}'::jsonb,'[]'::jsonb),
              ($1,'Scarves Inventory',99002,'NO_ITEM_NAME','{}'::jsonb,'[]'::jsonb)`,
      [runId]);
    const mineBefore = (await one<any>(
      `SELECT COUNT(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = 'Rolls Inventory'`, [runId]))!.n;

    await transformRun({ id: runId, source: 'test' });

    const theirs = (await one<any>(
      `SELECT COUNT(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = 'Scarves Inventory'
          AND reason IN ('NO_WAREHOUSE','NO_ITEM_NAME')`, [runId]))!.n;
    eq('a ledger row parked by another step survives the transform', theirs, 2);

    const mineAfter = (await one<any>(
      `SELECT COUNT(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND tab = 'Rolls Inventory'`, [runId]))!.n;
    /* And the reset still works: its own rows are rebuilt, not accumulated. */
    eq('and the transform still rebuilds its own', mineAfter, mineBefore);

    await query(
      `DELETE FROM wh_import_quarantine WHERE run_id = $1 AND source_row IN (99001,99002)`,
      [runId]);
  }

  /* ---------------------------------------------------------- tidy -- */
  await query(`DELETE FROM wh_import_runs WHERE id = $1`, [runId]);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
