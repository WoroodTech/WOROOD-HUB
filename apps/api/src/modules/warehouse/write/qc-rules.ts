/**
 * What both quality-check implementations have to agree about when a
 * hand-back is confirmed.
 *
 * Confirming is the one step in the domain where stock moves, and the two
 * implementations had drifted on three things at once: what the call answers
 * with, which counts are refused, and — the one that matters — *when* the
 * refusal happens relative to the rows being written.
 *
 * ## The answer
 *
 * The Sheets service returns `{ ok, rows, difference }`. The PostgreSQL one
 * returned `{ ok }`. The confirm screen reads `difference` to show the keeper
 * what they just booked against what quality had claimed, so on the
 * PostgreSQL path that panel would simply have rendered nothing — no error,
 * no figures, nobody told. `confirmDifference()` builds it once.
 *
 * ## `rows`
 *
 * Two per confirmed line, because a hand-back is a transfer and a transfer
 * is two ledger rows: out of WH-05 and into the destination. That is true of
 * both stores — the Sheets one enqueues two sheet rows, the PostgreSQL one
 * posts a TRANSFER that writes two `wh_movements`. Same number, same
 * meaning, so `rows` is comparable across the switch. (`events` is not, and
 * is deliberately not part of this.)
 *
 * ## The reason for a changed count, and when it is demanded
 *
 * Quality said fifty and the keeper counted forty-eight: those two pieces are
 * a miscount, a loss, or something still in a box, and which cannot be worked
 * out later from the numbers. So a count that differs needs a note.
 *
 * The Sheets implementation demanded that note **after** enqueuing the ledger
 * rows. A keeper who corrected a quantity and left the note empty therefore
 * got an error, saw the round still Waiting, and confirmed again — and both
 * attempts' rows reached the sheet. The stock moved twice for one hand-back.
 * Hoisting the check in front of the writing is not a behaviour change
 * anybody asked for; it is the bug that reordering was hiding. Both
 * implementations now validate everything before anything is written.
 */
import { BadRequestException } from '@nestjs/common';

/** Two ledger rows per confirmed line: out of WH-05, into the destination. */
export const ROWS_PER_CONFIRMED_LINE = 2;

/** One line of what the keeper counted. */
export interface CountedLine {
  item: string;
  warehouse: string;
  location: string;
  quantity: number;
}

/** One line of what quality said it was handing back. */
export interface HandedBackLine {
  item: string;
  warehouse: string;
  location: string;
  quantity: number;
}

/** What the confirm screen shows: quality's figure against the keeper's. */
export interface ConfirmDifference {
  item: string;
  handedBack: number;
  counted: number;
  /** Counted minus handed back. Negative is a shortfall, which is the usual case. */
  gap: number;
}

/**
 * The same comparison everywhere.
 *
 * Item name case-insensitively, warehouse and location exactly. Written once
 * because it is used four times per confirm and a line that matched in the
 * validation loop but not in the difference loop would produce a `difference`
 * entry claiming quality handed back nothing.
 */
const sameLine = (a: { item: string; warehouse: string; location?: string },
                  b: { item: string; warehouse: string; location?: string }) =>
  String(a.item).toLowerCase() === String(b.item).toLowerCase()
  && a.warehouse === b.warehouse
  && String(a.location ?? '') === String(b.location ?? '');

/**
 * A counted quantity, refused in the same words both services already use.
 *
 * Both have a private `whole()` that says exactly this; this is the one the
 * shared rule applies, so a count rejected on one path is rejected on the
 * other with the same sentence.
 */
function countOf(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new BadRequestException('The count must be a whole number, 0 or more.');
  }
  return n;
}

/**
 * What the keeper counted, cleaned up and refused if it is nothing.
 *
 * Blank items and zero quantities are dropped rather than refused: a count
 * sheet with empty rows on it is normal. A count with nothing left after
 * that is a recall, and says so.
 */
export function countedLines(raw: unknown): CountedLine[] {
  const out = (Array.isArray(raw) ? raw : []).map((x: any) => ({
    item: String(x?.item ?? '').trim(),
    warehouse: String(x?.warehouse ?? '').trim(),
    location: String(x?.location ?? '').trim(),
    quantity: countOf(x?.quantity),
  })).filter((x) => x.item && x.quantity > 0);

  if (!out.length) {
    throw new BadRequestException('Nothing was counted — recall it instead.');
  }
  return out;
}

/**
 * Every counted line has to be one quality named, and no larger.
 *
 * More than was sent is not a bigger hand-back, it is a different movement —
 * stock that arrived from somewhere else and should be recorded as found.
 */
export function assertCountedWasHandedBack(
  counted: CountedLine[], handedBack: HandedBackLine[], round: number,
): void {
  for (const c of counted) {
    const match = handedBack.find((l) => sameLine(l, c));
    if (!match) {
      throw new BadRequestException(
        `"${c.item}" into ${c.warehouse}${c.location ? ` / ${c.location}` : ''} `
        + `was not part of hand-back ${round}.`);
    }
    if (c.quantity > match.quantity) {
      throw new BadRequestException(
        `"${c.item}": quality handed back ${match.quantity}, and `
        + `${c.quantity} were counted.`);
    }
  }
}

