/**
 * The production backfill, as one command.
 *
 *   # see exactly what would run, touching nothing
 *   node dist/modules/warehouse/migration/backfill.js --sku-files=a.csv,b.tsv
 *
 *   # run it
 *   node dist/modules/warehouse/migration/backfill.js --apply \
 *     --sku-files=/srv/import/products.csv,/srv/import/event1.tsv,/srv/import/event2.tsv \
 *     --out=/srv/backfill/2026-12-07 \
 *     --decided-by="<who approved the quarantine decisions>" \
 *     --confirm-production
 *
 * ## Why this exists
 *
 * Until now the backfill was twelve commands in a rehearsal script on one
 * laptop. Every one of them is correct and every one of them is separately
 * testable, which is why they stay separate — but the ORDER is load-bearing
 * and it is not written down anywhere the server can read. Items must exist
 * before the ledger can name them; the ledger must be in before the transform
 * can read balances off it; quarantine decisions must be recorded before
 * reconcile can tell a settled row from an open one. Running step 9 before
 * step 6 does not fail loudly, it imports less.
 *
 * So the order lives here, in the repository, and the night of the migration
 * is one command.
 *
 * ## What it does not do
 *
 * **It does not apply schema migrations.** Those run in the systemd unit's
 * ExecStartPre on every deploy and have already happened by the time anyone
 * logs in. This checks that they have, and refuses to start if the schema is
 * behind the code — a backfill into a half-migrated database is the one
 * failure that is genuinely painful to unwind.
 *
 * **It does not write to the spreadsheet.** Nothing in this directory can:
 * every migration command builds its Sheets client read-only, with a
 * read-only OAuth scope, and the two write methods refuse before they reach
 * the API. The Real workbook is read and nothing else.
 *
 * **It does not cut traffic over.** The read cutover (WAREHOUSE_READ_COMPARE,
 * then the reader swap) and the write cutover (WAREHOUSE_WRITES=postgres) are
 * configuration changes made afterwards, deliberately, once reconcile is
 * clean. This command ends with the evidence for that decision, not with the
 * decision.
 *
 * ## If a step fails
 *
 * It stops. Nothing after a failed step runs, the step's full output is in
 * `--out`, and `--from=<step>` resumes at that step once the cause is fixed.
 * Every step is idempotent — they are all written to be re-run — so resuming
 * at or before the failure is safe.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { query, one, closeDb } from '../../../common/db';
import {
  assertWriteAllowed, confirmsProduction, describeTarget,
} from './production-guard';

interface Step {
  /** What `--from=` and `--only=` match on. */
  name: string;
  /** The command file, beside this one. */
  file: string;
  /** Its arguments, given the run's options. */
  args: (o: Options) => string[];
  /** One line, printed before it runs. */
  what: string;
}

interface Options {
  apply: boolean;
  outDir: string;
  skuFiles: string;
  decidedBy: string;
  decisions: string;
  confirmProduction: boolean;
  /**
   * The import run the ledger step imports.
   *
   * Set from `--run=` or, normally, from the extract this same invocation
   * just performed. `backfill-ledger` refuses to run against production
   * without it, and rightly: left to resolve the newest matching run itself
   * it can import a population nobody reviewed. The orchestrator is the one
   * thing that knows, for certain, which run it created.
   */
  runId: string;
}

/**
 * The order, and the reason for it.
 *
 * Read top to bottom: each step needs what the one above it wrote.
 */
