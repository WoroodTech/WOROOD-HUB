/**
 * The initial sync: everything Shopify has, once, through a bulk operation.
 *
 * This is the half of the pipeline that never existed. `SyncService.backfill()`
 * called `source.orders()`, and the live implementation of that method threw
 * "Live order paging runs through BackfillService, not here" -- pointing at a
 * file that was not written. Nobody noticed, because the captured fixture
 * source that existed then returned a slice of orders and the dashboard
 * filled up.
 *
 * Why a bulk operation rather than paged queries. Shopify prices every ordinary
 * GraphQL call against a leaky bucket, and a full order history is tens of
 * thousands of records; paging it would either take hours at 200 points a
 * second or trip the limiter constantly. Bulk operations are exempt from both
 * the calculated-cost limit and the thousand-point ceiling on a single query --
 * Shopify runs the query on its own side and hands back a file.
 *
 * The shape of that file is the thing worth knowing in advance. It is JSONL,
 * one JSON object per line, and nested connections are *flattened*: an order
 * and its line items are separate lines, and each child carries `__parentId`
 * pointing at its parent. Nothing arrives nested, and children may appear
 * before or after their parent. Reassembly is this file's real work.
 *
 * Two more details that are easy to discover the hard way. The result URL is
 * signed and expires after seven days, so it is downloaded promptly rather than
 * stored as a reference. And in the `bulk_operations/finish` webhook payload,
 * `status` and `error_code` arrive lowercase rather than in the GraphQL enum's
 * upper case.
 */
import { Injectable, Logger } from '@nestjs/common';
import { linesOf, streamBulkJsonl, type StreamOptions, type StreamResult } from './bulk-stream';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { config, type Channel } from '../../../common/config';
import { ShopifyService, ShopifyRegistry } from '../shopify/shopify.service';

/** Fields per order. Kept identical in shape to what `upsertOrders` reads, so
 *  an order written by the backfill and one written by a webhook are the same
 *  row -- the mirror must not be able to tell which door a record came in by. */
const ORDER_FIELDS = `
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
`;

/**
 * Customer identity and the shipping address, kept separate from the fields
 * above because they are Shopify's *protected customer data* and are governed
 * differently from everything else on an order.
 *
 * Holding `read_customers` is not sufficient. Protected customer data access
 * has to be granted to the app explicitly, and until it is, a bulk operation
 * that selects any of these fields does not fail when it is submitted -- it is
 * accepted, runs, and ends `FAILED / ACCESS_DENIED` minutes later. The whole
 * export is lost for four columns nobody was blocked on.
 *
 * So the backfill asks once, and on ACCESS_DENIED retries without them. Order
 * totals, line items and every headline figure survive; the customer columns
 * stay null until access is granted, and the next backfill fills them in.
 */
const CUSTOMER_FIELDS = `
  shippingAddress { city province country zip }
  customer { id displayName email phone numberOfOrders createdAt }
`;

/*
 * The same line-item columns the paged path asks for.
 *
 * Two selections, one mirror: an order written by the bulk export and one
 * written by reconciliation must arrive with the same columns, or a column
 * is populated or empty depending on which path happened to touch the order
 * last. unfulfilledQuantity was added to the paged selection and missing
 * here, which would have left every order whose last write came from a bulk
 * run with no fulfilment figure -- and a NULL there means "not synced", so
 * those orders would have been refused at the patch screen by name with
 * nothing to show for a sync that had just run.
 */
const LINE_ITEM_FIELDS = `
  id title sku quantity currentQuantity unfulfilledQuantity
  product { id } variant { id title sku }
  originalTotalSet   { shopMoney { amount } }
  discountedTotalSet { shopMoney { amount } }
`;

/**
 * The download did not arrive whole.
 *
 * Its own type because the caller must treat it differently from any other
 * failure: the operation and its URL are still good, the orders already
 * written are still written, and the right response is to resume rather than
 * to start a new export.
 */
