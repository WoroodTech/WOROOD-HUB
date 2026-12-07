/**
 * Serial counters: carrying on from the last number issued.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-serials.test.ts
 *
 * These numbers are read off printed paper, which is what makes this worth its
 * own suite. A wrong counter does not corrupt a row; it issues a number that
 * is already on a label or a signed handover, and afterwards the two cannot be
 * told apart. The three properties below are the ones that prevent that, and
 * each has a specific way of going wrong:
 *
 *   - the J.O series must not see the WS series   (off by four hundred)
 *   - padding must come from the data             (R233 instead of R000233)
 *   - a counter must never be lowered             (every number re-issued)
 *
 * The last one is the one a test earns its place on. Nothing in a normal run
 * would lower a counter, so it would never be noticed until a rehearsal was
 * run against a database that had already issued numbers.
 */
import { query, one, closeDb } from '../src/common/db';
import { scan, seedSerials } from '../src/modules/warehouse/migration/seed-serials';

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

const JO = /^J\.O\s*(\d+)$/i;
const ANY_DIGITS = /(\d+)/;
const WR = /^W\.R\s*(\d+)$/i;

async function main() {
  /* ------------------------------------------------------------ scan -- */
  await section('Reading a series out of the values it has issued');
  {
    const jo = scan(['J.O 001', 'J.O 004', 'WS0393', 'WS0125', ''], JO);
    /* The rule §2.10 exists for. The workshop's papers reach 393; the J.O
       series reaches 4. Counting across both would push J.O to 394 and every
       number it then issued would look like a workshop paper. */
    eq('the J.O series does not see the WS series', jo.highest, 4);
    eq('and counts only its own', jo.found, 2);
    eq('taking the padding it is written with', jo.width, 3);

    const rolls = scan(['RH0001', 'R000232', 'R000198'], ANY_DIGITS);
    /* The register holds both forms and `receive()` has always counted
       across them: Number(rollId.replace(/\D/g,'')). */
    eq('roll numbers count across both forms', rolls.highest, 232);
    eq('with the widest padding in use', rolls.width, 6);

    eq('a series with nothing in it has no highest',
      scan(['', 'not a serial'], WR).highest, null);
    eq('and reports nothing found', scan([], WR).found, 0);

    /* Zero padding is the point: 418 is wider than 7, so a series that has
       reached R000418 keeps six digits rather than three. */
    eq('width is the widest, not the last', scan(['W.R 1', 'W.R 0007'], WR).width, 4);
    eq('and the highest is the highest', scan(['W.R 9', 'W.R 0007'], WR).highest, 9);

    /* `W.Q 003` is a different series from `Q.C 003`, and an unanchored
       pattern would have them share a counter. */
    eq('Q.C does not match W.Q',
      scan(['W.Q 003'], /^Q\.C\s*(\d+)$/i).highest, null);
  }

  /* -------------------------------------------------------- the seed -- */
  await section('Counters are set from the rows that exist');
  {
    const run = (await one<any>(
      `INSERT INTO wh_import_runs (source, spreadsheet_id)
       VALUES ('test','serial-fixture') RETURNING id`))!.id as string;

    /* A domain to count. Job orders carry both forms, as the register does. */
    await query(`TRUNCATE wh_documents, wh_patches, wh_rolls, wh_job_orders
                 RESTART IDENTITY CASCADE`);
    for (const [serial, status] of [
      ['WS0393', 'Closed'], ['J.O 004', 'At workshop'], ['J.O 001', 'Closed'],
    ] as Array<[string, string]>) {
      await query(`INSERT INTO wh_job_orders (serial, status) VALUES ($1,$2)`,
        [serial, status]);
    }
    for (const no of ['RH0001', 'R000232', 'R000198']) {
      await query(`INSERT INTO wh_rolls (roll_no, status) VALUES ($1,'In stock')`, [no]);
    }
    await query(
      `INSERT INTO wh_documents (serial, document_kind, source_tab)
       VALUES ('W.R 001','Handover','fixture'), ('W.R 007','Handover','fixture')`);
    await query(`INSERT INTO wh_patches (patch_no, serial) VALUES ('6294', 10)`);

    /* The two series that come off the ledger are read from staging,
       because the ledger is blocked on the Item Master and has not been
       transformed. */
    const tx = (patch: string, kind: string) => {
      const a = new Array(15).fill('');
      a[6] = patch; a[12] = kind;
      return JSON.stringify(a);
    };
    let row = 1;
    for (const [patch, kind] of [
      ['R.O 019', 'Receiving'], ['R.O 003', 'Receiving'],
      /* Not a receiving, so its number is not in that series. */
      ['R.O 900', 'Transfer'],
    ] as Array<[string, string]>) {
      await query(
        `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
         VALUES ($1,'Scarves Inventory',$2,$3::jsonb)`, [run, ++row, tx(patch, kind)]);
    }
    const qc = (serial: string) => JSON.stringify([serial, '', '', '', '', '', '', '']);
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,'QC Batches',2,$2::jsonb), ($1,'QC Batches',3,$3::jsonb)`,
      [run, qc('Q.C 001'), qc('W.Q 005')]);

    await query(`UPDATE wh_serials SET next_value = 1`);
    const outcomes = await seedSerials(run);
    const by = Object.fromEntries(outcomes.map((o) => [o.scope, o]));

    eq('the roll series carries on from the highest roll', by.roll.now, 233);
    eq('the J.O series carries on from J.O 004, not WS0393', by.job_order.now, 5);
    eq('handovers carry on from W.R 007', by.handover.now, 8);
    /* `R.O 900` was a Transfer. Only receivings carry a receiving serial. */
    eq('receivings count only receiving rows', by.receiving.now, 20);
    eq('Q.C and W.Q are counted apart', [by['qc:Q'].now, by['qc:W'].now], [2, 6]);
    eq('the patch log carries on', by.patch_log.now, 11);

    const rendered = Object.fromEntries((await query<any>(
      `SELECT scope, prefix || lpad(next_value::text, pad_width, '0') n
         FROM wh_serials`)).map((r) => [r.scope, r.n]));
    /* R000233 follows R000232. Not R233 -- the width comes from the data. */
    eq('the next roll keeps its padding', rendered.roll, 'R000233');
    eq('the next job order', rendered.job_order, 'J.O 005');
    eq('the next handover', rendered.handover, 'W.R 008');
    eq('the next receiving', rendered.receiving, 'R.O 020');

    await section('Running it again changes nothing');
    {
      const again = await seedSerials(run);
      eq('every counter stays where it was',
        again.map((o) => o.now), outcomes.map((o) => o.now));
      check('and none reports being raised', again.every((o) => !o.raised),
        again.filter((o) => o.raised).map((o) => o.scope).join(','));
    }

    await section('A counter is never wound back');
    {
      /* The state that makes this matter: numbers have been issued that the
         scan cannot see -- a manual allocation, a run against a database
         that has been used. Winding back would hand every one of them out a
         second time. */
      await query(`UPDATE wh_serials SET next_value = 9000 WHERE scope = 'roll'`);
      const after = await seedSerials(run);
      const roll = after.find((o) => o.scope === 'roll')!;
      eq('a counter ahead of the data is left alone', roll.now, 9000);
      check('and is not reported as raised', !roll.raised);

      /* The others are untouched by that, so one odd series does not move
         the rest. */
      eq('other series are unaffected',
        after.find((o) => o.scope === 'job_order')!.now, 5);
    }

    await section('A workbook that never used J.O keeps writing WS');
    {
      /*
       * The Real workbook's case. Its Workshop tab runs WS0125..WS0439 used,
       * then WS0440..WS1138 pre-allocated down column A with nothing in them
       * but `#N/A ()`. There is no J.O serial anywhere in it.
       *
       * Leaving the counter on J.O there would start a second numbering
       * scheme for the same piece of paper. So the series follows the data.
       */
      await query(`TRUNCATE wh_job_orders RESTART IDENTITY CASCADE`);
      for (const serial of ['WS0125', 'WS0438', 'WS0439']) {
        await query(`INSERT INTO wh_job_orders (serial, status) VALUES ($1,'Closed')`,
          [serial]);
      }
      /* The pre-allocated rows, as the extractor stages them: a serial in
         column A and the rest of the row an unresolved lookup. */
      const ws = (serial: string) => JSON.stringify(
        [serial, '#N/A ()', '', '#N/A ()', '', '', '', '', 'M']);
      let r = 1;
      for (const serial of ['WS0440', 'WS1137', 'WS1138']) {
        await query(
          `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
           VALUES ($1,'Workshop',$2,$3::jsonb)`, [run, 316 + (++r), ws(serial)]);
      }

      await query(
        `UPDATE wh_serials SET next_value = 1, pad_width = 3, prefix = 'J.O '
          WHERE scope = 'job_order'`);
      const out = await seedSerials(run);
      const jo = out.find((o) => o.scope === 'job_order')!;

      eq('the series switches to the one the workbook used', jo.prefix, 'WS');
      check('and says so', jo.switchedTo === 'WS');
      /* 1139, not 440: the pre-allocated block is 699 numbers a person can
         see in the workbook, and issuing one of them is how two job orders
         end up sharing a serial. */
      eq('it carries on past the pre-allocated block', jo.now, 1139);
      eq('four digits, as every WS is written', jo.width, 4);

      const next = (await one<any>(
        `SELECT prefix || lpad(next_value::text, pad_width, '0') n
           FROM wh_serials WHERE scope = 'job_order'`))!.n;
      eq('so the next job order is WS1139', next, 'WS1139');

      /* And the rule only runs one way. Put a single J.O back and the J.O
         series is the live one again, four hundred numbers below WS. */
      await query(`INSERT INTO wh_job_orders (serial, status)
                   VALUES ('J.O 004','Closed')`);
      await query(
        `UPDATE wh_serials SET next_value = 1, pad_width = 3, prefix = 'J.O '
          WHERE scope = 'job_order'`);
      const back = (await seedSerials(run)).find((o) => o.scope === 'job_order')!;
      eq('one J.O in the workbook and J.O is the series again', back.prefix, 'J.O ');
      eq('counting its own numbers only', back.now, 5);
      check('and no switch is reported', back.switchedTo === undefined);
    }

    await query(`DELETE FROM wh_import_runs WHERE id = $1`, [run]);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
