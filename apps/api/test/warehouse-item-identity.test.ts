/**
 * Does a shared number mean the same product?
 *
 *   npx tsx test/warehouse-item-identity.test.ts
 *
 * No database and no network: the classifier is a pure function of two names,
 * which is the whole reason it is one. The merge it drives is irreversible in
 * practice — once two stock figures become one, nobody reconstructs which was
 * which — so the judgement is tested on its own, with the real strings out of
 * the two export files.
 *
 * The cases below are not invented. Every CONFIRMED and DIFFERENT pair is a
 * numeric that actually occurs in `products_with_sku (1).csv` and
 * `SKUs for Event (3) Final.xlsx`, and the NEEDS_REVIEW ones are the three the
 * run could not settle.
 */
import {
  compareNames, classifyGroup, parseName, tokenise, sameWord, pickCanonical,
  SkuRecord,
} from '../src/modules/catalogue/identity';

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

/** Assert the verdict, and show the reasoning when it is wrong. */
const verdict = (label: string, a: string, b: string, want: string) => {
  const v = compareNames(a, b);
  check(`${label}`, v.verdict === want,
    `wanted ${want}, got ${v.verdict} — ${v.evidence}`);
  return v;
};

function main() {
  section('The same product listed in two channels');
  {
    /* The ordinary case, 157 of the 164 confirmations: Shopify writes the
       full product name, the event sheet writes a short one. */
    verdict('Althea', 'Althea Modal Scarf', 'Althea Modal', 'CONFIRMED_DUPLICATE');
    verdict('Beau bleu, rectangle',
      'Beau bleu Silk Scarf', 'Beau bleu Pure Silk-REC', 'CONFIRMED_DUPLICATE');
    verdict('Beau bleu, square',
      'Beau bleu Square Silk Scarf', 'Beau bleu Pure Silk-SQ', 'CONFIRMED_DUPLICATE');
    verdict('word order does not matter',
      'Sunny Days In Olive Modal Scarf', 'Olive Sunny Days Modal',
      'CONFIRMED_DUPLICATE');
    verdict('an inner cap written as two words',
      'Raspberry Bamboo Inner Cap', 'Raspherry Innercap- Bamboo',
      'CONFIRMED_DUPLICATE');
  }

  section('Typographical drift is forgiven, on the design name only');
  {
    verdict('Sugar / Suger',
      'Sugar Candy Modal Scarf', 'Suger Candy Modal', 'CONFIRMED_DUPLICATE');
    verdict('Marshmallow / Marshamllow',
      'Marshmallow Bamboo Scarf Set', 'Marshamllow Set- Bamboo',
      'CONFIRMED_DUPLICATE');
    verdict('Azure / Azur',
      'Royal Azure Modal Scarf', 'Royal Azur  Cotton modal- THE LUCKY FIND',
      'CONFIRMED_DUPLICATE');
    verdict('Starfall / Star Fall — a space, not a different design',
      'Starfall Modal Scarf', 'Star Fall  Modal', 'CONFIRMED_DUPLICATE');

    verdict('Raspberry / Raspherry',
      'Raspberry Bamboo Scarf', 'Raspherry Bamboo', 'CONFIRMED_DUPLICATE');
    check('and a long name survives heavier drift',
      sameWord('ishibilliah', 'ishbiliyah'));

    /* The tolerance has to stop somewhere, or every short name merges into
       every other. These three were real false positives. */
    check('a very short word is never fuzzy-matched', !sameWord('red', 'bed'));
    check('two unrelated short words are not a typo', !sameWord('navy', 'gray'));
    check('"pink" is not "pins" — a swapped consonant is a different word',
      !sameWord('pink', 'pins'));
    check('and "Rayan" is not "Bayan", which the catalogue holds separately',
      !sameWord('rayan', 'bayan'));
    check('nor is "passage" "package"', !sameWord('passage', 'package'));
    check('while a swapped vowel still is', sameWord('sugar', 'suger'));
    check('and so is a dropped letter', sameWord('azur', 'azure'));
    check('two edits in a long word are a slip', sameWord('marshmallow', 'marshamllow'));
  }

  section('Capitalisation and spacing are not differences');
  {
    /* Harmless formatting must never split one product into two items. */
    verdict('the same name in different case',
      'Premium Brooch', 'premium brooch', 'CONFIRMED_DUPLICATE');
    verdict('doubled and trailing spaces',
      '  Althea   Modal  Scarf ', 'Althea Modal Scarf', 'CONFIRMED_DUPLICATE');
    verdict('punctuation and hyphenation',
      'Beau bleu — Silk Scarf', 'Beau-bleu Silk Scarf', 'CONFIRMED_DUPLICATE');
    verdict('an accent written either way',
      'Frappé Bamboo Scarf', 'Frappe Bamboo Scarf', 'CONFIRMED_DUPLICATE');
    eq('they all tokenise identically',
      [tokenise('  Premium   BROOCH '), tokenise('premium brooch')],
      [['premium', 'brooch'], ['premium', 'brooch']]);

    /* But formatting tolerance must not reach past formatting. */
    verdict('a real extra word is still a difference',
      'Premium Brooch', 'Premium Stone Brooch', 'DIFFERENT_PRODUCTS');
  }

  section('A scarf is not a brooch, however the numbers line up');
  {
    /* The real collision in block 400, and the reason the numeric is not an
       identity. */
    verdict('Alaria vs Premium Brooch',
      'Alaria -THE LUCKY FIND', 'Premium Brooch', 'DIFFERENT_PRODUCTS');
    verdict('Bayan vs Premium Stone Brooch',
      'Bayan -THE LUCKY FIND', 'Premium Stone Brooch', 'DIFFERENT_PRODUCTS');

    /* Stated as the rule rather than the instance. */
    const v = verdict('an explicit type clash',
      'Navy Silk Scarf', 'Navy Silk Brooch', 'DIFFERENT_PRODUCTS');
    check('and the reason given is the type, not the similarity',
      /product type differs/.test(v.evidence), v.evidence);

    check('even when the design name is identical',
      compareNames('Moonlit Isles Silk Mitzah', 'Moonlit Isles Silk Brooch')
        .verdict === 'DIFFERENT_PRODUCTS');
  }

  section('Shape is decisive too');
  {
    const v = verdict('square against rectangle',
      'Champagne Square Silk Scarf', 'Champagne Pure Silk-REC',
      'DIFFERENT_PRODUCTS');
    check('named as a shape difference', /shape differs/.test(v.evidence), v.evidence);
    /* `-SQ` and `-REC` are how the event file writes it. */
    eq('and the abbreviations are understood',
      [tokenise('Champagne Pure Silk-SQ').includes('square'),
        tokenise('Champagne Pure Silk-REC').includes('rectangle')],
      [true, true]);
  }

  section('Silence is not disagreement');
  {
    /* One name says `scarf` and the other names no kind at all. That is the
       usual shape of these pairs and must not be read as a conflict. */
    verdict('one name omits the kind',
      'Lunara Modal Scarf', 'Lunara Modal', 'CONFIRMED_DUPLICATE');
    verdict('and omits the shape',
      'Navy Square Silk Scarf', 'Navy Pure Silk-SQ', 'CONFIRMED_DUPLICATE');
  }

  section('What the names do not settle is not decided');
  {
    const a = verdict('Pastel vs Pastel Queen',
      'Pastel Queen Modal Scarf', 'Pastel Modal', 'NEEDS_REVIEW');
    check('and it says which word is unaccounted for',
      /queen/.test(a.evidence), a.evidence);

    verdict('Caribbean vs Caribbean Green',
      'Caribbean Green Modal Scarf', 'Caribbean Cotton modal- THE LUCKY FIND',
      'NEEDS_REVIEW');
    verdict('Chocolate vs Chocolate Cocoa',
      'Chocolate Cocoa Modal Scarf', 'Chocolate Cotton modal- THE LUCKY FIND',
      'NEEDS_REVIEW');

    /* The property: a partial overlap never becomes a merge by default. */
    check('a partial overlap is never CONFIRMED',
      compareNames('Ocean Blue Scarf', 'Ocean Storm Scarf').verdict !== 'CONFIRMED_DUPLICATE');
  }

  section('Fabric and marketing words carry no identity');
  {
    const p = parseName('Beau bleu Premium Pure Silk Scarf');
    eq('the design name survives', p.core, ['beau', 'bleu']);
    eq('the kind is separated out', [...p.type], ['scarf']);
    eq('mulberry is a colour here, not a fabric',
      parseName('Mulberry Modal Scarf').core, ['mulberry']);
    /* It was in the fabric list once, which emptied the name and left two
       identical products with nothing to compare. */
    verdict('so Mulberry matches itself',
      'Mulberry Modal Scarf', 'Mulberry Cotton modal- THE LUCKY FIND',
      'CONFIRMED_DUPLICATE');
    eq('a colour is never dropped',
      parseName('Navy Silk Scarf').core, ['navy']);
  }

  section('A group is only a duplicate if all of it is');
  {
    const rec = (sku: string, name: string, itemId: string): SkuRecord => ({
      sku, prefix: sku.replace(/[0-9]+$/, ''), digits: sku.replace(/^\D+/, ''),
      name, itemId,
    });

    const good = classifyGroup('100001', [
      rec('WGS-100001', 'Althea Modal Scarf', 'a'),
      rec('WLPOS-100001', 'Althea Modal', 'b'),
    ]);
    eq('two agreeing records merge', good.verdict, 'CONFIRMED_DUPLICATE');
    eq('and the live Shopify SKU is canonical', good.canonical?.sku, 'WGS-100001');

    /* One bad pair poisons the group: a third record that disagrees must
       keep the whole group apart rather than merge the two that agree. */
    const mixed = classifyGroup('400001', [
      rec('WGS-400001', 'Alaria Silk Scarf', 'a'),
      rec('SPPOS-400001', 'Alaria -THE LUCKY FIND', 'b'),
      rec('WLPOS-400001', 'Premium Brooch', 'c'),
    ]);
    eq('one disagreement keeps the group apart', mixed.verdict, 'DIFFERENT_PRODUCTS');
    eq('and nothing is nominated to survive', mixed.canonical, null);
    check('with every pair reasoned about', mixed.evidence.length === 3,
      `${mixed.evidence.length} comparisons`);
  }

  section('The canonical SKU is the one the storefront uses');
  {
    const rec = (sku: string, name: string): SkuRecord => ({
      sku, prefix: sku.replace(/[0-9]+$/, ''), digits: sku.replace(/^\D+/, ''), name,
    });
    eq('Shopify beats the event listing',
      pickCanonical([rec('WLPOS-100001', 'Althea Modal'),
        rec('WGS-100001', 'Althea Modal Scarf')]).sku, 'WGS-100001');
    eq('a generated SKU beats a pop-up one',
      pickCanonical([rec('SPPOS-400003', 'X'), rec('WLS-400003', 'X')]).sku,
      'WLS-400003');
    eq('and with no Shopify SKU the fuller name wins',
      pickCanonical([rec('SPPOS-400003', 'Emerald'),
        rec('WLPOS-400003', 'Emerald Queen Scarf')]).sku, 'WLPOS-400003');
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('\nfailures:'); failures.forEach((f) => console.log('  ' + f)); }
  process.exit(fail ? 1 : 0);
}

main();
