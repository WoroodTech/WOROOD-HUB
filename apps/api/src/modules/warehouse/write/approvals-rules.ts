/**
 * What both approval implementations have to agree about.
 *
 * The interesting part is how a correction says *which movement* it is
 * correcting, because the two stores name it differently and the screen was
 * written against one of them.
 */
import { BadRequestException } from '@nestjs/common';

/**
 * Asking for a movement to be edited or deleted.
 *
 * Both identifiers are optional and **at least one is required**, which is
 * not a fudge — it is the shape the transition actually has:
 *
 *   `rowNumber`   what the screen sends today. The Sheet's ledger row, and
 *                 the only handle that exists while the Sheet is
 *                 authoritative.
 *   `movementId`  what identifies a movement in PostgreSQL, and what
 *                 `pending()` now returns from both implementations so the
 *                 screen can start sending it.
 *
 * Making `movementId` required would have broken the existing screen on the
 * day writes switched. Making `rowNumber` required would have made
 * corrections impossible for anything posted after the switch, because a
 * movement the application writes has no sheet row at all. So both are
 * accepted, each implementation resolves whichever it can, and the screen
 * can move from one to the other on its own schedule.
 */
export interface ApprovalRequestInput {
  kind: 'EDIT' | 'DELETE';
  /** The Sheet's ledger row. What the screen sends today. */
  rowNumber?: number;
  /** The movement's id. What a correction should name from now on. */
  movementId?: string;
  changes?: Record<string, string | number>;
  reason?: string;
}

/** Either/or, refused in one place so both implementations refuse alike. */
export function assertIdentifiesAMovement(dto: ApprovalRequestInput): void {
  const hasRow = Number.isInteger(dto.rowNumber) && Number(dto.rowNumber) >= 2;
  const hasId = String(dto.movementId ?? '').trim().length > 0;
  if (!hasRow && !hasId) {
    throw new BadRequestException(
      'Say which movement this is about — either its ledger row or its id.');
  }
}

/** `EDIT` or `DELETE` and nothing else, refused identically on both sides. */
export function assertKind(kind: unknown): asserts kind is 'EDIT' | 'DELETE' {
  if (kind !== 'EDIT' && kind !== 'DELETE') {
    throw new BadRequestException('A request is either an edit or a delete.');
  }
}

/**
 * A reason is required.
 *
 * The manager deciding it has only this to go on; the movement itself
 * rarely says why it is wrong.
 */
export function requireReason(reason: unknown): string {
  const out = String(reason ?? '').trim();
  if (!out) {
    throw new BadRequestException('Say why — the manager deciding this reads it.');
  }
  return out;
}
