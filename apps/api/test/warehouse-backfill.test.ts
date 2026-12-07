/**
 * The physical backfill, and the properties that make it safe to run twice.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-backfill.test.ts
 *
 * The backfill is the one irreversible step in the migration: it writes real
 * stock history into an append-only table. So the things tested here are the
 * ones whose failure cannot be undone by re-running —
 *
 *   * a retry must not duplicate anything;
 *   * two different source rows with identical content must BOTH land, because
 *     collapsing them destroys stock;
 *   * a row with no identifiable product must not be imported under a
 *     fabricated item, and must be reported;
 *   * the projection must equal the ledger, by two independent routes.
 *
 * It drives the command as a child process, because part of what is being
 * tested is that the default is a report and that writing takes an explicit
 * flag — a property no in-process call can observe.
 *
 * Everything is built from a fixture staged under its own import run. No
 * figure here comes from the Test Sheet, and none is compared against one.
 *
 * **This writes to wh_movements.** Scratch database only.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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

const SHEET = 'backfill-test-sheet';
const TAB = 'Scarves Inventory';

function runTool(script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}):
{ out: string; code: number } {
  /* `shell: true` is needed on Windows for `npx`, and it re-splits the
     arguments — so `--tabs=Scarves Inventory` arrives as two. Quoting the
     ones containing spaces keeps them whole. Getting this wrong made the
     command read a tab called "Scarves" and import nothing, while every
     assertion about the report failed for an unrelated-looking reason. */
  const quoted = args.map((a) => (a.includes(' ') ? `"${a}"` : a));
  try {
    const out = execFileSync('npx',
      ['tsx', `src/modules/warehouse/migration/${script}`, ...quoted],
      {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true,
        env: { ...process.env, ...env },
      });
    return { out, code: 0 };
  } catch (e: any) {
    return { out: String(e.stdout ?? '') + String(e.stderr ?? ''), code: e.status ?? 1 };
  }
}

const backfill = (args: string[] = []) => runTool('backfill-ledger.ts', args);

/** The ledger's header, as the extractor stages it. */
const HEADER = ['Date', 'Item Name', 'Ch. Point_', 'National Order #',
  'Ch. Point Global', 'Global Order #', 'Patch Nu.', 'Ch. Po', 'Stock In',
  'Stock Out', 'Warehouse', 'Location', 'Tr. Kind', 'Balance', 'Data Entry By',
  'Group', 'NOTES'];

/**
 * A ledger row. `extra` fills the columns this fixture does not name
 * positionally — keyed by index so a test can say which column it is
 * exercising and let the header do the mapping.
 */
const row = (date: string, item: string, inQ: string, outQ: string,
  wh: string, loc: string, kind = 'Receiving',
  extra: Record<number, string> = {}) =>
  Array.from({ length: HEADER.length }, (_, i) =>
    i === 0 ? date : i === 1 ? item : i === 8 ? inQ : i === 9 ? outQ
      : i === 10 ? wh : i === 11 ? loc : i === 12 ? kind : (extra[i] ?? ''));

