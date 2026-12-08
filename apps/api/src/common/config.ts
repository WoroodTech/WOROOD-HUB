// Side-effect import: fills process.env from .env when nothing else has, so a
// local run behaves like a systemd run. Must precede every read below.
import './load-env';

export const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgresql://worood:worood_dev@127.0.0.1:5432/worood_hub',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',

  jwt: {
    secret: process.env.JWT_SECRET || 'dev-only-access-secret-change-me',
    // Short by design. Authorisation that changes often -- which sales
    // dashboards an individual has -- is resolved from PostgreSQL per request
    // and never carried in the token, so unassignment needs no logout.
    accessTtlSeconds: parseInt(process.env.JWT_ACCESS_TTL || '900', 10),
    refreshTtlDays: parseInt(process.env.JWT_REFRESH_TTL_DAYS || '30', 10),
  },

  security: {
    bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS || '12', 10),
    maxFailedLogins: 5,
    lockoutMinutes: 15,
  },

  /**
   * Where the portal lives, for links in emails.
   *
   * An email is read outside the application, so a relative path means nothing
   * in it. Falls back to the CORS origin, which is the same hostname in every
   * deployment and saves a second variable that could disagree with the first.
   */
  portalUrl: (process.env.PORTAL_URL
    || process.env.CORS_ORIGIN
    || 'http://localhost:5173').replace(/\/$/, ''),

  /**
   * Email, through SES.
   *
   * Off unless `MAIL_ENABLED=true`, and off is a working state rather than a
   * misconfiguration: a developer's machine has no instance role, and booking a
   * meeting should not require an AWS account. Notifications still appear in
   * the portal; only the email is skipped, and the reason is recorded on the
   * notification row so it is visible rather than assumed.
   *
   * No credentials here. The instance carries an IAM role and the SDK reads it
   * from the metadata service -- nothing to leak, nothing to rotate.
   */
  /**
   * Ticket attachments, in S3.
   *
   * Empty bucket name is a working state: the upload endpoints answer that
   * attachments are not configured, and tickets load without them. A developer
   * machine has no instance role and should not need an AWS account to raise a
   * ticket. Credentials come from the instance role, never from here.
   */
  /**
   * Writing requests through to the accountant's spreadsheet.
   *
   * `off` by default, so a server with no key configured runs the whole
   * finance module and simply queues nothing. Turning it on is deliberate.
   */
  /**
   * The spreadsheet migration tooling.
   *
   * Off by default. It exists for one day -- the day the old sheets are
   * brought across -- and an endpoint that writes a thousand requests into
   * the live tables should not be reachable on every other day of the year.
   * Switching it on for that day is deliberate.
   */
  migrationTools: process.env.FINANCE_MIGRATION_ENABLED === 'true',

  sheets: {
    mode: (['off', 'dry', 'live'] as const)
      .includes(process.env.SHEETS_MODE as any)
      ? (process.env.SHEETS_MODE as 'off' | 'dry' | 'live') : 'off',
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID || '',
    /* The whole service-account JSON, base64-encoded. A PEM key is
       multi-line, and in an env file its newlines come back as the two
       characters \ and n -- the signature then fails with an error about the
       key format that sends people looking at permissions instead. */
    serviceAccountKey: process.env.SHEETS_SA_KEY_B64 || '',
  },

  /*
   * The warehouse spreadsheet.
   *
   * Its own connection rather than a second tab on the finance one: they are
   * different documents, owned by different teams, and a service account that
   * can write the warehouse ledger has no business in the accountant's cash
   * flow. Separate credentials also mean either can be switched off without
   * taking the other down.
   */
  warehouseSheets: {
    mode: (['off', 'dry', 'live'] as const)
      .includes(process.env.WAREHOUSE_SHEETS_MODE as any)
      ? (process.env.WAREHOUSE_SHEETS_MODE as 'off' | 'dry' | 'live') : 'off',
    spreadsheetId: process.env.WAREHOUSE_SPREADSHEET_ID || '',
    serviceAccountKey: process.env.WAREHOUSE_SA_KEY_B64 || '',
  },

  /**
   * Phase 5 step 2c: read PostgreSQL alongside the Sheet and log where they
   * disagree.
   *
   * **Off unless the variable says exactly `on`.** Not "anything truthy":
   * a half-set variable left over from a previous deploy should leave the
   * Warehouse reading the way it has always read. Google Sheets remains the
   * authoritative provider whatever this says; the comparison never affects a
   * response.
   *
   * The numbers are read as text here and clamped where they are used, so a
   * typo cannot point a thousand concurrent comparisons at the database.
   */
  warehouseReadCompare: {
    enabled: process.env.WAREHOUSE_READ_COMPARE === 'on',
    /** How much traffic to compare, 0..1. */
    sampleRate: process.env.WAREHOUSE_READ_COMPARE_SAMPLE,
    /** PostgreSQL cancels the comparison query at this point. */
    timeoutMs: process.env.WAREHOUSE_READ_COMPARE_TIMEOUT_MS,
    /** Past this many at once, a comparison is dropped rather than queued. */
    maxConcurrent: process.env.WAREHOUSE_READ_COMPARE_CONCURRENCY,
    /** How often one finding logs its values before it only counts. 0 to
        log no values at all. */
    valueSamples: process.env.WAREHOUSE_READ_COMPARE_SAMPLES,
    /** A rolled-up summary every this many comparisons. 0 for never. */
    summaryEvery: process.env.WAREHOUSE_READ_COMPARE_SUMMARY_EVERY,
  },

  /**
   * Phase 5 step 3a: which store answers a Warehouse **read**.
   *
   * The third and last state of the read path, and the one the cutover needs.
   * `warehouseReadCompare` above does not have it: comparison mode reads
   * PostgreSQL and throws the answer away, because its whole purpose is to
   * prove the two agree without ever letting the unproven one reach a screen.
   * Proving they agree is not the same as acting on it, and until this
   * existed "switch reads" was a code change made during the freeze -- the
   * one moment in the whole migration when editing and rebuilding is least
   * affordable.
   *
   *   sheets (the default)  Google Sheets answers, as it always has.
   *   postgres              `WarehousePgReader` answers, and the Sheet is no
   *                         longer read. Comparison is moot and turns itself
   *                         off, because there is nothing left to compare
   *                         against.
   *
   * Read exactly like `warehouseWrites` below -- PostgreSQL only on the
   * literal string, so a half-set variable leaves reads where they were.
   *
   * **Reversible.** Reads are not the point of no return; writes are. Set it
   * back and restart and the Sheet answers again, because until
   * `WAREHOUSE_WRITES` flips the Sheet is still receiving every write and is
   * still current.
   */
  warehouseReads: {
    target: process.env.WAREHOUSE_READS === 'postgres'
      ? 'postgres' as const : 'sheets' as const,
  },

  /**
   * Phase 5 step 3b: which store a Warehouse **write** goes to.
   *
   * The mirror of `warehouseReadCompare`, and read the same defensive way —
   * PostgreSQL only when the variable says exactly `postgres`. Anything else,
   * including a half-set variable left over from a deploy, leaves writes
   * going where they have always gone.
   *
   * This is deliberately one switch and not one per domain. A receive that
   * lands in PostgreSQL while a transfer lands in the Sheet would leave two
   * partial records of the same day's stock and no way to reconcile them;
   * the only safe states are all of one or all of the other.
   *
   * **It does not flip itself at cutover.** Changing it is step 5 of the
   * approved order and needs the backfill verified first, because the moment
   * a write lands in PostgreSQL the Sheet is stale and going back is no
   * longer free.
   */
  warehouseWrites: {
    target: process.env.WAREHOUSE_WRITES === 'postgres'
      ? 'postgres' as const : 'sheets' as const,
  },

  /**
   * The earliest business date the operational ledger shows.
   *
   * Opening balances come from the agreed stock position, not from replaying
   * history, so the movements before that position was struck no longer say
   * anything about what is in the warehouse. They are kept -- patch numbering
   * and duplicate detection both read the whole ledger, and losing them would
   * reissue patch numbers that are already in use -- but showing them on the
   * movements screen would invite somebody to add them up and get a figure
   * that disagrees with the stock.
   *
   * So this hides them, and hides nothing else. It is a display floor on one
   * read path, not a filter on the data: `nextPatch()` and `alreadyPosted()`
   * are deliberately not subject to it.
   *
   * Empty means no floor, which is what every environment that has not been
   * cut over should have.
   */
  warehouseLedger: {
    from: process.env.WAREHOUSE_LEDGER_FROM || '',
  },

  attachments: {
    bucket: process.env.S3_ATTACHMENTS_BUCKET || '',
    /* Its own variable, falling back to AWS_REGION. SES and the bucket do not
       have to live in the same region, and one shared value would make
       whichever was set second silently wrong for the other. */
    region: process.env.S3_ATTACHMENTS_REGION || process.env.AWS_REGION || 'eu-west-1',
  },

  /**
   * The durable webhook worker.
   *
   * Off by default, and that default is load-bearing: with it off the API
   * keeps processing webhooks inline exactly as it does today, so deploying
   * the worker code changes nothing until somebody turns it on. With it on the
   * API stops processing inline and the worker owns the queue -- never both,
   * because the worker claims events and the inline path does not.
   */
  webhookWorker: {
    enabled: process.env.WEBHOOK_WORKER_ENABLED === 'true',
    /* How long to wait before asking for work again when there was none. The
       floor on latency for an event whose Redis nudge was lost, which is the
       only case it governs -- a nudge that arrives wakes the loop at once. */
    pollMs: Number(process.env.WEBHOOK_WORKER_POLL_MS || 1000),
    /* Identifies this process in lease_owner. Diagnostic, and the thing that
       stops a restarted worker from being mistaken for its former self. */
    id: process.env.WEBHOOK_WORKER_ID || `${process.env.HOSTNAME || 'worker'}-${process.pid}`,
  },

  /**
   * Whether the tasks and tickets module is part of this deployment.
   *
   * On by default, so development and any existing environment keep working;
   * production turns it off explicitly. When off the module is never
   * constructed at all -- no routes, no scheduler, no emails -- rather than
   * being hidden behind a navigation entry that is no longer rendered. A module
   * that is merely invisible still sweeps its SLAs and still emails managers
   * about tickets nobody is looking at, which is a worse state than either on
   * or off.
   *
   * The tables keep their rows. This is a decision about what runs, not about
   * what is stored, and turning it back on is one line of configuration.
   */
  tasks: {
    enabled: process.env.TASKS_MODULE_ENABLED !== 'false',
  },

  /**
   * Zoho Books.
   *
   * `mode` is the safety catch and matches the legacy app's: `off` posts
   * nothing, `dry` builds the exact body and logs it without sending, `live`
   * sends. It starts at `off`, so a server that has not been deliberately
   * pointed at an organisation cannot write to anybody's accounts.
   *
   * `organizationId` decides whose books are written to, which is why it has
   * no default: a server that has not been told must post nowhere rather than
   * somewhere plausible.
   */
  zoho: {
    mode: process.env.ZOHO_MODE ?? 'off',
    dc: process.env.ZOHO_DC ?? 'com',
    organizationId: process.env.ZOHO_ORG ?? '',
    clientId: process.env.ZOHO_CLIENT_ID ?? '',
    clientSecret: process.env.ZOHO_CLIENT_SECRET ?? '',
    refreshToken: process.env.ZOHO_REFRESH_TOKEN ?? '',
    /* No account ids here. They are not configuration: the expense account is
       chosen per request from the whole expense chart and the custody target
       is one of about fifteen, so they are cached from Zoho and picked when a
       payment is recorded. See fin_zoho_accounts. */
  },

  mail: {
    enabled: process.env.MAIL_ENABLED === 'true',
    region: process.env.AWS_REGION || 'eu-west-1',
    from: process.env.MAIL_FROM || 'technology@worood.co',
    fromName: process.env.MAIL_FROM_NAME || 'WOROOD HUB',
  },

  shopify: {
    shopDomain: process.env.SHOPIFY_SHOP_DOMAIN || 'worood-designs.myshopify.com',
    apiVersion: process.env.SHOPIFY_API_VERSION || '2026-07',
    clientId: process.env.SHOPIFY_CLIENT_ID || '',
    // Doubles as the webhook HMAC key. This is NOT the access token; confusing
    // the two produces a signature that never verifies and an error that does
    // not point at the cause.
    clientSecret: process.env.SHOPIFY_CLIENT_SECRET || 'dev-webhook-secret',
    // Accepted alongside clientSecret during rotation: Shopify can take up to
    // an hour to start signing with a newly rotated secret.
    previousClientSecret: process.env.SHOPIFY_PREVIOUS_CLIENT_SECRET || '',
    /* 'client_credentials' | 'offline'.
     *
     * The default was 'fixture', which replayed JSON captured read-only from
     * the store. That was the right default while the Dev Dashboard app did not
     * exist and the dashboards had to be built against something. It is the
     * wrong one now: a deployment missing its credentials would start, look
     * healthy, and serve figures from a file nobody remembered was there.
     *
     * Failing to start is the better outcome -- see the check below. */
    tokenStrategy: process.env.SHOPIFY_TOKEN_STRATEGY || 'client_credentials',
    offlineAccessToken: process.env.SHOPIFY_OFFLINE_TOKEN || '',
    /** Advanced plan. Configuration, so a plan change is an edit not a defect. */
    costRestoreRate: parseInt(process.env.SHOPIFY_COST_RESTORE_RATE || '200', 10),

    /**
     * Where Shopify should deliver webhooks. It must be a public HTTPS address:
     * Shopify calls in from its own network and cannot reach localhost, so on a
     * development machine this is an ngrok or Cloudflare tunnel, or empty.
     *
     * Empty is a supported state rather than a misconfiguration. Registration
     * refuses to run without it and says why, which is better than registering
     * a subscription pointing at an address that will fail eight times and be
     * deleted -- leaving a dashboard that looks fine and receives nothing.
     */
    webhookBaseUrl: process.env.SHOPIFY_WEBHOOK_BASE_URL || '',

    /**
     * Scheduled work: reconciliation, snapshots, the subscription watchdog.
     *
     * On by default whenever the source is live. The original default was off,
     * on the reasoning that a developer should not start calling Shopify on a
     * timer without meaning to -- but the effect was that a developer who had
     * gone to the trouble of configuring live credentials got a dashboard that
     * never updated itself, and had to discover an undocumented environment
     * variable to fix it. Nothing about that is safer; it is just quieter.
     *
     * Set this to `false` explicitly to opt out --
     * worth doing when two machines point at the same store, since both would
     * otherwise reconcile and spend the rate-limit budget twice for one set of
     * numbers.
     */
    scheduleEnabled: process.env.SHOPIFY_SCHEDULE_ENABLED !== 'false',
  },

  sync: {
    reconcileIntervalMinutes: parseInt(process.env.RECONCILE_MINUTES || '15', 10),
    reconcileOverlapMinutes: 5,
    rawPayloadRetentionDays: parseInt(process.env.RAW_PAYLOAD_RETENTION_DAYS || '30', 10),
    /** Purpose-bound. Shopify sets no maximum; this is Worood's policy value. */
    customerPiiRetentionDays: parseInt(process.env.PII_RETENTION_DAYS || '540', 10),
    /** A dashboard older than this shows a banner instead of a stale figure. */
    staleAfterMinutes: parseInt(process.env.STALE_AFTER_MINUTES || '180', 10),
  },

  portalOrigin: process.env.PORTAL_ORIGIN || 'http://localhost:5173',
};

/**
 * Refuse to start without Shopify credentials.
 *
 * There used to be a fixture source to fall back on, so a missing client id was
 * survivable -- the dashboards filled with captured JSON and somebody noticed
 * eventually. With the fixtures gone there is no fallback, and the failure mode
 * without this check is the quietest kind there is: the service starts, every
 * sync fails in a log nobody is reading, and the dashboards show an empty store.
 *
 * Failing at boot is louder and cheaper. A deployment that cannot work should
 * say so while somebody is still watching it deploy.
 */
if (config.mail.enabled && !config.mail.from.includes('@')) {
  throw new Error('MAIL_FROM must be an address SES has verified for this domain.');
}

if (config.shopify.tokenStrategy === 'client_credentials'
    && (!config.shopify.clientId || !config.shopify.clientSecret)) {
  throw new Error(
    'SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET are required. ' +
    'Set them in the environment, or set SHOPIFY_TOKEN_STRATEGY=offline to run ' +
    'the portal without the sales module talking to Shopify.');
}