/**
 * Talking to Zoho Books.
 *
 * Two jobs, kept apart from everything that decides *what* to send: holding a
 * usable access token, and making one HTTP call. Nothing here knows what a
 * request or a payment is.
 *
 * The mode is the most important thing in this file. `off` makes every call a
 * no-op, `dry` builds the exact body and logs it without sending, and `live`
 * sends. The legacy app has the same three and it is the reason this can be
 * tested at all: a dry run proves the bodies are right against real
 * configuration without creating anything in the accounts.
 */
import { Injectable, Logger } from '@nestjs/common';
import { config } from '../../../common/config';

export type ZohoMode = 'off' | 'dry' | 'live';

export class ZohoError extends Error {
  /**
   * Names the system that refused, which is what tells `AllExceptionsFilter`
   * this message was written to be read rather than hidden.
   *
   * Without it the filter has no way to tell Zoho's own words -- "you are not
   * authorised to access this organisation", say -- from a stack trace, so it
   * treats both the same way and the portal shows "Something went wrong" for
   * every Zoho failure there is. See `UpstreamFailure` in common/errors.ts.
   */
  readonly upstream = 'Zoho Books';

  constructor(
    readonly status: number,
    message: string,
    /** Zoho's own numeric code, where it gave one. */
    readonly zohoCode?: number,
    /** Whether trying again later could reasonably succeed. */
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'ZohoError';
  }

  /** The name `UpstreamFailure` reads; `zohoCode` stays for existing callers. */
  get upstreamCode(): number | undefined { return this.zohoCode; }
}

/**
 * The access token.
 *
 * Zoho issues one that lasts an hour against a refresh token that does not
 * expire. Refreshing is rate-limited, so the token is held for its lifetime
 * and a refresh already in flight is joined rather than started again -- which
 * is what stops a burst of queued events from asking for several tokens at
 * once.
 *
 * Cached in the process rather than in Redis, because Redis lives in the
 * sales-dashboard module and reaching into it would tie Finance to Shopify for
 * no reason. The cost is one refresh per process per hour, which is nothing
 * against the allowance.
 */
@Injectable()
export class ZohoTokenManager {
  private readonly log = new Logger('ZohoToken');
  private cached: { token: string; expiresAt: number } | null = null;
  private inFlight: Promise<string> | null = null;

  async getToken(): Promise<string> {
    /* Thirty seconds of margin: a token that expires mid-flight produces a 401
       on a call that was about to create a payment, which is the worst moment
       for an avoidable failure. */
    if (this.cached && this.cached.expiresAt - Date.now() > 30_000) {
      return this.cached.token;
    }
    /* A refresh is already happening: wait for it rather than starting a
       second. Several queued events hitting an expired token at once is the
       normal case, not an unusual one. */
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.refresh().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async refresh(): Promise<string> {
    {
      const dc = config.zoho.dc || 'com';
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: config.zoho.refreshToken,
        client_id: config.zoho.clientId,
        client_secret: config.zoho.clientSecret,
      });

      let res: Response;
      try {
        res = await fetch(`https://accounts.zoho.${dc}/oauth/v2/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e: any) {
        /*
         * A plain Error here escapes as a bare 500 saying "Something went
         * wrong", because only an UpstreamFailure carries its message out to
         * the browser. Being unable to reach Zoho's token endpoint at all --
         * no egress, DNS, the wrong data centre in ZOHO_DC -- is a different
         * diagnosis from Zoho refusing the credentials, and it is worth
         * saying which of the two happened.
         */
        throw new ZohoError(0,
          `could not reach accounts.zoho.${dc} to refresh the token `
          + `(${e?.message ?? e}). Check ZOHO_DC and this server's outbound `
          + 'access.', undefined, true);
      }

      const json: any = await res.json().catch(() => ({}));

      if (!res.ok || !json.access_token) {
        /*
         * Zoho's own `error` is the useful half and is safe to pass on:
         * `invalid_client` means the client id or secret is wrong,
         * `invalid_code` that the refresh token does not belong to them. The
         * request body is never echoed -- that is what held the secret.
         *
         * Not retryable below 500: wrong credentials stay wrong, and marking
         * them retryable had the queue grinding through the same refusal
         * every few minutes.
         */
        throw new ZohoError(res.status,
          `refused to refresh the token (${json.error ?? res.status}). `
          + 'Check ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN '
          + 'all belong to the same Zoho account.',
          undefined, res.status >= 500);
      }

      const ttl = Number(json.expires_in ?? 3600) * 1000;
      this.cached = { token: json.access_token, expiresAt: Date.now() + ttl };

      this.log.log('refreshed the Zoho access token');
      return json.access_token;
    }
  }
}

