import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';

/**
 * A failure that came from a system outside this one, carrying its own words.
 *
 * The filter below hides internal detail on purpose: a stack trace or a
 * Postgres constraint name is nobody's business and is often a clue worth
 * keeping quiet. But a message Zoho sent back is in a different class. It was
 * written to be read by whoever is holding the account, it says what is
 * actually wrong -- wrong organisation, expired token, connection switched off
 * -- and swallowing it leaves the portal saying only "Something went wrong"
 * for the one category of failure the person reading it can usually fix
 * themselves.
 *
 * That is exactly what happened after the Zoho account was changed: every
 * call failed, and all anybody could see was a bare 500 on the purchase-order
 * reference. The reason was sitting in the server log the whole time.
 *
 * Marked structurally rather than by `instanceof`, so this file stays free of
 * imports from any feature module -- `common` must not depend on `finance`.
 */
export interface UpstreamFailure {
  /** The system that refused, in words, e.g. 'Zoho Books'. */
  readonly upstream: string;
  /** The status it answered with. 0 when it never answered at all. */
  readonly status: number;
  readonly message: string;
  /** Its own error code, where it gave one distinct from the status. */
  readonly upstreamCode?: number;
  /** Whether the same call could reasonably succeed later. */
  readonly retryable?: boolean;
}

function isUpstreamFailure(e: unknown): e is UpstreamFailure & Error {
  return e instanceof Error
    && typeof (e as Partial<UpstreamFailure>).upstream === 'string'
    && typeof (e as Partial<UpstreamFailure>).status === 'number';
}

/**
 * What status to answer when an upstream system refuses.
 *
 * Its status is a fact about *its* call, not ours, so it is not simply passed
 * through. A 401 from Zoho does not mean the person's session here expired --
 * answering 401 would log them out of the portal over a server-side
 * credential problem. The same goes for 403 and 404.
 *
 * So: anything that is the upstream's own fault or configuration becomes 502
 * (the portal reached it and it refused) or 503 (it was unreachable or
 * switched off). Only a 429 is worth forwarding as itself, because it means
 * exactly the same thing to the caller.
 */
function statusForUpstream(e: UpstreamFailure): number {
  if (e.status === 429) return HttpStatus.TOO_MANY_REQUESTS;
  if (e.status === 0 || e.status >= 500) return HttpStatus.SERVICE_UNAVAILABLE;
  if (e.status === 503) return HttpStatus.SERVICE_UNAVAILABLE;
  return HttpStatus.BAD_GATEWAY;
}

/** One JSON envelope for every failure, so the portal has exactly one error
 *  shape to handle and internal detail never reaches the browser. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse();
    const req = ctx.getRequest();

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Something went wrong';
    let details: unknown;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse() as any;
      message = typeof body === 'string' ? body : body.message ?? exception.message;
      if (Array.isArray(message)) { details = message; message = message[0]; }
    } else if (isUpstreamFailure(exception)) {
      /*
       * Logged as well as returned. The browser gets the sentence; the log
       * keeps the status and code that say which of the half-dozen ways this
       * can go wrong it actually was.
       */
      status = statusForUpstream(exception);
      message = `${exception.upstream}: ${exception.message}`;
      details = {
        upstream: exception.upstream,
        upstreamStatus: exception.status,
        upstreamCode: exception.upstreamCode,
        retryable: exception.retryable ?? false,
      };
      this.logger.warn(
        `${req.method} ${req.url} — ${exception.upstream} ${exception.status}`
        + `${exception.upstreamCode ? ` code ${exception.upstreamCode}` : ''}: `
        + exception.message);
    } else {
      this.logger.error(`${req.method} ${req.url}`,
        exception instanceof Error ? exception.stack : String(exception));
    }

    res.status(status).json({
      error: { status, message, details, path: req.url, at: new Date().toISOString() },
    });
  }
}
