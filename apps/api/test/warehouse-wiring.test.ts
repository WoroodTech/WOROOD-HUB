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
 *   object.** Nothing a shape check or a behaviour check can see tells you
 *   that `WAREHOUSE_ROLLS` was bound to the Sheets class while
 *   `WarehouseTxWriter` was bound to PostgreSQL — which is a warehouse
 *   writing job orders to Google and movements to the ledger on the same
 *   afternoon, with nothing failing.
 *
 *   That particular mistake is no longer possible: the Sheets classes are
 *   deleted, and this suite now asserts their absence from disk as well as
 *   from the module graph. What it still catches is the next version of it
 *   — a provider bound to something other than the class the module's own
 *   list names.
 *
 * ## What it asserts now
 *
 * It used to check that each of two implementations was selected by the
 * switch that chose it. There is no switch and there is no second
 * implementation: after the cutover on 9 December 2026 the Sheets classes
 * were unregistered, and `WAREHOUSE_READS`, `WAREHOUSE_WRITES` and
 * `WAREHOUSE_READ_COMPARE` were deleted from `common/config.ts`.
 *
 * So the question changed from *"did the switch pick the right one?"* to
 * *"can anything reach the other one at all?"* — and that is a question with
 * a mechanical answer. After the container is built, `require.cache` holds
 * exactly the modules the application loaded. If no Sheets module is in it,
 * nothing can have constructed one, whatever the environment says.
 *
 * The second process is still here and does more than it used to: it sets
 * **every retired variable at once**, to the most dangerous value each ever
 * had, and asserts the wiring is identical. A stale `api.env` on a server
 * somewhere is the realistic version of that, and it must do nothing.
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
 * **No Google call is made, and none is possible.** That is the point.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';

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

function check(what: string, ok: boolean, detail = '') {
  if (ok) { pass++; console.log(`  ok    ${what}`); return; }
  fail++; failures.push(what);
  console.log(`  FAIL  ${what} ${detail}`);
}

const section = (t: string) => console.log(`\n${t}`);

/**
 * The Warehouse files that talked to Google.
 *
 * Every one of them is deleted. This list is kept, pointed at the source
 * tree as well as at `dist`, because "it is not loaded" and "it does not
 * exist" are different claims and the second is the one now being made.
 *
 * `sheets/tabs.ts` and `sheets/warehouse-sheet.client.ts` are deliberately
 * not here. They are tab names, column positions and a read-only reader,
 * kept for the one-off commands under `migration/`; nothing in the running
 * service imports either, which is asserted below.
 */
const DELETED_SHEET_FILES = [
  'sheets/warehouse-reader.service',
  'sheets/warehouse-queue.service',
  'sheets/warehouse-worker',
  'sheets/parse-date',
  'read/warehouse-comparing.reader',
  'read/comparison',
  'write/conformance',
  'transactions.service',
  'rolls.service',
  'qc.service',
  'stages.service',
  'returns.service',
  'items.service',
  'documents.service',
  'approvals.service',
  'costing.service',
];

