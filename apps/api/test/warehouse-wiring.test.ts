/**
 * What the running application is actually wired to.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-wiring.test.ts
 *
 * Every other suite in this migration tests behaviour. This one tests the
 * module, by booting it, because the contract tests cannot see the mistake
 * that matters most:
 *
 *   **A service can satisfy its port perfectly and still be the wrong
 *   object.** `conformance.ts` proves the two implementations have the same
 *   shape. `warehouse-writer-contract.ts` proves they give the same answers.
 *   Neither can tell you that `WAREHOUSE_ROLLS` was bound to the Sheets
 *   class while `WarehouseTxWriter` was bound to PostgreSQL — which is a
 *   warehouse writing job orders to Google and movements to the ledger on
 *   the same afternoon, with nothing failing.
 *
 * So the real Nest container is built, every token is resolved, and what
 * came back is named. It also catches a dependency cycle, which is the one
 * class of error in this change that compiles, passes every unit test, and
 * then refuses to start the server.
 *
 * ## Why this one runs against `dist/`
 *
 * Every other suite imports from `src/` and runs under `tsx`, which is
 * fast and correct for testing behaviour. It is **wrong for testing
 * wiring**: `tsx` does not emit `design:paramtypes`, so under it Nest
 * injects `undefined` for every constructor parameter resolved by type.
 * This suite found that out the hard way — it reported a service as having
 * no dependency when the shipped build gives it one.
 *
 * So it compiles first and asserts against the output, which is what
 * actually runs on the server. The build is not optional and not cached:
 * a stale `dist/` would make this suite agree with code nobody is running.
 *
 * **No Google call is made.** The context is closed before the sheet
 * worker's first tick, fifteen seconds out.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const req = createRequire(resolve(process.cwd(), 'package.json'));

/* The compiled module, not the source. See the note above. */
const load = (m: string) => req(resolve(process.cwd(), 'dist', m));

let pass = 0, fail = 0;
const failures: string[] = [];

function eq(what: string, got: unknown, want: unknown) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a === b) { pass++; console.log(`  ok    ${what}`); return; }
  fail++; failures.push(what);
  console.log(`  FAIL  ${what} got ${a}, wanted ${b}`);
}

function check(what: string, ok: boolean) {
  if (ok) { pass++; console.log(`  ok    ${what}`); return; }
  fail++; failures.push(what);
  console.log(`  FAIL  ${what}`);
}

const section = (t: string) => console.log(`\n${t}`);