const STEPS: Step[] = [
  {
    name: 'extract',
    file: 'extract.ts',
    /* `--source` is provenance: every run records which workbook it read so
       no count can later be quoted as a baseline without it. The real
       migration is a production extract; a rehearsal is not, and saying so
       is the difference between evidence and a number. */
    args: (o) => (o.confirmProduction ? ['--source=production'] : []),
    what: 'read every tab of the Real workbook into wh_import_rows, verbatim',
  },
  {
    name: 'skus',
    file: 'import-skus.ts',
    /* The three exports are commercial data, kept out of Git and out of
       every release. They are placed on the server by hand and named here;
       there is deliberately no default path. */
    args: (o) => ['--apply', `--files=${o.skuFiles}`],
    what: 'adopt the existing SKUs into the Item Master, unchanged',
  },
  {
    name: 'identity',
    file: 'reconcile-item-identity.ts',
    args: () => ['--apply'],
    what: 'settle which catalogue rows are the same item',
  },
  {
    name: 'names',
    file: 'item-name-mapping.ts',
    /* `--run=` decides which table the decisions are written to, because a
       rehearsal's are kept apart from the real ones. Without it the command
       falls back to the newest run, which is right only by luck. */
    args: (o) => ['--apply-confirmed',
      ...(o.runId ? [`--run=${o.runId}`] : [])],
    what: 'map the ledger\'s item names onto the catalogue',
  },
  {
    name: 'historical-items',
    file: 'create-historical-items.ts',
    args: () => ['--apply'],
    what: 'create the items that exist only in history, so no movement is orphaned',
  },
  {
    name: 'items-tab',
    file: 'map-sheet-items.ts',
    /* After `historical-items`, because it attaches names and attributes to
       items that must already be there. */
    args: (o) => ['--apply', `--out=${join(o.outDir, 'review')}`],
    what: 'attach the Items tab\'s names, codes, costs and coding keys',
  },
  {
    name: 'names-again',
    file: 'item-name-mapping.ts',
    /* A second pass, and not a belt-and-braces one: the first pass runs
       before the Items tab has contributed its aliases, so names that only
       that tab can resolve are still unmapped when it finishes. */
    args: (o) => ['--apply-confirmed',
      ...(o.runId ? [`--run=${o.runId}`] : [])],
    what: 'map the names the Items tab has only now made resolvable',
  },
  {
    name: 'ledger',
    file: 'backfill-ledger.ts',
    args: (o) => ['--apply', `--json=${join(o.outDir, 'ledger.json')}`,
      ...(o.runId ? [`--run=${o.runId}`] : [])],
    what: 'post every historical movement into wh_movements',
  },
  {
    name: 'transform',
    file: 'transform.ts',
    args: () => [],
    what: 'build rolls, job orders, fabrics and settings from the staged tabs',
  },
  {
    name: 'serials',
    file: 'seed-serials.ts',
    /* After the transform, because it counts the job orders and rolls the
       transform created, and before reconcile, which checks its work. */
    args: () => [],
    what: 'move every serial counter past the highest number already issued',
  },
  {
    name: 'quarantine',
    file: 'quarantine-decisions.ts',
    args: (o) => [
      `--apply=${resolve(o.decisions)}`,
      `--decided-by=${o.decidedBy}`,
      `--out=${join(o.outDir, 'review')}`,
    ],
    what: 'record the decision taken on every quarantined row',
  },
  {
    name: 'reconcile',
    file: 'reconcile.ts',
    args: () => [],
    what: 'prove the result against the workbook — this is the gate',
  },
];

/* ------------------------------------------------------------- running -- */

/**
 * What a step is actually invoked with.
 *
 * `--confirm-production` goes to every step, not just the one that asked for
 * it. Each writing command has its own guard and each wants the flag typed
 * out; typing it once on the orchestrator is the deliberate act, and leaving
 * a step without it would stop the migration eleven steps in with a refusal
 * that reads like a bug. Commands that have no use for it ignore it.
 */
const stepArgs = (step: Step, o: Options): string[] => [
  ...step.args(o),
  ...(o.confirmProduction ? ['--confirm-production'] : []),
];

/**
 * Run a sibling command the same way this one is being run.
 *
 * `__filename` ends `.ts` under tsx and `.js` under node, and the steps are
 * compiled alongside this file. Deriving the runtime rather than hardcoding
 * one means the rehearsal on a laptop and the run on the server take exactly
 * the same path through exactly the same list.
 */
function runStep(step: Step, o: Options): { ok: boolean; output: string } {
  const compiled = __filename.endsWith('.js');
  const file = join(__dirname, compiled ? step.file.replace(/\.ts$/, '.js') : step.file);
  const argv = stepArgs(step, o);

  /*
   * Never through a shell.
   *
   * `shell: true` joins the arguments back into one command line and lets
   * the shell re-split them, so `--files=.../products_with_sku (1).csv`
   * arrives at the step as two arguments and the import fails with a file
   * it was never given. The SKU exports are named by hand on the night and
   * at least one of them has a space in it today.
   *
   * Under tsx, that means resolving tsx's own entry point and running it
   * with this process's node rather than going out to `npx`, which is a
   * `.cmd` on Windows and needs a shell to find.
   */
  const r = compiled
    ? spawnSync(process.execPath, [file, ...argv], { encoding: 'utf8' })
    : spawnSync(process.execPath,
      [require.resolve('tsx/cli'), file, ...argv], { encoding: 'utf8' });

  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { ok: r.status === 0, output };
}

const tail = (s: string, n: number) =>
  s.trimEnd().split(/\r?\n/).slice(-n).join('\n');

/* ------------------------------------------------------------ the gate -- */

/**
 * Refuse a backfill into a database the code has outrun.
 *
 * Counts the .sql files beside the runner against `core_migrations`. A
 * deploy applies them in ExecStartPre, so a shortfall here means the release
 * did not finish — and the steps below would then fail one at a time, deep
 * in, with a missing-column error rather than a sentence.
 */
