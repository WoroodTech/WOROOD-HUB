/**
 * Applies webhook payloads to the mirror. Split from the controller because the
 * controller's decorator metadata references this class at decoration time, and
 * a single file would evaluate the reference before the class exists.
 */
import { Injectable, Logger } from '@nestjs/common';
import { query, one } from '../../../common/db';
import { config } from '../../../common/config';
import { ShopContext, SnapshotService } from '../analytics/snapshot.service';
import { Channel } from '../../../common/config';
import { redis, ShopifyService, ShopifyRegistry } from '../shopify/shopify.service';
import { SyncService } from '../sync/sync.service';
import { StoreCreditService } from '../sync/store-credit.service';

@Injectable()
export class WebhookProcessor {
  private readonly log = new Logger('WebhookProcessor');
  constructor(
    private shops: ShopContext,
    private snapshots: SnapshotService,
    private shopify: ShopifyService,
    private registry: ShopifyRegistry,
    private sync: SyncService,
    private credit: StoreCreditService,
  ) {}

  /**
   * Nudge whoever is going to do the work.
   *
   * Durability is not this method's job and never was: by the time it is
   * called the event is committed to PostgreSQL, and the worker finds it by
   * querying for it. Everything here is latency.
   *
   * Which is why the Redis push is best-effort. It used to be awaited, so a
   * Redis outage threw out of the controller and turned a webhook that WAS
   * durably stored into a 500 -- telling Shopify to redeliver something we
   * already had, during an incident, when the last thing the system needs is
   * more traffic.
   */
  async enqueue(eventId: string) {
    try {
      await redis().lpush('sales:webhooks', eventId);
    } catch (e: any) {
      this.log.warn(`could not nudge the queue for ${eventId} (stored anyway): ${e?.message ?? e}`);
    }

    /* Inline processing, while the worker is not the one doing it.
    
       This is the existing path and it stays the default, because turning it
       off before the worker runs would leave nothing processing webhooks at
       all. With the worker enabled it must NOT run: the worker claims events,
       this path does not, and the two together would process the same event
       twice with no claim between them. */
    if (!config.webhookWorker.enabled) {
      setImmediate(() => this.processOne(eventId).catch((e) =>
        this.log.error(`processing ${eventId} failed: ${e.message}`)));
    }
  }

  /**
   * Apply a payload. Public so the worker can run it between its own claim and
   * completion, rather than the worker owning a second copy of the dispatch.
   *
   * Returns false when the event is stale.
   */
  applyEvent(
    topic: string, payload: any, triggeredAt: any, shopId?: string,
  ): Promise<boolean> {
    return this.apply(topic, payload, triggeredAt, shopId);
  }

  /**
   * Everything outside the mirror: tell the browsers, refresh the figures, and
   * re-read the order in full.
   *
   * Extracted so the worker runs exactly the same steps in the same order, and
   * so both callers place them after the event has been recorded as finished.
   * None of it is allowed to fail the event -- it has already been applied, and
   * these are improvements on top.
   */
  async announce(topic: string, payload: any, shopId?: string) {
    /* The store this event was recorded under -- not whichever store the
       process happens to be configured with.
     *
     * Hydration calls Shopify back for the full order. Asked of the wrong
     * store, that read either finds nothing -- leaving a Global order
     * permanently without its line items, because the reconciliation that is
     * supposed to fill them in was equally Local-only -- or, where both stores
     * have issued an order with the same numeric id, finds a different
     * merchant's order and writes it over this one. Order ids are allocated
     * per shop, so the collision is ordinary rather than unlikely.
     *
     * Takes the id rather than the channel so it reads the same as
     * `applyEvent`, whose fourth argument is the same value from the same row. */
    const channel = await this.shops.channelOf(shopId);
    await this.publish('order');

    /* The mirror is now current; the snapshots are not, and the dashboard
       reads the snapshots. Without this the order appears in the orders
       table immediately and in the headline figures at the top of the next
       hour -- which reads as the dashboard being broken rather than as two
       tables refreshing on different clocks.

       Debounced inside scheduleRefresh, so a burst of orders produces one
       ShopifyQL round trip rather than one per order. Only order and refund
       events move a figure; a customer's phone number changing does not. */
    if (topic.startsWith('orders/') || topic === 'refunds/create') {
      this.snapshots.scheduleRefresh();
    }

    /* Then fetch the order in full and apply that on top.
     *
     * A webhook payload is a snapshot of one moment, and for `orders/create`
     * that moment is often before the order is finished being assembled:
     * line items added in a second step, a customer attached after, payment
     * captured later still. The row therefore appeared with no items, no
     * customer and nothing collected, and filled in over the following
     * minutes as `orders/updated` and `orders/paid` arrived. Correct, and it
     * reads like a bug.
     *
     * One GraphQL read gives the whole order at once. It runs after the
     * payload has already been applied, not instead of it, so a failed
     * fetch -- a network blip, or the protected-customer-data denial that
     * already affects the backfill -- costs richness rather than the record.
     *
     * Paid and cancelled are here too, and their absence was a real gap.
     * Hydration re-reads the order and pushes it through `upsertOrders`,
     * which is also what recomputes the customer's lifetime spend. Lifetime
     * spend sums `net_payment` -- money actually collected -- and
     * `orders/paid` is precisely the event where that changes. */
    if (topic === 'orders/create' || topic === 'orders/updated'
        || topic === 'orders/paid' || topic === 'orders/cancelled') {
      await this.hydrateWithRetry(payload, topic, channel);
    }
  }