export class BackfillIncomplete extends Error {
  constructor(
    message: string,
    readonly operationId: string,
    readonly url: string,
    readonly progress: StreamResult,
  ) { super(message); this.name = 'BackfillIncomplete'; }
}

export interface BackfillResult {
  operationId: string | null;
  objectCount: number;
  orders: number;
  status: string;
  note?: string;
}

@Injectable()
export class BackfillService {
  private readonly log = new Logger('BackfillService');

  /** Cleared for the process once Shopify refuses the protected fields, so a
   *  retry of a large export does not spend another few minutes rediscovering
   *  the same denial. Reset by a restart, which is also when access granted in
   *  the Dev Dashboard would take effect.
   *
   *  Held per store. The two apps are granted protected customer data access
   *  separately, so one being refused says nothing about the other -- shared,
   *  a single denial on the newer store silently stripped customer identity
   *  from every subsequent Local import as well, and the only symptom was
   *  history arriving with no customers attached. */
  private includeCustomerFields: Record<Channel, boolean> = { LOCAL: true, GLOBAL: true };

  constructor(
    private shopify: ShopifyService,
    private registry: ShopifyRegistry,
  ) {}

  /** This store's client. LOCAL is the very object `this.shopify.source` is,
   *  so Local's bulk path, its token and its cost budget are untouched. */
  private client(channel: Channel = 'LOCAL') {
    return this.registry.for(channel);
  }

  private buildQuery(filter: string, withCustomer: boolean): string {
    return `
      {
        orders${filter} {
          edges { node {
            ${ORDER_FIELDS}
            ${withCustomer ? CUSTOMER_FIELDS : ''}
            lineItems { edges { node { ${LINE_ITEM_FIELDS} } } }
          } }
        }
      }`;
  }

  /**
   * Start a bulk export and return immediately. Completion arrives either by
   * the `bulk_operations/finish` webhook or by `waitAndIngest` polling, so the
   * caller is never left holding an HTTP request open for several minutes.
   *
   * `since` narrows the export. Without `read_all_orders` Shopify serves only
   * the last sixty days regardless of what is asked for, and it does so
   * *silently* -- the query does not error, it simply returns fewer rows. That
   * is why the note below is returned rather than assumed away.
   */
  /** Per store, for the same reason as `includeCustomerFields`: the retry
   *  below re-runs the export, and re-running Global's with Local's window
   *  imports the wrong span of history. */
  private lastSince: Partial<Record<Channel, string | undefined>> = {};

  async start(
    since?: string, channel: Channel = 'LOCAL',
  ): Promise<{ operationId: string; note?: string }> {
    this.lastSince[channel] = since;
    if (this.client(channel).kind !== 'live') {
      throw new Error('Backfill requires the live Shopify source; set SHOPIFY_TOKEN_STRATEGY');
    }

    const filter = since ? `(query: "updated_at:>=${since}")` : '';

    /* Refunds are deliberately not selected here.
     *
     * A bulk operation only accepts connections it can flatten, and Shopify
     * rejects the whole query -- not the offending field -- when it meets one
     * it will not export. Refunds on an order is such a field in some API
     * versions, and the refusal message names the field but costs a round trip
     * and a puzzled operator to read. Reconciliation carries refunds on the
     * paged path, so the mirror still gets them; the backfill's job is the bulk
     * of the history, not every last column of it. */
    const query = this.buildQuery(filter, this.includeCustomerFields[channel]);

    const data = await this.client(channel).graphql<any>(
      `mutation($q: String!) {
         bulkOperationRunQuery(query: $q) {
           bulkOperation { id status }
           userErrors { field message }
         }
       }`, { q: query });

    const errs = data?.bulkOperationRunQuery?.userErrors ?? [];
    if (errs.length) {
      this.log.error(`bulkOperationRunQuery userErrors: ${JSON.stringify(errs)}`);
      /* The most common failure here is a second operation already running.
         Shopify allows up to five concurrent bulk *queries* per app as of
         2026-01, but only one per shop of the same kind, and the message says
         so plainly -- so it is passed through rather than flattened. */
      throw new Error(`bulkOperationRunQuery refused: ${errs.map((e: any) => e.message).join('; ')}`);
    }

    const op = data?.bulkOperationRunQuery?.bulkOperation;
    if (!op?.id) throw new Error('bulkOperationRunQuery returned no operation');

    this.log.log(`bulk operation ${op.id} started (${op.status})`);

    /* The sixty-day caveat, but only when it applies.
     *
     * This used to print unconditionally on any unbounded backfill, which was
     * accurate against an app holding only `read_orders` and actively
     * misleading against one that holds `read_all_orders` -- it warned that
     * history was being truncated in the same minute the export pulled 92,438
     * orders going back years. A caution that fires when it does not apply
     * teaches people to skip reading it.
     */
    const scopes = await this.grantedScopes(channel);
    const truncated = scopes !== null && !scopes.includes('read_all_orders');

    return {
      operationId: op.id,
      note: since || !truncated ? undefined :
        'Without read_all_orders Shopify serves the last 60 days only, and does so silently.',
    };
  }