/** Everything the environment used to be able to say about Warehouse storage. */
const RETIRED_VARIABLES = {
  WAREHOUSE_WRITES: 'sheets',
  WAREHOUSE_READS: 'sheets',
  WAREHOUSE_READ_COMPARE: 'on',
  WAREHOUSE_SHEETS_MODE: 'live',
};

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
  const warehouse = load('modules/warehouse');
  const { WarehouseModule, WarehouseController } = warehouse;
  const {
    WAREHOUSE_APPROVALS, WAREHOUSE_COSTING, WAREHOUSE_DOCUMENTS,
    WAREHOUSE_ITEMS, WAREHOUSE_ORDERS, WAREHOUSE_QC, WAREHOUSE_RETURNS,
    WAREHOUSE_ROLLS, WAREHOUSE_STAGES,
  } = load('modules/warehouse/write/ports');
  const { WarehouseTxWriter } = load('modules/warehouse/write/warehouse-writers');
  const { WarehouseReader } = load('modules/warehouse/read/warehouse-reader');
  const { config } = load('common/config');
  const { closeDb } = load('common/db');

  /** Set by the child process, which exists to prove they change nothing. */
  const hostile = process.env.WAREHOUSE_WIRING_HOSTILE_ENV === 'true';

  /* Nest's own startup chatter is not the subject. */
  Logger.overrideLogger(false);

  console.log(`\n=== PostgreSQL only${hostile
    ? ', with every retired variable set to its worst value' : ''} ===`);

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
      check('every provider in the Warehouse module resolves', !!app);
    }

    section('There is no switch left to set');
    {
      /*
       * The variables are not merely ignored — the keys they were read into
       * do not exist. A branch on `config.warehouseWrites.target` would now
       * be a compile error rather than a dormant code path, which is the
       * difference between a decision removed and a decision defaulted.
       */
      check('config has no warehouseWrites',
        (config as any).warehouseWrites === undefined);
      check('config has no warehouseReads',
        (config as any).warehouseReads === undefined);
      check('config has no warehouseReadCompare',
        (config as any).warehouseReadCompare === undefined);

      /* And the credential block with them. The migration commands read
         the two values straight from the environment, where they are
         used; a value the service never consults does not belong in the
         service's configuration. */
      check('config has no warehouseSheets',
        (config as any).warehouseSheets === undefined);

      /* Finance's own block is a different workbook and a different team. */
      check('and Finance still has its own, untouched',
        typeof (config as any).sheets?.spreadsheetId === 'string');
    }

    section('Every domain answers with the PostgreSQL class');
    {
      const expected: Array<[string, string]> = [
        [WAREHOUSE_DOCUMENTS, 'WarehouseDocumentsPgService'],
        [WAREHOUSE_APPROVALS, 'WarehouseApprovalsPgService'],
        [WAREHOUSE_COSTING, 'WarehouseCostingPgService'],
        [WAREHOUSE_RETURNS, 'WarehouseReturnsPgService'],
        [WAREHOUSE_STAGES, 'WarehouseStagesPgService'],
        [WAREHOUSE_QC, 'WarehouseQcPgService'],
        [WAREHOUSE_ROLLS, 'WarehouseRollsPgService'],
        [WAREHOUSE_ITEMS, 'WarehouseItemsPgService'],
        /* Storage-neutral, and the one domain that never needed a
           second implementation: it reads orders from `sd_orders` and
           posts through `WarehouseTxWriter`. */
        [WAREHOUSE_ORDERS, 'WarehouseOrdersService'],
      ];

      for (const [token, want] of expected) {
        eq(`${token} answers with ${want}`,
          app.get<any>(token, { strict: false })?.constructor?.name, want);
      }

      eq('posting goes to the ledger writer',
        app.get<any>(WarehouseTxWriter, { strict: false })?.constructor?.name,
        'WarehousePgLedgerWriter');
      eq('and a read is answered from PostgreSQL',
        app.get<any>(WarehouseReader, { strict: false })?.constructor?.name,
        'WarehousePgReader');
    }

    section('No service holds a store the module cannot see');
    {
      /*
       * The cross-service dependencies the write inventory named as silent
       * paths back to Google. Each is asserted to be the *same object* the
       * token hands out — not merely an object of the same class, which a
       * second instance would also be.
       */
      const rolls = app.get<any>(WAREHOUSE_ROLLS, { strict: false });
      const costing = app.get<any>(WAREHOUSE_COSTING, { strict: false });
      const stages = app.get<any>(WAREHOUSE_STAGES, { strict: false });

      check('costing holds whatever the rolls token holds',
        costing.rolls === rolls);
      check('and so does stages', stages.rolls === rolls);

      /* `rolls.pg` adapts `documents.pg.documentPrint` rather than keeping a
         second copy of the register. */
      eq('the rolls service adapts the documents one',
        rolls.documents?.constructor?.name, 'WarehouseDocumentsPgService');
    }

    section('The sheet-only operations are gone from the port and the routes');
    {
      /*
       * `qc.backfill` and `rolls.migrateJobOrderSerials` were one-off
       * repairs aimed at historical sheet rows. They were reached by
       * injecting the Sheets class past the port, which is exactly the
       * shape this change exists to remove. Neither the method nor the
       * route survives.
       */
      const rolls = app.get<any>(WAREHOUSE_ROLLS, { strict: false });
      const qc = app.get<any>(WAREHOUSE_QC, { strict: false });

      check('migrateJobOrderSerials is not on the rolls port',
        typeof rolls.migrateJobOrderSerials !== 'function');
      check('backfill is not on the quality port',
        typeof qc.backfill !== 'function');

      const gone = [
        'sheetStatus', 'sheetHealth', 'refresh',
        'rebuildReadingTabs', 'qcBackfill', 'migrateSerials',
      ];
      for (const route of gone) {
        check(`the controller has no ${route} handler`,
          typeof WarehouseController.prototype[route] !== 'function');
      }

      /* `documentPrint` was the orphan that was genuinely needed, so it
         joined the port rather than being reached past it. */
      check('documentPrint is still reachable through the port',
        typeof rolls.documentPrint === 'function');
    }

    section('Nothing that talks to Google is loaded, or on disk at all');
    {
      /*
       * Two claims, and the second is the stronger one.
       *
       * `require.cache` is every module this process has loaded. The
       * container has been built, so every provider has been constructed
       * and every import followed: a module absent from that list cannot
       * have an instance and cannot be reached by any route. That was the
       * whole assertion while the files were still on disk.
       *
       * They are not on disk now. So this also asserts the source file is
       * gone -- which no env value, no provider list and no future import
       * can undo.
       */
      const loaded = Object.keys(req.cache ?? {})
        .map((f) => f.split('\\').join('/'));

      for (const m of DELETED_SHEET_FILES) {
        const hits = loaded.filter((f) =>
          f.endsWith(`/dist/modules/warehouse/${m}.js`));
        check(`${m} is not loaded`, hits.length === 0, hits.join(', '));
        check(`${m} is not on disk`,
          !existsSync(resolve(__dirname, `../src/modules/warehouse/${m}.ts`)));
      }

      /* Said positively too, so the assertions above cannot pass merely
         because the paths stopped matching anything. */
      check('the module graph really was loaded from dist',
        loaded.some((f) => f.endsWith('/dist/modules/warehouse/index.js')));

      /* The two files kept for the migration commands. Present on disk,
         and not pulled into the running service by anything. */
      for (const kept of ['sheets/tabs', 'sheets/warehouse-sheet.client']) {
        check(`${kept} is still there for the migration tooling`,
          existsSync(resolve(__dirname, `../src/modules/warehouse/${kept}.ts`)));
      }
      check('and the sheet client is not loaded by the service',
        !loaded.some((f) => f.endsWith(
          '/dist/modules/warehouse/sheets/warehouse-sheet.client.js')));
    }
  } finally {
    await app.close();
    await closeDb();
  }

  /*
   * The same questions again, in a process that has been lied to.
   *
   * `config` is read once at import, so the only honest way to ask what a
   * stale deployment would do is to be one. The child sets every retired
   * variable to the value that used to be most consequential — writes and
   * reads pointed back at the Sheet, comparison on, the worker live — and
   * asserts the wiring is byte-for-byte the same.
   *
   * The marker, not the variables, is what stops it recursing.
   */
  if (!hostile) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      /* The same TypeScript loader this process is running under: the
         child is this file again, not a compiled copy of it. */
      ['--import', 'tsx', process.argv[1]],
      {
        env: {
          ...process.env,
          ...RETIRED_VARIABLES,
          WAREHOUSE_WIRING_HOSTILE_ENV: 'true',
        },
        encoding: 'utf8',
      });

    const out = `${stdout ?? ''}${stderr ?? ''}`;
    for (const li of out.split(/\r?\n/)) {
      if (li.trim()) console.log(li.replace(/^/, '  │ '));
    }

    const m = out.match(/(\d+) assertions: (\d+) passed, (\d+) failed/);
    check('the stale-environment branch was checked too', !!m);
    if (m) {
      pass += Number(m[2]);
      fail += Number(m[3]);
      if (Number(m[3])) failures.push('the stale-environment wiring run');
    }
    if (status !== 0 && m && !Number(m[3])) {
      check('the stale-environment run exited cleanly', false);
    }
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log(`\nFailed:\n${failures.map((f) => `  · ${f}`).join('\n')}`);
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
