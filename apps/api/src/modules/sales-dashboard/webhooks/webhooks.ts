/**
 * Shopify webhook receipt and application.
 *
 * Five properties of Shopify's delivery drive every decision here:
 *   1. The whole request must be answered within five seconds.
 *   2. Delivery is NOT guaranteed -- reconciliation is the source of truth.
 *   3. Ordering is NOT guaranteed, within or across topics.
 *   4. Duplicates happen.
 *   5. After eight consecutive failures Shopify DELETES the subscription.
 */
import {
  CanActivate, Controller, ExecutionContext, HttpCode, Injectable, Logger,
  Post, Req, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { stores, type Channel, type StoreConfig } from '../../../common/config';
import { Public } from '../../../common/auth';
import { query, one } from '../../../common/db';
import { ShopContext } from '../analytics/snapshot.service';
import { WebhookProcessor } from './webhook-processor';

// Re-exported so existing imports keep working; the list itself lives in
// topics.ts, which has no dependencies of its own.
export { WEBHOOK_TOPICS } from './topics';

/** GraphQL enum names are not derivable from the topic strings by any
 *  consistent rule -- note ORDERS_CREATE against ORDERS_UPDATED. */
export const TOPIC_ENUMS: Record<string, string> = {
  'orders/create': 'ORDERS_CREATE',
  'orders/updated': 'ORDERS_UPDATED',
  'orders/paid': 'ORDERS_PAID',
  'orders/cancelled': 'ORDERS_CANCELLED',
  'refunds/create': 'REFUNDS_CREATE',
  'customers/create': 'CUSTOMERS_CREATE',
  'customers/update': 'CUSTOMERS_UPDATE',
  'bulk_operations/finish': 'BULK_OPERATIONS_FINISH',
};

/**
 * Which store sent this, decided by the domain Shopify stamps on the request.
 *
 * Returns null for a domain no configured, enabled store claims. Null is a
 * refusal, never a fallback to Local: accepting an unrecognised store's
 * delivery under Local's identity is exactly the data corruption this phase
 * exists to prevent, and it would be invisible afterwards -- the rows would
 * look like ordinary Local rows.
 *
 * Matching is case-insensitive and trimmed because the header is transport
 * data, not something we control.
 */
export function storeForDomain(domain: unknown): StoreConfig | null {
  if (typeof domain !== 'string') return null;
  const wanted = domain.trim().toLowerCase();
  if (!wanted) return null;
  for (const store of Object.values(stores)) {
    if (!store.enabled || !store.shopDomain) continue;
    if (store.shopDomain.trim().toLowerCase() === wanted) return store;
  }
  return null;
}

@Injectable()
export class ShopifyHmacGuard implements CanActivate {
  private readonly log = new Logger('ShopifyHmac');

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const provided: string = req.headers['x-shopify-hmac-sha256'] || '';
    // The signature covers the RAW body bytes. A body-parser that has already
    // deserialised and re-serialised the payload produces a digest that never
    // matches, and the error does not point at the cause.
    const raw: Buffer = req.rawBody ?? Buffer.from('');
    const domain = req.headers['x-shopify-shop-domain'];

    /* No domain header means the single-store world this endpoint was born in:
       verify against Local, exactly as before. Shopify always sends the header,
       so this is a compatibility path, not a hole -- a forgery still needs
       Local's secret, which is what authenticates the request either way. */
    const store = domain === undefined || domain === null
      ? stores.LOCAL
      : storeForDomain(domain);

    if (!store) {
      /* A real delivery from a store we do not serve, or one whose credentials
         are not configured yet. Say which, in the log only: the response must
         not tell an unauthenticated caller which domains we know about. */
      this.log.warn(
        `Rejected webhook from unrecognised shop domain ${String(domain)}. `
        + `No enabled store is configured for it, so there is no secret to `
        + `verify it with and no shop to record it under.`);
      throw new UnauthorizedException('Invalid webhook signature');
    }

    /* That store's secrets and no others. Trying every store's secret in turn
       would let either store's key authenticate the other's webhooks, which
       makes the per-store identity below a guess rather than a fact. The
       previous secret is accepted alongside the current one for the same
       store only, because Shopify can take up to an hour to start signing
       with a newly rotated secret. */
    const secrets = [store.clientSecret, store.previousClientSecret].filter(Boolean);

    const ok = secrets.some((secret) => {
      const digest = createHmac('sha256', secret).update(raw).digest('base64');
      const a = Buffer.from(digest);
      const b = Buffer.from(provided);
      // Length check first: timingSafeEqual throws on a length mismatch.
      return a.length === b.length && timingSafeEqual(a, b);
    });

    if (!ok) {
      const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
      this.log.warn(
        `Rejected webhook with bad HMAC from ${ip} for ${store.channel}`);
      throw new UnauthorizedException('Invalid webhook signature');
    }

    /* Hand the decision to the controller rather than letting it resolve the
       store a second time. One resolution, one answer: the shop the body is
       recorded under is by construction the shop whose secret verified it. */
    req.shopifyStore = store;
    return true;
  }
}

