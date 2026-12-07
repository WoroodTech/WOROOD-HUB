/**
 * Correcting an append-only ledger, and the ways it must refuse.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-approvals.test.ts
 *
 * Phase 5 step 2e, last deliverable. `wh_movements` is never updated and
 * never deleted, so a correction is new rows:
 *
 *   DELETE  → one reversal, `reversal_of` pointing at the original
 *   EDIT    → a reversal **and** a replacement. Both, or neither.
 *
 * What is worth proving is not that rows appeared but that **the stock is
 * right afterwards** and that a correction cannot happen twice — because the
 * second reversal would take the stock out again and nothing afterwards
 * could say which of the two was the mistake.
 *
 * **Wired to nothing.** `WarehouseApprovalsService` still owns the four
 * endpoints and still writes to the sheet.
 *
 * **This rewrites the ledger, approval and catalogue tables.** Scratch only.
 */
import { execFileSync } from 'node:child_process';
import { WarehouseApprovalsPgService } from '../src/modules/warehouse/write/approvals.pg';
import { WarehousePgLedgerWriter } from '../src/modules/warehouse/write/ledger-writer';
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

/**
 * The run the reconciliation gate reports against.
 *
 * `reconcile.ts` refuses to run at all until some import run has staged the
 * ledger tabs — rightly, because reconciling nothing against nothing passes.
 * This suite is not about the backfill, so it stages one row and names the
 * run explicitly, which is what `--run=` is for.
 */
let fixtureRun = '';

