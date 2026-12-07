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

export type { PostInput };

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
   * On the Sheets path these are `wh_sheet_events` rows waiting to be
   * written to Google. On the PostgreSQL path they are the `wh_movements`
   * rows themselves, already durable — same shape, and a strictly better
   * thing to be holding.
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
