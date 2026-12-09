/**
 * Taking a Shopify set apart into the two things the warehouse holds.
 *
 *   npx tsx test/warehouse-set-expansion.test.ts
 *
 * No database: `expandSets` is pure, and every item below is a real row from
 * the production catalogue, copied exactly — the double space in
 * `Apple Green  Innercap- Bamboo`, the `Marshamllow` and `Raspherry`
 * spellings, the `Frappé`/`Frappe` split across two families. Inventing
 * tidier names would test a catalogue nobody has.
 *
 * What it has to get right, in the order it matters:
 *
 *   · a set becomes its scarf and its inner cap, with the catalogue's own
 *     names and the set's quantity on each
 *   · nothing that is not a 200-block SKU is touched, however it is named —
 *     `Hijab Magnet Set`, `Apple Green Bamboo Set-THE LUCKY FIND`
 *   · `WGS` and `WLPOS` never cross, even where the colour is the same
 *   · a set with no components is reported and left unpostable, never
 *     guessed at and never silently dropped
 */
import {
  CatalogueEntry, bySku, componentsOf, expandSets, isSetSku, parseSku,
  resolveShopifyLine,
} from '../src/modules/warehouse/write/set-expansion';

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

/** Real rows, as `cat_items` holds them. */
const CATALOGUE: CatalogueEntry[] = [
  /* A complete WGS set. */
  { sku: 'WGS-200007', name: 'Cool Mint Bamboo Scarf Set' },
  { sku: 'WGS-210007', name: 'Cool Mint Bamboo Scarf' },
  { sku: 'WGS-220007', name: 'Cool Mint Bamboo Inner Cap' },
  /* Another, so a two-set order can be checked. */
  { sku: 'WGS-200003', name: 'Black Bamboo Scarf Set' },
  { sku: 'WGS-210003', name: 'Black Bamboo Scarf' },
  { sku: 'WGS-220003', name: 'Black Bamboo Inner Cap' },
  /* One of the seven with no components at all. */
  { sku: 'WGS-200004', name: 'Butter Yellow Bamboo Scarf Set' },
  /* And one missing only its inner cap, to prove partial is still refused. */
  { sku: 'WGS-200015', name: 'Indigo Blue Bamboo Scarf Set' },
  { sku: 'WGS-210015', name: 'Indigo Blue Bamboo Scarf' },

  /* The other family, with the catalogue's own spacing and spelling. */
  { sku: 'WLPOS-200001', name: 'Apple Green Set- Bamboo' },
  { sku: 'WLPOS-210001', name: 'Apple Green Bamboo' },
  { sku: 'WLPOS-220001', name: 'Apple Green  Innercap- Bamboo' },
  /* The colour that exists in both families, spelled differently in each. */
  { sku: 'WGS-200012', name: 'Frappé Bamboo Scarf Set' },
  { sku: 'WGS-210012', name: 'Frappé Bamboo Scarf' },
  { sku: 'WGS-220012', name: 'Frappé Bamboo Inner Cap' },
  { sku: 'WLPOS-200012', name: 'Frappe Set- Bamboo' },
  { sku: 'WLPOS-210012', name: 'Frappe Bamboo' },
  { sku: 'WLPOS-220012', name: 'Frappe Bamboo  Innercap- Bamboo' },

  /* Named a set, and not one. A campaign bundle, stocked as itself. */
  { sku: 'SPPOS-400013', name: 'Apple Green Bamboo Set-THE LUCKY FIND' },
  /* Plain items. */
  { sku: 'WGS-100053', name: 'Dusty Blush Square Silk' },
  /*
   * The nearest thing the catalogue has to `Hijab Magnet Set`, which is the
   * point: it has no item by that name, and these four do not share a
   * leading word with it. Checked against production — the catalogue holds
   * `Black Hijab Pins Magnetic` and its three siblings and nothing called
   * `Hijab Magnet`, so the Shopify title resolves to nothing at all.
   */
  { sku: 'WLS-400022', name: 'Black Hijab Pins Magnetic' },
  { sku: 'WLS-400023', name: 'Gold Hijab Pins Magnetic' },
  { sku: 'WLS-400024', name: 'Rose Gold Pins Magnetic' },
  { sku: 'WLS-400025', name: 'Silver Hijab Pins Magnetic' },
];

