/**
 * The clock behind the sales pipeline.
 *
 * Everything here already existed as a method somebody could POST to from the
 * Data & Sync screen. What did not exist was anything calling them on a timer,
 * so in practice the mirror only advanced when a human remembered -- and the
 * failure mode that makes internal dashboards untrustworthy is exactly that:
 * it keeps rendering yesterday's numbers and nobody notices for a week.
 *
 * Four cadences, each with a reason rather than a round number:
 *
 *   reconciliation   every 15 min   the practical upper bound on how long a
 *                                   missed webhook can go unnoticed
 *   hourly snapshot  every hour     today and yesterday at hour grain, for the
 *                                   pulse strip and the intraday chart
 *   nightly snapshot 02:00 Cairo    thirteen months at day grain, which also
 *                                   corrects figures Shopify has since revised
 *   watchdog         03:00 Cairo    Shopify deletes a subscription after eight
 *                                   consecutive failures, silently
 *
 * Off unless `SHOPIFY_SCHEDULE_ENABLED=true`. A developer running the API on a
 * laptop should not start calling Shopify on a timer -- and more to the point,
 * two machines pointed at the same store would both reconcile, both snapshot,
 * and burn the rate-limit budget twice for one set of numbers.
 *
 * Each job is wrapped so a failure is logged and the schedule survives it. An
 * unhandled rejection inside a cron callback takes down the interval in some
 * runtimes, which would stop the pipeline quietly -- the precise outcome all of
 * this exists to prevent.
 */
import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { config, stores, type Channel } from '../../../common/config';
import { query } from '../../../common/db';
import { INSTANCE_ID, dayOf, runDailyOnce, withJobLock } from '../../../common/job-lock';
import { isWorkerProcess } from '../../../common/process-role';
import { ShopContext } from '../analytics/snapshot.service';
import { ShopifyService } from '../shopify/shopify.service';
import { SnapshotService } from '../analytics/snapshot.service';
import { SyncService } from './sync.service';
import { AbandonedCheckoutService } from './abandoned-checkout.service';
import { StoreCreditService } from './store-credit.service';

/** Cairo wall-clock hour right now, for the two jobs that should run overnight
 *  in Worood's own time rather than the server's. */
const cairoHour = (): number =>
  Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo', hour: '2-digit', hour12: false,
  }).format(new Date()));

