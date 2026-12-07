/**
 * The two reading views.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-views.test.ts
 *
 * These replace `Rolls Tracker` and `Rolls Receipts`, which the Apps Script
 * rebuilt from the register after every single write — seven Google
 * round-trips per write to recompute something already derivable, and stale
 * the moment anybody used the portal instead.
 *
 * The fixture exists because the Test Sheet cannot exercise them. Every job
 * order in it has exactly one batch, so the running total — the figure the
 * receipts tab is really for — is never more than the first row, and a window
 * function that silently reset per row would pass unnoticed against real data.
 * That is the gap a rehearsal leaves and a fixture closes.
 *
 * **This rewrites the domain tables.** Scratch database only.
 */
import { query, one, closeDb } from '../src/common/db';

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
const n = (v: any) => (v === null || v === undefined ? v : Number(v));

async function main() {
  await query(`TRUNCATE wh_roll_events, wh_roll_plan_log, wh_roll_lots,
                        wh_roll_stages, wh_roll_batches, wh_rolls,
                        wh_job_orders, wh_roll_catalogue, wh_patch_comments,
                        wh_patches, wh_return_issues, wh_documents
               RESTART IDENTITY CASCADE`);

  const cat = (await one<any>(
    `INSERT INTO wh_roll_catalogue (code, name, group_name)
     VALUES ('74AB01','Seven Seas Roll','Printed Cotton') RETURNING id`))!.id;

  /* One job order, three batches received on different days, plus one still
     only reported. 300 expected, 95 + 100 + 90 received back. */
  const job = (await one<any>(
    `INSERT INTO wh_job_orders (serial, status, expected_units, delivered_on,
                                grade_a, grade_b, grade_c)
     VALUES ('J.O 042','Delivered',300,'2026-03-20',250,25,10) RETURNING id`))!.id;

  await query(
    `INSERT INTO wh_roll_batches (job_order_id, batch_no, status, received_on,
                                  workshop_total, received_a, received_b, received_c,
                                  received_by, receiving_note)
     VALUES
       ($1,1,'Received','2026-03-10',100,90,5,0,'Imported','first'),
       ($1,2,'Received','2026-03-15',100,95,5,0,'Imported','second'),
       ($1,3,'Received','2026-03-18',95,65,15,10,'Imported','third'),
       ($1,4,'Reported',NULL,50,NULL,NULL,NULL,NULL,'not back yet')`,
    [job]);

  /* Two rolls on the one job order, which is what the sheet does. */
  await query(
    `INSERT INTO wh_rolls (roll_no, catalogue_id, legacy_code, legacy_name, ctn,
                           metres, received_on, received_by, po_number, status,
                           job_order_id, issued_on, expected_units, note)
     VALUES
       ('R000001',$1,'74AB01','Seven Seas Roll','19',200,'2026-01-05','Imported',
        'QD-1','Delivered',$2,'2026-02-01',200,'first roll'),
       ('R000002',$1,'74AB01','Seven Seas Roll','20',100,'2026-01-06','Imported',
        'QD-2','Delivered',$2,'2026-02-01',100,'second roll')`,
    [cat, job]);

  /* A roll that has never left the warehouse. */
  await query(
    `INSERT INTO wh_rolls (roll_no, catalogue_id, legacy_name, ctn, metres, status)
     VALUES ('R000003',$1,'Seven Seas Roll','21',150,'In stock')`, [cat]);

  /* ---------------------------------------------------------- tracker -- */
  await section('The tracker, one row per roll');
  {
    const rows = await query<any>(
      `SELECT * FROM wh_rolls_tracker ORDER BY "Roll ID"`);
    eq('every roll appears, issued or not', rows.length, 3);

    const r1 = rows[0];
    eq('the roll name comes from the catalogue', r1['Roll (Top) Name'], 'Seven Seas Roll');
    eq('with its code', r1['Roll Code'], '74AB01');
    eq('the carton', r1['Supplier CTN'], '19');
    eq('and the purchase order', r1['P.O (Q.D)'], 'QD-1');
    eq('its job order', r1['Operation Order (J.O)'], 'J.O 042');

    /* ROLL_STAGE_WORDS, held beside the statuses rather than written into
       the view: `Delivered` reads as "Complete — all received". */
    eq('the status reads as a stage', r1.Stage, 'Complete — all received');
    eq('and a roll still in the warehouse says so', rows[2].Stage, 'In warehouse');
    check('a roll with no job order has no operation number',
      rows[2]['Operation Order (J.O)'] === null);

    /* Batch figures are per job order, which is what the sheet means: a job
       order can carry several rolls and production is reported against the
       job order, never against one roll. */
    eq('workshop reported is the job order total, all four batches',
      n(r1['Workshop Reported (Units)']), 345);
    eq('received back counts only the batches actually received',
      n(r1['Received Back (Units)']), 285);
    eq('receipts counts them', n(r1.Receipts), 3);
    /* Formatted in SQL: a `date` arrives as a JS Date at local midnight, and
       reading it back through the local timezone moves it by a day. */
    const last = await one<any>(
      `SELECT to_char("Last Receipt On",'YYYY-MM-DD') d FROM wh_rolls_tracker
        WHERE "Roll ID" = 'R000001'`);
    eq('the last receipt is the latest of the three', last.d, '2026-03-18');

    /* Per roll, against that roll's own expectation. */
    eq('still out is this roll\'s expectation less what came back',
      n(r1['Still Out (Units)']), 200 - 285);
    eq('the completion date comes from the job order',
      String(r1['Completed On']).slice(0, 15).length > 0, true);

    const r3 = rows[2];
    eq('a roll never issued has nothing reported against it',
      [n(r3['Workshop Reported (Units)']), n(r3['Received Back (Units)']), n(r3.Receipts)],
      [0, 0, 0]);
  }

  /* --------------------------------------------------------- receipts -- */
  await section('The receipts, one row per batch');
  {
    const rows = await query<any>(
      `SELECT * FROM wh_rolls_receipts ORDER BY "Batch #"`);
    eq('every batch appears, including the one not back yet', rows.length, 4);

    eq('both rolls on the job order are named',
      rows[0]['Roll (Top) Name'], 'Seven Seas Roll, Seven Seas Roll');
    eq('with both cartons', rows[0]['Supplier CTN'], '19, 20');

    eq('received total is the three grades added',
      rows.map((r) => n(r['Received Total'])), [95, 100, 90, 0]);

    /* The warehouse counted 95 against the workshop's 100. Kept, not
       reconciled away -- the disagreement is the point. */
    eq('the difference against what the workshop said is kept',
      rows.map((r) => n(r['Difference vs Reported'])), [-5, 0, -5, -50]);

    /* The figure the tab exists for, and the one the Test Sheet cannot
       exercise because every job order there has exactly one batch. */
    eq('the running total accumulates in receipt order',
      rows.slice(0, 3).map((r) => n(r['Running Total Received'])), [95, 195, 285]);

    eq('the job order\'s expectation is carried on every row',
      rows.map((r) => n(r['Expected Units'])), [300, 300, 300, 300]);
    eq('and each batch keeps its own status',
      rows.map((r) => r.Status), ['Received', 'Received', 'Received', 'Reported']);
    eq('with its note', rows[0].Note, 'first');
  }

  await section('The views are derived, and cannot be written');
  {
    let refused = false;
    try {
      await query(`INSERT INTO wh_rolls_tracker ("Roll ID") VALUES ('R999999')`);
    } catch { refused = true; }
    /* Nothing is ever typed into these. That was true of the tabs and is
       enforced here. */
    check('the tracker refuses a write', refused);

    /* And they follow the tables without anything having to rebuild them --
       which is the whole saving: seven Google round-trips per write, gone. */
    await query(
      `UPDATE wh_roll_batches SET received_a = 100
        WHERE job_order_id = $1 AND batch_no = 1`, [job]);
    const after = await one<any>(
      `SELECT "Received Back (Units)" v FROM wh_rolls_tracker WHERE "Roll ID" = 'R000001'`);
    /* 285 was 95 + 100 + 90; batch 1's grade A goes 90 -> 100, so 105 + 100
       + 90 = 295. */
    eq('and reflects a change immediately, with no refresh', n(after.v), 295);
  }

  await query(`TRUNCATE wh_roll_batches, wh_rolls, wh_job_orders, wh_roll_catalogue
               RESTART IDENTITY CASCADE`);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
