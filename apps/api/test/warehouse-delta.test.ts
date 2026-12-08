/**
 * The final-delta comparison, proven on the cases that break naive ones.
 *
 *   npx tsx test/warehouse-delta.test.ts
 *
 * No database: `compareTab` is pure, and every interesting case is two small
 * arrays. That is deliberate. The cases this has to get right — a deletion
 * near the top of sixty thousand rows, a row that legitimately appears twice,
 * an edit in place — are all about *pairing*, and a fixture database would
 * hide the pairing behind row counts that look plausible either way.
 *
 * The case that matters most is DELETE_SHIFTS_EVERYTHING. A comparison that
 * reports it as 1 removal and 40,000 insertions is not merely noisy: acting
 * on that report would try to re-import 40,000 rows whose row numbers are
 * already in `wh_movements`, every one of which the unique index would reject
 * in silence.
 */
import { compareTab, TabDelta } from
  '../src/modules/warehouse/migration/delta';
import { one, closeDb } from '../src/common/db';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const section = (t: string) => console.log(`\n${t}`);

/** Rows from a list of contents, numbered from `start`. */
const rows = (contents: string[], start = 2) =>
  contents.map((fp, i) => ({ sourceRow: start + i, fp }));

const summary = (d: TabDelta) =>
  `unchanged ${d.unchanged} added ${d.added.length} removed `
  + `${d.removed.length} moved ${d.moved.length} modified ${d.modified.length}`;

/* ------------------------------------------------------- nothing --- */
section('An unchanged workbook');
{
  const a = rows(['x', 'y', 'z']);
  const d = compareTab('T', a, rows(['x', 'y', 'z']));
  check('reports no change at all',
    d.unchanged === 3 && d.added.length === 0 && d.removed.length === 0
    && d.moved.length === 0 && d.modified.length === 0, summary(d));
}

/* ------------------------------------------------------ appended --- */
section('Rows appended at the end — the ordinary case during a freeze');
{
  const d = compareTab('T', rows(['x', 'y']), rows(['x', 'y', 'z', 'w']));
  check('two additions, nothing else', d.added.length === 2 && d.unchanged === 2
    && d.removed.length === 0 && d.moved.length === 0, summary(d));
  check('additions are named by their row number',
    d.added.join(',') === '4,5', d.added.join(','));
}

/* ------------------------------------------------------ in place --- */
section('A cell edited in place');
{
  const d = compareTab('T', rows(['x', 'y', 'z']), rows(['x', 'Y!', 'z']));
  check('one modification, not an add plus a remove',
    d.modified.length === 1 && d.added.length === 0 && d.removed.length === 0,
    summary(d));
  check('it names the row and both sides',
    d.modified[0].sourceRow === 3 && d.modified[0].before === 'y'
    && d.modified[0].after === 'Y!', JSON.stringify(d.modified[0]));
}

/* ------------------------------------------------------- deleted --- */
section('A row deleted at the end');
{
  const d = compareTab('T', rows(['x', 'y', 'z']), rows(['x', 'y']));
  check('one removal', d.removed.length === 1 && d.removed[0] === 4,
    summary(d));
}