@Controller('sales/webhooks')
export class WebhooksController {
  private readonly log = new Logger('Webhooks');

  constructor(private shops: ShopContext, private processor: WebhookProcessor) {}

  /**
   * Does the absolute minimum: verify, record, enqueue, return. No Shopify
   * call, no aggregation, no business logic on this thread. Target is well
   * under 200ms, because a slow endpoint does not degrade -- it loses the
   * subscription.
   */
  @Public()
  @UseGuards(ShopifyHmacGuard)
  @Post('shopify')
  @HttpCode(200)
  async receive(@Req() req: any) {
    const h = req.headers;
    /* Set by the guard, which has already proved this store's secret signed
       this body. Defaulting to Local keeps the guard and the controller
       usable independently in tests. */
    const channel: Channel = (req.shopifyStore as StoreConfig | undefined)?.channel ?? 'LOCAL';

    let shop;
    try {
      shop = await this.shops.get(channel);
    } catch (err: any) {
      /* The store is configured and its secret verified, but it has no row in
         sd_shops. Our own registration path cannot produce this -- it needs
         the shop row first -- so it means someone registered subscriptions by
         hand ahead of the shop.

         Answer 200 anyway. Eight consecutive failures make Shopify DELETE the
         subscription, and a deleted subscription is a worse, quieter outage
         than a dropped delivery: reconciliation is the source of truth and
         will pick the order up, but nothing restores a subscription except a
         person noticing. Loud in the log, harmless on the wire. */
      this.log.error(
        `Verified ${channel} webhook from ${h['x-shopify-shop-domain']} could `
        + `not be recorded: ${err?.message}. Answering 200 so the subscription `
        + `survives; reconciliation will cover the gap.`);
      return { received: true, duplicate: false, stored: false };
    }

    // ON CONFLICT DO NOTHING on the unique webhook_id: a duplicate delivery is
    // absorbed by the database rather than reasoned about in code. event_id is
    // stored for correlation only -- one merchant action fans out to several
    // deliveries that share it, so deduplicating on it would drop real events.
    const inserted = await one(
      `INSERT INTO sd_webhook_events
         (shop_id, webhook_id, event_id, topic, shop_domain, api_version, triggered_at, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
       ON CONFLICT (webhook_id) DO NOTHING
       RETURNING id`,
      [shop.id, h['x-shopify-webhook-id'], h['x-shopify-event-id'] ?? null,
       h['x-shopify-topic'], h['x-shopify-shop-domain'] ?? null,
       h['x-shopify-api-version'] ?? null, h['x-shopify-triggered-at'] ?? null,
       JSON.stringify(req.body ?? {})],
    );

    if (inserted) await this.processor.enqueue(inserted.id);
    return { received: true, duplicate: !inserted };
  }
}

export { WebhookProcessor } from './webhook-processor';