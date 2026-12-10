/**
 * Phase 3: a webhook belongs to the store that signed it.
 *
 *   npx tsx test/per-store-webhooks.test.ts
 *
 * **No database and no network.**
 *
 * Two kinds of assertion, kept apart on purpose.
 *
 *   **Behavioural, and the important half.** `ShopifyHmacGuard` is pure
 *   crypto over the raw body plus the `stores` table, so it can be driven for
 *   real: sign a body with one store's secret, present it as the other store,
 *   and watch it be refused. Nothing is stubbed -- the signatures are real
 *   HMACs and the guard is the shipped class. This is what proves the
 *   security property rather than describing it.
 *
 *   **Source-level, for the SQL.** The processor's handlers take a shop id
 *   and bind it; proving that end to end needs a database with two stores in
 *   it, which these tests deliberately do not create. Instead each handler's
 *   statement is read out of the source and checked for the shop scope. That
 *   is weaker and is labelled as such: it catches a scope being dropped,
 *   which is the regression that matters, and cannot catch one bound to the
 *   wrong value.
 *
 * Global is configured here through the environment BEFORE the config module
 * is imported, because `stores` is built once at import time. The credentials
 * below are obvious test values and exist only inside this process.
 */
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/* Set before any import of config. Fake, local to this process, and never
   written anywhere -- the point is to have two stores with DIFFERENT secrets
   so that "verified against the right one" is a question with a wrong answer
   available. */
process.env.SHOPIFY_SHOP_DOMAIN = 'local-test.myshopify.com';
process.env.SHOPIFY_CLIENT_ID = 'local-client-id';
process.env.SHOPIFY_CLIENT_SECRET = 'local-secret-aaaa';
process.env.SHOPIFY_GLOBAL_SHOP_DOMAIN = 'global-test.myshopify.com';
process.env.SHOPIFY_GLOBAL_CLIENT_ID = 'global-client-id';
process.env.SHOPIFY_GLOBAL_CLIENT_SECRET = 'global-secret-bbbb';
/* The child run (see runDisabledChild) inherits this file and must keep the
   'false' it was launched with -- setting it unconditionally here is how the
   child was silently re-enabling the store it existed to test without. */
if (process.env.PER_STORE_CHILD !== '1') process.env.SHOPIFY_GLOBAL_ENABLED = 'true';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, hint = '') {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else {
    fail++; failures.push(name + (hint ? ` — ${hint}` : ''));
    console.log(`  FAIL ${name}${hint ? ` — ${hint}` : ''}`);
  }
}

const LOCAL_DOMAIN = 'local-test.myshopify.com';
const GLOBAL_DOMAIN = 'global-test.myshopify.com';
const LOCAL_SECRET = 'local-secret-aaaa';
const GLOBAL_SECRET = 'global-secret-bbbb';

const sign = (body: string, secret: string) =>
  createHmac('sha256', secret).update(Buffer.from(body)).digest('base64');

/** The shape the guard reads off a request. */
function ctxFor(body: string, hmac: string, domain?: string | null) {
  const headers: any = { 'x-shopify-hmac-sha256': hmac };
  if (domain !== undefined) headers['x-shopify-shop-domain'] = domain;
  const req: any = {
    headers, rawBody: Buffer.from(body), socket: { remoteAddress: '1.2.3.4' },
  };
  return { req, ctx: { switchToHttp: () => ({ getRequest: () => req }) } as any };
}

/**
 * Re-run this very file in a child process with Global switched off, and
 * report what that deployment decides. Separate process, separate module
 * registry, real answers rather than a cached object.
 */
