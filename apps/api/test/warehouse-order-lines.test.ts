/**
 * Which Shopify lines may be booked, and the note that comes with a posting.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-order-lines.test.ts
 *
 * Two rules, both in the data-mapping layer rather than on the screen:
 *
 *   · Only a fulfilled, uncancelled order is stock that has left the
 *     building, and only a line still on it at a quantity above zero and a
 *     value above zero is a line to book. Shopify leaves a removed line in
 *     place at `currentQuantity` zero rather than deleting it.
 *   · One optional note per operation — receiving, return or transfer —
 *     saved once on `wh_operations` and read back by every movement the
 *     posting makes, never copied onto the rows.
 *
 * **This rewrites the warehouse, catalogue and sales-mirror tables.**
 * Scratch only.
 */
import {
  WarehouseOrdersService, assertNotCancelled, postableLines, unitPrice,
} from '../src/modules/warehouse/orders.service';
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
import { WarehousePgReader } from '../src/modules/warehouse/read/warehouse-pg.reader';
import { PostInput } from '../src/modules/warehouse/write/posting-rules';
import { Principal } from '../src/common/auth';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
async function allows(name: string, fn: () => Promise<unknown>) {
  try { await fn(); check(name, true); }
  catch (e: any) { check(name, false, String(e?.message ?? e)); }
}

const ledger = new WarehousePgLedgerWriter();
const reader = new WarehousePgReader();
const audit = { write: async () => {} } as any;
const orders = new WarehouseOrdersService(reader as any, ledger as any, audit);

const SCARF = 'Dusty Rose Modal Scarf';
const CAP = 'Ivory Modal Scarf';

let keeper: Principal;
let manager: Principal;
let shopId: string;

async function seed() {
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM sd_order_line_items`);
  await query(`DELETE FROM sd_orders`);
  await query(`DELETE FROM sd_shops`);
  await query(`DELETE FROM cat_item_skus`);
  await query(`DELETE FROM cat_items`);
  await query(`DELETE FROM cat_sku_counters`);
  await query(`DELETE FROM wh_ledger_name_decisions`);
  await query(`DELETE FROM wh_ledger_kind_rules`);
  await query(`DELETE FROM cat_categories`);
  await query(`DELETE FROM cat_materials`);
  await query(`DELETE FROM core_users WHERE email IN ('keeper@test','boss@test')`);

  const mk = async (email: string, name: string) => (await one<any>(
    `INSERT INTO core_users (email, password_hash, full_name)
     VALUES ($1,'x',$2) RETURNING id`, [email, name]))!.id as string;
  keeper = { id: await mk('keeper@test', 'Amal'), email: 'keeper@test', fullName: 'Amal' } as Principal;
  manager = { id: await mk('boss@test', 'Moataz'), email: 'boss@test', fullName: 'Moataz' } as Principal;

  await query(`INSERT INTO cat_materials (code, name) VALUES (4,'Modal')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Modal Scarf','100' FROM cat_materials WHERE name='Modal'`);
  await query(`INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ('100',1)`);
  const item = (name: string, sku: string) => query(
    `INSERT INTO cat_items (name, material_id, category_id, sku)
     SELECT $1, c.material_id, c.id, $2 FROM cat_categories c
      WHERE c.name = 'Modal Scarf'`, [name, sku]);
  await item(SCARF, 'WGS-100043');
  await item(CAP, 'WGS-100044');

  shopId = (await one<any>(
    `INSERT INTO sd_shops (myshopify_domain, name)
     VALUES ('test.myshopify.com','Test') RETURNING id`))!.id as string;
}