/** Quality's figure against the keeper's, for the lines where they differ. */
export function confirmDifference(
  counted: CountedLine[], handedBack: HandedBackLine[],
): ConfirmDifference[] {
  return counted.map((c) => {
    const said = Number(handedBack.find((l) => sameLine(l, c))?.quantity ?? 0);
    return { item: c.item, handedBack: said, counted: c.quantity, gap: c.quantity - said };
  }).filter((d) => d.gap !== 0);
}

/**
 * A changed quantity needs a reason, demanded before anything is written.
 *
 * Counting the same as quality said needs no note: agreeing is not an
 * exception, and asking for one would teach people to type a full stop.
 */
export function requireReasonForDifference(
  difference: ConfirmDifference[], note: string,
): void {
  if (!difference.length) return;
  if (String(note ?? '').trim().length >= 3) return;

  const which = difference.slice(0, 3).map((d) => d.item).join(', ');
  throw new BadRequestException(
    `Say why the count differs on ${which}`
    + `${difference.length > 3 ? ` and ${difference.length - 3} more` : ''}.`);
}

/* ===================================== what a batch looks like, read ==== */

/**
 * One line of a batch, as every screen reads it.
 *
 * `got` is `number | null` and the null is load-bearing: a line nobody has
 * counted yet and a line counted as zero are different states, and only the
 * second one means a shortfall. PostgreSQL stores the distinction
 * (`wh_qc_lines.got` is nullable); the Sheets JSON blob cannot, and always
 * answers with a number. So the type admits both and the screens are already
 * written to ask `state.received` before trusting the figure.
 */
export interface QcBatchLine {
  item: string;
  sent: number;
  got: number | null;
  done: number;
  short: number;
}

/** One hand-back on a batch, as the quality screen renders it. */
export interface QcBatchRound {
  n: number;
  status: string;
  lines: any[];
  confirmedLines?: any[];
  [extra: string]: any;
}

/** A shortage or a recovery, with the reason somebody typed at the time. */
export interface QcAdjustment {
  item: string;
  quantity: number;
  reason: string;
  at: any;
  by: string;
}

/**
 * A whole batch — the one shape `batches()` and `batch()` answer with,
 * whichever store they read.
 *
 * The two had diverged on nearly every field name: `created`/`createdAt`,
 * `txId`/`reference`, and `location`, `stored`, `updated` and
 * `state.shortages` existed on one side only. The quality screen reads
 * `location`, `created` and `updated` directly, so against the PostgreSQL
 * service every card would have read *"undefined · opened Invalid DateTime"*
 * and the list would have lost its order — with no error anywhere.
 *
 * Both names are kept where they differed, rather than one being renamed:
 * the screen is written against the first set and nothing should have to
 * change on the day writes switch.
 */
export interface QcBatchView {
  /** The sheet's row. `0` from PostgreSQL, which has no sheet row. */
  rowNumber: number;
  /** PostgreSQL's identifier. Empty from the Sheets service. */
  id: string;
  serial: string;
  status: string;
  /** The stored status, before it is derived. Only ever `New` or `Cancelled`. */
  stored: string;
  created: any;
  /** The same instant as `created`, under the name the PostgreSQL service used. */
  createdAt: any;
  createdBy: string;
  /** The transfer that sent the stock to quality. */
  txId: string;
  /** The same value as `txId`, under the name the PostgreSQL service used. */
  reference: string;
  /** Worood Quality or Workshop Quality, from the serial. */
  location: string;
  cycle: 'Q' | 'W';
  lines: QcBatchLine[];
  state: {
    received: any;
    receivedBy: string;
    receiveNote: string;
    ack: { at: any; by: string; note: string } | null;
    rounds: QcBatchRound[];
    shortages: QcAdjustment[];
    found: QcAdjustment[];
    [extra: string]: any;
  };
  updated: any;
}

/* ============================================ writing one off, finding == */

/** Recording a shortage, or a recovery. */
export interface QcAdjustmentInput {
  serial: string;
  item: string;
  quantity: number;
  /** Why. Required for a shortage. */
  reason?: string;
  /** The same field under the name the PostgreSQL service used. */
  comment?: string;
}

/**
 * Why pieces are being written off, demanded.
 *
 * A shortage with no reason is a number that nobody can act on weeks later,
 * which is exactly when it gets read. The Sheets service required this and
 * the PostgreSQL one accepted an optional `comment` and then discarded it;
 * both now require it and both store it.
 */
export function shortageReason(dto: QcAdjustmentInput): string {
  const out = String(dto.reason ?? dto.comment ?? '').trim();
  if (!out) throw new BadRequestException('Say what happened to them.');
  return out;
}

/** The note on a recovery. Optional: the quantity mostly says it. */
export function foundComment(dto: QcAdjustmentInput): string {
  return String(dto.comment ?? dto.reason ?? '').trim();
}
