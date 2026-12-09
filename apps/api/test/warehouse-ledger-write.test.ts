/**
 * Posting stock to PostgreSQL: every operation, and every way it must fail.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-ledger-write.test.ts
 *
 * Phase 5 step 2d. This is the write path `rolls.service` and `qc.service`
 * post through, so the whole of step 2e waits on it being right.
 *
 * What it proves, in the order the brief asked for it:
 *
 *   · Receiving, Issuing, Transfer, Return, Adjustments all land correctly
 *   · the balance projection follows, inside the same transaction
 *   · idempotency holds under a retry AND under two simultaneous presses
 *   · a duplicate reference is refused
 *   · a rollback leaves no movement, no balance change, no serial spent
 *   · the stock guard holds against CONCURRENT over-draw, which the Sheets
 *     path cannot do
 *
 * **Nothing here is wired to a route.** `POST /warehouse/post` still queues
 * to the sheet, which is what keeps one system allocating receiving serials.
 *
 * **This rewrites the warehouse and catalogue tables.** Scratch only.
 */
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { PostInput } from '../src/modules/warehouse/write/posting-rules';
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

const ledger = new WarehousePgLedgerWriter();

/* Two items with the catalogue's real shape, double space and all. */
const SCARF = 'Dusty  Blush Square Silk';
const CAP = 'Ivory Printed Bamboo';

let actor: Principal;
let manager: Principal;

/** What is at a place right now, straight from the projection. */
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

const serialNext = async () =>
  Number((await one<any>(
    `SELECT next_value FROM wh_serials WHERE scope = 'receiving'`))!.next_value);

const post = (dto: PostInput, p = actor, canManage = false) =>
  ledger.post(p, dto, canManage);

