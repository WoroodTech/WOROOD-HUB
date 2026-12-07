/**
 * How the migration reads three things the Real workbook writes in a way the
 * old Sheets code never had to parse.
 *
 *   npx tsx test/warehouse-source-reading.test.ts
 *
 * No database and no Google. All three are pure functions, and that is the
 * point: each of them changes a value on its way into PostgreSQL, so each is
 * a place where the ledger can end up saying something the workbook does not.
 * A rule of that kind has to be checkable in a second, against cases written
 * down, rather than inferred from a reconciliation total at the end of an
 * hour-long rehearsal.
 *
 * The cases are the real ones. Every date string below was read off the Real
 * workbook; the quantity cases are the row that caused them to exist.
 */
import { readQuantities } from '../src/modules/warehouse/migration/backfill-ledger';
import { isoDay, dateOrderOf } from
  '../src/modules/warehouse/migration/investigate-legacy-tabs';
import { normaliseWorkshopStatus } from '../src/modules/warehouse/sheets/tabs';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const section = (t: string) => console.log(`\n${t}`);

/* ================================================= quantity signs === */
section('Quantity cells, read against their sign (0074)');
{
  const ok = readQuantities(3, 0);
  check('an ordinary IN is left exactly alone', ok.kind === 'ok', ok.kind);

  check('a row that moves nothing is not a reject',
    readQuantities(0, 0).kind === 'ok', readQuantities(0, 0).kind);

  /* Scarves Inventory row 15947. The warehouse's own SUMIF has counted this
     as six units in since September; reading it any other way makes
     PostgreSQL disagree with the sheet it replaces. */
  const neg = readQuantities(0, -6);
  check('a lone negative Stock Out of -6 is read as six units IN',
    neg.kind === 'normalised' && neg.qtyIn === 6 && neg.qtyOut === 0,
    JSON.stringify(neg));

  const negIn = readQuantities(-4, 0);
  check('the mirror image is read the same way, because the SUMIF is',
    negIn.kind === 'normalised' && negIn.qtyOut === 4 && negIn.qtyIn === 0,
    JSON.stringify(negIn));

  /* The three the rule says nothing about. All must reach the report rather
     than the INSERT: `wh_movements_qty_sign` aborts the whole batch. */
  const facing = readQuantities(5, -2);
  check('a negative facing a positive is refused, not guessed at',
    facing.kind === 'reject' && facing.skip === 'NEGATIVE_QUANTITY',
    JSON.stringify(facing));

  const both = readQuantities(-1, -1);
  check('two negatives are refused',
    both.kind === 'reject' && both.skip === 'NEGATIVE_QUANTITY',
    JSON.stringify(both));

  const twoWays = readQuantities(2, 3);
  check('a row moving stock both ways at once is refused',
    twoWays.kind === 'reject' && twoWays.skip === 'BOTH_DIRECTIONS',
    JSON.stringify(twoWays));

  const nan = readQuantities(Number.NaN, 0);
  check('an unreadable cell is refused as BAD_QUANTITY',
    nan.kind === 'reject' && nan.skip === 'BAD_QUANTITY', JSON.stringify(nan));

  check('nothing is normalised away from zero in either direction',
    readQuantities(0, 7).kind === 'ok' && readQuantities(7, 0).kind === 'ok');
}

/* ================================================== date ordering === */
/*
 * The defect this exists for: `parseSheetDate` tries `dd/LL/yyyy` first, so
 * `12/1/2026` became 12 January. The Real ledger writes dates month-first,
 * which makes it 1 December — a movement filed eleven months early, on 8,660
 * rows where nothing in the cell itself says which way round it is.
 */
section('Which way round a tab writes its slash dates');
{
  /* A field above twelve settles a date whatever the tab usually does. */
  const ev = dateOrderOf(['11/30/2026', '12/1/2026', '3/4/2026', '7/15/2026']);
  check('two rows that can only be month-first prove the tab is',
    ev.order === 'month-first' && ev.monthFirst === 2 && ev.dayFirst === 0,
    JSON.stringify(ev));

  const ev2 = dateOrderOf(['30/11/2026', '15/7/2026', '3/4/2026']);
  check('and the same evidence the other way round proves day-first',
    ev2.order === 'day-first' && ev2.dayFirst === 2 && ev2.monthFirst === 0,
    JSON.stringify(ev2));

  const ev3 = dateOrderOf(['3/4/2026', '5/6/2026']);
  check('a tab whose dates are all ambiguous is reported as unknown',
    ev3.order === 'unknown' && ev3.ambiguous === 2, JSON.stringify(ev3));

  check('an ambiguous cell follows the order the tab proved — month-first',
    isoDay('12/1/2026', 'month-first').day === '2026-12-01',
    String(isoDay('12/1/2026', 'month-first').day));
  check('…and day-first reads the very same cell as 12 January',
    isoDay('12/1/2026', 'day-first').day === '2026-01-12',
    String(isoDay('12/1/2026', 'day-first').day));
  check('under an unknown order it is reported ambiguous, not guessed',
    isoDay('12/1/2026', 'unknown').day === null
    && isoDay('12/1/2026', 'unknown').ambiguous === true);

  check('a day above twelve is read correctly whatever the order says',
    isoDay('11/30/2026', 'day-first').day === '2026-11-30'
    && isoDay('30/11/2026', 'month-first').day === '2026-11-30');
}

section('The three dash spellings the Real workbook uses');
{
  /* 29,291 ledger rows, and every Workshop and roll date. `parseSheetDate`
     reads none of them, which is why every job-order date was null. */
  check('3-Jan-2026', isoDay('3-Jan-2026').day === '2026-01-03',
    String(isoDay('3-Jan-2026').day));
  check('23-December-2025 — the month written out in full',
    isoDay('23-December-2025').day === '2025-12-23',
    String(isoDay('23-December-2025').day));
  check('15-Oct-26 — a two-digit year',
    isoDay('15-Oct-26').day === '2026-10-15', String(isoDay('15-Oct-26').day));
  check('an empty cell is no date and no complaint',
    isoDay('').day === null && isoDay('').ambiguous === false);
  check('something that is not a date at all is not invented into one',
    isoDay('#N/A ()').day === null, String(isoDay('#N/A ()').day));
}

/* ================================================ workshop status === */
section('Job-order status, as the Workshop tab writes it');
{
  check('تم التسليم للمخزن is Delivered',
    normaliseWorkshopStatus('تم التسليم للمخزن') === 'Delivered');
  check('تحت التشغيل is At workshop',
    normaliseWorkshopStatus('تحت التشغيل') === 'At workshop');
  check('منتظر للدخول في التصنيع is Waiting',
    normaliseWorkshopStatus('منتظر للدخول في التصنيع') === 'Waiting');
  check('تم التصنيع و منتظر التاج is Finishing',
    normaliseWorkshopStatus('تم التصنيع و منتظر التاج') === 'Finishing');
  check('extra spacing between the words does not hide the alias',
    normaliseWorkshopStatus('  تحت   التشغيل ') === 'At workshop');
  /* The transform parks an unknown status rather than filing it under a
     plausible one, and it can only do that if this hands it back intact. */
  check('a word nobody has mapped comes back unchanged, to be refused',
    normaliseWorkshopStatus('شيء اخر') === 'شيء اخر');
  check('a blank status is blank, not a status',
    normaliseWorkshopStatus('') === '' && normaliseWorkshopStatus(null) === '');
}

/* ------------------------------------------------------------ done --- */
console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
if (fail) {
  console.log('\nfailures:');
  for (const f of failures) console.log('  ' + f);
  process.exit(1);
}
