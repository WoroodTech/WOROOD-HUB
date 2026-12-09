/**
 * One port per Warehouse domain: what a caller may depend on, and the token
 * it depends on it by.
 *
 * `WarehouseTxWriter` is an abstract class because posting is one method and
 * writing it out twice costs nothing. The other nine domains are not one
 * method -- rolls alone is twenty -- and hand-transcribing sixty-odd
 * signatures into an abstract class would introduce exactly the drift this
 * file exists to prevent, one typo at a time. So each port is `Pick<>` over
 * the class that implements it, naming the subset of methods a caller is
 * allowed to reach.
 *
 * ## What changed at the cutover
 *
 * These were `Pick<>` over the **Sheets** service, with the PostgreSQL class
 * asserted against the result, because there were two implementations and
 * one of them had to be the definition. There is one now. The Sheets
 * services are deleted, so the ports project the PostgreSQL classes, and
 * the compile-time check that the two agreed is gone with the second
 * implementation -- there is nothing left for it to compare.
 *
 * What the ports still do is the reason they were introduced:
 *
 * ## Why ports and not just the concrete classes
 *
 * Three services depend on another Warehouse service:
 *
 *     costing -> rolls          stages -> rolls          rolls -> documents
 *
 * A port keeps that dependency to the subset of methods actually used, so a
 * service cannot quietly start calling its neighbour's internals, and the
 * controller cannot reach past a domain's contract into the class behind it
 * -- which is how `movementKinds()` and `nextSerial()` came to be reasons to
 * keep a Sheets class registered long after nothing else needed one.
 *
 * ## Tokens
 *
 * String constants rather than symbols, because Nest prints the token in the
 * error when a provider is missing and `WAREHOUSE_ROLLS` is a better thing
 * to read at three in the morning than `Symbol()`.
 */
import type { WarehouseDocumentsPgService } from './documents.pg';
import type { WarehouseApprovalsPgService } from './approvals.pg';
import type { WarehouseCostingPgService } from './costing.pg';
import type { WarehouseReturnsPgService } from './returns.pg';
import type { WarehouseStagesPgService } from './stages.pg';
import type { WarehouseQcPgService } from './qc.pg';
import type { WarehouseRollsPgService } from './rolls.pg';
import type { WarehouseItemsPgService } from './items.pg';
import type { WarehouseOrdersService } from '../orders.service';

/* ========================================================= documents === */

export const WAREHOUSE_DOCUMENTS = 'WAREHOUSE_DOCUMENTS';
export type WarehouseDocumentsPort = Pick<WarehouseDocumentsPgService,
  'documents' | 'handovers' | 'labels' | 'operationPaper' | 'recordPrint'
  | 'reserve'>;

/* ========================================================= approvals === */

export const WAREHOUSE_APPROVALS = 'WAREHOUSE_APPROVALS';
export type WarehouseApprovalsPort = Pick<WarehouseApprovalsPgService,
  'changes' | 'decide' | 'pending' | 'request'>;

/* =========================================================== costing === */

export const WAREHOUSE_COSTING = 'WAREHOUSE_COSTING';
export type WarehouseCostingPort = Pick<WarehouseCostingPgService,
  'costReport' | 'costs' | 'demandPlan' | 'setCosts' | 'setSettings'
  | 'settings' | 'workshopDayCost'>;

/* =========================================================== returns === */

export const WAREHOUSE_RETURNS = 'WAREHOUSE_RETURNS';
export type WarehouseReturnsPort = Pick<WarehouseReturnsPgService,
  'comment' | 'comments' | 'issues' | 'logIssue' | 'openCount'
  | 'patchForOrder' | 'patches' | 'recordPatchSent' | 'setPatchStatus'
  | 'updateIssue'>;

/* ============================================================ stages === */

