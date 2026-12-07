/**
 * Proof, at compile time, that both implementations of every domain satisfy
 * its port.
 *
 * Nothing here runs. Each line is an assignment the compiler has to accept,
 * and it cannot accept one where a method has drifted in name, arity,
 * parameter type or return type. `npm run build` is therefore the first
 * place a divergence shows up — before a test, and long before a screen.
 *
 * The runtime equivalent is `test/warehouse-writer-contract.test.ts`, which
 * asks the harder question: not whether the two have the same shape, but
 * whether they give the same answer. Both are needed. A method can match
 * this file perfectly and still return `{ok: true}` where the other returns
 * `{ok: true, rolls: 3}`, because both satisfy a return type of `any` —
 * which is exactly how `rolls.close` drifted.
 *
 * Importing the concrete classes here is deliberate: this is the one file
 * that is allowed to know about both sides of every domain, so that no
 * other file has to.
 */
import type {
  WarehouseDocumentsPort, WarehouseApprovalsPort, WarehouseCostingPort,
  WarehouseReturnsPort, WarehouseStagesPort, WarehouseQcPort,
  WarehouseRollsPort, WarehouseItemsPort, WarehouseOrdersPort,
} from './ports';

import type { WarehouseDocumentsService } from '../documents.service';
import type { WarehouseApprovalsService } from '../approvals.service';
import type { WarehouseCostingService } from '../costing.service';
import type { WarehouseReturnsService } from '../returns.service';
import type { WarehouseStagesService } from '../stages.service';
import type { WarehouseQcService } from '../qc.service';
import type { WarehouseRollsService } from '../rolls.service';
import type { WarehouseItemsService } from '../items.service';
import type { WarehouseOrdersService } from '../orders.service';

import type { WarehouseDocumentsPgService } from './documents.pg';
import type { WarehouseApprovalsPgService } from './approvals.pg';
import type { WarehouseCostingPgService } from './costing.pg';
import type { WarehouseReturnsPgService } from './returns.pg';
import type { WarehouseStagesPgService } from './stages.pg';
import type { WarehouseQcPgService } from './qc.pg';
import type { WarehouseRollsPgService } from './rolls.pg';
import type { WarehouseItemsPgService } from './items.pg';

/**
 * `Conforms<Port, Impl>` is `Impl` if it satisfies `Port`, and an error
 * otherwise. Written this way rather than as a variable declaration so that
 * nothing is emitted and the file costs nothing at runtime.
 */
type Conforms<Port, Impl extends Port> = Impl;

/* ------------------------------------------------- the Sheets side ---- */
/* These should be trivially true — each port is Pick<> over the class it is
   checked against. They are here so that a port edited to describe
   something the Sheets service does not do fails here, rather than silently
   making the PostgreSQL assertion below the only definition. */

type _SheetsDocuments = Conforms<WarehouseDocumentsPort, WarehouseDocumentsService>;
type _SheetsApprovals = Conforms<WarehouseApprovalsPort, WarehouseApprovalsService>;
type _SheetsCosting = Conforms<WarehouseCostingPort, WarehouseCostingService>;
type _SheetsReturns = Conforms<WarehouseReturnsPort, WarehouseReturnsService>;
type _SheetsStages = Conforms<WarehouseStagesPort, WarehouseStagesService>;
type _SheetsQc = Conforms<WarehouseQcPort, WarehouseQcService>;
type _SheetsRolls = Conforms<WarehouseRollsPort, WarehouseRollsService>;
type _SheetsItems = Conforms<WarehouseItemsPort, WarehouseItemsService>;
type _SheetsOrders = Conforms<WarehouseOrdersPort, WarehouseOrdersService>;

/* --------------------------------------------- the PostgreSQL side ---- */
/* The ones that matter. Each says: this class can stand in for that one. */

type _PgDocuments = Conforms<WarehouseDocumentsPort, WarehouseDocumentsPgService>;
type _PgApprovals = Conforms<WarehouseApprovalsPort, WarehouseApprovalsPgService>;
type _PgCosting = Conforms<WarehouseCostingPort, WarehouseCostingPgService>;
type _PgReturns = Conforms<WarehouseReturnsPort, WarehouseReturnsPgService>;
type _PgStages = Conforms<WarehouseStagesPort, WarehouseStagesPgService>;
type _PgQc = Conforms<WarehouseQcPort, WarehouseQcPgService>;
type _PgRolls = Conforms<WarehouseRollsPort, WarehouseRollsPgService>;
type _PgItems = Conforms<WarehouseItemsPort, WarehouseItemsPgService>;

/*
 * `orders` has no second implementation, and needs none.
 *
 * It is the one domain that turned out to be storage-neutral once its two
 * sheet dependencies were taken out: it reads orders from `sd_orders` in
 * PostgreSQL already, `nextPatch` moved behind `WarehouseReader` beside
 * `nextReceivingSerial`, `template` reads `WarehouseReader.movements`, and
 * `postPatch` posts through `WarehouseTxWriter`. Every one of those follows
 * a switch, so `WarehouseOrdersService` works against either store as it
 * stands.
 *
 * An `orders.pg.ts` would therefore be a second copy of the patch rules —
 * the duplicate-reference refusal, the running stock check across orders on
 * one patch, the local/global column choice — with nothing to justify it.
 * The assertion above (`_SheetsOrders`) still holds the port honest.
 */

export {};
