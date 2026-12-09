/**
 * When a Return may be posted, and when it is the same one arriving twice.
 *
 * Returns are the one movement a person legitimately posts against an order
 * more than once. The goods come back in pieces: some units are saleable and
 * go to WH-02, some need checking and go to WH-05 / Worood Quality, and a
 * customer who sends two of three items back on Monday may send the third on
 * Friday. The screen has offered both destinations since it was written.
 *
 * The ledger's generic duplicate guard cannot express that. It matches on
 * (reference, kind) across the whole ledger — see `findDuplicate` in
 * `ledger-writer.ts` — so the first Return for an order makes every later one
 * impossible, whatever warehouse, item or quantity it carries. That rule is
 * right for `NEW ORDER` (an order ships once) and for `Receiving` (a patch
 * arrives once). For `Return` it is wrong in both directions: it forbids the
 * second leg of one return, and it would happily accept a second return of
 * the whole order if the first had been posted under a different reference
 * spelling.
 *
 * ## What replaces it
 *
 * Three rules, checked in this order, because the order is what makes the
 * refusal say the useful true thing rather than merely a true thing — and
 * what stops a refusal offering an override that the next rule would
 * reject.
 *
 *   1. **The ceiling.** Cumulative returned quantity per item may never
 *      exceed what that order shipped of it. This is the hard invariant,
 *      and it is first because nothing confirms past it: stock that was
 *      never sold cannot come back, however certain anybody is.
 *
 *   2. **The unknown order.** An order with no `NEW ORDER` row in the ledger
 *      has no shipped quantity to measure against — it predates the ledger,
 *      or it was sold outside the portal. There the old rule stands: one
 *      Return and no more. Guessing a ceiling would be inventing one.
 *
 *   3. **The same request again.** Identical content — same order, same
 *      destination, same items and quantities — against *any* earlier
 *      Return on that order, with no time limit. Refused, naming the
 *      earlier posting, unless the operator acknowledges that exact
 *      posting by its token. Last, so that the one refusal which offers a
 *      way past it is only ever reached by a request the quantities
 *      already allow.
 *
 * ## Why rule 1 exists at all, when postings are idempotent
 *
 * `opId` already makes a retry free: the same operation id posted twice
 * returns the first result and writes nothing. That covers the dropped
 * connection, which is what it was built for.
 *
 * It does not cover a retry that arrives under a *new* operation id, and on
 * 9 December 2026 production produced exactly that. `post-status` looked for
 * the posting's ids in `wh_sheet_events` while the PostgreSQL writer had
 * returned `wh_movements` ids, so a posting that had committed was displayed
 * as a failure; the screen had already minted a fresh `opId` on the success
 * it was busy mis-reporting, and the operator pressed the button again. The
 * generic guard caught that one. With rule 2 alone it would not have: an
 * order of two units, one returned and one retried, totals two and clears
 * the ceiling.
 *
 * So the content is checked as well as the key. Both are needed and neither
 * is sufficient:
 *
 *   `opId`      exact, free, and only as reliable as the client that sends it
 *   content     client-independent, and cannot tell a true repeat from a
 *               genuine second identical return at all
 *
 * ## The limit of this, stated rather than hidden
 *
 * Content identity is ambiguous and no amount of fingerprinting resolves
 * it: two units of the same item coming back to the same place on the same
 * order is the same description whether it happened once or twice. So a
 * machine cannot decide, and the design puts a person there instead — but
 * it makes sure the person is deciding with the facts in front of them, and
 * that nothing *except* a person can get past it:
 *
 *   · a replay cannot, because the token it carries goes stale the instant
 *     the first one commits
 *   · a client that never saw the refusal cannot, because it has no token
 *   · the quantity ceiling is checked first and no token moves it
 *
 * What remains is an operator who is shown "posted four minutes ago by
 * you", and confirms anyway. The only thing that would close that is an
 * identifier created when the return is *authorised* — an RMA number
 * travelling with the goods — which is a business change and not a code
 * one. Until there is one, this is where the decision honestly sits.
 *
 * ## There is no Shopify identifier to use instead
 *
 * `sd_refunds` carries a refund's total and its order and nothing else — no
 * line items, no quantities. And a return is a physical event: the goods
 * arrive before, after, or without a refund ever being issued. There is no
 * Shopify object that identifies "this return request", so one cannot be
 * borrowed. What exists is the operator's own submission, which is what
 * `opId` and this fingerprint between them identify.
 */