/* ------------------------------- the one that breaks naive diffs --- */
section('A row deleted in the MIDDLE — everything below it shifts up');
{
  const base = rows(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  const head = rows(['a', 'c', 'd', 'e', 'f', 'g', 'h']);
  const d = compareTab('T', base, head);

  check('exactly one removal is reported', d.removed.length === 1,
    `removed ${d.removed.length}`);
  check('the removal is the row that actually went',
    d.removed[0] === 3, `row ${d.removed[0]}`);
  check('nothing is reported as added', d.added.length === 0,
    `added ${d.added.length}`);
  check('nothing is reported as modified', d.modified.length === 0,
    `modified ${d.modified.length}`);
  check('the six rows below it are reported as MOVED, not rewritten',
    d.moved.length === 6, `moved ${d.moved.length}`);
  check('each move is by exactly one row',
    d.moved.every((m) => m.from - m.to === 1),
    JSON.stringify(d.moved));
}

/* ----------------------------------------------- duplicate content --- */
section('Content that legitimately occurs twice');
{
  /* A warehouse can receive the same thing twice in a day. Set logic would
     collapse these and lose a movement. */
  const base = rows(['dup', 'dup', 'x']);
  const head = rows(['dup', 'dup', 'dup', 'x']);
  const d = compareTab('T', base, head);
  check('the third copy is an addition, not a no-op',
    d.added.length === 1, summary(d));
  check('no copy is reported as removed', d.removed.length === 0,
    summary(d));
}
{
  const base = rows(['dup', 'dup', 'dup']);
  const head = rows(['dup', 'dup']);
  const d = compareTab('T', base, head);
  check('one of three identical rows removed is one removal',
    d.removed.length === 1 && d.added.length === 0, summary(d));
}

/* ------------------------------------------- insertion in the middle --- */
section('A row inserted in the MIDDLE — everything below shifts down');
{
  const base = rows(['a', 'b', 'c', 'd']);
  const head = rows(['a', 'NEW', 'b', 'c', 'd']);
  const d = compareTab('T', base, head);
  check('one addition', d.added.length === 1, summary(d));
  check('three moves, each down by one',
    d.moved.length === 3 && d.moved.every((m) => m.to - m.from === 1),
    JSON.stringify(d.moved));
  check('nothing is reported as modified or removed',
    d.modified.length === 0 && d.removed.length === 0, summary(d));
}

/* ------------------------------------------------- whitespace only --- */
section('Whitespace that the sheet re-renders');
{
  /* The fingerprint collapses internal whitespace, so a cell that gains a
     stray space is not a change. Done in `fingerprint`, which this suite
     does not reach — asserted here as the contract the caller relies on. */
  const d = compareTab('T',
    [{ sourceRow: 2, fp: 'a b' }], [{ sourceRow: 2, fp: 'a b' }]);
  check('equal fingerprints are unchanged', d.unchanged === 1, summary(d));
}

/* ------------------------------------------------------ at scale --- */
section('A deletion near the top of a large tab');
{
  const n = 20000;
  const contents = Array.from({ length: n }, (_, i) => `row-${i}`);
  const base = rows(contents);
  const head = rows([contents[0], ...contents.slice(2)]);
  const t0 = Date.now();
  const d = compareTab('T', base, head);
  const ms = Date.now() - t0;
  check('one removal, no additions, no modifications',
    d.removed.length === 1 && d.added.length === 0 && d.modified.length === 0,
    summary(d));
  check(`${n - 2} moves reported`, d.moved.length === n - 2,
    `moved ${d.moved.length}`);
  check(`completes in under 5s (took ${ms}ms)`, ms < 5000, `${ms}ms`);
}

/* ------------------------------------------- a tab that disappears --- */
section('A tab present on one side only — what a rename decomposes into');
{
  const d = compareTab('T', rows(['a', 'b', 'c']), []);
  check('every row of a vanished tab is a removal',
    d.removed.length === 3 && d.added.length === 0 && d.moved.length === 0,
    summary(d));
}
{
  const d = compareTab('T', [], rows(['a', 'b', 'c']));
  check('every row of a new tab is an addition',
    d.added.length === 3 && d.removed.length === 0, summary(d));
}

/* ------------------------------------------ the ledger's own guards --- */
/*
 * The dispositions in DELTA_AND_CUTOVER.md are applied by hand, so what
 * matters is that the database refuses the dangerous ones rather than
 * trusting whoever is typing at 2 a.m. These assert the guards themselves,
 * against a real schema: an index quietly dropped would leave the written
 * procedure describing a safety that no longer exists.
 */
async function ledgerGuards() {
  section('The guards behind a BLOCKED-row disposition');

  const idx = async (name: string) => (await one<{ d: string }>(
    `SELECT pg_get_indexdef(i.indexrelid) AS d FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = $1`, [name]))?.d ?? '';

  /*
   * Identity is the row's content, not its position -- migration 0083.
   *
   * Until then this asserted that (spreadsheet, tab, source_row) was UNIQUE.
   * It was, and that was the problem: the warehouse back-fills rows into the
   * middle of the ledger, so a row number means a different movement after
   * every insert above it. Measured over the 5,009 rows dated 1-8 December,
   * 995 sat at a number the earlier extract also had but with different
   * content, and 902 of those already had a movement posted against them.
   * The index that was supposed to prevent duplicates would have silently
   * dropped 902 genuine movements instead.
   */
  check('the import key is UNIQUE on the row CONTENT, so the same ledger row',
    /UNIQUE/i.test(await idx('wh_movements_content_idx')),
    'cannot post twice however far the sheet has moved it');

  check('and the row NUMBER is deliberately not unique, because a number',
    (await idx('wh_movements_source_row_idx')) !== ''
      && !/UNIQUE/i.test(await idx('wh_movements_source_row_idx')),
    'identifies a line in the workbook today, not a movement');

  /*
   * The two indexes have to cover between them everything the old one did.
   *
   * Dropping a unique index over every tab and replacing it with one that
   * only reaches rows carrying a fingerprint would leave every other tab
   * with no duplicate protection in the database at all — and a second
   * import of such a tab would simply double its movements, quietly. So the
   * old rule is kept for exactly the rows the new one does not reach, and
   * the predicates are each other's negation.
   */
  const rowUnique = await idx('wh_movements_source_row_unique_idx');
  check('a tab with no fingerprint still cannot import the same row twice,',
    /UNIQUE/i.test(rowUnique) && /source_content_key IS NULL/i.test(rowUnique),
    `so nothing lost the protection the old index gave it — got "${rowUnique}"`);

  check('a movement can be reversed at most once,',
    /UNIQUE/i.test(await idx('wh_movements_one_reversal_idx')),
    'so a double reversal cannot silently double the correction');

  const sign = (await one<{ d: string }>(
    `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint
      WHERE conname = 'wh_movements_qty_sign'`))?.d ?? '';
  check('quantities cannot be negative at all,',
    /qty_in >= 0/.test(sign) && /qty_out >= 0/.test(sign),
    'which is why a negative has to be caught in the report instead');

  await closeDb();
}

/* ---------------------------------------------------------- done --- */
ledgerGuards().then(() => {
  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('\nfailures:');
    for (const f of failures) console.log('  ' + f);
    process.exit(1);
  }
}).catch((e) => { console.error(e); process.exit(1); });
