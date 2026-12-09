/**
 * Returns, against a real ledger — the 9 December incident, reproduced.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-return-posting.test.ts
 *
 * `warehouse-return-rules.test.ts` proves the decision. This proves the
 * wiring around it: that the three counts the decision needs are read
 * correctly from `wh_movements`, that a refusal leaves nothing behind, and
 * that a posting can be found again afterwards by the two routes the screen
 * uses — which is the half of the incident the rules cannot fix.
 *
 * ## What happened, and what each part of this covers
 *
 * On 9 December 2026 a return on order 108000 was posted to WH-02 and
 * committed. `GET post-status?ids=` then looked the returned ids up in
 * `wh_sheet_events` — the queue the retired Sheets writer filled — found
 * nothing, and answered *"One or more warehouse events could not be
 * found."* The screen showed a failure for a movement that was in the
 * ledger, had already minted a fresh operation id for the next attempt, and
 * the operator pressed Post again. The generic `(reference, kind)` guard
 * caught the second press and said the return had already been posted,
 * which was true and sounded like a second error.
 *
 * Three things had to change, and each has a section below:
 *
 *   1. `post-status` reads the ledger, so a committed posting is never
 *      reported as missing
 *   2. the generic guard does not apply to Returns, so the WH-05 leg of a
 *      split return is possible
 *   3. something still has to stop the retry, because a quantity ceiling
 *      alone would have let it through
 *
 * **This rewrites the warehouse and catalogue tables.** Scratch only.
 */
import { randomUUID } from 'node:crypto';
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

/** What a refusal said, or `null` if it was allowed. */
async function refusal(fn: () => Promise<unknown>): Promise<any | null> {
  try { await fn(); return null; }
  catch (e: any) { return e?.response ?? { message: String(e?.message ?? e) }; }
}

const ledger = new WarehousePgLedgerWriter();

const SCARF = 'Dusty  Blush Square Silk';
const CAP = 'Ivory Printed Bamboo';

let actor: Principal;
let manager: Principal;

const post = (dto: PostInput, p = actor, canManage = false) =>
  ledger.post(p, dto, canManage);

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

/** Returns against one order, as the ledger holds them. */
const returnsFor = async (ref: string) => Number((await one<any>(
  `SELECT count(*)::int n FROM wh_movements
    WHERE kind = 'Return'
      AND (btrim(COALESCE(national_order,'')) = $1
        OR btrim(COALESCE(national_order,'')) = '#' || $1)`, [ref]))!.n);

