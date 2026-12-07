/**
 * The reconciliation gate, proven by breaking things on purpose.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-reconcile.test.ts
 *
 * A reconciliation suite that has only ever been run against good data is a
 * suite nobody knows the sensitivity of. §6a.1 is explicit that what a
 * rehearsal is for is proving the suite catches faults deliberately injected
 * into test data — so that is what this does: inject each fault the gate is
 * supposed to catch, one at a time, and confirm it goes red.
 *
 * It drives the command as a child process, because the thing being tested
 * includes the exit code. A gate that reports a failure and exits 0 is not a
 * gate, and that is exactly the kind of fault no in-process assertion catches.
 *
 * **This rewrites the domain tables.** Scratch database only.
 */
import { execFileSync } from 'node:child_process';
import { query, one, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const section = (t: string) => console.log(`\n${t}`);

/** Run the gate; return its output and exit code. */
/**
 * The run this suite reconciles, named explicitly.
 *
 * It used to rely on the command picking the newest run. That became wrong
 * when the command started choosing the newest run that actually staged the
 * tabs the domain was built from — a better rule, and one that ignores this
 * fixture's run because the fixture stages nothing. Naming the run is what
 * the `--run=` flag is for, and it makes the suite independent of whatever
 * the default heuristic becomes next.
 */
let fixtureRun = '';

function reconcile(): { out: string; code: number } {
  try {
    const out = execFileSync('npx',
      ['tsx', 'src/modules/warehouse/migration/reconcile.ts',
        ...(fixtureRun ? [`--run=${fixtureRun}`] : [])],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true });
    return { out, code: 0 };
  } catch (e: any) {
    return { out: String(e.stdout ?? '') + String(e.stderr ?? ''), code: e.status ?? 1 };
  }
}

/** Did the named check come back with this status? */
const checkIs = (out: string, name: string, status: string) => {
  const line = out.split('\n').find((l) => l.includes(name));
  return !!line && line.includes(`[${status}`);
};