async function schemaIsCurrent():
Promise<{ ok: boolean; have: number; want: number; note: string }> {
  const dir = join(__dirname, '..', '..', '..', 'db', 'migrations');

  /*
   * The ledger table may not exist at all, which is a different answer from
   * "it exists and is behind" and has a different cause: a database that has
   * never been migrated, rather than a release that stopped halfway. Asked
   * separately, because querying it straight gives `relation
   * "core_migrations" does not exist` -- a PostgreSQL error, thrown past
   * this gate, printed without any of the context the gate exists to add.
   * That is the message an operator would get for running this before the
   * first deploy, which is exactly the mistake worth catching well.
   */
  const ledgerExists = Boolean((await one<any>(
    `SELECT to_regclass('public.core_migrations') AS t`))?.t);
  if (!ledgerExists) {
    return { ok: false, have: 0, want: 0,
      note: 'this database has no core_migrations table, so no migration has '
        + 'ever run against it. Deploy first -- the service unit applies the '
        + 'schema in ExecStartPre -- or run the migrator by hand.' };
  }

  const have = Number((await one<any>(
    `SELECT COUNT(*)::int AS n FROM core_migrations`))?.n ?? 0);

  /*
   * A missing directory is a release that did not finish, not a crash.
   *
   * The .sql files are data the runner reads at runtime, not code the
   * compiler bundles, so `release.sh` copies them in as a separate step and
   * warns if it cannot. Compiling locally with `npm run build` does not,
   * which is why this is reachable off the server too. Either way the
   * honest answer is "I cannot tell", and an ENOENT stack is not that.
   */
  if (!existsSync(dir)) {
    return { ok: false, have, want: 0,
      note: `no migration files at ${dir} — the release did not stage them` };
  }

  const want = readdirSync(dir).filter((f) => f.endsWith('.sql')).length;
  return { ok: have >= want, have, want, note: '' };
}

/* --------------------------------------------------------------- main -- */