async function seed() {
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM cat_item_skus`);
  await query(`DELETE FROM cat_items`);
  await query(`DELETE FROM cat_sku_counters`);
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
}

/** Stock on the shelf, put there the way the business puts it there. */
const stock = (item: string, qty: number, warehouse: string, location = '') =>
  post({ type: 'OPENBAL', lines: [{ item, quantity: qty }], warehouse, location },
    manager, true);

/** An order that shipped, so there is a ceiling to measure returns against. */
const shipped = (ref: string, lines: Array<[string, number]>) =>
  post({
    type: 'NEW_ORDER', warehouse: 'WH-02', location: 'Local',
    nationalOrder: ref,
    lines: lines.map(([item, quantity]) => ({ item, quantity })),
  });

async function main() {
  await seed();
  await stock(SCARF, 500, 'WH-02', 'Local');
  await stock(CAP, 500, 'WH-02', 'Local');

  /* ================================================================== */
  await section('A posting can be found again — the half that broke');
  {
    await shipped('108000', [[SCARF, 2]]);
    const r = await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108000', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    });

    eq('one movement came back', r.rows, 1);
    check('with an id', r.events.length === 1);

    /*
     * The literal failure: this id is a `wh_movements` row, and the route
     * used to look for it in `wh_sheet_events`. Asserted from the database
     * rather than through the controller, because the controller needs a
     * Nest context and this is the fact the controller was getting wrong.
     */
    const found = await one<any>(
      `SELECT kind, qty_in, operation_id FROM wh_movements WHERE id = $1`,
      [r.events[0]]);
    check('and the id names a row in the ledger', !!found);
    eq('a Return', found?.kind, 'Return');
    eq('of one', Number(found?.qty_in), 1);

    /* `operation_id` was being inserted as null, so no posting could be
       found by the operation that wrote it — which is the other route the
       screen uses when it loses the answer. */
    check('the movement carries the operation that wrote it',
      !!found?.operation_id);

    const byOp = await query<any>(
      `SELECT m.id::text FROM wh_movements m
         JOIN wh_operations o ON o.id = m.operation_id
        WHERE o.op_id IS NOT NULL AND m.id = $1`, [r.events[0]]);
    eq('so the operation route finds it too', byOp.length, 1);

    check('it is nowhere in the retired sheet queue',
      Number((await one<any>(
        `SELECT count(*)::int n FROM wh_sheet_events`))!.n) === 0);

    eq('and the stock came back', await balance(SCARF, 'WH-02', 'Local'),
      500 - 2 + 1);
  }

  /* ================================================================== */
  await section('2. The retry, under a new operation id');
  {
    const before = await movementCount();
    const bad = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108000', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    }));

    check('refused', !!bad);
    eq('as a duplicate', bad?.code, 'DUPLICATE_RETURN');
    check('and the refusal says it can be overridden', bad?.confirmable === true);
    eq('nothing was written', await movementCount(), before);
    eq('and the balance did not move',
      await balance(SCARF, 'WH-02', 'Local'), 500 - 2 + 1);

    /*
     * The counter-example from the brief, stated as an assertion: the
     * cumulative quantity is within what shipped, so a ceiling on its own
     * would have accepted this.
     */
    const back = Number((await one<any>(
      `SELECT COALESCE(SUM(qty_in),0)::int n FROM wh_movements
        WHERE kind='Return' AND national_order='#108000'`))!.n);
    check('a ceiling alone would have allowed it — 1 back, 1 more, 2 sold',
      back + 1 <= 2, `${back} already back`);
  }

  await section('Acknowledging the earlier posting says this is a second lot');
  {
    /* The token the refusal above came back with, handed straight back. */
    const token = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108000', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    })).then((r) => r?.priorToken as string);

    check('the refusal names a posting to acknowledge', !!token);

    const r = await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108000', opId: randomUUID(),
      confirmDuplicateOf: token,
      lines: [{ item: SCARF, quantity: 1 }],
    });
    eq('it goes in', r.rows, 1);
    eq('two returns now stand against the order', await returnsFor('108000'), 2);
    eq('and the stock is back to what shipped',
      await balance(SCARF, 'WH-02', 'Local'), 500);

    /*
     * The replay property, end to end — the question this review turned on.
     *
     * The same body again, acknowledgement and all, under a fresh operation
     * id, which is exactly what a client that lost its answer and re-entered
     * the form would send. The posting it just made is now the latest
     * identical return, so the token in the body names the wrong one.
     */
    const before = await movementCount();
    const replay = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108000', opId: randomUUID(),
      confirmDuplicateOf: token,
      lines: [{ item: SCARF, quantity: 1 }],
    }));
    check('a replay of the confirmed request is refused', !!replay);
    eq('nothing was written', await movementCount(), before);
    eq('still two returns', await returnsFor('108000'), 2);

    /* And it is refused by the ceiling here, because two of two are now
       back — which is the two guards working in the order they should. */
    eq('the ceiling catches it first, since the order is fully returned',
      replay?.code, 'OVER_RETURN');
  }

  await section('A stale token cannot post a third identical return');
  {
    /* Four shipped, so the ceiling cannot be what refuses this one. */
    await shipped('108010', [[SCARF, 4]]);
    const first = await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108010', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    });
    eq('the first goes in', first.rows, 1);

    const r1 = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108010', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    }));
    const token = r1?.priorToken as string;
    eq('the second is refused as a duplicate', r1?.code, 'DUPLICATE_RETURN');

    await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108010', opId: randomUUID(),
      confirmDuplicateOf: token,
      lines: [{ item: SCARF, quantity: 1 }],
    });

    const before = await movementCount();
    const replay = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108010', opId: randomUUID(),
      confirmDuplicateOf: token,
      lines: [{ item: SCARF, quantity: 1 }],
    }));
    eq('the same acknowledgement a second time is refused',
      replay?.code, 'DUPLICATE_RETURN');
    check('and there is room under the ceiling, so that is not what stopped it',
      Number((await one<any>(`SELECT COALESCE(SUM(qty_in),0)::int n
         FROM wh_movements WHERE kind='Return'
          AND national_order='#108010'`))!.n) < 4);
    eq('nothing was written', await movementCount(), before);
    check('the refusal names the posting it just made, not the stale one',
      !!replay?.priorToken && replay.priorToken !== token,
      `${replay?.priorToken} vs ${token}`);

    /* A fresh acknowledgement of the current latest posting still works —
       the rule costs a click, it does not forbid a third real return. */
    const third = await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108010', opId: randomUUID(),
      confirmDuplicateOf: replay!.priorToken,
      lines: [{ item: SCARF, quantity: 1 }],
    });
    eq('a deliberate third return is still possible', third.rows, 1);

    const op = await one<any>(
      `SELECT payload FROM wh_operations
        WHERE payload->>'confirmedDuplicateOf' IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`);
    check('and the confirmation is on the record, for an audit to find',
      op?.payload?.confirmedDuplicateOf === replay!.priorToken);
  }

  await section('An invented token confirms nothing');
  {
    await shipped('108011', [[SCARF, 4]]);
    await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108011', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    });
    const before = await movementCount();
    const bad = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108011', opId: randomUUID(),
      confirmDuplicateOf: 'op:00000000-0000-4000-8000-000000000000',
      lines: [{ item: SCARF, quantity: 1 }],
    }));
    eq('a client that never saw the refusal cannot get past it',
      bad?.code, 'DUPLICATE_RETURN');
    eq('nothing was written', await movementCount(), before);
  }

  await section('The ceiling is not confirmable');
  {
    const before = await movementCount();
    const bad = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108000', opId: randomUUID(),
      confirmDuplicateOf: 'op:anything-at-all',
      lines: [{ item: SCARF, quantity: 1 }],
    }));
    eq('a third against two sold is refused', bad?.code, 'OVER_RETURN');
    check('however sure anybody is', bad?.confirmable === false);
    check('and it says the arithmetic',
      /shipped 2 /.test(String(bad?.message)), bad?.message);
    eq('nothing was written', await movementCount(), before);
  }

  /* ================================================================== */
  await section('1. A return split across WH-02 and WH-05');
  {
    await shipped('108001', [[SCARF, 3]]);

    await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108001', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 2 }],
    });

    /*
     * The second leg. Under the old `(reference, kind)` guard this was
     * impossible: the first Return against an order made every later one a
     * duplicate, whatever warehouse or item it carried.
     */
    const second = await post({
      type: 'RETURN', warehouse: 'WH-05', location: 'Worood Quality',
      nationalOrder: '108001', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    });
    eq('the WH-05 leg goes in', second.rows, 1);
    eq('two legs, one return', await returnsFor('108001'), 2);
    eq('and WH-05 holds its share — on Return Check, as the rule says',
      await balance(SCARF, 'WH-05', 'Return Check'), 1);
  }

  await section('3. A genuinely new partial return, later');
  {
    await shipped('108002', [[SCARF, 5]]);
    await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108002', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    });
    /* Different quantity, so a different request — no confirmation asked
       for, because this is not the same return arriving twice. */
    const more = await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108002', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 2 }],
    });
    eq('it is simply allowed', more.rows, 1);
    eq('three of five are back',
      Number((await one<any>(`SELECT COALESCE(SUM(qty_in),0)::int n
         FROM wh_movements WHERE kind='Return'
          AND national_order='#108002'`))!.n), 3);
  }

  await section('The ceiling is per item, not per order');
  {
    await shipped('108003', [[SCARF, 1], [CAP, 1]]);
    await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108003', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    });
    const bad = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108003', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    }));
    /* The ceiling is checked before the duplicate content, so this is
       refused as what it is rather than as what it also looks like — and
       the operator is not offered a confirmation that would then fail. */
    eq('a second scarf is over the ceiling, not merely a repeat',
      bad?.code, 'OVER_RETURN');
    check('with no way past it', bad?.confirmable === false);

    const ok = await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108003', opId: randomUUID(),
      lines: [{ item: CAP, quantity: 1 }],
    });
    eq('while the inner cap on the same order is fine', ok.rows, 1);
  }

  await section('An item the order never shipped cannot come back');
  {
    await shipped('108004', [[SCARF, 1]]);
    const bad = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108004', opId: randomUUID(),
      lines: [{ item: CAP, quantity: 1 }],
    }));
    eq('refused', bad?.code, 'OVER_RETURN');
    check('saying the order shipped none of it',
      /shipped 0 /.test(String(bad?.message)), bad?.message);
  }

  /* ================================================================== */
  await section('An order the ledger never saw ship');
  {
    /* No NEW ORDER row: it predates the ledger, or was sold outside the
       portal. One return, and no second, because there is no ceiling. */
    const first = await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '99001', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    });
    eq('the first return is allowed', first.rows, 1);

    const bad = await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-05', location: 'Worood Quality',
      nationalOrder: '99001', opId: randomUUID(),
      lines: [{ item: SCARF, quantity: 1 }],
    }));
    eq('a second is refused, even to the other warehouse',
      bad?.code, 'RETURN_ALREADY_POSTED');
    check('and it is not confirmable', bad?.confirmable === false);
    check('because there is no shipped quantity to check against',
      /no\s+NEW ORDER row/.test(String(bad?.message)), bad?.message);
  }

  /* ================================================================== */
  await section('Operation idempotency still holds, and comes first');
  {
    await shipped('108005', [[SCARF, 4]]);
    const opId = randomUUID();
    const dto: PostInput = {
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108005', opId,
      lines: [{ item: SCARF, quantity: 2 }],
    };

    const first = await post(dto);
    const before = await movementCount();
    const again = await post(dto);

    check('the second press is told it already happened', again.alreadyPosted);
    eq('and writes nothing', await movementCount(), before);
    eq('answering with the first posting\'s rows', again.events, first.events);
    check('it is not refused as a duplicate return — the same key is the '
      + 'same posting, not a second one', again.ok === true);
  }

  await section('Two presses at the same moment');
  {
    await shipped('108006', [[SCARF, 4]]);
    const opId = randomUUID();
    const dto: PostInput = {
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108006', opId,
      lines: [{ item: SCARF, quantity: 1 }],
    };

    const before = await movementCount();
    const [a, b] = await Promise.all([post(dto), post(dto)]);
    eq('exactly one movement between them', await movementCount(), before + 1);
    check('and one of the two was told so',
      a.alreadyPosted !== b.alreadyPosted);
  }

  await section('A refusal leaves no operation behind either');
  {
    /*
     * The claim and the check are in one transaction, so a refused posting
     * must not leave its key claimed — otherwise correcting the mistake and
     * pressing Post again would be answered with the refusal's own empty
     * result.
     */
    await shipped('108007', [[SCARF, 1]]);
    const opId = randomUUID();
    await refusal(() => post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108007', opId,
      lines: [{ item: SCARF, quantity: 9 }],
    }));
    eq('the operation id is free again',
      Number((await one<any>(
        `SELECT count(*)::int n FROM wh_operations WHERE op_id = $1`,
        [opId]))!.n), 0);

    const ok = await post({
      type: 'RETURN', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108007', opId,
      lines: [{ item: SCARF, quantity: 1 }],
    });
    eq('so the corrected posting goes in under the same key', ok.rows, 1);
    check('as a posting, not as an echo', ok.alreadyPosted === false);
  }

  /* ================================================================== */
  await section('The generic guard still holds for everything else');
  {
    await post({
      type: 'NEW_ORDER', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108008', lines: [{ item: SCARF, quantity: 1 }],
    });
    const bad = await refusal(() => post({
      type: 'NEW_ORDER', warehouse: 'WH-02', location: 'Local',
      nationalOrder: '108008', lines: [{ item: SCARF, quantity: 1 }],
    }));
    check('an order still ships once',
      /already posted/.test(String(bad?.message ?? bad)), bad?.message);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  · ${f}`);
  }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