/** One order in the Shopify mirror, exactly as the sync would have left it. */
async function shopifyOrder(
  name: string, status: string | null,
  lines: Array<{
    title: string; sku?: string; qty: number; current: number;
    total: number;
    /** Units not yet shipped. `undefined` leaves the column NULL. */
    unfulfilled?: number | null;
  }>,
  cancelled = false,
) {
  const id = (await one<any>(
    `INSERT INTO sd_orders
       (shop_id, shopify_gid, name, shopify_created_at, shopify_updated_at,
        currency_code, fulfillment_status, cancelled_at)
     VALUES ($1,$2,$3, now(), now(), 'EGP', $4, $5)
     RETURNING id`,
    [shopId, `gid://shopify/Order/${name}`, name, status,
      cancelled ? new Date() : null]))!.id as string;

  let n = 0;
  for (const l of lines) {
    n += 1;
    await query(
      `INSERT INTO sd_order_line_items
         (order_id, shopify_gid, title, sku, quantity, current_quantity,
          original_total, discounted_total, unfulfilled_quantity)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8)`,
      [id, `gid://shopify/LineItem/${name}-${n}`, l.title, l.sku ?? null,
        l.qty, l.current, l.total,
        l.unfulfilled === undefined ? null : l.unfulfilled]);
  }
  return id;
}

const stock = (item: string, qty: number, warehouse: string, location = '') =>
  ledger.post(manager, {
    type: 'OPENBAL', lines: [{ item, quantity: qty }], warehouse, location,
  } as PostInput, true);

