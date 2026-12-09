/**
 * What a Warehouse **write** has to be able to do, independent of where it
 * lands.
 *
 * The mirror of `read/warehouse-reader.ts`, and here for the same reason.
 * Two implementations of each operation already existed — the service that
 * writes to Google Sheets, and the `*.pg.ts` class beside it — but nothing
 * held them to the same shape. They were free to drift, and they had:
 * `rolls.close()` answers `{ ok: true }` on one side and
 * `{ ok: true, rolls: 3 }` on the other, which is a frontend contract
 * quietly broken by a field appearing.
 *
 * So each contract below is the thing both sides must satisfy, and
 * `test/warehouse-writer-contract.test.ts` runs one set of assertions
 * against both. A difference either gets fixed or gets declared; it does not
 * get discovered after cutover.
 *
 * **Abstract classes, not interfaces**, because Nest resolves a dependency
 * by its runtime type and an interface has none — the same reason
 * `WarehouseReader` is one.
 *
 * ## What this is not
 *
 * It is not a second Warehouse application. The controller keeps its routes,
 * the services keep their business rules, and nothing here re-implements a
 * decision: a rule both sides need lives in a shared module beside this one
 * (`posting-rules.ts` is the pattern), so it is written once and used twice.
 * What differs between the two implementations is storage — a cell range
 * versus a locked transaction — and that is the only thing that should.
 */
import type { Principal } from '../../../common/auth';
import type { PostInput } from './posting-rules';
import { RECEIVING_WAREHOUSE, TX_TYPES } from '../domain';

export type { PostInput };

/**
 * The nine kinds of movement, as the forms need to see them.
 *
 * Storage-neutral and always was: it is `TX_TYPES` turned into what a form
 * can read, with no ledger in it anywhere. It sat on the Sheets writer
 * because that was the only writer when it was written, and the controller
 * reached past its own port to call it — which is how a method with no
 * storage in it came to be a reason to keep a Sheets service registered.
 */
export function movementKinds() {
  return Object.entries(TX_TYPES).map(([key, t]) => ({
    key,
    kind: t.kind,
    mode: t.mode,
    needsOrder: !!t.order,
    needsLocation: !!t.locationRequired,
    duplicateBy: t.dup ?? null,
    managerOnly: !!t.managerOnly,
    /*
     * What the server decides, so the form does not ask for it.
     *
     * The first pass enforced these in `post()` and left the form drawing
     * a warehouse picker and a patch field anyway — whatever somebody
     * typed was silently discarded, which looks exactly like the rule not
     * working. Stated here, the form can hide what it cannot change.
     */
    fixedWarehouse: key === 'RECEIVING' ? RECEIVING_WAREHOUSE : null,
    /* A supplier receiving takes `R.O nnn`; a transfer takes `TRA-nnnnn`.
       Both are issued inside the posting transaction, so the form shows the
       number and does not offer to change it. */
    serialIssued: key === 'RECEIVING' || key === 'TRANSFER',
  }));
}

/**
 * What a posting answers with — the same shape from either implementation.
 *
 * It lives here rather than beside one of them, which is the point: a field
 * added on one side is a field the other side's type no longer satisfies,
 * and that is a compile error instead of a frontend finding out.
 */
export interface PostResult {
  ok: true;
  alreadyPosted: boolean;
  /**
   * The ids this posting produced.
   *
   * The `wh_movements` rows this posting wrote, already durable when the
   * reply leaves — or, for a posting that moves nothing by design
   * (`Cancelled`), the `wh_operations` row that records it.
   *
   * They were `wh_sheet_events` ids once, when a queue still carried
   * movements to Google and "posted" meant "queued". `GET post-status`
   * went on looking them up in that table after the queue was gone, which
   * is what made a committed return read as a failure on 9 December 2026.
   */
  events: string[];
  rows: number;
}

/**
 * Posting a movement: receiving, transfers, returns to stock, adjustments.
 *
 * The centre of the module. Everything else moves paper; this moves stock,
 * and it is the one operation where a wrong answer shows up as a number
 * nobody can account for.
 */
export abstract class WarehouseTxWriter {
  /**
   * Record a movement.
   *
   * `canManage` is passed rather than resolved inside, because the
   * permission is the controller's to decide and an implementation that
   * looked it up itself would be a second place the rule lived.
   *
   * Must be **idempotent on `dto.opId`**: posting the same operation twice
   * answers `alreadyPosted: true` and writes nothing the second time. That
   * is what makes a retry after a timeout safe, and it is a property of the
   * contract rather than of either implementation.
   */
  abstract post(
    p: Principal, dto: PostInput, canManage: boolean): Promise<PostResult>;
}
