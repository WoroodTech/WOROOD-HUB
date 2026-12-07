/**
 * The warehouse foundation schema against the constants it replaces.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-foundation.test.ts
 *
 * 0052 moves five things out of TypeScript and into rows: the warehouses, the
 * locations inside them, the status vocabularies, the transitions between
 * statuses, and the serial counters. Until the cutover both copies exist, and
 * the schema is only worth having if it says the same thing as the code.
 *
 * The failure this exists to catch is not a crash. A seed that puts a location
 * under the wrong warehouse, or spells a status differently, produces a
 * database that loads, queries and returns an empty result -- which reads as an
 * empty warehouse rather than as a bug. That is the exact failure this module
 * has already lost sessions to, with 'Received' filtered against a register
 * full of 'In stock'. So every constant is compared in BOTH directions:
 * nothing in the code is missing from the database, and nothing in the
 * database was invented.
 *
 * Run against a scratch database. It writes only to wh_serials, which it
 * restores, and cleans up everything else it inserts.
 */
import { query, one, closeDb } from '../src/common/db';
import {
  WAREHOUSES, RETIRED_WAREHOUSES, WAREHOUSE_LOCATIONS, WAREHOUSE_PURPOSE,
  RECEIVING_WAREHOUSE, WORKSHOP_RECEIVING_WAREHOUSE, WORKSHOP_GRADE_DESTINATIONS,
  RETURN_LOCATION, SELLABLE, ROLL_STATUS, ROLL_NEXT, JOB_STATUS,
} from '../src/modules/warehouse/sheets/tabs';
import { LOT_STATUS, LOT_NEXT } from '../src/modules/warehouse/stages.service';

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
const sorted = (xs: string[]) => [...xs].sort();