export const WAREHOUSE_STAGES = 'WAREHOUSE_STAGES';
export type WarehouseStagesPort = Pick<WarehouseStagesPgService,
  'count' | 'endCutting' | 'handOver' | 'lots' | 'overview' | 'releaseLot'
  | 'sendToQuality' | 'stage' | 'startCutting' | 'workshop'>;

/* ================================================================ qc === */

export const WAREHOUSE_QC = 'WAREHOUSE_QC';
export type WarehouseQcPort = Pick<WarehouseQcPgService,
  'acknowledge' | 'batch' | 'batches' | 'confirm' | 'handBack' | 'markFound'
  | 'markShort' | 'recall' | 'receive'>;

/* ============================================================= rolls === */

export const WAREHOUSE_ROLLS = 'WAREHOUSE_ROLLS';
/**
 * Twenty operations: nineteen plus `documentPrint`, which turned out to be
 * a runtime operation after all.
 *
 * `documentPrint` is in because the route is live and PostgreSQL does have
 * an implementation — in the documents domain, which `WarehouseRollsPgService`
 * adapts to.
 */
export type WarehouseRollsPort = Pick<WarehouseRollsPgService,
  'rolls' | 'jobOrders' | 'batches' | 'allBatches' | 'catalogue' | 'events'
  | 'planLog' | 'performance' | 'expectedByJob' | 'receive' | 'plan'
  | 'savePlan' | 'issue' | 'startJobOrder' | 'report' | 'receiveBatch'
  | 'finishJobOrder' | 'complete' | 'close'
  | 'documentPrint'>;

/* ============================================================= items === */

export const WAREHOUSE_ITEMS = 'WAREHOUSE_ITEMS';
/**
 * `options()` is in the port even though it is a pure read composed from two
 * `WarehouseReader` calls: it is on the same route group, and a controller
 * reaching past the port for it is how a domain's contract stops being the
 * whole of what a caller depends on.
 */
export type WarehouseItemsPort = Pick<WarehouseItemsPgService,
  'create' | 'preview' | 'options'>;

/* ============================================================ orders === */

export const WAREHOUSE_ORDERS = 'WAREHOUSE_ORDERS';
export type WarehouseOrdersPort = Pick<WarehouseOrdersService,
  'confirmMatch' | 'lookup' | 'nextPatch' | 'postPatch' | 'template'>;

/* ========================================================== orphans ==== */

/**
 * Methods deliberately left outside every port.
 *
 * Kept as a list because "why is this not in the port" is asked of a
 * codebase far more often than it is answered, and the answer is usually
 * that somebody decided once and wrote it nowhere.
 *
 * ### `rolls.documentPrint` — **a runtime operation; in the port**
 *
 * `POST /warehouse/rolls/document/print` reserves a document serial and
 * records that the paper was printed. The register is `wh_documents` and
 * the documents domain owns it, so `WarehouseRollsPgService.documentPrint`
 * derives which paper is being printed — the part that needs job orders and
 * patches — and hands the rest to `WarehouseDocumentsPgService`. It also
 * translates that method's `{ copy, created }` back to the
 * `{ prints, first }` the print screen reads.
 *
 * ### `approvals.resolveSheetRow`, `documents.find`, `stages.report`
 *
 * Internal helpers that happen to be public, used only from inside their own
 * class. They are outside their port, so nothing can come to depend on them,
 * and they can be made private without touching a caller.
 *
 * ### What used to be here
 *
 * `rolls.refreshReadingTabs`, `rolls.migrateJobOrderSerials` and
 * `qc.backfill` were one-off operations against the workbook — rebuilding
 * the two reading tabs, renumbering historical job-order serials, filling
 * QC rounds that predated the round model. All three were deleted with the
 * Sheets services. The reading tabs are migration `0056`'s database views,
 * computed on demand and never written; the two repairs have no meaning
 * against a ledger the backfill wrote correctly in the first place.
 */
export const ORPHANS = {
  'rolls.documentPrint':
    'runtime — in the port; rolls.pg adapts documents.pg documentPrint',
} as const;
