/**
 * The SKU prefix is a selling channel; the digits are the product.
 *
 *   npx tsx test/sku-channels.test.ts
 *
 * `WGS-210007` and `WLS-210007` are one scarf listed in two channels, not two
 * scarves. The code used to read the prefix as a product family, on the
 * stated grounds that `WGS-200012` was `Frappé` and `WLPOS-200012` was
 * `Frappe` — two spellings of one product that had drifted apart because the
 * rows were created separately. Of the 169 digit codes carried under more
 * than one prefix in production, 162 had names that disagreed; none of them
 * were different products.
 *
 * Two things follow, and this file pins both.
 *
 *   **A set expands across channels.** Seven Bamboo colours were unbookable
 *   because Shopify sold a set listed as `WGS-2000NN` while the only live
 *   scarf and inner cap wore `WLPOS-21/220NN`. The expansion looked in `WGS`,
 *   found nothing, and refused — with the stock sitting on the shelf.
 *
 *   **A SKU from an unregistered channel still resolves.** `WGSA-100053`
 *   arrives before anybody has told the Hub that Saudi Arabia exists. The
 *   digits say which product it is, so the line resolves and the new channel
 *   is reported rather than the order being stopped.
 *
 * Pure functions throughout: no database, no Nest, no Shopify.
 *
 * See `docs/SKU-SCHEME.md`.
 */
import {
  digitsOf, byDigits, bySku, componentsOf, parseSku, expandSets,
  CatalogueEntry,
} from '../src/modules/warehouse/write/set-expansion';
import {
  buildMatchSources, matchShopifyLine,
} from '../src/modules/warehouse/write/clothing-match';

let pass = 0;
const failures: string[] = [];

function check(label: string, cond: boolean, why = '') {
  if (cond) { pass++; console.log('  ok    ' + label); return; }
  failures.push(label + (why ? ' — ' + why : ''));
  console.log('  FAIL  ' + label + (why ? ' — ' + why : ''));
}

function eq(label: string, actual: unknown, expected: unknown) {
  check(label + ` (got ${JSON.stringify(actual)})`, actual === expected);
}

const item = (sku: string, name: string): CatalogueEntry => ({ sku, name });

/* ---------------------------------------------------------------- digits -- */

console.log('\nthe digits are the product, the prefix is the channel');

eq('digitsOf strips the channel', digitsOf('WGS-210007'), '210007');
eq('the same product in another channel has the same digits',
   digitsOf('WLS-210007'), '210007');
eq('clothing reads the same way', digitsOf('WLS-846054'), '846054');
eq('a non-SKU string has no digits', digitsOf('17AD10'), null);
eq('an empty SKU has no digits', digitsOf(''), null);
eq('the channel is the family', parseSku('WGSA-100053')?.family, 'WGSA');

{
  const idx = byDigits([
    item('WGS-100053', 'Alaria Modal Scarf'),
    item('WLS-100053', 'Alaria Modal'),
    item('WLPOS-220016', 'Marshamllow  Innercap- Bamboo'),
    item('17AD10', 'a legacy code with no channel'),
  ]);
  eq('both channels index under one product', idx.get('100053')?.length, 2);
  eq('a product listed once indexes once', idx.get('220016')?.length, 1);
  eq('a legacy code is not indexed by digits', idx.get('')?.length, undefined);
}

/* ------------------------------------------------------- set expansion --- */

console.log('\na set expands across channels');

/* Production's Marshmallow: the set is listed in the Global store, the only
   live scarf and inner cap are Point of Sale rows. */
const MARSHMALLOW = [
  item('WGS-200016', 'Marshmallow Bamboo Scarf Set'),
  item('WLPOS-210016', 'Marshamllow Bamboo Scarf'),
  item('WLPOS-220016', 'Marshamllow  Innercap- Bamboo'),
];

{
  const r = componentsOf(MARSHMALLOW[0], bySku(MARSHMALLOW), byDigits(MARSHMALLOW));
  check('a set finds components listed in another channel', 'parts' in r,
        'missing: ' + JSON.stringify((r as any).missing));
  if ('parts' in r) {
    eq('the scarf is the one that exists', r.parts[0].sku, 'WLPOS-210016');
    eq('and so is the inner cap', r.parts[1].sku, 'WLPOS-220016');
  }
}

{
  /* Without the index it behaves exactly as it used to: this is the bug. */
  const r = componentsOf(MARSHMALLOW[0], bySku(MARSHMALLOW));
  check('without the product index the same set is unexpandable', 'missing' in r);
  if ('missing' in r) {
    eq('and it names the SKUs it looked for', r.missing.join(','),
       'WGS-210016,WGS-220016');
  }
}

{
  /* A colour listed whole in one channel must not start crossing. */
  const COOL_MINT = [
    item('WGS-200007', 'Cool Mint Bamboo Scarf Set'),
    item('WGS-210007', 'Cool Mint Bamboo Scarf'),
    item('WGS-220007', 'Cool Mint Bamboo Inner Cap'),
    item('WLPOS-210007', 'Cool Mint Bamboo'),
    item('WLPOS-220007', 'Cool Mint Innercap- Bamboo'),
  ];
  const r = componentsOf(COOL_MINT[0], bySku(COOL_MINT), byDigits(COOL_MINT));
  check('a set listed whole still uses its own channel', 'parts' in r);
  if ('parts' in r) {
    eq('the scarf is its own channel\'s', r.parts[0].sku, 'WGS-210007');
    eq('the inner cap is its own channel\'s', r.parts[1].sku, 'WGS-220007');
  }
}

