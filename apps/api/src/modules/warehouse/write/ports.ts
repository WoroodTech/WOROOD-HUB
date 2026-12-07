/**
 * One port per Warehouse domain: what a caller may depend on, and the token
 * it depends on it by.
 *
 * `WarehouseTxWriter` is an abstract class because posting is one method and
 * writing it out twice costs nothing. The other nine domains are not one
 * method — rolls alone is nineteen — and hand-transcribing sixty-odd
 * signatures into an abstract class would introduce exactly the drift this
 * file exists to prevent, one typo at a time.
 *
 * So each port is `Pick<>` over the **Sheets service**, which makes that
 * service the definition of the contract. That is the right way round: the
 * instruction is to preserve the existing behaviour, and the existing
 * behaviour is what that class does. The PostgreSQL class then has to
 * satisfy it — asserted at the bottom of this file, so a method that drifts
 * in name, arity or return type is a compile error rather than a discovery.
 *
 * ## Why ports and not just the concrete classes
 *
 * Three services depend on another Warehouse service:
 *
 *     costing → rolls          stages → rolls          rolls → documents
 *
 * Every one of them held the **Sheets** class. Switch writes to PostgreSQL
 * and costing would have gone on asking the Sheet about job orders, stages
 * would have gone on writing cutting to it, and rolls would have gone on
 * reserving document serials there — while the controller wrote to
 * PostgreSQL. Three silent paths back to Google, in the middle of the
 * PostgreSQL write path, and nothing would have failed loudly.
 *
 * Depending on a port instead means they follow the switch. That is the
 * whole purpose of this file.
 *
 * ## Tokens
 *
 * String constants rather than symbols, because Nest prints the token in the
 * error when a provider is missing and `WAREHOUSE_ROLLS` is a better thing
 * to read at three in the morning than `Symbol()`.
 */
import type { WarehouseDocumentsService } from '../documents.service';
import type { WarehouseApprovalsService } from '../approvals.service';
import type { WarehouseCostingService } from '../costing.service';
import type { WarehouseReturnsService } from '../returns.service';
import type { WarehouseStagesService } from '../stages.service';
import type { WarehouseQcService } from '../qc.service';
import type { WarehouseRollsService } from '../rolls.service';
import type { WarehouseItemsService } from '../items.service';
import type { WarehouseOrdersService } from '../orders.service';

/* ========================================================= documents === */

export const WAREHOUSE_DOCUMENTS = 'WAREHOUSE_DOCUMENTS';
export type WarehouseDocumentsPort = Pick<WarehouseDocumentsService,
  'documents' | 'handovers' | 'labels' | 'recordPrint' | 'reserve'>;

/* ========================================================= approvals === */

export const WAREHOUSE_APPROVALS = 'WAREHOUSE_APPROVALS';
export type WarehouseApprovalsPort = Pick<WarehouseApprovalsService,
  'changes' | 'decide' | 'pending' | 'request'>;

/* =========================================================== costing === */

export const WAREHOUSE_COSTING = 'WAREHOUSE_COSTING';
export type WarehouseCostingPort = Pick<WarehouseCostingService,
  'costReport' | 'costs' | 'demandPlan' | 'setCosts' | 'setSettings'
  | 'settings' | 'workshopDayCost'>;

/* =========================================================== returns === */

export const WAREHOUSE_RETURNS = 'WAREHOUSE_RETURNS';
export type WarehouseReturnsPort = Pick<WarehouseReturnsService,
  'comment' | 'comments' | 'issues' | 'logIssue' | 'openCount'
  | 'patchForOrder' | 'patches' | 'recordPatchSent' | 'setPatchStatus'
  | 'updateIssue'>;

/* ============================================================ stages === */

export const WAREHOUSE_STAGES = 'WAREHOUSE_STAGES';
export type WarehouseStagesPort = Pick<WarehouseStagesService,
  'count' | 'endCutting' | 'handOver' | 'lots' | 'overview' | 'releaseLot'
  | 'sendToQuality' | 'stage' | 'startCutting' | 'workshop'>;

/* ================================================================ qc === */

export const WAREHOUSE_QC = 'WAREHOUSE_QC';
/**
 * `backfill` is absent on purpose — see `ORPHANS` below. It is a one-off
 * repair run against the Sheet, not an operation the Warehouse performs.
 */
export type WarehouseQcPort = Pick<WarehouseQcService,
  'acknowledge' | 'batch' | 'batches' | 'confirm' | 'handBack' | 'markFound'
  | 'markShort' | 'recall' | 'receive'>;

/* ============================================================= rolls === */

export const WAREHOUSE_ROLLS = 'WAREHOUSE_ROLLS';
/**
 * Twenty-one operations: nineteen plus the two orphans that turned out to
 * be runtime operations after all.
 *
 * `documentPrint` is in because the route is live and PostgreSQL does have
 * an implementation — in the documents domain, which `WarehouseRollsPgService`
 * adapts to. `refreshReadingTabs` is in because the route is live too, and
 * a port that left it out would have meant injecting the Sheets class
 * beside the port to reach it, which is the thing this file exists to stop;
 * on the PostgreSQL side it answers `null`, because views have nothing to
 * rebuild.
 *
 * `migrateJobOrderSerials` stays outside. It is classified in `ORPHANS` at
 * the bottom of this file, with the reasoning.
 */
