/**
 * The rules a stock posting has to pass, independent of where it is written.
 *
 * Phase 5 step 2d. These came out of `WarehouseTransactionsService` unchanged
 * — same checks, same order, same wording — because the Sheets writer and the
 * PostgreSQL writer enforcing *slightly* different rules is the failure that
 * would be hardest to see and worst to have: a posting the old path refuses
 * and the new one accepts is a count somebody reconciles against physical
 * stock months later.
 *
 * So there is one definition and both call it. `transactions.service.ts` now
 * imports from here rather than holding its own copies.
 *
 * Every rule here came out of the Apps Script, and most exist because
 * something went wrong once. The guards are not decoration.
 */
import { BadRequestException } from '@nestjs/common';
import {
  RETURN_LOCATION, RETURN_WAREHOUSES, TxType, WAREHOUSE_LOCATIONS,
} from '../domain';

/** How much free text one posting's note may carry. */
export const OPERATION_NOTE_MAX = 500;

export interface PostLine {
  /** The item's description — what the ledger calls it. */
  item: string;
  quantity: number;
}

export interface PostInput {
  /** A key of TX_TYPES: NEW_ORDER, RETURN, RECEIVING, … */
  type: string;
  lines: PostLine[];

  warehouse: string;
  location?: string;

  /** For a transfer: where it goes. The warehouse above is where it leaves. */
  toWarehouse?: string;
  toLocation?: string;

  nationalOrder?: string;
  globalOrder?: string;
  patch?: string;

  /**
   * Book this Receiving somewhere other than the supplier warehouse.
   *
   * Only the workshop receipt uses it: `rlPostStock_` books pieces coming
   * back from the workshop into WH-03 as a staging step, then transfers
   * them out by grade. Booking them into WH-01 instead would make a
   * workshop receipt indistinguishable from fabric arriving on a lorry, and
   * the transfers that follow would find nothing to move.
   *
   * It also keeps the caller's own patch rather than taking a supplier
   * serial, because the patch is the job order number and that is what
   * makes the movement traceable back to the signed paper.
   */
  intoWarehouse?: string;

  /** For `Shortage & Over`, which way it goes. */
  direction?: 'in' | 'out';

  /**
   * The per-row annotation, as the original ledger carried it.
   *
   * Column Q of `Scarves Inventory`, written straight onto every movement
   * row this posting produces. The rolls and QC services set it to describe
   * what a row *is* — `R000418 hand-back round 2` — which is a property of
   * the row and not something a person typed. Untouched by the note below.
   */
  notes?: string;

  /**
   * The optional note for the whole posting, entered once.
   *
   * Receiving is where it is asked for: a delivery arrives short, or comes
   * in as a replacement, and that is one fact about the delivery however
   * many items are on it. It is stored once on the `wh_operations` row and
   * read back by every movement that operation produced — see migration
   * 0086. Nothing copies it into the movement rows.
   *
   * Optional. A posting without one behaves exactly as it did before.
   */
  operationNote?: string;

  /**
   * The caller's own key for this posting.
   *
   * Sent by the browser and reused on a retry, so a connection that drops
   * after the server accepted the post does not put the same movement in
   * twice when the person presses the button again.
   */
  opId?: string;

  /**
   * The earlier Return this one is being declared different from.
   *
   * The `priorToken` a `DUPLICATE_RETURN` refusal came back with, handed
   * straight back. It means "I have seen that posting and this is not it",
   * and it is a token rather than a flag so that it goes stale the moment
   * another identical Return is written — see `write/return-rules.ts`.
   *
   * It gets past the duplicate rule and nothing else. The quantity ceiling
   * is not confirmable at all, because stock that was never sold cannot
   * come back however sure anybody is.
   */
  confirmDuplicateOf?: string;

  /**
   * This posting is one leg of a larger operation that the module itself
   * composed, and the duplicate-by-reference check does not apply to it.
   *
   * A workshop receipt is one Receiving into WH-03 followed by up to four
   * Transfers out of it by grade, and **all five carry the job order as
   * their patch** — which is the point: that is what ties them together on
   * the paper. The reference check exists to stop a *person* posting the
   * same patch twice, and against a legitimate multi-leg operation it
   * refuses the second leg and leaves the stock in the staging warehouse.
   *
   * The Sheets path never hit this, and not because it was designed not to:
   * its legs go on a queue, so `alreadyPosted()` reads a sheet that does not
   * have the earlier legs in it yet. The guard was being skipped by
   * accident, which is exactly the kind of thing that stops working when the
   * write becomes immediate.
   *
   * So it is declared instead. Set only by the module's own composers
   * (`rolls.receiveBatch`, `qc.confirm`), never from a request body — the
   * screens cannot reach it. Each leg still carries its own `opId`, so a
   * retry of a half-finished run skips what already went in.
   */
  partOf?: string;
}