function runDisabledChild(): string {
  const res = spawnSync(
    process.execPath,
    [join(__dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs'), __filename],
    {
      encoding: 'utf8',
      env: { ...process.env, SHOPIFY_GLOBAL_ENABLED: 'false', PER_STORE_CHILD: '1' },
    });
  return `${res.stdout ?? ''}${res.stderr ?? ''}`;
}

/** The child's whole job: say what this configuration resolves to. */
async function child() {
  const { storeForDomain, ShopifyHmacGuard } =
    await import('../src/modules/sales-dashboard/webhooks/webhooks');
  console.log(`GLOBAL_RESOLVES=${storeForDomain(GLOBAL_DOMAIN) === null ? 'null' : 'SOMETHING'}`);
  console.log(`LOCAL_RESOLVES=${storeForDomain(LOCAL_DOMAIN)?.channel ?? 'null'}`);
  const guard = new ShopifyHmacGuard();
  const body = JSON.stringify({ id: 1 });
  const { ctx } = ctxFor(body, sign(body, GLOBAL_SECRET), GLOBAL_DOMAIN);
  let refused = false;
  try { guard.canActivate(ctx); } catch { refused = true; }
  console.log(`GLOBAL_DELIVERY=${refused ? 'refused' : 'accepted'}`);
  process.exit(0);
}

async function main() {
  if (process.env.PER_STORE_CHILD === '1') return child();
  const { stores } = await import('../src/common/config');
  const { ShopifyHmacGuard, storeForDomain } =
    await import('../src/modules/sales-dashboard/webhooks/webhooks');

  const guard = new ShopifyHmacGuard();
  const body = JSON.stringify({ id: 1234567890, name: '#1001' });

  console.log('\nconfiguration: two stores, different secrets');
  check('LOCAL is enabled', stores.LOCAL.enabled === true);
  check('GLOBAL is enabled for this test', stores.GLOBAL.enabled === true);
  check('the two stores have different domains',
    stores.LOCAL.shopDomain !== stores.GLOBAL.shopDomain);
  check('the two stores have different secrets',
    stores.LOCAL.clientSecret !== stores.GLOBAL.clientSecret);
  check('GLOBAL did not inherit LOCAL credentials',
    stores.GLOBAL.clientSecret !== stores.LOCAL.clientSecret
    && stores.GLOBAL.clientId !== stores.LOCAL.clientId);

  console.log('\nstoreForDomain: the domain names the store');
  check('the Local domain resolves to LOCAL',
    storeForDomain(LOCAL_DOMAIN)?.channel === 'LOCAL');
  check('the Global domain resolves to GLOBAL',
    storeForDomain(GLOBAL_DOMAIN)?.channel === 'GLOBAL');
  check('matching ignores case', storeForDomain(LOCAL_DOMAIN.toUpperCase())?.channel === 'LOCAL');
  check('matching ignores surrounding whitespace',
    storeForDomain(`  ${GLOBAL_DOMAIN} `)?.channel === 'GLOBAL');
  check('an unknown domain resolves to nothing, NOT to Local',
    storeForDomain('somebody-else.myshopify.com') === null,
    'falling back to Local would file another store\'s orders as ours');
  check('an empty domain resolves to nothing', storeForDomain('') === null);
  check('a non-string domain resolves to nothing',
    storeForDomain(undefined) === null && storeForDomain(12345 as any) === null);

  console.log('\nthe guard: each store\'s secret, and only that store\'s');

  // --- the happy paths, one per store -------------------------------------
  {
    const { req, ctx } = ctxFor(body, sign(body, LOCAL_SECRET), LOCAL_DOMAIN);
    let ok = false;
    try { ok = guard.canActivate(ctx); } catch { ok = false; }
    check('a Local delivery signed with the Local secret is accepted', ok === true);
    check('and the guard hands the controller the LOCAL store',
      req.shopifyStore?.channel === 'LOCAL');
  }
  {
    const { req, ctx } = ctxFor(body, sign(body, GLOBAL_SECRET), GLOBAL_DOMAIN);
    let ok = false;
    try { ok = guard.canActivate(ctx); } catch { ok = false; }
    check('a Global delivery signed with the Global secret is accepted', ok === true);
    check('and the guard hands the controller the GLOBAL store',
      req.shopifyStore?.channel === 'GLOBAL');
  }

  // --- the crossed pairs. This is the whole point of the phase. -----------
  {
    const { ctx } = ctxFor(body, sign(body, LOCAL_SECRET), GLOBAL_DOMAIN);
    let threw = false;
    try { guard.canActivate(ctx); } catch { threw = true; }
    check('a body signed with the LOCAL secret, presented as GLOBAL, is REFUSED',
      threw,
      'Local\'s key must not be able to authenticate Global\'s webhooks');
  }
  {
    const { ctx } = ctxFor(body, sign(body, GLOBAL_SECRET), LOCAL_DOMAIN);
    let threw = false;
    try { guard.canActivate(ctx); } catch { threw = true; }
    check('a body signed with the GLOBAL secret, presented as LOCAL, is REFUSED',
      threw,
      'and the reverse -- neither store can speak for the other');
  }

  // --- unknown and absent domains -----------------------------------------
  {
    const { ctx } = ctxFor(body, sign(body, LOCAL_SECRET), 'attacker.myshopify.com');
    let threw = false;
    try { guard.canActivate(ctx); } catch { threw = true; }
    check('a delivery from an unrecognised domain is REFUSED even with a valid Local signature',
      threw,
      'an unknown store must not be recorded under a known one');
  }
  {
    // No domain header at all: the single-store world this endpoint was born
    // in. Local must still work, because that is shipped behaviour.
    const { req, ctx } = ctxFor(body, sign(body, LOCAL_SECRET));
    let ok = false;
    try { ok = guard.canActivate(ctx); } catch { ok = false; }
    check('with no domain header a Local-signed delivery is still accepted', ok === true,
      'preserves the pre-multi-store behaviour exactly');
    check('and is attributed to LOCAL', req.shopifyStore?.channel === 'LOCAL');
  }
  {
    const { ctx } = ctxFor(body, sign(body, GLOBAL_SECRET));
    let threw = false;
    try { guard.canActivate(ctx); } catch { threw = true; }
    check('with no domain header a Global-signed delivery is REFUSED', threw,
      'the compatibility path is Local only, not "any store"');
  }

  // --- tampering still fails ----------------------------------------------
  {
    const tampered = JSON.stringify({ id: 1234567890, name: '#9999' });
    const { ctx } = ctxFor(tampered, sign(body, LOCAL_SECRET), LOCAL_DOMAIN);
    let threw = false;
    try { guard.canActivate(ctx); } catch { threw = true; }
    check('a modified body is REFUSED', threw);
  }
  {
    const { ctx } = ctxFor(body, '', LOCAL_DOMAIN);
    let threw = false;
    try { guard.canActivate(ctx); } catch { threw = true; }
    check('an absent signature is REFUSED', threw);
  }

  // --- a disabled store is not a store ------------------------------------
  {
    /* `stores` is built once at import time, so switching the variable and
       re-importing in this process would read the object that already exists
       -- which is how the first version of this check passed itself without
       testing anything. A child process has its own module registry, and is
       the only honest way to ask what a deployment with Global switched off
       actually does. That is the state production sits in until Phase 6. */
    const out = runDisabledChild();
    check('with GLOBAL disabled its domain resolves to nothing',
      out.includes('GLOBAL_RESOLVES=null'),
      'disabled means no secret to verify with and no shop to record under');
    check('with GLOBAL disabled a Global-signed delivery is REFUSED',
      out.includes('GLOBAL_DELIVERY=refused'),
      'this is the state production is in right now');
    check('and LOCAL still resolves normally in that same deployment',
      out.includes('LOCAL_RESOLVES=LOCAL'));
  }

  // ------------------------------------------------------------------------
  //  Source-level: the handlers bind a shop scope.
  //  Weaker than the above, and labelled so. It catches a scope being
  //  dropped; it cannot catch one bound to the wrong value.
  // ------------------------------------------------------------------------
  console.log('\nprocessor handlers are scoped by shop (read from source)');
  const root = join(__dirname, '..', 'src', 'modules', 'sales-dashboard');
  const proc = readFileSync(join(root, 'webhooks', 'webhook-processor.ts'), 'utf8');
  const ingress = readFileSync(join(root, 'webhooks', 'webhooks.ts'), 'utf8');
  const worker = readFileSync(join(root, 'webhooks', 'webhook-worker.ts'), 'utf8');

  const handler = (name: string) => {
    const i = proc.indexOf(`private async ${name}(`);
    if (i < 0) return '';
    const j = proc.indexOf('\n  private async ', i + 10);
    const k = proc.indexOf('\n  async ', i + 10);
    const ends = [j, k].filter((n) => n > 0);
    return proc.slice(i, ends.length ? Math.min(...ends) : proc.length);
  };

  for (const [name, table] of [
    ['applyCustomerDeletion', 'sd_customers'],
    ['applyOrderDeletion', 'sd_orders'],
    ['applyCheckout', 'sd_abandoned_checkouts'],
    ['applyRefund', 'sd_orders'],
    ['applyOrder', 'sd_orders'],
  ] as const) {
    const src = handler(name);
    check(`${name} takes a shop id`,
      /^\s*private async \w+\(\s*\n?\s*shopId: string/m.test(src)
      || src.startsWith(`private async ${name}(shopId: string`),
      'the handler must be told which store, not work it out');
    check(`${name} scopes its ${table} statement by shop_id`,
      /shop_id = \$\d/.test(src),
      'an unscoped shopify_gid matches the other store\'s row');
  }

  /* Deliberately matched against the STATEMENT, not against the file. The
     first version of this assertion searched the whole source for the old
     phrase and found it in the comment that explains why it was removed --
     a test that failed because the code was documented. */
  check('applyUninstall no longer marks "the first shop" as dead',
    !/WHERE shop_id = \(SELECT id FROM sd_shops LIMIT 1\)/.test(proc),
    'that would kill the surviving store\'s sync state');
  check('applyUninstall is scoped to the store that uninstalled',
    /applyUninstall\(shopId: string\)/.test(proc)
    && /error = 'App uninstalled from Shopify'\s*\n\s*WHERE shop_id = \$1/.test(proc));
  check('applyShopUpdate re-reads settings from its own store',
    /syncShopSettings\(before\.channel\)/.test(proc),
    'reading Local\'s timezone for a Global change rebuckets every day');

  console.log('\nthe event carries its store from ingress to application');
  check('the ingress records the shop the guard resolved',
    /this\.shops\.get\(channel\)/.test(ingress)
    && /req\.shopifyStore as StoreConfig/.test(ingress),
    'not shops.get() -- that is always Local');
  check('the worker claims shop_id with the event',
    /RETURNING id, topic, payload, triggered_at, attempts, shop_id/.test(worker));
  check('and passes it to applyEvent',
    /applyEvent\(\s*\n?\s*ev\.topic, ev\.payload, ev\.triggered_at, ev\.shop_id\)/.test(worker));
  check('processOne passes the row\'s shop_id',
    /this\.apply\(ev\.topic, ev\.payload, ev\.triggered_at, ev\.shop_id\)/.test(proc));

  console.log('\nsync is per store, and one store cannot take the other down');
  const sync = readFileSync(join(root, 'sync', 'sync.service.ts'), 'utf8');
  const sched = readFileSync(join(root, 'sync', 'scheduler.service.ts'), 'utf8');
  check('the sync service resolves its client through the registry',
    /private client\(channel: Channel = 'LOCAL'\)/.test(sync)
    && /return this\.registry\.for\(channel\)/.test(sync),
    'one client path, selected by name -- not a second implementation');
  check('sync state is written against the resolved store',
    /channel: Channel = 'LOCAL',\s*\n\s*\) \{[\s\S]{0,400}?const shop = await this\.shops\.get\(channel\)/.test(sync));
  check('webhook registration uses its own store\'s base URL',
    /const store = stores\[channel\]/.test(sync)
    && /store\.webhookBaseUrl/.test(sync)
    && !/config\.shopify\.webhookBaseUrl/.test(sync));
  check('the scheduler runs every active store',
    /private async channels\(\): Promise<Channel\[\]>/.test(sched)
    && /this\.perStore\('reconcile'/.test(sched));
  check('a failing store does not stop the others',
    /failures\.push\(`\$\{channel\}/.test(sched)
    && /for \(const channel of await this\.channels\(\)\)/.test(sched),
    'each store is attempted whatever the others did');
  check('but failures are still reported, not swallowed',
    /if \(failures\.length\) throw new Error/.test(sched));
  check('a store with no shop row is skipped rather than guessed at',
    /is enabled but has no active row in sd_shops/.test(sched));

  console.log('\nLocal behaviour is preserved by construction');
  check('every new channel parameter defaults to LOCAL',
    (sync.match(/channel: Channel = 'LOCAL'/g) ?? []).length >= 8,
    'existing callers pass nothing and keep getting Local');
  check('the scheduler always includes LOCAL',
    /const out: Channel\[\] = \['LOCAL'\]/.test(sched));

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  ${f}`);
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