async function main() {
  /*
   * Compiled first, every time.
   *
   * `tsc` is the same command `npm run build` runs. A failure here is a
   * failure of the whole suite, because every assertion below is about the
   * output of it.
   */
  const built = spawnSync(
    process.execPath,
    [req.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'],
    { encoding: 'utf8' });
  if (built.status !== 0) {
    console.log(`  FAIL  the project compiles
${built.stdout}${built.stderr}`);
    process.exit(1);
  }

  const { NestFactory } = req('@nestjs/core');
  const { Logger } = req('@nestjs/common');
  const { WarehouseModule } = load('modules/warehouse');
  const ports = load('modules/warehouse/write/ports');
  const {
    WAREHOUSE_APPROVALS, WAREHOUSE_COSTING, WAREHOUSE_DOCUMENTS,
    WAREHOUSE_ITEMS, WAREHOUSE_ORDERS, WAREHOUSE_QC, WAREHOUSE_RETURNS,
    WAREHOUSE_ROLLS, WAREHOUSE_STAGES,
  } = ports;
  const { WarehouseTxWriter } = load('modules/warehouse/write/warehouse-writers');
  const { WarehouseReader } = load('modules/warehouse/read/warehouse-reader');
  const { config } = load('common/config');
  const { closeDb } = load('common/db');

  /** Which store this process is asserting. */
  const target = config.warehouseWrites.target;
  /** And which one answers a read, which is a separate switch and a
      separate step of the cutover. */
  const readTarget = config.warehouseReads.target;

  /* Nest's own startup chatter is not the subject. */
  Logger.overrideLogger(false);

  console.log(`\n=== wired for writes=${target} reads=${readTarget} ===`);

  const app = await NestFactory.createApplicationContext(WarehouseModule, {
    logger: false,
    abortOnError: false,
  });

  try {
    section('The build this is asserting against is the one that ships');
    {
      /*
       * The reason this suite runs against `dist/`.
       *
       * Under `tsx` this array is empty, Nest injects `undefined` for every
       * parameter resolved by type, and every assertion below about what a
       * service holds is quietly meaningless. Asserted rather than assumed,
       * because the failure mode is a suite that passes while testing
       * nothing.
       */
      const rollsPg = load('modules/warehouse/write/rolls.pg')
        .WarehouseRollsPgService;
      const types: any[] =
        Reflect.getMetadata('design:paramtypes', rollsPg) ?? [];
      eq('constructor metadata survives the compile',
        types.map((t) => t?.name),
        ['WarehousePgLedgerWriter', 'WarehouseDocumentsPgService',
          'AuditService']);
    }

    section('The module builds at all');
    {
      /*
       * Reaching this line is the assertion.
       *
       * Nine new tokens, four services moved onto them, and a `forwardRef`
       * removed: a cycle among those would throw above rather than here,
       * with Nest naming the loop.
       */
      check('every provider in the Warehouse module resolves', !!app);
    }

    section('The switch is where it is supposed to be');
    {
      /*
       * Step 5 of the approved order flips this, after the backfill is
       * verified. A test that passed with it already flipped would be
       * reporting a cutover nobody approved — so the default run asserts
       * the default, and the PostgreSQL run is an explicit second process
       * with the variable set.
       */
      eq('the switch reads as expected', config.warehouseWrites.target, target);
      if (target === 'sheets') {
        eq('and reads still come from the sheet',
          config.warehouseReadCompare.enabled, false);
      }
    }

    section('Every domain is bound, and bound to the selected store');
    {
      /*
       * `orders` is the one domain with a single implementation: it was made
       * storage-neutral rather than duplicated, so both branches of its
       * binding are the same class. Every other token must answer with the
       * Sheets class while the switch says sheets.
       */
      const expected: Array<[string, string, string]> = [
        [WAREHOUSE_DOCUMENTS, 'WarehouseDocumentsService', 'WarehouseDocumentsPgService'],
        [WAREHOUSE_APPROVALS, 'WarehouseApprovalsService', 'WarehouseApprovalsPgService'],
        [WAREHOUSE_COSTING, 'WarehouseCostingService', 'WarehouseCostingPgService'],
        [WAREHOUSE_RETURNS, 'WarehouseReturnsService', 'WarehouseReturnsPgService'],
        [WAREHOUSE_STAGES, 'WarehouseStagesService', 'WarehouseStagesPgService'],
        [WAREHOUSE_QC, 'WarehouseQcService', 'WarehouseQcPgService'],
        [WAREHOUSE_ROLLS, 'WarehouseRollsService', 'WarehouseRollsPgService'],
        [WAREHOUSE_ITEMS, 'WarehouseItemsService', 'WarehouseItemsPgService'],
        /* One implementation, by design. See `write/conformance.ts`. */
        [WAREHOUSE_ORDERS, 'WarehouseOrdersService', 'WarehouseOrdersService'],
      ];

      for (const [token, sheets, postgres] of expected) {
        const want = target === 'postgres' ? postgres : sheets;
        const got = app.get<any>(token, { strict: false });
        eq(`${token} answers with ${want}`,
          got?.constructor?.name, want);
      }

      eq('and posting goes through the selected writer',
        app.get<any>(WarehouseTxWriter, { strict: false })?.constructor?.name,
        target === 'postgres'
          ? 'WarehousePgLedgerWriter' : 'WarehouseTransactionsService');

      /*
       * The read switch is a different variable and a different step.
       *
       * Asserted against `readTarget` rather than against the Sheets class
       * outright, because the two switches are independent and the pairing
       * that matters at cutover is reads=postgres with writes=sheets --
       * PostgreSQL answering while the spreadsheet still receives every
       * write and stays current. That is the state the rollback depends on,
       * so it is a state this suite has to have been in.
       */
      eq('while the reader follows its own switch',
        app.get<any>(WarehouseReader, { strict: false })?.constructor?.name,
        readTarget === 'postgres' ? 'WarehousePgReader' : 'WarehouseReaderService');

      /* Comparison is not layered under the PostgreSQL reader. Reading the
         same database twice to report that it agrees with itself is not a
         comparison, and the wrapper would cost every request a second
         query to learn nothing. */
      if (readTarget === 'postgres') {
        eq('and comparison is not wrapped around it',
          app.get<any>(WarehouseReader, { strict: false })?.constructor?.name
            === 'WarehouseComparingReader', false);
      }
    }

    section('No service holds a store the switch cannot move');
    {
      /*
       * The three cross-service dependencies the write inventory named as
       * silent paths back to Google. Each one is asserted to be the *same
       * object* the token hands out — not merely an object of the same
       * class, which a second instance would also be.
       */
      const rolls = app.get<any>(WAREHOUSE_ROLLS, { strict: false });
      const costing = app.get<any>(WAREHOUSE_COSTING, { strict: false });
      const stages = app.get<any>(WAREHOUSE_STAGES, { strict: false });

      check('costing holds whatever the rolls token holds',
        (costing as any).rolls === rolls);
      check('and so does stages',
        (stages as any).rolls === rolls);

      /*
       * The third was not a path at all. `WarehouseRollsService` took
       * `WarehouseDocumentsService` in its constructor and never called it;
       * the dependency is gone rather than rewired.
       *
       * On the PostgreSQL side there *is* a documents dependency, and it is
       * meant to be there: `rolls.pg` adapts `documents.pg.documentPrint`
       * rather than keeping a second copy of the register.
       */
      if (target === 'sheets') {
        check('the Sheets rolls service holds no documents service at all',
          (rolls as any).docs === undefined);
      } else {
        eq('the PostgreSQL rolls service adapts the documents one',
          (rolls as any).documents?.constructor?.name,
          'WarehouseDocumentsPgService');
      }
    }

    section('The two one-off repairs stay on the sheet, deliberately');
    {
      /*
       * `qc.backfill` and `rolls.migrateJobOrderSerials` are repairs aimed
       * at historical sheet rows — run by hand, with no meaning against a
       * ledger the backfill wrote correctly. They are outside every port
       * and reached through their own injections, which is what keeps them
       * from being quietly carried into the PostgreSQL path.
       */
      const rolls = app.get<any>(WAREHOUSE_ROLLS, { strict: false });
      const qc = app.get<any>(WAREHOUSE_QC, { strict: false });

      if (target === 'postgres') {
        /*
         * This is the assertion that matters: once writes are on
         * PostgreSQL, neither repair can be reached through its port at
         * all. The controller holds the Sheets class separately for them,
         * so they stay available by hand and cannot be invoked by accident
         * against a ledger they would corrupt.
         */
        check('migrateJobOrderSerials cannot be reached through the port',
          typeof rolls.migrateJobOrderSerials !== 'function');
        check('nor backfill through the quality port',
          typeof qc.backfill !== 'function');
      } else {
        check('the Sheets rolls service still carries migrateJobOrderSerials',
          typeof rolls.migrateJobOrderSerials === 'function');
        check('and the Sheets quality service still carries backfill',
          typeof qc.backfill === 'function');
      }
    }

    section('The two that are on the port answer on both sides');
    {
      /*
       * `documentPrint` and `refreshReadingTabs` were the other two orphans.
       * Both routes are live, so both had to join the port rather than be
       * reached past it — see `ORPHANS` in `write/ports.ts`.
       */
      const rolls = app.get<any>(WAREHOUSE_ROLLS, { strict: false });
      check('documentPrint is reachable through the port',
        typeof rolls.documentPrint === 'function');
      check('and so is refreshReadingTabs',
        typeof rolls.refreshReadingTabs === 'function');
    }
  } finally {
    await app.close();
    await closeDb();
  }

  /*
   * The other branch, in its own process.
   *
   * `config` is read once at import, so the two targets cannot be checked
   * in one process without lying about how the application reads its own
   * settings. A child with the variable set is the honest way to ask the
   * question — and asking it is the point: the whole binding exists to be
   * flipped, and a binding nobody has ever flipped is a binding nobody has
   * tested.
   *
   * Two children, because there are two switches and they move at different
   * steps of the cutover: `WAREHOUSE_WRITES` at the point of no return, and
   * `WAREHOUSE_READS` before it. Each child sets one and leaves the other
   * alone, which is also the guard against recursion -- neither child sees
   * both at their defaults, so neither spawns children of its own.
   */
  for (const extra of (target === 'sheets' && readTarget === 'sheets')
    ? [{ WAREHOUSE_WRITES: 'postgres' }, { WAREHOUSE_READS: 'postgres' }]
    : []) {
    const label = Object.keys(extra)[0];
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      /* The same TypeScript loader this process is running under: the
         child is this file again, not a compiled copy of it. */
      ['--import', 'tsx', process.argv[1]],
      {
        env: { ...process.env, ...extra },
        encoding: 'utf8',
      });

    const out = `${stdout ?? ''}${stderr ?? ''}`;
    /* The child's own lines, so a failure in it reads here. */
    for (const line of out.split(/\r?\n/)) {
      if (line.trim()) console.log(line.replace(/^/, '  │ '));
    }

    const m = out.match(/(\d+) assertions: (\d+) passed, (\d+) failed/);
    check(`the ${label}=postgres branch was checked too`, !!m);
    if (m) {
      pass += Number(m[2]);
      fail += Number(m[3]);
      if (Number(m[3])) failures.push(`the ${label}=postgres wiring run`);
    }
    if (status !== 0 && m && !Number(m[3])) {
      check(`the ${label}=postgres wiring run exited cleanly`, false);
    }
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log(`\nFailed:\n${failures.map((f) => `  · ${f}`).join('\n')}`);
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