async function main() {
  const argv = process.argv.slice(2);
  const get = (n: string, fallback = '') => {
    const hit = argv.find((a) => a.startsWith(`--${n}=`));
    return hit === undefined ? fallback : hit.slice(hit.indexOf('=') + 1);
  };

  const o: Options = {
    apply: argv.includes('--apply'),
    outDir: get('out', join(process.cwd(), 'backfill-output')),
    skuFiles: get('sku-files'),
    decidedBy: get('decided-by'),
    decisions: get('decisions',
      '../../docs/warehouse-migration/review/quarantine-decisions.real-workbook.json'),
    confirmProduction: confirmsProduction(argv),
    runId: get('run'),
  };

  const from = get('from');
  const only = get('only');
  let steps = STEPS;
  if (only) steps = STEPS.filter((s) => s.name === only);
  else if (from) {
    const at = STEPS.findIndex((s) => s.name === from);
    if (at < 0) throw new Error(`No step called "${from}". Steps: `
      + STEPS.map((s) => s.name).join(', '));
    steps = STEPS.slice(at);
  }

  const guard = await assertWriteAllowed(
    o.apply, o.confirmProduction, 'run the warehouse backfill into');

  console.log('\nWarehouse backfill');
  console.log(`  database     ${describeTarget(guard)}`);
  console.log(`  steps        ${steps.map((s) => s.name).join(' -> ')}`);
  console.log(`  output       ${o.outDir}`);
  console.log(`  decisions    ${resolve(o.decisions)}`);
  console.log(`  mode         ${o.apply ? 'APPLY' : 'plan only, nothing runs'}`);

  /* Both are needed before anything is written, and finding out at step 2
     or step 11 wastes a maintenance window. */
  const missing: string[] = [];
  if (!o.skuFiles) {
    missing.push('--sku-files=  the SKU exports, placed on the server by hand');
  }
  if (!o.decidedBy) {
    missing.push('--decided-by= who approved the quarantine decisions');
  }
  /*
   * The decisions file is in the repository, not in the release directory:
   * a release carries `dist/` and its production dependencies, and nothing
   * from `docs/`. The default path below is right when this is run from
   * `apps/api` in a checkout and wrong everywhere else, so it is resolved
   * and checked here rather than failing at step 11 of 12.
   */
  const decisionsPath = resolve(o.decisions);
  if (!existsSync(decisionsPath)) {
    missing.push(`--decisions=  not found at ${decisionsPath}`);
  }
  if (missing.length) {
    console.log('\n  Missing:');
    for (const m of missing) console.log(`    ${m}`);
    if (o.apply) {
      throw new Error('Refusing to start without those. See the header.');
    }
  }

  const schema = await schemaIsCurrent();
  console.log(`  schema       ${schema.have} of ${schema.want} migrations applied`
    + (schema.ok ? '' : `   ** ${schema.note || 'BEHIND'} **`));
  if (o.apply && !schema.ok) {
    throw new Error(schema.note
      ? `Refusing to backfill: ${schema.note}.`
      : `Refusing to backfill: ${schema.want - schema.have} migration(s) have `
        + 'not been applied. The release applies them in ExecStartPre; if the '
        + 'service is up and these are missing, the deploy did not finish.');
  }

  if (!o.apply) {
    console.log('\n  It would run, in this order:\n');
    for (const [i, s] of steps.entries()) {
      console.log(`  ${String(i + 1).padStart(2)}. ${s.name.padEnd(17)} ${s.what}`);
      console.log(`      ${s.file} ${stepArgs(s, o).join(' ')}`);
    }
    console.log('\n  Nothing was run. Re-run with --apply.\n');
    await closeDb();
    return;
  }

  mkdirSync(o.outDir, { recursive: true });
  const started = Date.now();
  const done: Array<{ name: string; ok: boolean; seconds: number }> = [];

  for (const [i, s] of steps.entries()) {
    const at = Date.now();
    console.log(`\n${'='.repeat(64)}`);
    console.log(`${String(i + 1).padStart(2)}/${steps.length}  ${s.name} — ${s.what}`);
    console.log('='.repeat(64));

    /*
     * Pin the run before the ledger reads it.
     *
     * After `extract` there is a new run and it is the one to import. On a
     * resume (`--from=ledger`) there is not, so the id has to come from
     * `--run=` or, off production, from the newest run — and on production
     * the absence of one is a refusal rather than a guess, which is the
     * whole point of the guard in backfill-ledger.
     */
    if (s.name === 'ledger' && !o.runId) {
      const newest = await one<any>(
        `SELECT id FROM wh_import_runs ORDER BY started_at DESC LIMIT 1`);
      if (guard.looksProduction) {
        throw new Error(
          'Refusing to import without a run id. This invocation did not '
          + 'run the extract, so pass --run=<id> — the one the approved '
          + 'Pre-Backfill Report printed.');
      }
      o.runId = newest?.id ?? '';
    }

    const { ok, output } = runStep(s, o);

    /* The extract has just created the run the ledger must import. */
    if (s.name === 'extract' && ok) {
      o.runId = (await one<any>(
        `SELECT id FROM wh_import_runs ORDER BY started_at DESC LIMIT 1`))?.id ?? '';
      console.log(`
  import run: ${o.runId}`);
    }
    const seconds = Math.round((Date.now() - at) / 1000);
    const log = join(o.outDir, `${String(i + 1).padStart(2, '0')}-${s.name}.txt`);
    writeFileSync(log, output, 'utf8');
    console.log(tail(output, ok ? 18 : 40));
    console.log(`\n  [${ok ? 'ok' : 'FAILED'}] ${seconds}s — full output: ${log}`);
    done.push({ name: s.name, ok, seconds });

    if (!ok) {
      console.log(`\n  Stopped at "${s.name}". Nothing after it ran.`);
      console.log(`  Fix the cause, then resume:  --from=${s.name}\n`);
      await closeDb();
      process.exit(1);
    }
  }

  /* The figures somebody has to be able to quote afterwards. */
  const counts = await query<any>(
    `SELECT 'movements' t, COUNT(*)::int n FROM wh_movements
     UNION ALL SELECT 'balances',   COUNT(*)::int FROM wh_balances
     UNION ALL SELECT 'items',      COUNT(*)::int FROM cat_items
     UNION ALL SELECT 'rolls',      COUNT(*)::int FROM wh_rolls
     UNION ALL SELECT 'job orders', COUNT(*)::int FROM wh_job_orders
     UNION ALL SELECT 'quarantined, undecided', COUNT(*)::int
       FROM wh_import_quarantine q
      WHERE NOT EXISTS (SELECT 1 FROM wh_quarantine_decisions d
                         WHERE d.tab = q.tab AND d.source_row = q.source_row
                           AND d.reason = q.reason)`);

  console.log(`\n${'='.repeat(64)}`);
  console.log(`Backfill complete in ${Math.round((Date.now() - started) / 60000)} min`);
  console.log('='.repeat(64));
  for (const c of counts) console.log(`  ${String(c.t).padEnd(24)} ${c.n}`);
  console.log(`\n  Evidence for the next stage is in ${o.outDir}.`);
  console.log('  Read 12-reconcile.txt before changing any traffic setting.\n');

  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