{
  /* Two live items for one product is a catalogue error, not a coin toss. */
  const CLASH = [
    item('WGS-200016', 'Marshmallow Bamboo Scarf Set'),
    item('WLPOS-210016', 'Marshamllow Bamboo Scarf'),
    item('WLS-210016', 'Marshmallow Bamboo Scarf'),
    item('WLPOS-220016', 'Marshamllow  Innercap- Bamboo'),
  ];
  const r = componentsOf(CLASH[0], bySku(CLASH), byDigits(CLASH));
  check('two live items for one product refuses rather than picks', 'missing' in r);
  if ('missing' in r) {
    check('and says which product code clashed',
          r.missing.some((m) => m.includes('210016') && m.includes('2 live items')),
          JSON.stringify(r.missing));
  }
}

{
  /* A component that genuinely does not exist is still reported. */
  const LONELY = [item('WGS-200099', 'Nobody Bamboo Scarf Set')];
  const r = componentsOf(LONELY[0], bySku(LONELY), byDigits(LONELY));
  check('a set with no components anywhere is still refused', 'missing' in r);
  if ('missing' in r) {
    eq('naming both missing SKUs', r.missing.join(','), 'WGS-210099,WGS-220099');
  }
}

{
  /* End to end through expandSets, which is what the order screen calls. */
  const out = expandSets(
    [{ title: 'Marshmallow Bamboo Scarf Set', quantity: 2, resolved: MARSHMALLOW[0] }],
    bySku(MARSHMALLOW), byDigits(MARSHMALLOW));
  eq('the set becomes two lines', out.lines.length, 2);
  eq('nothing is left unresolved', out.unresolved.length, 0);
  eq('quantities scale with the set', out.lines[0].quantity, 2);
  eq('each line says which set it came from',
     out.lines[0].fromSet, 'Marshmallow Bamboo Scarf Set');
  check('both components are known', out.lines.every((l) => l.known));
}

/* ------------------------------------------------- unregistered channel -- */

console.log('\na SKU from a channel the Hub does not know still resolves');

const CATALOGUE = [
  { sku: 'WGS-100053', code: '', name: 'Alaria Modal Scarf' },
  { sku: 'WLS-110001', code: '', name: 'Black Plain Modal' },
  { sku: 'WGS-210007', code: '', name: 'Cool Mint Bamboo Scarf' },
];

{
  const src = buildMatchSources(CATALOGUE);

  const r = matchShopifyLine({ sku: 'WGSA-100053', title: 'anything at all' }, src);
  eq('an unregistered channel resolves on the digits', r.item?.sku, 'WGS-100053');
  eq('and says how', r.how, 'channel');
  eq('and reports the channel nobody has registered', r.unknownChannel, 'WGSA');

  const own = matchShopifyLine({ sku: 'WGS-100053', title: 'x' }, src);
  eq('an exact SKU still answers first', own.how, 'sku');
  eq('and a known channel is not reported',
     own.unknownChannel, undefined);

  const other = matchShopifyLine({ sku: 'WLS-100053', title: 'x' }, src);
  eq('a sibling channel the catalogue uses resolves on digits too',
     other.item?.sku, 'WGS-100053');
  eq('and is not reported as unknown, because WLS is in use',
     other.unknownChannel, undefined);

  const clothing = matchShopifyLine({ sku: 'WGSA-110001', title: 'x' }, src);
  eq('the same holds for any block', clothing.item?.sku, 'WLS-110001');

  const nonsense = matchShopifyLine({ sku: 'WGSA-999999', title: 'Cool Mint Bamboo Scarf' }, src);
  eq('an unknown product does not resolve on its channel', nonsense.how, 'prefix');
  eq('but the new channel is still reported', nonsense.unknownChannel, 'WGSA');

  const noSku = matchShopifyLine({ sku: '', title: 'Alaria Modal Scarf' }, src);
  eq('a line with no SKU still matches by name', noSku.how, 'name');
  eq('and reports no channel', noSku.unknownChannel, undefined);
}

{
  /* A confirmed alias outranks the digit inference: somebody decided it. */
  const src = buildMatchSources(CATALOGUE, [
    { sku: 'WGSA-100053', name: 'Cool Mint Bamboo Scarf' },
  ]);
  const r = matchShopifyLine({ sku: 'WGSA-100053', title: 'x' }, src);
  eq('a confirmed alias beats the digits', r.how, 'alias');
  eq('and points where somebody said', r.item?.sku, 'WGS-210007');
}

/* ------------------------------------------------------------------------ */

console.log(`\n${pass + failures.length} assertions: ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nfailures:');
  for (const f of failures) console.log('  ' + f);
}
process.exit(failures.length ? 1 : 0);
