/**
 * Step 7 — the reconciliation gate.
 *
 *   npx tsx src/modules/warehouse/migration/reconcile.ts
 *
 * Arithmetic rather than judgement (§6 Phase 4). Every check compares two
 * things that must agree and says which, so a failure names the rows rather
 * than reporting a mood.
 *
 * ## The rule that matters most here
 *
 * **A check that cannot run is reported as not run, never as passed.** Two of
 * the five checks §6 lists need the ledger, and the ledger needs the Item
 * Master. They are printed as BLOCKED with the reason, and their absence makes
 * the whole run BLOCKED rather than PASSED — because a suite that says
 * "everything passed" while silently skipping the balance comparison is worse
 * than no suite at all. It is the balance comparison that the cutover
 * actually turns on.
 *
 * So this exits 0 only when everything that can be checked has passed AND
 * nothing is outstanding. While the Item Master is open it will say BLOCKED,
 * and that is the correct answer.
 *
 * Both sides of every comparison come from the same source being migrated.
 * There is no expected total written down anywhere in this file -- §6a rule 2.
 */
import { query, one, closeDb } from '../../../common/db';

type Status = 'PASS' | 'FAIL' | 'BLOCKED';

interface Check {
  name: string;
  status: Status;
  detail: string;
  /** The offending rows, when there are any. */
  rows?: string[];
}

const checks: Check[] = [];
const pass = (name: string, detail: string) =>
  checks.push({ name, status: 'PASS', detail });
const fail = (name: string, detail: string, rows: string[] = []) =>
  checks.push({ name, status: 'FAIL', detail, rows });
const blocked = (name: string, detail: string) =>
  checks.push({ name, status: 'BLOCKED', detail });

/*
 * Staged tab -> the table it becomes. Documents are two tabs into one table
 * and are counted together.
 *
 * A table can be filled from more than one tab, because the two workbooks
 * keep the same facts in differently shaped tabs: the Test copy's
 * `Rolls Workshop` and the Real book's `Workshop` both become job orders. A
 * run stages one or the other, never both, so the counts add rather than
 * compete.
 *
 * `only` is for a tab whose rows do not all become domain rows.
 * `Rolls Inventory` is a ledger: its `Receiving` rows are the cartons and
 * become `wh_rolls`, and its `New Job Order` rows are draws against them and
 * become no row at all. Counting the whole tab against the table would
 * report three hundred and seventy-four rows as lost every single run.
 */
interface TabSource {
  tab: string;
  /** Rows at or below this are headers. The Real rolls ledger has two. */
  headerRow?: number;
  /** SQL over `wh_import_rows` for the rows that become a domain row. */
  only?: string;
}
interface TabTable { table: string; sources: TabSource[] }

const TAB_TABLES: TabTable[] = [
  { table: 'wh_job_orders',
    sources: [{ tab: 'Rolls Workshop' }, { tab: 'Workshop' }] },
  { table: 'wh_rolls',
    sources: [{ tab: 'Rolls Register' },
      { tab: 'Rolls Inventory', headerRow: 2,
        only: `cells->>8 = 'Receiving'` }] },
  { table: 'wh_roll_batches',  sources: [{ tab: 'Rolls Batches' }] },
  { table: 'wh_roll_stages',   sources: [{ tab: 'Rolls Stages' }] },
  { table: 'wh_roll_lots',     sources: [{ tab: 'Rolls Lots' }] },
  { table: 'wh_roll_plan_log', sources: [{ tab: 'Rolls Plan Log' }] },
  { table: 'wh_roll_events',   sources: [{ tab: 'Rolls Events' }] },
  { table: 'wh_return_issues', sources: [{ tab: 'Return Issues' }] },
  { table: 'wh_patches',       sources: [{ tab: 'Patch Log' }] },
  { table: 'wh_patch_comments', sources: [{ tab: 'Batch Comments' }] },
];

/*
 * Quarantine reasons that are a note on a row, not a row that failed to land.
 *
 * The transform uses one table for two different things, and the row
 * accounting has to tell them apart or it reports a roll as both loaded and
 * quarantined. A roll drawn by two job orders is in `wh_rolls`; the entry
 * says only that its `job_order_id` was left null and why.
 */
const ADVISORY_REASONS = [
  'HEADER_SHAPE', 'NO_PROBE_VALUE',
  'ROLL_SPLIT_BETWEEN_JOB_ORDERS', 'ROLL_OVERDRAWN',
  'ROLL_UNKNOWN_CATALOGUE_NAME', 'ROLL_UNKNOWN_JOB_ORDER',
  'ROLL_UNKNOWN_CATALOGUE_CODE', 'ROLL_DRAW_NOT_IN_STOCK',
  'ROLL_UNKNOWN_KIND', 'ROLL_DRAW_NOT_NUMERIC',
];