  async processOne(eventId: string) {
    const ev = await one(`SELECT * FROM sd_webhook_events WHERE id = $1`, [eventId]);
    if (!ev || ev.status === 'PROCESSED') return;

    let applied: boolean;
    try {
      applied = await this.apply(ev.topic, ev.payload, ev.triggered_at, ev.shop_id);
      await query(
        `UPDATE sd_webhook_events SET status = $2, processed_at = now(), attempts = attempts + 1
          WHERE id = $1`, [eventId, applied ? 'PROCESSED' : 'STALE']);
    } catch (e: any) {
      await query(
        `UPDATE sd_webhook_events SET status = 'FAILED', attempts = attempts + 1, error = $2
          WHERE id = $1`, [eventId, String(e.message).slice(0, 500)]);
      throw e;
    }

    /* Announcing is outside the block that records a failure, and the
       difference is not cosmetic.
    
       It used to be inside. So a Redis outage -- a notification with no payload,
       telling browsers something they will find out anyway -- threw after the
       event had already been applied and written PROCESSED, and the catch
       overwrote that with FAILED. The order was in the mirror and the row said
       it had not been done, which with the worker running means it is picked up
       and applied all over again.
    
       Nothing after the status write may change the event's fate. It is
       finished; what remains is telling people about it. */
    if (applied) {
      await this.announce(ev.topic, ev.payload, ev.shop_id).catch((e) =>
        this.log.warn(`event=${eventId} announce failed (already processed): ${e?.message ?? e}`));
    }
  }

  /**
   * Returns false when the event is stale. Shopify guarantees no ordering, so a
   * later event can arrive first: every write applies only if the payload is at
   * least as new as what is already stored.
   */
  private async apply(
    topic: string, payload: any, triggeredAt: Date | null, shopId?: string,
  ): Promise<boolean> {
    /* Which store this belongs to is already decided and already recorded:
       the ingress verified the delivery against one store's secret and wrote
       that store's id onto the event row. Re-deriving it here would be a
       second, independent guess that can disagree with the first.

       The fallback exists for callers from before there were two stores --
       `applyEvent` without an id -- and resolves to Local exactly as it did. */
    const sid = shopId ?? (await this.shops.get()).id;
    if (topic === 'shop/update') return this.applyShopUpdate(sid);
    if (topic === 'app/uninstalled') return this.applyUninstall(sid);
    if (topic === 'customers/delete') return this.applyCustomerDeletion(sid, payload);
    if (topic.startsWith('customers/')) return this.applyCustomer(sid, payload);
    if (topic.startsWith('checkouts/')) return this.applyCheckout(sid, topic, payload);
    if (topic === 'orders/delete') return this.applyOrderDeletion(sid, payload);
    if (topic.startsWith('orders/')) return this.applyOrder(sid, payload, triggeredAt);
    if (topic === 'refunds/create') return this.applyRefund(sid, payload);
    return true;
  }