async function main() {
  /* ------------------------------------------------------------ places -- */
  await section('Warehouses are the rows WAREHOUSES and WH_HIDE name');
  {
    const live = (await query<any>(
      `SELECT code FROM wh_warehouses WHERE retired_at IS NULL ORDER BY sort_order`))
      .map((r) => r.code);
    eq('the live warehouses are exactly WAREHOUSES, in order', live, [...WAREHOUSES]);

    const retired = (await query<any>(
      `SELECT code FROM wh_warehouses WHERE retired_at IS NOT NULL`)).map((r) => r.code);
    /* The ledger names these and the backfill has to land those rows
       somewhere. Missing here, the historical import fails its foreign key on
       the first WH-06 movement it meets, and the only ways out are to drop the
       row or to invent a warehouse mid-backfill. */
    eq('every retired warehouse in WH_HIDE has a row',
      sorted(retired), sorted([...RETIRED_WAREHOUSES]));

    for (const code of WAREHOUSES) {
      const w = await one<any>(`SELECT name FROM wh_warehouses WHERE code = $1`, [code]);
      eq(`${code} is named what WAREHOUSE_PURPOSE calls it`, w?.name, WAREHOUSE_PURPOSE[code]);
    }
  }

  await section('Locations are WAREHOUSE_LOCATIONS, both directions');
  {
    /*
     * Live locations only, on both sides.
     *
     * `WAREHOUSE_LOCATIONS` is what the application OFFERS. `wh_locations`
     * also holds what the history NAMES, which is a longer list: the ledger
     * files 495 movements into bins called B, C, Sewing, Hold for Revision
     * and Photoshots at six warehouses the application never offered them
     * at, and `Used` at WH-05. 0077 seeds those **retired**, so the rows can
     * land on the place they happened without any of them reaching a
     * dropdown. Comparing every row here instead of the live ones would make
     * this assertion refuse the history rather than the mistake it is for.
     */
    for (const [code, names] of Object.entries(WAREHOUSE_LOCATIONS)) {
      const got = (await query<any>(
        `SELECT l.name FROM wh_locations l
           JOIN wh_warehouses w ON w.id = l.warehouse_id
          WHERE w.code = $1 AND l.retired_at IS NULL
          ORDER BY l.sort_order`, [code])).map((r) => r.name);
      eq(`${code} offers exactly its locations`, got, names);
    }

    /* The other direction: a location under a warehouse the map does not give
       it is just as wrong, and is what put Return Check under WH-02. */
    const all = await query<any>(
      `SELECT w.code, l.name FROM wh_locations l
         JOIN wh_warehouses w ON w.id = l.warehouse_id
        WHERE l.retired_at IS NULL`);
    const invented = all.filter(
      (r) => !(WAREHOUSE_LOCATIONS[r.code] ?? []).includes(r.name));
    /*
     * And the history's own places, asserted the way the retired warehouses
     * are above: without these the backfill fails its foreign key on the
     * first WH-06/B movement it meets, and the only ways out are to drop the
     * row or to invent a location mid-backfill. 0077.
     */
    const historic = (await query<any>(
      `SELECT w.code, l.name FROM wh_locations l
         JOIN wh_warehouses w ON w.id = l.warehouse_id
        WHERE l.retired_at IS NOT NULL`)).map((r) => `${r.code}/${r.name}`);
    for (const place of ['WH-06/B', 'WH-06/Sewing', 'WH-05/B', 'WH-05/Used',
      'WH-03/B', 'WH-02/Photoshots', 'WH-08/Sewing', 'BAZZAR/B']) {
      check(`${place} exists for the history, retired`,
        historic.includes(place), historic.join(', '));
    }

    eq('no location is OFFERED that WAREHOUSE_LOCATIONS does not give',
      invented.map((r) => `${r.code}/${r.name}`), []);
  }

  await section('The flags carry the meaning the literals carried');
  {
    const recv = await query<any>(
      `SELECT code FROM wh_warehouses WHERE is_receiving AND retired_at IS NULL`);
    eq('exactly one live receiving warehouse', recv.map((r) => r.code), [RECEIVING_WAREHOUSE]);

    /* Enforced by the index, not by the seed having been careful. */
    let refused = false;
    try {
      await query(
        `INSERT INTO wh_warehouses (code, name, is_receiving) VALUES ('WH-PROBE','probe',true)`);
    } catch (e: any) { refused = e.code === '23505'; }
    check('a second receiving warehouse is refused by the database', refused);
    await query(`DELETE FROM wh_warehouses WHERE code = 'WH-PROBE'`);

    const staging = (await query<any>(
      `SELECT code FROM wh_warehouses WHERE is_staging`)).map((r) => r.code);
    eq('WH-03 is the staging warehouse, and the only one',
      staging, [WORKSHOP_RECEIVING_WAREHOUSE]);

    /* SELLABLE is a list of warehouse/location pairs; the flag is on the
       warehouse. The two agree only while every location of a sellable
       warehouse is in SELLABLE, so that is what is asserted rather than the
       flag on its own. */
    const sellable = (await query<any>(
      `SELECT code FROM wh_warehouses WHERE is_sellable AND retired_at IS NULL`))
      .map((r) => r.code);
    eq('the sellable warehouses are the ones SELLABLE names',
      sorted(sellable), sorted([...new Set(SELLABLE.map((s) => s.warehouse))]));
    for (const code of sellable) {
      const names = WAREHOUSE_LOCATIONS[code] ?? [];
      const covered = names.every((n) =>
        SELLABLE.some((s) => s.warehouse === code && s.location === n));
      check(`every location in ${code} is sellable, so the warehouse flag is exact`,
        covered, names.join(','));
    }
  }

  await section('The places the services address by name resolve to rows');
  {
    /* transactions.ts forces a return into WH-05 onto Return Check. If that
       shelf is not in WH-05, the assignment names a location the warehouse
       does not have. */
    const rc = await one<any>(
      `SELECT l.id FROM wh_locations l JOIN wh_warehouses w ON w.id = l.warehouse_id
        WHERE w.code = 'WH-05' AND l.name = $1`, [RETURN_LOCATION]);
    check(`${RETURN_LOCATION} is a location of WH-05`, !!rc);

    for (const [grade, dest] of Object.entries(WORKSHOP_GRADE_DESTINATIONS)) {
      const row = await one<any>(
        `SELECT l.id FROM wh_locations l JOIN wh_warehouses w ON w.id = l.warehouse_id
          WHERE w.code = $1 AND l.name = $2`, [dest.warehouse, dest.location]);
      check(`workshop grade destination ${grade} (${dest.warehouse}/${dest.location}) exists`,
        !!row);
    }
  }

  /* -------------------------------------------------------- vocabulary -- */
  await section('Status vocabularies are the words the sheet writes');
  {
    const codes = async (domain: string) => (await query<any>(
      `SELECT code FROM wh_statuses WHERE domain = $1 ORDER BY sort_order`, [domain]))
      .map((r) => r.code);

    eq('roll statuses are ROLL_STATUS, in order', await codes('roll'), [...ROLL_STATUS]);
    eq('job order statuses are JOB_STATUS, in order', await codes('job_order'), [...JOB_STATUS]);
    eq('lot statuses are LOT_STATUS, in order', await codes('lot'), [...LOT_STATUS]);
    /* rolls.service writes 'Reported' on report and 'Received' on deliver. */
    eq('batch statuses are the two the batch rows carry',
      await codes('batch'), ['Reported', 'Received']);

    const relabelled = await query<any>(
      `SELECT domain, code FROM wh_statuses WHERE label IS DISTINCT FROM code`);
    eq('every label is the code itself, untranslated and untidied',
      relabelled.map((r) => `${r.domain}/${r.code}`), []);
  }

  await section('Transitions are ROLL_NEXT and LOT_NEXT');
  {
    const edges = async (domain: string) => {
      const rows = await query<any>(
        `SELECT from_code, to_code FROM wh_status_transitions WHERE domain = $1`, [domain]);
      return sorted(rows.map((r) => `${r.from_code} -> ${r.to_code}`));
    };
    const expected = (map: Record<string, string[]>) =>
      sorted(Object.entries(map).flatMap(([from, tos]) => tos.map((to) => `${from} -> ${to}`)));

    eq('roll transitions match ROLL_NEXT exactly',
      await edges('roll'), expected(ROLL_NEXT as any));
    eq('lot transitions match LOT_NEXT exactly',
      await edges('lot'), expected(LOT_NEXT as any));

    /* is_terminal has to agree with the graph, or the flag is decoration. */
    const wrong = await query<any>(
      `SELECT s.domain, s.code FROM wh_statuses s
        WHERE s.is_terminal
          AND EXISTS (SELECT 1 FROM wh_status_transitions t
                       WHERE t.domain = s.domain AND t.from_code = s.code)`);
    eq('nothing follows a terminal status',
      wrong.map((r) => `${r.domain}/${r.code}`), []);

    /* The backstop itself: a word the sheet never writes cannot be stored. */
    let refused = false;
    try {
      await query(
        `INSERT INTO wh_status_transitions VALUES ('roll','Issued','Reported')`);
    } catch (e: any) { refused = e.code === '23503'; }
    check('a status outside the vocabulary is refused by the foreign key', refused);
  }

  /* ----------------------------------------------------------- serials -- */
  await section('Serial allocation holds its documented contract');
  {
    const before = await one<any>(`SELECT next_value FROM wh_serials WHERE scope = 'roll'`);
    const alloc = `UPDATE wh_serials AS s SET next_value = s.next_value + 1
                    WHERE scope = $1 RETURNING s.next_value - 1 AS allocated`;

    const a = await one<any>(alloc, ['roll']);
    const b = await one<any>(alloc, ['roll']);
    eq('the first allocation returns the seeded next_value',
      Number(a.allocated), Number(before.next_value));
    eq('the second is the one after it', Number(b.allocated), Number(a.allocated) + 1);

    /* The reason this is a table and not a sequence: a rolled-back receiving
       must not burn a roll number, because the warehouse reads these off
       printed paper and a gap is a question somebody has to answer. */
    const atStart = await one<any>(`SELECT next_value FROM wh_serials WHERE scope = 'handover'`);
    await query('BEGIN');
    await one<any>(alloc, ['handover']);
    await query('ROLLBACK');
    const atEnd = await one<any>(`SELECT next_value FROM wh_serials WHERE scope = 'handover'`);
    eq('a rolled-back transaction consumes no serial',
      Number(atEnd.next_value), Number(atStart.next_value));

    await query(`UPDATE wh_serials SET next_value = $1 WHERE scope = 'roll'`,
      [before.next_value]);

    const scopes = (await query<any>(`SELECT scope FROM wh_serials`)).map((r) => r.scope);
    for (const s of ['roll', 'job_order', 'handover', 'receiving', 'qc:Q', 'qc:W', 'patch_log']) {
      check(`the ${s} series has a counter`, scopes.includes(s));
    }
    /* Batch and lot numbers are deliberately absent: they are scoped to a job
       order and derived as max + 1 under the parent's FOR UPDATE, so there is
       no counter that can drift out of step with the rows. */
    check('batch and lot have no counter, by design',
      !scopes.includes('batch') && !scopes.includes('lot'));

    const padded = await one<any>(
      `SELECT prefix || lpad(next_value::text, pad_width, '0') AS sample
         FROM wh_serials WHERE scope = 'roll'`);
    /*
     * R000001, R000233 — the shape, not the number.
     *
     * The value legitimately moves: seeding the counters from a migrated
     * register is step 6's whole job, and an assertion on the seeded 1 would
     * fail the moment that had run. What must hold whatever the number is, is
     * how it is rendered: the register's prefix and six digits, so R000418
     * follows R000417 rather than becoming R418.
     */
    check('a roll serial renders the way the register spells it',
      /^R\d{6}$/.test(padded.sample), padded.sample);
  }

  /* ------------------------------------------------------- idempotency -- */
  await section('Operations are idempotent by unique index');
  {
    const opId = `probe-${Date.now()}`;
    await query(`INSERT INTO wh_operations (op_id, kind) VALUES ($1, 'probe')`, [opId]);
    let dup = false;
    try {
      await query(`INSERT INTO wh_operations (op_id, kind) VALUES ($1, 'probe')`, [opId]);
    } catch (e: any) { dup = e.code === '23505'; }
    check('the same op_id twice is refused, which is what makes a retry safe', dup);
    await query(`DELETE FROM wh_operations WHERE op_id = $1`, [opId]);
  }

  /* ----------------------------------------------------------- staging -- */
  await section('Staging records where its data came from');
  {
    let refused = false;
    try {
      await query(
        `INSERT INTO wh_import_runs (source, spreadsheet_id) VALUES ('live','x')`);
    } catch (e: any) { refused = e.code === '23514'; }
    /* 'test' or 'production' and nothing else, so no count can be quoted as a
       baseline without its provenance attached. */
    check('an import run with an unknown source is refused', refused);

    const run = await one<any>(
      `INSERT INTO wh_import_runs (source, spreadsheet_id)
       VALUES ('test','probe') RETURNING id`);
    await query(
      `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
       VALUES ($1,'probe',2,'["a","b"]'::jsonb)`, [run.id]);
    let clash = false;
    try {
      await query(
        `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
         VALUES ($1,'probe',2,'["c"]'::jsonb)`, [run.id]);
    } catch (e: any) { clash = e.code === '23505'; }
    check('one row per source row per tab per run, so a re-extract cannot double', clash);

    await query(`DELETE FROM wh_import_runs WHERE id = $1`, [run.id]);
    const orphans = await one<any>(
      `SELECT COUNT(*)::int AS n FROM wh_import_rows WHERE run_id = $1`, [run.id]);
    eq('deleting a run takes its rows with it', orphans.n, 0);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