async function main() {
  await seed();

  /* =========================================== the price fields ====== */
  await section('The Shopify figure is a line total, not a unit price');
  {
    /* `discountedTotalSet.shopMoney.amount` is the whole line. Three pieces
       at 250 arrive as 750, and reading that as the price of one would
       treble it everywhere it was shown. */
    eq('750 over three pieces is 250 each', unitPrice('750.0000', 3), 250);
    eq('one piece is the line itself', unitPrice('250.0000', 1), 250);
    eq('a fractional price keeps two places', unitPrice('100.0000', 3), 33.33);
    eq('no quantity is no price, not a crash', unitPrice('750.0000', 0), 0);
    eq('and neither is a missing figure', unitPrice(null, 3), 0);
  }

  /* ====================================== which orders may be booked = */
  await section('A cancelled order is refused whatever its status last read');
  {
    await allows('a live order passes',
      async () => assertNotCancelled({ name: '#1', cancelled_at: null }));
    await refuses('a cancelled one does not, even reading FULFILLED',
      async () => assertNotCancelled({ name: '#6', cancelled_at: new Date() }),
      /#6 was cancelled in Shopify/);
  }

  /* ================================ what shipped, line by line ======= */
  await section('How much of a line has shipped, and what it is worth');
  {
    const line = (q: number, current: number, unfulfilled: number | null,
      total: number) => ({
      title: 'A', sku: 'S', quantity: q, current_quantity: current,
      unfulfilled_quantity: unfulfilled, discounted_total: total,
    });

    /* Everything shipped: the whole live quantity, the whole value. */
    eq('three of three shipped',
      postableLines('#1', [line(3, 3, 0, 750)]),
      [{ title: 'A', variantTitle: null, sku: 'S',
        quantity: 3, value: 750, unitPrice: 250 }]);

    /* The case the correction is about: two of three. */
    eq('two of three shipped takes two, and two-thirds of the value',
      postableLines('#2', [line(3, 3, 1, 750)]),
      [{ title: 'A', variantTitle: null, sku: 'S',
        quantity: 2, value: 500, unitPrice: 250 }]);

    /* Nothing shipped: nothing to book, and no error — an unfulfilled
       order is simply a patch with nothing on it yet. */
    eq('none shipped is no line at all',
      postableLines('#3', [line(3, 3, 3, 750)]), []);

    /*
     * A refund took one of the four away and two of the rest shipped.
     * `discounted_total` covers all four, so the unit price is 1000/4, and
     * the refunded piece can never be booked because `currentQuantity`
     * has already had it taken out.
     */
    eq('a refunded piece is out of the sum entirely',
      postableLines('#4', [line(4, 3, 1, 1000)]),
      [{ title: 'A', variantTitle: null, sku: 'S',
        quantity: 2, value: 500, unitPrice: 250 }]);

    /* The listing's second field, carried through untouched.
     *
     * It is not used for anything here — it is what the catalogue matcher
     * reads when Shopify sent no SKU and the product's name is split across
     * two fields ("Linen Shirt" + "Beige"). A line that drops it on the way
     * through cannot be matched that way, and nothing would say why. */
    eq('the variant title travels with the line',
      postableLines('#4b', [{ ...line(1, 1, 0, 100), variant_title: 'Beige' }]),
      [{ title: 'A', variantTitle: 'Beige', sku: 'S',
        quantity: 1, value: 100, unitPrice: 100 }]);

    /* Shopify freezes `lineItem.sku` at purchase. Re-point the variant's
       code afterwards and every order already taken keeps the old string,
       so matching has to read the variant's code and keep the snapshot
       only for when there is no variant left to ask. */
    eq('the live variant code is what the line is matched by',
      postableLines('#4c', [{ ...line(1, 1, 0, 100), variant_sku: 'WLS-812015' }]),
      [{ title: 'A', variantTitle: null, sku: 'WLS-812015',
        quantity: 1, value: 100, unitPrice: 100 }]);

    eq('and the sold-under code is the fallback, for a deleted variant',
      postableLines('#4d', [{ ...line(1, 1, 0, 100), variant_sku: null }]),
      [{ title: 'A', variantTitle: null, sku: 'S',
        quantity: 1, value: 100, unitPrice: 100 }]);

    eq('a line with neither carries no code at all',
      postableLines('#4e', [{ ...line(1, 1, 0, 100), sku: null, variant_sku: null }]),
      [{ title: 'A', variantTitle: null, sku: null,
        quantity: 1, value: 100, unitPrice: 100 }]);

    /* Written at different moments: never a negative quantity. */
    eq('more unfulfilled than current is nought, not minus one',
      postableLines('#5', [line(3, 2, 3, 750)]), []);

    /* A shipped line worth nothing is still not stock to book out. */
    eq('a free line is left out', postableLines('#6', [line(1, 1, 0, 0)]), []);
  }

  /* ======================================= unknown is not nought ===== */
  await section('A line Shopify has not told us about is refused, not guessed');
  {
    const unknown = {
      title: 'Unsynced scarf', sku: 'S', quantity: 2, current_quantity: 2,
      unfulfilled_quantity: null, discounted_total: 500,
    };
    await refuses('one unknown line refuses the whole order',
      async () => postableLines('#7', [unknown]),
      /#7 cannot be booked yet: Shopify has not told us how much of "Unsynced scarf" has shipped/);

    await refuses('and several say how many',
      async () => postableLines('#8', [unknown, { ...unknown, title: 'B' }]),
      /how much of 2 of its lines has shipped/);

    /* A line already cancelled to nothing is not postable either way, so an
       unknown figure on it is not worth stopping the order for. */
    eq('but an unknown figure on a dead line is ignored',
      postableLines('#9', [{ ...unknown, current_quantity: 0 }]), []);
  }

  /* ============================================= the lookup ========== */
  await section('What the lookup returns, line by line');
  {
    await stock(SCARF, 20, 'WH-02', 'Local');
    await stock(CAP, 20, 'WH-02', 'Local');

    await shopifyOrder('#2001', 'FULFILLED', [
      { title: SCARF, sku: 'WGS-100043', qty: 2, current: 2, unfulfilled: 0, total: 500 },
      /* Cancelled after the fact: Shopify leaves the row at zero. */
      { title: CAP, sku: 'WGS-100044', qty: 1, current: 0, unfulfilled: 0, total: 250 },
    ]);

    const got = await orders.lookup('#2001');
    eq('the cancelled line is gone', got.lines.map((l: any) => l.item), [SCARF]);
    eq('and the live one keeps its quantity',
      got.lines.map((l: any) => l.quantity), [2]);
    eq('the order is local, by its currency', got.scope, 'local');
  }

  /* ====================================== a line worth nothing ======= */
  await section('A line of no value is not a line to book');
  {
    await shopifyOrder('#2002', 'FULFILLED', [
      { title: SCARF, sku: 'WGS-100043', qty: 1, current: 1, unfulfilled: 0, total: 250 },
      /* A freebie, or a line whose discount took it to nothing. */
      { title: CAP, sku: 'WGS-100044', qty: 1, current: 1, unfulfilled: 0, total: 0 },
    ]);
    const got = await orders.lookup('#2002');
    eq('only the one worth something', got.lines.map((l: any) => l.item), [SCARF]);
  }

  /* ================================= an order with nothing left ====== */
  await section('An order whose every line has gone');
  {
    await shopifyOrder('#2003', 'FULFILLED', [
      { title: SCARF, sku: 'WGS-100043', qty: 1, current: 0, unfulfilled: 0, total: 250 },
    ]);
    await refuses('says so, rather than showing an empty patch',
      () => orders.lookup('#2003'),
      /#2003 has nothing to book yet/);
  }

  /* ================================== unfulfilled, through the door = */
  await section('An unfulfilled order gives a patch nothing, by either route');
  {
    await shopifyOrder('#2004', 'UNFULFILLED', [
      { title: SCARF, sku: 'WGS-100043', qty: 1, current: 1, unfulfilled: 1, total: 250 },
    ]);

    await refuses('the lookup has nothing to show',
      () => orders.lookup('#2004'),
      /#2004 has nothing to book yet/);

    /* The screen is a courtesy; this is the rule. A body built by anything
       other than the screen must not get past it. */
    await refuses('and posting it directly is refused too',
      () => orders.postPatch(keeper, {
        orders: [{
          reference: '#2004', scope: 'local',
          lines: [{ item: SCARF, quantity: 1 }],
        }],
      } as any),
      /#2004 has nothing to book yet/);

    eq('with nothing posted', await movementCount('NEW ORDER'), 0);
    eq('and the shelf untouched', await bucket(SCARF, 'WH-02', 'Local'), 20);
  }

  /* ============================ the partly shipped order, end to end = */
  await section('A partly shipped order books its shipped part and no more');
  {
    /* Three ordered, two shipped. The screen should offer two. */
    await shopifyOrder('#2006', 'PARTIALLY_FULFILLED', [
      { title: SCARF, sku: 'WGS-100043', qty: 3, current: 3, unfulfilled: 1, total: 750 },
    ]);

    const got = await orders.lookup('#2006');
    eq('the lookup offers the two that shipped, not the three ordered',
      got.lines.map((l: any) => [l.item, l.quantity]), [[SCARF, 2]]);

    /* And the door refuses the third, however the body was built. */
    await refuses('asking for all three is refused',
      () => orders.postPatch(keeper, {
        orders: [{
          reference: '#2006', scope: 'local',
          lines: [{ item: SCARF, quantity: 3 }],
        }],
      } as any),
      /only 2 of "[^"]+" have shipped, and 3 were on the patch/);
    eq('nothing posted', await movementCount('NEW ORDER'), 0);

    await allows('the two that shipped post',
      () => orders.postPatch(keeper, { orders: [got as any] } as any));
    eq('and two left the shelf', await bucket(SCARF, 'WH-02', 'Local'), 18);
  }

  /* ====================== an item that never shipped at all ========== */
  await section('An item that is not a shipped line on the order');
  {
    await shopifyOrder('#2007', 'PARTIALLY_FULFILLED', [
      { title: SCARF, sku: 'WGS-100043', qty: 1, current: 1, unfulfilled: 0, total: 250 },
      { title: CAP, sku: 'WGS-100044', qty: 1, current: 1, unfulfilled: 1, total: 250 },
    ]);
    await refuses('cannot be smuggled onto the patch',
      () => orders.postPatch(keeper, {
        orders: [{
          reference: '#2007', scope: 'local',
          lines: [{ item: CAP, quantity: 1 }],
        }],
      } as any),
      /is not a shipped line on that order/);
    eq('and the cap is where it was', await bucket(CAP, 'WH-02', 'Local'), 20);
  }

  /* ============================ an unsynced order, through the door = */
  await section('An order whose shipped figure is unknown cannot be posted');
  {
    await shopifyOrder('#2008', 'FULFILLED', [
      /* No `unfulfilled`, so the column is NULL — a row written before the
         sync learned to ask. */
      { title: SCARF, sku: 'WGS-100043', qty: 1, current: 1, total: 250 },
    ]);
    await refuses('the lookup says so plainly',
      () => orders.lookup('#2008'),
      /#2008 cannot be booked yet: Shopify has not told us how much/);
    await refuses('and the door agrees',
      () => orders.postPatch(keeper, {
        orders: [{
          reference: '#2008', scope: 'local',
          lines: [{ item: SCARF, quantity: 1 }],
        }],
      } as any),
      /#2008 cannot be booked yet: Shopify has not told us how much/);
  }

  /* ============================== an order Shopify never sent ======= */
  await section('An order the mirror has never heard of');
  {
    const before = await movementCount('NEW ORDER');
    await refuses('cannot be posted on somebody\'s say-so',
      () => orders.postPatch(keeper, {
        orders: [{
          reference: '#9999', scope: 'local',
          lines: [{ item: SCARF, quantity: 1 }],
        }],
      } as any),
      /No order called #9999/);
    eq('and nothing was posted for it', await movementCount('NEW ORDER'), before);
  }

  /* ================================= a fulfilled one goes through === */
  await section('A fulfilled order posts, and only its live lines');
  {
    await shopifyOrder('#2005', 'FULFILLED', [
      { title: SCARF, sku: 'WGS-100043', qty: 3, current: 3, unfulfilled: 0, total: 750 },
    ]);
    const got = await orders.lookup('#2005');
    const before = await bucket(SCARF, 'WH-02', 'Local');
    await allows('the patch posts',
      () => orders.postPatch(keeper, { orders: [got as any] } as any));
    eq('three left the shelf',
      await bucket(SCARF, 'WH-02', 'Local'), before - 3);
  }

  /* ================================= the note, on three kinds ======= */
  await section('One note per operation, on a receiving, a return and a transfer');
  {
    await seed();
    await stock(SCARF, 10, 'WH-02', 'Local');
    await stock(CAP, 10, 'WH-02', 'Local');

    /* A receiving, which has had a note since the note existed. */
    await ledger.post(keeper, {
      type: 'RECEIVING', warehouse: 'WH-01',
      lines: [{ item: SCARF, quantity: 2 }, { item: CAP, quantity: 3 }],
      operationNote: 'Replacement for the torn batch',
    } as PostInput, false);

    /* A return, which is new. */
    await ledger.post(keeper, {
      type: 'RETURN', warehouse: 'WH-05', location: 'Return Check',
      nationalOrder: 108001,
      lines: [{ item: SCARF, quantity: 1 }, { item: CAP, quantity: 1 }],
      operationNote: 'Customer said the colour was wrong',
    } as PostInput, false);

    /* And a transfer, which is new, and which makes two movements per item
       — both of which must read the one note. */
    await ledger.post(keeper, {
      type: 'TRANSFER', warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'B',
      lines: [{ item: SCARF, quantity: 2 }],
      operationNote: 'Moved for the photoshoot',
    } as PostInput, false);

    eq('the receiving note reaches both its movements',
      await notesOf('Receiving'),
      ['Replacement for the torn batch', 'Replacement for the torn batch']);
    eq('the return note reaches both of its own',
      await notesOf('Return'),
      ['Customer said the colour was wrong', 'Customer said the colour was wrong']);
    eq('and the transfer note reaches both legs',
      await notesOf('Transfer'),
      ['Moved for the photoshoot', 'Moved for the photoshoot']);

    eq('three operations, three notes, none shared',
      await distinctNotes(), 3);
    eq('and not one note was copied onto a movement row',
      await rowNotes(), 0);
  }

  /* ===================================== an empty note changes none == */
  await section('An empty note leaves everything as it was');
  {
    await seed();
    await stock(SCARF, 10, 'WH-02', 'Local');

    await allows('a return with no note posts', () => ledger.post(keeper, {
      type: 'RETURN', warehouse: 'WH-05', location: 'Return Check',
      nationalOrder: 108002, lines: [{ item: SCARF, quantity: 1 }],
    } as PostInput, false));
    await allows('and a transfer with a blank one', () => ledger.post(keeper, {
      type: 'TRANSFER', warehouse: 'WH-02', location: 'Local',
      toWarehouse: 'WH-04', toLocation: 'B',
      lines: [{ item: SCARF, quantity: 1 }],
      operationNote: '   ',
    } as PostInput, false));

    eq('neither stored a note',
      Number((await one<any>(
        `SELECT count(*)::int n FROM wh_operations WHERE note IS NOT NULL`))!.n),
      0);
    eq('but both still have an operation to hang one on',
      Number((await one<any>(
        `SELECT count(*)::int n FROM wh_movements WHERE operation_id IS NULL`))!.n),
      0);
  }

  /* ============================ both ways into the mirror ========== */
  section('Every path that writes a line asks Shopify for the figure');
  {
    /*
     * Two selections, one mirror.
     *
     * An order reaches 'sd_order_line_items' by one of two roads: the
     * paged reconciliation, and the bulk export a bounded sync runs. They
     * are written out separately, and the figure was added to the first
     * and not the second -- which would have left every order whose last
     * write came from a bulk run with no fulfilment figure at all. NULL
     * there means "not synced", so those orders would have been refused
     * by name at the patch screen straight after a sync that had just
     * covered them.
     *
     * Read from the source rather than asserted about, because the fault
     * is a field missing from a string that still compiles and still runs.
     */
    const read = (f: string) => readFileSync(
      join(__dirname, '..', 'src', 'modules', 'sales-dashboard', 'sync', f),
      'utf8');

    const paged = read('sync.service.ts');
    const bulk = read('backfill.service.ts');

    check('the paged path asks Shopify for unfulfilledQuantity',
      paged.includes('unfulfilledQuantity'));
    check('and so does the bulk export',
      bulk.includes('unfulfilledQuantity'));

    /* The other two the arithmetic needs, on both roads: shipped is
       current less unfulfilled, and the value is the line total over the
       ordered quantity. */
    for (const field of ['currentQuantity', 'discountedTotalSet']) {
      check('the paged path asks for ' + field, paged.includes(field));
      check('the bulk export asks for ' + field, bulk.includes(field));
    }

    /* And the column is written by the one upsert both roads share,
       coalesced so a path that did not ask cannot blank a figure another
       path already wrote. */
    check('the shared upsert writes the column',
      paged.includes('unfulfilled_quantity'));
    check('without blanking a figure already stored',
      paged.includes('COALESCE(EXCLUDED.unfulfilled_quantity'));

    /* And the live variant code, on both roads. `lineItem.sku` alone is a
       snapshot, so a selection that asks only for it leaves the mirror
       holding a code the catalogue has retired. */
    check('the paged path asks the variant for its SKU',
      /variant\s*\{[^}]*\bsku\b/.test(paged));
    check('and so does the bulk export',
      /variant\s*\{[^}]*\bsku\b/.test(bulk));
    check('the shared upsert writes variant_sku',
      paged.includes('variant_sku'));
    check('without blanking a code already stored',
      paged.includes('COALESCE(EXCLUDED.variant_sku'));
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  for (const f of failures) console.log(`  - ${f}`);
  await closeDb();
  process.exit(fail ? 1 : 0);
}

/* ------------------------------------------------------------ helpers -- */

async function bucket(item: string, warehouse: string, location = ''): Promise<number> {
  const r = await one<any>(
    `SELECT b.qty FROM wh_balances b
       JOIN cat_items i ON i.id = b.item_id
       JOIN wh_warehouses w ON w.id = b.warehouse_id
       LEFT JOIN wh_locations l ON l.id = b.location_id
      WHERE i.name = $1 AND w.code = $2 AND COALESCE(l.name,'') = $3`,
    [item, warehouse, location]);
  return r ? Number(r.qty) : 0;
}

const movementCount = async (kind: string) =>
  Number((await one<any>(
    `SELECT count(*)::int n FROM wh_movements WHERE kind = $1`, [kind]))!.n);

/** The note every movement of this kind reads, through its operation. */
async function notesOf(kind: string): Promise<(string | null)[]> {
  const rows = await query<any>(
    `SELECT o.note FROM wh_movements m
       JOIN wh_operations o ON o.id = m.operation_id
      WHERE m.kind = $1 ORDER BY m.id`, [kind]);
  return rows.map((r) => r.note);
}

const distinctNotes = async () =>
  Number((await one<any>(
    `SELECT count(DISTINCT note)::int n FROM wh_operations
      WHERE note IS NOT NULL`))!.n);

/** How many movement rows carry a note of their own. Must stay nil. */
const rowNotes = async () =>
  Number((await one<any>(
    `SELECT count(*)::int n FROM wh_movements WHERE notes IS NOT NULL`))!.n);

main().catch((e) => { console.error(e); process.exit(1); });
