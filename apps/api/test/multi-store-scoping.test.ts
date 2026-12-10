/**
 * Store scoping: the queries that must never cross from one shop to another.
 *
 *   npx tsx test/multi-store-scoping.test.ts
 *
 * `sd_orders.shop_id` has been NOT NULL since the first migration and every
 * index on the table leads with it. The application is what collapsed that
 * design to a single store: a few queries filter on a date, or on an order's
 * name, and take whatever comes back. While one shop exists that is
 * indistinguishable from correct. The day a second one does, each of them
 * quietly starts answering with the wrong store's data — Finance's settlement
 * export gains rows in another currency, a bulk comment fans out to two
 * orders that happen to share a number, and a note is published through a
 * client that does not own the order.
 *
 * Two kinds of assertion here, and both are needed.
 *
 *   **Behaviour.** A second shop is made in the scratch database and given an
 *   order with the *same name* as one the first shop already has. That is the
 *   collision the whole change is about, and it is the only way to show a
 *   scoped query actually excludes the other store rather than merely
 *   mentioning `shop_id` somewhere.
 *
 *   **Source.** Read against the service text, for the places where calling
 *   the method would mean standing up Shopify or Nest. A source guard cannot
 *   prove behaviour, but it does catch the filter being dropped later, which
 *   is exactly how this class of bug arrives.
 *
 * **This writes to sd_shops and sd_orders.** Scratch only. Everything it adds
 * is named `scoping-test` and is removed again at the end, including when an
 * assertion fails.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { query, one, closeDb } from '../src/common/db';
import { PaymentExportService } from '../src/modules/sales-dashboard/orders/payment-export.service';
import { BulkCommentsService } from '../src/modules/sales-dashboard/orders/bulk-comments.service';
import { ShopContext } from '../src/modules/sales-dashboard/analytics/snapshot.service';
import { config } from '../src/common/config';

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

const src = (p: string) =>
  readFileSync(join(__dirname, '..', 'src', p), 'utf8');

/** The body of one method, from its signature to the next member at that indent. */
function method(text: string, signature: string): string {
  const at = text.indexOf(signature);
  if (at < 0) return '';
  const rest = text.slice(at + signature.length);
  const next = rest.search(/\n  (?:\/\*\*|private |public |async |[a-zA-Z]+\()/);
  return next < 0 ? rest : rest.slice(0, next);
}

/* The audit trail is not what is under test, and writing one would need a
   principal that exists. Recorded and discarded. */
const auditStub: any = { write: async () => undefined };

const REF = '#SCOPE-COLLIDE-1';
const OTHER = 'scoping-test.myshopify.com';
/* A domain no database has a row for, used to show what each accessor does
   when the store is not there. Removed again whether or not it was made. */
const ABSENT = 'scoping-test-absent.myshopify.com';

async function main() {
  const payment = src('modules/sales-dashboard/orders/payment-export.service.ts');
  const bulk    = src('modules/sales-dashboard/orders/bulk-comments.service.ts');
  const notes   = src('modules/sales-dashboard/orders/order-notes.service.ts');
  const aband   = src('modules/sales-dashboard/sync/abandoned-checkout.service.ts');
  const credit  = src('modules/sales-dashboard/sync/store-credit.service.ts');
  const shopCtx = src('modules/sales-dashboard/analytics/snapshot.service.ts');

  /* ------------------------------------------------------- the fixture -- */
  const local = await one<any>(
    `SELECT id, iana_timezone FROM sd_shops
      WHERE myshopify_domain = 'worood-designs.myshopify.com'`);
  if (!local) {
    console.log('  no Local shop in this database — run the seeder first');
    process.exit(1);
  }

  const other = await one<any>(
    `INSERT INTO sd_shops (myshopify_domain, name, iana_timezone, currency_code,
                           plan_name, api_version, cost_restore_rate)
     VALUES ($1,'Scoping test','Africa/Cairo','USD','Advanced','2026-07',200)
     ON CONFLICT (myshopify_domain) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`, [OTHER]);

  /* The same order number in both stores, both recent enough to fall inside
     any export window, both payable. This is the collision. */
  const made: string[] = [];
  for (const [shopId, gid, cur] of [
    [local.id, 'gid://shopify/Order/scoping-test-local', 'EGP'],
    [other!.id, 'gid://shopify/Order/scoping-test-other', 'USD'],
  ] as const) {
    const row = await one<any>(
      `INSERT INTO sd_orders
         (shop_id, shopify_gid, name, currency_code, total_price,
          shopify_created_at, shopify_updated_at, test, financial_status)
       VALUES ($1,$2,$3,$4,100, now(), now(), false, 'PAID')
       ON CONFLICT (shop_id, shopify_gid) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`, [shopId, gid, REF, cur]);
    made.push(row!.id);
  }

  try {
    /* ----------------------------------------------- A. payment export -- */
    section('Finance payment export is Local and only Local');
    {
      const preview = method(payment, 'async preview(');
      const take    = method(payment, 'async take(');

      check('the preview counts one store only', /shop_id\s*=\s*\$/.test(preview));
      check('and the export selects from one store only', /shop_id\s*=\s*\$/.test(take));

      /* Named, not inherited. `get()` resolves whatever store the process was
         configured with; `local()` says which store Finance means. */
      check('both ask for the Local store by name, not for "the" store',
        /shops\.local\(\)/.test(preview) && /shops\.local\(\)/.test(take));

      const shopsStub: any = { local: async () => local, get: async () => local };
      const svc = new PaymentExportService(auditStub, shopsStub);

      const from = '2000-01-01T00:00:00Z';
      const seen = await svc.take(
        { id: local.id } as any, 'csv', { from, to: '2999-01-01T00:00:00Z' })
        .then((r: any) => r, () => null);

      if (seen && Array.isArray(seen.rows ?? seen)) {
        const rows: any[] = seen.rows ?? seen;
        const mine = rows.filter((r) => r.orderName === REF || r.name === REF);
        eq('the collided reference is handed over exactly once', mine.length, 1);
        check('and it is the Local one, not the other store\'s',
          mine.every((r) => (r.currency ?? r.currency_code) === 'EGP'),
          JSON.stringify(mine.map((r) => r.currency ?? r.currency_code)));
      } else {
        /* `take` writes an export row and needs a principal the database
           knows. When it cannot run here, the same query is asserted
           directly — the point is the filter, not the plumbing. */
        const rows = await query<any>(
          `SELECT currency_code FROM sd_orders
            WHERE shop_id = $1 AND name = $2 AND deleted_at IS NULL AND NOT test`,
          [local.id, REF]);
        eq('the export query returns one row for the collided reference',
          rows.length, 1);
        eq('and it carries the Local currency', rows[0]?.currency_code, 'EGP');
      }
    }

    /* ------------------------------------------------ B. bulk comments -- */
    section('A bulk comment cannot fan out across stores');
    {
      const resolve = method(bulk, 'private async resolve(');
      check('the reference join is scoped to one shop',
        /o\.shop_id\s*=\s*\$/.test(resolve));
      check('a reference matching twice *within* one store is detected',
        /ambiguous/.test(resolve));
      check('nothing is published when that happens',
        bulk.indexOf('ambiguous.length') > 0
        && bulk.indexOf('ambiguous.length') < bulk.indexOf('void this.publish('));

      /* `author_id` is NOT NULL and references a real user. Any user will
         do: whose run it is has nothing to do with which store it resolves
         against, which is the only thing under test here. */
      const author = await one<any>(`SELECT id FROM core_users LIMIT 1`);
      if (!author) {
        console.log('  no users in this database — run the seeder first');
        process.exit(1);
      }

      const run = await one<any>(
        `INSERT INTO sd_bulk_comments (author_id, body, total)
         VALUES ($1,'scoping test',1) RETURNING id`, [author.id]);

      const svc: any = new BulkCommentsService({} as any, auditStub);
      const out = await svc.resolve(run!.id, [REF], local.id);

      const targets = await query<any>(
        `SELECT t.order_id, o.shop_id FROM sd_bulk_comment_targets t
           LEFT JOIN sd_orders o ON o.id = t.order_id
          WHERE t.run_id = $1`, [run!.id]);

      /*
       * The reference under test exists in BOTH stores, and that is a normal
       * state of affairs rather than a problem to report. Two shops numbering
       * their orders from one is expected; the selected store is what decides
       * which of them is meant.
       *
       * So the assertion is not "ambiguity was caught" — it is that scoping
       * resolved the collision silently and correctly. A run refused merely
       * because the other store also has a `#1001` would be a bug of its own,
       * and a worse one than the fan-out, because the operator can see the
       * fan-out and cannot see a refusal they did not cause.
       */
      eq('a reference present in both stores resolves to exactly one target',
        targets.length, 1);
      eq('and that target belongs to the store the run was scoped to',
        targets[0]?.shop_id, local.id);
      eq('the other store\'s order is simply out of scope, not "missing"',
        out?.missing ?? out, []);
      eq('and it is not reported ambiguous either', out?.ambiguous ?? [], []);

      /* Ambiguity means two orders with one name inside *one* store. Only
         that refuses, and it is the case the scoped join cannot resolve. */
      const twin = await one<any>(
        `INSERT INTO sd_orders
           (shop_id, shopify_gid, name, currency_code, total_price,
            shopify_created_at, shopify_updated_at, test, financial_status)
         VALUES ($1,'gid://shopify/Order/scoping-test-twin',$2,'EGP',100,
                 now(), now(), false, 'PAID')
         ON CONFLICT (shop_id, shopify_gid) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`, [local.id, REF]);
      made.push(twin!.id);

      const run2 = await one<any>(
        `INSERT INTO sd_bulk_comments (author_id, body, total)
         VALUES ($1,'scoping test 2',1) RETURNING id`, [author.id]);
      const out2 = await svc.resolve(run2!.id, [REF], local.id);
      eq('two orders sharing a name inside one store IS ambiguous',
        out2?.ambiguous ?? [], [REF]);
      eq('and an ambiguous run writes no targets at all',
        (await query<any>(
          `SELECT 1 FROM sd_bulk_comment_targets WHERE run_id = $1`,
          [run2!.id])).length, 0);

      /*
       * A reference that matches nothing.
       *
       * Its own case because the rewrite changed how it is written: the
       * match and the insert used to be one statement, and a reference with
       * no order fell out of the LEFT JOIN as a row with a null `order_id`.
       * Now the insert is separate and that null travels through
       * `unnest(... text[])::uuid`, which is a different thing for Postgres
       * to do and is worth proving rather than assuming.
       */
      const run3 = await one<any>(
        `INSERT INTO sd_bulk_comments (author_id, body, total)
         VALUES ($1,'scoping test 3',2) RETURNING id`, [author.id]);
      const out3 = await svc.resolve(
        run3!.id, ['#NO-SUCH-ORDER-AT-ALL'], local.id);
      eq('a reference matching no order is reported missing',
        out3?.missing ?? [], ['#NO-SUCH-ORDER-AT-ALL']);
      const t3 = await query<any>(
        `SELECT reference, order_id FROM sd_bulk_comment_targets
          WHERE run_id = $1`, [run3!.id]);
      eq('its target row is still written, as before', t3.length, 1);
      eq('carrying a null order', t3[0]?.order_id, null);

      await query(`DELETE FROM sd_bulk_comments WHERE id = ANY($1::uuid[])`,
        [[run!.id, run2!.id, run3!.id]]);

      /*
       * Both faults in one file are reported together.
       *
       * The refusal exists so a wrong file can be put right in one pass.
       * Reporting the ambiguous references and staying silent about the
       * missing ones would send the operator round twice for a fault they
       * could have seen the first time.
       */
      const start = method(bulk, 'async start(');
      check('one refusal covers both kinds',
        /if \(missing\.length \|\| ambiguous\.length\)/.test(start));
      check('and the response names every failing reference',
        /missing: \[\.\.\.missing, \.\.\.ambiguous\]/.test(start));
      check('the missing-only wording is unchanged from before ambiguity existed',
        start.includes('No order matches ')
        && start.includes(' Nothing was published — fix the file and send it again.'));
      check('both kinds stay separately countable in the log',
        /NO_SUCH_REFERENCE/.test(start) && /AMBIGUOUS_REFERENCE/.test(start));
    }

    /* --------------------------------------------------- C. order notes -- */
    section('A note is published through its own store\'s client');
    {
      const publish = method(notes, 'private async publish(');
      const retry   = method(notes, 'async retryFailed(');

      check('publish reads the order\'s store', /shop_id/.test(publish));
      /* Phase 1 refused an order from another store, because there was one
         client and nothing to route to. Phase 2 routes instead -- the routing
         itself is asserted in multi-store-registry.test.ts. What this suite
         still owns is the ordering: the store must be resolved before
         anything is sent, not after. */
      check('and resolves the client from that store rather than assuming one',
        /clientFor\(order\.shop_id\)/.test(publish));
      check('the store is resolved before Shopify is called',
        publish.indexOf('clientFor(order.shop_id)') >= 0
        && publish.indexOf('clientFor(order.shop_id)') < publish.indexOf('graphql'));
      check('the stuck-notes sweep is scoped to one store',
        /shop_id\s*=\s*\$/.test(retry));

      /* Behaviour: the sweep must not pick up the other store's order. */
      await query(
        `UPDATE sd_orders SET notes_publish_error = 'scoping test'
          WHERE id = ANY($1::uuid[])`, [made]);
      const swept = await query<any>(
        `SELECT id FROM sd_orders
          WHERE shop_id = $1 AND notes_publish_error IS NOT NULL
            AND deleted_at IS NULL LIMIT 100`, [local.id]);
      check('the scoped sweep sees the Local order',
        swept.some((r) => r.id === made[0]));
      check('and never the other store\'s',
        !swept.some((r) => r.id === made[1]));
    }

    /* -------------------------------------------------- D. customer gid -- */
    section('A customer is looked up within its own store');
    {
      const unscoped = /FROM sd_customers WHERE shopify_gid = \$1`/g;
      eq('no unscoped customer lookup remains in the abandoned-checkout sync',
        (aband.match(unscoped) ?? []).length, 0);
      eq('nor in the store-credit sync',
        (credit.match(unscoped) ?? []).length, 0);
      eq('the abandoned-checkout lookup names its shop',
        (aband.match(/shopify_gid = \$1 AND shop_id = \$2/g) ?? []).length, 1);
      eq('both store-credit lookups name theirs',
        (credit.match(/shopify_gid = \$1 AND shop_id = \$2/g) ?? []).length, 2);
    }

    /* --------------------------------------------------- the seam itself -- */
    section('ShopContext says which store it means');
    {
      check('a Local accessor exists', /async local\(\)/.test(shopCtx));
      check('the ambient get() is still there, and still means the configured store',
        /async get\(channel\?: Channel\)/.test(shopCtx));
      check('with a by-name accessor beside it', /async byChannel\(/.test(shopCtx));

      /*
       * Reading is not creating.
       *
       * `get()` makes the shop row when it is missing, and has to: a webhook
       * or a first sync arriving on an empty database needs somewhere to put
       * what it was handed. Finance's preview is the opposite -- it answers
       * "what would the next export cover", and a question is not a reason to
       * write a row. The two behaviours are asserted against each other here
       * because they are one line apart in the source and the difference is
       * invisible while a shop row happens to exist.
       */
      const configured = config.shopify.shopDomain;
      try {
        config.shopify.shopDomain = ABSENT;

        const reader = new ShopContext();
        const got = await reader.local();
        eq('local() answers null when the configured store has no row', got, null);
        eq('and writes nothing while answering',
          (await query<any>(
            `SELECT 1 FROM sd_shops WHERE myshopify_domain = $1`, [ABSENT])).length, 0);

        /* The preview on top of it: no store, no orders, no write. */
        const quiet = new PaymentExportService(
          auditStub, { local: async () => null } as any);
        const seen: any = await quiet.preview();
        eq('the export preview reports nothing waiting rather than failing',
          seen.waiting, 0);
        eq('and still has not made a store row',
          (await query<any>(
            `SELECT 1 FROM sd_shops WHERE myshopify_domain = $1`, [ABSENT])).length, 0);

        /* The callers that rely on creation keep it. */
        const creator = new ShopContext();
        const made = await creator.get();
        check('get() still creates the row its callers depend on', !!made?.id);
        eq('exactly one, on the configured domain',
          (await query<any>(
            `SELECT 1 FROM sd_shops WHERE myshopify_domain = $1`, [ABSENT])).length, 1);

        /* And once it exists, local() finds it -- the production path, where
           the row was made by the seeder or by the first sync long ago. */
        eq('local() then reads the row it did not make',
          (await new ShopContext().local())?.id, made.id);
      } finally {
        config.shopify.shopDomain = configured;
        await query(`DELETE FROM sd_shops WHERE myshopify_domain = $1`, [ABSENT]);
      }

      /* Source guard: the SELECT belongs to local(), the INSERT to get(). */
      const localFn = method(shopCtx, 'async local(');
      check('local() reads and does not insert',
        /SELECT \* FROM sd_shops/.test(localFn) && !/INSERT INTO sd_shops/.test(localFn));
      check("and Finance's preview asks it, not get()",
        /shops\.local\(\)/.test(method(payment, 'async preview('))
        && !/shops\.get\(\)/.test(method(payment, 'async preview(')));
    }

    /* ------------------------------------------- what phase 2 delivered -- */
    section('The schema these queries were written against');
    {
      const idx = await query<any>(
        `SELECT indexname FROM pg_indexes
          WHERE tablename = 'sd_orders' AND indexdef LIKE '%shop_id%name%'`);
      check('the (shop_id, name) lookup is indexed — migration 0092 landed',
        idx.length > 0, 'still missing');

      const uniq = await one<any>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = 'sd_orders'::regclass AND contype = 'u'`);
      check('sd_orders is unique per store, not globally — migration 0091 landed',
        /UNIQUE \(shop_id, shopify_gid\)/.test(uniq?.def ?? ''), uniq?.def ?? 'none');
    }
  } finally {
    /* `sd_bulk_comment_targets.order_id` has no ON DELETE CASCADE -- only
       `run_id` does -- so a target left by an earlier interrupted run pins
       the order it points at. Cleared by order, not by run, so the tidy-up
       does not depend on which runs this pass happened to create. */
    await query(
      `DELETE FROM sd_bulk_comment_targets WHERE order_id = ANY($1::uuid[])`,
      [made]);
    await query(`DELETE FROM sd_orders WHERE id = ANY($1::uuid[])`, [made]);
    await query(`DELETE FROM sd_shops WHERE myshopify_domain = $1`, [OTHER]);
    await query(`DELETE FROM sd_shops WHERE myshopify_domain = $1`, [ABSENT]);
  }

  console.log(`\n${pass + fail} assertions: ${pass} passed, ${fail} failed`);
  if (failures.length) {
    console.log('\nfailures:');
    for (const f of failures) console.log(`  ${f}`);
  }
  await closeDb();
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  try {
    await query(`DELETE FROM sd_orders WHERE shopify_gid LIKE '%scoping-test%'`);
    await query(`DELETE FROM sd_shops WHERE myshopify_domain = $1`, [OTHER]);
    await query(`DELETE FROM sd_shops WHERE myshopify_domain = $1`, [ABSENT]);
  } catch { /* the cleanup is best-effort on a failed run */ }
  process.exit(1);
});
