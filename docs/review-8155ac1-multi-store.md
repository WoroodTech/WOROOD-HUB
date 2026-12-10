# Review request — `8155ac1`, multi-store phase 2

**No independent review has taken place.** This package was written by the
same author as the commit, to make one possible. Nothing in it should be read
as a second opinion.

**Branch:** `sales/multi-store-registry`, local only — not pushed, no PR.
**Base:** `worood-hub` at `08b03a6`.
**Shape:** 15 files, +1,100 lines or so, one commit.

## What the change is for

WOROOD runs one Shopify store today. It is adding a second — a Global store
alongside the Local one — and both will share one Orders system and one
NEW ORDER workflow. This commit does not connect the second store. It makes
having one possible, and deliberately lands while there is still exactly one
store in the database, because that is the only time most of it is cheap to
undo.

Please read it as a change to a **live single-store system** that must behave
identically afterwards, not as a feature.

## The five things worth your time

### 1. `0091_gid_unique_per_store.sql` — and what rollback means

Seven tables declare `shopify_gid text NOT NULL UNIQUE`. Shopify numbers each
shop's objects from its own sequence, so one gid is an ordinary id in **both**
stores. The migration moves uniqueness to a pair:

| Table | New key |
|---|---|
| `sd_customers`, `sd_orders`, `sd_products`, `sd_abandoned_checkouts`, `sd_store_credit_transactions` | `(shop_id, shopify_gid)` |
| `sd_order_line_items`, `sd_refunds` | `(order_id, shopify_gid)` |

The last two have no `shop_id`. `order_id` is already a uuid of ours and is
store-unique on its own, so the pair is tighter and needs no new column.
**Is that reasoning sound to you, or would you rather they carried `shop_id`
for symmetry?**

The migration finds each constraint **by shape, not by name** — the
single-column unique on `shopify_gid` — because these were created by an
inline `UNIQUE` and Postgres named them itself. **Please check the catalogue
query actually selects what it claims to**, including the re-run guard that
compares sorted column-name arrays.

**Rollback is the part to push on.** There is no down-migration, on purpose:

- Reverting to a single-column unique would **fail outright** once two stores
  hold the same gid, and **succeed silently** while only one store exists —
  i.e. it works exactly when it hides the problem and breaks exactly when you
  need it.
- `release.sh` rolls back on a failed health check by swapping the symlink and
  restarting the API **and** the worker on the previous release. **The
  migration does not roll back with it.** That leaves the old build, which
  still says `ON CONFLICT (shopify_gid)`, running against the new schema —
  permanently, not briefly.
- The stated recovery is forward: code and migration come out together as a
  new release, which is only safe while no second store exists.

**Does "recovery is forward only" meet your bar for a production schema
change, and is the deploy document's mitigation enough?** See
`deploy/0091-worker-sequence.md`.

### 2. The nine upsert targets

`ON CONFLICT` does not guess. The instant `0091` commits, every
`ON CONFLICT (shopify_gid)` matches nothing and Postgres raises — at the
moment an order is being written. So the nine upserts move in the **same
commit**, and cannot ship apart in either direction.

| File | Line | Table | Target |
|---|---|---|---|
| `sync/sync.service.ts` | 169 | `sd_customers` | `(shop_id, shopify_gid)` |
| `sync/sync.service.ts` | 197 | `sd_orders` | `(shop_id, shopify_gid)` |
| `sync/sync.service.ts` | 363 | `sd_order_line_items` | `(order_id, shopify_gid)` |
| `sync/sync.service.ts` | 420 | `sd_refunds` | `(order_id, shopify_gid)` |
| `sync/abandoned-checkout.service.ts` | 166 | `sd_abandoned_checkouts` | `(shop_id, shopify_gid)` |
| `sync/store-credit.service.ts` | 168 | `sd_store_credit_transactions` | `(shop_id, shopify_gid)` |
| `webhooks/webhook-processor.ts` | 445 | `sd_orders` | `(shop_id, shopify_gid)` |
| `webhooks/webhook-processor.ts` | 507 | `sd_customers` | `(shop_id, shopify_gid)` |
| `webhooks/webhook-processor.ts` | 543 | `sd_refunds` | `(order_id, shopify_gid)` |

`test/multi-store-registry.test.ts` reads every `ON CONFLICT` target out of
the source and asks `pg_constraint` whether a constraint matches those exact
columns, rather than checking against a list in the test. **Worth confirming
that check is not vacuous** — it also handles the `ON CONFLICT ON CONSTRAINT`
form, and asserts it found nine.

