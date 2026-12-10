# Turning on the Global store

**Written for: whoever enables the Global Shopify store on the production
host.**

Nothing in this document has been executed. Global is disabled, has no
credentials, no shop row and no app installation.

The order below is not arbitrary. Each step is checkable before the next one
costs anything, and three of them are refusals waiting to happen — which is
the point. A Global store that comes up wrong comes up *looking right*: a
healthy connection, a real plan, real scopes, and every order it syncs
written under the wrong shop id.

---

## 0. Before anything: what must exist

- The Phase 3/4/6 release deployed (`e33a882`, `c702356`, `f68b0c2`). No
  migrations; `0092` remains the last.
- A **separate custom app** created in the Global store's Shopify admin and
  installed there. Not the Local app, and not a copy of its credentials.
- Scopes on that app: `read_orders`, `read_all_orders`, `read_customers`,
  `read_products`, `read_inventory`, `read_fulfillments`.

`read_all_orders` must be requested explicitly in the app configuration.
Without it a backfill is silently truncated to sixty days — step 5 reports
whether it is held, so this is checkable rather than discovered later.

---

## 1. The variables

Append to `/etc/worood-hub/api.env` (`root:worood`, `0640`). **Add only
these lines. Change nothing else in the file.**

```
SHOPIFY_GLOBAL_SHOP_DOMAIN=<the-global-store>.myshopify.com
SHOPIFY_GLOBAL_CLIENT_ID=<client id>
SHOPIFY_GLOBAL_CLIENT_SECRET=<client secret>
SHOPIFY_GLOBAL_ENABLED=false
```

Same format as the existing lines: `NAME=value`, no quotes, no spaces around
`=`, no trailing whitespace.

`SHOPIFY_GLOBAL_CLIENT_SECRET` **doubles as the webhook HMAC key.** It is not
the access token. Confusing the two produces signatures that never verify and
an error that does not point at the cause.

Leave `ENABLED=false` for now. The API refuses to boot if it is `true` with
credentials missing, or if the Global domain equals Local's — both are
deliberate, and neither is a state worth reaching on a live host.

### What these do NOT do

Nothing above enables anything. With `ENABLED=false`:

- `storeForDomain` does not resolve the Global domain, so a webhook from it
  is **refused** rather than mis-filed.
- The registry refuses to build a Global client.
- The scheduler does not include Global.

That is the correct resting state until step 3.

---

## 2. Check the configuration without exposing it

```bash
curl -fsS -H "Authorization: Bearer $TOKEN" \
  https://hub.worood.co/api/v1/sales/admin/sync/stores | jq
```

Reports, per store: `enabled`, `shopDomain`, `apiVersion`, a **truncated**
client id, the secret as `present`/`missing`, and whether a `sd_shops` row
exists. No secret is printed, so this output is safe to paste into a ticket.

Expect Global: `enabled: false`, `clientSecret: "present"`,
`registered: false`.

**If `clientSecret` is `missing`, stop.** The variable did not reach the
process — check for a typo in the name, or that the API was restarted.

---

## 3. Enable

Set `SHOPIFY_GLOBAL_ENABLED=true` in `api.env`, then:

```bash
systemctl restart worood-hub-api.service
systemctl restart worood-hub-worker.service
curl -fsS --max-time 5 http://127.0.0.1:3000/api/v1/health && echo OK
```

Both processes read the file, so both need restarting; the worker is what
applies webhooks.

**If the API fails to start**, read the log before changing anything: the
boot checks refuse a Global store that is enabled without credentials, or one
whose domain equals Local's. Those messages name the problem exactly.

Re-run step 2. Global should now read `enabled: true`, `registered: false`.

---

## 4. Prove the credentials, and register the shop

```bash
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  https://hub.worood.co/api/v1/sales/admin/sync/stores/GLOBAL/connect | jq
```

This is the step with the check worth having. It pings Shopify with the
Global credentials and **refuses if the shop that answers is not the shop
configured** — which is what credentials pasted under the wrong block look
like. The refusal happens before anything is written, so a failure here
leaves no row behind.

On success it creates the `sd_shops` row with `channel = 'GLOBAL'`, taking
the name, currency and timezone from Shopify's own record rather than from
anything typed here. Timezone decides how every day is bucketed; currency
labels every money figure.

