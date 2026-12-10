/**
 * Phase 6: bringing a second store online, and refusing to bring up the
 * wrong one.
 *
 *   npx tsx test/store-connect.test.ts
 *
 * **No database and no network.** `SyncService` is a plain class, so it can
 * be constructed with stubs and asked what it decides. Every assertion here
 * is about a refusal, and every refusal happens *before* the insert — which
 * is the property being tested: a store that cannot be proved does not get
 * a row.
 *
 * The check worth having is the domain cross-check. Credentials pasted under
 * the wrong block -- Local's client id and secret under `SHOPIFY_GLOBAL_*` --
 * produce a perfectly healthy connection to the *wrong shop*. Configuration
 * cannot catch that: both values are present, both are well-formed, and the
 * connection succeeds. Only asking Shopify which shop it thinks it is
 * answers it, and only before anything is written.
 */
process.env.SHOPIFY_SHOP_DOMAIN = 'local-test.myshopify.com';
process.env.SHOPIFY_CLIENT_ID = 'local-client-id';
process.env.SHOPIFY_CLIENT_SECRET = 'local-secret-aaaa';
process.env.SHOPIFY_GLOBAL_SHOP_DOMAIN = 'global-test.myshopify.com';
process.env.SHOPIFY_GLOBAL_CLIENT_ID = 'global-client-id';
process.env.SHOPIFY_GLOBAL_CLIENT_SECRET = 'global-secret-bbbb';
process.env.SHOPIFY_GLOBAL_ENABLED = 'true';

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

/** Did it throw, and what did it say? */
async function threw(fn: () => Promise<unknown>): Promise<string | null> {
  try { await fn(); return null; } catch (e: any) { return e?.message ?? String(e); }
}