/* ====================================================== the checks === */

/**
 * Trim the lines, refuse the nonsense, and add up repeats.
 *
 * The same item twice in one posting is added up rather than written as two
 * rows — two rows would make the duplicate check and the balance read both
 * harder to reason about for no gain.
 */
export function cleanLines(lines: PostLine[] | undefined): PostLine[] {
  if (!Array.isArray(lines) || !lines.length) {
    throw new BadRequestException('Add at least one item.');
  }

  const out: PostLine[] = [];
  const seen = new Map<string, number>();

  for (const l of lines) {
    const item = String(l?.item ?? '').trim();
    const qty = Number(l?.quantity);

    if (!item) throw new BadRequestException('One of the lines has no item.');
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new BadRequestException(`"${item}": the quantity must be 1 or more.`);
    }
    if (!Number.isInteger(qty)) {
      throw new BadRequestException(`"${item}": stock is counted in whole pieces.`);
    }
    if (qty > 100_000) {
      throw new BadRequestException(`"${item}": that quantity looks like a typo.`);
    }

    const key = item.toLowerCase();
    if (seen.has(key)) {
      /* The same item twice on one posting is one movement. */
      out[seen.get(key)!].quantity += qty;
    } else {
      seen.set(key, out.length);
      out.push({ item, quantity: qty });
    }
  }

  return out;
}

/**
 * The posting's note, trimmed, or `null` when there is nothing to say.
 *
 * One note for the whole operation however many items it moves, so this is
 * checked once here rather than per line.
 */
export function cleanOperationNote(value: unknown): string | null {
  const note = String(value ?? '').trim();
  if (!note) return null;
  if (note.length > OPERATION_NOTE_MAX) {
    throw new BadRequestException(
      `The note is longer than ${OPERATION_NOTE_MAX} characters.`);
  }
  return note;
}

/**
 * The warehouse and location must exist, and be given when required.
 *
 * **Mutates `dto.location` for a return into WH-05**, deliberately and
 * exactly as it always has — see the rule below.
 */
export function assertPlaces(type: TxType, dto: PostInput): void {
  const check = (w: string, loc: string, what: string) => {
    if (!w) throw new BadRequestException(`Choose the ${what}.`);

    const known = WAREHOUSE_LOCATIONS[w];
    if (known === undefined) {
      throw new BadRequestException(`${w} is not a warehouse.`);
    }
    /* A warehouse with no sub-locations takes none; one that has them
       needs the right one, not just any string. */
    if (known.length === 0) {
      if (loc) throw new BadRequestException(`${w} has no locations inside it.`);
      return;
    }
    if (!loc) {
      if (type.locationRequired) {
        throw new BadRequestException(`Choose the location inside ${w}.`);
      }
      return;
    }
    if (!known.includes(loc)) {
      throw new BadRequestException(`"${loc}" is not a location in ${w}.`);
    }
  };

  /*
   * A return goes to WH-02 or WH-05, and nowhere else.
   *
   * The Apps Script's own rule, word for word: "A return goes to WH-02 or
   * WH-05 only". WH-02 is the shelf it goes back on sale from and WH-05 is
   * where it waits to be looked at; a return into the workshop or into
   * receiving is stock nobody is counting.
   */
  if (dto.type === 'RETURN' && !RETURN_WAREHOUSES.includes(dto.warehouse)) {
    throw new BadRequestException(
      `A return goes to ${RETURN_WAREHOUSES.join(' or ')} only.`);
  }

  /*
   * Inside WH-05 a return lands on Return Check, whatever was chosen.
   *
   * The Apps Script sets it rather than asking — `h.loc = 'Return Check'` —
   * because the other two locations there are quality cycles a return has
   * not entered yet. Set here too, so a return cannot be filed under a shelf
   * it is not on.
   */
  if (dto.type === 'RETURN' && dto.warehouse === 'WH-05') {
    dto.location = RETURN_LOCATION;
  }

  check(dto.warehouse, dto.location ?? '', 'warehouse');

  if (type.mode === 'transfer') {
    check(dto.toWarehouse ?? '', dto.toLocation ?? '', 'warehouse it goes to');
    if (dto.warehouse === dto.toWarehouse
        && (dto.location ?? '') === (dto.toLocation ?? '')) {
      throw new BadRequestException('A transfer has to go somewhere else.');
    }
  }
}