import { normalise } from './posting-rules';

/**
 * One line of a return, as these rules see it.
 *
 * `key` is the catalogue item's id, not the name the operator typed. Two
 * names can mean one item — an alias, or a name kept only so history
 * resolves after a merge — and a ceiling counted by name would let the same
 * stock come back twice under its two spellings. `label` is carried
 * alongside purely so a refusal can name the item the way the person on the
 * screen knows it.
 */
export interface ReturnLine {
  key: string;
  label: string;
  quantity: number;
}

/** An earlier Return against the same order, as the ledger holds it. */
export interface PriorReturn {
  /**
   * What a confirmation has to name to be accepted.
   *
   * The posting's `wh_operations` id where it has one, and its time and
   * place where it does not — see `returnHistory` in `ledger-writer.ts`.
   * It is opaque to the screen, which only ever hands back the one it was
   * given.
   */
  token: string;
  /** `returnFingerprint` of what that posting contained. */
  fingerprint: string;
  /** When it was posted, for the message. */
  postedAt: Date;
  /** The business date it carries, which is what the operator recognises. */
  day: string;
  /** Who posted it. */
  by: string;
}

export interface ReturnCheck {
  /** The order number as the request gave it, for the message. */
  reference: string;
  warehouse: string;
  location: string;
  /** The lines being posted now, already cleaned, summed and resolved. */
  lines: ReturnLine[];
  /**
   * What this order shipped, per item id.
   *
   * `null` means the ledger holds no `NEW ORDER` for the reference at all,
   * which is rule 3 — not the same as an order that shipped nothing.
   */
  shipped: Map<string, number> | null;
  /** What has already come back against this order, per item id. */
  alreadyReturned: Map<string, number>;
  /** Every Return already posted against this order, newest first. */
  priorReturns: PriorReturn[];
  /**
   * The `token` of the posting the operator was shown and has acknowledged.
   *
   * Not a boolean. A confirmation has to name *which* earlier posting it is
   * saying this one differs from, and that name has to be the latest
   * identical posting as the ledger holds it right now. Two consequences,
   * and both are the point:
   *
   *   · a request cannot be replayed into a second movement — the moment
   *     the first one commits it becomes the latest identical posting, so
   *     the token in the replayed body is stale and the refusal stands
   *   · a confirmation cannot be sent blind, by a client that never saw a
   *     refusal, because it has nothing to put here
   */
  confirmDuplicateOf?: string;
}

export type ReturnRefusalCode =
  /** Identical content, recently, and not confirmed. */
  | 'DUPLICATE_RETURN'
  /** More would come back than ever went out. */
  | 'OVER_RETURN'
  /** No `NEW ORDER` row, and a Return already exists. */
  | 'RETURN_ALREADY_POSTED';

export interface ReturnRefusal {
  code: ReturnRefusalCode;
  message: string;
  /**
   * For `DUPLICATE_RETURN`: the posting this refusal is about.
   *
   * Sent back as `confirmDuplicateOf` to post anyway. Absent on the two
   * refusals that nothing confirms.
   */
  priorToken?: string;
  /**
   * Whether confirming would let it through.
   *
   * Only `DUPLICATE_RETURN` is confirmable. The other two are refusals about
   * the stock itself and no confirmation moves them, which is why this is a
   * field rather than something the screen infers from the code.
   */
  confirmable: boolean;
}

/**
 * What identifies a return request, from what the operator typed.
 *
 * The order, where the goods are going, and the items with their quantities
 * — sorted, so two submissions that differ only in the order of the lines
 * are the same request. Quantities are in, because returning one unit and
 * then another is two requests, not one repeated.
 *
 * The warehouse and location are in, which is what lets the WH-02 leg and
 * the WH-05 leg of one return both be posted: they are different requests by
 * construction, and neither needs confirming.
 */
