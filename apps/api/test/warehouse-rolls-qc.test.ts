/**
 * The roll cycle and the quality cycle, end to end, with the stock landing.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-rolls-qc.test.ts
 *
 * Phase 5 step 2e, second deliverable. These two are together because both
 * post through `WarehousePgLedgerWriter`, and the thing worth proving about
 * either is not that a row was written but that **the stock arrived in the
 * right place and the arithmetic closes**.
 *
 * One roll is followed from the lorry to the shelf:
 *
 *   receive → plan → hand over → job order → report → receive the batch
 *   → complete → close
 *
 * and the balances are checked at the end of it. Then the quality cycle,
 * where nothing reaches the ledger until somebody has physically counted it.
 *
 * **Wired to nothing.** Both Sheets services still own their endpoints.
 *
 * **This rewrites the rolls, job order, batch, QC and ledger tables.**
 * Scratch only.
 */
import { WarehouseRollsPgService } from '../src/modules/warehouse/write/rolls.pg';
import { WarehouseQcPgService, openQcBatch } from '../src/modules/warehouse/write/qc.pg';
import { WarehouseStagesPgService } from '../src/modules/warehouse/write/stages.pg';
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { Principal } from '../src/common/auth';
import { query, one, tx, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, got: unknown, want: unknown) =>
  check(name, JSON.stringify(got) === JSON.stringify(want),
    `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
const section = (t: string) => console.log(`\n${t}`);

async function refuses(name: string, fn: () => Promise<unknown>, like: RegExp) {
  try { await fn(); check(name, false, 'it was allowed'); }
  catch (e: any) { check(name, like.test(String(e?.message ?? e)), String(e?.message ?? e)); }
}

const ledger = new WarehousePgLedgerWriter();
const rolls = new WarehouseRollsPgService(ledger);
const qc = new WarehouseQcPgService(ledger);
const stages = new WarehouseStagesPgService(rolls);

const amal = { id: null, email: 'amal@test', fullName: 'Amal' } as unknown as Principal;
const moataz = { id: null, email: 'moataz@test', fullName: 'Moataz' } as unknown as Principal;

const SCARF = 'Vanilla  Plain Bamboo';

async function balance(item: string, warehouse: string, location = ''): Promise<number> {
  const r = await one<any>(
    `SELECT b.qty FROM wh_balances b
       JOIN cat_items i ON i.id = b.item_id
       JOIN wh_warehouses w ON w.id = b.warehouse_id
       LEFT JOIN wh_locations l ON l.id = b.location_id
      WHERE lower(btrim(regexp_replace(i.name,'\\s+',' ','g'))) = $1
        AND w.code = $2 AND COALESCE(l.name,'') = $3`,
    [item.replace(/\s+/g, ' ').trim().toLowerCase(), warehouse, location]);
  return r ? Number(r.qty) : 0;
}

const movementCount = async () =>
  Number((await one<any>(`SELECT count(*)::int n FROM wh_movements`))!.n);

async function wipe() {
  await query(`DELETE FROM wh_qc_round_lines`);
  await query(`DELETE FROM wh_qc_rounds`);
  await query(`DELETE FROM wh_qc_lines`);
  await query(`DELETE FROM wh_qc_batches`);
  await query(`DELETE FROM wh_roll_lots`);
  await query(`DELETE FROM wh_roll_stages`);
  await query(`DELETE FROM wh_roll_batches`);
  await query(`DELETE FROM wh_roll_events`);
  await query(`DELETE FROM wh_roll_plan_log`);
  await query(`DELETE FROM wh_rolls`);
  await query(`DELETE FROM wh_documents`);
  await query(`DELETE FROM wh_job_orders`);
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM wh_roll_catalogue`);
  await query(`DELETE FROM cat_items WHERE name = $1`, [SCARF]);
  /*
   * The Bamboo material is NOT deleted, and the suite's own category no
   * longer borrows a seeded code.
   *
   * Migration 0057 seeds `Bamboo` together with three Bamboo categories, so
   * on a freshly migrated database this delete failed against
   * `cat_categories_material_id_fkey` and the suite could not run at all. It
   * worked only where an earlier run had already stripped the seed, which
   * made the result depend on what had run before. `210` was borrowed from
   * the seeded `Scarf` category too; `290` is unused by the migration.
   */
  await query(`DELETE FROM cat_sku_counters WHERE sku_code = '290'`);
  await query(`DELETE FROM cat_categories WHERE name = 'Plain Bamboo'`);
  await query(
    `UPDATE wh_serials SET next_value = 1
      WHERE scope IN ('roll','job_order','handover','receiving','qc:Q','qc:W')`);
}