  /** What the app is actually granted, or null if it cannot be determined --
   *  in which case no claim is made either way. */
  private async grantedScopes(channel: Channel = 'LOCAL'): Promise<string[] | null> {
    try {
      const data = await this.client(channel).graphql<any>(
        `{ currentAppInstallation { accessScopes { handle } } }`);
      const scopes = data?.currentAppInstallation?.accessScopes;
      return Array.isArray(scopes) ? scopes.map((s: any) => s.handle) : null;
    } catch {
      return null;
    }
  }

  /** Poll until the operation leaves RUNNING, then ingest. `bulkOperation(id:)`
   *  is the current field; `currentBulkOperation` is deprecated. */
  async waitAndIngest(
    operationId: string,
    ingest: (orders: any[]) => Promise<number>,
    opts: {
      timeoutMs?: number; intervalMs?: number; skipLines?: number;
      onProgress?: (p: {
        lines: number; orders: number; written: number;
        operationId: string; url: string; objectCount: number;
      }) => Promise<void>;
    } = {},
    channel: Channel = 'LOCAL',
  ): Promise<BackfillResult> {
    const { timeoutMs = 15 * 60_000, intervalMs = 5_000 } = opts;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      /* The store the operation belongs to. A bulk operation id is only
         meaningful to the shop that created it, so polling Local for Global's
         operation reports "not found" and the import fails for a reason that
         points nowhere near the cause. */
      const data = await this.client(channel).graphql<any>(
        `query($id: ID!) {
           node(id: $id) {
             ... on BulkOperation { id status errorCode objectCount url }
           }
         }`, { id: operationId });

      const op = data?.node;
      if (!op) throw new Error(`bulk operation ${operationId} not found`);

      if (op.status === 'COMPLETED') {
        if (!op.url) {
          // A completed operation with no URL means the query matched nothing.
          return { operationId, objectCount: 0, orders: 0, status: 'COMPLETED',
                   note: 'Shopify returned no rows for this range.' };
        }

        const objectCount = Number(op.objectCount ?? 0);
        const result = await this.download(op.url, ingest, {
          skipLines: opts.skipLines,
          onProgress: opts.onProgress
            ? (pr) => opts.onProgress!({ ...pr, operationId, url: op.url, objectCount })
            : undefined,
        });
        /* The completeness check the import never had.        
           One JSONL line is one object, so the export's own objectCount and
           the lines actually read must agree. They disagree when the body was
           cut short -- a dropped connection, a proxy timing out mid-stream --
           and nothing else reveals it: a truncated download parses cleanly and
           looks exactly like a smaller store. Reported as success it would
           leave the mirror quietly missing however many orders were in the
           tail, with a row saying the import had completed.
        
           Counted including skipped and malformed lines, because the question
           is whether the file arrived whole, not whether every line was
           usable. */
        const seen = result.lines + (opts.skipLines ?? 0);
        if (objectCount > 0 && seen !== objectCount) {
          throw new BackfillIncomplete(
            `bulk result was truncated: read ${seen} of ${objectCount} objects`,
            operationId, op.url, result);
        }

        return {
          operationId, status: 'COMPLETED', objectCount,
          orders: result.written,
          note: result.malformed || result.orphans
            ? `${result.malformed} unparseable line(s), ${result.orphans} orphaned child row(s)`
            : undefined,
        };
      }

      if (op.status !== 'RUNNING' && op.status !== 'CREATED') {
        if (op.errorCode === 'ACCESS_DENIED' && this.includeCustomerFields[channel]) {
          /* Almost always the protected customer fields. Drop them and go
             again rather than handing the operator a failure they cannot act
             on without knowing which of thirty fields Shopify objected to. */
          this.log.warn(
            'Bulk export denied. Retrying without customer identity and shipping ' +
            'address — these need protected customer data access, which is granted ' +
            'in the Dev Dashboard and is separate from the read_customers scope.');
          this.includeCustomerFields[channel] = false;
          const retry = await this.start(this.lastSince[channel], channel);
          return this.waitAndIngest(
            retry.operationId, ingest,
            { ...opts, timeoutMs, intervalMs, skipLines: 0 }, channel);
        }
        throw new Error(
          `bulk operation ${operationId} ended ${op.status}: ${op.errorCode ?? 'no error code'}`);
      }

      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`bulk operation ${operationId} did not finish within the timeout`);
  }

  /**
   * Download the JSONL and reassemble it.
   *
   * Streamed line by line rather than buffered: a full order history is
   * comfortably larger than anything worth holding in memory on a t4g, and the
   * whole point of the bulk path is that it copes with volume.
   *
   * Children can arrive before their parent, so nothing is attached on the
   * first pass -- orders are collected by id, orphans are held aside, and the
   * two are joined at the end. Attaching eagerly would silently drop any line
   * item Shopify happened to emit early.
   */
  /**
   * Stream the bulk result and hand it on in batches.
   *
   * Nothing is accumulated: the reassembly keeps a bounded window and this
   * returns counts, not orders. An import of ninety thousand orders now costs
   * a window rather than the file.
   */
  private async download(
    url: string,
    onBatch: (orders: any[]) => Promise<number>,
    opts: { skipLines?: number; onProgress?: StreamOptions['onProgress'] } = {},
  ): Promise<StreamResult> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`bulk result download failed: ${res.status}`);
    if (!res.body) return { lines: 0, malformed: 0, orders: 0, written: 0, orphans: 0 };

    return streamBulkJsonl(linesOf(res.body as any), {
      onBatch,
      skipLines: opts.skipLines,
      onProgress: opts.onProgress,
      log: this.log,
    });
  }

  /**
   * Can this operation still be resumed from?
   *
   * A bulk operation's result does not live for ever: the URL expires, and
   * Shopify keeps one operation per shop, so a newer export replaces an older
   * one outright. Asked before resuming so the alternative -- starting again --
   * is a decision the log records, rather than something that happens by
   * accident when a download 404s.
   */
  async stillAvailable(operationId: string, channel: Channel = 'LOCAL'): Promise<boolean> {
    try {
      const data = await this.client(channel).graphql<any>(
        `query($id: ID!) {
           node(id: $id) { ... on BulkOperation { id status url } }
         }`, { id: operationId });
      const op = data?.node;
      return !!op && op.status === 'COMPLETED' && !!op.url;
    } catch (e: any) {
      this.log.warn(`could not check bulk operation ${operationId}: ${e?.message ?? e}`);
      return false;
    }
  }

  isFinished(payload: any): boolean {
    return String(payload?.status ?? '').toUpperCase() === 'COMPLETED';
  }
}