async function main() {
  /* ----------------------------------------------------- the fixture -- */
  await query(`DELETE FROM wh_movements WHERE source_spreadsheet_id = $1`, [SHEET]);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = $1`, [SHEET]);

  const run = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ('test', $1) RETURNING id`, [SHEET]))!.id as string;

  /* One item of our own, so the fixture does not depend on any catalogue
     this database happens to hold. */
  /* Torn down and rebuilt rather than upserted, so the fixture is the same
     on the first run and the hundredth. */
  /* wh_balances references the item, so its row has to go before the item
     can. Rebuilding from the now-empty ledger is what removes it, and it
     also clears up after a previous run that failed part-way. */
  await query(`SELECT wh_rebuild_balances()`);
  await query(`DELETE FROM wh_item_name_map_dev WHERE legacy_name = 'Probe Item'`);
  await query(`DELETE FROM cat_items WHERE sku = 'WLS-900001'`);
  await query(`DELETE FROM cat_sku_counters WHERE sku_code = '900'`);
  await query(`DELETE FROM cat_categories WHERE sku_code = '900'`);
  await query(`DELETE FROM cat_materials WHERE name = 'BackfillProbe'`);

  await query(`INSERT INTO cat_materials (code, name) VALUES (9, 'BackfillProbe')`);
  const cat = (await one<any>(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id, 'Probe', '900' FROM cat_materials WHERE name = 'BackfillProbe'
     RETURNING id`))!.id;
  const item = (await one<any>(
    `INSERT INTO cat_items (name, material_id, category_id, sku, legacy_item_name)
     SELECT 'Probe Item', material_id, id, 'WLS-900001', 'Probe Item'
       FROM cat_categories WHERE id = $1
     RETURNING id`, [cat]))!.id;
  await query(
    `INSERT INTO wh_item_name_map_dev (legacy_name, decision, item_id)
     VALUES ('Probe Item', 'MATCH', $1)`, [item]);

  const wh = (await one<any>(`SELECT code FROM wh_warehouses WHERE code='WH-02'`))!.code;
  const loc = (await one<any>(
    `SELECT l.name FROM wh_locations l JOIN wh_warehouses w ON w.id=l.warehouse_id
      WHERE w.code = $1 LIMIT 1`, [wh]))!.name;

  const rows: Array<[number, string[]]> = [
    [1, HEADER],
    /* two different rows, identical content — both are real movements */
    [2, row('01 Mar 2026', 'Probe Item', '100', '', wh, loc)],
    [3, row('01 Mar 2026', 'Probe Item', '100', '', wh, loc)],
    [4, row('02 Mar 2026', 'Probe Item', '', '30', wh, loc)],
    /* the skip cases */
    [5, row('03 Mar 2026', '', '50', '', wh, loc)],                  // no item
    [6, row('03 Mar 2026', 'Ghost Item', '50', '', wh, loc)],        // unresolved
    [7, row('03 Mar 2026', 'Probe Item', '', '', wh, loc)],          // no quantity
    [8, row('03 Mar 2026', 'Probe Item', '5', '5', wh, loc)],        // both ways
    [9, row('03 Mar 2026', 'Probe Item', '5', '', 'WH-99', '')],     // no such warehouse
    [10, row('03 Mar 2026', 'Probe Item', '5', '', wh, 'Nowhere')],  // no such location
    [11, row('not a date', 'Probe Item', '5', '', wh, loc)],         // unreadable date
  ];
  for (const [n, cells] of rows) {
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,$2,$3,$4::jsonb)`, [run, TAB, n, JSON.stringify(cells)]);
  }

  const args = [`--run=${run}`, `--tabs=${TAB}`];

  /* --------------------------------------------------- report first --- */
  await section('The default is a report, and it writes nothing');
  {
    const { out, code } = backfill(args);
    eq('it exits cleanly', code, 0);
    check('it says it wrote nothing', /NOTHING WAS WRITTEN/.test(out));
    const n = await one<any>(
      `SELECT count(*)::int n FROM wh_movements WHERE source_spreadsheet_id=$1`, [SHEET]);
    eq('and the ledger is still empty', n.n, 0);

    check('it names the spreadsheet it read', out.includes(SHEET));
    check('it shows the column mapping it found', /Item Name→1/.test(out));
    /* Four, not three: row 7 carries no quantity and is imported all the
       same since 0071 — see the zero-quantity section below. */
    check('it reports the rows ready', /ready to import\s+4/.test(out),
      out.slice(out.indexOf('ready to import'), out.indexOf('ready to import') + 40));
  }

  await section('Every row it will not import is reported, with a reason');
  {
    const { out } = backfill(args);
    for (const why of ['NO_ITEM_NAME', 'ITEM_NAME_UNRESOLVED',
      'BOTH_DIRECTIONS', 'UNKNOWN_WAREHOUSE', 'UNKNOWN_LOCATION', 'BAD_DATE']) {
      check(`${why} is reported`, out.includes(why));
    }
    check('and the unresolved product is named for review',
      /Ghost Item/i.test(out));

    /*
     * NO_QUANTITY is gone, and its absence is asserted rather than simply
     * dropped from the list above.
     *
     * A row that moves nothing used to be skipped under that code. It is
     * imported now — 164 of them on the Test Sheet, 121 `Cancelled`, each
     * naming an item and each the record that an order was raised and called
     * off. Deleting the assertion would have left nothing to notice if the
     * skip came back.
     */
    check('NO_QUANTITY is no longer a reason to skip anything',
      !out.includes('NO_QUANTITY'));
    check('and rows that move nothing are reported as their own line',
      /rows carrying no quantity, imported anyway\s+1/.test(out),
      out.slice(out.indexOf('no quantity'), out.indexOf('no quantity') + 50));
  }

  await section('A row with no product is never given one');
  {
    backfill([...args, '--apply']);
    const ghost = await one<any>(
      `SELECT count(*)::int n FROM wh_movements m
        WHERE m.source_spreadsheet_id=$1 AND m.source_row IN (5,6)`, [SHEET]);
    eq('neither the nameless nor the unresolved row was imported', ghost.n, 0);
    const fabricated = await one<any>(
      `SELECT count(*)::int n FROM cat_items WHERE lower(name) LIKE '%ghost%'`);
    eq('and no placeholder product was created', fabricated.n, 0);
  }

  await section('Identical content from two different rows is two movements');
  {
    const both = await query<any>(
      `SELECT source_row, qty_in FROM wh_movements
        WHERE source_spreadsheet_id=$1 AND source_row IN (2,3)
        ORDER BY source_row`, [SHEET]);
    eq('both landed', both.map((r) => r.source_row), [2, 3]);
    eq('each with its own quantity', both.map((r) => r.qty_in), [100, 100]);
    /* The property, stated as the thing that must not happen: collapsing
       them would lose 100 units of real stock. */
    const bal = await one<any>(
      `SELECT qty FROM wh_balances b
         JOIN cat_items i ON i.id = b.item_id WHERE i.sku = 'WLS-900001'`);
    eq('so the balance counts both, less the issue', Number(bal.qty), 170);
  }

  await section('Running it again imports nothing and changes nothing');
  {
    const before = await one<any>(
      `SELECT count(*)::int n, COALESCE(SUM(qty_in-qty_out),0)::int s
         FROM wh_movements WHERE source_spreadsheet_id=$1`, [SHEET]);
    const { out } = backfill([...args, '--apply']);
    const after = await one<any>(
      `SELECT count(*)::int n, COALESCE(SUM(qty_in-qty_out),0)::int s
         FROM wh_movements WHERE source_spreadsheet_id=$1`, [SHEET]);
    eq('the movement count is unchanged', after.n, before.n);
    eq('and so is the net', after.s, before.s);
    check('the rows are recognised as already imported',
      /ALREADY_IMPORTED/.test(out));
  }

  await section('A row added to the sheet afterwards is picked up, alone');
  {
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,$2,$3,$4::jsonb)`,
      [run, TAB, 12,
        JSON.stringify(row('04 Mar 2026', 'Probe Item', '7', '', wh, loc))]);
    backfill([...args, '--apply']);
    const n = await one<any>(
      `SELECT count(*)::int n FROM wh_movements WHERE source_spreadsheet_id=$1`,
      [SHEET]);
    eq('exactly one more movement', n.n, 5);
    const added = await one<any>(
      `SELECT qty_in FROM wh_movements
        WHERE source_spreadsheet_id=$1 AND source_row=12`, [SHEET]);
    eq('and it is the new row', Number(added.qty_in), 7);
  }

  await section('A row that records something without moving stock');
  {
    /*
     * Row 7 of the fixture: an item, a place, a date, and both quantities
     * blank. Before 0071 `wh_movements` refused it by CHECK and the backfill
     * skipped it; the ledger lost the fact that it had ever been written.
     *
     * It is imported now, and the two things worth proving are that it is
     * there and that it still cannot move a balance.
     */
    const zero = await one<any>(
      `SELECT qty_in, qty_out, item_id IS NOT NULL AS has_item
         FROM wh_movements
        WHERE source_spreadsheet_id = $1 AND source_row = 7`, [SHEET]);
    check('the zero-quantity row is in the ledger', !!zero);
    eq('with nothing in', Number(zero?.qty_in), 0);
    eq('and nothing out', Number(zero?.qty_out), 0);
    check('and it names an item like any other movement', !!zero?.has_item);

    /*
     * The CHECK was narrowed, not removed. An application write — one with
     * no source row — must still be refused, because that is where somebody
     * could actually make this mistake.
     */
    let refused: any = null;
    try {
      await query(
        `INSERT INTO wh_movements (business_date, item_id, warehouse_id,
                                   qty_in, qty_out)
         SELECT '2026-03-01'::date, m.item_id, m.warehouse_id, 0, 0
           FROM wh_movements m
          WHERE m.source_spreadsheet_id = $1 AND m.source_row = 7`, [SHEET]);
    } catch (e: any) { refused = e; }
    check('and the application still cannot write one',
      refused?.code === '23514', String(refused?.constraint ?? refused?.code));

    /* The original cell, kept beside the parsed date. */
    const raw = await one<any>(
      `SELECT business_date, source_date_raw FROM wh_movements
        WHERE source_spreadsheet_id = $1 AND source_row = 2`, [SHEET]);
    eq('the date cell is kept exactly as the sheet held it',
      raw?.source_date_raw, '01 Mar 2026');
    check('beside the date it was parsed into', !!raw?.business_date);
  }

  await section('Every movement can be traced back to its source');
  {
    const orphan = await one<any>(
      `SELECT count(*)::int n FROM wh_movements
        WHERE source_spreadsheet_id=$1
          AND (source_tab IS NULL OR source_row IS NULL OR import_run_id IS NULL)`,
      [SHEET]);
    eq('none has a missing reference', orphan.n, 0);
    const traced = await one<any>(
      `SELECT count(*)::int n FROM wh_movements m
         JOIN wh_import_rows r ON r.run_id = m.import_run_id
          AND r.tab = m.source_tab AND r.source_row = m.source_row
        WHERE m.source_spreadsheet_id = $1`, [SHEET]);
    eq('and every one joins back to a staged row', traced.n, 5);
  }

  await section('The projection equals the ledger, by two routes');
  {
    const a = await one<any>(
      `SELECT COALESCE(SUM(qty_in-qty_out),0)::int s FROM wh_movements
        WHERE source_spreadsheet_id=$1`, [SHEET]);
    const b = await one<any>(
      `SELECT COALESCE(SUM(b.qty),0)::int s FROM wh_balances b
         JOIN cat_items i ON i.id=b.item_id WHERE i.sku='WLS-900001'`);
    eq('the trigger kept them in step', b.s, a.s);

    await query(`SELECT wh_rebuild_balances()`);
    const c = await one<any>(
      `SELECT COALESCE(SUM(b.qty),0)::int s FROM wh_balances b
         JOIN cat_items i ON i.id=b.item_id WHERE i.sku='WLS-900001'`);
    eq('and rebuilding from scratch gives the same figure', c.s, a.s);
  }

  await section('The warehouse scope narrows the import, and says so');
  {
    /*
     * `--warehouses` is a filter that makes the command import *less*, which
     * is the dangerous shape: a typo in it would quietly drop real stock and
     * the run would still look successful. So three things are checked —
     * that a wrong name stops the run instead of narrowing it, that an
     * excluded row is reported under its own reason rather than lumped in
     * with places the code has never heard of, and that omitting the flag
     * excludes nothing.
     */
    const other = (await one<any>(
      `SELECT code FROM wh_warehouses WHERE code <> $1 LIMIT 1`, [wh]))!.code;

    const typo = backfill([...args, '--warehouses=WH-NOPE']);
    check('a warehouse that does not exist stops the run', typo.code !== 0);
    check('and the message names it', /WH-NOPE/.test(typo.out), typo.out.slice(0, 200));

    const scoped = backfill([...args, `--warehouses=${other}`]);
    eq('a scoped report still exits cleanly', scoped.code, 0);
    check('the scope is printed, so it cannot be applied unnoticed',
      new RegExp(`warehouse scope\\s+${other}`).test(scoped.out));
    check('rows outside it are reported under their own reason',
      /WAREHOUSE_OUT_OF_SCOPE/.test(scoped.out), scoped.out.slice(0, 400));
    /* The fixture holds exactly one genuinely unknown warehouse (`WH-99`).
       Scoping must not change that count: a place the code has never heard
       of is a typo in the sheet, a place the operator excluded is a
       decision, and reading one as the other hides the first. */
    const unknownCount = (s: string) =>
      Number(/UNKNOWN_WAREHOUSE\s+(\d+)/.exec(s)?.[1] ?? '0');
    eq('the one genuinely unknown warehouse is still counted as unknown',
      unknownCount(scoped.out), 1);
    check('nothing is ready when every real row is out of scope',
      /ready to import\s+0\b/.test(scoped.out), scoped.out.slice(0, 400));

    const unscoped = backfill(args);
    eq('and it was counted the same way without the flag',
      unknownCount(unscoped.out), 1);
    check('without the flag, nothing is excluded for scope',
      !/WAREHOUSE_OUT_OF_SCOPE/.test(unscoped.out));
    check('and the header says every warehouse is in scope',
      /warehouse scope\s+every warehouse in the source/.test(unscoped.out));
  }

  await section('Every ancillary field lands in its own column');
  {
    /*
     * The quantity, the item and the warehouse are what the ledger is for,
     * and a mistake in one of them shows up at once as a wrong balance. The
     * columns around them fail differently: a checkpoint or a line of staff
     * free text that never arrives looks exactly like a column the sheet
     * left blank, so a dropped one stays invisible until somebody goes
     * looking for a value that was never written. Two of them were in fact
     * being dropped — `Ch. Point Global` had no destination column at all,
     * and `NOTES` had one that was never written to — and nothing here
     * noticed, because every assertion was about quantities.
     *
     * So each column is given a value nothing else could produce and read
     * back from the column it belongs in. The two order channels are checked
     * apart: the ledger carries a national pair and a global pair side by
     * side, and a mapping that collapsed them would still satisfy a test
     * that only asked whether *a* checkpoint arrived.
     */
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,$2,13,$3::jsonb), ($1,$2,14,$4::jsonb)`,
      [run, TAB,
        JSON.stringify(row('05 Mar 2026', 'Probe Item', '3', '', wh, loc,
          'Receiving', { 2: 'CP-NAT-1', 3: 'NAT-9001', 6: 'PATCH-7',
            14: 'Probe Clerk', 16: 'photo shoot - probe' })),
        JSON.stringify(row('06 Mar 2026', 'Probe Item', '2', '', wh, loc,
          'Receiving', { 4: 'CP-GLB-1', 5: 'GLB-5001' }))]);
    backfill([...args, '--apply']);

    const nat = await one<any>(
      `SELECT checkpoint, checkpoint_global, national_order, global_order,
              patch, entered_by_name, notes
         FROM wh_movements WHERE source_spreadsheet_id=$1 AND source_row=13`,
      [SHEET]);
    eq('the national checkpoint is in checkpoint', nat.checkpoint, 'CP-NAT-1');
    eq('its order number is in national_order', nat.national_order, 'NAT-9001');
    eq('the patch keeps its own column', nat.patch, 'PATCH-7');
    eq('who typed the row is kept', nat.entered_by_name, 'Probe Clerk');
    eq('the free text survives the import', nat.notes, 'photo shoot - probe');
    eq('and the global pair stays empty on a national row',
      [nat.checkpoint_global, nat.global_order], [null, null]);

    const glb = await one<any>(
      `SELECT checkpoint, checkpoint_global, national_order, global_order, notes
         FROM wh_movements WHERE source_spreadsheet_id=$1 AND source_row=14`,
      [SHEET]);
    eq('the global checkpoint is in checkpoint_global',
      glb.checkpoint_global, 'CP-GLB-1');
    eq('its order number is in global_order', glb.global_order, 'GLB-5001');
    eq('and neither landed in the national pair',
      [glb.checkpoint, glb.national_order], [null, null]);
    eq('a column the sheet left blank is null, not an empty string',
      glb.notes, null);
  }

  await section('Writing to production takes a deliberate act');
  {
    /*
     * The guard judges `current_database()`, so it cannot be fooled by an
     * environment variable — which also means the only honest way to test it
     * is against a database whose *name* means production. So one is made,
     * migrated, pointed at, and dropped again.
     *
     * This matters more than the rest of this file. The guard used to be an
     * outright refusal with no way through, and loosening it is what makes
     * the production migration possible at all; if the confirmation stops
     * being required, nothing else here would notice.
     *
     * Four properties, and the first is as important as the others: a report
     * must still run against production. A command that cannot look at
     * production is not safe, it is useless, and the person who needs to look
     * will point it somewhere else or edit the source.
     */
    const self = await one<any>(`SELECT current_database() AS n`);
    check('the test is not itself running against production',
      !/^worood_hub(_|$)/i.test(self.n), self.n);

    const GUARD_DB = 'worood_hub_guard_spec';
    const admin = (process.env.DATABASE_URL ?? '').replace(/\/[^/]*$/, '/postgres');
    const guardUrl = (process.env.DATABASE_URL ?? '').replace(/\/[^/]*$/, `/${GUARD_DB}`);

    const { Client } = await import('pg');
    const root = new Client({ connectionString: admin });
    await root.connect();
    /* FORCE, because a previous run that died between CREATE and DROP leaves
       a connection behind and a plain DROP then waits for it forever — a
       hang, not a failure, which is the worst way for a test to break. */
    await root.query(`DROP DATABASE IF EXISTS ${GUARD_DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${GUARD_DB}`);
    await root.end();

    try {
      const asProd = { DATABASE_URL: guardUrl };

      /* The schema has to exist, or every command below fails for the wrong
         reason and the assertions pass by accident. */
      const migrated = runTool('../../../db/migrate.ts', [], asProd);
      check('the production-named fixture migrates', migrated.code === 0,
        migrated.out.slice(-200));

      const report = runTool('backfill-ledger.ts', [`--tabs=${TAB}`], asProd);
      check('a report still runs against production — it writes nothing',
        !/Refusing/.test(report.out), report.out.slice(0, 200));

      const unconfirmed = runTool('backfill-ledger.ts',
        [`--tabs=${TAB}`, '--apply'], asProd);
      check('an unconfirmed import is refused', unconfirmed.code !== 0);
      check('and the refusal names the database',
        new RegExp(`Refusing to import movements into "${GUARD_DB}"`)
          .test(unconfirmed.out), unconfirmed.out.slice(0, 300));
      check('and says which flag makes it deliberate',
        /--confirm-production/.test(unconfirmed.out));

      /* Confirmed, but with no run id. On a scratch database the newest
         matching run is a convenience; on production it is the gap between
         the report somebody approved and the rows that actually import. */
      const noRun = runTool('backfill-ledger.ts',
        [`--tabs=${TAB}`, '--apply', '--confirm-production'], asProd);
      check('confirmed but without --run is still refused', noRun.code !== 0);
      check('and the reason given is the approved report, not the flag',
        /without --run/.test(noRun.out) && !/--confirm-production if this/.test(noRun.out),
        noRun.out.slice(0, 300));

      /* Both flags: the guard lets it through. It then fails on an empty
         database, which is the point — the failure is about data, not
         permission. */
      const confirmed = runTool('backfill-ledger.ts',
        [`--tabs=${TAB}`, '--apply', '--confirm-production',
          '--run=00000000-0000-0000-0000-000000000000'], asProd);
      check('with both flags the guard lets it through',
        !/Refusing/.test(confirmed.out), confirmed.out.slice(0, 300));

      /* The same rule, in the other two commands that write. */
      const qReport = runTool('quarantine-nameless-rows.ts', [], asProd);
      check('quarantine-nameless-rows reports against production',
        !/Refusing/.test(qReport.out), qReport.out.slice(0, 200));
      const qApply = runTool('quarantine-nameless-rows.ts', ['--apply'], asProd);
      check('quarantine-nameless-rows refuses an unconfirmed write',
        /Refusing to write quarantine rows into/.test(qApply.out),
        qApply.out.slice(0, 200));

      const mReport = runTool('map-sheet-items.ts', [], asProd);
      check('map-sheet-items reports against production',
        !/Refusing/.test(mReport.out), mReport.out.slice(0, 200));
      const mApply = runTool('map-sheet-items.ts', ['--apply'], asProd);
      check('map-sheet-items refuses an unconfirmed write',
        /Refusing to write catalogue items and names into/.test(mApply.out),
        mApply.out.slice(0, 200));
    } finally {
      const cleanup = new Client({ connectionString: admin });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${GUARD_DB} WITH (FORCE)`);
      await cleanup.end();
    }
  }

  await section('A decision keyed to a row number must identify the row');
  {
    /*
     * Why this exists.
     *
     * One quarantine decision on the Real workbook is keyed to a literal row
     * number -- `Scarves Inventory` 56381, a blank separator inside a
     * transfer block. Row numbers in a live spreadsheet are positions, not
     * identities: insert a row above it and everything below shifts down by
     * one. The decision would then be written onto whatever movement now
     * occupies 56381, and nothing would complain, because a row numbered
     * 56381 still exists and still carries the same quarantine reason.
     *
     * So the command requires a row-keyed decision to say what the row
     * contains, and refuses the whole file if it no longer does. The three
     * cases below are the three that matter: no identity at all, an identity
     * that still matches, and one that does not.
     */
    const dir = mkdtempSync(join(tmpdir(), 'qdec-'));
    const QTAB = 'Scarves Inventory';
    const QROW = 990001;

    await query(
      `INSERT INTO wh_import_quarantine (run_id, tab, source_row, reason, detail, cells)
       SELECT id, $1, $2, 'NO_PROBE_VALUE', '{}'::jsonb,
              $3::jsonb
         FROM wh_import_runs WHERE spreadsheet_id = $4 LIMIT 1`,
      [QTAB, QROW,
        JSON.stringify(['', '', '', '', '', '', '', '', '', '', '', '',
          'Transfer', '0', 'Moataz', '', '', '', '', '', '']),
        SHEET]);

    const write = (name: string, decision: any) => {
      const f = join(dir, name);
      writeFileSync(f, JSON.stringify([decision]), 'utf8');
      return f;
    };
    const base = {
      tab: QTAB, sourceRow: QROW, reason: 'NO_PROBE_VALUE',
      disposition: 'STRUCTURAL_ROW', rationale: 'test', decidedBy: 'test',
    };
    const applied = async () => (await one<any>(
      `SELECT COUNT(*)::int n FROM wh_quarantine_decisions
        WHERE tab = $1 AND source_row = $2`, [QTAB, QROW]))!.n;

    /* 1. A bare row number is refused outright. */
    const bare = runTool('quarantine-decisions.ts',
      [`--apply=${write('bare.json', base)}`, '--decided-by=test']);
    check('a row-keyed decision with no `expect` is refused',
      /name a row but not its contents/.test(bare.out), bare.out.slice(0, 400));
    check('and it writes nothing', (await applied()) === 0);

    /* 2. An identity that still matches is accepted. */
    const good = runTool('quarantine-decisions.ts',
      [`--apply=${write('good.json', { ...base,
        expect: { '0': '', '1': '', '8': '', '9': '', '10': '', '11': '',
          '12': 'Transfer', '14': 'Moataz' } })}`,
      '--decided-by=test']);
    check('a matching `expect` lets the decision through',
      (await applied()) === 1, good.out.slice(0, 400));

    /* 3. The sheet moves under it: a real movement now sits at that row. */
    await query(
      `UPDATE wh_import_quarantine
          SET cells = $3::jsonb
        WHERE tab = $1 AND source_row = $2`,
      [QTAB, QROW,
        JSON.stringify(['11/30/2026', 'Pearl Plain Bamboo', '', '', '', '', '',
          '', '40', '', 'WH-02', 'Local', 'Transfer', '40', 'Moataz',
          '', '', '', '', '', ''])]);

    await query(
      `DELETE FROM wh_quarantine_decisions WHERE tab = $1 AND source_row = $2`,
      [QTAB, QROW]);

    const moved = runTool('quarantine-decisions.ts',
      [`--apply=${write('moved.json', { ...base,
        expect: { '0': '', '1': '', '8': '', '9': '', '10': '', '11': '',
          '12': 'Transfer', '14': 'Moataz' } })}`,
      '--decided-by=test']);
    check('a row that has changed underneath is refused',
      /no longer match the rows they were made about/.test(moved.out),
      moved.out.slice(0, 500));
    check('and the refusal names the columns that moved',
      /column 1:/.test(moved.out) && /Pearl Plain Bamboo/.test(moved.out),
      moved.out.slice(0, 500));
    /*
     * The decisive assertion. A guard that reports a mismatch and writes the
     * decision anyway is worse than none, because it reads as safe.
     */
    check('and it writes nothing at all', (await applied()) === 0);

    await query(
      `DELETE FROM wh_import_quarantine WHERE tab = $1 AND source_row = $2`,
      [QTAB, QROW]);
  }

  /* ----------------------------------------------------------- tidy -- */
  await query(`DELETE FROM wh_movements WHERE source_spreadsheet_id = $1`, [SHEET]);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = $1`, [SHEET]);
  /* Before the item goes: wh_balances references it, and rebuilding from an
     emptied ledger is what removes its row. */
  await query(`SELECT wh_rebuild_balances()`);
  await query(`DELETE FROM wh_item_name_map_dev WHERE legacy_name = 'Probe Item'`);
  await query(`DELETE FROM cat_items WHERE sku = 'WLS-900001'`);
  await query(`DELETE FROM cat_sku_counters WHERE sku_code = '900'`);
  await query(`DELETE FROM cat_categories WHERE sku_code = '900'`);
  await query(`DELETE FROM cat_materials WHERE name = 'BackfillProbe'`);
  await query(`SELECT wh_rebuild_balances()`);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
