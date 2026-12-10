/**
 * Every channel-aware write must resolve ITS OWN shop.
 *
 *   npx tsx test/per-store-shop-resolution.test.ts
 *
 * **No database and no network.**
 *
 * Threading a channel through a method is half the job. The other half is
 * that nothing *inside* it quietly falls back to "the" shop. Three methods
 * did, all three silently, and all three were found by reading rather than
 * by any test or by the compiler:
 *
 *   `syncShopSettings`  read one store's record from Shopify and wrote it
 *                       onto the other store's row — including
 *                       `myshopify_domain`, which would have pointed the
 *                       Local shop at the Global domain with nothing saying
 *                       so.
 *   `backfill`          claimed the wrong store's bulk lock and wrote every
 *                       order it imported under the wrong `shop_id` — the
 *                       exact corruption the per-store work exists to
 *                       prevent, and invisible afterwards because the rows
 *                       look like ordinary Local orders.
 *   `startDetached`     checked and wrote the running-lock on the wrong row,
 *                       so a Global import would be refused because Local's
 *                       was running.
 *
 * **None of these is visible to the type checker.** `ShopContext.get` takes
 * an optional channel, so `get()` and `get(channel)` both compile and both
 * type-check. The only thing that separates them is which row gets written,
 * which is why this suite reads the source: the mistake has no runtime
 * signature until the damage is done.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, hint = '') {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else {
    fail++; failures.push(name + (hint ? ` — ${hint}` : ''));
    console.log(`  FAIL ${name}${hint ? ` — ${hint}` : ''}`);
  }
}
const section = (t: string) => console.log(`\n${t}`);

const root = join(__dirname, '..', 'src', 'modules', 'sales-dashboard');
const sync = readFileSync(join(root, 'sync', 'sync.service.ts'), 'utf8');

/** One method's body: from its signature to the start of the next member. */
function body(signature: string): string {
  const i = sync.indexOf(signature);
  if (i < 0) return '';
  const rest = sync.slice(i + signature.length);
  const j = rest.search(/\n {2}(private |public )?(async |get |)[a-zA-Z]+[(<]/);
  return rest.slice(0, j > 0 ? j : 4000);
}

function main() {
  section('the three methods that got this wrong');
  for (const [label, signature] of [
    ['syncShopSettings', 'async syncShopSettings('],
    ['backfill', 'async backfill(since?: string, channel: Channel'],
    ['startDetached', 'private async startDetached('],
  ] as const) {
    const src = body(signature);
    check(`${label} was found in the source`, src.length > 0);
    check(`${label} resolves the shop by channel`,
      /this\.shops\.get\(channel\)/.test(src),
      'it must not fall back to the Local shop');
    check(`${label} has no unscoped this.shops.get()`,
      !/this\.shops\.get\(\)/.test(src),
      'get() and get(channel) both compile — only reading catches this');
  }

  section('the write that would have been unrecoverable');
  check('syncShopSettings UPDATEs the row it resolved by channel',
    /const shop = await this\.shops\.get\(channel\);[\s\S]{0,80}?await query\([\s\S]{0,40}?`UPDATE sd_shops/
      .test(sync),
    'this statement sets myshopify_domain — on the wrong row there is no undo');
  check('and that UPDATE is still keyed by the resolved id',
    /SET name = \$2, currency_code = \$3, iana_timezone = \$4, plan_name = \$5,[\s\S]{0,60}?WHERE id = \$1/
      .test(sync));

  section('the running-lock belongs to a store');
  check('startLongJob takes a channel',
    /startLongJob\([\s\S]{0,200}?channel: Channel = 'LOCAL',/.test(sync));
  check('and passes it down to startDetached',
    /return this\.startDetached\(resource, label, job, opts, channel\);/.test(sync));
  check('the backfill endpoint passes its store to startLongJob',
    /\{ ownClaim: true \}, channel\);/.test(sync),
    "otherwise a Global import is refused by Local's running lock");

  section('connectStore cannot ask for settings before the row exists');
  check('the INSERT comes before syncShopSettings',
    sync.indexOf('INSERT INTO sd_shops')
      < sync.indexOf('await this.syncShopSettings(channel).catch'),
    "syncShopSettings resolves the store's own row, so it cannot run first");
  check('and a failure to read settings does not undo the registration',
    /settings could not be read/.test(sync)
    && /const fresh = \(await this\.shops\.byChannel\(channel\)\) \?\? row;/.test(sync),
    'the row is right about which store it is even if the name is not');

  section('Local is unchanged');
  check('every channel parameter still defaults to LOCAL',
    (sync.match(/channel: Channel = 'LOCAL'/g) ?? []).length >= 10,
    'existing callers pass nothing and keep what they had');
  check('ShopContext.get still has an optional channel',
    /async get\(channel\?: Channel\)/.test(
      readFileSync(join(root, 'analytics', 'snapshot.service.ts'), 'utf8')),
    'which is exactly why this suite reads rather than compiles');

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  ${f}`);
  }
  process.exit(fail ? 1 : 0);
}

main();