export function returnFingerprint(
  reference: string, warehouse: string, location: string,
  lines: Array<{ key: string; quantity: number }>,
): string {
  const items = lines
    .map((l) => `${l.key}\u0001${Number(l.quantity) || 0}`)
    .sort()
    .join('\u0002');
  return [
    normalise(reference).replace(/^#/, ''),
    normalise(warehouse),
    normalise(location),
    items,
  ].join('\u0003');
}

/** `2026-12-09 10:14` — enough to recognise a posting, no more. */
function at(when: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(when.getUTCHours())}:${pad(when.getUTCMinutes())}`;
}

/**
 * May this Return be posted?
 *
 * Returns the refusal, or `null` to allow it. Pure: every fact it needs is
 * passed in, so the rules can be read, and tested, without a database.
 */
export function checkReturn(input: ReturnCheck): ReturnRefusal | null {
  const mine = returnFingerprint(
    input.reference, input.warehouse, input.location, input.lines);

  /* --------------------------------------------- 1. the ceiling -------- */
  /*
   * First, because it is the only one of the three that nothing overrides.
   * A refusal that offers a confirmation the next check would reject
   * anyway is two refusals where one would do, and it teaches the operator
   * that confirming is how you get past a refusal — which for this one it
   * is not.
   */
  const shipped = input.shipped;
  for (const line of shipped ? input.lines : []) {
    const want = Number(line.quantity) || 0;
    const out = shipped!.get(line.key) ?? 0;
    const back = input.alreadyReturned.get(line.key) ?? 0;
    if (back + want > out) {
      return {
        code: 'OVER_RETURN',
        confirmable: false,
        message:
          `${input.reference} shipped ${out} of "${line.label}"`
          + (back ? `, and ${back} ${back === 1 ? 'has' : 'have'} already come back` : '')
          + `. Returning ${want} more would put ${back + want} back against `
          + `${out} sold. Nothing was posted.`,
      };
    }
  }

  /* ----------------------------------------- 2. the unknown order ------ */
  /*
   * The ceiling's absence, which is a different thing from a ceiling of
   * zero and has to say so.
   */
  if (input.shipped === null) {
    const prior = input.priorReturns[0];
    if (prior) {
      return {
        code: 'RETURN_ALREADY_POSTED',
        confirmable: false,
        message:
          `Return for order ${input.reference} was already posted on `
          + `${prior.day} by ${prior.by || 'somebody'}. This order has no `
          + 'NEW ORDER row in the ledger, so there is no shipped quantity to '
          + 'check a second return against. Nothing was posted again.',
      };
    }
    return null;
  }

  /* ------------------------------------ 3. the same request again ------ */
  /*
   * Last, and reached only by a request the quantities allow. That is the
   * case the brief is about: two sold, one returned, and the retry of that
   * one under a fresh operation id — cumulative two, inside the ceiling,
   * and still the same goods counted twice.
   *
   * **The latest identical posting, with no time limit.** There was a ten
   * minute window here and it was wrong twice over: an identical request
   * eleven minutes later was accepted in silence, and a legitimate second
   * identical return nine minutes later was refused as a mistake. Neither
   * is a question about time. Asking always costs one click on the rare
   * occasion the same goods and quantities genuinely come back twice to the
   * same place; not asking costs stock that is on a shelf in the ledger
   * and not in the building.
   */
  const twin = input.priorReturns.find((r) => r.fingerprint === mine) ?? null;

  if (twin && input.confirmDuplicateOf !== twin.token) {
    const units = input.lines.reduce((n, l) => n + (Number(l.quantity) || 0), 0);
    return {
      code: 'DUPLICATE_RETURN',
      confirmable: true,
      /* What the screen must send back to confirm. Specific to this
         posting, so it goes stale the moment another one is written. */
      priorToken: twin.token,
      message:
        `The same return was posted at ${at(twin.postedAt)} on ${twin.day} `
        + `by ${twin.by || 'somebody'} — ${units} unit(s) of the same item(s) `
        + `for ${input.reference}, to ${input.warehouse}`
        + `${input.location ? ` / ${input.location}` : ''}. `
        + 'Nothing was posted again. If this is the same return arriving '
        + 'twice, it is already in the ledger and there is nothing to do. '
        + 'If these are different goods coming back, confirm it and it will '
        + 'go in as a second return.',
    };
  }

  return null;
}
