/**
 * Returns and the workshop stages, on PostgreSQL.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-returns-stages.test.ts
 *
 * Phase 5 step 2e, first deliverable. These two are together because they
 * share nothing: returns live in `wh_return_issues` / `wh_patches` /
 * `wh_patch_comments`, stages in `wh_roll_stages` / `wh_roll_lots`, and
 * neither touches the ledger. Rolls and QC, which do, come next.
 *
 * The workflows are followed end to end rather than exercised a method at a
 * time, because the rules that matter here are about **order**: a patch that
 * cannot be completed before it is sent, a lot that cannot be handed over
 * before it is counted, a comment whose count must not drift from the
 * conversation it describes.
 *
 * **Wired to nothing.** Both services still write to the sheet.
 *
 * **This rewrites the returns, patch and lot tables.** Scratch only.
 */
import { WarehouseReturnsPgService } from '../src/modules/warehouse/write/returns.pg';
import { WarehouseStagesPgService, BatchReporter }
  from '../src/modules/warehouse/write/stages.pg';
import { Principal } from '../src/common/auth';
import { query, one, closeDb } from '../src/common/db';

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

const amal = { id: null, email: 'amal@test', fullName: 'Amal' } as unknown as Principal;
const moataz = { id: null, email: 'moataz@test', fullName: 'Moataz' } as unknown as Principal;

/** The rolls cycle, stubbed: it is the next deliverable, not this one. */
class StubReporter implements BatchReporter {
  calls: any[] = [];
  fail = false;
  async report(_p: Principal, dto: any) {
    if (this.fail) throw new Error('the batch could not be reported');
    this.calls.push(dto);
    return { ok: true, batch: this.calls.length };
  }
}

const returns = new WarehouseReturnsPgService();
let reporter: StubReporter;
let stages: WarehouseStagesPgService;

