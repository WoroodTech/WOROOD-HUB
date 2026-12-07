/**
 * Quality, normalised — and the corruption it exists to prevent.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-qc.test.ts
 *
 * §2.5 is specific about why this table set matters:
 *
 *   *"the whole quality cycle is read-modify-write on a JSON blob. That is the
 *   one place in this domain where concurrent writes genuinely corrupt data
 *   today — two people confirming rounds on the same batch, last write wins,
 *   the other's count gone."*
 *
 * So the first thing proven here is that the same two writers no longer lose
 * each other's work, and the second is that the status cannot disagree with
 * the numbers it describes, because it is not stored anywhere.
 *
 * **This rewrites the QC tables.** Scratch database only.
 */
import { query, one, closeDb } from '../src/common/db';
import { normaliseQcRoundStatus } from '../src/modules/warehouse/sheets/tabs';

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
async function refuses(name: string, fn: () => Promise<any>, mentions?: RegExp) {
  try { await fn(); check(name, false, 'it was allowed'); }
  catch (e: any) {
    const m = String(e?.message ?? e);
    check(name, !mentions || mentions.test(m), mentions ? `message was "${m}"` : '');
  }
}

const statusOf = async (serial: string) =>
  (await one<any>(
    `SELECT status FROM wh_qc_batch_status WHERE serial = $1`, [serial]))!.status;

