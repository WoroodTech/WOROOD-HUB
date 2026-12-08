/**
 * The five derived reads, and the constants they are built on.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-read-path.test.ts
 *
 * Phase 5. These are the last reads that were not expressible against
 * PostgreSQL: three costing reports and two roll reports. None of them is a
 * new query — each is **arithmetic over reads that already exist**, which is
 * the point: one definition of what a job order's totals are, used by every
 * screen that asks.
 *
 * So what is worth testing is the arithmetic and the edges it has opinions
 * about — a month with no production, a price nobody entered, an item that
 * sells faster than it is made — rather than that a SELECT returns rows.
 *
 * **Wired to nothing.** `WarehouseCostingService` and `WarehouseRollsService`
 * still own their endpoints and still read the sheet.
 *
 * **This rewrites the rolls, job order, settings and ledger tables.**
 * Scratch only.
 */
import { WarehouseCostingPgService } from '../src/modules/warehouse/write/costing.pg';
import { WarehouseRollsPgService } from '../src/modules/warehouse/write/rolls.pg';
import { WarehousePgReader } from '../src/modules/warehouse/read/warehouse-pg.reader';
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { Principal } from '../src/common/auth';
import { query, one, closeDb } from '../src/common/db';
import { DateTime } from 'luxon';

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

const reader = new WarehousePgReader();
const ledger = new WarehousePgLedgerWriter();
const rolls = new WarehouseRollsPgService(ledger);
const costing = new WarehouseCostingPgService(reader, rolls);

const admin = { id: null, email: 'a@test', fullName: 'Amal' } as unknown as Principal;
const mgr = { id: null, email: 'm@test', fullName: 'Moataz' } as unknown as Principal;

const SCARF = 'Vanilla  Plain Bamboo';
const CAP = 'Ivory Printed Bamboo';
const MONTH = '2026-10';

async function wipe() {
  await query(`DELETE FROM wh_roll_batches`);
  await query(`DELETE FROM wh_roll_events`);
  await query(`DELETE FROM wh_rolls`);
  await query(`DELETE FROM wh_job_orders`);
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM wh_roll_catalogue`);
  await query(`DELETE FROM cat_items WHERE name IN ($1,$2)`, [SCARF, CAP]);
  /*
   * The seeded name decisions and kind rules point at a category by its
   * three-digit code, so the ones naming this suite's category have to go
   * before it does — otherwise the delete below is refused by a foreign
   * key and the whole suite dies in its fixture.
   *
   * Scoped to the category this suite owns rather than clearing the lot:
   * the rest of the seed is nothing to do with this file, and a fixture
   * that empties a table it does not use is a fixture that will one day
   * break a test it has never heard of.
   */
  const scoped = `(SELECT sku_code FROM cat_categories WHERE name = 'Plain Bamboo')`;
  await query(`DELETE FROM wh_ledger_name_decisions
                WHERE create_sku_code IN ${scoped}`);
  await query(`DELETE FROM wh_ledger_kind_rules WHERE sku_code IN ${scoped}`);
  await query(`DELETE FROM cat_sku_counters WHERE sku_code IN ${scoped}`);
  await query(`DELETE FROM cat_categories WHERE name = 'Plain Bamboo'`);
  /* Only if nothing else is still filed under it. The seed has several
     Bamboo categories of its own, and this suite owns exactly one of
     them — removing the material from under the others would break a
     suite this one has nothing to do with. */
  await query(`DELETE FROM cat_materials WHERE name = 'Bamboo'
                AND NOT EXISTS (SELECT 1 FROM cat_categories c
                                 WHERE c.material_id = cat_materials.id)`);
  await query(`DELETE FROM wh_costs`);
  await query(
    `UPDATE wh_settings SET value = CASE key
        WHEN 'unitsPerMeter' THEN 1.43 WHEN 'shortagePct' THEN 5
        WHEN 'checkPct' THEN 2 WHEN 'wastePct' THEN 5
        WHEN 'overdueDays' THEN 14 ELSE value END`);
}

async function seed() {
  await wipe();
  /*
   * Built on top of the seeded catalogue rather than in place of it.
   *
   * Bamboo is seeded as material 2 and this used to insert it again, which
   * worked only while the seed did not have it. The category used to claim
   * sku_code 210, which the seed now gives to `Scarf` — and a unique index
   * does not care that both rows mean much the same thing.
   *
   * So: take the material if it is there, and take the first unused code in
   * a band the product's own catalogue does not use. A fixture that insists
   * on a particular code is a fixture that breaks every time somebody adds
   * a category, which is what happened here.
   */
  await query(`INSERT INTO cat_materials (code, name) VALUES (2,'Bamboo')
               ON CONFLICT (code) DO NOTHING`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT m.id, 'Plain Bamboo',
            (SELECT to_char(g, 'FM000') FROM generate_series(900, 999) g
              WHERE to_char(g, 'FM000')
                    NOT IN (SELECT sku_code FROM cat_categories) LIMIT 1)
       FROM cat_materials m WHERE m.name = 'Bamboo'`);
  for (const [n, sku] of [[SCARF, 'WGS-210001'], [CAP, 'WGS-210002']]) {
    await query(
      `INSERT INTO cat_items (name, material_id, category_id, sku)
       SELECT $1, c.material_id, c.id, $2 FROM cat_categories c
        WHERE c.name = 'Plain Bamboo'`, [n, sku]);
  }
}