  /**
   * An order removed in the Shopify admin.
   *
   * Soft, not hard. A deleted order still has to resolve to a name in the audit
   * log and in any figure computed before it went, and the row is the only
   * place that history lives -- Shopify will not serve it again. The read paths
   * filter on `deleted_at IS NULL`, so it disappears from the dashboard while
   * remaining answerable.
   *
   * The payload for this topic is a stub: an id and little else. That is all
   * that is needed, and it is why this cannot go through `applyOrder`, which
   * expects a whole order and would null out every column it did not find.
   */
  /**
   * Re-read one order from Shopify and push it through the same path the
   * backfill and reconciliation use, so an order written by a webhook and one
   * written by a bulk export are the same row built the same way.
   *
   * Deliberately not selecting the protected customer fields here. The webhook
   * payload already carried the customer and has been applied; asking for them
   * again risks the whole read being denied and losing the line items with it.
   */
  /**
   * Hydration, retried, because more depends on it than was intended.
   *
   * Line items are written only by `upsertOrders` -- the webhook's own order
   * write does not touch them -- so hydration is the sole path by which an
   * order arriving through a webhook gets its contents. A single failure left
   * the order in the mirror showing zero items until reconciliation happened to
   * revisit it, which is the "ITEMS 0" seen on the orders page.
   *
   * Writing a second line-item path into the webhook handler would fix the
   * symptom and create the real problem: two places writing one table, which is
   * how orders_count and first_order_at went wrong. So the single path is made
   * reliable instead.
   *
   * Three attempts over about fifteen seconds, then give up and leave it to
   * reconciliation -- which is what the fifteen-minute sweep is for. The retry
   * covers a blip; it is not a substitute for the safety net.
   */
  private async hydrateWithRetry(
    payload: any, topic: string, channel: Channel = 'LOCAL',
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.hydrate(payload, channel);
        return;
      } catch (e: any) {
        if (attempt === 2) {
          this.log.warn(
            `could not hydrate ${topic} after 3 attempts (${e?.message ?? e}) — ` +
            `the order is mirrored but its line items are not; reconciliation will fill them in`);
          return;
        }
        await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
      }
    }
  }

  private async hydrate(payload: any, channel: Channel = 'LOCAL'): Promise<void> {
    const source = this.registry.for(channel);
    if (source.kind !== 'live') return;
    const gid = payload?.admin_graphql_api_id;
    if (!gid) return;

    const data = await source.graphql<any>(
      `query($id: ID!) {
         node(id: $id) {
           ... on Order {
             id name createdAt processedAt updatedAt cancelledAt cancelReason test
             displayFinancialStatus displayFulfillmentStatus sourceName tags
             currencyCode presentmentCurrencyCode
             totalPriceSet          { shopMoney { amount } presentmentMoney { amount } }
             currentTotalPriceSet   { shopMoney { amount } }
             subtotalPriceSet       { shopMoney { amount } }
             currentSubtotalPriceSet{ shopMoney { amount } }
             totalDiscountsSet      { shopMoney { amount } }
             totalTaxSet            { shopMoney { amount } }
             totalShippingPriceSet  { shopMoney { amount } }
             totalRefundedSet       { shopMoney { amount } }
             netPaymentSet          { shopMoney { amount } }
             totalOutstandingSet    { shopMoney { amount } }
             lineItems(first: 100) {
               # Whether 100 is all of them. Without this the reconciliation
               # and hydration reads cannot tell a complete list from a
               # truncated one, and the prune in upsertOrders deletes every
               # line past the hundredth.
               pageInfo { hasNextPage }
               nodes {
               id title sku quantity currentQuantity
               product { id } variant { id title }
               originalTotalSet   { shopMoney { amount } }
               discountedTotalSet { shopMoney { amount } }
             } }
             refunds { id createdAt totalRefundedSet { shopMoney { amount } } }
           }
         }
       }`, { id: String(gid) });

    const node = data?.node;
    if (!node?.id) return;
    await this.sync.upsertOrders([node], channel);
    await this.publish('order');
  }

  /**
   * A customer removed in Shopify.
   *
   * Soft, like the order equivalent: their orders still have to resolve to
   * somebody, and the row is the only place that name survives. What changes is
   * that they stop being counted -- every customer figure is a ratio over the
   * base, so leaving them in quietly skews all of them.
   *
   * The payload is a stub, which is why this cannot go through `applyCustomer`
   * -- that expects a whole customer and would null every column it did not
   * find.
   */
  /**
   * The shop's own settings changed.
   *
   * The payload carries them, but they are re-read from Shopify instead: the
   * webhook body arrives in the REST resource shape and the fields do not line
   * up with the GraphQL ones the sync already knows how to write. One extra
   * call, on an event that fires rarely, in exchange for one code path.
   *
   * This matters more than it looks. Timezone decides how every ShopifyQL query
   * buckets a day, and currency labels every money figure on every dashboard.
   */
  private async applyShopUpdate(shopId: string): Promise<boolean> {
    const before = await one<any>(`SELECT * FROM sd_shops WHERE id = $1`, [shopId]);
    if (!before) return true;
    /* Re-read from the store that actually changed. Reading Local's settings
       in response to Global's shop/update would compare one store's currency
       and timezone against the other's and write the answer onto the wrong
       row -- and timezone decides how every day is bucketed. */
    const after = await this.sync.syncShopSettings(before.channel);
    if (after.timezone !== before.iana_timezone || after.currency !== before.currency_code) {
      this.log.warn(
        `shop settings changed: ${before.currency_code}/${before.iana_timezone} → ` +
        `${after.currency}/${after.timezone}. Snapshots captured before now were ` +
        `aggregated on the old timezone; a full re-capture is advisable.`);
      // Recapture on the new settings rather than leaving mixed history.
      this.snapshots.scheduleRefresh(5_000);
    }
    return true;
  }

  /**
   * The app was removed from the store.
   *
   * Every subscription goes with it, so this is the last delivery that will
   * ever arrive. Nothing can be done about it from here -- the point is to say
   * so, loudly, while there is still a message to say it in. Otherwise the
   * dashboards keep rendering the last figures they had and look healthy for
   * as long as anyone cares to read them.
   */
  private async applyUninstall(shopId: string): Promise<boolean> {
    this.log.error(
      `The Shopify app has been uninstalled from shop ${shopId}. No further ` +
      'webhooks will arrive for it and every sync against it will fail from ' +
      'now on. The dashboards will keep showing the last data they received.');
    /* This store's sync state. `(SELECT id FROM sd_shops LIMIT 1)` used to be
       an exact synonym for "the shop", and stopped being one the moment a
       second row could exist: one store being uninstalled would have marked
       whichever row happened to come back first as dead, which can be the
       store that is still working. */
    await query(
      `UPDATE sd_sync_state SET status = 'ERROR',
              error = 'App uninstalled from Shopify'
        WHERE shop_id = $1`, [shopId]);
    return true;
  }

  private async applyCustomerDeletion(shopId: string, payload: any): Promise<boolean> {
    const gid = payload?.admin_graphql_api_id ?? payload?.id;
    if (!gid) return false;
    /* Scoped by shop. A Shopify gid is unique within a store and says nothing
       across stores, which is why 0091 made the key composite -- an unscoped
       match here would delete the other store's customer, and the row would
       look like an ordinary deletion afterwards. */
    const res = await query(
      `UPDATE sd_customers SET deleted_at = now()
        WHERE shop_id = $1 AND shopify_gid = $2 AND deleted_at IS NULL
        RETURNING id`, [shopId, String(gid)]);
    if (res.length) this.log.log(`customer ${gid} deleted in Shopify — mirrored as removed`);
    return true;
  }

  /**
   * A checkout created, updated or deleted.
   *
   * Only abandoned ones are of interest, and Shopify's definition of abandoned
   * -- contact details entered, purchase not completed -- is not something the
   * payload states directly. So rather than reasoning about it here, the
   * targeted pull is left to the thirty-minute sweep and this only handles the
   * two things a webhook can settle on its own: a checkout that completed, and
   * one that was deleted.
   *
   * Completion is the valuable half. It is what turns an abandonment into a
   * recovery, and it is the figure the whole dashboard turns on -- waiting half
   * an hour to learn that someone came back would make the recovery rate
   * lag exactly when someone is watching it.
   */
  private async applyCheckout(
    shopId: string, topic: string, payload: any,
  ): Promise<boolean> {
    const gid = payload?.admin_graphql_api_id;
    if (!gid) return true;

    if (topic === 'checkouts/delete') {
      await query(
        `DELETE FROM sd_abandoned_checkouts WHERE shop_id = $1 AND shopify_gid = $2`,
        [shopId, String(gid)]);
      return true;
    }

    // completed_at arriving means the customer came back and bought.
    if (payload.completed_at) {
      const res = await query(
        `UPDATE sd_abandoned_checkouts
            SET completed_at = COALESCE(completed_at, $3), shopify_updated_at = now()
          WHERE shop_id = $1 AND shopify_gid = $2 RETURNING id`,
        [shopId, String(gid), payload.completed_at]);
      if (res.length) this.log.log(`checkout ${gid} recovered`);
    }
    return true;
  }

  private async applyOrderDeletion(shopId: string, payload: any): Promise<boolean> {
    const gid = payload?.admin_graphql_api_id ?? payload?.id;
    if (!gid) return false;

    const res = await query(
      `UPDATE sd_orders SET deleted_at = now()
        WHERE shop_id = $1 AND shopify_gid = $2 AND deleted_at IS NULL
        RETURNING id`, [shopId, String(gid)]);

    if (res.length) {
      this.log.log(`order ${gid} deleted in Shopify — mirrored as removed`);
      /* The order is excluded from every figure now, and lifetime spend is a
         stored sum rather than a live one -- so it has to be told. Otherwise a
         deleted order keeps contributing to the customer's spend indefinitely,
         which is the one place a soft delete can still be counted. */
      const owner = await one(
        `SELECT customer_id FROM sd_orders WHERE shop_id = $1 AND shopify_gid = $2`,
        [shopId, String(gid)]);
      if (owner?.customer_id) {
        await this.sync.refreshCustomerSpend([owner.customer_id]);
      }
    }
    return true;
  }

  private async applyOrder(shopId: string, o: any, triggeredAt: Date | null): Promise<boolean> {
    const gid = o.admin_graphql_api_id ?? o.id;
    const updatedAt = new Date(o.updated_at ?? triggeredAt ?? Date.now());

    /* Scoped: the staleness comparison must be against THIS store's copy of
       the order. Against the other store's, an unrelated order sharing the gid
       decides whether this payload is applied or silently dropped. */
    const existing = await one(
      `SELECT id, shopify_updated_at FROM sd_orders
        WHERE shop_id = $1 AND shopify_gid = $2`, [shopId, String(gid)]);
    if (existing && new Date(existing.shopify_updated_at) > updatedAt) {
      return false; // stale: recorded and discarded, not applied
    }

    const money = (v: any) => (v == null ? 0 : parseFloat(String(v)));
    const applied = await this.writeOrder(shopId, o, gid, updatedAt, money);

    /* Refresh the customer's statistics here rather than leaving it to
       hydration.
    
       Hydration is best-effort and catches its own errors, by design -- losing
       richness is better than losing the record. But that made every customer
       figure depend on an optional step succeeding: a failed hydrate left the
       order updated and orders_count, first_order_at and total_spent frozen
       until reconciliation happened to touch the same order again.
    
       This path writes the order, so this path owns the consequences. */
    const owner = await one(
      `SELECT customer_id FROM sd_orders WHERE shopify_gid = $1`, [String(gid)]);
    if (owner?.customer_id) {
      await this.sync.refreshCustomerSpend([owner.customer_id]).catch((e) =>
        this.log.warn(`could not refresh customer stats: ${e?.message ?? e}`));
    }
    return applied;
  }

  private async writeOrder(
    shopId: string, o: any, gid: any, updatedAt: Date, money: (v: any) => number,
  ): Promise<boolean> {
    const applied = await query<{ id: string }>(
      `INSERT INTO sd_orders (shop_id, shopify_gid, name, order_number, shopify_created_at,
          processed_at, cancelled_at, cancel_reason, shopify_updated_at, test,
          financial_status, fulfillment_status, source_name, currency_code,
          total_price, current_total_price, subtotal_price, total_discounts, total_tax,
          total_shipping, total_refunded, net_payment, total_outstanding,
          ship_city, ship_province, ship_country)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
       ON CONFLICT (shop_id, shopify_gid) DO UPDATE SET
         name = EXCLUDED.name, cancelled_at = EXCLUDED.cancelled_at,
         cancel_reason = EXCLUDED.cancel_reason,
         shopify_updated_at = EXCLUDED.shopify_updated_at,
         financial_status = EXCLUDED.financial_status,
         fulfillment_status = EXCLUDED.fulfillment_status,
         total_price = EXCLUDED.total_price,
         current_total_price = EXCLUDED.current_total_price,
         total_refunded = EXCLUDED.total_refunded,
         net_payment = EXCLUDED.net_payment,
         total_outstanding = EXCLUDED.total_outstanding
       -- The ordering guard, where the row is locked rather than where it was
       -- read.
       --
       -- applyOrder reads the stored timestamp a moment earlier and compares
       -- in JavaScript, which is sound only if nothing writes in between.
       -- Reconciliation does: it can commit a later version of the same order
       -- between that read and this statement, and an unconditional update then
       -- walks shopify_updated_at backwards over it. That does not heal --
       -- reconciliation has already moved its watermark past the version it
       -- wrote, so the newer data is never fetched again once the overlap has
       -- passed, and the mirror keeps the older figures indefinitely.
       --
       -- Equal timestamps still write, so replaying a delivery stays possible.
       WHERE EXCLUDED.shopify_updated_at >= sd_orders.shopify_updated_at
       RETURNING id`,
      [shopId, String(gid), o.name ?? `#${o.order_number}`, o.order_number ?? null,
       new Date(o.created_at ?? Date.now()), o.processed_at ?? null,
       o.cancelled_at ?? null, o.cancel_reason ?? null, updatedAt, !!o.test,
       o.financial_status?.toUpperCase() ?? null, o.fulfillment_status?.toUpperCase() ?? null,
       o.source_name ?? null, o.currency ?? 'EGP',
       money(o.total_price), money(o.current_total_price ?? o.total_price),
       money(o.subtotal_price), money(o.total_discounts), money(o.total_tax),
       money(o.total_shipping_price_set?.shop_money?.amount), money(o.total_refunded ?? 0),
       money(o.net_payment ?? 0), money(o.total_outstanding ?? 0),
       o.shipping_address?.city ?? null, o.shipping_address?.province ?? null,
       o.shipping_address?.country ?? null]);

    /* What the database actually did, not what we hoped.
    
       Returning `true` unconditionally meant a delivery the guard refused was
       still recorded PROCESSED. The caller already distinguishes STALE and
       handles it; it was simply never told. */
    return applied.length > 0;
  }

  private async applyCustomer(shopId: string, c: any): Promise<boolean> {
    const gid = c.admin_graphql_api_id ?? c.id;
    /* Identity only. `orders_count` and `total_spent` are seeded on insert so a
       brand-new customer is not zero for a moment, and are deliberately NOT
       updated on conflict.
    
       Shopify counts on its own basis; every customer figure here excludes
       test, cancelled and deleted orders. Letting this payload overwrite them
       would undo whatever `refreshCustomerSpend` last computed, and the two
       would take turns winning depending on which webhook arrived last -- a
       repeat-purchase rate that changes when a customer edits their phone
       number is the kind of wrong nobody thinks to look for. */
    await query(
      `INSERT INTO sd_customers (shop_id, shopify_gid, orders_count, total_spent,
          display_name, email, phone, shopify_created_at, shopify_updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (shop_id, shopify_gid) DO UPDATE SET
         display_name = EXCLUDED.display_name, email = EXCLUDED.email,
         phone = EXCLUDED.phone, shopify_updated_at = EXCLUDED.shopify_updated_at`,
      [shopId, String(gid), c.orders_count ?? 0, parseFloat(c.total_spent ?? '0'),
       [c.first_name, c.last_name].filter(Boolean).join(' ') || null,
       c.email ?? null, c.phone ?? null,
       c.created_at ?? null, c.updated_at ?? new Date()]);
    return true;
  }

  /**
   * A refund recorded against an order.
   *
   * The payload describes the *refund*, not the order: amounts, transactions
   * and an `order_id`, and no customer. It is written to `sd_refunds` and
   * nothing else here -- deliberately, because applying a refund payload to an
   * order row would null every order column it does not carry.
   *
   * The order's own money columns matter as much as the refund row, though:
   * `net_payment` is what has actually been collected, and a refund reduces it.
   * Shopify sends `orders/updated` alongside, but the two can arrive in either
   * order and the update may be the one that loses the race. So the order is
   * re-read after the refund is stored, which settles both the money and the
   * financial status regardless of delivery order.
   */
  private async applyRefund(shopId: string, r: any): Promise<boolean> {
    /* A suffix match on the numeric order id, scoped to this store. The LIKE
       was already loose -- it matches any gid ending in those digits -- and
       across two stores it becomes loose enough to attach one store's refund
       to the other store's order. shop_id is what makes it a single answer. */
    const order = await one(
      `SELECT id, shopify_gid FROM sd_orders
        WHERE shop_id = $1 AND shopify_gid LIKE '%' || $2`,
      [shopId, String(r.order_id)]);
    if (!order) return true;

    await query(
      `INSERT INTO sd_refunds (order_id, shopify_gid, total_refunded, shopify_created_at, note)
       -- Corrective: a refund amount can be adjusted after it is recorded, and
       -- DO NOTHING would freeze whichever value arrived first.
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (order_id, shopify_gid) DO UPDATE SET
         total_refunded = EXCLUDED.total_refunded, note = EXCLUDED.note`,
      [order.id, String(r.admin_graphql_api_id ?? r.id),
       parseFloat(r.total_refunded ?? '0'), r.created_at ?? new Date(), r.note ?? null]);

    await this.hydrate({ admin_graphql_api_id: order.shopify_gid }).catch((e) =>
      this.log.warn(`could not re-read order after refund: ${e?.message ?? e}`));

    /* A refund is the main way store credit comes into existence -- a return
       taken as credit rather than cash. The full export runs nightly, which
       would leave a credit issued this morning invisible until tomorrow, so the
       one customer involved is refreshed now. Cheap: one customer, not 37,000. */
    const owner = await one(
      `SELECT c.shopify_gid FROM sd_orders o
         JOIN sd_customers c ON c.id = o.customer_id
        WHERE o.id = $1`, [order.id]);
    if (owner?.shopify_gid) {
      await this.credit.syncCustomer(owner.shopify_gid).catch((e) =>
        this.log.warn(`could not refresh store credit after refund: ${e?.message ?? e}`));
    }

    return true;
  }

  /** Invalidation signals only, never data: no path may bypass the permission
   *  layer, and no customer data ever travels over a socket. */
  /**
   * Tell any open dashboard that something moved.
   *
   * Carries no data -- the browser refetches -- so a lost notification costs
   * one stale screen until the next event or the next poll, and a duplicate
   * costs one extra refetch. Neither is worth failing anything over, which is
   * why this swallows rather than throws: every caller reaches it only after
   * the work is already durable, and an unreachable Redis is a reason to log,
   * not a reason to undo.
   */
  private async publish(reason: 'order' | 'refund' | 'snapshot' | 'reconciliation') {
    try {
      await redis().publish('sales:events', JSON.stringify({
        type: 'metrics:changed', widgetKeys: ['*'], reason, at: new Date().toISOString(),
      }));
    } catch (e: any) {
      this.log.warn(`could not notify dashboards (${reason}): ${e?.message ?? e}`);
    }
  }
}