async function seed() {
  await wipe();
  await query(
    `INSERT INTO cat_materials (code, name)
     SELECT 2,'Bamboo'
      WHERE NOT EXISTS (SELECT 1 FROM cat_materials WHERE name='Bamboo')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Plain Bamboo','290' FROM cat_materials WHERE name='Bamboo'`);
  await query(
    `INSERT INTO cat_items (name, material_id, category_id, sku)
     SELECT $1, c.material_id, c.id, 'WGS-210001' FROM cat_categories c
      WHERE c.name = 'Plain Bamboo'`, [SCARF]);
  await query(
    `INSERT INTO wh_roll_catalogue (code, name) VALUES ('88AD10','Vanilla Bamboo')`);
  /* The yield this suite's arithmetic assumes, set rather than inherited:
     another suite can change it, and 200 m at 1.5 is 300 pieces rather than
     286, which is a confusing way to learn that. */
  await query(
    `UPDATE wh_settings SET value = 1.43 WHERE key = 'unitsPerMeter'`);
}

async function main() {
  await seed();

  /* Costing moved to `warehouse-read-path.test.ts`, where the three
     reports built on it live too. */

  /* ================================================= the roll cycle == */
  await section('A roll arrives');
  {
    await refuses('a fabric not in the catalogue',
      () => rolls.receive(amal, { rollCode: 'NOPE', ctn: 'X', meters: 10,
        poNumber: 'PO-1' }), /is not in the roll catalogue/);
    await refuses('without a CTN',
      () => rolls.receive(amal, { rollCode: '88AD10', meters: 10,
        poNumber: 'PO-1' }), /Enter the CTN/);
    await refuses('without a purchase order',
      () => rolls.receive(amal, { rollCode: '88AD10', ctn: 'A1', meters: 10 }),
      /Enter the P.O number/);
    await refuses('with impossible metres',
      () => rolls.receive(amal, { rollCode: '88AD10', ctn: 'A1', meters: 9999,
        poNumber: 'PO-1' }), /no more than 2000/);

    const r = await rolls.receive(amal, {
      rollCode: '88AD10', ctn: 'a1', meters: 200, poNumber: 'PO-1',
    });
    eq('the roll id continues the series', r.rollId, 'R000001');

    const [roll] = await rolls.rolls();
    eq('in stock', roll.status, 'In stock');
    eq('the CTN is stored upper-cased', roll.ctn, 'A1');
    eq('and the expected units are worked out, not typed',
      roll.expectedUnits, Math.round(200 * 1.43));

    await refuses('the same carton of the same fabric twice',
      () => rolls.receive(amal, { rollCode: '88AD10', ctn: 'A1', meters: 50,
        poNumber: 'PO-2' }), /already in the register as R000001/);

    /* The caller's own key, so a retry does not receive the roll twice. */
    await rolls.receive(amal, { rollCode: '88AD10', ctn: 'B2', meters: 100,
      poNumber: 'PO-2', txId: 'retry-roll' });
    const again = await rolls.receive(amal, { rollCode: '88AD10', ctn: 'B2',
      meters: 100, poNumber: 'PO-2', txId: 'retry-roll' });
    eq('a retry with the same key receives nothing new',
      (again as any).duplicate, true);
    eq('two rolls in the register', (await rolls.rolls()).length, 2);
  }

  await section('Planning, and the gaps it leaves being closed');
  {
    await rolls.plan(amal, { rollId: 'R000001', priority: '1', note: 'first' });
    await rolls.plan(amal, { rollId: 'R000002', priority: '2' });
    const planned = (await rolls.rolls({ status: 'Planned' }));
    eq('both are planned', planned.length, 2);
    eq('in order', planned.map((r) => r.planPriority), ['1', '2']);

    eq('and the change is logged with what it was before',
      (await rolls.planLog()).some((l) => l.change === 'Priority'
        && l.after === '1'), true);

    /* Handing the first over must renumber what is left from one: a plan
       reading 1, 4, 7 is one where the numbers no longer mean position. */
    await rolls.issue(amal, { rollIds: ['R000001'] });
    eq('the one still planned is renumbered to the top',
      (await rolls.rolls({ status: 'Planned' }))[0].planPriority, '1');
  }

  await section('The handover paper and its serial');
  {
    const roll = (await rolls.rolls()).find((r) => r.rollId === 'R000001')!;
    eq('the roll is handed over', roll.status, 'Handed over');

    const doc = await one<any>(
      `SELECT serial, document_kind, reference, units FROM wh_documents`);
    eq('a handover document was written', doc.document_kind, 'Handover');
    eq('with its own serial', doc.serial, 'W.R 001');
    eq('naming the rolls, not a job order', doc.reference, 'R000001');
    eq('and the units they are expected to make', Number(doc.units), 286);

    await refuses('a roll already handed over cannot go again',
      () => rolls.issue(amal, { rollIds: ['R000001'] }),
      /is "Handed over" and cannot go straight to "Handed over"/);
    await refuses('and thirty is the ceiling',
      () => rolls.issue(amal, { rollIds: Array(31).fill('R000002') }),
      /Thirty rolls at most/);
  }

  await section('The workshop opens a job order');
  {
    const r = await rolls.startJobOrder(amal, { rollId: 'R000001' });
    eq('the number is the next in the series', r.operationOrder, 'J.O 001');
    eq('and the pieces are worked out from the metres', r.expectedUnits, 286);

    const [job] = await rolls.jobOrders();
    eq('at workshop', job.status, 'At workshop');
    eq('with the roll on it', job.rollIds, 'R000001');
    eq('and the roll follows',
      (await rolls.rolls()).find((x) => x.rollId === 'R000001')!.status,
      'At workshop');

    await refuses('a roll still in stock cannot open one',
      () => rolls.startJobOrder(amal, { rollId: 'R000002' }),
      /is "Planned" and cannot go straight to "At workshop"/);
  }

  await section('The workshop reports what it made');
  {
    await refuses('grades that do not add up',
      () => rolls.report(amal, { operationOrder: 'J.O 001', total: 100,
        gradeA: 50, gradeB: 10, gradeC: 10 }), /must equal A \+ B \+ C/);
    await refuses('global beyond grade A',
      () => rolls.report(amal, { operationOrder: 'J.O 001', total: 100,
        gradeA: 60, gradeB: 40, gradeC: 0, global: 61 }),
      /cannot be more than Grade A/);

    const r = await rolls.report(amal, {
      operationOrder: 'J.O 001', total: 100,
      gradeA: 70, gradeB: 20, gradeC: 10, global: 20, note: 'first patch',
    });
    eq('the first patch is numbered one', r.batch, 1);

    const [batch] = await rolls.batches('J.O 001');
    eq('reported', batch.status, 'Reported');
    eq('with the grades the workshop sorted',
      [batch.workshop.a, batch.workshop.b, batch.workshop.c], [70, 20, 10]);
    eq('and the job order totals follow',
      (await rolls.jobOrders())[0].workshopTotal, 100);

    /* A correction rewrites the patch instead of adding another — and only
       a manager may, or a typo becomes a second patch and the job order
       reads as having produced twice. */
    await refuses('a correction by somebody who cannot manage',
      () => rolls.report(amal, { operationOrder: 'J.O 001', batch: 1,
        total: 90, gradeA: 60, gradeB: 20, gradeC: 10 }),
      /can only be changed by a manager/);

    await rolls.report(moataz, { operationOrder: 'J.O 001', batch: 1,
      total: 90, gradeA: 60, gradeB: 20, gradeC: 10, global: 20 }, true);
    eq('a manager\'s correction rewrites the patch',
      (await rolls.batches('J.O 001')).length, 1);
    eq('with the new figures',
      (await rolls.batches('J.O 001'))[0].workshop.total, 90);
    eq('and the job order re-totals rather than double-counting',
      (await rolls.jobOrders())[0].workshopTotal, 90);
  }

  await section('The warehouse receives the patch, and the stock lands');
  {
    await refuses('without saying which item these pieces are',
      () => rolls.receiveBatch(amal, { operationOrder: 'J.O 001', batch: 1,
        gradeA: 60, gradeB: 20, gradeC: 10, global: 20,
        note: 'J.O 001 first' }),
      /Pick the item these pieces belong to/);

    await refuses('with a note that does not name the job order',
      () => rolls.receiveBatch(amal, { operationOrder: 'J.O 001', batch: 1,
        gradeA: 60, gradeB: 20, gradeC: 10, item: SCARF, note: 'whatever' }),
      /must start with the job order number/);

    await refuses('more than the order has left to give',
      () => rolls.receiveBatch(amal, { operationOrder: 'J.O 001', batch: 1,
        gradeA: 400, gradeB: 0, gradeC: 0, item: SCARF, note: 'J.O 001' }),
      /Over by \d+ pieces/);

    const before = await movementCount();
    const r = await rolls.receiveBatch(amal, {
      operationOrder: 'J.O 001', batch: 1,
      gradeA: 60, gradeB: 20, gradeC: 10, global: 20,
      item: SCARF, note: 'J.O 001 first patch',
    });
    eq('ninety pieces received', r.received, 90);

    /*
     * One Receiving into WH-03 for the total, then a Transfer per grade.
     * Nine ledger rows, not five: a transfer is TWO movements — one out of
     * where it was and one into where it goes — because that is what a
     * balance per item per place is. One in, four transfers, eight rows.
     */
    eq('nine movements: one in, and four transfers of two rows each',
      await movementCount() - before, 9);
    eq('nothing is left in the staging warehouse',
      await balance(SCARF, 'WH-03'), 0);
    eq('grade A for the local market', await balance(SCARF, 'WH-02', 'Local'), 40);
    eq('grade A set aside for global', await balance(SCARF, 'WH-02', 'Global'), 20);
    eq('grade B', await balance(SCARF, 'WH-04', 'B'), 20);
    eq('grade C', await balance(SCARF, 'WH-04', 'C'), 10);

    const total = await balance(SCARF, 'WH-02', 'Local')
      + await balance(SCARF, 'WH-02', 'Global')
      + await balance(SCARF, 'WH-04', 'B') + await balance(SCARF, 'WH-04', 'C');
    eq('and the four add up to what went in', total, 90);

    eq('the batch is received',
      (await rolls.batches('J.O 001'))[0].status, 'Received');
    eq('the job order totals the receipt',
      (await rolls.jobOrders())[0].gradeA, 60);

    await refuses('and it cannot be received twice',
      () => rolls.receiveBatch(amal, { operationOrder: 'J.O 001', batch: 1,
        gradeA: 60, gradeB: 20, gradeC: 10, item: SCARF, note: 'J.O 001' }),
      /already received/);
  }

  await section('A retry of a half-finished receipt does not double the stock');
  {
    /*
     * The five postings are not one transaction — each is its own ledger
     * entry — so a retry has to skip the legs that already went in. The key
     * is derived from the job order and batch, so a retry from a different
     * tab is still the same key.
     */
    const before = await movementCount();
    const localBefore = await balance(SCARF, 'WH-02', 'Local');

    /* The same five legs again, by their own op ids. */
    await (rolls as any).postWorkshopStock(amal, {
      serial: 'J.O 001', batch: 1, item: SCARF, note: 'J.O 001 first patch',
      a: 60, b: 20, c: 10, global: 20,
    }, false);

    eq('not one new movement', await movementCount(), before);
    eq('and the balance is where it was',
      await balance(SCARF, 'WH-02', 'Local'), localBefore);
  }

  await section('Completing and closing');
  {
    await rolls.report(amal, { operationOrder: 'J.O 001', total: 10,
      gradeA: 10, gradeB: 0, gradeC: 0 });
    await refuses('a job order with a patch still waiting cannot complete',
      () => rolls.complete(amal, 'J.O 001'),
      /reported by the workshop but not received yet/);

    const second = await rolls.receiveBatch(moataz, {
      operationOrder: 'J.O 001', batch: 2, gradeA: 10, gradeB: 0, gradeC: 0,
      item: SCARF, note: 'J.O 001 second',
    }, true);
    eq('the second patch lands too',
      await balance(SCARF, 'WH-02', 'Local'), 50);

    /*
     * The warehouse counted exactly what the workshop reported, so receiving
     * answers with a difference of nothing. The figure is answered either
     * way — a quiet discrepancy is the one that costs a day later.
     */
    eq('receiving reports the difference against the workshop',
      second.difference, { a: 0, b: 0, c: 0 });

    await refuses('closing before completing',
      () => rolls.close(amal, 'J.O 001'), /only a delivered job order closes/);

    /*
     * The workshop has to have said it is finished.
     *
     * Without this the warehouse can reconcile an order while the workshop
     * is still producing against it, and the pieces that arrive afterwards
     * read as a shortage somewhere else.
     */
    await refuses('a job order the workshop has not closed cannot complete',
      () => rolls.complete(amal, 'J.O 001'), /has not closed J.O 001 yet/);

    await rolls.report(amal, { operationOrder: 'J.O 001', total: 1,
      gradeA: 1, gradeB: 0, gradeC: 0 });
    await rolls.receiveBatch(moataz, {
      operationOrder: 'J.O 001', batch: 3, gradeA: 1, gradeB: 0, gradeC: 0,
      item: SCARF, note: 'J.O 001 last', fullyDelivered: true,
    }, true);

    const done = await rolls.complete(amal, 'J.O 001', 'all in');
    eq('delivered', (await rolls.jobOrders())[0].status, 'Delivered');

    /*
     * Completing reconciles. This answered `{ ok: true }` and wrote neither
     * `variance` nor `flag`, so an order closed forty pieces short looked
     * exactly like one that balanced.
     */
    check('completing reports a variance', typeof done.variance === 'number');
    check('and a deficit percentage',
      typeof done.deficitPct === 'number');
    check('and a verdict somebody can read', !!done.flag);
    check('which names how many patches went into it',
      /patch/.test(done.flag));

    const verdict = await one<any>(
      `SELECT variance, flag FROM wh_job_orders WHERE serial = 'J.O 001'`);
    eq('and stores the variance against the job order',
      Number(verdict.variance), done.variance);
    eq('with the verdict beside it', verdict.flag, done.flag);

    await rolls.close(amal, 'J.O 001');
    eq('closed', (await rolls.jobOrders())[0].status, 'Closed');
    eq('and the roll with it',
      (await rolls.rolls()).find((r) => r.rollId === 'R000001')!.status, 'Closed');

    /* A CTN may come round again once its roll is closed. */
    const again = await rolls.receive(amal, {
      rollCode: '88AD10', ctn: 'A1', meters: 50, poNumber: 'PO-9' });
    check('so the same carton can be received again', !!again.rollId);
  }

  await section('finishJobOrder marks the run finished from the workshop side');
  {
    await rolls.receive(amal, { rollCode: '88AD10', ctn: 'C3', meters: 100,
      poNumber: 'PO-3' });
    const made = await rolls.rolls();
    const fresh = made[made.length - 1].rollId;
    await rolls.issue(amal, { rollIds: [fresh] });
    const job = await rolls.startJobOrder(amal, { rollId: fresh });

    await refuses('with nothing reported',
      () => rolls.finishJobOrder(amal, job.operationOrder),
      /Record the quantity first/);

    await rolls.report(amal, { operationOrder: job.operationOrder, total: 5,
      gradeA: 5, gradeB: 0, gradeC: 0 });
    await rolls.finishJobOrder(amal, job.operationOrder);
    eq('the flag goes on the last patch',
      (await rolls.batches(job.operationOrder)).slice(-1)[0].fullyDelivered, true);
    await refuses('and it cannot be said twice',
      () => rolls.finishJobOrder(amal, job.operationOrder),
      /already marked as closed/);
    await refuses('nor can another patch be reported after it',
      () => rolls.report(amal, { operationOrder: job.operationOrder, total: 1,
        gradeA: 1, gradeB: 0, gradeC: 0 }), /already marked fully delivered/);
  }

  /* ======================================== stages, through real rolls = */
  await section('Stages hands a lot over, and the batch is really reported');
  {
    await rolls.receive(amal, { rollCode: '88AD10', ctn: 'D4', meters: 100,
      poNumber: 'PO-4' });
    const made = await rolls.rolls();
    const fresh = made[made.length - 1].rollId;
    await rolls.issue(amal, { rollIds: [fresh] });
    const job = await rolls.startJobOrder(amal, { rollId: fresh });
    const oo = job.operationOrder;

    await stages.startCutting(amal, oo);
    await stages.releaseLot(amal, { operationOrder: oo, meters: 100 });
    await stages.sendToQuality(amal, { operationOrder: oo, lot: 1, quantity: 30 });
    await stages.count(amal, { operationOrder: oo, lot: 1, counted: 30 });
    await stages.endCutting(amal, oo);

    const r = await stages.handOver(amal, {
      operationOrder: oo, lot: 1, gradeA: 25, gradeB: 5, gradeC: 0,
    });
    eq('the handover reports a batch on the job order', r.batch, 1);
    eq('and it is the last of them, so the run is fully delivered', r.last, true);

    const [batch] = await rolls.batches(oo);
    eq('the batch really exists, with quality\'s grades',
      [batch.workshop.total, batch.workshop.a, batch.workshop.b], [30, 25, 5]);
    eq('and it is marked as the last', batch.fullyDelivered, true);
    eq('the lot is with the warehouse',
      (await stages.lots(oo))[0].status, 'Warehouse');
  }

  /* ================================================ the quality cycle = */
  await section('Quality: nothing reaches the ledger until it is counted');
  {
    const itemId = (await one<any>(
      `SELECT id FROM cat_items WHERE name = $1`, [SCARF]))!.id;

    /* A batch is opened by a transfer into WH-05; the stock is already
       there, which is what quality is holding. */
    await ledger.post(moataz, {
      type: 'OPENBAL', lines: [{ item: SCARF, quantity: 40 }],
      warehouse: 'WH-05', location: 'Worood Quality',
    }, true);

    await tx(async (c) => {
      await openQcBatch(c, {
        serial: 'Q.C 001', createdBy: 'Amal', reference: 'T-1',
        lines: [{ itemId, sent: 40 }],
      });
    });

    const fresh = await qc.batch('Q.C 001');
    eq('a new batch', fresh.status, 'New');
    eq('with what was sent', fresh.lines[0].sent, 40);
    /* Not counted is not counted zero. */
    eq('and nothing counted yet', fresh.lines[0].got, null);

    await refuses('quality cannot hand back before counting in',
      () => qc.handBack(amal, { serial: 'Q.C 001',
        lines: [{ item: SCARF, quantity: 1, warehouse: 'WH-02', location: 'Local' }] }),
      /has not been counted in yet/);

    const r = await qc.receive(amal, {
      serial: 'Q.C 001', counted: [{ item: SCARF, got: 38 }],
    });
    eq('two short at the door, recorded where it happened',
      r.shortfall, [{ item: SCARF, sent: 40, got: 38 }]);
    await refuses('and counting in twice is refused',
      () => qc.receive(amal, { serial: 'Q.C 001',
        counted: [{ item: SCARF, got: 38 }] }), /was already counted in/);

    await qc.acknowledge(moataz, 'Q.C 001', 'supplier short-shipped');
    await refuses('a difference is seen once',
      () => qc.acknowledge(moataz, 'Q.C 001'), /Already seen by Moataz/);
  }

  await section('A hand-back, and the confirm that writes the ledger');
  {
    const before = await movementCount();
    await qc.handBack(amal, {
      serial: 'Q.C 001',
      lines: [{ item: SCARF, quantity: 30, warehouse: 'WH-02', location: 'Local' }],
    });
    eq('nothing reached the ledger yet', await movementCount(), before);

    await refuses('a second hand-back while one is waiting',
      () => qc.handBack(amal, { serial: 'Q.C 001',
        lines: [{ item: SCARF, quantity: 1, warehouse: 'WH-02', location: 'Local' }] }),
      /already has a hand-back waiting/);

    await refuses('confirming something quality did not name',
      () => qc.confirm(moataz, { serial: 'Q.C 001', round: 1,
        counted: [{ item: SCARF, warehouse: 'WH-04', location: 'B', quantity: 5 }] }),
      /was not part of hand-back 1/);
    await refuses('or more than it sent',
      () => qc.confirm(moataz, { serial: 'Q.C 001', round: 1,
        counted: [{ item: SCARF, warehouse: 'WH-02', location: 'Local', quantity: 31 }] }),
      /quality handed back 30, and 31 were counted/);

    const localBefore = await balance(SCARF, 'WH-02', 'Local');
    const qcBefore = await balance(SCARF, 'WH-05', 'Worood Quality');

    /*
     * A count that differs from what quality said needs a reason — and the
     * refusal has to come before anything moves. The Sheets implementation
     * demanded the reason *after* queuing the ledger rows, so a keeper who
     * corrected a quantity and left the note empty saw an error, confirmed
     * again, and moved the stock twice.
     */
    const beforeRefusal = await movementCount();
    await refuses('a changed count with no reason',
      () => qc.confirm(moataz, { serial: 'Q.C 001', round: 1,
        counted: [{ item: SCARF, warehouse: 'WH-02', location: 'Local',
          quantity: 28 }] }),
      /Say why the count differs/);
    eq('and nothing moved when it was refused',
      await movementCount(), beforeRefusal);

    /* Quality said thirty, the keeper counted twenty-eight. The ledger
       records what the warehouse counted. */
    const confirmed = await qc.confirm(moataz, {
      serial: 'Q.C 001', round: 1,
      counted: [{ item: SCARF, warehouse: 'WH-02', location: 'Local', quantity: 28 }],
      note: 'two still in the box',
    });

    /*
     * `{ ok, rows, difference }`. This answered `{ ok: true }` alone, so the
     * panel that shows the keeper what they just booked against what quality
     * claimed rendered nothing — no error, no figures, nobody told.
     */
    eq('two ledger rows per confirmed line', confirmed.rows, 2);
    eq('and the difference is reported, line by line', confirmed.difference,
      [{ item: SCARF, handedBack: 30, counted: 28, gap: -2 }]);

    eq('twenty-eight moved, not thirty',
      await balance(SCARF, 'WH-02', 'Local'), localBefore + 28);
    eq('and left quality',
      await balance(SCARF, 'WH-05', 'Worood Quality'), qcBefore - 28);

    const b = await qc.batch('Q.C 001');
    eq('the line records what was done and what went missing',
      [b.lines[0].done, b.lines[0].short], [28, 2]);
    eq('the round is confirmed', b.state.rounds[0].status, 'Confirmed');
    eq('with what the keeper actually counted',
      b.state.rounds[0].lines[0].counted, 28);

    await refuses('and it cannot be confirmed again',
      () => qc.confirm(moataz, { serial: 'Q.C 001', round: 1,
        counted: [{ item: SCARF, warehouse: 'WH-02', location: 'Local', quantity: 1 }] }),
      /already confirmed/);
  }

  await section('Recalling a hand-back leaves the ledger alone');
  {
    const before = await movementCount();
    await qc.handBack(amal, {
      serial: 'Q.C 001',
      lines: [{ item: SCARF, quantity: 5, warehouse: 'WH-04', location: 'B' }],
    });
    await qc.recall(amal, 'Q.C 001', 2, 'wrong pile');
    eq('nothing was posted', await movementCount(), before);

    const b = await qc.batch('Q.C 001');
    eq('the round is recalled, not deleted', b.state.rounds[1].status, 'Recalled');
    eq('and it keeps its lines', b.state.rounds[1].lines.length, 1);
    await refuses('a recalled round cannot be confirmed',
      () => qc.confirm(moataz, { serial: 'Q.C 001', round: 2,
        counted: [{ item: SCARF, warehouse: 'WH-04', location: 'B', quantity: 5 }] }),
      /already recalled/);
  }

  await section('Short and found');
  {
    const b = await qc.batch('Q.C 001');
    const left = b.lines[0].got! - b.lines[0].done - b.lines[0].short;
    await refuses('more than is unaccounted for',
      () => qc.markShort(moataz, { serial: 'Q.C 001', item: SCARF,
        quantity: left + 1, reason: 'lost' }), /are unaccounted for/);

    /*
     * A shortage has to say why. `short = 2` is a number nobody can act on
     * weeks later, which is exactly when it gets read — this took an
     * optional `comment` and then discarded it.
     */
    await refuses('a shortage with no reason at all',
      () => qc.markShort(moataz, { serial: 'Q.C 001', item: SCARF,
        quantity: 2 }), /Say what happened to them/);

    await qc.markShort(moataz, { serial: 'Q.C 001', item: SCARF, quantity: 2,
      reason: 'dropped in the wash' });
    eq('the shortage grows',
      (await qc.batch('Q.C 001')).lines[0].short, 4);
    eq('and the reason is kept, not just the number',
      (await qc.batch('Q.C 001')).state.shortages
        .map((x: any) => [x.item, x.quantity, x.reason]),
      [[SCARF, 2, 'dropped in the wash']]);

    /* Pieces that turn up go back into stock where they were counted, and
       the movement goes first. */
    const qcBefore = await balance(SCARF, 'WH-05', 'Worood Quality');
    const found = await qc.markFound(moataz, {
      serial: 'Q.C 001', item: SCARF, quantity: 3, comment: 'behind the bench',
    });
    eq('the stock comes back where it was counted',
      await balance(SCARF, 'WH-05', 'Worood Quality'), qcBefore + 3);
    eq('and the shortage shrinks', found.stillMissing, 1);
    eq('on the line too', (await qc.batch('Q.C 001')).lines[0].short, 1);
    eq('and the recovery is recorded beside the shortage',
      (await qc.batch('Q.C 001')).state.found
        .map((x: any) => [x.item, x.quantity, x.reason]),
      [[SCARF, 3, 'behind the bench']]);

    await refuses('more than was recorded missing',
      () => qc.markFound(moataz, { serial: 'Q.C 001', item: SCARF, quantity: 9 }),
      /You can add at most 1/);
  }

  await section('The quality batch reads as one coherent record');
  {
    const b = await qc.batch('Q.C 001');
    const line = b.lines[0];
    eq('counted in', line.got, 38);
    eq('what left quality plus what is missing is what it held',
      line.done + line.short, 32);
    eq('both rounds are on the record', b.state.rounds.length, 2);
    eq('and the cycle is read off the serial', b.cycle, 'Q');
  }

  await wipe();
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