@Injectable()
/**
 * Raised when a write is attempted while the connection is in dry mode.
 *
 * Its own class so the queue can tell "not sent on purpose" from "Zoho
 * refused this", and back off gently rather than burning retries.
 */
export class ZohoDryModeError extends Error {
  readonly dryMode = true;

  /* Same marking as ZohoError, for the same reason: "the connection is in dry
     mode so nothing was sent" is the single most useful sentence the portal
     can show when a purchase order silently fails to appear in Zoho, and it
     is precisely the sentence a bare 500 destroys. */
  readonly upstream = 'Zoho Books';
  readonly status = 503;
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = 'ZohoDryModeError';
  }
}

/* `@Injectable()` matters here: without it Nest cannot read the constructor's
   parameter types, so `tokens` arrives undefined and every call dies on
   `Cannot read properties of undefined (reading 'getToken')` — which is what
   happened when this decorator was displaced by the class above. */
@Injectable()
export class ZohoBooksClient {
  private readonly log = new Logger('ZohoBooks');

  constructor(private readonly tokens: ZohoTokenManager) {}

  get mode(): ZohoMode {
    return (config.zoho.mode as ZohoMode) ?? 'off';
  }

  get configured(): boolean {
    return !!(config.zoho.clientId && config.zoho.clientSecret
      && config.zoho.refreshToken && config.zoho.organizationId);
  }

  private get base(): string {
    return `https://www.zohoapis.${config.zoho.dc || 'com'}/books/v3`;
  }