function reconcile(): string {
  try {
    return execFileSync('npx',
      ['tsx', 'src/modules/warehouse/migration/reconcile.ts',
        `--run=${fixtureRun}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true });
  } catch (e: any) { return String(e.stdout ?? '') + String(e.stderr ?? ''); }
}

/** The line the corrections check prints, whatever its verdict. */
const correctionsLine = (out: string) =>
  out.split('\n').find((l) => l.includes('Corrections cancel what they reverse'));
const approvals = new WarehouseApprovalsPgService();

const SCARF = 'Vanilla  Plain Bamboo';
const OTHER = 'Ivory Printed Bamboo';

let clerk: Principal;
let manager: Principal;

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

/** Put stock somewhere and hand back the movement that did it. */
async function stock(item: string, qty: number, wh: string, loc = '') {
  const r = await ledger.post(manager,
    { type: 'OPENBAL', lines: [{ item, quantity: qty }], warehouse: wh, location: loc },
    true);
  return r.events[0];
}

async function wipe() {
  await query(`DELETE FROM wh_approvals`);
  await query(`DELETE FROM wh_import_runs WHERE spreadsheet_id = 'approvals-fixture'`);
  await query(`DELETE FROM wh_balances`);
  await query(`DELETE FROM wh_movements`);
  await query(`DELETE FROM wh_operations`);
  await query(`DELETE FROM cat_items WHERE name IN ($1,$2)`, [SCARF, OTHER]);
  /*
   * The Bamboo material stays. Migration 0057 seeds it with three Bamboo
   * categories, so deleting it failed against
   * `cat_categories_material_id_fkey` on a freshly migrated database and the
   * suite could not run. `210` was the seeded `Scarf` category's code; `290`
   * is unused by the migration.
   */
  await query(`DELETE FROM cat_sku_counters WHERE sku_code = '290'`);
  await query(`DELETE FROM cat_categories WHERE name = 'Plain Bamboo'`);
  await query(`DELETE FROM core_users WHERE email IN ('clerk@test','mgr@test')`);
}

async function seed() {
  await wipe();
  const mk = async (email: string, name: string) => (await one<any>(
    `INSERT INTO core_users (email, password_hash, full_name)
     VALUES ($1,'x',$2) RETURNING id`, [email, name]))!.id as string;
  clerk = { id: await mk('clerk@test', 'Amal'), email: 'clerk@test', fullName: 'Amal' } as Principal;
  manager = { id: await mk('mgr@test', 'Moataz'), email: 'mgr@test', fullName: 'Moataz' } as Principal;

  /* One staged row, so the gate has a run to report against. */
  fixtureRun = (await one<any>(
    `INSERT INTO wh_import_runs (source, spreadsheet_id)
     VALUES ('test','approvals-fixture') RETURNING id`))!.id as string;
  await query(
    `INSERT INTO wh_import_rows (run_id, tab, source_row, cells)
     VALUES ($1,'Rolls Workshop',2,'[]'::jsonb)`, [fixtureRun]);

  await query(
    `INSERT INTO cat_materials (code, name)
     SELECT 2,'Bamboo'
      WHERE NOT EXISTS (SELECT 1 FROM cat_materials WHERE name='Bamboo')`);
  await query(
    `INSERT INTO cat_categories (material_id, name, sku_code)
     SELECT id,'Plain Bamboo','290' FROM cat_materials WHERE name='Bamboo'`);
  for (const name of [SCARF, OTHER]) {
    await query(
      `INSERT INTO cat_items (name, material_id, category_id)
       SELECT $1, c.material_id, c.id FROM cat_categories c
        WHERE c.name = 'Plain Bamboo'`, [name]);
  }
}

async function main() {
  await seed();

  /* ====================================================== requesting = */
  await section('Raising a request');
  {
    const m = await stock(SCARF, 50, 'WH-02', 'Local');

    await refuses('a kind that is neither',
      () => approvals.request(clerk, { kind: 'ARCHIVE' as any, movementId: m,
        reason: 'x' }), /either an edit or a delete/);
    await refuses('a target that is not a movement id',
      () => approvals.request(clerk, { kind: 'DELETE', movementId: '4521',
        reason: 'x' }), /names the movement it changes by its id/);
    await refuses('a movement that does not exist',
      () => approvals.request(clerk, { kind: 'DELETE',
        movementId: '00000000-0000-0000-0000-000000000000', reason: 'x' }),
      /not in the ledger/);
    await refuses('without saying why',
      () => approvals.request(clerk, { kind: 'DELETE', movementId: m }),
      /Say why/);

    /*
     * A field nothing can change is refused, not dropped. The Sheets path
     * skips an unrecognised field, so a request to change it is approved
     * and then silently does nothing.
     */
    await refuses('an edit naming a field nothing can change',
      () => approvals.request(clerk, { kind: 'EDIT', movementId: m,
        changes: { kind: 'Transfer' }, reason: 'x' }),
      /Cannot change kind/);
    await refuses('an edit that changes nothing',
      () => approvals.request(clerk, { kind: 'EDIT', movementId: m,
        changes: {}, reason: 'x' }), /has to change something/);

    const r = await approvals.request(clerk, {
      kind: 'DELETE', movementId: m, reason: 'posted against the wrong order',
    });
    check('a good request is raised', !!r.id);

    const [waiting] = await approvals.pending();
    eq('it is waiting', waiting.kind, 'DELETE');
    eq('naming the movement, not a row number', waiting.movementId, m);
    eq('with what the requester saw', waiting.snapshot.stockIn, 50);
    eq('and why', waiting.reason, 'posted against the wrong order');
    eq('and who asked', waiting.requestedByName, 'Amal');
  }

  /* ======================================================= deciding == */
  await section('Who may decide');
  {
    const [waiting] = await approvals.pending();
    await refuses('not the person who raised it',
      () => approvals.decide(clerk, waiting.id, true),
      /somebody else has to decide it/);
    eq('and it is still pending', (await approvals.pending()).length, 1);

    await refuses('nor one that does not exist',
      () => approvals.decide(manager, '00000000-0000-0000-0000-000000000000', true),
      /No such request/);
  }

  await section('Rejecting changes nothing');
  {
    const [waiting] = await approvals.pending();
    const before = await movementCount();
    const bal = await balance(SCARF, 'WH-02', 'Local');

    const r = await approvals.decide(manager, waiting.id, false, 'the order was right');
    eq('rejected', r.status, 'REJECTED');
    eq('no movement was written', await movementCount(), before);
    eq('and the balance is untouched', await balance(SCARF, 'WH-02', 'Local'), bal);
    eq('nothing is pending', (await approvals.pending()).length, 0);

    await refuses('and it cannot be decided again',
      () => approvals.decide(manager, waiting.id, true),
      /already been decided/);
  }

  /* ================================================== delete = reverse */
  await section('A delete is a reversal, and the original stays');
  {
    const m = await stock(SCARF, 30, 'WH-04', 'B');
    eq('the stock is there', await balance(SCARF, 'WH-04', 'B'), 30);

    const req = await approvals.request(clerk, {
      kind: 'DELETE', movementId: m, reason: 'double counted',
    });
    const before = await movementCount();
    const r = await approvals.decide(manager, req.id, true);

    eq('approved', r.status, 'APPROVED');
    eq('one new movement, not a deletion', await movementCount(), before + 1);
    eq('and the stock is back to nothing',
      await balance(SCARF, 'WH-04', 'B'), 0);

    const orig = await one<any>(`SELECT * FROM wh_movements WHERE id = $1`, [m]);
    check('the original is still there, untouched', !!orig);
    eq('with its quantities as posted', [orig.qty_in, orig.qty_out], [30, 0]);

    const rev = await one<any>(
      `SELECT * FROM wh_movements WHERE reversal_of = $1`, [m]);
    eq('the reversal is the same movement the other way round',
      [rev.qty_in, rev.qty_out], [0, 30]);
    eq('at the same place', [rev.warehouse_id, rev.location_id],
      [orig.warehouse_id, orig.location_id]);
    eq('for the same item', rev.item_id, orig.item_id);
    /* The approving manager, not the requester: they decided the stock
       should move. */
    eq('attributed to the manager who approved it', rev.entered_by_name, 'Moataz');
    check('and it names the approval', String(rev.notes).includes(req.id));
    eq('the approval records what it produced', r.reversalId, rev.id);
    eq('and a delete has no replacement', r.replacementId, null);
  }

  await section('A movement is corrected once, and only once');
  {
    const m = await stock(SCARF, 10, 'WH-03');
    const a = await approvals.request(clerk, {
      kind: 'DELETE', movementId: m, reason: 'first' });
    const b = await approvals.request(clerk, {
      kind: 'DELETE', movementId: m, reason: 'second' });

    await approvals.decide(manager, a.id, true);
    const bal = await balance(SCARF, 'WH-03');
    eq('the first reverses it', bal, 0);

    /*
     * The second would take the stock out twice. The unique index refuses
     * it whatever reaches the database; the service says why.
     */
    await refuses('the second is refused',
      () => approvals.decide(manager, b.id, true),
      /already been corrected|reverse it twice/);
    eq('and the balance did not move again', await balance(SCARF, 'WH-03'), bal);

    const failed = await one<any>(
      `SELECT status, decision_note FROM wh_approvals WHERE id = $1`, [b.id]);
    /* Not left in PROCESSING: a request stuck mid-apply is invisible. */
    eq('the refused one is recorded as failed', failed.status, 'FAILED');
    check('with the reason on it',
      /already been corrected/.test(String(failed.decision_note)));
  }

  /* ================================================ edit = both rows = */
  await section('An edit is a reversal and a replacement');
  {
    const m = await stock(SCARF, 20, 'WH-02', 'Local');
    const req = await approvals.request(clerk, {
      kind: 'EDIT', movementId: m,
      changes: { stockIn: 25 }, reason: 'counted 25, not 20',
    });

    const before = await movementCount();
    /* Against what is already on that shelf from earlier sections: the
       correction's effect is +5, not a balance of 25. */
    const bal = await balance(SCARF, 'WH-02', 'Local');
    const r = await approvals.decide(manager, req.id, true);

    eq('two new movements', await movementCount(), before + 2);
    eq('and the shelf moves by the difference, not by the whole figure',
      await balance(SCARF, 'WH-02', 'Local'), bal + 5);

    check('a reversal was written', !!r.reversalId);
    check('and a replacement', !!r.replacementId);

    const repl = await one<any>(
      `SELECT * FROM wh_movements WHERE id = $1`, [r.replacementId]);
    eq('carrying the corrected quantity', [repl.qty_in, repl.qty_out], [25, 0]);
    check('the replacement is not itself a reversal', repl.reversal_of === null);
    eq('attributed to the approver', repl.entered_by_name, 'Moataz');

    /* Original + reversal + replacement = the replacement's effect alone. */
    const net = await one<any>(
      `SELECT COALESCE(SUM(qty_in - qty_out),0)::int n FROM wh_movements
        WHERE id IN ($1,$2,$3)`, [m, r.reversalId, r.replacementId]);
    eq('the three rows net to just the correction', Number(net.n), 25);
  }

  await section('An edit may move an item, a place and a reference');
  {
    const m = await ledger.post(clerk, {
      type: 'NEW_ORDER', lines: [{ item: SCARF, quantity: 5 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '20001',
    });
    const id = m.events[0];

    const req = await approvals.request(clerk, {
      kind: 'EDIT', movementId: id,
      changes: {
        item: OTHER, warehouse: 'WH-04', location: 'B', nationalOrder: '20002',
      },
      reason: 'wrong item and wrong shelf',
    });
    const scarfBefore = await balance(SCARF, 'WH-02', 'Local');
    const r = await approvals.decide(manager, req.id, true);

    eq('the scarf is put back', await balance(SCARF, 'WH-02', 'Local'), scarfBefore + 5);
    eq('and the other item took the hit', await balance(OTHER, 'WH-04', 'B'), -5);

    const repl = await one<any>(
      `SELECT m.*, i.name AS item, w.code AS wh, l.name AS loc
         FROM wh_movements m
         JOIN cat_items i ON i.id = m.item_id
         JOIN wh_warehouses w ON w.id = m.warehouse_id
         LEFT JOIN wh_locations l ON l.id = m.location_id
        WHERE m.id = $1`, [r.replacementId]);
    eq('the replacement names the corrected item', repl.item, OTHER);
    eq('at the corrected place', [repl.wh, repl.loc], ['WH-04', 'B']);
    eq('with the corrected order, hashed as the ledger holds it',
      repl.national_order, '#20002');
    eq('and the kind is not something an edit may change',
      repl.kind, 'NEW ORDER');
  }

  await section('What an edit refuses');
  {
    const m = await stock(SCARF, 8, 'WH-02', 'Global');

    const bad = async (changes: Record<string, any>, like: RegExp) => {
      const req = await approvals.request(clerk, {
        kind: 'EDIT', movementId: m, changes, reason: 'test' });
      await refuses(`  ${JSON.stringify(changes)}`,
        () => approvals.decide(manager, req.id, true), like);
      const st = await one<any>(
        `SELECT status FROM wh_approvals WHERE id = $1`, [req.id]);
      eq('    and the request is marked failed', st.status, 'FAILED');
    };

    await bad({ item: 'Not An Item' }, /is not an item in the catalogue/);
    await bad({ warehouse: 'WH-99' }, /is not a warehouse/);
    await bad({ warehouse: 'WH-02', location: 'Sewing' },
      /is not a location in WH-02/);
    await bad({ stockIn: 1, stockOut: 1 }, /A movement goes one way/);
    await bad({ stockIn: 0, stockOut: 0 },
      /moves nothing is a delete/);
    await bad({ stockIn: -3 }, /whole number/);

    eq('and none of them moved the stock',
      await balance(SCARF, 'WH-02', 'Global'), 8);
    eq('nor reversed anything',
      Number((await one<any>(
        `SELECT count(*)::int n FROM wh_movements WHERE reversal_of = $1`,
        [m]))!.n), 0);
  }

  await section('A failed edit writes neither row');
  {
    /*
     * Atomicity, demonstrated rather than asserted: the reversal is written
     * first and the replacement is refused, so if they were not one
     * transaction the stock would be removed and never put back.
     */
    const m = await stock(SCARF, 14, 'WH-05', 'Return Check');
    const before = await movementCount();
    const req = await approvals.request(clerk, {
      kind: 'EDIT', movementId: m, changes: { item: 'Nonexistent' },
      reason: 'atomicity' });

    await refuses('the edit fails on the replacement',
      () => approvals.decide(manager, req.id, true), /not an item/);

    eq('not one movement was written', await movementCount(), before);
    eq('the stock is exactly where it was',
      await balance(SCARF, 'WH-05', 'Return Check'), 14);
    eq('and nothing reversed it',
      Number((await one<any>(
        `SELECT count(*)::int n FROM wh_movements WHERE reversal_of = $1`,
        [m]))!.n), 0);
  }

  await section('The return rule survives into corrections');
  {
    const m = await ledger.post(clerk, {
      type: 'RETURN', lines: [{ item: SCARF, quantity: 2 }],
      warehouse: 'WH-02', location: 'Local', nationalOrder: '30001',
    });
    const id = m.events[0];

    const wrong = await approvals.request(clerk, {
      kind: 'EDIT', movementId: id, changes: { warehouse: 'WH-04', location: 'B' },
      reason: 'wrong shelf' });
    await refuses('a return cannot be moved outside WH-02 or WH-05',
      () => approvals.decide(manager, wrong.id, true),
      /A return goes to WH-02 or WH-05 only/);

    const right = await approvals.request(clerk, {
      kind: 'EDIT', movementId: id,
      changes: { warehouse: 'WH-05', location: 'Worood Quality' },
      reason: 'it went to quality' });
    const r = await approvals.decide(manager, right.id, true);

    const repl = await one<any>(
      `SELECT COALESCE(l.name,'') AS loc FROM wh_movements m
         LEFT JOIN wh_locations l ON l.id = m.location_id WHERE m.id = $1`,
      [r.replacementId]);
    /* Inside WH-05 a return lands on Return Check whatever was chosen. */
    eq('and inside WH-05 it is filed under Return Check', repl.loc, 'Return Check');
  }

  /* ================================================== the change log = */
  await section('The change log reads from the corrections themselves');
  {
    const deletes = await approvals.changes('Delete');
    const edits = await approvals.changes('Edit');

    check('deletes are listed', deletes.length >= 1);
    check('and edits', edits.length >= 1);
    eq('a delete reads as removed', deletes[0].after, 'removed');
    check('an edit shows what it became',
      /in \/ .* out/.test(edits[0].after), edits[0].after);
    eq('with who asked and who approved',
      [edits[0].requestedBy, edits[0].approvedBy], ['Amal', 'Moataz']);
    check('and it names the rows it produced', !!edits[0].reversalId);
  }

  /* =========================================== the legacy row mapping = */
  await section('A Sheet row resolves to a movement, or refuses');
  {
    await query(
      `INSERT INTO wh_movements
         (business_date, item_id, warehouse_id, kind, qty_in,
          source_spreadsheet_id, source_tab, source_row)
       SELECT '2026-11-01'::date, i.id, w.id, 'Receiving', 3,
              'legacy','Scarves Inventory', 4521
         FROM cat_items i, wh_warehouses w
        WHERE i.name = $1 AND w.code = 'WH-01'`, [SCARF]);

    const id = await approvals.resolveSheetRow('Scarves Inventory', 4521);
    check('a row that produced exactly one movement resolves', !!id);

    await refuses('a row that produced none refuses',
      () => approvals.resolveSheetRow('Scarves Inventory', 99999),
      /No movement was imported/);

    /*
     * A `(tab, row)` pair that names more than one movement.
     *
     * `wh_movements_source_idx` is unique on
     * `(spreadsheet, tab, row)`, so one workbook's row 4,522 is one
     * movement — which is the idempotency key the backfill relies on. Two
     * workbooks is the case that makes the pair ambiguous, and it is a real
     * one: a rehearsal import and a production import can both be present.
     *
     * `resolveSheetRow` does not take a workbook, so it must refuse rather
     * than pick. Guessing here would attach a correction to the wrong
     * movement, which is the exact thing row numbers were abandoned for.
     */
    for (const [book, wh] of [['test-book', 'WH-01'], ['real-book', 'WH-02']]) {
      await query(
        `INSERT INTO wh_movements
           (business_date, item_id, warehouse_id, kind, qty_in,
            source_spreadsheet_id, source_tab, source_row)
         SELECT '2026-11-01'::date, i.id, w.id, 'Receiving', 4,
                $2, 'Scarves Inventory', 4522
           FROM cat_items i, wh_warehouses w
          WHERE i.name = $1 AND w.code = $3`, [SCARF, book, wh]);
    }

    await refuses('and one that names several refuses rather than guessing',
      () => approvals.resolveSheetRow('Scarves Inventory', 4522),
      /does not identify one/);
  }

  /* ================================================= net, not rows === */
  await section('Corrections are read by their net effect, not their count');
  {
    const effects = await query<any>(
      `SELECT role, count(*)::int n, COALESCE(SUM(net_qty),0)::int net
         FROM wh_movement_effects GROUP BY role ORDER BY role`);
    const by = (role: string) => effects.find((e) => e.role === role);

    check('there are reversals', Number(by('reversal')?.n ?? 0) > 0);
    eq('and exactly as many reversed movements',
      Number(by('reversed')!.n), Number(by('reversal')!.n));
    eq('together they net to nothing',
      Number(by('reversal')!.net) + Number(by('reversed')!.net), 0);

    /* The property the whole view exists for: the rows went up and the
       stock did not. */
    const live = await one<any>(
      `SELECT COALESCE(SUM(net_qty),0)::int n FROM wh_movement_effects
        WHERE is_live`);
    const all = await one<any>(
      `SELECT COALESCE(SUM(net_qty),0)::int n FROM wh_movement_effects`);
    eq('so live movements and all movements total the same stock',
      Number(live.n), Number(all.n));
  }

  await section('And the reconciliation gate agrees');
  {
    const out = (() => {
      try {
        return execFileSync('npx',
          ['tsx', 'src/modules/warehouse/migration/reconcile.ts'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true });
      } catch (e: any) { return String(e.stdout ?? '') + String(e.stderr ?? ''); }
    })();

    const line = out.split('\n').find((l) =>
      l.includes('Corrections cancel what they reverse'));
    check('the corrections check ran', !!line, out.slice(0, 300));
    check('and it passes', !!line && line.includes('[PASS'), line);
    check('saying the stock did not move',
      out.includes('the rows went up and the stock did not'));
  }

  await section('A reversal that does not cancel is caught');
  {
    /* Unreachable through the service — forced in to prove the gate is not
       decorative. */
    const m = await stock(OTHER, 6, 'WH-03');
    await query(
      `INSERT INTO wh_movements
         (business_date, item_id, warehouse_id, kind, qty_out, reversal_of)
       SELECT business_date, item_id, warehouse_id, kind, 99, id
         FROM wh_movements WHERE id = $1`, [m]);

    const out = (() => {
      try {
        return execFileSync('npx',
          ['tsx', 'src/modules/warehouse/migration/reconcile.ts'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: true });
      } catch (e: any) { return String(e.stdout ?? '') + String(e.stderr ?? ''); }
    })();
    const line = out.split('\n').find((l) =>
      l.includes('Corrections cancel what they reverse'));
    check('the gate goes red', !!line && line.includes('[FAIL'), line);

    await query(`DELETE FROM wh_movements WHERE reversal_of = $1`, [m]);
    await query(`SELECT wh_rebuild_balances()`);
  }

  await section('The database refuses a second reversal on its own');
  {
    const m = await stock(OTHER, 4, 'WH-04', 'C');
    await query(
      `INSERT INTO wh_movements
         (business_date, item_id, warehouse_id, location_id, kind, qty_out, reversal_of)
       SELECT business_date, item_id, warehouse_id, location_id, kind, qty_in, id
         FROM wh_movements WHERE id = $1`, [m]);

    let refused = false;
    try {
      await query(
        `INSERT INTO wh_movements
           (business_date, item_id, warehouse_id, location_id, kind, qty_out, reversal_of)
         SELECT business_date, item_id, warehouse_id, location_id, kind, qty_in, id
           FROM wh_movements WHERE id = $1`, [m]);
    } catch (e: any) { refused = e?.code === '23505'; }
    check('a second reversal violates the unique index', refused);

    let selfRefused = false;
    try {
      await query(
        `UPDATE wh_movements SET reversal_of = id WHERE id = $1`, [m]);
    } catch (e: any) { selfRefused = e?.code === '23514'; }
    check('and a movement cannot reverse itself', selfRefused);
  }

  await wipe();
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