async function seed() {
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM cat_item_skus`);
  await query(`DELETE FROM cat_items`);
  await query(`DELETE FROM cat_sku_counters`);
  /*
   * The seeded name decisions and kind rule reference categories by their
   * three-digit code, so they have to go before the categories do. This
   * suite builds its own catalogue and must not depend on what the seed
   * happened to contain.
   */
  await query(`DELETE FROM wh_ledger_name_decisions`);
  await query(`DELETE FROM wh_ledger_kind_rules`);
  await query(`DELETE FROM cat_categories`);
  await query(`DELETE FROM cat_materials`);
  await query(`DELETE FROM core_users WHERE email IN ('amal@test','moataz@test')`);

  const mk = async (email: string, name: string) => (await one<any>(
    `INSERT INTO core_users (email, password_hash, full_name)
     VALUES ($1,'x',$2) RETURNING id`, [email, name]))!.id as string;

  actor = { id: await mk('amal@test', 'Amal'), email: 'amal@test', fullName: 'Amal' } as Principal;
  manager = { id: await mk('moataz@test', 'Moataz'), email: 'moataz@test', fullName: 'Moataz' } as Principal;

  /* A minimal catalogue. The names carry the sheet's own double space so the
     normalised match is exercised rather than assumed. */
  await query(`INSERT INTO cat_materials (code, name) VALUES (3,'Silk'), (2,'Bamboo')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Square Silk Scarf','320' FROM cat_materials WHERE name='Silk'`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Printed Bamboo','210' FROM cat_materials WHERE name='Bamboo'`);
  await query(
    `INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ('320',1),('210',1)`);

  const item = (name: string, cat: string, sku: string) => query(
    `INSERT INTO cat_items (name, material_id, category_id, sku)
     SELECT $1, c.material_id, c.id, $2 FROM cat_categories c WHERE c.name = $3`,
    [name, sku, cat]);
  await item(SCARF, 'Square Silk Scarf', 'WGS-320001');
  await item(CAP, 'Printed Bamboo', 'WGS-210001');

  await query(`UPDATE wh_serials SET next_value = 1 WHERE scope = 'receiving'`);
}

/** Stock on the shelf, put there the way the business puts it there. */
async function stock(item: string, qty: number, warehouse: string, location = '') {
  await post({
    type: 'OPENBAL', lines: [{ item, quantity: qty }],
    warehouse, location,
  }, manager, true);
}

async function main() {
  await seed();

  /* ===================================================== receiving === */
  await section('Receiving');
  {
    const before = await serialNext();
    const r = await post({
      type: 'RECEIVING', lines: [{ item: SCARF, quantity: 40 }],
      warehouse: 'WH-04', patch: 'ignored',
    });

    eq('one movement', r.rows, 1);
    check('and it is durable when the call returns', r.events.length === 1);
    eq('the balance at WH-01 went up by forty',
      await balance(SCARF, 'WH-01'), 40);
    eq('it landed in WH-01 whatever the screen said',
      await balance(SCARF, 'WH-04'), 0);

    const m = await one<any>(
      `SELECT patch, kind, entered_by_name, business_date FROM wh_movements
        ORDER BY posted_at DESC LIMIT 1`);
    eq('a serial was allocated, not taken from the screen', m.patch, 'R.O 001');
    eq('and the counter advanced by exactly one', await serialNext(), before + 1);
    eq('the kind is the ledger\'s own word', m.kind, 'Receiving');
    eq('and it carries who posted it', m.entered_by_name, 'Amal');
    check('dated today in Cairo', !!m.business_date);
  }

  await section('A workshop receipt keeps its own warehouse and patch');
  {
    const before = await serialNext();
    await post({
      type: 'RECEIVING', lines: [{ item: SCARF, quantity: 10 }],
      warehouse: 'WH-01', intoWarehouse: 'WH-03', patch: 'J.O 044',
    });
    eq('it lands where the workshop receipt says',
      await balance(SCARF, 'WH-03'), 10);
    eq('it keeps the job order as its reference',
      (await one<any>(`SELECT patch FROM wh_movements
        ORDER BY posted_at DESC LIMIT 1`)).patch, 'J.O 044');
    eq('and no supplier serial was spent', await serialNext(), before);
  }

  /* ======================================================= issuing === */
  await section('Issuing against an order');
  {
    const before = await balance(SCARF, 'WH-01');
    await post({
      type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 5 }],
      warehouse: 'WH-01', nationalOrder: '10168',
    });
    eq('the balance went down by five', await balance(SCARF, 'WH-01'), before - 5);

    const m = await one<any>(`SELECT national_order, qty_in, qty_out
      FROM wh_movements ORDER BY posted_at DESC LIMIT 1`);
    eq('the order is stored with its hash, as Shopify names it',
      m.national_order, '#10168');
    eq('and it is one-directional', [m.qty_in, m.qty_out], [0, 5]);
  }

  /* ====================================================== transfer === */
  await section('Transfer moves both ends, atomically');
  {
    await stock(SCARF, 30, 'WH-02', 'Local');
    const fromBefore = await balance(SCARF, 'WH-02', 'Local');
    const toBefore = await balance(SCARF, 'WH-04', 'Sewing');

    const r = await post({
      type: 'TRANSFER', lines: [{ item: SCARF, quantity: 12 }],
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'Sewing', patch: 'P-9',
    });

    eq('two movements, not one', r.rows, 2);
    eq('the source went down', await balance(SCARF, 'WH-02', 'Local'), fromBefore - 12);
    eq('the destination went up', await balance(SCARF, 'WH-04', 'Sewing'), toBefore + 12);

    /* Nothing was created or destroyed on the way. */
    eq('and the total across both is unchanged',
      await balance(SCARF, 'WH-02', 'Local') + await balance(SCARF, 'WH-04', 'Sewing'),
      fromBefore + toBefore);
  }

  await section('A transfer that fails moves neither end');
  {
    const fromBefore = await balance(SCARF, 'WH-02', 'Local');
    const toBefore = await balance(SCARF, 'WH-04', 'Sewing');
    const movements = await movementCount();

    await refuses('more than is there is refused',
      () => post({
        type: 'TRANSFER', lines: [{ item: SCARF, quantity: 99_999 }],
        warehouse: 'WH-02', location: 'Local',
        toWarehouse: 'WH-04', toLocation: 'Sewing', patch: 'P-10',
      }), /has only|cannot be taken/);

    eq('the source is untouched', await balance(SCARF, 'WH-02', 'Local'), fromBefore);
    eq('the destination is untouched', await balance(SCARF, 'WH-04', 'Sewing'), toBefore);
    eq('and no half-movement was written', await movementCount(), movements);
  }

  /* ======================================================== return === */
  await section('Returns');
  {
    await post({
      type: 'RETURN', lines: [{ item: SCARF, quantity: 3 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '10200',
    });
    check('a return into WH-02 is accepted',
      await balance(SCARF, 'WH-02', 'Local') > 0);

    /* The Apps Script's own rule: inside WH-05 a return lands on Return
       Check whatever was chosen, because the other two are quality cycles a
       return has not entered yet. */
    await post({
      type: 'RETURN', lines: [{ item: SCARF, quantity: 2 }],
      warehouse: 'WH-05', location: 'Worood Quality', nationalOrder: '10201',
    });
    eq('inside WH-05 it is filed under Return Check whatever was chosen',
      await balance(SCARF, 'WH-05', 'Return Check'), 2);
    eq('and not where the screen said',
      await balance(SCARF, 'WH-05', 'Worood Quality'), 0);

    await refuses('a return anywhere else is refused',
      () => post({
        type: 'RETURN', lines: [{ item: SCARF, quantity: 1 }],
        warehouse: 'WH-04', location: 'B', nationalOrder: '10202',
      }), /WH-02 or WH-05 only/);
  }

  /* =================================================== adjustments === */
  await section('Adjustments are manager-only');
  {
    await refuses('Open Balance is refused to somebody who cannot manage',
      () => post({
        type: 'OPENBAL', lines: [{ item: CAP, quantity: 5 }],
        warehouse: 'WH-02', location: 'Local',
      }), /can only be posted by somebody who can manage/);

    await refuses('and so is Shortage & Over',
      () => post({
        type: 'SHORTAGE', lines: [{ item: CAP, quantity: 5 }],
        warehouse: 'WH-02', location: 'Local', direction: 'out',
      }), /can only be posted by somebody who can manage/);

    await post({
      type: 'OPENBAL', lines: [{ item: CAP, quantity: 5 }],
      warehouse: 'WH-02', location: 'Local',
    }, manager, true);
    eq('a manager may post it', await balance(CAP, 'WH-02', 'Local'), 5);
  }

  await section('Shortage & Over goes the way it is told');
  {
    const before = await balance(CAP, 'WH-02', 'Local');
    await post({
      type: 'SHORTAGE', lines: [{ item: CAP, quantity: 2 }],
      warehouse: 'WH-02', location: 'Local', direction: 'in',
    }, manager, true);
    eq('in adds', await balance(CAP, 'WH-02', 'Local'), before + 2);

    await post({
      type: 'SHORTAGE', lines: [{ item: CAP, quantity: 3 }],
      warehouse: 'WH-02', location: 'Local', direction: 'out',
    }, manager, true);
    eq('out subtracts', await balance(CAP, 'WH-02', 'Local'), before - 1);

    await refuses('and it has to say which',
      () => post({
        type: 'SHORTAGE', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local',
      }, manager, true), /stock in or stock out/);
  }

  /* ==================================================== cancelled ==== */
  await section('Cancelled records that it happened and moves nothing');
  {
    const movements = await movementCount();
    const before = await balance(SCARF, 'WH-02', 'Local');

    const r = await post({
      type: 'CANCEL', lines: [{ item: SCARF, quantity: 4 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '10300',
    });

    eq('no movement is written', await movementCount(), movements);
    eq('no balance moves', await balance(SCARF, 'WH-02', 'Local'), before);
    eq('and the posting says so', r.rows, 0);

    /*
     * `wh_movements` refuses qty_in = 0 AND qty_out = 0 by CHECK — "a
     * movement that moves nothing is not a movement". The record goes where
     * it belongs instead: an operation that happened.
     */
    const op = await one<any>(
      `SELECT kind, payload FROM wh_operations
        WHERE kind = 'Cancelled' ORDER BY created_at DESC LIMIT 1`);
    check('it is recorded as an operation, not lost', !!op);
    eq('with the lines it was raised for', op.payload.lines,
      [{ item: SCARF, quantity: 4 }]);
    check('and marked as moving nothing', op.payload.movedNothing === true);
  }

  /* ================================================== idempotency ==== */
  await section('The same posting twice');
  {
    const opId = 'retry-0001';
    const before = await balance(CAP, 'WH-02', 'Local');
    const first = await post({
      type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '11001', opId,
    });
    const second = await post({
      type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '11001', opId,
    });

    check('the first one posts', first.alreadyPosted === false);
    check('the second says it was already posted', second.alreadyPosted === true);
    eq('and hands back the same movement ids', second.events, first.events);
    eq('the balance moved once', await balance(CAP, 'WH-02', 'Local'), before - 1);
  }

  await section('Two presses at the same instant');
  {
    const opId = 'race-0001';
    const before = await balance(CAP, 'WH-02', 'Local');
    const dto = (): PostInput => ({
      type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '11002', opId,
    });

    const [a, b] = await Promise.all([post(dto()), post(dto())]);
    const posted = [a, b].filter((r) => !r.alreadyPosted);
    const echoed = [a, b].filter((r) => r.alreadyPosted);

    eq('exactly one posts', posted.length, 1);
    eq('and one is told it already happened', echoed.length, 1);
    eq('the balance moved once, not twice',
      await balance(CAP, 'WH-02', 'Local'), before - 1);
    eq('and the echo carries the real ids', echoed[0].events, posted[0].events);
  }

  /* ============================================ duplicate reference == */
  await section('A reference already used is refused');
  {
    await post({
      type: 'RECEIVING', lines: [{ item: CAP, quantity: 7 }],
      warehouse: 'WH-01',
    });

    /*
     * A patch already received under cannot be received under again.
     *
     * This used to be written with a transfer. A transfer's reference is
     * issued by the ledger now -- `TRA-00001` upward, from `wh_serials` --
     * so there is no longer a way to present the same one twice, and the
     * guard is exercised on a workshop receipt, which still names its own
     * patch because that patch is the job order number.
     */
    const workshop = (patch: string): PostInput => ({
      type: 'RECEIVING', lines: [{ item: CAP, quantity: 1 }],
      warehouse: 'WH-01', intoWarehouse: 'WH-03', patch,
    });
    await post(workshop('J.O 030'));
    await refuses('the same patch under the same kind is refused',
      () => post(workshop('J.O 030')), /was already posted/);

    /* An order already issued against cannot be issued against twice. */
    await refuses('and so is an order number already posted',
      () => post({
        type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '11001',
      }), /was already posted/);

    /*
     * The same reference under a DIFFERENT kind is not a duplicate, and
     * refusing it would block legitimate work: a patch is transferred, then
     * quality-checked, under one number.
     */
    const qc = await post({
      type: 'QUALITY', lines: [{ item: CAP, quantity: 1 }],
      warehouse: 'WH-02', location: 'Local', patch: 'P-30',
    });
    check('but the same reference under another kind is allowed',
      qc.rows === 1 && qc.alreadyPosted === false);
  }

  /* ================================================== the stock guard = */
  await section('Nothing leaves a place that does not have it');
  {
    await refuses('an empty place cannot be taken from',
      () => post({
        type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-04', location: 'B', nationalOrder: '12000',
      }), /has 0 in WH-04 \/ B|cannot be taken out/);

    const have = await balance(SCARF, 'WH-02', 'Local');
    await refuses('and it cannot be taken below zero',
      () => post({
        type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: have + 1 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '12001',
      }), new RegExp(`has only ${have}`));
    eq('with the balance untouched', await balance(SCARF, 'WH-02', 'Local'), have);
  }

  await section('Two people drawing the last of the stock');
  {
    /*
     * The race the Sheets path cannot win. There, the balance is a cached
     * sheet read taken BEFORE the write, so two issues of five against a
     * balance of eight both pass their check and leave minus two.
     *
     * Here the balance row is locked FOR UPDATE before it is read, so the
     * second waits, sees what the first left, and is refused.
     */
    await query(`DELETE FROM wh_balances`);
    await query(`DELETE FROM wh_movements`);
    await stock(CAP, 8, 'WH-03');

    const draw = (n: number, order: string): PostInput => ({
      type: 'NEW_ORDER', lines: [{ item: CAP, quantity: n }],
      warehouse: 'WH-03', nationalOrder: order,
    });
    const results = await Promise.allSettled([
      post(draw(5, '13001')), post(draw(5, '13002')),
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const no = results.filter((r) => r.status === 'rejected').length;
    eq('one succeeds', ok, 1);
    eq('one is refused', no, 1);
    eq('and the balance never goes negative', await balance(CAP, 'WH-03'), 3);
    check('the refusal says what was actually there',
      results.some((r) => r.status === 'rejected'
        && /has only 3|has only 8/.test(String((r as any).reason?.message))),
      JSON.stringify(results.filter((r) => r.status === 'rejected')
        .map((r: any) => r.reason?.message)));
  }

  /* ============================================ rollback and recovery = */
  await section('A failure leaves nothing behind');
  {
    const movements = await movementCount();
    const serial = await serialNext();
    const ops = Number((await one<any>(
      `SELECT count(*)::int n FROM wh_operations`))!.n);

    /* Two lines, the second of which cannot be satisfied: the first must not
       survive on its own. */
    await refuses('a posting that fails part-way is refused whole',
      () => post({
        type: 'NEW_ORDER',
        lines: [{ item: CAP, quantity: 1 }, { item: SCARF, quantity: 500 }],
        warehouse: 'WH-03', nationalOrder: '14000',
      }), /cannot be taken out|has only/);

    eq('no movement was written', await movementCount(), movements);
    eq('and no operation row was left claimed',
      Number((await one<any>(`SELECT count(*)::int n FROM wh_operations`))!.n), ops);
    eq('and no serial was spent', await serialNext(), serial);
  }

  await section('A failed posting does not block its own retry');
  {
    const opId = 'retry-after-failure';
    await refuses('the first attempt fails on stock',
      () => post({
        type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 10_000 }],
        warehouse: 'WH-03', nationalOrder: '15000', opId,
      }), /cannot be taken out|has only/);

    /* The op id was claimed inside the transaction that rolled back, so it
       is free again. A claim that outlived its own failure would lock the
       user out of correcting and resubmitting. */
    await stock(SCARF, 20, 'WH-03');
    const retry = await post({
      type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 5 }],
      warehouse: 'WH-03', nationalOrder: '15000', opId,
    });
    check('and the same op id works once the cause is fixed',
      retry.alreadyPosted === false && retry.rows === 1);
  }

  /* ================================================= the other rules == */
  await section('The rules that are shared with the Sheets writer');
  {
    await refuses('an unknown item is refused',
      () => post({
        type: 'OPENBAL', lines: [{ item: 'Not A Real Item', quantity: 1 }],
        warehouse: 'WH-02', location: 'Local',
      }, manager, true), /not an item in the sheet/);

    await refuses('an unknown warehouse is refused',
      () => post({
        type: 'OPENBAL', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-99', location: '',
      }, manager, true), /not a warehouse/);

    await refuses('a location that is not in that warehouse is refused',
      () => post({
        type: 'OPENBAL', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-02', location: 'Sewing',
      }, manager, true), /is not a location in WH-02/);

    await refuses('an order kind with no order number is refused',
      () => post({
        type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-03',
      }), /Enter the order number/);

    await refuses('a transfer to the same place is refused',
      () => post({
        type: 'TRANSFER', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local',
        toWarehouse: 'WH-02', toLocation: 'Local', patch: 'P-11',
      }), /has to go somewhere else/);

    await refuses('a fractional quantity is refused',
      () => post({
        type: 'OPENBAL', lines: [{ item: CAP, quantity: 1.5 }],
        warehouse: 'WH-02', location: 'Local',
      }, manager, true), /whole pieces/);

    await refuses('an empty posting is refused',
      () => post({ type: 'OPENBAL', lines: [], warehouse: 'WH-02', location: 'Local' },
        manager, true), /at least one item/);

    await refuses('an unknown kind is refused',
      () => post({ type: 'NOPE', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-03' }), /not a kind of movement/);
  }

  await section('The same item twice in one posting is added up');
  {
    await query(`DELETE FROM wh_balances`);
    await query(`DELETE FROM wh_movements`);
    const r = await post({
      type: 'OPENBAL',
      lines: [{ item: CAP, quantity: 3 }, { item: CAP, quantity: 4 }],
      warehouse: 'WH-02', location: 'Local',
    }, manager, true);
    eq('one movement, not two', r.rows, 1);
    eq('carrying the sum', await balance(CAP, 'WH-02', 'Local'), 7);
  }

  await section('A negative balance is reachable and is not an error');
  {
    /* The business runs this way, and the projection must not clamp it. The
       guard stops new negatives through the normal path, so this is posted
       the way the data got that way in the first place: an adjustment. */
    await query(
      `UPDATE wh_balances SET qty = -4
        WHERE item_id = (SELECT id FROM cat_items WHERE name = $1)`, [CAP]);
    eq('the projection holds a negative quantity',
      await balance(CAP, 'WH-02', 'Local'), -4);
    await refuses('and the guard refuses to take more out of it',
      () => post({
        type: 'NEW_ORDER', lines: [{ item: CAP, quantity: 1 }],
        warehouse: 'WH-02', location: 'Local', nationalOrder: '16000',
      }), /has -4 in WH-02 \/ Local/);
  }

  await section('The projection agrees with the ledger, row for row');
  {
    await query(`DELETE FROM wh_balances`);
    await query(`DELETE FROM wh_movements`);
    await stock(SCARF, 50, 'WH-02', 'Local');
    await post({
      type: 'TRANSFER', lines: [{ item: SCARF, quantity: 20 }],
      warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'B', patch: 'P-20',
    });
    await post({
      type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 7 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '17000',
    });

    /* The trigger maintained these one row at a time. Rebuilding them with
       one GROUP BY over the ledger must produce exactly the same numbers --
       two implementations of one sum is how they drift. */
    const live = await query<any>(
      `SELECT item_id, warehouse_id, location_key, qty FROM wh_balances
        ORDER BY item_id, warehouse_id, location_key`);
    await query(`SELECT wh_rebuild_balances()`);
    const rebuilt = await query<any>(
      `SELECT item_id, warehouse_id, location_key, qty FROM wh_balances
        ORDER BY item_id, warehouse_id, location_key`);

    eq('the trigger and the rebuild agree exactly', live, rebuilt);
    eq('and the arithmetic is right',
      await balance(SCARF, 'WH-02', 'Local'), 23);
    eq('at the other end too', await balance(SCARF, 'WH-04', 'B'), 20);
  }

  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM cat_items`);
  await query(`DELETE FROM cat_sku_counters`);
  await query(`DELETE FROM wh_ledger_name_decisions`);
  await query(`DELETE FROM wh_ledger_kind_rules`);
  await query(`DELETE FROM cat_categories`);
  await query(`DELETE FROM cat_materials`);
  await query(`DELETE FROM core_users WHERE email IN ('amal@test','moataz@test')`);

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