async function main() {
  /* A clean slate: one import run with nothing staged and nothing loaded, so
     every count is trivially consistent and each fault can be added alone. */
  const run = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ('test','reconcile-fixture') RETURNING id`))!.id as string;
  fixtureRun = run;

  await query(`TRUNCATE wh_roll_events, wh_roll_plan_log, wh_roll_lots,
                        wh_roll_stages, wh_roll_batches, wh_rolls,
                        wh_job_orders, wh_roll_catalogue, wh_patch_comments,
                        wh_patches, wh_return_issues, wh_documents
               RESTART IDENTITY CASCADE`);
  await query(`UPDATE wh_serials SET next_value = 1, pad_width = GREATEST(pad_width,3)`);

  await section('A clean rehearsal is still NOT READY, and says why');
  {
    const { out, code } = reconcile();
    check('row accounting passes', checkIs(out, 'Row accounting', 'PASS'), out.slice(0, 400));
    check('serial continuity passes', checkIs(out, 'Serial continuity', 'PASS'));
    check('references and vocabulary pass', checkIs(out, 'References and vocabulary', 'PASS'));
    check('quarantine is decided', checkIs(out, 'Quarantine is decided', 'PASS'));

    /* The one that cannot run must never be reported as passing. */
    check('the balance comparison is BLOCKED, not passed',
      checkIs(out, 'Balances, item by item', 'BLOCKED'));
    /*
     * QC is the opposite case, and the distinction is the whole point of
     * this assertion.
     *
     * The fixture stages no `QC Batches` tab, and neither does the Real
     * workbook: it has never had one, because that tab is created by the
     * application and the application has never run against it. An empty
     * `wh_qc_batches` is then the correct outcome, not an unfinished one,
     * and reporting it as BLOCKED would hold the cutover on a step that can
     * never be completed. BLOCKED is reserved for a tab that IS staged and
     * has not been transformed -- asserted below.
     */
    check('no staged QC source is a PASS that says so, not a BLOCK',
      checkIs(out, 'QC batch derived status', 'PASS'));
    check('it names the balance check as the cutover gate',
      out.includes('CUTOVER GATE'));

    /* The property that keeps a blocked run from being read as a clean one. */
    check('the verdict is NOT READY even with no failures', out.includes('NOT READY'));
    check('and it exits non-zero, so a script cannot mistake it for clean',
      code !== 0, `exit ${code}`);
    check('it does not claim to be clean', !out.includes('CLEAN.'));
    check('it says the ledger rows are not counted',
      out.includes('NOT counted here'));
  }

  await section('A QC tab that IS staged and has not been transformed');
  {
    /*
     * The other side of the PASS above, and the reason it is safe.
     *
     * "No QC source" and "QC source nobody transformed" look identical in
     * the domain -- `wh_qc_batches` is empty either way -- and only one of
     * them is finished work. Staging a single row has to be enough to turn
     * the PASS back into a BLOCK, or the check is just agreeing with an
     * empty table.
     */
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,'QC Batches',2,$2::jsonb)`,
      [run, JSON.stringify(['Q.C 001', '', '', '', ''])]);

    const { out, code } = reconcile();
    check('a staged QC tab with nothing transformed is BLOCKED',
      checkIs(out, 'QC batch derived status', 'BLOCKED'));
    check('and it names the tool that would finish it',
      out.includes('transform-qc.ts'));
    check('and it exits non-zero', code !== 0);

    await query(
      `DELETE FROM wh_import_rows WHERE run_id = $1 AND tab = 'QC Batches'`,
      [run]);
  }

  await section('A roll whose number came from the workbook, not the counter');
  {
    /*
     * `34AB01-CTN18` is how a backfilled roll is named: the fabric code and
     * the carton it arrived in, because the workbook never wrote a roll
     * number. Stripping the non-digits out of it gives 340118, and the
     * first version of the serial check compared the counter against that
     * and reported that a hundred thousand rolls had been issued.
     *
     * `legacy_source_row` is what tells a backfilled roll from one the
     * application issued, as it does on the carton index in 0075.
     */
    await query(
      `INSERT INTO wh_rolls (roll_no, metres, status, legacy_source_row)
       VALUES ('34AB01-CTN18', 30, 'In stock', 649)`);

    const { out } = reconcile();
    check('a legacy roll number does not move the roll counter',
      checkIs(out, 'Serial continuity', 'PASS'),
      out.slice(out.indexOf('Serial continuity'),
        out.indexOf('Serial continuity') + 220));

    /* The same number without the legacy marker is an app-issued roll, and
       the counter must still be held to it. */
    await query(
      `UPDATE wh_rolls SET legacy_source_row = NULL WHERE roll_no = '34AB01-CTN18'`);
    const after = reconcile();
    check('but an app-issued one of the same shape still does',
      checkIs(after.out, 'Serial continuity', 'FAIL'));

    await query(`DELETE FROM wh_rolls WHERE roll_no = '34AB01-CTN18'`);
  }

  await section('A row that reached neither the domain nor quarantine');
  {
    /* The failure the whole design exists to prevent: a staged row that is
       not in the domain and not in quarantine has been lost. */
    const cells = JSON.stringify(['J.O 500', '', '', '', '', '', '', '', '',
      '', '', '', '', '', 'Delivered']);
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,'Rolls Workshop',2,$2::jsonb)`, [run, cells]);

    const { out, code } = reconcile();
    check('row accounting fails', checkIs(out, 'Row accounting', 'FAIL'));
    check('naming the tab and the count',
      out.includes('Rolls Workshop') && out.includes('unaccounted'),
      out.slice(out.indexOf('Row accounting'), out.indexOf('Row accounting') + 300));
    check('and it exits non-zero', code !== 0);

    await query(`DELETE FROM wh_import_rows WHERE run_id = $1`, [run]);
  }

  await section('A quarantined row that was never going to be a roll');
  {
    /*
     * The arithmetic has to compare like with like.
     *
     * `wh_rolls` is built only from `Rolls Inventory` rows whose `Tr. Kind`
     * reads `Receiving`, so that is what the staged side counts. A row with
     * no kind at all is not in that set and never could be — counting it on
     * the parked side made the check report a shortfall of exactly the
     * number of such rows, which reads as data loss and is not.
     *
     * The Real workbook had never had one until 7 December 2026, when five
     * date-stamped empty rows appeared at the foot of the tab and the check
     * immediately said `522 staged, 522 loaded, 5 quarantined`.
     */
    const receiving = (ctn: string) => JSON.stringify(
      ['1-Jan-2026', 'Probe Roll', ctn, '', '100', '', 'Bamboo', '',
        'Receiving', '0', 'Probe Clerk', '', '', '0', '0', '1', '1']);
    /* A date and nothing else: no name, no carton, no metres, no kind. */
    const nameless = JSON.stringify(
      ['9-Dec-2026', '', '', '', '', '', '', '', '', '0', '', '', '',
        '0', '0', '12', '50']);

    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,'Rolls Inventory',3,$2::jsonb),
              ($1,'Rolls Inventory',4,$3::jsonb)`,
      [run, receiving('1'), nameless]);
    /* One roll for the one Receiving row, as the transform would build it. */
    await query(
      `INSERT INTO wh_rolls (roll_no, metres, status, legacy_source_row)
       VALUES ('PROBE-CTN1', 100, 'In stock', 3)`);
    await query(
      `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, cells)
       VALUES ($1,'Rolls Inventory',4,'ROLL_ROW_NO_NAME',$2::jsonb)`,
      [run, nameless]);

    const { out } = reconcile();
    check('row accounting passes: the nameless row is not a missing roll',
      checkIs(out, 'Row accounting', 'PASS'),
      out.slice(out.indexOf('Row accounting'),
        out.indexOf('Row accounting') + 300));

    /* And the check has not simply stopped counting: a Receiving row that
       really did go missing must still be caught. */
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,'Rolls Inventory',5,$2::jsonb)`, [run, receiving('2')]);
    const after = reconcile();
    check('but a Receiving row in neither place still fails',
      checkIs(after.out, 'Row accounting', 'FAIL'),
      after.out.slice(after.out.indexOf('Row accounting'),
        after.out.indexOf('Row accounting') + 300));
    check('and it names the roll table, not the nameless row',
      after.out.includes('wh_rolls') && after.out.includes('unaccounted'));

    await query(`DELETE FROM wh_import_quarantine WHERE run_id = $1`, [run]);
    await query(`DELETE FROM wh_import_rows WHERE run_id = $1`, [run]);
    await query(`DELETE FROM wh_rolls WHERE roll_no = 'PROBE-CTN1'`);
  }

  await section('A serial counter that would hand out a number twice');
  {
    await query(
      `INSERT INTO wh_job_orders (serial, status) VALUES ('J.O 044','Delivered')`);
    /* The counter still says 1, so the next allocation issues J.O 001 -- a
       number already on a workshop paper. */
    const { out, code } = reconcile();
    check('serial continuity fails', checkIs(out, 'Serial continuity', 'FAIL'));
    check('naming the series and what it would re-issue',
      out.includes('job_order') && out.includes('re-issue'));
    check('and it exits non-zero', code !== 0);

    /* Seeding the counters is what fixes it, which is step 6 doing its job. */
    execFileSync('npx',
      ['tsx', 'src/modules/warehouse/migration/seed-serials.ts'],
      { encoding: 'utf8', stdio: 'ignore', shell: true });
    const after = reconcile();
    check('and passes once the counters are seeded',
      checkIs(after.out, 'Serial continuity', 'PASS'));
  }

  await section('A job order whose figures disagree with its batches');
  {
    const job = await one<any>(
      `SELECT id FROM wh_job_orders WHERE serial = 'J.O 044'`);
    await query(
      `UPDATE wh_job_orders SET grade_a = 100, grade_b = 0, grade_c = 0 WHERE id = $1`,
      [job.id]);
    /* The batch says 90 came back; the job order says 100. Written by
       different code paths at different times, so a disagreement is real
       evidence rather than a tautology. */
    await query(
      `INSERT INTO wh_roll_batches (job_order_id, batch_no, status,
                                    received_a, received_b, received_c)
       VALUES ($1, 1, 'Received', 90, 0, 0)`, [job.id]);

    const { out, code } = reconcile();
    check('the job order check fails',
      checkIs(out, 'Job order totals against their batches', 'FAIL'));
    check('naming the job order and both figures',
      out.includes('J.O 044') && out.includes('100') && out.includes('90'));
    check('and it exits non-zero', code !== 0);

    await query(`UPDATE wh_job_orders SET grade_a = 90 WHERE id = $1`, [job.id]);
    const after = reconcile();
    check('and passes once they agree',
      checkIs(after.out, 'Job order totals against their batches', 'PASS'));
  }

  await section('A status the vocabulary does not hold');
  {
    /* The foreign key makes this unreachable through the transform, so it is
       forced in by dropping the constraint for the length of the check. The
       day somebody drops it for real, this is what notices. */
    await query(`ALTER TABLE wh_rolls DROP CONSTRAINT wh_rolls_status_domain_status_fkey`);
    await query(
      `INSERT INTO wh_rolls (roll_no, status) VALUES ('R000999','Reported')`);

    const { out } = reconcile();
    check('references and vocabulary fails',
      checkIs(out, 'References and vocabulary', 'FAIL'));
    check('naming the roll and the bad status',
      out.includes('R000999') && out.includes('Reported'));

    await query(`DELETE FROM wh_rolls WHERE roll_no = 'R000999'`);
    await query(
      `ALTER TABLE wh_rolls ADD CONSTRAINT wh_rolls_status_domain_status_fkey
       FOREIGN KEY (status_domain, status) REFERENCES wh_statuses (domain, code)`);
    const after = reconcile();
    check('and passes once it is gone',
      checkIs(after.out, 'References and vocabulary', 'PASS'));
  }

  await section('Rows waiting for a decision keep the run open');
  {
    await query(
      `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, cells)
       VALUES ($1,'Rolls Register',9,'DUPLICATE_KEY','[]'::jsonb)`, [run]);
    const { out } = reconcile();
    /* Quarantine working is the system behaving correctly, but a row nobody
       has decided about is outstanding work, not a clean run. */
    check('an undecided row fails the gate',
      checkIs(out, 'Quarantine is decided', 'FAIL'));
    check('and it is counted by reason',
      out.includes('DUPLICATE_KEY: 1 undecided'));

    /*
     * The property the whole of 0065 exists for: a row can stop blocking the
     * gate WITHOUT being deleted. If the only way to a green run were
     * removing the row, the gate would be teaching people to destroy the
     * evidence it exists to preserve.
     */
    await query(
      `INSERT INTO wh_quarantine_decisions
         (tab, source_row, reason, disposition, rationale, decided_by)
       VALUES ('Rolls Register',9,'DUPLICATE_KEY','DISCARD_SHEET_ARTEFACT',
               'fixture', 'the test')`);
    const decided = reconcile();
    check('a settled disposition clears it',
      checkIs(decided.out, 'Quarantine is decided', 'PASS'));
    check('and the row is still there, not deleted',
      Number((await one<any>(
        `SELECT COUNT(*)::int n FROM wh_import_quarantine WHERE run_id = $1`,
        [run]))!.n) === 1);

    /* DEFER is a real decision that deliberately does not settle: recording
       one must not be a way of passing reconciliation by assertion. */
    await query(
      `UPDATE wh_quarantine_decisions SET disposition = 'DEFER'
        WHERE tab = 'Rolls Register' AND source_row = 9`);
    const deferred = reconcile();
    check('but DEFER does not',
      checkIs(deferred.out, 'Quarantine is decided', 'FAIL'));
    check('and says so in those words', deferred.out.includes('1 deferred'));

    /* A payload is a correction, and IMPORT_AS is the only thing that
       applies one. */
    let refused = false;
    try {
      await query(
        `UPDATE wh_quarantine_decisions SET payload = '{"item":"x"}'::jsonb
          WHERE tab = 'Rolls Register' AND source_row = 9`);
    } catch { refused = true; }
    check('a payload on a non-importing disposition is refused', refused);

    await query(`DELETE FROM wh_quarantine_decisions WHERE tab = 'Rolls Register'`);
  }

  /* ---------------------------------------------------------- tidy -- */
  await query(`DELETE FROM wh_import_runs WHERE id = $1`, [run]);
  await query(`TRUNCATE wh_roll_batches, wh_job_orders RESTART IDENTITY CASCADE`);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
