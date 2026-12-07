/**
 * The roll catalogue picker reads the roll's name, not its group.
 *
 *   npx tsx test/warehouse-rolls-catalogue.test.ts
 *
 * No database and no network: the service is handed a stub sheet, because
 * what is being tested is which column it reads and that is answerable
 * without either.
 *
 * ## Why this test exists
 *
 * `catalogue()` read column B. In the live workbook the columns are `SKU
 * Code`, `SKU Group`, `Roll SKU` — so every entry came back named for its
 * family, and the picker offered 156 rolls with four names between them.
 * Somebody receiving fabric could not tell one "Printed Cotton" from
 * another.
 *
 * It was checked against the register before it was changed, and these
 * fixtures carry the shape of that evidence: of the register rows holding
 * both a code and a name, 458 matched column C exactly and none matched
 * column B.
 */
import { WarehouseRollsService } from '../src/modules/warehouse/rolls.service';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const eq = (name: string, a: any, b: any) =>
  check(name, JSON.stringify(a) === JSON.stringify(b),
    `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const section = (t: string) => console.log(`\n${t}`);

/** A sheet that returns exactly what it is told to, for the named tab only. */
function stubSheet(tabs: Record<string, any[][]>) {
  return {
    read: async (tab: string) => {
      if (!(tab in tabs)) throw new Error(`no such tab: ${tab}`);
      return tabs[tab];
    },
  } as any;
}

const service = (tabs: Record<string, any[][]>) =>
  new WarehouseRollsService(stubSheet(tabs), {} as any, {} as any, {} as any, {} as any);

/* The live workbook's header, verbatim — including the repeat further along
   the row, which is why the column is found with `findIndex` and not with a
   last-match search. */
const LIVE_HEADER = ['SKU Code', 'SKU Group', 'Roll SKU', 'Stock By Metter',
  'SKU Group', 'Roll SKU'];

async function main() {
  await section('The name comes from Roll SKU, not from SKU Group');
  {
    const svc = service({
      'Rolls Summury': [
        LIVE_HEADER,
        ['34AB01', 'Printed Cotton', 'Emerald Queen Roll', '102.5'],
        ['35AB01', 'Printed Cotton', 'Pastel Queen Roll', '200'],
        ['17AC10', 'Plain Bamboo', 'Black Plain Bamboo Roll', '0'],
      ],
    });
    const out = await svc.catalogue();

    eq('every entry is returned', out.length, 3);
    /* Sorted by name, so Black comes first. */
    eq('named for the roll', out.map((r) => r.name),
      ['Black Plain Bamboo Roll', 'Emerald Queen Roll', 'Pastel Queen Roll']);
    eq('with its own code', out.map((r) => r.code),
      ['17AC10', '34AB01', '35AB01']);

    /* The bug, stated as the thing that must not come back: four names for a
       whole catalogue is a picker nobody can choose from. */
    const names = new Set(out.map((r) => r.name));
    check('no two rolls share a name', names.size === out.length,
      `${names.size} names for ${out.length} rolls`);
    check('no entry is named for its group',
      !out.some((r) => ['Printed Cotton', 'Plain Bamboo', 'Innercap Bamboo', 'RTW']
        .includes(r.name)));
  }

  await section('The column is found by header, so an inserted column cannot move it');
  {
    /* Somebody adds a column in front. Positions all shift by one; the
       headers do not. */
    const svc = service({
      'Rolls Summury': [
        ['Added', 'SKU Code', 'SKU Group', 'Roll SKU', 'Stock By Metter'],
        ['x', '34AB01', 'Printed Cotton', 'Emerald Queen Roll', '102.5'],
      ],
    });
    const out = await svc.catalogue();
    eq('the code still comes back', out[0]?.code, '34AB01');
    eq('and so does the name', out[0]?.name, 'Emerald Queen Roll');
  }

  await section('Headers renamed: it falls back to the documented positions');
  {
    const svc = service({
      'Rolls Summury': [
        ['a', 'b', 'c', 'd'],
        ['34AB01', 'Printed Cotton', 'Emerald Queen Roll', '102.5'],
      ],
    });
    const out = await svc.catalogue();
    /* A and C, which is what the tab has always used. Guessing is all that is
       left here, and guessing the position the data actually uses beats
       returning nothing. */
    eq('code from A', out[0]?.code, '34AB01');
    eq('name from C', out[0]?.name, 'Emerald Queen Roll');
  }

  await section('The misspelled tab and the correct one are both accepted');
  {
    const svc = service({
      'Rolls Summary': [LIVE_HEADER, ['34AB01', 'Printed Cotton', 'Emerald Queen Roll']],
    });
    const out = await svc.catalogue();
    eq('read from the correctly spelled tab', out[0]?.name, 'Emerald Queen Roll');
  }

  await section('Rows that are not entries are skipped');
  {
    const svc = service({
      'Rolls Summury': [
        LIVE_HEADER,
        ['34AB01', 'Printed Cotton', 'Emerald Queen Roll'],
        ['', 'Printed Cotton', 'No Code Roll'],          // half-typed
        ['99XX99', 'Printed Cotton', ''],                // no name
        ['34ab01', 'Printed Cotton', 'Emerald Queen Roll (again)'], // same code
      ],
    });
    const out = await svc.catalogue();
    eq('only the complete, first-seen entry survives', out.length, 1);
    eq('and it is the first spelling of the code', out[0].code, '34AB01');
  }

  await section('An unreadable catalogue blocks receiving rather than failing the screen');
  {
    const svc = service({});   /* every read throws */
    const out = await svc.catalogue();
    eq('an empty list, not an exception', out, []);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
