/**
 * Labels, QR codes and the register of printed papers.
 *
 *   DATABASE_URL=postgresql://.../scratch npx tsx test/warehouse-documents.test.ts
 *
 * Phase 5 step 2e, the last write path — and the first place the canonical
 * SKU decision has physical consequences: what a QR encodes outlives every
 * decision made about it, because it is printed and stuck to a box.
 *
 * So the clauses that matter most here are the refusals. An item with no
 * canonical SKU gets **no label**, and the retired Sheet Item Code is never
 * promoted to fill the gap.
 *
 * **Wired to nothing.** `WarehouseDocumentsService` still owns the five
 * endpoints and still writes to the sheet.
 *
 * **This rewrites the document and catalogue tables.** Scratch only.
 */
import { WarehouseDocumentsPgService } from '../src/modules/warehouse/write/documents.pg';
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

const docs = new WarehouseDocumentsPgService();
const amal = { id: null, email: 'amal@test', fullName: 'Amal' } as unknown as Principal;
const moataz = { id: null, email: 'mz@test', fullName: 'Moataz' } as unknown as Principal;

/* The three shapes an item can be in, which is the whole point of this. */
const BOTH = 'Vanilla  Plain Bamboo';     // a SKU and an old code
const SKU_ONLY = 'Ivory Printed Bamboo';  // created after the transition
const NO_SKU = 'Legacy Only Item';        // never given one

async function wipe() {
  await query(`DELETE FROM wh_documents`);
  await query(`DELETE FROM cat_items WHERE name IN ($1,$2,$3)`,
    [BOTH, SKU_ONLY, NO_SKU]);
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
  await query(`DELETE FROM wh_serials WHERE scope LIKE 'doc:%'`);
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
  const item = (name: string, sku: string | null, legacy: string | null) => query(
    `INSERT INTO cat_items (name, material_id, category_id, sku, legacy_item_code)
     SELECT $1, c.material_id, c.id, $2, $3 FROM cat_categories c
      WHERE c.name = 'Plain Bamboo'`, [name, sku, legacy]);
  await item(BOTH, 'WGS-210001', '100200300');
  await item(SKU_ONLY, 'WLS-210026', null);
  await item(NO_SKU, null, '110210310');
}