@Injectable()
export class SalesScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('SalesScheduler');
  private timers: NodeJS.Timeout[] = [];
  private lastNightly = '';
  private lastWatchdog = '';
  private creditRunToday = '';

  constructor(
    private sync: SyncService,
    private snapshots: SnapshotService,
    private shopify: ShopifyService,
    private abandoned: AbandonedCheckoutService,
    private credit: StoreCreditService,
    private shops: ShopContext,
  ) {}

  onModuleInit() {
    /* The worker process boots this module too, and it must not schedule: the
       API owns the schedule, and a second scheduler runs every job that is not
       behind a lock a second time. */
    if (isWorkerProcess()) {
      this.log.log('scheduled sync not started: this is the webhook worker, the API owns the schedule');
      return;
    }
    if (!config.shopify.scheduleEnabled) {
      this.log.log('scheduled sync disabled (SHOPIFY_SCHEDULE_ENABLED=false)');
      return;
    }
    if (this.shopify.source.kind !== 'live') {
      this.log.log('scheduled sync skipped: the Shopify source is not live');
      return;
    }

    /* Reconciliation refreshes the snapshots when it actually wrote something.
       Without this, an order that arrived by reconciliation rather than by
       webhook -- a missed delivery, a tunnel that was down, anything the
       fifteen-minute sweep exists to catch -- lands in the mirror and leaves
       every headline figure untouched until the top of the hour. The two lanes
       have to be joined on both paths, not only the fast one. */
    this.every(15 * 60_000, 'reconciliation', async () => {
      const written = await this.perStore('reconcile', (c) => this.sync.reconcile(c));
      /* Ask for a capture, but let the debounce and the in-flight lock in
         SnapshotService decide whether one actually runs. On a cold start this
         and the hourly job fire seconds apart; both used to proceed, which was
         four ShopifyQL queries at once and a throttled failure. */
      if (written > 0) this.snapshots.scheduleRefresh(60_000);
      return written;
    }, {
      /* First out, and alone for a while.
      
         The startup offsets used to be 10s, 20s, 45s and 90s -- four jobs
         inside a minute and a half, every one of them talking to Shopify, on a
         cost bucket they all share. The hourly capture is the most expensive
         and started while reconciliation was still paging, so it lost and
         reported a failure for what was really congestion we caused ourselves.
      
         Spread out now, heaviest last, so each has the bucket largely to
         itself. Nothing here is urgent: the gap costs a few minutes once, at
         boot. */
      runAtStartup: true, startupDelayMs: 10_000,
      /* Exclusive. Two passes at once spend double the Shopify quota on the
         same window, and both write the cursor and watermark Phase 1 added --
         so the one that finishes second can move the resume point backwards
         over work the first had already covered. */
      lock: 'sales:reconcile', lockTtlMs: 20 * 60_000,
    });

    /* Day grain as well as hour grain, every hour.
     *
     * This used to capture hours only, on the reasoning that a day-grain row
     * for last March cannot change. True, but the dashboard's freshness banner
     * reports the age of the *oldest* figure on the page against a 180-minute
     * budget -- and day rows refreshed only by the nightly job are up to
     * twenty-four hours old. The banner was therefore guaranteed to appear
     * every afternoon whether or not anything was actually wrong, which is the
     * fastest way to teach people to ignore it.
     *
     * Two ShopifyQL queries and an upsert of a few hundred rows, hourly. The
     * nightly job stays: it is the one that also refreshes breakdowns and
     * corrects figures Shopify has since revised.
     */
    /* Abandoned checkouts on their own half-hour, and on their own watermark.
       A checkout abandoned this morning is a call worth making this afternoon,
       so fifteen minutes would be over-eager and an hour too slow. Staggered
       past the other two so a cold start does not fire three Shopify jobs into
       the same second -- the mistake that produced five THROTTLED responses the
       first time the scheduler ran. */
    this.every(30 * 60_000, 'abandoned checkouts',
      () => this.abandoned.sync(),
      // Second: a page of checkouts, moderate cost.
      { runAtStartup: true, startupDelayMs: 90_000 });

    this.every(60 * 60_000, 'hourly snapshot',
      () => this.snapshots.refreshRecent(),
      /* Third, and last of the recurring three. ShopifyQL is the most
         expensive call the system makes and the one that was failing.
      
         No lock here any more. refreshRecent guards itself now, under
         'sales:snapshot-refresh', because the hourly tick is no longer the only
         way in: the webhook worker refreshes after processing events, from its
         own process, and a lock on this job could not see that. One guard
         around the expensive work beats a guard around each way of reaching
         it. */
      { runAtStartup: true, startupDelayMs: 210_000,
        });

    /* The overnight jobs are checked every ten minutes rather than scheduled at
       an offset from start-up: a process restarted at 01:59 would otherwise
       wait a full day. The date guard is what keeps them to once. */
    this.every(10 * 60_000, 'overnight', async () => {
      /* The Cairo calendar day, not UTC. "Today" for this business is the day
         the shop is open, and at 02:00 Cairo the UTC date is still yesterday
         for part of the year -- so a UTC date guard beside a Cairo hour check
         lets the job through twice at the boundary. */
      const today = dayOf(new Date());

      if (cairoHour() === 2) {
        /* Once a day across every instance, recorded in the database.
        
           This used to be a field on this object. A process restarted at 02:30
           had an empty one and ran the capture again, and a second instance had
           its own regardless of what the first had done -- two thirteen-month
           ShopifyQL captures against a shop that permits one bulk operation at
           a time. */
        const { outcome } = await runDailyOnce('sales:nightly-capture', today, async () => {
          this.log.log('nightly snapshot: thirteen months at day grain');
          await this.snapshots.captureDaily();
          await this.snapshots.captureBreakdowns();
        }, { ttlMs: 60 * 60_000, renew: true });
        if (outcome === 'ran') this.lastNightly = today;
      }
      /* Store credit rides the nightly slot rather than a cadence of its own.
         It is a bulk export over every customer -- cheap in rate limit terms
         and slow in wall-clock, and the underlying events move in days. Running
         it hourly would be pure waste. */
      /* Once a day for the same reasons, asked of the lock rather than of
         this process, so a restart does not repeat a bulk export over every
         customer. */
      if (cairoHour() === 2) {
        await runDailyOnce('sales:store-credit', today,
          () => this.credit.sync(), { ttlMs: 60 * 60_000, renew: true },
        ).catch((e) => this.log.error(`store credit sync failed: ${e?.message ?? e}`));
      }
      if (cairoHour() === 3) {
        /* Webhook registration and retention. Registration is the one that must
           not double: two instances asking Shopify to create the same
           subscription at the same moment is how a topic ends up registered
           twice and every order arrives twice. */
        await runDailyOnce('sales:watchdog', today, async () => {
          await this.perStore('verifyWebhooks', (c) => this.sync.verifyWebhooks(c).then(() => 0));
          await this.sync.runRetention();
        }, { ttlMs: 30 * 60_000, renew: true })
          .then(({ outcome }) => { if (outcome === 'ran') this.lastWatchdog = today; })
          .catch((e) => this.log.error(`watchdog failed: ${e?.message ?? e}`));
      }
    });

    /* First run on a fresh install: import the history and register the
       webhooks, once, without anybody having to remember two POSTs in the right
       order.
    
       Delayed further than the recurring jobs because it is the heaviest thing
       the module does -- a bulk export of every order -- and because on EC2 the
       first minute after a deploy is also when nginx is warming and the first
       requests are being served.
    
       It decides for itself whether to run, from sd_sync_state, so a restart
       does not repeat it. That is the whole design: safe to call on every boot,
       does something on exactly one of them. */
    /* Last of all, five and a half minutes in: on a fresh install this
       registers webhooks and captures snapshots, which is more Shopify work
       again, and it must not land on top of the three above.
    
       Every instance boots and every instance schedules this; exactly one
       should carry it out. The import itself is already claimed in the database
       (Phase 6), but shop settings and webhook registration are not, and
       registering the same subscription from two instances at once is how a
       topic ends up delivered twice. */
    setTimeout(() => {
      void withJobLock('sales:bootstrap', () => this.bootstrap(), {
        ttlMs: 30 * 60_000, renew: true,
      }).then(({ outcome }) => {
        if (outcome === 'held-elsewhere') this.log.log('bootstrap: another instance is doing it');
      }).catch((e) => this.log.error(`bootstrap failed: ${e?.message ?? e}`));
    }, 330_000);

    this.log.log(
      `scheduled sync started as ${INSTANCE_ID} — reconcile 15m, abandoned 30m, ` +
      'snapshots hourly, nightly 02:00 Cairo, watchdog 03:00 Cairo');
  }

  /**
   * The one-time setup a fresh deployment needs, run by the server rather than
   * by a person with an HTTP client.
   *
   * Each step decides for itself whether it is needed, and each is independent:
   * a failure to register webhooks must not prevent the order import, because
   * reconciliation covers the first while nothing covers the second.
   *
   * Everything here is idempotent by inspection, not by hope. The backfill runs
   * only when the orders resource has never succeeded; webhook registration
   * only when Shopify reports none of ours; the hourly fill only when the store
   * holds almost no hour buckets. Restarting the service ten times performs the
   * work once.
   */
  /**
   * Every store a scheduled job should actually run against.
   *
   * LOCAL is always included, exactly as when it was the only store, so a
   * fresh deployment behaves as it always has -- `bootstrap` creates its row
   * if it is missing. Any other store joins the list only when it is both
   * enabled in configuration AND present in sd_shops: a store that is
   * configured but not yet registered has nothing to sync into, and running
   * against it would either throw every fifteen minutes or, worse, resolve to
   * somebody else's row.
   */
  private async channels(): Promise<Channel[]> {
    const out: Channel[] = ['LOCAL'];
    for (const store of Object.values(stores)) {
      if (store.channel === 'LOCAL' || !store.enabled) continue;
      const shop = await this.shops.byChannel(store.channel).catch(() => null);
      if (shop) out.push(store.channel);
      else {
        this.log.warn(
          `${store.channel} is enabled but has no active row in sd_shops, so `
          + `it was skipped. Register the shop before expecting it to sync.`);
      }
    }
    return out;
  }

  /**
   * Run one job against every active store, so that neither store can take the
   * other down.
   *
   * Each store is attempted whatever the others did: a Global outage, a
   * throttle or an expired token must not stop Local reconciling, and the
   * reverse. They already share no rate-limit budget and no health tracker --
   * the registry gives each its own -- and this is the scheduling half of the
   * same property.
   *
   * Failures are collected and rethrown together once every store has had its
   * turn, so nothing is swallowed. With Local alone active that is exactly
   * today's behaviour: one store, one error, thrown to the same handler.
   */
  private async perStore(
    job: string, run: (channel: Channel) => Promise<number>,
  ): Promise<number> {
    let total = 0;
    const failures: string[] = [];
    for (const channel of await this.channels()) {
      try {
        total += await run(channel);
      } catch (e: any) {
        failures.push(`${channel}: ${e?.message ?? e}`);
        this.log.error(`${job} failed for ${channel} — ${e?.message ?? e}`);
      }
    }
    if (failures.length) throw new Error(`${job} — ${failures.join('; ')}`);
    return total;
  }

  private async bootstrap(): Promise<void> {
    try {
      const shop = await this.shops.get();

      /* 1. Shop settings. Cheap, and everything downstream reads the timezone
            it writes -- a snapshot captured against the wrong one is wrong by
            hours and looks fine. */
      await this.sync.syncShopSettings().catch((e) =>
        this.log.warn(`bootstrap: shop settings failed — ${e?.message ?? e}`));

      /* 2. The order history, if it has never been imported. `last_ok_at` on
            the orders resource is the record of that, and the seeder leaves it
            null deliberately. */
      /* Has the history ever been imported?
       *
       * This asked whether `sd_orders` was empty, and that was wrong in a way
       * that only shows on a real deployment. Reconciliation runs ten seconds
       * after start; the bootstrap runs at ninety. On the first boot the sweep
       * wins the race, writes a handful of recently-changed orders, and the
       * emptiness test is false forever after. Production came up with 399
       * orders out of 96,512 and no indication anything was wrong -- the
       * dashboards simply showed a much smaller shop.
       *
       * Two changes. The record of an import is now its own row, so a
       * reconciliation cannot look like one. And the fallback compares against
       * what Shopify says it holds rather than against zero, because "a few
       * hundred orders" and "no orders" need the same response and only the
       * second was being detected. */
      const [backfilled] = await query<{ last_ok_at: Date | null }>(
        `SELECT last_ok_at FROM sd_sync_state
          WHERE shop_id = $1 AND resource = 'orders_backfill'`, [shop.id]);

      let needsImport = !backfilled?.last_ok_at;

      if (needsImport) {
        /* Before importing, check it is actually needed: an install that ran
           the backfill before this row existed is complete and must not be made
           to do it again. Shopify's own count is the only honest yardstick. */
        const [mirrored] = await query<{ n: string }>(
          `SELECT COUNT(*) AS n FROM sd_orders WHERE shop_id = $1`, [shop.id]);
        const ours = Number(mirrored?.n ?? 0);

        const remote = await this.sync.shopifyOrderCount().catch(() => null);
        if (remote !== null && ours >= remote * 0.95) {
          this.log.log(
            `bootstrap: ${ours} orders mirrored against ${remote} at Shopify — ` +
            `history looks complete, recording it rather than re-importing`);
          await this.sync.markBackfilled(ours);
          needsImport = false;
        }
      }

      if (needsImport) {
        this.log.log('bootstrap: order history not imported yet — starting the initial import');
        const n = await this.sync.backfill();
        this.log.log(`bootstrap: imported ${n} orders`);
      }

      /* 3. Webhook subscriptions. Skipped without a public address, and the
            method says so itself rather than registering something pointed at
            an unreachable host -- which Shopify deletes after eight failures,
            leaving a dashboard that looks healthy and receives nothing. */
      const registered = await this.sync.registerWebhooks();
      if (registered.skipped) {
        this.log.warn(`bootstrap: webhooks not registered — ${registered.skipped}`);
      } else if (registered.created.length) {
        this.log.log(`bootstrap: registered ${registered.created.length} webhook topics`);
      }

      /* 4. Hour-grain history, so day comparisons read from the store rather
            than calling Shopify. Only on a near-empty store: the recurring
            hourly job keeps a fortnight, and this fills what sits behind it. */
      const [hours] = await query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM sd_metric_snapshots
          WHERE shop_id = $1 AND grain = 'hour'`, [shop.id]);
      if (Number(hours?.n ?? 0) < 500) {
        this.log.log('bootstrap: filling hour-grain history');
        const rows = await this.snapshots.backfillHourly(13);
        this.log.log(`bootstrap: ${rows} hourly rows`);
      }

      /* 5. Store credit. Runs nightly otherwise, which on a fresh deployment
            means the Store Credit dashboard is empty for up to a day -- long
            enough for somebody to report it as broken. It is a bulk export over
            every customer, so it goes last: after the orders exist, because the
            ledger is filed against customers the backfill creates. */
      const [credit] = await query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM sd_store_credit_transactions WHERE shop_id = $1`,
        [shop.id]);
      if (Number(credit?.n ?? 0) === 0) {
        this.log.log('bootstrap: importing store credit');
        const n = await this.credit.sync();
        this.log.log(`bootstrap: ${n} store credit transactions`);
      }

      this.log.log('bootstrap: complete');
    } catch (e: any) {
      /* Logged, never rethrown. A failure here must not take down a process
         that is otherwise serving the portal perfectly well -- and everything
         bootstrap does can be done later by the recurring jobs or by hand. */
      this.log.error(`bootstrap failed: ${e?.message ?? e}`);
    }
  }

  onModuleDestroy() {
    // Both kinds live in one list; clearing an id with the wrong function is a
    // no-op in Node, so one pass with each is simpler than tracking types.
    for (const t of this.timers) { clearInterval(t); clearTimeout(t); }
    this.timers = [];
  }

  /**
   * One job, run on an interval, never able to kill its own timer. The catch is
   * the whole point: a Shopify outage should cost one cycle, not the schedule.
   */
  private every(
    ms: number,
    name: string,
    job: () => Promise<unknown>,
    { runAtStartup = false, startupDelayMs = 0, lock = '', lockTtlMs = 10 * 60_000 } = {},
  ) {
    let running = false;
    const tick = async () => {
      // Skip rather than overlap. A reconciliation that takes longer than its
      // own interval would otherwise stack, and two concurrent passes over the
      // same watermark is how a mirror ends up fighting itself.
      if (running) { this.log.warn(`${name}: previous run still going, skipping`); return; }
      running = true;
      try {
        if (!lock) {
          await job();
        } else {
          /* The same question asked where every instance can see the answer.
             The flag above covers this process; the lease covers the others. */
          const { outcome } = await withJobLock(lock, job, { ttlMs: lockTtlMs, renew: true });
          if (outcome === 'held-elsewhere') {
            this.log.log(`${name}: another instance is running it, skipping`);
          }
        }
      } catch (e: any) {
        this.log.error(`${name} failed: ${e?.message ?? e}`);
      } finally {
        running = false;
      }
    };
    this.timers.push(setInterval(tick, ms));

    /* `setInterval` fires after the first period, not at zero.
     *
     * That gap is why a freshly started server reported "the oldest figure was
     * read 22 hours ago" and kept reporting it: nothing had run yet, and
     * nothing would until a whole interval elapsed. On the overnight jobs it is
     * worse -- a process restarted at 01:59 would wait until 02:59.
     *
     * The startup delay is not decoration. It keeps these off the critical path
     * while the first requests are served, and it staggers the jobs so they do
     * not all call Shopify in the same second.
     */
    if (runAtStartup) {
      const t = setTimeout(() => {
        this.log.log(`${name}: initial run`);
        void tick();
      }, startupDelayMs);
      this.timers.push(t as unknown as NodeJS.Timeout);
    }
  }
}