async function main() {
  await query(`TRUNCATE wh_qc_round_lines, wh_qc_rounds, wh_qc_lines,
                        wh_qc_batches CASCADE`);

  /* Two items and a place, built here so the suite does not depend on any
     catalogue this database happens to hold. */
  await query(`DELETE FROM cat_items WHERE sku IN ('WLS-910001','WLS-910002')`);
  await query(`DELETE FROM cat_sku_counters WHERE sku_code='910'`);
  await query(`DELETE FROM cat_categories WHERE sku_code='910'`);
  await query(`DELETE FROM cat_materials WHERE name='QcProbe'`);
  await query(`INSERT INTO cat_materials (code,name) VALUES (8,'QcProbe')`);
  const cat = (await one<any>(
    `INSERT INTO cat_categories (material_id,name,sku_code)
     SELECT id,'Probe','910' FROM cat_materials WHERE name='QcProbe'
     RETURNING id`))!.id;
  const mk = async (sku: string, name: string) => (await one<any>(
    `INSERT INTO cat_items (name,material_id,category_id,sku)
     SELECT $2, material_id, id, $1 FROM cat_categories WHERE id=$3
     RETURNING id`, [sku, name, cat]))!.id;
  const itemA = await mk('WLS-910001', 'QC Probe A');
  const itemB = await mk('WLS-910002', 'QC Probe B');
  const wh = (await one<any>(`SELECT id FROM wh_warehouses WHERE code='WH-02'`))!.id;
  const loc = (await one<any>(
    `SELECT id FROM wh_locations WHERE warehouse_id=$1 LIMIT 1`, [wh]))!.id;
  const otherWh = (await one<any>(`SELECT id FROM wh_warehouses WHERE code='WH-04'`))!.id;

  const batch = async (serial: string, cycle: 'Q' | 'W', received = true) =>
    (await one<any>(
      `INSERT INTO wh_qc_batches (serial, cycle, received_at, received_by_name)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [serial, cycle, received ? new Date() : null,
        received ? 'Tester' : null]))!.id;

  /* --------------------------------------------- the derived status --- */
  await section('The status is computed, never stored');
  {
    const b = await batch('Q.C 900', 'Q', false);
    eq('nothing received yet reads New', await statusOf('Q.C 900'), 'New');

    await query(
      `UPDATE wh_qc_batches SET received_at = now(), received_by_name = 'Tester'
        WHERE id = $1`, [b]);
    await query(
      `INSERT INTO wh_qc_lines (batch_id,item_id,sent,got) VALUES ($1,$2,100,100)`,
      [b, itemA]);
    eq('counted and nothing handed back reads With quality',
      await statusOf('Q.C 900'), 'With quality');

    const r = (await one<any>(
      `INSERT INTO wh_qc_rounds (batch_id, round_no) VALUES ($1,1) RETURNING id`,
      [b]))!.id;
    eq('an open hand-back reads Waiting for warehouse',
      await statusOf('Q.C 900'), 'Waiting for warehouse');

    await query(
      `UPDATE wh_qc_rounds SET status='Confirmed', done_at=now(), done_by_name='T'
        WHERE id=$1`, [r]);
    await query(`UPDATE wh_qc_lines SET done = 100 WHERE batch_id=$1`, [b]);
    eq('everything accounted for reads Complete',
      await statusOf('Q.C 900'), 'Complete');

    await query(`UPDATE wh_qc_batches SET status='Cancelled' WHERE id=$1`, [b]);
    eq('and Cancelled overrides all of it', await statusOf('Q.C 900'), 'Cancelled');

    /* The point of deriving it: there is no column to set wrongly. */
    const cols = await query<any>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name='wh_qc_batches' AND column_name='derived_status'`);
    eq('no stored derived status exists to drift', cols.length, 0);
  }

  await section('Shortages count as accounted for, not as outstanding');
  {
    const b = await batch('Q.C 901', 'Q');
    await query(
      `INSERT INTO wh_qc_lines (batch_id,item_id,sent,got,done,short)
       VALUES ($1,$2,50,50,30,20)`, [b, itemA]);
    eq('30 handed back and 20 written off leaves nothing',
      await statusOf('Q.C 901'), 'Complete');

    const s = await one<any>(
      `SELECT outstanding, total_short FROM wh_qc_batch_status WHERE serial='Q.C 901'`);
    eq('and the figures say so', [Number(s.outstanding), Number(s.total_short)], [0, 20]);
  }

  await section('Not yet counted is not the same as counted zero');
  {
    const b = await batch('Q.C 902', 'Q');
    await query(
      `INSERT INTO wh_qc_lines (batch_id,item_id,sent,got) VALUES ($1,$2,40,NULL)`,
      [b, itemA]);
    const s = await one<any>(
      `SELECT total_got, outstanding FROM wh_qc_batch_status WHERE serial='Q.C 902'`);
    eq('an uncounted line contributes no total', s.total_got, null);
    eq('and nothing outstanding', Number(s.outstanding), 0);
    /* The JSON blob could not tell these apart; this is why `got` is
       nullable rather than defaulting to 0. */
    await query(`UPDATE wh_qc_lines SET got = 0 WHERE batch_id = $1`, [b]);
    const z = await one<any>(
      `SELECT total_got FROM wh_qc_batch_status WHERE serial='Q.C 902'`);
    eq('counted zero is a different answer', Number(z.total_got), 0);
  }

  /* ------------------------------------------------ the corruption ---- */
  await section('Two people confirming rounds no longer lose each other');
  {
    const b = await batch('Q.C 903', 'Q');
    await query(
      `INSERT INTO wh_qc_lines (batch_id,item_id,sent,got) VALUES ($1,$2,60,60)`,
      [b, itemA]);

    /* The blob version: both read, both edit, the later write wins and the
       earlier round vanishes. Rows cannot do that — these are two inserts
       into two rows, started together. */
    await Promise.all([
      query(`INSERT INTO wh_qc_rounds (batch_id, round_no, status, done_at,
               done_by_name) VALUES ($1,1,'Confirmed',now(),'A')`, [b]),
      query(`INSERT INTO wh_qc_rounds (batch_id, round_no, status, done_at,
               done_by_name) VALUES ($1,2,'Confirmed',now(),'B')`, [b]),
    ]);
    const rounds = await query<any>(
      `SELECT round_no, done_by_name FROM wh_qc_rounds WHERE batch_id=$1
        ORDER BY round_no`, [b]);
    eq('both rounds survive', rounds.map((r) => r.round_no), [1, 2]);
    eq('each keeping who did it', rounds.map((r) => r.done_by_name), ['A', 'B']);

    /* And two people confirming the SAME round collide instead of one
       silently overwriting the other. */
    await refuses('confirming the same round twice is refused',
      () => query(`INSERT INTO wh_qc_rounds (batch_id, round_no) VALUES ($1,1)`, [b]),
      /duplicate key|unique/i);
  }

  /* ------------------------------------------------ what it refuses --- */
  await section('What the schema refuses');
  {
    const b = await batch('Q.C 904', 'Q');
    await refuses('an unknown cycle',
      () => query(`INSERT INTO wh_qc_batches (serial,cycle) VALUES ('X.X 1','Z')`));
    await refuses('a batch status outside the stored vocabulary',
      () => query(`UPDATE wh_qc_batches SET status='Halfway' WHERE id=$1`, [b]));
    await refuses('a round status outside its vocabulary',
      () => query(
        `INSERT INTO wh_qc_rounds (batch_id,round_no,status) VALUES ($1,9,'done')`,
        [b]));
    await refuses('a waiting round that claims to be finished',
      () => query(
        `INSERT INTO wh_qc_rounds (batch_id,round_no,status,done_at)
         VALUES ($1,8,'Waiting',now())`, [b]));
    await refuses('the same item twice in one batch', async () => {
      await query(`INSERT INTO wh_qc_lines (batch_id,item_id,sent) VALUES ($1,$2,1)`,
        [b, itemA]);
      await query(`INSERT INTO wh_qc_lines (batch_id,item_id,sent) VALUES ($1,$2,1)`,
        [b, itemA]);
    });
    await refuses('a negative quantity',
      () => query(`INSERT INTO wh_qc_lines (batch_id,item_id,sent) VALUES ($1,$2,-5)`,
        [b, itemB]));

    const r = (await one<any>(
      `INSERT INTO wh_qc_rounds (batch_id,round_no) VALUES ($1,7) RETURNING id`,
      [b]))!.id;
    await refuses('a hand-back to a location of another warehouse',
      () => query(
        `INSERT INTO wh_qc_round_lines
           (round_id,item_id,warehouse_id,location_id,planned_qty)
         VALUES ($1,$2,$3,$4,1)`, [r, itemA, otherWh, loc]));
  }

  await section('Deleting a batch takes its lines and rounds with it');
  {
    const b = await batch('Q.C 905', 'Q');
    await query(`INSERT INTO wh_qc_lines (batch_id,item_id,sent) VALUES ($1,$2,5)`,
      [b, itemA]);
    const r = (await one<any>(
      `INSERT INTO wh_qc_rounds (batch_id,round_no) VALUES ($1,1) RETURNING id`,
      [b]))!.id;
    await query(
      `INSERT INTO wh_qc_round_lines (round_id,item_id,warehouse_id,planned_qty)
       VALUES ($1,$2,$3,5)`, [r, itemA, wh]);
    await query(`DELETE FROM wh_qc_batches WHERE id=$1`, [b]);
    const left = await one<any>(
      `SELECT (SELECT count(*) FROM wh_qc_lines WHERE batch_id=$1)
            + (SELECT count(*) FROM wh_qc_rounds WHERE batch_id=$1) AS n`, [b]);
    eq('nothing is orphaned', Number(left.n), 0);
  }

  await section('The round statuses the live blob actually uses are understood');
  {
    /* Read off the workbook, not off the service: the stored JSON says
       "done" on rounds the Apps Script wrote, and the first transform run
       rejected every one of them for exactly that reason. */
    eq('"done" is Confirmed', normaliseQcRoundStatus('done'), 'Confirmed');
    eq('and so is "Confirmed"', normaliseQcRoundStatus('Confirmed'), 'Confirmed');
    eq('"waiting" is Waiting', normaliseQcRoundStatus('waiting'), 'Waiting');
    eq('empty defaults to Waiting', normaliseQcRoundStatus(''), 'Waiting');
    eq('"recalled" is Recalled', normaliseQcRoundStatus('recalled'), 'Recalled');
    /* An unknown word is returned unchanged so the caller refuses it rather
       than guessing. */
    eq('an unknown word is not guessed at',
      normaliseQcRoundStatus('halfway'), 'halfway');
  }

  await query(`TRUNCATE wh_qc_round_lines, wh_qc_rounds, wh_qc_lines,
                        wh_qc_batches CASCADE`);
  await query(`DELETE FROM cat_items WHERE sku IN ('WLS-910001','WLS-910002')`);
  await query(`DELETE FROM cat_sku_counters WHERE sku_code='910'`);
  await query(`DELETE FROM cat_categories WHERE sku_code='910'`);
  await query(`DELETE FROM cat_materials WHERE name='QcProbe'`);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