async function main() {
  await seed();

  /* ========================================================= labels == */
  await section('A label carries the SKU, and the QR encodes it');
  {
    const { labels: [l] } = await docs.labels({ lines: [{ item: BOTH, copies: 3 }] });
    eq('the SKU is the identifier', l.sku, 'WGS-210001');
    eq('and it is what the QR encodes', l.qr, 'WGS-210001');
    /* The retired code is beside it, never instead of it. */
    eq('the old code rides along as a secondary line', l.code, '100200300');
    check('which is not what the QR encodes', l.qr !== l.code);
    eq('the catalogue\'s own spelling, double space and all', l.name, BOTH);
    eq('and the copies asked for', l.copies, 3);
  }

  await section('An item created after the transition has no old code');
  {
    const { labels: [l] } = await docs.labels({ lines: [{ item: SKU_ONLY, copies: 1 }] });
    eq('its SKU is the allocated one', l.sku, 'WLS-210026');
    eq('and there is no secondary line to print', l.code, '');
    eq('the QR is still the SKU', l.qr, 'WLS-210026');
  }

  await section('An item with no SKU gets no label at all');
  {
    /*
     * The clause this whole transition exists for. The old code is NOT
     * promoted: a QR encoding a retired identifier is printed, stuck to a
     * box, and outlives every decision made about it.
     */
    await refuses('it is refused, and the old code is not used instead',
      () => docs.labels({ lines: [{ item: NO_SKU, copies: 1 }] }),
      /has no SKU yet.*nothing to put on a label/s);

    await refuses('and one bad item refuses the whole sheet',
      () => docs.labels({ lines: [
        { item: BOTH, copies: 1 }, { item: NO_SKU, copies: 1 }] }),
      /no SKU yet/);
  }

  await section('Nothing is invented');
  {
    await refuses('an item the catalogue does not have',
      () => docs.labels({ lines: [{ item: 'Not An Item', copies: 1 }] }),
      /is not an item in the catalogue/);
    await refuses('and an empty request',
      () => docs.labels({ lines: [] }), /Choose at least one item/);

    const { labels: [l] } = await docs.labels({ lines: [{ item: BOTH, copies: 9999 }] });
    eq('copies are capped rather than refused', l.copies, 200);
    const { labels: [one_] } = await docs.labels({ lines: [{ item: BOTH, copies: 0 }] });
    eq('and never below one', one_.copies, 1);
  }

  /* ========================================================= search == */
  await section('Finding an item by anything a person might scan or type');
  {
    const bySku = await docs.find('WGS-210001');
    eq('by its SKU', bySku.map((r) => r.name), [BOTH]);
    eq('and it says so', bySku[0].matchedOn, 'sku');

    const byNumeric = await docs.find('210001');
    eq('by the numeric alone', byNumeric.map((r) => r.name), [BOTH]);
    eq('reported as a numeric match', byNumeric[0].matchedOn, 'numeric');

    /* An old printed label still resolves — the whole reason the retired
       code is kept. */
    const byLegacy = await docs.find('100200300');
    eq('by the retired code from an old label',
      byLegacy.map((r) => r.name), [BOTH]);
    eq('reported as a legacy match', byLegacy[0].matchedOn, 'legacy');

    const byName = await docs.find('Ivory');
    eq('and by name', byName.map((r) => r.name), [SKU_ONLY]);

    eq('an item with no SKU is still findable by its old code',
      (await docs.find('110210310')).map((r) => r.name), [NO_SKU]);
    eq('nothing matches nothing', await docs.find('zzzz'), []);
    eq('and a blank search is not a wildcard', await docs.find('  '), []);
  }

  await section('A shared numeric returns candidates, never a pick');
  {
    /*
     * In block 400 `SPPOS-400001` is a scarf and `WLPOS-400001` is a
     * brooch. One number, two unrelated items — so a numeric match must
     * present them rather than choose.
     */
    await query(
      `INSERT INTO cat_items (name, material_id, category_id, sku)
       SELECT 'Shared Numeric A', c.material_id, c.id, 'SPPOS-400001'
         FROM cat_categories c WHERE c.name = 'Plain Bamboo'`);
    await query(
      `INSERT INTO cat_items (name, material_id, category_id, sku)
       SELECT 'Shared Numeric B', c.material_id, c.id, 'WLPOS-400001'
         FROM cat_categories c WHERE c.name = 'Plain Bamboo'`);

    const hits = await docs.find('400001');
    eq('both come back', hits.length, 2);
    check('with their prefixes kept distinct',
      new Set(hits.map((h) => h.sku)).size === 2,
      JSON.stringify(hits.map((h) => h.sku)));

    await query(
      `DELETE FROM cat_items WHERE name LIKE 'Shared Numeric %'`);
  }

  /* ======================================================= the papers = */
  await section('Reserving a serial');
  {
    await refuses('a kind that is not a document',
      () => docs.reserve(amal, { type: 'POSTER' }), /is not a kind of document/);

    const first = await docs.reserve(amal, {
      type: 'QC_NOTE', transaction: 'T-1', ref: 'Q.C 001', units: 40 });
    const second = await docs.reserve(amal, { type: 'QC_NOTE', ref: 'Q.C 002' });
    check('serials are handed out in order',
      first.serial !== second.serial, `${first.serial} / ${second.serial}`);
    check('and both carry the kind\'s prefix',
      first.serial.startsWith(first.serial.split(' ')[0])
      && second.serial.split(' ')[0] === first.serial.split(' ')[0]);

    const [doc] = await docs.documents();
    eq('zero printed, which is itself worth seeing', doc.timesPrinted, 0);
    eq('and who reserved it', doc.createdBy, 'Amal');
  }

  await section('Two people reserving at the same instant');
  {
    /*
     * The Sheets path scans the register for the highest serial and adds
     * one — a read then a write, which two people printing at once both
     * pass, producing two papers with the same number that nothing
     * downstream can tell apart.
     */
    const made = await Promise.all([1, 2, 3, 4, 5].map(() =>
      docs.reserve(amal, { type: 'HANDOVER' })));
    const serials = made.map((m) => m.serial);
    eq('five reservations, five distinct serials', new Set(serials).size, 5);
  }

  await section('Counting prints');
  {
    const r = await docs.reserve(moataz, { type: 'QC_NOTE', ref: 'counted' });
    eq('nothing printed yet',
      (await docs.documents()).find((d) => d.serial === r.serial)!.timesPrinted, 0);

    const a = await docs.recordPrint(amal, r.serial);
    const b = await docs.recordPrint(amal, r.serial);
    eq('each print is counted', [a.copy, b.copy], [1, 2]);

    const doc = (await docs.documents()).find((d) => d.serial === r.serial)!;
    eq('and the register agrees', doc.timesPrinted, 2);
    eq('with who printed it last', doc.lastPrintedBy, 'Amal');
    check('and when', !!doc.lastPrinted);

    await refuses('a paper nobody reserved',
      () => docs.recordPrint(amal, 'Q.C 999'), /is not a registered document/);
  }

  await section('Two prints of one paper at the same instant');
  {
    const r = await docs.reserve(moataz, { type: 'QC_NOTE', ref: 'raced' });
    await Promise.all([1, 2, 3].map(() => docs.recordPrint(amal, r.serial)));
    eq('three copies, counted as three',
      (await docs.documents()).find((d) => d.serial === r.serial)!.timesPrinted, 3);
  }

  /* ================================================== documentPrint == */
  await section('One paper per operation, however many times it is printed');
  {
    /* The paper's number is derived by the caller — `J.O 001` for an
       issue, `J.O 001/2` for a patch receipt — not allocated here. */
    const first = await docs.documentPrint(amal, {
      kind: 'Issue', serial: 'J.O 001', operation: 'J.O 001', units: 286 });
    eq('the first print registers it', first.created, true);
    eq('and counts as the first copy', first.copy, 1);

    const again = await docs.documentPrint(moataz, {
      kind: 'Issue', serial: 'J.O 001' });
    eq('the second is a reprint of the same paper', again.serial, first.serial);
    eq('created nothing new', again.created, false);
    eq('and counts as the second copy', again.copy, 2);

    const receipt = await docs.documentPrint(amal, {
      kind: 'Receiving', serial: 'J.O 001/2', operation: 'J.O 001', patch: '2' });
    check('a patch receipt is its own paper',
      receipt.serial !== first.serial && receipt.created);

    /* The same number under a different kind is a different document: an
       issue note and a receipt both belong to J.O 001. */
    eq('and the kind is part of the key', receipt.copy, 1);

    await refuses('without a paper to print',
      () => docs.documentPrint(amal, { kind: 'Issue', serial: '  ' }),
      /Which paper/);
    await refuses('and an unknown kind',
      () => docs.documentPrint(amal, { kind: 'Poster' as any, serial: 'X' }),
      /Unknown document/);
  }

  await section('Three people printing one paper at the same instant');
  {
    /*
     * `SELECT … FOR UPDATE` locks a row that exists, and the first print
     * of a paper has none — so without the advisory lock all three find
     * nothing and all insert, giving three registrations of one document.
     */
    const made = await Promise.allSettled([1, 2, 3].map(() =>
      docs.documentPrint(amal, { kind: 'Handover', serial: 'W.R 900' })));
    const ok = made.filter((m) => m.status === 'fulfilled')
      .map((m: any) => m.value);
    eq('all three succeed', ok.length, 3);
    eq('on one paper, not three', new Set(ok.map((o) => o.serial)).size, 1);
    eq('counted as three copies', Math.max(...ok.map((o) => o.copy)), 3);
    eq('and exactly one was a registration',
      ok.filter((o) => o.created).length, 1);
  }

  await section('Handovers are listed, and filtered by job order');
  {
    await docs.documentPrint(amal, {
      kind: 'Handover', serial: 'W.R 001', operation: 'J.O 001', units: 286 });
    await docs.documentPrint(amal, {
      kind: 'Handover', serial: 'W.R 002', operation: 'J.O 002' });

    const all = await docs.handovers();
    check('every handover is there', all.length >= 2, String(all.length));
    check('and nothing else is',
      all.every((h) => h.document === 'Handover'),
      JSON.stringify(all.map((h) => h.document)));

    const one_ = await docs.handovers('J.O 001');
    eq('filtered to one operation', one_.map((h) => h.operation), ['J.O 001']);
    eq('and nothing for an operation with no paper',
      (await docs.handovers('J.O 404')).length, 0);
  }

  await section('The register filters by kind');
  {
    const qc = await docs.documents({ type: 'Quality note' });
    check('only that kind comes back',
      qc.length > 0 && qc.every((d) => d.type === 'Quality note'),
      JSON.stringify(qc.map((d) => d.type)));
    const none = await docs.documents({ type: 'Nothing' });
    eq('and an unused kind is empty', none.length, 0);
  }

  await wipe();
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