  /**
   * One call.
   *
   * In `dry` the body is built, logged and not sent, and a fake id comes back
   * so the rest of the flow can be exercised end to end. The caller cannot
   * tell the difference, which is the point: a dry run proves the bodies
   * without a special code path that only runs in tests.
   */
  async call(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    opts: { body?: unknown; query?: Record<string, string> } = {},
  ): Promise<any> {
    if (this.mode === 'off') {
      throw new ZohoError(503,
        'the connection is switched off on this server (ZOHO_MODE is '
        + `"${config.zoho.mode}"; it must be "live" to send anything).`);
    }
    if (!this.configured) {
      /*
       * Names the ones that are missing.
       *
       * "Not configured" sent whoever read it to check all four, and the one
       * people forget is ZOHO_ORG: changing the Zoho account means a new
       * organisation id as well as a new client id and secret, and nothing
       * about the old value looks wrong when you read it.
       */
      const missing = [
        ['ZOHO_CLIENT_ID', config.zoho.clientId],
        ['ZOHO_CLIENT_SECRET', config.zoho.clientSecret],
        ['ZOHO_REFRESH_TOKEN', config.zoho.refreshToken],
        ['ZOHO_ORG', config.zoho.organizationId],
      ].filter(([, v]) => !v).map(([k]) => k);
      throw new ZohoError(503,
        `not configured on this server — ${missing.join(', ')} `
        + `${missing.length === 1 ? 'is' : 'are'} empty.`);
    }

    const query = new URLSearchParams({
      organization_id: config.zoho.organizationId,
      ...(opts.query ?? {}),
    });
    const url = `${this.base}${path}?${query}`;

    /*
     * Dry means "do not write", not "do not read".
     *
     * Short-circuiting every call made reads return a stub too, so the account
     * sync came back with nothing and looked exactly like a connection to an
     * empty organisation -- while a raw fetch against the same credentials
     * returned forty-six bank accounts. Hours went into the wrong question.
     *
     * A GET changes nothing in anybody's books, so it always goes through.
     * Only the calls that would create something are held back.
     */
    if (this.mode === 'dry' && method !== 'GET') {
      this.log.log(`[dry] ${method} ${path} ${JSON.stringify(opts.body ?? {})}`);
      /*
       * Refused, not faked.
       *
       * This used to return a stub id, and the worker wrote it down and
       * marked the event POSTED. So a real payment recorded while the
       * connection was in dry mode was never sent — it looked done, carried
       * an id beginning `dry-`, and switching to live did not bring it back
       * because nothing was left pending.
       *
       * Five payments were lost that way before anybody noticed. Throwing
       * instead leaves the event FAILED and retryable, so turning the
       * connection on is all it takes.
       */
      throw new ZohoDryModeError(
        `the connection is in dry mode, so this ${method} was not sent. `
        + 'Nothing was created in Zoho. Set ZOHO_MODE=live and try again; '
        + 'queued events are sent on their own once it is.');
    }

    /*
     * The token first, outside the try below.
     *
     * It used to be fetched inside it — `${await this.tokens.getToken()}`
     * sitting in the headers — so a refusal from Zoho's token endpoint was
     * caught by that catch and rewritten as "Zoho did not answer", retryable.
     * Both halves of that are wrong: Zoho answered, promptly, to say the
     * credentials were not good, and retrying wrong credentials for ever
     * never produces a different answer.
     *
     * It matters most at exactly the moment it is least welcome. After the
     * Zoho account is changed, every call in the module fails here, and this
     * is the line that decides whether the portal says "invalid_client" —
     * which names the problem — or "Zoho did not answer", which sends
     * somebody to check the network.
     */
    const token = await this.tokens.getToken();

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Zoho-oauthtoken ${token}`,
          'Content-Type': 'application/json',
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e: any) {
      /* A timeout is not a failure, it is an unknown: the call may well have
         succeeded. Marked retryable, and the retry looks for the record by its
         reference before creating anything. */
      throw new ZohoError(0, `Zoho did not answer: ${e?.message ?? e}`, undefined, true);
    }

    const json: any = await res.json().catch(() => ({}));

    const code = Number(json?.code);

    /*
     * Zoho reports failure two ways, and only one of them is an HTTP status.
     *
     * A great many of its errors come back as 200 with a non-zero `code` in
     * the body -- "you are not authorised for this organisation" among them.
     * Checking only res.ok let those through as success with an empty list,
     * which is how a connection to the wrong organisation looked exactly like
     * an organisation with no accounts in it. Zero means success; anything
     * else is an error whatever the status line says.
     */
    if (!res.ok || (Number.isFinite(code) && code !== 0)) {
      throw new ZohoError(
        res.status,
        json?.message ?? `Zoho refused the request (${res.status})`,
        Number.isFinite(code) ? code : undefined,
        /* Worth trying again: rate limited, or Zoho itself is unwell. A 400
           or an authorisation code means it will fail the same way next time. */
        res.status === 429 || res.status >= 500,
      );
    }
    return json;
  }

  /**
   * Put a file on a Zoho record.
   *
   * Its own method rather than a flag on `call`, because almost nothing is
   * shared: the body is multipart, the Content-Type must be left for fetch
   * to set (it carries the boundary, and naming it by hand is the classic
   * way to get "no file was uploaded" back from a server that did receive
   * one), and there is nothing to JSON.stringify.
   *
   * The mode rules are the same as everywhere else. A dry run does not send
   * files any more than it sends orders.
   */
  async upload(
    path: string, file: { name: string; type: string; bytes: Buffer },
  ): Promise<any> {
    if (this.mode === 'off') {
      throw new ZohoError(503,
        'the connection is switched off on this server (ZOHO_MODE is '
        + `"${config.zoho.mode}"; it must be "live" to send anything).`);
    }
    if (!this.configured) {
      throw new ZohoError(503, 'not configured on this server.');
    }
    if (this.mode === 'dry') {
      this.log.log(`[dry] POST ${path} attachment ${file.name}`);
      throw new ZohoDryModeError(
        `the connection is in dry mode, so ${file.name} was not uploaded.`);
    }

    const token = await this.tokens.getToken();
    const form = new FormData();
    form.append('attachment',
      new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);

    const query = new URLSearchParams({
      organization_id: config.zoho.organizationId,
    });

    let res: Response;
    try {
      res = await fetch(`${this.base}${path}?${query}`, {
        method: 'POST',
        headers: { Authorization: `Zoho-oauthtoken ${token}` },
        body: form,
        /* Longer than the 30s the JSON calls get: this one is carrying a
           file across the wire, and a ten-megabyte scan on a bad line is
           slow rather than broken. */
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e: any) {
      throw new ZohoError(0, `Zoho did not answer: ${e?.message ?? e}`,
        undefined, true);
    }

    const json: any = await res.json().catch(() => ({}));
    const code = Number(json?.code);
    if (!res.ok || (Number.isFinite(code) && code !== 0)) {
      throw new ZohoError(
        res.status,
        json?.message ?? `Zoho refused the attachment (${res.status})`,
        Number.isFinite(code) ? code : undefined,
        res.status === 429 || res.status >= 500,
      );
    }
    return json;
  }

  /**
   * Every page of a list, not just the first.
   *
   * Zoho returns at most 200 rows per page and says so only in a
   * `page_context` block that is easy to ignore -- and ignoring it is silent:
   * a chart of accounts with 250 entries comes back looking like one with 200,
   * and the 50 that are missing are missing from a dropdown rather than from
   * an error message.
   *
   * Capped at 25 pages. A list longer than five thousand rows means something
   * is wrong with the question being asked, and walking forever is a worse
   * failure than stopping.
   */
  async listAll(
    path: string, listKey: string, query: Record<string, string> = {},
  ): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 25; page++) {
      const res = await this.call('GET', path, {
        query: { ...query, page: String(page), per_page: '200' },
      });
      const rows = res?.[listKey];
      if (!Array.isArray(rows) || rows.length === 0) break;
      out.push(...rows);

      /* Zoho's own answer to "is there more". Trusted over counting rows,
         because a final page that happens to hold exactly 200 would otherwise
         look like a full one and cost a pointless extra call -- and worse, a
         short page in the middle would stop the walk early. */
      if (res?.page_context?.has_more_page !== true) break;
    }
    return out;
  }

  /**
   * Is there already a record carrying this reference?
   *
   * The answer to the failure nobody can prevent: Zoho created the record and
   * the reply never arrived, so a retry would create a second one. Looking
   * first turns an unknown into either "adopt it" or "create it".
   */
  async findByReference(kind: string, reference: string): Promise<string | null> {
    /* Runs in dry mode as well: it is a read, and letting it answer honestly
       means a dry run exercises the duplicate check rather than skipping it.
       In dry mode nothing was ever posted, so the honest answer is usually
       "no" -- which is the point. */
    try {
      const out = await this.call('GET', `/${kind}`, { query: { reference_number: reference } });
      const list = out?.[kind] ?? [];
      const hit = Array.isArray(list) ? list[0] : null;
      return hit ? (hit[idFieldFor(`/${kind}`)] ?? hit.id ?? null) : null;
    } catch (e: any) {
      /* A failed lookup must not look like "not found", which would licence
         creating a duplicate. Reported as retryable instead. */
      throw new ZohoError(e?.status ?? 0,
        `Could not check whether ${reference} already exists: ${e?.message ?? e}`,
        undefined, true);
    }
  }

  /**
   * What can this token actually see?
   *
   * Asked of `/organizations`, the one call that takes no organisation id, so
   * it answers "whose books am I connected to" rather than "is this
   * organisation reachable".
   *
   * With one caveat that cost an afternoon: `/organizations` needs a scope of
   * its own, and it is not among the module scopes a posting integration
   * otherwise requires. A refusal here therefore means EITHER that the account
   * has no access to Books OR merely that nobody granted the scope for asking
   * -- and those are completely different problems. `diagnose()` below is the
   * one to trust, because it tries the endpoints actually used.
   */
  async whoAmI(): Promise<{
    reachable: boolean;
    organizations: { id: string; name: string; isDefault: boolean }[];
    configuredOrgId: string;
    configuredOrgVisible: boolean;
    message?: string;
  }> {
    const configuredOrgId = config.zoho.organizationId;
    try {
      /* Deliberately not through call(): that attaches organization_id to
         every request, and the point here is to ask without one. */
      const res = await fetch(
        `https://www.zohoapis.${config.zoho.dc || 'com'}/books/v3/organizations`,
        {
          headers: { Authorization: `Zoho-oauthtoken ${await this.tokens.getToken()}` },
          signal: AbortSignal.timeout(20_000),
        });
      const json: any = await res.json().catch(() => ({}));
      const code = Number(json?.code);
      if (!res.ok || (Number.isFinite(code) && code !== 0)) {
        return {
          reachable: false, organizations: [], configuredOrgId,
          configuredOrgVisible: false,
          message: json?.message ?? `Zoho answered ${res.status}`,
        };
      }
      const orgs = (json?.organizations ?? []).map((o: any) => ({
        id: String(o.organization_id),
        name: o.name,
        isDefault: !!o.is_default_org,
      }));
      return {
        reachable: true,
        organizations: orgs,
        configuredOrgId,
        configuredOrgVisible: orgs.some((o) => o.id === configuredOrgId),
      };
    } catch (e: any) {
      return {
        reachable: false, organizations: [], configuredOrgId,
        configuredOrgVisible: false,
        message: e?.message ?? String(e),
      };
    }
  }

  /**
   * One probe per endpoint the integration uses, reporting raw results.
   *
   * Every call is a GET, so nothing is created or changed. The point is to see
   * which calls the granted scopes actually allow -- a scope list can be
   * accepted at grant time with some entries silently dropped, and the only
   * way to know is to try each one.
   */
  async diagnose(): Promise<{
    organizationId: string;
    dataCentre: string;
    mode: string;
    tokenRefreshed: boolean;
    tokenError: string | null;
    probes: ZohoProbe[];
  }> {
    const organizationId = config.zoho.organizationId;
    const dc = config.zoho.dc || 'com';

    let tokenRefreshed = false;
    let token = '';
    let tokenError: string | null = null;
    try {
      token = await this.tokens.getToken();
      tokenRefreshed = true;
    } catch (e: any) {
      tokenError = e?.message ?? String(e);
      return { organizationId, dataCentre: dc, mode: this.mode,
               tokenRefreshed, tokenError, probes: [] };
    }

    const targets: { path: string; what: string; listKey: string; withOrg: boolean }[] = [
      { path: '/organizations', what: 'which books this token can see',
        listKey: 'organizations', withOrg: false },
      { path: '/bankaccounts', what: 'the accounts money is paid from',
        listKey: 'bankaccounts', withOrg: true },
      { path: '/chartofaccounts', what: 'the expense accounts',
        listKey: 'chartofaccounts', withOrg: true },
      { path: '/contacts', what: 'suppliers', listKey: 'contacts', withOrg: true },
      { path: '/expenses', what: 'existing expenses', listKey: 'expenses', withOrg: true },
    ];

    const probes: ZohoProbe[] = [];
    for (const t of targets) {
      const query = new URLSearchParams(t.withOrg ? { organization_id: organizationId } : {});
      const url = `https://www.zohoapis.${dc}/books/v3${t.path}`
        + (query.toString() ? `?${query}` : '');
      try {
        const res = await fetch(url, {
          headers: { Authorization: `Zoho-oauthtoken ${token}` },
          signal: AbortSignal.timeout(20_000),
        });
        const json: any = await res.json().catch(() => ({}));
        const code = Number(json?.code);
        const list = json?.[t.listKey];
        probes.push({
          endpoint: t.path, what: t.what,
          httpStatus: res.status,
          zohoCode: Number.isFinite(code) ? code : null,
          message: json?.message ?? null,
          rows: Array.isArray(list) ? list.length : null,
          ok: res.ok && (!Number.isFinite(code) || code === 0),
        });
      } catch (e: any) {
        probes.push({
          endpoint: t.path, what: t.what, httpStatus: null, zohoCode: null,
          message: e?.message ?? String(e), rows: null, ok: false,
        });
      }
    }

    return { organizationId, dataCentre: dc, mode: this.mode,
             tokenRefreshed, tokenError: null, probes };
  }
}

/**
 * Try every endpoint the integration needs and report exactly what came back.
 *
 * Written after a diagnosis went wrong. `whoAmI` asks `/organizations`, which
 * needs a scope the posting integration has no other use for -- so a missing
 * scope there was reported as "this account cannot see Zoho Books", sending
 * somebody off to recreate a connection that was fine.
 *
 * This makes no inference at all. It reports the HTTP status, Zoho's own code
 * and message, and how many rows came back, per endpoint. Reading five lines
 * of that is quicker than reasoning about one conclusion that might be wrong.
 */
export interface ZohoProbe {
  endpoint: string;
  what: string;
  httpStatus: number | null;
  zohoCode: number | null;
  message: string | null;
  rows: number | null;
  ok: boolean;
}

function idFieldFor(path: string): string {
  if (path.startsWith('/expenses')) return 'expense_id';
  if (path.startsWith('/vendorpayments')) return 'vendor_payment_id';
  if (path.startsWith('/banktransactions')) return 'transaction_id';
  if (path.startsWith('/purchaseorders')) return 'purchaseorder_id';
  return 'id';
}