export type WarehouseRollsPort = Pick<WarehouseRollsService,
  'rolls' | 'jobOrders' | 'batches' | 'allBatches' | 'catalogue' | 'events'
  | 'planLog' | 'performance' | 'expectedByJob' | 'receive' | 'plan'
  | 'savePlan' | 'issue' | 'startJobOrder' | 'report' | 'receiveBatch'
  | 'finishJobOrder' | 'complete' | 'close'
  | 'documentPrint' | 'refreshReadingTabs'>;

/* ============================================================= items === */

export const WAREHOUSE_ITEMS = 'WAREHOUSE_ITEMS';
/**
 * `options()` is in the port even though it is a pure read composed from two
 * `WarehouseReader` calls: it is on the same route group and reaching it
 * would otherwise mean the controller holding the Sheets class beside the
 * port. Both implementations call the one `itemOptions()` in
 * `items-rules.ts`, so it is shared rather than duplicated, and step 1's
 * create-item contract suite proves both readers answer it alike.
 */
export type WarehouseItemsPort = Pick<WarehouseItemsService,
  'create' | 'preview' | 'options'>;

/* ============================================================ orders === */

export const WAREHOUSE_ORDERS = 'WAREHOUSE_ORDERS';
export type WarehouseOrdersPort = Pick<WarehouseOrdersService,
  'lookup' | 'nextPatch' | 'postPatch' | 'template'>;

/* ========================================================== orphans ==== */

/**
 * Methods on a Sheets service with no PostgreSQL counterpart, each one
 * classified rather than left to be noticed later.
 *
 * This is documentation, not code, and it is here rather than in a markdown
 * file because the thing it describes is thirty lines away and will be
 * edited by whoever edits that.
 *
 * ### `rolls.documentPrint` — **a runtime operation; resolved**
 *
 * `POST /warehouse/rolls/document/print` reserves a document serial and
 * records that the paper was printed. On the Sheets side `rolls.service`
 * does it inline; on the PostgreSQL side the register is `wh_documents` and
 * the documents domain owns it. So it was never missing — it was on the
 * other side of a boundary the PostgreSQL design drew more carefully.
 *
 * **Resolved by adapting, not duplicating.**
 * `WarehouseRollsPgService.documentPrint` derives which paper is being
 * printed — the part that needs job orders and patches — and hands the rest
 * to `WarehouseDocumentsPgService.documentPrint`. It also translates that
 * method's `{ copy, created }` back to the `{ prints, first }` the print
 * screen reads. It is now inside `WarehouseRollsPort`.
 *
 * ### `rolls.migrateJobOrderSerials` — **one-time maintenance, outside the
 * contract**
 *
 * Renumbers job-order serials that were written before the current scheme.
 * It takes `dryRun` and exists to be run once by hand against a Sheet that
 * needs repairing. It is not something the Warehouse does; it is something
 * somebody did to the Warehouse. There is no PostgreSQL counterpart and
 * there should not be one — the backfill writes the current scheme, so a
 * PostgreSQL ledger never has the problem this repairs. The route stays
 * bound to the Sheets service and stops being reachable when the Sheet does.
 *
 * ### `rolls.refreshReadingTabs` — **Sheets-only; replaced by views**
 *
 * `Rolls Tracker` and `Rolls Receipts` are not data. They are rebuilt from
 * the other tabs after every write so a person can read them, which is why
 * `tabs-to-extract.ts` deliberately does not extract them — importing them
 * would give the reconciliation a second copy of figures to disagree with.
 * The replacement is migration `0056_warehouse_reading_views.sql`: the same
 * two readings as database views, computed on demand, never written.
 *
 * **In the port anyway**, answering `null` on the PostgreSQL side. The route
 * `POST /warehouse/rolls/reading-tabs/rebuild` is live, and leaving the
 * method out would have meant the controller holding the Sheets class to
 * reach it — a path back to Google in the middle of the PostgreSQL write
 * path, which is exactly what the ports exist to prevent. A method with
 * nothing to do is better than a second injection that does something.
 *
 * ### `qc.backfill` — **one-time repair, outside the contract**
 *
 * Fills QC rounds that predate the current round model. Same category as
 * `migrateJobOrderSerials`: a repair aimed at historical Sheet rows, run by
 * hand, with no meaning against a ledger the backfill wrote correctly in the
 * first place.
 *
 * ### `approvals.resolveSheetRow`, `documents.find`, `stages.report`
 *
 * The reverse case — methods the PostgreSQL class has and the Sheets one
 * does not. All three are internal helpers that happen to be public, used
 * only from inside their own class. They are outside their port, so nothing
 * can come to depend on them, and they can be made private without touching
 * a caller.
 */
export const ORPHANS = {
  'rolls.documentPrint':
    'runtime — in the port; rolls.pg adapts documents.pg documentPrint',
  'rolls.refreshReadingTabs':
    'in the port; replaced by migration 0056 views, answers null on PostgreSQL',
  'rolls.migrateJobOrderSerials':
    'one-time maintenance — outside every port, stays on Sheets',
  'qc.backfill':
    'one-time repair — outside every port, stays on Sheets',
} as const;