/**
 * An order or a patch, where the kind needs one.
 *
 * `patchIssuedByServer` says the patch will be supplied rather than typed,
 * which is true of a supplier Receiving: nobody enters its serial, the
 * server hands one out.
 *
 * The Sheets writer passes `false` because it fills `dto.patch` with the
 * next serial *before* calling this. The PostgreSQL writer passes `true`,
 * because it allocates the serial inside the posting's own transaction —
 * which is the right place for it (§2.12) and means the patch is legitimately
 * still empty here. Without this, every plain supplier Receiving would be
 * refused for a number the person was never asked for.
 */
export function assertReferences(
  type: TxType, dto: PostInput, patchIssuedByServer = false,
): void {
  if (type.order && !String(dto.nationalOrder ?? '').trim()
      && !String(dto.globalOrder ?? '').trim()) {
    throw new BadRequestException('Enter the order number.');
  }
  if (type.dup === 'patch' && !patchIssuedByServer
      && !String(dto.patch ?? '').trim()) {
    throw new BadRequestException('Enter the patch number.');
  }
}

/** Which way the stock goes. */
export function directionOf(type: TxType, dto: PostInput): 'in' | 'out' | 'none' {
  if (type.mode === 'sel') {
    if (dto.direction !== 'in' && dto.direction !== 'out') {
      throw new BadRequestException(
        `${type.kind} has to say whether this is stock in or stock out.`);
    }
    return dto.direction;
  }
  if (type.mode === 'transfer') return 'out';
  if (type.mode === 'none') return 'none';
  return type.mode;
}

/**
 * An item name, for comparing.
 *
 * Only ever used to match two names against each other — never to write one.
 * What goes into the ledger is the catalogue's own spelling, double spaces
 * and all, because that is what the existing rows have and what the sheet's
 * own formulas produce.
 *
 * 216 items in the catalogue have a double space in their name: the
 * Description column joins three cells, and the colour cell has a trailing
 * space. Sixteen of those names are already in the ledger exactly like that.
 */
export function normalise(name: string): string {
  return String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/* ================================================= the shaped rows === */

/** One row of the ledger, before it is written anywhere. */
export interface MovementDraft {
  item: string;
  qtyIn: number;
  qtyOut: number;
  warehouse: string;
  location: string;
}

/**
 * The movements this posting becomes.
 *
 * A transfer is two rows — one out of where it was, one into where it goes.
 * That is what the sheet's balance columns are built to read, and it is also
 * what `wh_balances` is: a quantity per item per place, with no notion of a
 * row that is in two places at once.
 *
 * A `Cancelled` row moves nothing and is **not** a movement — see
 * `ledger-writer.ts` for where it goes instead.
 */
export function buildMovements(
  type: TxType, dto: PostInput, lines: PostLine[],
  direction: 'in' | 'out' | 'none',
): MovementDraft[] {
  const out: MovementDraft[] = [];
  for (const l of lines) {
    if (type.mode === 'transfer') {
      out.push({
        item: l.item, qtyIn: 0, qtyOut: l.quantity,
        warehouse: dto.warehouse, location: dto.location ?? '',
      });
      out.push({
        item: l.item, qtyIn: l.quantity, qtyOut: 0,
        warehouse: dto.toWarehouse!, location: dto.toLocation ?? '',
      });
    } else if (direction === 'none') {
      out.push({
        item: l.item, qtyIn: 0, qtyOut: 0,
        warehouse: dto.warehouse, location: dto.location ?? '',
      });
    } else if (direction === 'in') {
      out.push({
        item: l.item, qtyIn: l.quantity, qtyOut: 0,
        warehouse: dto.warehouse, location: dto.location ?? '',
      });
    } else {
      out.push({
        item: l.item, qtyIn: 0, qtyOut: l.quantity,
        warehouse: dto.warehouse, location: dto.location ?? '',
      });
    }
  }
  return out;
}