async function wipe() {
  await query(`DELETE FROM wh_patch_comments`);
  await query(`DELETE FROM wh_patches`);
  await query(`DELETE FROM wh_return_issues`);
  await query(`DELETE FROM wh_rolls`);
  await query(`DELETE FROM wh_roll_lots`);
  await query(`DELETE FROM wh_roll_stages`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_job_orders`);
  /* This suite's own catalogue fixture, removed in the order the foreign
     keys allow: balances point at items, items at categories, categories at
     materials. Cleared at the start as well as the end, so a run that died
     half-way does not poison the next one — which is how this line came to
     be written. */
  await query(`DELETE FROM cat_items WHERE name = 'Ledger Item'`);
  /* The seeded name decisions and kind rules reference a category by its
     three-digit code, and a category cannot be removed while one of them
     names it. Scoped to this suite's own category, for the same reason the
     deletes around it are. */
  const scoped = `(SELECT sku_code FROM cat_categories
                    WHERE name = 'Square Silk Scarf')`;
  await query(`DELETE FROM wh_ledger_name_decisions
                WHERE create_sku_code IN ${scoped}`);
  await query(`DELETE FROM wh_ledger_kind_rules WHERE sku_code IN ${scoped}`);
  await query(`DELETE FROM cat_sku_counters WHERE sku_code IN ${scoped}`);
  await query(`DELETE FROM cat_categories WHERE name = 'Square Silk Scarf'
                AND NOT EXISTS (SELECT 1 FROM cat_items i
                                 WHERE i.category_id = cat_categories.id)`);
  await query(`DELETE FROM cat_materials WHERE name = 'Silk'
                AND NOT EXISTS (SELECT 1 FROM cat_categories c
                                 WHERE c.material_id = cat_materials.id)`);
  await query(`UPDATE wh_serials SET next_value = 1 WHERE scope = 'patch_log'`);
}

async function main() {
  await wipe();
  reporter = new StubReporter();
  stages = new WarehouseStagesPgService(reporter);

  /* ================================================= RETURN ISSUES === */
  await section('Logging a return issue');
  {
    const r = await returns.logIssue(amal, {
      order: '#10500', orderType: 'Local', shippedPatch: 'P-40',
      shippedItems: 'Vanilla Plain Bamboo, Sira Printed Cotton',
      returnedItems: 'Vanilla Plain Bamboo',
      warehouse: 'WH-02', location: 'Local',
    });
    check('it gets a readable id', /^RI-\d{8}-\d{4}$/.test(r.id), r.id);

    const [issue] = await returns.issues();
    eq('it reads back with what was shipped and what came home',
      [issue.shippedItems, issue.returnedItems],
      ['Vanilla Plain Bamboo, Sira Printed Cotton', 'Vanilla Plain Bamboo']);
    eq('open by default', issue.status, 'Open');
    eq('with the place resolved', [issue.warehouse, issue.location],
      ['WH-02', 'Local']);
    eq('and who logged it', issue.enteredBy, 'Amal');
    eq('the open count sees it', (await returns.openCount()).open, 1);
  }

  await section('What logging refuses');
  {
    await refuses('no order number',
      () => returns.logIssue(amal, { order: ' ', shippedItems: 'x',
        returnedItems: 'y', warehouse: 'WH-02' }), /Enter the order number/);

    await refuses('nothing shipped and nothing returned',
      () => returns.logIssue(amal, { order: '#1', shippedItems: '',
        returnedItems: '', warehouse: 'WH-02' }),
      /there is no issue to look at/);

    await refuses('an unknown warehouse',
      () => returns.logIssue(amal, { order: '#1', shippedItems: 'x',
        returnedItems: 'y', warehouse: 'WH-99' }), /is not a warehouse/);

    await refuses('a location not in that warehouse',
      () => returns.logIssue(amal, { order: '#1', shippedItems: 'x',
        returnedItems: 'y', warehouse: 'WH-02', location: 'Sewing' }),
      /is not a location in WH-02/);

    eq('and none of them logged anything', (await returns.issues()).length, 1);
  }

  await section('Resolving an issue needs somebody to say what was done');
  {
    const [issue] = await returns.issues();
    await refuses('closing it with nothing said is refused',
      () => returns.updateIssue(moataz, { id: issue.id, status: 'Resolved' }),
      /Say what was done before closing it/);
    eq('so it is still open', (await returns.openCount()).open, 1);

    await returns.updateIssue(moataz, {
      id: issue.id, status: 'Resolved', comment: 'One piece was never sent.',
    });
    const [closed] = await returns.issues();
    eq('resolved', closed.status, 'Resolved');
    eq('with the comment', closed.comment, 'One piece was never sent.');
    eq('and who handled it', closed.handledBy, 'Moataz');
    eq('the open count drops', (await returns.openCount()).open, 0);

    /* Reopening keeps the comment rather than clearing it. */
    await returns.updateIssue(moataz, { id: issue.id, status: 'Open' });
    const [reopened] = await returns.issues();
    eq('reopening does not erase what was said',
      reopened.comment, 'One piece was never sent.');
    eq('and it is open again', reopened.status, 'Open');

    await refuses('an issue that does not exist',
      () => returns.updateIssue(moataz, { id: 'RI-nope', status: 'Open' }),
      /No such issue/);
  }

  await section('Filtering and searching issues');
  {
    await returns.logIssue(amal, {
      order: '#10600', shippedItems: 'Alaria Modal Scarf',
      returnedItems: 'nothing', warehouse: 'WH-05', location: 'Return Check',
    });
    const [latest] = await returns.issues();
    await returns.updateIssue(moataz,
      { id: latest.id, status: 'Resolved', comment: 'Lost in transit.' });

    eq('by status, open', (await returns.issues({ status: 'Open' })).length, 1);
    eq('by status, resolved', (await returns.issues({ status: 'Resolved' })).length, 1);
    eq('by order number', (await returns.issues({ q: '10600' })).length, 1);
    eq('by item name', (await returns.issues({ q: 'alaria' })).length, 1);
    eq('by who logged it', (await returns.issues({ q: 'amal' })).length, 2);
    eq('and a search that matches nothing', (await returns.issues({ q: 'zzz' })).length, 0);
  }

  await section('Which patch an order went out on');
  {
    eq('nothing known yet', (await returns.patchForOrder('#10500')).patch, null);

    /* The ledger, as step 2d writes it. */
    await query(
      `INSERT INTO cat_materials (code, name) VALUES (3,'Silk')
       ON CONFLICT DO NOTHING`);
    await query(
      `INSERT INTO cat_categories (material_id, name, sku_code)
       SELECT id,'Square Silk Scarf','320' FROM cat_materials WHERE name='Silk'
       ON CONFLICT DO NOTHING`);
    await query(
      `INSERT INTO cat_items (name, material_id, category_id)
       SELECT 'Ledger Item', c.material_id, c.id FROM cat_categories c
        WHERE c.name = 'Square Silk Scarf'`);
    const move = (day: string, patch: string, national: string) => query(
      `INSERT INTO wh_movements
         (business_date, item_id, warehouse_id, kind, qty_out, patch, national_order)
       SELECT $1::date, i.id, w.id, 'NEW ORDER', 1, $2, $3
         FROM cat_items i, wh_warehouses w
        WHERE i.name = 'Ledger Item' AND w.code = 'WH-02'`,
      [day, patch, national]);

    await move('2026-11-01', 'P-41', '#10500');
    eq('the patch is found', (await returns.patchForOrder('#10500')).patch, 'P-41');
    eq('with or without the hash',
      (await returns.patchForOrder('10500')).patch, 'P-41');

    /* An order sent twice was reshipped; a return is almost always against
       the later patch. */
    await move('2026-11-09', 'P-77', '#10500');
    eq('and the newest wins when an order was reshipped',
      (await returns.patchForOrder('#10500')).patch, 'P-77');

    /* The trigger projected these movements into `wh_balances`, which
       references `cat_items` — so the projection has to be rebuilt before
       the item can go. The same order the other suites learned the hard
       way. */
    await query(`DELETE FROM wh_movements`);
    await query(`SELECT wh_rebuild_balances()`);
    await query(`DELETE FROM cat_items WHERE name = 'Ledger Item'`);
  }

  /* ==================================================== PATCH LOG ==== */
  await section('Saving a patch opens its row');
  {
    const r = await returns.recordPatchSent(amal,
      { patch: '#P-100', how: 'save', orders: 4, units: 30 });
    eq('created', r.created, true);
    eq('sent', r.status, 'Sent');
    eq('with the first serial', r.serial, 1);
    eq('and no reprints yet', r.times, 0);

    const [p] = await returns.patches();
    eq('the hash is stripped from the patch number', p.patch, 'P-100');
    eq('orders and units are kept', [p.orders, p.units], [4, 30]);
    eq('and who sent it', p.sentBy, 'Amal');
  }

  await section('Printing counts a reprint and never creates a row');
  {
    const ghost = await returns.recordPatchSent(amal,
      { patch: 'P-NEVER-SAVED', how: 'print' });
    eq('printing an unknown patch creates nothing', ghost.created, false);
    eq('and says so quietly', ghost.status, '');
    eq('the log is unchanged', (await returns.patches()).length, 1);

    await returns.recordPatchSent(amal, { patch: 'P-100', how: 'print' });
    await returns.recordPatchSent(amal, { patch: 'P-100', how: 'print' });
    const [p] = await returns.patches();
    eq('two prints are two reprints', p.timesSent, 2);
    eq('and the serial did not change', p.serial, '1');
  }

  await section('Serials are allocated, not derived from the rows');
  {
    await returns.recordPatchSent(amal, { patch: 'P-200', how: 'save' });
    await returns.recordPatchSent(amal, { patch: 'P-300', how: 'save' });
    const serials = (await returns.patches()).map((p) => p.serial).sort();
    eq('each patch has its own number', serials, ['1', '2', '3']);

    /* Two patches saved at the same instant must not share a number. The
       Sheets path reads MAX(serial) + 1 and writes it back, which both
       would pass; here the counter is advanced by one UPDATE … RETURNING. */
    await Promise.all([
      returns.recordPatchSent(amal, { patch: 'P-400', how: 'save' }),
      returns.recordPatchSent(amal, { patch: 'P-500', how: 'save' }),
    ]);
    const all = (await returns.patches()).map((p) => Number(p.serial));
    eq('five patches, five distinct serials', new Set(all).size, 5);
  }

  await section('A patch moves along its four words, in order');
  {
    await refuses('a patch nobody sent cannot be completed',
      () => returns.setPatchStatus(moataz, 'P-NOPE', 'Complete'),
      /This patch was never sent/);

    await refuses('resolving one with nothing reported is refused',
      () => returns.setPatchStatus(moataz, 'P-200', 'Resolved'),
      /Nothing was reported on that patch/);

    await returns.setPatchStatus(moataz, 'P-200', 'Issue reported');
    eq('an issue can be reported on a sent patch',
      (await returns.patches()).find((p) => p.patch === 'P-200')!.status,
      'Issue reported');

    /* Completing a patch that already has a problem reported on it would
       bury the problem rather than answer it. */
    await refuses('and it cannot then be completed',
      () => returns.setPatchStatus(moataz, 'P-200', 'Complete'),
      /That patch is Issue reported/);

    await returns.setPatchStatus(moataz, 'P-200', 'Resolved');
    const resolved = (await returns.patches()).find((p) => p.patch === 'P-200')!;
    eq('resolving settles it', resolved.status, 'Resolved');
    eq('with who settled it', resolved.closedBy, 'Moataz');
    check('and when', !!resolved.closedAt);

    await returns.setPatchStatus(moataz, 'P-300', 'Complete');
    eq('a clean patch completes straight from Sent',
      (await returns.patches()).find((p) => p.patch === 'P-300')!.status,
      'Complete');
    await refuses('and cannot be completed twice',
      () => returns.setPatchStatus(moataz, 'P-300', 'Complete'),
      /That patch is Complete/);
  }

  await section('Saving onto a closed patch reopens it and clears the settlement');
  {
    const before = (await returns.patches()).find((p) => p.patch === 'P-300')!;
    eq('it is settled', [before.status, before.closedBy],
      ['Complete', 'Moataz']);

    const r = await returns.recordPatchSent(amal,
      { patch: 'P-300', how: 'save', orders: 9 });
    eq('it reopens', r.status, 'Sent');
    eq('and says so', (r as any).reopened, true);

    const after = (await returns.patches()).find((p) => p.patch === 'P-300')!;
    eq('a patch with new orders on it is not Complete', after.status, 'Sent');
    eq('and nobody is recorded as having settled it', after.closedBy, '');
    eq('the new orders are kept', after.orders, 9);

    /* Printing must never reopen: printing a patch is not producing one. */
    await returns.setPatchStatus(moataz, 'P-300', 'Complete');
    const printed = await returns.recordPatchSent(amal,
      { patch: 'P-300', how: 'print' });
    eq('printing a completed patch leaves it completed', printed.status, 'Complete');
    eq('and does not reopen it',
      (await returns.patches()).find((p) => p.patch === 'P-300')!.status,
      'Complete');
  }

  await section('Comments, and the count that describes them');
  {
    await returns.comment(amal, 'P-100', 'Two pieces were short.');
    await returns.comment(moataz, 'P-100', 'Checked — supplier error.');

    const conversation = await returns.comments('P-100');
    eq('both comments, oldest first', conversation.map((c) => c.comment),
      ['Two pieces were short.', 'Checked — supplier error.']);
    eq('each with its author', conversation.map((c) => c.by), ['Amal', 'Moataz']);

    eq('and the count on the patch row agrees',
      (await returns.patches()).find((p) => p.patch === 'P-100')!.comments, 2);

    await refuses('a comment with no patch',
      () => returns.comment(amal, ' ', 'x'), /Which patch/);
    await refuses('a comment with nothing in it',
      () => returns.comment(amal, 'P-100', '   '), /Write something/);

    /* A comment on a patch the log never recorded is still somebody's words
       about a real patch. */
    await returns.comment(amal, 'P-UNLOGGED', 'Where is this one?');
    eq('a comment on an unlogged patch is kept',
      (await returns.comments('P-UNLOGGED')).length, 1);
    eq('and does not invent a patch row',
      (await returns.patches()).some((p) => p.patch === 'P-UNLOGGED'), false);
  }

  await section('The comment count is recomputed, so it cannot drift');
  {
    /* Corrupt it on purpose and add one more: a count that is incremented
       stays wrong for ever; one that is recomputed heals. */
    await query(`UPDATE wh_patches SET comment_count = 99 WHERE patch_no = 'P-100'`);
    await returns.comment(amal, 'P-100', 'And a third.');
    eq('the next comment puts it right',
      (await returns.patches()).find((p) => p.patch === 'P-100')!.comments, 3);
  }

  /* ====================================================== STAGES ===== */
  await section('Cutting');
  {
    await query(`INSERT INTO wh_job_orders (serial, status) VALUES ('J.O 500','At workshop')`);

    await refuses('an unknown job order',
      () => stages.startCutting(amal, 'J.O 999'), /No job order/);
    await refuses('with no job order at all',
      () => stages.startCutting(amal, '  '), /Which operation order/);

    await stages.startCutting(amal, 'J.O 500');
    const s = await stages.stage('J.O 500');
    check('cutting has started', !!s?.cutStartAt);
    eq('and says who', s!.cutStartBy, 'Amal');

    await refuses('it cannot start twice',
      () => stages.startCutting(moataz, 'J.O 500'),
      /already started, by Amal/);
  }

  await section('Releasing lots');
  {
    await refuses('a lot of no metres',
      () => stages.releaseLot(amal, { operationOrder: 'J.O 500', meters: 0 }),
      /how many metres/);

    const first = await stages.releaseLot(amal,
      { operationOrder: 'J.O 500', meters: 120 });
    const second = await stages.releaseLot(amal,
      { operationOrder: 'J.O 500', meters: 80, note: 'the short end' });
    eq('lots are numbered in order', [first.lot, second.lot], [1, 2]);

    const lots = await stages.lots('J.O 500');
    eq('both are in production', lots.map((l) => l.status),
      ['Production', 'Production']);
    eq('with their metres', lots.map((l) => l.meters), [120, 80]);
    eq('and the note where one was given', lots[1].note, 'the short end');

    eq('the stage row totals them',
      (await stages.stage('J.O 500'))!.cutMeters, 200);

    await refuses('a lot on an order that has not started cutting',
      () => stages.releaseLot(amal, { operationOrder: 'J.O 999', meters: 10 }),
      /No job order/);
  }

  await section('Two lots released at the same instant');
  {
    await query(`INSERT INTO wh_job_orders (serial, status) VALUES ('J.O 501','At workshop')`);
    await stages.startCutting(amal, 'J.O 501');
    const made = await Promise.all([10, 20, 30, 40].map((m) =>
      stages.releaseLot(amal, { operationOrder: 'J.O 501', meters: m })));
    eq('four lots, four numbers', new Set(made.map((r) => r.lot)).size, 4);
    eq('numbered 1 to 4', made.map((r) => r.lot).sort(), [1, 2, 3, 4]);
    eq('and the stage total is the sum, not a race',
      (await stages.stage('J.O 501'))!.cutMeters, 100);
  }

  await section('Production, quality, and the difference between them');
  {
    await refuses('counting a lot production has not sent',
      () => stages.count(amal, { operationOrder: 'J.O 500', lot: 1, counted: 10 }),
      /is "Production" and cannot go straight to/);

    await stages.sendToQuality(amal,
      { operationOrder: 'J.O 500', lot: 1, quantity: 240 });
    const [lot1] = await stages.lots('J.O 500');
    eq('the lot is with quality', lot1.status, 'Quality');
    eq('carrying what production claimed', lot1.productionQty, 240);

    await refuses('production cannot send it twice',
      () => stages.sendToQuality(amal,
        { operationOrder: 'J.O 500', lot: 1, quantity: 10 }),
      /is "Quality" and cannot go straight to "Quality"/);

    /* A count that agrees is `Counted`; one that does not is `Difference`,
       which is a sibling and not a step after it. */
    const agreed = await stages.count(amal,
      { operationOrder: 'J.O 500', lot: 1, counted: 240 });
    eq('a count that agrees', [agreed.status, agreed.difference], ['Counted', 0]);

    await stages.sendToQuality(amal,
      { operationOrder: 'J.O 500', lot: 2, quantity: 160 });
    const short = await stages.count(moataz,
      { operationOrder: 'J.O 500', lot: 2, counted: 155 });
    eq('a count that does not is a Difference, with the number kept',
      [short.status, short.difference], ['Difference', -5]);

    eq('and the overview adds the differences across the order',
      (await stages.overview('J.O 500')).totals.difference, -5);
    eq('with the produced and counted totals beside it',
      [(await stages.overview('J.O 500')).totals.produced,
        (await stages.overview('J.O 500')).totals.counted], [400, 395]);
  }

  await section('Handing a lot to the warehouse');
  {
    await refuses('the grades have to add up to the count',
      () => stages.handOver(amal, {
        operationOrder: 'J.O 500', lot: 1, gradeA: 200, gradeB: 10, gradeC: 10 }),
      /add up to 220 and 1 counted 240/);

    await refuses('global cannot exceed grade A',
      () => stages.handOver(amal, {
        operationOrder: 'J.O 500', lot: 1,
        gradeA: 200, gradeB: 40, gradeC: 0, global: 201 }),
      /cannot be more than Grade A/);

    eq('and nothing was reported while they were refused', reporter.calls.length, 0);

    const r = await stages.handOver(amal, {
      operationOrder: 'J.O 500', lot: 1,
      gradeA: 200, gradeB: 30, gradeC: 10, global: 50,
    });
    eq('the batch was reported', reporter.calls.length, 1);
    eq('with the grades quality sorted',
      [reporter.calls[0].gradeA, reporter.calls[0].gradeB, reporter.calls[0].gradeC],
      [200, 30, 10]);
    eq('and the count as the total', reporter.calls[0].total, 240);
    eq('the lot is with the warehouse',
      (await stages.lots('J.O 500'))[0].status, 'Warehouse');

    /* Cutting has not ended and lot 2 is still out, so this is not the
       last of them. */
    eq('and it is not the last', r.last, false);
    eq('nor does the report claim it is',
      reporter.calls[0].fullyDelivered, false);

    await refuses('a lot already with the warehouse cannot go again',
      () => stages.handOver(amal, { operationOrder: 'J.O 500', lot: 1 }),
      /is "Warehouse" and cannot go straight to "Warehouse"/);
  }

  await section('The batch first, the lot second — proven by breaking it');
  {
    /*
     * "If reporting fails nothing has been written and the lot is still
     * counted and waiting. The other order marks it handed over and leaves
     * the warehouse with no batch to receive."
     */
    reporter.fail = true;
    await refuses('a handover whose batch cannot be reported fails',
      () => stages.handOver(moataz, {
        operationOrder: 'J.O 500', lot: 2, gradeA: 155 }),
      /could not be reported/);
    eq('and the lot is still counted, waiting',
      (await stages.lots('J.O 500'))[1].status, 'Difference');
    reporter.fail = false;
  }

  await section('The last lot says the order is fully delivered');
  {
    await stages.endCutting(amal, 'J.O 500');
    const r = await stages.handOver(moataz, {
      operationOrder: 'J.O 500', lot: 2, gradeA: 155,
    });
    eq('cutting is finished and no other lot is out, so this is the last',
      r.last, true);
    eq('and the report carries it',
      reporter.calls[reporter.calls.length - 1].fullyDelivered, true);
    eq('every lot is with the warehouse now',
      (await stages.overview('J.O 500')).totals.open, 0);
    eq('and the overview counts them',
      (await stages.overview('J.O 500')).totals.withWarehouse, 2);
  }

  await section('Ending cutting');
  {
    await refuses('it cannot end twice',
      () => stages.endCutting(amal, 'J.O 500'), /already finished/);
    await refuses('and a lot cannot be released after it',
      () => stages.releaseLot(amal, { operationOrder: 'J.O 500', meters: 5 }),
      /is finished/);

    await query(`INSERT INTO wh_job_orders (serial, status) VALUES ('J.O 502','At workshop')`);
    await stages.startCutting(amal, 'J.O 502');
    await refuses('ending with nothing cut is refused',
      () => stages.endCutting(amal, 'J.O 502'),
      /No lots were released on J.O 502/);

    /* A job order with no stage row at all — cutting was never started on
       it, which is a different refusal from one already finished. */
    await query(`INSERT INTO wh_job_orders (serial, status) VALUES ('J.O 504','At workshop')`);
    await refuses('and ending one that never started',
      () => stages.endCutting(amal, 'J.O 504'), /has not started/);
  }

  await section('Whole numbers only');
  {
    await query(`INSERT INTO wh_job_orders (serial, status) VALUES ('J.O 503','At workshop')`);
    await stages.startCutting(amal, 'J.O 503');
    await stages.releaseLot(amal, { operationOrder: 'J.O 503', meters: 50 });

    await refuses('a fractional production quantity',
      () => stages.sendToQuality(amal,
        { operationOrder: 'J.O 503', lot: 1, quantity: 1.5 }),
      /The quantity must be a whole number/);
    await refuses('a quantity of zero',
      () => stages.sendToQuality(amal,
        { operationOrder: 'J.O 503', lot: 1, quantity: 0 }),
      /how many pieces were made/);

    await stages.sendToQuality(amal,
      { operationOrder: 'J.O 503', lot: 1, quantity: 10 });
    await refuses('a fractional count',
      () => stages.count(amal,
        { operationOrder: 'J.O 503', lot: 1, counted: 9.5 }),
      /The count must be a whole number/);

    await refuses('a lot that is not on the order',
      () => stages.sendToQuality(amal,
        { operationOrder: 'J.O 503', lot: 99, quantity: 1 }),
      /Lot 99 is not on J.O 503/);
  }

  await section('The workshop, sorted into its five benches');
  {
    /* Fabric the warehouse handed over that nobody has started. */
    await query(
      `INSERT INTO wh_rolls (roll_no, legacy_name, ctn, metres, status,
                             expected_units, received_on)
       VALUES ('R000900','Waiting Bamboo','88AA01',76,'Handed over',97,'2026-11-01')`);
    /* And one already claimed by a job order, which is cutting's queue. */
    await query(
      `INSERT INTO wh_rolls (roll_no, legacy_name, status, job_order_id)
       SELECT 'R000901','Claimed Bamboo','Handed over', id
         FROM wh_job_orders WHERE serial = 'J.O 503'`);

    const w = await stages.workshop();

    eq('the unclaimed roll is the open bench', w.open.map((r: any) => r.rollId),
      ['R000900']);
    eq('with what it holds', [w.open[0].metres, w.open[0].expectedUnits], [76, 97]);
    check('a roll already on a job order is not waiting',
      !w.open.some((r: any) => r.rollId === 'R000901'));

    /* J.O 503 started cutting and has not ended, so it is at the bench. */
    check('an order still cutting is in cutting',
      w.cutting.some((j: any) => j.operationOrder === 'J.O 503'),
      JSON.stringify(w.cutting.map((j: any) => j.operationOrder)));
    check('an order whose cutting finished is not',
      !w.cutting.some((j: any) => j.operationOrder === 'J.O 500'));

    /* A lot's bench is its own: 503's lot is with quality, 501's four are
       still in production. */
    eq('production holds what has been cut and not sent',
      w.production.length, 4);
    check('quality holds what it was sent and what it has counted',
      w.quality.some((l: any) => l.operationOrder === 'J.O 503'));
    eq('and the counts agree with the lists',
      [w.counts.open, w.counts.production, w.counts.quality],
      [w.open.length, w.production.length, w.quality.length]);

    await query(`DELETE FROM wh_rolls WHERE roll_no IN ('R000900','R000901')`);
  }

  await section('A lot cannot be handed over before it is counted');
  {
    await refuses('production sent it, but nobody counted it',
      () => stages.handOver(amal, { operationOrder: 'J.O 503', lot: 1 }),
      /is "Quality" and cannot go straight to "Warehouse"/);
  }

  await section('An unknown status in the data stops everything, loudly');
  {
    /*
     * The composite foreign key stops an unknown word being written through
     * this code. The guard is for a row that got one another way, which is
     * what the whole status-vocabulary design exists to catch.
     */
    await query(
      `ALTER TABLE wh_roll_lots DROP CONSTRAINT wh_roll_lots_status_domain_status_fkey`);
    await query(
      `UPDATE wh_roll_lots SET status = 'In production'
        WHERE lot_no = 1 AND job_order_id =
          (SELECT id FROM wh_job_orders WHERE serial = 'J.O 503')`);

    /* `In production` is one of the portal's old words and normalises to
       `Quality`, so it still moves — the aliases are what make old rows
       readable. */
    const lots = await stages.lots('J.O 503');
    eq('an old spelling is read as what it meant', lots[0].status, 'Quality');

    await query(
      `UPDATE wh_roll_lots SET status = 'Gibberish'
        WHERE lot_no = 1 AND job_order_id =
          (SELECT id FROM wh_job_orders WHERE serial = 'J.O 503')`);
    await refuses('but a word nothing recognises refuses to move',
      () => stages.count(amal,
        { operationOrder: 'J.O 503', lot: 1, counted: 10 }),
      /unexpected status \("Gibberish"\), so nothing here can move it/);

    await query(
      `UPDATE wh_roll_lots SET status = 'Quality'
        WHERE lot_no = 1 AND job_order_id =
          (SELECT id FROM wh_job_orders WHERE serial = 'J.O 503')`);
    await query(
      `ALTER TABLE wh_roll_lots ADD CONSTRAINT wh_roll_lots_status_domain_status_fkey
         FOREIGN KEY (status_domain, status) REFERENCES wh_statuses (domain, code)`);
    const back = await stages.count(amal,
      { operationOrder: 'J.O 503', lot: 1, counted: 10 });
    eq('and once it is a real status again, it moves', back.status, 'Counted');
  }

  await wipe();
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