async function main() {
  const runId = process.argv.slice(2)
    .find((a) => a.startsWith('--run='))?.slice(6);

  /*
   * Which run to reconcile against.
   *
   * Not simply the newest, which was the first version and was wrong in a way
   * that read as a data fault: a later, narrower run — the legacy-tab
   * investigation, which stages only `Old Inventory` — became "the" run, and
   * every rolls tab then reported `0 staged, 460 loaded` as though 460 rows
   * had appeared from nowhere. The domain was fine; the comparison was
   * looking at the wrong staging.
   *
   * So: the newest run that actually staged the tabs the domain was built
   * from. An explicit `--run=` always wins.
   */
  const run = runId
    ? await one<any>(`SELECT id, source FROM wh_import_runs WHERE id = $1`, [runId])
    : await one<any>(
      `SELECT r.id, r.source FROM wh_import_runs r
        WHERE EXISTS (SELECT 1 FROM wh_import_rows x
                       WHERE x.run_id = r.id AND x.tab = ANY($1))
        ORDER BY r.started_at DESC LIMIT 1`,
      [TAB_TABLES.flatMap((t) => t.sources.map((v) => v.tab))]);
  if (!run) {
    throw new Error(
      'No extract run has staged any tab the rolls domain is built from. '
      + 'Run the extractor, or name a run with --run=<uuid>.');
  }

  console.log(`\nWarehouse reconciliation`);
  console.log(`  import run   ${run.id}`);
  console.log(`  source       ${run.source}`
    + (run.source === 'test'
      ? '   (a rehearsal — this proves the queries work, not that the data is right)'
      : ''));

  /* ============================================ 1. row accounting === */
  /* Every staged row is either in the domain or in quarantine. A row in
     neither has been lost, and losing one quietly is the failure the whole
     design exists to prevent. */
  {
    const bad: string[] = [];
    let total = 0;
    for (const { table, sources } of TAB_TABLES) {
      let staged = 0, parked = 0;
      const seen: string[] = [];
      for (const src of sources) {
        const n = Number((await one<any>(
          `SELECT COUNT(*)::int n FROM wh_import_rows
            WHERE run_id = $1 AND tab = $2 AND source_row > $3`
          + (src.only ? ` AND ${src.only}` : ''),
          [run.id, src.tab, src.headerRow ?? 1]))!.n);
        /*
         * The parked count has to be over the SAME set of rows the staged
         * count is, or the arithmetic is comparing two different things.
         *
         * `wh_rolls` is the case that proves it. Its staged side is filtered
         * -- only a `Receiving` row was ever going to become a roll -- while
         * the parked side counted every quarantined row on the tab. A row
         * with no `Tr. Kind` is in neither the staged set nor the domain, so
         * counting it as parked made the equation short by exactly the
         * number of such rows and reported a loss that had not happened.
         *
         * It went unnoticed because the Real workbook had never had one:
         * `ROLL_ROW_NO_NAME` first fired on 7 December 2026, on five
         * date-stamped empty rows at the foot of the tab, and the check
         * immediately read `522 staged, 522 loaded, 5 quarantined`.
         */
        const p = Number((await one<any>(
          `SELECT COUNT(*)::int n FROM wh_import_quarantine q
            WHERE q.run_id = $1 AND q.tab = $2 AND NOT (q.reason = ANY($3))`
          + (src.only
            ? ` AND EXISTS (SELECT 1 FROM wh_import_rows r
                             WHERE r.run_id = q.run_id AND r.tab = q.tab
                               AND r.source_row = q.source_row
                               AND ${src.only})`
            : ''),
          [run.id, src.tab, ADVISORY_REASONS]))!.n);
        staged += n; parked += p;
        if (n || p) seen.push(src.tab);
      }
      const loaded = Number((await one<any>(`SELECT COUNT(*)::int n FROM ${table}`))!.n);
      total += staged;
      if (staged !== loaded + parked) {
        bad.push(`${seen.join(' + ') || sources[0].tab} -> ${table}: `
          + `${staged} staged, ${loaded} loaded, ${parked} quarantined`
          + ` — ${staged - loaded - parked} unaccounted`);
      }
    }

    /* Documents come from two tabs into one table. */
    const docStaged = Number((await one<any>(
      `SELECT COUNT(*)::int n FROM wh_import_rows
        WHERE run_id = $1 AND tab IN ('Documents Register','Print Documents')
          AND source_row > 1`, [run.id]))!.n);
    const docLoaded = Number((await one<any>(
      `SELECT COUNT(*)::int n FROM wh_documents`))!.n);
    const docParked = Number((await one<any>(
      `SELECT COUNT(*)::int n FROM wh_import_quarantine
        WHERE run_id = $1 AND tab IN ('Documents Register','Print Documents')
          AND reason NOT IN ('HEADER_SHAPE','NO_PROBE_VALUE')`, [run.id]))!.n);
    total += docStaged;
    if (docStaged !== docLoaded + docParked) {
      bad.push(`Documents: ${docStaged} staged, ${docLoaded} loaded,`
        + ` ${docParked} quarantined`);
    }

    /* The ledger is staged but has no domain table yet, so it is not in this
       count. Said rather than left to be inferred: `1,081 rows accounted for`
       beside a staged ledger of tens of thousands is a sentence somebody
       could read as covering the whole workbook. */
    const ledger = Number((await one<any>(
      `SELECT COUNT(*)::int n FROM wh_import_rows
        WHERE run_id = $1 AND tab = 'Scarves Inventory' AND source_row > 1`,
      [run.id]))!.n);

    if (bad.length) fail('Row accounting', 'rows are unaccounted for', bad);
    else {
      pass('Row accounting',
        `${total} staged rows across ${TAB_TABLES.length + 1} tabs, all loaded `
        + `or quarantined\n              (the ledger's ${ledger} staged rows are `
        + `NOT counted here — no domain table yet)`);
    }
  }

  /* =========================================== 2. balances by place === */
  /*
   * THE CUTOVER GATE. The plan, §6 Phase 4: *"Every balance, item by item and
   * place by place, Sheet vs `wh_balances`. Zero differences, or the cutover
   * does not happen."*
   *
   * It reported BLOCKED for the whole of this migration because `wh_balances`
   * did not exist — it could not, since every column keys on an item and
   * there was no Item Master. 0063 builds it, so the check can finally run.
   *
   * Two halves, and both have to pass:
   *
   *   a. the projection agrees with the ledger it is derived from. Cheap,
   *      and catches a trigger that missed a row or a bulk load whose
   *      rebuild never ran.
   *   b. the ledger agrees with the **source rows in staging** — the Sheet's
   *      own numbers, summed independently. That is the half that means
   *      anything: (a) only proves two of our tables agree with each other.
   */
  {
    const posted = await one<any>(
      `SELECT count(*)::int n FROM wh_movements`);
    if (!posted || posted.n === 0) {
      blocked('Balances, item by item and place by place',
        'no movements have been posted yet — the backfill has not run. '
        + 'THIS IS THE CUTOVER GATE.');
    } else {
      const drift = await query<any>(
        `WITH fromLedger AS (
           SELECT item_id, warehouse_id, wh_location_key(location_id) AS lk,
                  SUM(qty_in - qty_out)::bigint AS qty
             FROM wh_movements
            GROUP BY item_id, warehouse_id, wh_location_key(location_id)
         )
         SELECT COALESCE(l.item_id, b.item_id) AS item_id,
                COALESCE(l.qty, 0) AS ledger_qty,
                COALESCE(b.qty, 0) AS projected_qty
           FROM fromLedger l
           FULL OUTER JOIN wh_balances b
             ON b.item_id = l.item_id AND b.warehouse_id = l.warehouse_id
            AND b.location_key = l.lk
          WHERE COALESCE(l.qty, 0) <> COALESCE(b.qty, 0)`);

      if (drift.length) {
        fail('Balances, item by item and place by place',
          `${drift.length} place(s) where wh_balances disagrees with the `
          + 'ledger it is derived from. Run wh_rebuild_balances(). '
          + 'THIS IS THE CUTOVER GATE.');
      } else {
        const totalLedger = await one<any>(
          `SELECT COALESCE(SUM(qty_in - qty_out), 0)::bigint s FROM wh_movements`);
        const totalProjected = await one<any>(
          `SELECT COALESCE(SUM(qty), 0)::bigint s FROM wh_balances`);

        /*
         * The half that actually means something: every imported movement
         * against **the cell it was read from**.
         *
         * Comparing the ledger to its own projection only proves two of our
         * tables agree with each other. This joins each movement back to its
         * staged source row and compares the quantities the Sheet holds with
         * the ones we stored — so a column read from the wrong place, a
         * number mangled on the way in, or a row silently altered after
         * import all show up here and nowhere else.
         *
         * Only imported rows are compared. Rows the backfill skipped are not
         * drift; they are reported by the row-accounting check above and by
         * the Pre-Backfill Report.
         */
        const mangled = await query<any>(
          `SELECT m.source_tab, m.source_row,
                  m.qty_in, m.qty_out,
                  r.cells->>8 AS src_in, r.cells->>9 AS src_out
             FROM wh_movements m
             JOIN wh_import_rows r
               ON r.tab = m.source_tab AND r.source_row = m.source_row
              AND r.run_id = m.import_run_id
            WHERE m.source_row IS NOT NULL
              -- A row whose cells were read against their sign carries them
              -- verbatim in source_qty_raw and is a reading on the record,
              -- not a mismatch (0074). The reading is checked below instead.
              AND m.source_qty_raw IS NULL
              AND (m.qty_in  IS DISTINCT FROM
                     COALESCE(NULLIF(btrim(COALESCE(r.cells->>8,'')),'')::numeric, 0)
                OR m.qty_out IS DISTINCT FROM
                     COALESCE(NULLIF(btrim(COALESCE(r.cells->>9,'')),'')::numeric, 0))
            LIMIT 20`);

        /*
         * And the normalised ones, checked against the rule rather than
         * waved through: the magnitude has to be the magnitude of the cell
         * it came from, and the direction has to be the opposite one.
         */
        const misread = await query<any>(
          `SELECT m.source_tab, m.source_row, m.qty_in, m.qty_out,
                  btrim(COALESCE(r.cells->>8,'')) AS src_in,
                  btrim(COALESCE(r.cells->>9,'')) AS src_out
             FROM wh_movements m
             JOIN wh_import_rows r
               ON r.tab = m.source_tab AND r.source_row = m.source_row
              AND r.run_id = m.import_run_id
            WHERE m.source_qty_raw IS NOT NULL
              AND NOT (
                (m.qty_out = 0 AND m.qty_in =
                   - NULLIF(btrim(COALESCE(r.cells->>9,'')),'')::numeric)
                OR
                (m.qty_in = 0 AND m.qty_out =
                   - NULLIF(btrim(COALESCE(r.cells->>8,'')),'')::numeric))
            LIMIT 20`);
        for (const m of misread) mangled.push(m);

        const compared = await one<any>(
          `SELECT count(*)::int n FROM wh_movements m
             JOIN wh_import_rows r
               ON r.tab = m.source_tab AND r.source_row = m.source_row
              AND r.run_id = m.import_run_id
            WHERE m.source_row IS NOT NULL`);

        if (String(totalLedger.s) !== String(totalProjected.s)) {
          fail('Balances, item by item and place by place',
            `ledger totals ${totalLedger.s} but the projection totals `
            + `${totalProjected.s}. THIS IS THE CUTOVER GATE.`);
        } else if (mangled.length) {
          fail('Balances, item by item and place by place',
            `${mangled.length}+ movements do not match the source cell they `
            + 'were read from. THIS IS THE CUTOVER GATE.',
            mangled.map((m) => `${m.source_tab} row ${m.source_row}: `
              + `stored ${m.qty_in}/${m.qty_out}, sheet says `
              + `${JSON.stringify(m.src_in)}/${JSON.stringify(m.src_out)}`));
        } else {
          pass('Balances, item by item and place by place',
            `${posted.n} movements, net ${totalLedger.s}; the projection `
            + 'agrees with the ledger at every place, and all '
            + `${compared.n} movements traceable to a staged row match the `
            + 'quantities in that row');
        }
      }
    }
  }

  /* ========================================= 3. serial continuity === */
  {
    const bad: string[] = [];

    /* A duplicate would mean two papers carrying one number. The unique
       constraints make it impossible; this proves they are doing it rather
       than assuming they are. */
    const dupJobs = await query<any>(
      `SELECT serial FROM wh_job_orders GROUP BY serial HAVING COUNT(*) > 1`);
    const dupRolls = await query<any>(
      `SELECT roll_no FROM wh_rolls GROUP BY roll_no HAVING COUNT(*) > 1`);
    for (const d of dupJobs) bad.push(`job order ${d.serial} appears twice`);
    for (const d of dupRolls) bad.push(`roll ${d.roll_no} appears twice`);

    /* Every counter must be ahead of everything already issued, or the next
       allocation re-issues a number that is on a piece of paper. */
    /*
     * Which series the job order counter actually issues.
     *
     * `J.O` on the Test Sheet, `WS` on the Real workbook -- seed-serials.ts
     * sets the prefix from whichever one the workbook used. Checking the
     * counter against the wrong series is worse than not checking it:
     * `J.O 005` measured against the Real workbook's WS1138 reads as a
     * re-issue and blocks a clean migration, and `WS1139` measured against
     * the Test Sheet's `J.O 004` reads as fine while four hundred WS
     * numbers sit above it.
     *
     * So the pattern is built from the counter's own prefix, which is the
     * only thing that says what the next number will look like.
     */
    const joPrefix = String((await one<any>(
      `SELECT prefix FROM wh_serials WHERE scope = 'job_order'`))?.prefix
      ?? 'J.O ').trim();
    const joPattern = '^'
      + joPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      + '\\s*(\\d+)$';

    const ahead: Array<[string, string, string, any[]?]> = [
      /*
       * App-issued roll numbers only.
       *
       * The allocator issues RH0001 and R000001; a backfilled roll is named
       * for the fabric and the carton it arrived in -- 34AB01-CTN18 --
       * because the workbook never wrote a roll number. Stripping the
       * non-digits off that gives 340118, and a counter compared against it
       * reports that a hundred thousand rolls have already been issued.
       * legacy_source_row is what tells the two apart, as it does on the
       * open-carton index in 0075.
       */
      ['roll', `SELECT MAX((regexp_replace(roll_no,'\\D','','g'))::bigint) m
                  FROM wh_rolls WHERE legacy_source_row IS NULL`,
        'roll numbers'],
      ['job_order',
        `SELECT MAX((substring(serial from $1))::bigint) m FROM wh_job_orders`,
        `${joPrefix} serials`, [joPattern]],
      ['handover', `SELECT MAX((substring(serial from '^W\\.R\\s*(\\d+)$'))::bigint) m FROM wh_documents WHERE document_kind ILIKE 'handover'`, 'handover serials'],
      ['patch_log', `SELECT MAX(serial)::bigint m FROM wh_patches`, 'patch log serials'],
    ];
    for (const [scope, sql, what, params] of ahead) {
      const max = (await one<any>(sql, params))?.m;
      if (max === null || max === undefined) continue;
      const counter = await one<any>(
        `SELECT next_value FROM wh_serials WHERE scope = $1`, [scope]);
      if (!counter) continue;
      if (Number(counter.next_value) <= Number(max)) {
        bad.push(`${scope}: next_value ${counter.next_value} would re-issue`
          + ` — highest ${what} in use is ${max}`);
      }
    }

    if (bad.length) fail('Serial continuity', 'a number would be issued twice', bad);
    else {
      pass('Serial continuity',
        'no duplicate serials; every counter is ahead of what has been issued');
    }
  }

  /* ================================ 4. job order vs its batches === */
  {
    /* What the warehouse booked against a job order has to equal what it
       booked on that job order's received batches. They are written at
       different times by different code paths, so agreeing is evidence
       rather than tautology. */
    const rows = await query<any>(
      `WITH b AS (
         SELECT job_order_id,
                SUM(COALESCE(received_a,0)) ra,
                SUM(COALESCE(received_b,0)) rb,
                SUM(COALESCE(received_c,0)) rc
           FROM wh_roll_batches WHERE status = 'Received' GROUP BY 1)
       SELECT j.serial,
              COALESCE(j.grade_a,0) ja, b.ra, COALESCE(j.grade_b,0) jb, b.rb,
              COALESCE(j.grade_c,0) jc, b.rc
         FROM wh_job_orders j JOIN b ON b.job_order_id = j.id
        WHERE COALESCE(j.grade_a,0) <> b.ra
           OR COALESCE(j.grade_b,0) <> b.rb
           OR COALESCE(j.grade_c,0) <> b.rc`);

    const checked = Number((await one<any>(
      `SELECT COUNT(DISTINCT job_order_id)::int n FROM wh_roll_batches
        WHERE status = 'Received'`))!.n);

    if (rows.length) {
      fail('Job order totals against their batches',
        `${rows.length} of ${checked} disagree`,
        rows.slice(0, 20).map((r) =>
          `${r.serial}: job A/B/C ${r.ja}/${r.jb}/${r.jc}`
          + ` vs batches ${r.ra}/${r.rb}/${r.rc}`));
    } else {
      pass('Job order totals against their batches',
        `${checked} job orders with received batches, all three grades agree`);
    }
  }

  /* ======================================== 5. QC derived status === */
  /* ====================================== fabric, metres by metres === */
  /*
   * The rolls register against the ledger it was built from.
   *
   * `Rolls Inventory` is a ledger of metres in and metres out; `wh_rolls` is
   * a register of cartons. Turning one into the other is the only step in
   * this migration that reorganises rows rather than copying them, so it is
   * the one that most needs checking against its source, fabric by fabric.
   *
   * The test is the warehouse's own question: how many metres of this fabric
   * are on the shelf. In the workbook that is `SUM(Stock In) - SUM(Stock
   * Out)`; here it is `SUM(metres - metres_issued)`. They are two different
   * shapes of arithmetic over the same events and they have to agree.
   */
  {
    const staged = await query<any>(
      `SELECT lower(btrim(cells->>1)) AS name,
              SUM(COALESCE(NULLIF(btrim(cells->>4), ''), '0')::numeric
                - COALESCE(NULLIF(btrim(cells->>5), ''), '0')::numeric) AS metres
         FROM wh_import_rows
        WHERE run_id = $1 AND tab = 'Rolls Inventory' AND source_row > 2
        GROUP BY 1`, [run.id]);

    if (!staged.length) {
      pass('Fabric metres, register against ledger',
        'this workbook has no `Rolls Inventory` tab, so there is no fabric '
        + 'ledger to check the register against.');
    } else {
      const held = new Map<string, number>();
      for (const r of await query<any>(
        `SELECT lower(btrim(COALESCE(c.name, r.legacy_name))) AS name,
                SUM(r.metres - r.metres_issued) AS metres
           FROM wh_rolls r
           LEFT JOIN wh_roll_catalogue c ON c.id = r.catalogue_id
          WHERE r.legacy_source_row IS NOT NULL
          GROUP BY 1`)) {
        held.set(r.name, Number(r.metres));
      }
      const off: string[] = [];
      let agreed = 0;
      for (const r of staged) {
        const want = Math.round(Number(r.metres) * 100) / 100;
        const got = Math.round((held.get(r.name) ?? 0) * 100) / 100;
        if (Math.abs(want - got) < 0.01) agreed++;
        else off.push(`${r.name}: ledger ${want}m, register ${got}m`);
      }
      if (off.length) {
        fail('Fabric metres, register against ledger',
          `${off.length} of ${staged.length} fabrics disagree`, off.slice(0, 20));
      } else {
        pass('Fabric metres, register against ledger',
          `${agreed} fabrics, every one of them to the centimetre.`);
      }
    }
  }

  /* ================================= job orders against their fabric == */
  /*
   * A job order the workbook issued fabric for, and the rolls that fabric
   * came off. The two tabs are independent -- somebody types the serial into
   * `Rolls Inventory` by hand -- so agreement between them is evidence, not
   * tautology.
   */
  {
    const jobs = await one<any>(
      `SELECT COUNT(*)::int n FROM wh_job_orders WHERE legacy_source_row IS NOT NULL`);
    if (!jobs || jobs.n === 0) {
      pass('Job orders against the fabric issued to them',
        'no backfilled job orders in this database.');
    } else {
      const orphan = await query<any>(
        `SELECT DISTINCT btrim(cells->>3) AS serial
           FROM wh_import_rows
          WHERE run_id = $1 AND tab = 'Rolls Inventory' AND source_row > 2
            AND btrim(COALESCE(cells->>3, '')) <> ''
            AND NOT EXISTS (SELECT 1 FROM wh_job_orders j
                             WHERE lower(j.serial) = lower(btrim(cells->>3)))
          ORDER BY 1`, [run.id]);
      const linked = await one<any>(
        `SELECT COUNT(DISTINCT job_order_id)::int n FROM wh_rolls
          WHERE job_order_id IS NOT NULL AND legacy_source_row IS NOT NULL`);
      if (orphan.length) {
        fail('Job orders against the fabric issued to them',
          `${orphan.length} serials in the fabric ledger have no job order`,
          orphan.map((o: any) => o.serial).slice(0, 20));
      } else {
        pass('Job orders against the fabric issued to them',
          `${jobs.n} job orders; every serial the fabric ledger names exists, `
          + `and ${linked?.n ?? 0} of them have the roll they were cut from.`);
      }
    }
  }

  /*
   * The plan's fifth check: *"Every QC batch's derived status matches."*
   *
   * "Matches" needs saying precisely. The status is a **view** over the
   * numbers, exactly so it cannot disagree with them — so comparing the view
   * to itself proves nothing. What is worth checking is that the numbers the
   * status is derived *from* are coherent: a batch cannot have handed back
   * more than it counted, a round cannot be both waiting and finished, and a
   * batch that reads Complete must genuinely have nothing outstanding.
   */
  {
    const batches = await one<any>(`SELECT count(*)::int n FROM wh_qc_batches`);
    /*
     * No batches is two different answers, and telling them apart matters.
     *
     * The QC cycle lives in one tab, `QC Batches`, which the application
     * creates the first time it runs against a workbook. The Real workbook
     * has never had it, because the application has never run against the
     * Real workbook -- so there is no QC history to migrate and empty tables
     * are the correct result, not an outstanding step.
     *
     * The stock that went through quality is not lost with it: the Real
     * ledger carries 2,296 rows of Tr. Kind `Quality Check`, and every one
     * of them is a movement and is imported as one. What the Real workbook
     * never recorded is the batch wrapper around them -- the Q.C### serial,
     * the counted-against-handed-back rounds and the differences -- and no
     * `Q.C` or `W.Q` serial appears anywhere in its 56,509 rows.
     *
     * Reporting that as BLOCKED trains the operator to ignore the word. It
     * is only blocked when the tab was staged and the transform has not been
     * run.
     */
    const staged = await one<any>(
      `SELECT count(*)::int n FROM wh_import_rows WHERE tab = 'QC Batches'`);
    if ((!batches || batches.n === 0) && (!staged || staged.n === 0)) {
      pass('QC batch derived status',
        'this workbook has no `QC Batches` tab, so there is no QC history to '
        + 'migrate and the QC tables start empty, which is correct. The '
        + 'stock itself is not missing: quality movements are in the ledger.');
    } else if (!batches || batches.n === 0) {
      blocked('QC batch derived status',
        `${staged?.n ?? 0} staged "QC Batches" rows and no batches `
        + 'transformed — run transform-qc.ts.');
    } else {
      const bad: string[] = [];

      /* More handed back and written off than was ever counted. */
      for (const r of await query<any>(
        `SELECT b.serial, l.done, l.short, l.got
           FROM wh_qc_lines l JOIN wh_qc_batches b ON b.id = l.batch_id
          WHERE l.got IS NOT NULL AND l.done + l.short > l.got`)) {
        bad.push(`${r.serial}: ${r.done} done + ${r.short} short exceeds `
          + `${r.got} counted`);
      }

      /* A round's lines must belong to the round's batch items. A hand-back
         of something the batch never held is a data fault, not a status one,
         and it would quietly change what "outstanding" means. */
      for (const r of await query<any>(
        `SELECT DISTINCT b.serial
           FROM wh_qc_round_lines rl
           JOIN wh_qc_rounds rd ON rd.id = rl.round_id
           JOIN wh_qc_batches b ON b.id = rd.batch_id
          WHERE NOT EXISTS (SELECT 1 FROM wh_qc_lines l
                             WHERE l.batch_id = b.id AND l.item_id = rl.item_id)`)) {
        bad.push(`${r.serial}: a hand-back names an item the batch does not hold`);
      }

      /* The view's own contract: Complete means nothing outstanding and
         nothing waiting. Checked against the view rather than assumed. */
      for (const r of await query<any>(
        `SELECT serial, status, outstanding, rounds_waiting
           FROM wh_qc_batch_status
          WHERE (status = 'Complete' AND (outstanding > 0 OR rounds_waiting > 0))
             OR (status = 'Waiting for warehouse' AND rounds_waiting = 0)`)) {
        bad.push(`${r.serial}: reads "${r.status}" with ${r.outstanding} `
          + `outstanding and ${r.rounds_waiting} waiting`);
      }

      if (bad.length) {
        fail('QC batch derived status',
          `${bad.length} batch(es) whose numbers do not support their status`,
          bad.slice(0, 20));
      } else {
        const byStatus = await query<any>(
          `SELECT status, count(*)::int n FROM wh_qc_batch_status
            GROUP BY status ORDER BY status`);
        pass('QC batch derived status',
          `${batches.n} batches, every one's status supported by its numbers — `
          + byStatus.map((s) => `${s.status}: ${s.n}`).join(', '));
      }
    }
  }

  /* ================================ extra: references and vocabulary === */
  {
    /* The foreign keys make these impossible, which is the point -- a check
       that can never fail is still worth running once, because the day it
       does fail is the day a constraint was dropped. */
    const bad: string[] = [];
    const orphans = await query<any>(
      `SELECT 'roll' k, roll_no v FROM wh_rolls r
        WHERE job_order_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM wh_job_orders j WHERE j.id = r.job_order_id)
       UNION ALL
       SELECT 'batch', b.id::text FROM wh_roll_batches b
        WHERE NOT EXISTS (SELECT 1 FROM wh_job_orders j WHERE j.id = b.job_order_id)`);
    for (const o of orphans) bad.push(`${o.k} ${o.v} points at a job order that is gone`);

    const badStatus = await query<any>(
      `SELECT 'roll' k, roll_no v, status FROM wh_rolls r
        WHERE NOT EXISTS (SELECT 1 FROM wh_statuses s
                           WHERE s.domain='roll' AND s.code = r.status)
       UNION ALL
       SELECT 'job order', serial, status FROM wh_job_orders j
        WHERE NOT EXISTS (SELECT 1 FROM wh_statuses s
                           WHERE s.domain='job_order' AND s.code = j.status)`);
    for (const b of badStatus) bad.push(`${b.k} ${b.v} has status "${b.status}"`);

    if (bad.length) fail('References and vocabulary', 'broken links or unknown statuses', bad);
    else pass('References and vocabulary', 'every reference resolves, every status is known');
  }

  /* ================================= extra: ledger corrections ===== */
  {
    /*
     * A correction adds rows and changes no stock.
     *
     * The ledger is append-only: a delete is a reversal, an edit is a
     * reversal plus a replacement, and the original stays. That is three
     * rows where there was one, and the **stock activity is still one
     * movement's worth** — so anything that counts rows instead of
     * quantities reads three times the traffic and no change in stock.
     *
     * What this checks is that each reversal actually cancels what it
     * reverses. A reversal that does not is worse than no reversal: the
     * balance is wrong and the ledger looks as though it has been put right.
     */
    const bad = await query<any>(
      `SELECT r.id,
              r.qty_in  AS rev_in,  r.qty_out  AS rev_out,
              o.qty_in  AS orig_in, o.qty_out  AS orig_out,
              (r.item_id      IS DISTINCT FROM o.item_id)      AS item_moved,
              (r.warehouse_id IS DISTINCT FROM o.warehouse_id) AS place_moved,
              (wh_location_key(r.location_id)
                 IS DISTINCT FROM wh_location_key(o.location_id)) AS loc_moved
         FROM wh_movements r
         JOIN wh_movements o ON o.id = r.reversal_of
        WHERE r.qty_in <> o.qty_out
           OR r.qty_out <> o.qty_in
           OR r.item_id IS DISTINCT FROM o.item_id
           OR r.warehouse_id IS DISTINCT FROM o.warehouse_id
           OR wh_location_key(r.location_id)
                IS DISTINCT FROM wh_location_key(o.location_id)
        LIMIT 20`);

    const counts = await one<any>(
      `SELECT COUNT(*) FILTER (WHERE role = 'reversal')::int reversals,
              COUNT(*) FILTER (WHERE role = 'reversed')::int reversed,
              COALESCE(SUM(net_qty) FILTER (WHERE role <> 'movement'), 0)::bigint net
         FROM wh_movement_effects`);

    if (bad.length) {
      fail('Corrections cancel what they reverse',
        `${bad.length} reversal(s) do not undo the movement they point at`,
        bad.map((b) => `${b.id}: reversal ${b.rev_in}/${b.rev_out} against `
          + `original ${b.orig_in}/${b.orig_out}`
          + (b.item_moved ? ' · different item' : '')
          + (b.place_moved || b.loc_moved ? ' · different place' : '')));
    } else if (Number(counts.reversals) !== Number(counts.reversed)) {
      /* The unique index makes this unreachable through the service; it
         would mean a reversal pointing at nothing, or two at one row. */
      fail('Corrections cancel what they reverse',
        `${counts.reversals} reversals against ${counts.reversed} reversed `
        + 'movements — they should be equal.');
    } else if (String(counts.net) !== '0') {
      fail('Corrections cancel what they reverse',
        `reversed movements and their reversals net to ${counts.net}, not 0`);
    } else {
      pass('Corrections cancel what they reverse',
        counts.reversals
          ? `${counts.reversals} correction(s), netting exactly 0 — the rows `
            + 'went up and the stock did not'
          : 'no corrections have been applied');
    }
  }

  /* ============================================ outstanding work === */
  {
    /*
     * Quarantine working is the system behaving correctly, so a row being in
     * it is not a fault. What is outstanding is a row nobody has DECIDED
     * about, and until 0065 there was no way to tell the two apart: the only
     * way to make this check green was to delete the evidence.
     *
     * So the count is of rows that are undecided, or decided with a
     * disposition that deliberately does not close the gate (`DEFER`).
     * Deciding is not the same as settling, or recording a decision would be
     * a way of passing reconciliation by assertion.
     */
    const q = await query<any>(
      `SELECT reason,
              COUNT(*) FILTER (WHERE disposition IS NULL)::int   undecided,
              COUNT(*) FILTER (WHERE disposition IS NOT NULL
                                 AND NOT settled)::int           deferred,
              COUNT(*) FILTER (WHERE settled)::int               settled
         FROM wh_quarantine_status
        WHERE run_id = $1
        GROUP BY reason
        ORDER BY 2 DESC, 1`, [run.id]);

    const open = q.reduce((n, r) => n + Number(r.undecided) + Number(r.deferred), 0);
    const settled = q.reduce((n, r) => n + Number(r.settled), 0);

    if (open) {
      fail('Quarantine is decided',
        `${open} quarantined rows have no settled disposition`
        + (settled ? ` (${settled} others do)` : ''),
        q.filter((r) => Number(r.undecided) + Number(r.deferred) > 0)
         .map((r) => `${r.reason}: ${r.undecided} undecided`
           + (Number(r.deferred) ? `, ${r.deferred} deferred` : '')));
    } else {
      pass('Quarantine is decided',
        settled
          ? `every one of the ${settled} quarantined rows has a recorded disposition`
          : 'nothing is in quarantine');
    }
  }

  /* ----------------------------------------------------------- report -- */
  console.log();
  for (const c of checks) {
    const mark = c.status === 'PASS' ? 'PASS' : c.status === 'FAIL' ? 'FAIL' : 'BLOCKED';
    console.log(`  [${mark.padEnd(7)}] ${c.name}`);
    console.log(`              ${c.detail}`);
    for (const r of (c.rows ?? []).slice(0, 20)) console.log(`                · ${r}`);
    if ((c.rows?.length ?? 0) > 20) {
      console.log(`                · … and ${c.rows!.length - 20} more`);
    }
  }

  const failed = checks.filter((c) => c.status === 'FAIL').length;
  const stuck = checks.filter((c) => c.status === 'BLOCKED').length;
  const passed = checks.filter((c) => c.status === 'PASS').length;

  console.log(`\n  ${passed} passed, ${failed} failed, ${stuck} blocked`);

  if (failed) {
    console.log(`\n  NOT READY — ${failed} check(s) failed.\n`);
  } else if (stuck) {
    /* Said plainly. The temptation at this point is to read "no failures" as
       "ready", and the two checks that cannot run are the two the cutover
       actually depends on. */
    console.log(
      `\n  NOT READY — everything that can be checked passes, but ${stuck} check(s)`
      + `\n  cannot run yet. The balance comparison is the cutover gate and it`
      + `\n  needs the Item Master. Do not read this as a clean run.\n`);
  } else {
    console.log(`\n  CLEAN.\n`);
  }

  await closeDb();
  process.exit(failed || stuck ? 1 : 0);
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