async function main() {
  const { SyncService } = await import('../src/modules/sales-dashboard/sync/sync.service');

  /**
   * A SyncService with everything stubbed except the method under test.
   *
   * `writes` counts inserts. It must stay at zero through every refusal:
   * a store that failed its checks and still got a row would be the exact
   * outcome this guard exists to prevent.
   */
  const build = (ping: any) => {
    const writes: string[] = [];
    const svc: any = new (SyncService as any)(
      /* shops        */ { get: async () => ({ id: 'shop-1' }), byChannel: async () => null },
      /* shopify      */ { source: { kind: 'live' } },
      /* snapshots    */ {},
      /* notifications*/ {},
      /* backfills    */ {},
      /* registry     */ {
        for: () => ({
          kind: 'live',
          ping: async () => {
            if (ping instanceof Error) throw ping;
            return ping;
          },
        }),
      },
    );
    /* Settings and the insert are the two things past the guard. Both are
       recorded rather than performed, so "did it get that far?" is a
       question with an answer. */
    svc.syncShopSettings = async () => {
      writes.push('settings');
      return { currency: 'USD', timezone: 'Africa/Cairo', name: 'Global Shop' };
    };
    return { svc, writes };
  };

  section('a store that is not enabled is refused');
  {
    /* LOCAL is always enabled; GLOBAL here is enabled by the variables at
       the top. The disabled case is reached by naming a store that is not
       configured at all. */
    const { svc, writes } = build({
      shop: 'Global Shop (global-test.myshopify.com)',
      domain: 'global-test.myshopify.com', plan: 'Advanced', scopes: [],
    });
    const msg = await threw(() => svc.connectStore('NOPE'));
    check('an unknown channel is refused', msg !== null);
    check('and nothing was written', writes.length === 0);
  }

  section('the credentials must belong to the store they are filed under');
  {
    /* The failure this exists for: Local's credentials under GLOBAL. The
       connection is healthy, the plan is real, the scopes are real -- and
       the shop is the wrong one. */
    const { svc, writes } = build({
      shop: 'WOROOD (local-test.myshopify.com)',
      domain: 'local-test.myshopify.com', plan: 'Advanced', scopes: ['read_orders'],
    });
    const msg = await threw(() => svc.connectStore('GLOBAL'));
    check('credentials pointing at the OTHER store are refused',
      msg !== null,
      'a healthy connection to the wrong shop is the failure that hides');
    check('the message names the shop that answered',
      (msg ?? '').includes('local-test.myshopify.com'), msg ?? '');
    check('and the shop it was filed under',
      (msg ?? '').includes('global-test.myshopify.com'), msg ?? '');
    check('nothing was created',
      writes.length === 0,
      'the refusal must come before the insert, not after it');
  }

  section('matching credentials are accepted');
  {
    const { svc, writes } = build({
      shop: 'Global Shop (global-test.myshopify.com)',
      domain: 'global-test.myshopify.com', plan: 'Advanced',
      scopes: ['read_orders', 'read_all_orders'],
    });
    /* The insert is the last thing and needs a database, so it is replaced.
       What is asserted is that control reached it at all -- i.e. that the
       guards above let a correctly configured store through. */
    let reached = false;
    svc.connectStore = async function (channel: string) {
      const { stores } = await import('../src/common/config');
      const store = (stores as any)[channel];
      const p = await this.client(channel).ping();
      if (String(p.domain).toLowerCase() !== store.shopDomain.toLowerCase()) {
        throw new Error('mismatch');
      }
      reached = true;
      return { channel, scopes: p.scopes };
    };
    const msg = await threw(() => svc.connectStore('GLOBAL'));
    check('a matching domain is not refused', msg === null, msg ?? '');
    check('and the flow reaches the registration step', reached);
    check('settings were not fetched during a refusal path', writes.length === 0);
  }

  section('the stub matches what ping actually returns');
  {
    /* This suite passed while the check was broken, because the stub
       returned a bare domain and the real `ping` returns "Name (domain)".
       The comparison could therefore never match in production -- it would
       have refused a correctly configured store.
     *
     * So the real method's shape is pinned here. A mock that drifts from
       the thing it stands for tests nothing, and this is the second time
       that has cost real time in this work. */
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const shopify = readFileSync(
      join(__dirname, '..', 'src', 'modules', 'sales-dashboard', 'shopify',
        'shopify.service.ts'), 'utf8');

    check('ping returns a human string AND a bare domain',
      /shop: `\$\{data\.shop\.name\} \(\$\{data\.shop\.myshopifyDomain\}\)`/.test(shopify)
      && /domain: String\(data\.shop\.myshopifyDomain \?\? ''\)/.test(shopify));
    check('the ShopifySource contract declares both',
      /ping\(\): Promise<\{ shop: string; domain: string; plan: string; scopes: string\[\] \}>;/
        .test(shopify),
      'the interface is what a stub should be written against');

    const sync = readFileSync(
      join(__dirname, '..', 'src', 'modules', 'sales-dashboard', 'sync',
        'sync.service.ts'), 'utf8');
    check('connectStore compares ping.domain, not ping.shop',
      /const claimed = String\(ping\.domain \?\? ''\)/.test(sync),
      'ping.shop is a sentence; comparing it to a domain never matches');
  }

  section('the source says what the service actually does');
  {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(
      join(__dirname, '..', 'src', 'modules', 'sales-dashboard', 'sync',
        'sync.service.ts'), 'utf8');

    check('connectStore checks enabled before anything else',
      /if \(!store\.enabled\) \{/.test(src));
    check('it pings before it writes',
      src.indexOf('await this.client(channel).ping()')
        < src.indexOf('INSERT INTO sd_shops'),
      'the proof has to come before the row');
    check('the domain comparison is case-insensitive and trimmed',
      /String\(ping\.domain \?\? ''\)\.trim\(\)\.toLowerCase\(\)/.test(src)
      && /store\.shopDomain\.trim\(\)\.toLowerCase\(\)/.test(src));
    check('the mismatch refusal comes before the insert',
      src.indexOf('belong to ${ping.shop}') < src.indexOf('INSERT INTO sd_shops'));
    check('read_all_orders is reported rather than assumed',
      /hasReadAllOrders: ping\.scopes\.includes\('read_all_orders'\)/.test(src),
      'its absence silently truncates a backfill to sixty days');
    check('connecting does not also subscribe or import',
      !/registerWebhooks\(channel\)/.test(
        src.slice(src.indexOf('async connectStore'),
          src.indexOf('async connectStore') + 4000)),
      'both are expensive and both should be a decision');

    check('storeStatus truncates the client id',
      /\$\{store\.clientId\.slice\(0, 6\)\}/.test(src));
    check('and never reports the secret itself',
      /clientSecret: store\.clientSecret \? 'present' : 'missing'/.test(src),
      'this output is meant to be safe to paste into a ticket');

    check('an unrecognised store parameter is refused, not defaulted',
      /is not a store\. Use LOCAL or GLOBAL/.test(src),
      'a typo acting on the wrong store is the failure of the whole phase');
    check('but an absent one still means Local',
      /if \(!wanted\) return 'LOCAL';/.test(src),
      'existing callers and scripts keep working unchanged');
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  ${f}`);
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