Read `hasReadAllOrders` in the response. **If it is `false`, fix the app's
scopes before step 6** — the backfill will otherwise import sixty days and
report success.

The call is idempotent: run it twice and the second run refreshes the row.

Confirm:

```sql
SELECT channel, myshopify_domain, currency_code, iana_timezone, is_active
  FROM sd_shops ORDER BY channel;
-- expect exactly two rows, one LOCAL and one GLOBAL, both active
```

More than one active row per channel makes `ShopContext.byChannel` refuse
every read and write for that channel, on purpose.

---

## 5. Webhooks

```bash
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  "https://hub.worood.co/api/v1/sales/admin/sync/webhooks/register?store=GLOBAL" | jq
```

One endpoint serves both stores. It does not need to be two: the ingress
reads the shop domain Shopify stamps on each delivery and verifies it against
that store's secret, so deliveries separate themselves on arrival rather than
by URL.

Verify a real delivery lands under the right shop:

```sql
SELECT s.channel, count(*)
  FROM sd_webhook_events e JOIN sd_shops s ON s.id = e.shop_id
 WHERE e.received_at > now() - interval '15 min'
 GROUP BY 1;
```

Any Global row proves the whole ingress path: the domain resolved, the Global
secret verified the signature, and the Global shop id was written.

```bash
journalctl -u worood-hub-api.service --since '15 min ago' --no-pager \
  | grep -i 'unrecognised shop domain' || echo 'none refused'
```

A refusal here means the configured domain and the sending domain differ.

---

## 6. History

```bash
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"store":"GLOBAL"}' \
  https://hub.worood.co/api/v1/sales/admin/sync/backfill | jq
```

Long-running and detached. Watch it:

```sql
SELECT s.channel, y.resource, y.status, y.records, y.last_ok_at, y.error
  FROM sd_sync_state y JOIN sd_shops s ON s.id = y.shop_id
 ORDER BY s.channel, y.resource;
```

Each store keeps its own watermarks — `sd_sync_state` was always keyed
`(shop_id, resource)` — so Global's import cannot disturb Local's.

---

## 7. Verify NEW ORDER, both stores

On the warehouse NEW ORDER screen:

1. **The store selector is required.** With none chosen the order box is
   disabled and the search is refused. There is deliberately no default:
   the same number exists in both stores, so a default would search the
   wrong one, succeed, and return a real order nothing could tell was wrong.
2. **Local, a known reference** — the lines come back as they always have,
   and the order shows a `Local` pill.
3. **Global, a known reference** — the lines come back, with a `Global` pill.
4. **A reference that exists in both** — each store returns *its own* order.
   This is the one to try deliberately if the two stores share any numbers.
5. **Post a Global order** and confirm the deduction:

```sql
SELECT m.global_order, m.national_order, l.name AS shelf, m.qty_out
  FROM wh_movements m
  LEFT JOIN wh_locations l ON l.id = m.location_id
 WHERE m.kind = 'NEW ORDER' AND COALESCE(m.global_order,'') <> ''
 ORDER BY m.posted_at DESC LIMIT 20;
-- every row must read shelf = 'Global'. Any 'Local' row means a Global
-- order spilled, which this release makes impossible -- investigate before
-- posting anything else.
```

6. **Short Global stock must be refused**, not topped up from Local, and
   must leave no partial deduction. Try an order larger than the Global
   shelf holds while Local holds plenty.

7. **Local still spills.** A Local order short on the Local shelf still
   draws the remainder from Global — shipped behaviour, deliberately
   preserved.

---

## 8. If it has to be turned off again

```
SHOPIFY_GLOBAL_ENABLED=false
```

then restart both services. This is safe and needs no migration or data
change:

- the registry stops building a Global client;
- the scheduler stops including Global;
- Global webhooks are refused at the door rather than mis-filed.

The `sd_shops` row and everything synced under it stay where they are, and
`channel` keeps them separable. **Do not delete the Global shop row** to
disable the store — orders, customers and refunds reference it, and the
composite keys `0091` added are what keep the two stores' Shopify ids apart.

If the subscriptions should stop too, remove them in the Global store's
Shopify admin, or uninstall the app there. Note that Shopify deletes a
subscription after eight consecutive delivery failures, so a store left
enabled-but-broken loses its subscriptions quietly — which is why step 3's
health check is not optional.