const CAT = bySku(CATALOGUE);
const item = (sku: string): CatalogueEntry =>
  CATALOGUE.find((i) => i.sku === sku)!;

const line = (title: string, quantity: number, sku?: string) => ({
  title, quantity, resolved: sku ? item(sku) : null,
});

/**
 * The colour-prefix matcher, standing in for the one in `orders.service`.
 *
 * It does what that one does and refuses for the same reason: the leading
 * one or two words, and no answer at all where more than one item shares
 * them. It is a stub so this suite can test the *precedence* — which of the
 * two attempts wins, and when the second one runs — without a catalogue
 * read. Its own behaviour is exercised against the real thing by
 * `warehouse-name-resolution.test.ts`.
 */
const nameMatches: string[] = [];
function byName(title: string): CatalogueEntry | null {
  nameMatches.push(title);
  const words = title.trim().toLowerCase().replace(/\s+/g, ' ').split(' ');
  if (words.length < 2) return null;
  for (const n of [2, 1]) {
    const prefix = words.slice(0, n).join(' ');
    const hits = CATALOGUE.filter((i) =>
      i.name.toLowerCase().replace(/\s+/g, ' ').startsWith(`${prefix} `));
    if (hits.length === 1) return hits[0];
  }
  return null;
}

function main() {
  /* ================================================================== */
  section('Resolving a Shopify line: the SKU first, then the name');
  {
    /* 1. A valid exact SKU match. */
    nameMatches.length = 0;
    const exact = resolveShopifyLine(
      { sku: 'WGS-210007', title: 'Cool Mint Bamboo Scarf' }, CAT, byName);
    eq('an exact SKU resolves to that item', exact?.sku, 'WGS-210007');
    eq('and the name matcher is never consulted', nameMatches, []);

    /* Case and space are normalised; nothing else is. */
    eq('a lowercase, padded SKU is the same SKU',
      resolveShopifyLine({ sku: '  wgs-210007 ', title: 'anything at all' },
        CAT, byName)?.sku,
      'WGS-210007');

    /* 2. An unknown SKU falls back to the matching that has always run. */
    nameMatches.length = 0;
    const fallback = resolveShopifyLine(
      { sku: 'NOT-A-SKU-999', title: 'Dusty Blush Square Silk' }, CAT, byName);
    eq('an unknown SKU falls through to the name match',
      fallback?.sku, 'WGS-100053');
    eq('and the name matcher did run', nameMatches, ['Dusty Blush Square Silk']);

    nameMatches.length = 0;
    eq('so does a line with no SKU at all',
      resolveShopifyLine({ title: 'Dusty Blush Square Silk' }, CAT, byName)?.sku,
      'WGS-100053');
    eq('and so does an empty one',
      resolveShopifyLine({ sku: '   ', title: 'Dusty Blush Square Silk' },
        CAT, byName)?.sku,
      'WGS-100053');

    /* And a line that neither step can place stays unresolved rather than
       being guessed at. */
    eq('a line neither step can place resolves to nothing',
      resolveShopifyLine({ sku: 'NOPE-1', title: 'Hijab Magnet Set' },
        CAT, byName),
      null);
  }

  section('A SKU belonging to a different product cannot be reached');
  {
    /*
     * The thing this precedence must not do: resolve to something the SKU
     * does not name. It is an exact lookup, so the only way to a wrong
     * answer is two products sharing one SKU — a catalogue error, not a
     * matching one.
     */
    const seen = new Map<string, string>();
    for (const i of CATALOGUE) {
      if (!i.sku) continue;
      check(`${i.sku} names one item only`, !seen.has(i.sku),
        `also ${seen.get(i.sku)}`);
      seen.set(i.sku, i.name);
    }

    /* A SKU from the other family resolves to the other family's item, and
       emphatically not to the same colour in this one. */
    const other = resolveShopifyLine(
      { sku: 'WLPOS-210012', title: 'Frappé Bamboo Scarf' }, CAT, byName);
    eq('a WLPOS SKU resolves to the WLPOS item', other?.name, 'Frappe Bamboo');
    check('not to the WGS item its title names',
      other?.sku !== 'WGS-210012');

    /* A SKU that is well-formed, in a real family, and simply not stocked. */
    nameMatches.length = 0;
    eq('a well-formed SKU for an item nobody has falls through to the name',
      resolveShopifyLine({ sku: 'WGS-210999', title: 'Dusty Blush Square Silk' },
        CAT, byName)?.sku,
      'WGS-100053');
    eq('having tried the name', nameMatches.length, 1);
  }

  section('The two trap products, through the whole path');
  {
    /*
     * End to end: resolve, then expand. Both of these are named as sets and
     * neither may be taken apart.
     */
    const hijab = resolveShopifyLine(
      { sku: 'MAGNET-01', title: 'Hijab Magnet Set' }, CAT, byName);
    eq('Hijab Magnet Set resolves to nothing — no SKU, no name', hijab, null);

    const lucky = resolveShopifyLine(
      { sku: 'SPPOS-400013', title: 'Apple Green Bamboo Set-THE LUCKY FIND' },
      CAT, byName);
    eq('the campaign bundle resolves to itself', lucky?.sku, 'SPPOS-400013');
    check('and is not a set', !isSetSku(lucky!.sku));

    const { lines, unresolved } = expandSets([
      { title: 'Hijab Magnet Set', quantity: 2, resolved: hijab },
      { title: 'Apple Green Bamboo Set-THE LUCKY FIND', quantity: 1, resolved: lucky },
    ], CAT);
    eq('neither is expanded', unresolved, []);
    eq('and both arrive as themselves, the unknown one marked unknown',
      lines.map((l) => [l.item, l.quantity, l.known]),
      [['Hijab Magnet Set', 2, false],
        ['Apple Green Bamboo Set-THE LUCKY FIND', 1, true]]);
  }

  section('A set resolved by SKU is expanded; a normal product is not');
  {
    const set = resolveShopifyLine(
      { sku: 'WGS-200007', title: 'Cool Mint Bamboo Set' }, CAT, byName);
    const plain = resolveShopifyLine(
      { sku: 'WGS-100053', title: 'Dusty Blush Square Silk' }, CAT, byName);

    const { lines } = expandSets([
      { title: 'Cool Mint Bamboo Set', quantity: 2, resolved: set },
      { title: 'Dusty Blush Square Silk', quantity: 1, resolved: plain },
    ], CAT);

    eq('the set becomes two lines and the plain item stays one',
      lines.map((l) => [l.item, l.quantity]),
      [['Cool Mint Bamboo Scarf', 2], ['Cool Mint Bamboo Inner Cap', 2],
        ['Dusty Blush Square Silk', 1]]);
    eq('and only the set\'s lines say where they came from',
      lines.map((l) => l.fromSet ?? null),
      ['Cool Mint Bamboo Scarf Set', 'Cool Mint Bamboo Scarf Set', null]);
  }

  /* ------------------------------------------------------------------ */
  section('The SKU block, read');
  {
    eq('a structured SKU splits into family, block and colour',
      parseSku('WGS-200007'), { family: 'WGS', block: '200', tail: '007' });
    eq('the longer family too',
      parseSku('WLPOS-220025'), { family: 'WLPOS', block: '220', tail: '025' });
    eq('a SKU with no structure is not one', parseSku('141AL12'), null);
    eq('nor is an empty one', parseSku(''), null);
    eq('nor is one of the wrong length', parseSku('WGS-20007'), null);

    check('200 is the set block', isSetSku('WGS-200007'));
    check('210 is not', !isSetSku('WGS-210007'));
    check('220 is not', !isSetSku('WGS-220007'));
    check('400 is not, whatever the item is called',
      !isSetSku('SPPOS-400013'));
    check('and neither is nothing', !isSetSku(''));
  }

  /* ------------------------------------------------------------------ */
  section('A set resolves to its two components');
  {
    const found = componentsOf(item('WGS-200007'), CAT);
    check('both are found', 'parts' in found);
    if ('parts' in found) {
      eq('the scarf and the inner cap, in that order',
        found.parts.map((p) => p.sku), ['WGS-210007', 'WGS-220007']);
    }

    const partial = componentsOf(item('WGS-200015'), CAT);
    check('a set missing only its inner cap resolves to neither',
      'missing' in partial);
    if ('missing' in partial) {
      eq('and names the one that is missing',
        partial.missing, ['WGS-220015']);
    }

    const none = componentsOf(item('WGS-200004'), CAT);
    eq('a set missing both names both',
      'missing' in none ? none.missing : null,
      ['WGS-210004', 'WGS-220004']);
  }

  /* ------------------------------------------------------------------ */
  section('One set becomes two lines, with the catalogue names');
  {
    const { lines, unresolved } = expandSets(
      [line('Cool Mint Bamboo Set', 1, 'WGS-200007')], CAT);
    eq('nothing is unresolved', unresolved, []);
    eq('two lines, named as the catalogue names them',
      lines.map((l) => l.item),
      ['Cool Mint Bamboo Scarf', 'Cool Mint Bamboo Inner Cap']);
    eq('one of each', lines.map((l) => l.quantity), [1, 1]);
    check('both are postable', lines.every((l) => l.known && !l.problem));
    eq('and both say where they came from',
      lines.map((l) => l.fromSet),
      ['Cool Mint Bamboo Scarf Set', 'Cool Mint Bamboo Scarf Set']);
  }

  section('Quantities scale one for one');
  {
    const { lines } = expandSets(
      [line('Cool Mint Bamboo Set', 3, 'WGS-200007')], CAT);
    eq('three sets are three scarves and three inner caps',
      lines.map((l) => [l.item, l.quantity]),
      [['Cool Mint Bamboo Scarf', 3], ['Cool Mint Bamboo Inner Cap', 3]]);
  }

  section('What collides is merged, because the stock check is per item');
  {
    /* The case that would otherwise pass two checks and fail one shelf:
       a set and the same colour's scarf bought separately. */
    const { lines } = expandSets([
      line('Cool Mint Bamboo Set', 2, 'WGS-200007'),
      line('Cool Mint Bamboo Scarf', 1, 'WGS-210007'),
    ], CAT);
    eq('one line per item, quantities added',
      lines.map((l) => [l.item, l.quantity]),
      [['Cool Mint Bamboo Scarf', 3], ['Cool Mint Bamboo Inner Cap', 2]]);

    const two = expandSets([
      line('Cool Mint Bamboo Set', 1, 'WGS-200007'),
      line('Cool Mint Bamboo Set', 1, 'WGS-200007'),
    ], CAT).lines;
    eq('and two Shopify lines of the same set make one of each, times two',
      two.map((l) => [l.item, l.quantity]),
      [['Cool Mint Bamboo Scarf', 2], ['Cool Mint Bamboo Inner Cap', 2]]);
  }

  /* ------------------------------------------------------------------ */
  section('Nothing outside the 200 block is touched');
  {
    const { lines, unresolved } = expandSets([
      /* In the catalogue, named a set, and a bundle rather than one. */
      line('Apple Green Bamboo Set-THE LUCKY FIND', 1, 'SPPOS-400013'),
      /* Not in the catalogue at all: the trap the word "Set" would spring. */
      line('Hijab Magnet Set', 2),
      /* An ordinary item. */
      line('Dusty Blush Square Silk', 1, 'WGS-100053'),
      /* A component bought on its own. */
      line('Cool Mint Bamboo Scarf', 1, 'WGS-210007'),
    ], CAT);

    eq('no set was found to expand', unresolved, []);
    eq('every line is left as it was',
      lines.map((l) => [l.item, l.quantity, l.known]),
      [['Apple Green Bamboo Set-THE LUCKY FIND', 1, true],
        ['Hijab Magnet Set', 2, false],
        ['Dusty Blush Square Silk', 1, true],
        ['Cool Mint Bamboo Scarf', 1, true]]);
    check('and none claims to come from a set',
      lines.every((l) => l.fromSet === undefined));
  }

  section('The families never cross');
  {
    const wgs = expandSets(
      [line('Frappé Bamboo Set', 1, 'WGS-200012')], CAT).lines;
    eq('a WGS set gives WGS components',
      wgs.map((l) => l.item),
      ['Frappé Bamboo Scarf', 'Frappé Bamboo Inner Cap']);

    const wlpos = expandSets(
      [line('Frappe Set- Bamboo', 1, 'WLPOS-200012')], CAT).lines;
    eq('and a WLPOS set of the same colour gives WLPOS ones',
      wlpos.map((l) => l.item),
      ['Frappe Bamboo', 'Frappe Bamboo  Innercap- Bamboo']);
  }

  section("The catalogue's own spelling survives");
  {
    const { lines } = expandSets(
      [line('Apple Green Set- Bamboo', 1, 'WLPOS-200001')], CAT);
    eq('double space and all',
      lines.map((l) => l.item),
      ['Apple Green Bamboo', 'Apple Green  Innercap- Bamboo']);
  }

  /* ------------------------------------------------------------------ */
  section('A set with no components is reported, not guessed');
  {
    const { lines, unresolved } = expandSets(
      [line('Butter Yellow Bamboo Set', 2, 'WGS-200004')], CAT);

    eq('the set is named, with what is missing',
      unresolved,
      [{
        set: 'Butter Yellow Bamboo Scarf Set',
        sku: 'WGS-200004',
        missing: ['WGS-210004', 'WGS-220004'],
      }]);

    eq('the line is left on the order, not dropped', lines.length, 1);
    eq('as the set, with its quantity',
      [lines[0].item, lines[0].quantity],
      ['Butter Yellow Bamboo Scarf Set', 2]);
    check('and it carries the reason it cannot be posted',
      !!lines[0].problem && /WGS-210004 and WGS-220004 are not/
        .test(lines[0].problem!), lines[0].problem);
    check('the catalogue does know it, which is why `known` stays true',
      lines[0].known === true);
  }

  section('A half-complete set is refused as firmly as an empty one');
  {
    const { lines, unresolved } = expandSets(
      [line('Indigo Blue Bamboo Set', 1, 'WGS-200015')], CAT);
    eq('only the inner cap is missing',
      unresolved.map((u) => u.missing), [['WGS-220015']]);
    check('and the scarf is not booked on its own',
      lines.length === 1 && lines[0].item === 'Indigo Blue Bamboo Scarf Set');
    check('with the singular wording',
      /WGS-220015 is not in the catalogue/.test(lines[0].problem ?? ''),
      lines[0].problem);
  }

  section('One bad set does not stop the good ones');
  {
    const { lines, unresolved } = expandSets([
      line('Cool Mint Bamboo Set', 1, 'WGS-200007'),
      line('Butter Yellow Bamboo Set', 1, 'WGS-200004'),
      line('Black Bamboo Set', 2, 'WGS-200003'),
    ], CAT);

    eq('the two complete ones are split',
      lines.filter((l) => l.fromSet).map((l) => [l.item, l.quantity]),
      [['Cool Mint Bamboo Scarf', 1], ['Cool Mint Bamboo Inner Cap', 1],
        ['Black Bamboo Scarf', 2], ['Black Bamboo Inner Cap', 2]]);
    eq('and the one that is not is reported alone',
      unresolved.map((u) => u.sku), ['WGS-200004']);
    check('the order cannot be posted while it is there',
      lines.some((l) => !!l.problem));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main();