**What this closes is worse than a collision.** Because all nine are
`DO UPDATE`, a second store's order sharing a gid would not have been
rejected — it would have been treated as an *update* to the first store's
order and overwritten it in place: different customer, total and currency,
still under the first store's `shop_id`, still well-formed afterwards.

### 3. `ShopifyRegistry` — credential isolation

`ShopifyService` is untouched and remains the Local client. The registry sits
beside it and hands it back for `LOCAL`. `TokenManager`, `CostGovernor` and
`LiveShopifySource` now take a `StoreConfig` defaulting to Local, marked
`@Optional()` so Nest keeps constructing exactly the singletons it always did.
There is no second integration — a fix to retries or the cost governor reaches
both stores.

Isolation is a property of the parts rather than a rule to remember:

```
TokenManager:  `sales:shopify:token:${store.shopDomain}`   (was already domain-keyed)
CostGovernor:  `sales:shopify:bucket:${store.shopDomain}`  (was global — changed)
ShopifyHealthTracker: one instance per store
```

**The cost-bucket key change deserves a look.** Shopify meters per store, so a
shared bucket would have had each store's spending count against the other's
budget. The side effect is that the Local bucket resets once on deploy and
refills — judged harmless. **Agree?**

Global is off unless `SHOPIFY_GLOBAL_ENABLED=true` **and** a domain is set.
All Global credential fields default to `''`, never to Local's — a Global
store inheriting Local credentials would talk to the Local shop while
believing it was Global. Two boot checks refuse to start: enabled without
credentials, and a Global domain equal to Local's. **Please check these cannot
fire on the current production environment**, where none of the
`SHOPIFY_GLOBAL_*` variables are set.

### 4. `ShopContext.byChannel`

| Matches | Behaviour |
|---|---|
| 0 | `null`. `get(channel)` converts that to a thrown error |
| 1 | returns it; `LOCAL` answers from the existing domain-keyed cache first |
| >1 | **throws**, naming the count and every domain |

`0090` originally made `channel` uniquely indexed. That broke eight suites,
which create an isolated fixture store with their own domain precisely so they
do not touch the real one — a unique channel would have forced each of them to
claim to be the Global store in order to exist. The index is now plain and the
ambiguity is caught in code instead.

**Two questions.** Is moving an invariant out of the database and into one
method acceptable here? And is the `>1` throw reachable in production, given
that `clientFor` looks a shop up by id and `byChannel('LOCAL')` short-circuits
to the cache?

### 5. Order-notes routing

Phase 1 left a block marked `TEMPORARY` that *refused* an order belonging to
another store, with a note saying refusing was not the intended behaviour and
must not survive the registry. It has not: `clientFor(order.shop_id)` resolves
the owning store's client and both Shopify calls go through it.

`ShopifyService` and `ShopContext` were **removed from the constructor** — an
injected Local client sitting beside a routing decision is a standing
invitation to publish to the wrong shop. A store that cannot be reached still
stops and records why rather than falling back.

`retryFailed` now shares its 100-row ceiling across active stores rather than
spending it all on whichever has most failures. **Is `floor(100 / n)` per
store the behaviour you would want, or should it stay 100 overall?**

## Verification already done (by the author)

- Disposable database built from these migrations: 92 applied, all seven
  composites present, no single-column unique on `shopify_gid` anywhere, no
  foreign key depending on any of them. Dropped afterwards.
- `multi-store-registry.test.ts` 63 assertions, `multi-store-scoping.test.ts`
  45, `new-order-allocation.test.ts` 20 — all passing.
- Full sweep: 71 suites, 2,831 passed, 22 failed, 8 with no assertions. The 22
  failures are **byte-identical** to the pre-change baseline, suite by suite.
- API build and web `tsc -b` clean; Nest resolves the full graph at boot.

## Known gaps, stated rather than hidden

- **Production schema not re-confirmed.** AWS SSM is signed out. The facts
  `0091` rests on come from an earlier read-only check in the same session.
- **`sd_payment_exports` has no `shop_id`**, so the Finance export watermark
  is global. Correct while the export is Local-only; accepted as a
  requirement for the future Global settlement phase.
- **NEW ORDER is not store-aware yet** (phase 4). Two specific gaps, both
  pinned by failing-when-fixed assertions in `new-order-allocation.test.ts`:
  `OrdersService.lookup()` matches an order name with **no `shop_id`** and
  breaks ties by date; and the Local/Global market is derived from
  `currency_code === 'EGP'`, which then picks the shelf — contrary to the
  stated requirement that store identity and allocation never come from
  currency.
- **Global allocation is still a preference, not a fence.** A short Global
  order spills onto Local today. Reversing that is phase 4 and is intended.