async function main() {
  await seed();

  /* ================================================ settings store == */
  await section('The planning constants');
  {
    const s = await costing.settings();
    eq('seeded by the migration', s.unitsPerMeter, 1.43);
    eq('with the defaults alongside, so a screen can show both',
      s.defaults.unitsPerMeter, 1.43);

    await refuses('a non-admin cannot change them',
      () => costing.setSettings(mgr, false, { unitsPerMeter: 2 }),
      /Only an admin can change the planning constants/);
    await refuses('an unknown constant',
      () => costing.setSettings(admin, true, { madeUp: 1 }),
      /is not a planning constant/);
    /* The Apps Script's own bounds: a typo here silently rewrites every
       expectation in the module. */
    await refuses('zero',
      () => costing.setSettings(admin, true, { wastePct: 0 }),
      /more than 0 and no more than 1000/);
    await refuses('and something absurd',
      () => costing.setSettings(admin, true, { wastePct: 5000 }),
      /more than 0 and no more than 1000/);

    await costing.setSettings(admin, true, { shortagePct: 6, checkPct: 3 });
    const after = await costing.settings();
    eq('an admin may, and both land',
      [after.shortagePct, after.checkPct], [6, 3]);
    eq('and nothing else moved', after.wastePct, 5);
  }

  await section('The costs, and how they are keyed');
  {
    await refuses('costs need somebody who can manage the ledger',
      () => costing.setCosts(mgr, false, { rent: 1 }),
      /Only a manager or an admin can change the costs/);
    await refuses('a grade that is not a grade',
      () => costing.setCosts(mgr, true, { prices: { gradeZ: 1 } as any }),
      /is not a grade/);
    /* Salaries and indirect costs are per month. A key that is not a month
       would be filed where nothing reads it. */
    await refuses('a salary line that is not a month',
      () => costing.setCosts(mgr, true, { salaries: { cutting: 9000 } }),
      /A month looks like/);
    await refuses('and a negative cost',
      () => costing.setCosts(mgr, true, { rent: -1 }), /must be 0 or more/);

    await costing.setCosts(mgr, true, {
      rent: 80000, utilities: 8000, fabric: 170,
      prices: { gradeA: 300, gradeB: 150, gradeC: 60 },
      salaries: { [MONTH]: 60000 },
      /* `indirect` is one month, the way the planning screen sends it;
         `indirects` is the many-month form. Both reach the same keys. */
      indirect: { month: MONTH, amount: 12000 },
    });

    const c = await costing.costs();
    eq('the overheads', [c.rent, c.utilities, c.fabric], [80000, 8000, 170]);
    eq('the prices, by grade',
      [c.prices.gradeA, c.prices.gradeB, c.prices.gradeC], [300, 150, 60]);
    eq('salaries keyed by month', c.salaries[MONTH], 60000);
    eq('and indirect costs beside them', c.indirect[MONTH], 12000);
    /* A zero price is meaningful — nobody has set one — so it is kept
       rather than defaulted away. */
    eq('a price nobody entered stays zero', c.prices.gradeAPlus, 0);
  }

  /* ============================================ a month of production = */
  await section('A month that produced nothing');
  {
    const r = await costing.costReport(MONTH);
    eq('no pieces', r.pieces, 0);
    /* Said plainly rather than shown as a zero: a margin of zero because
       nobody entered prices looks exactly like a month that broke even. */
    check('and it says so rather than showing a margin', r.noProduction);
    eq('the overhead is still what it is',
      r.overhead.total, 80000 + 8000 + 60000 + 12000);
    eq('with nothing to divide it by', r.perPiece.overhead, 0);
    check('and prices are not reported missing — they were entered',
      r.pricesMissing === false);
  }

  await section('A month with a closed job order in it');
  {
    await query(
      `INSERT INTO wh_job_orders
         (serial, issued_on, metres, expected_units, grade_a, grade_b, grade_c,
          fabrication_waste, material_waste, dry_clean, delivered_on,
          variance, status)
       VALUES ('J.O 700','2026-10-01', 200, 286, 180, 40, 20, 5, 3, 1,
               '2026-10-20', -46, 'Closed')`);
    /* And one closed in a different month, which must not be counted. */
    await query(
      `INSERT INTO wh_job_orders
         (serial, issued_on, metres, expected_units, grade_a, grade_b,
          delivered_on, status)
       VALUES ('J.O 701','2026-09-01', 100, 143, 100, 0, '2026-09-20','Closed')`);
    /* And an open one, which has no final count. */
    await query(
      `INSERT INTO wh_job_orders
         (serial, issued_on, metres, expected_units, grade_a, status)
       VALUES ('J.O 702','2026-10-05', 150, 214, 10, 'At workshop')`);

    const r = await costing.costReport(MONTH);
    /* Grade C is deliberately not in the produced total — the Sheets
       report sums A and B only, and this matches it rather than quietly
       improving it. */
    eq('only the order closed in this month counts',
      [r.produced.a, r.produced.b], [180, 40]);
    eq('and its metres', r.metres, 200);
    eq('pieces is what produced adds to', r.pieces, 220);

    const overhead = 80000 + 8000 + 60000 + 12000;
    eq('the overhead per piece', r.perPiece.overhead,
      Math.round((overhead / 220) * 100) / 100);
    eq('the fabric per piece is the rate, not the month',
      r.perPiece.fabric, Math.round((170 / 1.43) * 100) / 100);
    eq('revenue is the grades at their prices',
      r.revenue, 180 * 300 + 40 * 150);
    check('and the margin is revenue less cost',
      r.margin === Math.round((r.revenue - r.cost) * 100) / 100);
    check('an open job order is not counted', !r.noProduction);
  }

  await section('A month with no prices entered says so');
  {
    await query(`DELETE FROM wh_costs WHERE key IN ('p_ap','p_a','p_b','p_c')`);
    const r = await costing.costReport(MONTH);
    check('reported rather than shown as a zero margin', r.pricesMissing);
    eq('and the revenue really is zero', r.revenue, 0);
    await costing.setCosts(mgr, true,
      { prices: { gradeA: 300, gradeB: 150, gradeC: 60 } });
  }

  /* ================================================== the day cost == */
  await section('What a day in the workshop costs');
  {
    const r = await costing.workshopDayCost(MONTH);
    const monthly = 80000 + 8000 + 60000 + 12000;
    eq('the month', r.monthly.total, monthly);
    /* Thirty, flat, whatever the month is — the Apps Script's divisor. */
    eq('divided by thirty', r.perDay, Math.round((monthly / 30) * 100) / 100);
    eq('one job order is open', r.openJobOrders, 1);
    eq('so it carries the whole day', r.perJobOrder, r.perDay);
    check('and salaries were entered', r.salariesMissing === false);

    const quiet = await costing.workshopDayCost('2026-01');
    check('a month with no salaries says so', quiet.salariesMissing);
    eq('and nothing is divided by nothing', quiet.perJobOrder,
      Math.round((quiet.perDay / 1) * 100) / 100);
  }

  /* ================================================== the demand plan = */
  await section('How much to make, from what has sold');
  {
    /* 300 on the shelf, 260 sold out of it, 40 left — the sale has to come
       out of real stock or the balance goes negative and the item drops
       off the plan for having nothing to cover. */
    await ledger.post(mgr, {
      type: 'OPENBAL', lines: [{ item: SCARF, quantity: 300 }],
      warehouse: 'WH-02', location: 'Local',
    }, true);
    await ledger.post(mgr, {
      type: 'OPENBAL', lines: [{ item: CAP, quantity: 500 }],
      warehouse: 'WH-02', location: 'Local',
    }, true);

    /* 260 of the scarf over the window: ten a week. */
    const day = DateTime.now().minus({ weeks: 4 }).toISODate();
    await query(
      `INSERT INTO wh_movements
         (business_date, item_id, warehouse_id, location_id, kind, qty_out)
       SELECT $1::date, i.id, w.id, l.id, 'NEW ORDER', 260
         FROM cat_items i, wh_warehouses w
         LEFT JOIN wh_locations l ON l.warehouse_id = w.id AND l.name = 'Local'
        WHERE i.name = $2 AND w.code = 'WH-02'`, [day, SCARF]);
    await query(`SELECT wh_rebuild_balances()`);

    const plan = await costing.demandPlan(26, 30, 0);
    const scarf = plan.rows.find((r) => r.item === SCARF);

    check('the item that sells is on the plan', !!scarf,
      JSON.stringify(plan.rows.map((r) => r.item)));
    eq('at the pace it sold', scarf!.sold, 260);
    eq('a weekly rate over the window', scarf!.perWeek, 10);
    eq('against what is on the shelf', scarf!.onHand, 40);
    eq('which is four weeks of cover', scarf!.weeksOfCover, 4);

    /*
     * The allowance is why this is not "sales minus stock": pieces go
     * missing, pieces fail a check, fabric is wasted. 6 + 3 + 5 = 14%.
     */
    eq('the allowance is the three thresholds added',
      plan.allowance.total, 14);
    const target = 10 * (2 + 30 / 7);
    eq('and what to make covers the wait plus the safety stock',
      scarf!.make, Math.ceil((target - 40) * 1.14));
    eq('expressed in fabric at the standard yield',
      scarf!.metres, Math.round((scarf!.make / 1.43) * 100) / 100);

    check('an item with plenty of cover is not on the plan',
      !plan.rows.some((r) => r.item === CAP),
      JSON.stringify(plan.rows.map((r) => r.item)));
    /* "Selling" is what actually sold in the window, not what is on the
       shelf: an item nobody bought has no pace to cover. */
    eq('and it does not count as selling either',
      plan.headline.itemsSelling, 1);
    eq('so nothing that sells has enough cover', plan.headline.coveredPct, 0);

    /* A season's lift is a decision, not something guessed from history. */
    const boosted = await costing.demandPlan(26, 30, 100);
    eq('a boost doubles the pace',
      boosted.rows.find((r) => r.item === SCARF)!.perWeek, 20);
    check('and makes more',
      boosted.rows.find((r) => r.item === SCARF)!.make > scarf!.make);
  }

  await section('The plan knows where the fabric is');
  {
    await query(
      `INSERT INTO wh_roll_catalogue (code, name) VALUES ('88AD10','Vanilla')`);
    await query(
      `INSERT INTO wh_rolls (roll_no, metres, status, received_on)
       VALUES ('R000001', 100, 'In stock', current_date),
              ('R000002', 200, 'Planned', current_date),
              ('R000003', 150, 'At workshop', current_date)`);

    const plan = await costing.demandPlan();
    eq('fabric in stock and planned is what is available',
      plan.fabric.available, 300);
    eq('rolls to plan counts only what is in stock',
      plan.cards.rollsToPlan, { rolls: 1, metres: 100 });
    eq('the average roll is measured, not assumed',
      plan.fabric.averageRoll, 150);
    check('and what is short is in rolls as well as metres',
      plan.fabric.rollsShort === (plan.fabric.short > 0
        ? Math.ceil(plan.fabric.short / 150) : 0));
    /* `comingFromWorkshop`, which is the name the planning screen reads.
       This card answered to `comingBack` here and nowhere else. */
    eq('pieces still owed by the workshop',
      plan.cards.comingFromWorkshop.pieces, 214 - 10);
    eq('and how many job orders they are spread across',
      plan.cards.comingFromWorkshop.jobOrders, 1);
  }

  /* ================================================= rolls reports == */
  await section('How the floor moved, between two dates');
  {
    const r = await rolls.performance('2026-10-01', '2026-10-31');

    eq('the job orders issued in the window', r.jobOrders.total, 2);
    eq('one of them finished', r.jobOrders.completed, 1);
    eq('and one is still live', r.jobOrders.live, 1);
    eq('expected across both', r.pieces.expected, 286 + 214);
    eq('good, seconds and thirds',
      [r.pieces.good, r.pieces.seconds, r.pieces.thirds], [190, 40, 20]);
    /* Grade C counts as a piece that came back, not as missing fabric. */
    eq('received is all three grades', r.pieces.received, 250);
    eq('waste is fabrication plus material', r.pieces.waste, 8);
    eq('variance is received against expected', r.variance, 250 - 500);
    eq('the cycle is measured from issue to delivery', r.cycleDays, 19);
    eq('the standard yield is the constant, not a guess',
      r.standardYield, 1.43);

    const earlier = await rolls.performance('2026-09-01', '2026-09-30');
    eq('a different window sees a different order',
      earlier.jobOrders.total, 1);
    eq('and nothing at all outside both',
      (await rolls.performance('2025-01-01', '2025-01-31')).jobOrders.total, 0);
  }

  await section('Fabric sitting in the register');
  {
    await query(
      `UPDATE wh_rolls SET received_on = current_date - 60
        WHERE roll_no = 'R000001'`);
    const r = await rolls.performance('2026-10-01', '2026-10-31');
    eq('a roll waiting two months is counted as aged', r.stockAge, 1);
    eq('and what is waiting, in metres',
      r.fabricInStock, { metres: 300, rolls: 2 });
  }

  await section('Expected against delivered, per job order');
  {
    const all = await rolls.expectedByJob();
    eq('every job order is there', Object.keys(all.jobs).sort(),
      ['J.O 700', 'J.O 701', 'J.O 702']);

    const done = all.jobs['J.O 700'];
    eq('what it was supposed to produce', done.expected, 286);
    eq('and what came back once it closed',
      [done.delivered.a, done.delivered.b, done.delivered.c], [180, 40, 20]);
    eq('with the waste figures beside it',
      [done.delivered.fabricationWaste, done.delivered.materialWaste,
        done.delivered.dryClean], [5, 3, 1]);
    eq('and the variance the sheet recorded', done.delivered.variance, -46);

    /* Null rather than zero when the workshop has said nothing: the two are
       different answers and only one of them is a count. */
    eq('an order with no reported patch has no report', done.report, null);
    const open = all.jobs['J.O 702'];
    eq('and an open order has no delivery', open.delivered, null);
    eq('though it still says what it should make', open.expected, 214);

    const one_ = await rolls.expectedByJob(['j.o 700']);
    eq('asking for one gives one', Object.keys(one_.jobs), ['J.O 700']);
    eq('and asking for none that exist gives none',
      Object.keys((await rolls.expectedByJob(['J.O 999'])).jobs), []);
  }

  await section('A reported patch shows up in the cross-check');
  {
    await query(
      `INSERT INTO wh_roll_batches
         (job_order_id, batch_no, workshop_total, workshop_a, workshop_b,
          workshop_c, status)
       SELECT id, 1, 100, 70, 20, 10, 'Reported'
         FROM wh_job_orders WHERE serial = 'J.O 702'`);

    const all = await rolls.expectedByJob(['J.O 702']);
    const j = all.jobs['J.O 702'];
    eq('the report is the batches added up',
      [j.report.total, j.report.a, j.report.b, j.report.c], [100, 70, 20, 10]);
    eq('and it is still not delivered', j.delivered, null);
  }

  await wipe();
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
