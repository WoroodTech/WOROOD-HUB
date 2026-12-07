/**
 * The verdict on a finished job order, and the sentence that reports it.
 *
 * `reconcile()` lived in `rolls.service.ts` and was pure and tested there.
 * It is here now for one reason: the PostgreSQL implementation of
 * `complete()` did not call it, or anything like it. It set the job order to
 * Delivered and answered `{ ok: true }` — no variance, no waste percentage,
 * no flag, and nothing written to `wh_job_orders.variance` or `.flag`, which
 * are columns `0054` created for exactly this.
 *
 * So on the PostgreSQL path, closing a job order with forty pieces
 * unaccounted for looked identical to closing one that balanced, and the
 * screen that prints the verdict had nothing to print. The arithmetic was
 * never wrong; it was never performed.
 *
 * Both implementations now reach the same verdict through the same function,
 * and the shared writer contract test asserts they agree on the numbers.
 */
import { BadRequestException } from '@nestjs/common';

/** The three tolerances, with the Apps Script's own defaults behind them. */
export interface ReconcileLimits {
  shortagePct: number;
  checkPct: number;
  wastePct: number;
}

export const RECONCILE_DEFAULTS: ReconcileLimits = {
  shortagePct: 5, checkPct: 2, wastePct: 5,
};

/** What came back from the workshop, and what the fabric should have made. */
export interface ReconcileInput {
  expected: number;
  a: number;
  b: number;
  c: number;
  fabricationWaste: number;
  materialWaste: number;
  dryClean: number;
}

export interface Reconciliation {
  variance: number;
  deficitPct: number;
  wastePct: number;
  flags: string[];
}

/**
 * The verdict on a finished job order — `rlReconcile_`, unchanged.
 *
 * Variance is what the fabric was expected to yield, less everything that
 * came back as a piece and everything accounted for as waste. A positive
 * number is fabric nobody can account for; a negative one means more came
 * back than the metres should have produced, which is a counting question
 * rather than a windfall.
 *
 * Pure, so it can be tested without a sheet or a database.
 */
export function reconcile(
  w: ReconcileInput, limits: ReconcileLimits,
): Reconciliation {
  const n = (v: unknown) => Number(v) || 0;
  const expected = n(w.expected);
  const waste = n(w.fabricationWaste) + n(w.materialWaste) + n(w.dryClean);
  const variance = expected - (n(w.a) + n(w.b) + n(w.c) + waste);

  const pct = (part: number) =>
    expected > 0 ? Math.round((part / expected) * 10000) / 100 : 0;
  const deficitPct = pct(variance);
  const wastePct = pct(waste);

  const flags: string[] = [];
  if (deficitPct > limits.shortagePct) flags.push('Shortage — investigate');
  else if (deficitPct > limits.checkPct) flags.push('Check');
  else if (deficitPct < -limits.checkPct) flags.push('Over-delivery');
  else flags.push('OK');

  if (wastePct > limits.wastePct) flags.push(`High waste ${wastePct}%`);

  return { variance, deficitPct, wastePct, flags };
}

/**
 * The sentence written against the job order when it is closed.
 *
 * It is stored, not derived on read, so it says what was true at the moment
 * somebody signed the order off — which is the point of it. Built here so
 * the two implementations cannot word the same verdict differently.
 *
 * The second half only appears when the warehouse's count disagrees with
 * what the workshop reported, and it names both, because the question that
 * follows is always *"which of us is wrong"*.
 */
export function completionFlag(
  rc: Reconciliation,
  patches: number,
  received: { a: number; b: number; c: number },
  workshopSaid: { a: number; b: number; c: number },
): string {
  let flag = `${rc.flags.join(' · ')} · ${patches} patch`
    + `${patches > 1 ? 'es' : ''}`;

  if (received.a !== workshopSaid.a
    || received.b !== workshopSaid.b
    || received.c !== workshopSaid.c) {
    flag += ` · Differs from workshop (A ${workshopSaid.a} / B `
      + `${workshopSaid.b} / C ${workshopSaid.c})`;
  }
  return flag;
}

/** The log line a completion writes, worded once for both stores. */
export const completionDetail = (
  received: { a: number; b: number; c: number },
  expected: number, rc: Reconciliation, flag: string,
) => `A ${received.a} · B ${received.b} · C ${received.c} of expected `
  + `${expected} · variance ${rc.variance} (${rc.deficitPct}%) · ${flag}`;

/** A patch on a job order, as either store names it. */
export interface PatchState {
  /** The patch number. `batch_no` in PostgreSQL, `batch` in the sheet. */
  batch?: number;
  batch_no?: number;
  status: string;
  /** Whether the workshop has said it is finished with the order. */
  fullyDelivered?: boolean;
}

/**
 * Everything that has to be true before a job order can be completed.
 *
 * Three refusals in a fixed order, and the third one matters most:
 *
 * **The workshop has to have said it is finished.** Without it the warehouse
 * can close an order while the workshop is still producing against it, and
 * the pieces that arrive afterwards have nowhere to go — the order is
 * reconciled, so they read as a shortage somewhere else. The Sheets
 * implementation refused this; the PostgreSQL one did not check it at all,
 * so on that path an order could be reconciled out from under a workshop
 * still working on it.
 */
export function assertReadyToComplete(
  patches: PatchState[], serial: string,
): void {
  if (!patches.some((x) => x.status === 'Received')) {
    throw new BadRequestException('Receive at least one patch first.');
  }

  const waiting = patches.filter((x) => x.status === 'Reported');
  if (waiting.length) {
    throw new BadRequestException(
      `Patch ${waiting.map((x) => `#${x.batch ?? x.batch_no}`).join(', ')} `
      + `${waiting.length === 1 ? 'is' : 'are'} reported by the workshop `
      + 'but not received yet.');
  }

  if (!patches.some((x) => x.fullyDelivered)) {
    throw new BadRequestException(
      `The workshop has not closed ${serial} yet (Close rolls) — `
      + 'more quantity may still come.');
  }
}

/**
 * What saving the plan answers with.
 *
 * Declared rather than inferred because the two implementations returned
 * different unions of optional fields, and because the inferred Sheets type
 * had a real hole in it: the duplicate branch returned `{ ok, duplicate }`
 * with no `changes`, and the planning screen reads `r.changes` directly —
 * so a retried save told the user *"undefined changes saved."* Every branch
 * now carries every field.
 */
export interface SavePlanResult {
  ok: true;
  /** True when this `txId` was already saved. Nothing was written. */
  duplicate: boolean;
  /** Plan-log entries written. `0` on a duplicate. */
  changes: number;
  /** Rolls in the plan afterwards. `0` on a duplicate, which changed nothing. */
  rolls: number;
}
