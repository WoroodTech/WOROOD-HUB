/**
 * The Warehouse module.
 *
 * Every route is permission-gated, and the gate is an allow-list: a route
 * with no `@Permissions` is unreachable rather than open. The Apps Script's
 * `gate_()` deny-lists two roles instead, which is how an action added later
 * can be reachable by a role never meant to have it.
 *
 * Nothing here catches an error and discards it. The Apps Script has
 * seventy-three empty `catch` blocks, and the cost of that pattern is already
 * known in this portal: an approval column sat empty for a month because the
 * query that filled it failed into one.
 */
import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Inject,
  Logger, Module, Param, ParseUUIDPipe,
  Delete, Post, Query,
} from '@nestjs/common';
import { CurrentUser, Permissions, Principal, can } from '../../common/auth';
import { one, query } from '../../common/db';
import { config } from '../../common/config';
import { registerHubModule } from '../../core/hub-registry';
import { CoreModule } from '../../core/core.module';
import { WarehouseSheetClient } from './sheets/warehouse-sheet.client';
import { WarehouseReaderService } from './sheets/warehouse-reader.service';
import { WarehouseReader } from './read/warehouse-reader';
import { WarehousePgReader } from './read/warehouse-pg.reader';
import {
  WarehouseComparingReader, compareSettingsFromConfig,
} from './read/warehouse-comparing.reader';
import { WarehouseQueueService } from './sheets/warehouse-queue.service';
import { WarehouseWorker } from './sheets/warehouse-worker';
import {
  SubjectKind, WarehouseAttachmentsService,
} from './attachments.service';
import { WarehouseTransactionsService, PostInput } from './transactions.service';
import { WarehouseTxWriter } from './write/warehouse-writers';
import { WarehousePgLedgerWriter } from './write/ledger-writer';
import { WarehouseApprovalsService } from './approvals.service';
import { WarehouseDashboardService } from './dashboard.service';
import { WarehouseItemsService, CreateItemInput } from './items.service';
import { WarehouseInsightsService } from './insights.service';
import { WarehouseRollsService } from './rolls.service';
import { WarehouseStagesService } from './stages.service';
import { WarehouseQcService } from './qc.service';
import { WarehouseReturnsService } from './returns.service';
import { WarehouseDocumentsService } from './documents.service';
import { WarehouseCostingService } from './costing.service';
import { WarehouseOrdersService } from './orders.service';
import { WarehouseReportsService } from './reports.service';
import { CatalogueModule } from '../catalogue/catalogue.module';

/* The ports, and the PostgreSQL class behind each one. */
import {
  WAREHOUSE_APPROVALS, WAREHOUSE_COSTING, WAREHOUSE_DOCUMENTS,
  WAREHOUSE_ITEMS, WAREHOUSE_ORDERS, WAREHOUSE_QC, WAREHOUSE_RETURNS,
  WAREHOUSE_ROLLS, WAREHOUSE_STAGES,
  WarehouseApprovalsPort, WarehouseCostingPort, WarehouseDocumentsPort,
  WarehouseItemsPort, WarehouseOrdersPort, WarehouseQcPort,
  WarehouseReturnsPort, WarehouseRollsPort, WarehouseStagesPort,
} from './write/ports';
import { WarehouseDocumentsPgService } from './write/documents.pg';
import { WarehouseApprovalsPgService } from './write/approvals.pg';
import { WarehouseCostingPgService } from './write/costing.pg';
import { WarehouseReturnsPgService } from './write/returns.pg';
import { WarehouseStagesPgService } from './write/stages.pg';
import { WarehouseQcPgService } from './write/qc.pg';
import { WarehouseRollsPgService } from './write/rolls.pg';
import { WarehouseItemsPgService } from './write/items.pg';
import { WarehouseItemCreator } from './write/item-creator';

export const WAREHOUSE_PERMISSIONS = {
  VIEW: 'warehouse.view',
  STOCK_VIEW: 'warehouse.stock.view',
  TX_WRITE: 'warehouse.tx.write',
  TX_MANAGE: 'warehouse.tx.manage',
  APPROVAL_DECIDE: 'warehouse.approval.decide',
  ITEM_MANAGE: 'warehouse.item.manage',
  ROLLS_VIEW: 'warehouse.rolls.view',
  ROLLS_RECEIVE: 'warehouse.rolls.receive',
  ROLLS_PLAN: 'warehouse.rolls.plan',
  ROLLS_REPORT: 'warehouse.rolls.report',
  /*
   * The workshop's three desks, kept apart as the Apps Script keeps them.
   *
   * It has ST_CUT, ST_PROD and ST_Q — cutting, production and quality — and
   * they are different people. One permission for all three let whoever
   * cuts the fabric also record what production made and sign off what
   * quality counted, which is the whole of the control gone: the numbers
   * are only worth anything because three desks produced them separately.
   */
  STAGE_CUT: 'warehouse.stage.cut',
  STAGE_PRODUCTION: 'warehouse.stage.production',
  STAGE_QUALITY: 'warehouse.stage.quality',
  QC_HANDLE: 'warehouse.qc.handle',
  RETURNS_HANDLE: 'warehouse.returns.handle',
  REPORT_VIEW: 'warehouse.report.view',
} as const;

registerHubModule({
  key: 'warehouse',
  name: 'Warehouse',
  nameAr: 'المخزن',
  version: '1.0.0',
  apiPrefix: 'warehouse',
  tablePrefix: 'wh_',
  enabled: true,
  navigation: [
    /*
     * Grouped by the job somebody does, not by the shape of the data.
     *
     * Each entry appears only for a role that can use it — and is refused by
     * the API as well. The screen being hidden is a convenience; the server
     * is what decides.
     */
    { label: 'Warehouse', labelAr: 'المخزن', path: '/warehouse', icon: 'layout-grid',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.VIEW] },
    { label: 'Receiving', labelAr: 'الاستلام', path: '/warehouse/receiving', icon: 'down',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.TX_WRITE] },
    { label: 'Transfer', labelAr: 'التحويل', path: '/warehouse/transfer', icon: 'list',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.TX_WRITE] },
    /* Posting a return movement. The issues screen below is a different
       job that shares the word. */
    { label: 'Returns', labelAr: 'المرتجعات', path: '/warehouse/return', icon: 'list',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.TX_WRITE] },
    { label: 'New Orders', labelAr: 'الأوردرات الجديدة', path: '/warehouse/orders', icon: 'list',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.TX_WRITE] },
    { label: 'Templates', labelAr: 'القوالب', path: '/warehouse/templates', icon: 'list',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.STOCK_VIEW] },
    { label: 'Item Card', labelAr: 'كارت الصنف', path: '/warehouse/item', icon: 'search',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.STOCK_VIEW] },
    { label: 'Find / Edit', labelAr: 'بحث / تعديل', path: '/warehouse/find', icon: 'search',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.STOCK_VIEW] },
    { label: 'Create new item', labelAr: 'إنشاء صنف', path: '/warehouse/new-item', icon: 'user',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.ITEM_MANAGE] },
    { label: 'Rolls', labelAr: 'الرولات', path: '/warehouse/rolls', icon: 'list',
      requiresAnyPermission: [WAREHOUSE_PERMISSIONS.ROLLS_VIEW] },
    { label: 'Return Issues', labelAr: 'مشاكل المرتجعات', path: '/warehouse/issues',
      icon: 'list', requiresAnyPermission: [WAREHOUSE_PERMISSIONS.RETURNS_HANDLE] },
    { label: 'Reports', labelAr: 'التقارير', path: '/warehouse/reports',
      icon: 'chart', requiresAnyPermission: [WAREHOUSE_PERMISSIONS.REPORT_VIEW] },
    /* Planning is not in this bar: it is the Plan screen inside Rolls, as
       it is in the Apps Script. Fabric is planned against the rolls it will
       be cut from, and a link here led to the same work in a second place
       with no rolls beside it. The route still answers, for anything that
       bookmarked it. */
    { label: 'QR Label', labelAr: 'ملصق QR', path: '/warehouse/labels',
      icon: 'layout-grid', requiresAnyPermission: [WAREHOUSE_PERMISSIONS.STOCK_VIEW] },
    /*
     * Three screens are not in this bar because they are tabs elsewhere,
     * and a second door to the same room is how two people end up looking
     * at the same work in different places:
     *
     *   Quality Check → Templates · In Quality
     *   Patch Log     → Templates · Patch Log
     *   Documents     → the print register, reached from QR Label
     *   Approvals     → Find an order · Approvals, where the Apps Script
     *                   keeps it: deciding a request about a movement
     *                   belongs beside the movement it is about
     *
     * Their routes still answer, for anything that bookmarked them.
     */
  ],

  /* Nothing on anybody's home screen yet. The dashboard tiles come with
     phase 2, and an empty portlet would be a box saying nothing. */
  portlets: [],

  /* Declared here as well as granted in 0047, so the Roles screen can list
     them with a description somebody can act on rather than a bare key. */
  permissions: [
    { key: WAREHOUSE_PERMISSIONS.VIEW, description: 'Open the warehouse and see the item catalogue' },
    { key: WAREHOUSE_PERMISSIONS.STOCK_VIEW, description: 'See balances and open an item card' },
    { key: WAREHOUSE_PERMISSIONS.TX_WRITE, description: 'Post a stock movement' },
    { key: WAREHOUSE_PERMISSIONS.TX_MANAGE, description: 'Post Open Balance and Shortage & Over, and edit the ledger directly' },
    { key: WAREHOUSE_PERMISSIONS.APPROVAL_DECIDE, description: 'Decide an edit or delete request' },
    { key: WAREHOUSE_PERMISSIONS.ITEM_MANAGE, description: 'Create an item and edit its details' },
    { key: WAREHOUSE_PERMISSIONS.ROLLS_VIEW, description: 'See the rolls register and job orders' },
    { key: WAREHOUSE_PERMISSIONS.ROLLS_RECEIVE, description: 'Receive, issue, deliver and reconcile rolls' },
    { key: WAREHOUSE_PERMISSIONS.ROLLS_PLAN, description: 'Plan and prioritise rolls' },
    { key: WAREHOUSE_PERMISSIONS.ROLLS_REPORT, description: 'Report production from the workshop' },
    { key: WAREHOUSE_PERMISSIONS.QC_HANDLE, description: 'Run the quality-check chain of custody' },
    { key: WAREHOUSE_PERMISSIONS.RETURNS_HANDLE, description: 'Log and resolve return issues' },
    { key: WAREHOUSE_PERMISSIONS.REPORT_VIEW, description: 'Run movement, top-seller and demand reports' },
  ],
});

@Controller('warehouse')
export class WarehouseController {
  constructor(
    private readonly reader: WarehouseReader,
    private readonly queue: WarehouseQueueService,
    private readonly txs: WarehouseTransactionsService,
    /* Where a posting actually lands. `txs` is kept for `types()` and
       `nextSerial()`, which read and do not write. */
    private readonly txWriter: WarehouseTxWriter,
    /*
     * Every domain by its port, not by the class that satisfies it.
     *
     * A controller holding `WarehouseRollsService` would go on writing to
     * Google after the switch while the posting beside it went to
     * PostgreSQL — the exact failure `write/ports.ts` exists to prevent, and
     * one that fails silently rather than loudly. The `@Inject` is needed
     * because a `Pick<>` type has no runtime value for Nest to resolve by.
     */
    @Inject(WAREHOUSE_APPROVALS)
    private readonly approvals: WarehouseApprovalsPort,
    /*
     * `WarehouseSheetClient` was injected here and never called.
     *
     * A controller holding the sheet client directly is the clearest form
     * of the thing step 2 is auditing for, so it is gone rather than left
     * to be explained. `queue` below stays because `sheet/health` genuinely
     * reads it — and reading whether the outbox is draining is not a write.
     */
    private readonly dashboard: WarehouseDashboardService,
    @Inject(WAREHOUSE_ITEMS)
    private readonly itemsSvc: WarehouseItemsPort,
    private readonly insights: WarehouseInsightsService,
    private readonly attachmentsSvc: WarehouseAttachmentsService,
    @Inject(WAREHOUSE_ROLLS)
    private readonly rolls: WarehouseRollsPort,
    @Inject(WAREHOUSE_STAGES)
    private readonly stages: WarehouseStagesPort,
    @Inject(WAREHOUSE_QC)
    private readonly qc: WarehouseQcPort,
    @Inject(WAREHOUSE_RETURNS)
    private readonly returns: WarehouseReturnsPort,
    @Inject(WAREHOUSE_DOCUMENTS)
    private readonly docs: WarehouseDocumentsPort,
    @Inject(WAREHOUSE_COSTING)
    private readonly costing: WarehouseCostingPort,
    @Inject(WAREHOUSE_ORDERS)
    private readonly orders: WarehouseOrdersPort,
    private readonly reports: WarehouseReportsService,
    /*
     * The three operations outside every port, each classified in
     * `ORPHANS`: two one-off repairs aimed at historical sheet rows, and
     * the reading tabs the sheet rebuilds after a write. They stay bound to
     * the Sheets service deliberately and stop being reachable when the
     * Sheet does.
     */
    private readonly sheetOnlyRolls: WarehouseRollsService,
    private readonly sheetOnlyQc: WarehouseQcService,
  ) {}

  /* --------------------------------------------------------- reports -- */

  /** The ranges people open most, so the screen can offer them. */
  @Get('reports/presets')
  @Permissions(WAREHOUSE_PERMISSIONS.REPORT_VIEW)
  reportPresets() { return this.reports.presets(); }

  /** What sold, when, from where, and what came back. */
  @Get('reports')
  @Permissions(WAREHOUSE_PERMISSIONS.REPORT_VIEW)
  report(@Query() q: { from: string; to: string; fresh?: string }) {
    return this.reports.build({ from: q.from, to: q.to }, q.fresh === 'true');
  }

  /* ------------------------------------------------- new orders ----- */

  /** The patch number this one will carry. */
  @Get('orders/next-patch')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  nextPatch() { return this.orders.nextPatch(); }

  /**
   * One Shopify order and its items.
   *
   * The point of the screen: a reference is typed and the lines arrive,
   * rather than being read off a printed sheet and typed back in.
   */
  @Get('orders/lookup')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  lookupOrder(@Query('reference') reference: string) {
    return this.orders.lookup(reference);
  }

  /** Post the whole patch — all of it, or none. */
  @Post('orders/patch')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  postPatch(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.orders.postPatch(p, dto);
  }

  /** The printable sheet for a patch. */
  @Get('orders/template')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  orderTemplate(@Query('patch') patch: string) {
    return this.orders.template(patch);
  }

  /* --------------------------------------------- costing & planning -- */

  /** The planning constants — pieces per metre, and the allowances. */
  /**
   * Whether the sheet is actually being written, and what is waiting.
   *
   * Every movement is queued in `wh_sheet_events` and sent by the worker.
   * With the connection off the queue simply holds — the balances still move,
   * because they are computed from the ledger the portal keeps, so the only
   * sign that nothing reached the sheet is its absence from the sheet. That
   * is how receiving could raise WH-01 on the dashboard and leave no row in
   * Scarves Inventory at all.
   *
   * Reported so the page can say it rather than leaving it to be discovered.
   */
  /** Which items make up the "running low" or "out of stock" tile. */
  @Get('stock/behind')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  itemsBehind(@Query('band') band?: string) {
    return this.dashboard.itemsBehind(band === 'out' ? 'out' : 'low');
  }

  /* ------------------------------------------------------ attachments -- */

  /**
   * Files on one return issue or one movement.
   *
   * The subject lives in the Google Sheet, so it is named by the sheet's own
   * identifier — an issue's `Issue ID`, a movement's patch number — rather
   * than by anything in this database.
   */
  @Get('attachments/:kind/:subjectId')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  attachments(
    @CurrentUser() p: Principal,
    @Param('kind') kind: string,
    @Param('subjectId') subjectId: string,
  ) {
    return this.attachmentsSvc.list(p, this.subjectKind(kind), subjectId);
  }

  @Post('attachments/:kind/:subjectId')
  @Permissions(WAREHOUSE_PERMISSIONS.VIEW)
  attachmentUpload(
    @CurrentUser() p: Principal,
    @Param('kind') kind: string,
    @Param('subjectId') subjectId: string,
    @Body() dto: { name: string; type: string; size: number },
  ) {
    return this.attachmentsSvc.requestUpload(
      p, this.subjectKind(kind), subjectId, dto);
  }

  /*
   * `file/` in the path, to keep these apart from the two above.
   *
   * `attachments/:kind/:subjectId` matches `attachments/<uuid>/confirm` just
   * as well, and Nest takes whichever is declared first — so confirming an
   * upload was read as attaching to a subject whose kind was a UUID.
   */
  @Post('attachments/file/:fileId/confirm')
  @Permissions(WAREHOUSE_PERMISSIONS.VIEW)
  attachmentConfirm(@CurrentUser() p: Principal, @Param('fileId') fileId: string) {
    return this.attachmentsSvc.confirm(p, fileId);
  }

  @Delete('attachments/file/:fileId')
  @Permissions(WAREHOUSE_PERMISSIONS.VIEW)
  attachmentRemove(@CurrentUser() p: Principal, @Param('fileId') fileId: string) {
    return this.attachmentsSvc.remove(p, fileId);
  }

  /** The path says which kind; anything else is not one. */
  private subjectKind(raw: string): SubjectKind {
    if (raw === 'return-issue') return 'RETURN_ISSUE';
    if (raw === 'movement') return 'MOVEMENT';
    throw new BadRequestException(`"${raw}" is not something files attach to.`);
  }

  @Get('sheet-status')
  @Permissions(WAREHOUSE_PERMISSIONS.VIEW)
  async sheetStatus() {
    const waiting = await one<{ pending: string; failed: string; oldest: string | null }>(
      `SELECT count(*) FILTER (WHERE status = 'PENDING')  AS pending,
              count(*) FILTER (WHERE status IN ('FAILED','DEAD')) AS failed,
              min(created_at) FILTER (WHERE status = 'PENDING') AS oldest
         FROM wh_sheet_events`);

    return {
      mode: config.warehouseSheets.mode,
      /* `live` writes, `dry` logs what it would write, `off` does not run. */
      writing: config.warehouseSheets.mode === 'live',
      pending: Number(waiting?.pending ?? 0),
      failed: Number(waiting?.failed ?? 0),
      oldestPending: waiting?.oldest ?? null,
    };
  }

  @Get('post-status')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  async postStatus(
    @Query('ids') idsValue?: string,
    @Query('opId') opIdValue?: string,
  ) {
    const opId = String(opIdValue ?? '').trim();
    if (opId) {
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuid.test(opId)) {
        throw new BadRequestException('Provide a valid warehouse operation ID.');
      }
      const events = await query<{
        id: string; status: string; written_at: Date | null;
      }>(
        `SELECT id::text AS id, status, written_at FROM wh_sheet_events
          WHERE payload->>'opId' = $1 ORDER BY created_at, id`,
        [opId]);
      await this.invalidateAfterWritten(events);
      return events.map(({ id, status }) => ({ id, status }));
    }

    const ids = [...new Set((idsValue ?? '').split(',').map((id) => id.trim()).filter(Boolean))];
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!ids.length || ids.length > 500 || ids.some((id) => !uuid.test(id))) {
      throw new BadRequestException('Provide up to 500 valid warehouse event IDs.');
    }

    const events = await query<{
      id: string; status: string; written_at: Date | null;
    }>(
      `SELECT id::text AS id, status, written_at
         FROM wh_sheet_events WHERE id = ANY($1::uuid[])`,
      [ids]);
    if (events.length !== ids.length) {
      throw new BadRequestException('One or more warehouse events could not be found.');
    }
    await this.invalidateAfterWritten(events);
    return events.map(({ id, status }) => ({ id, status }));
  }

  private async invalidateAfterWritten(
    events: Array<{ status: string; written_at: Date | null }>,
  ) {
    const latest = events.reduce<Date | null>((at, event) =>
      event.status !== 'WRITTEN' || !event.written_at
        ? at
        : !at || event.written_at > at ? event.written_at : at,
    null);
    if (latest) await this.reader.invalidateBalancesAfter(latest);
  }

  @Get('settings')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_PLAN)
  settings() { return this.costing.settings(); }

  /**
   * Admin only, as in the Apps Script: `unitsPerMeter` decides what every
   * open job order is measured against.
   */
  @Post('settings')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_MANAGE)
  setSettings(@CurrentUser() p: Principal, @Body() dto: Record<string, number>) {
    return this.costing.setSettings(p, can(p, 'admin.full'), dto);
  }

  @Get('costs')
  @Permissions(WAREHOUSE_PERMISSIONS.REPORT_VIEW)
  costs() { return this.costing.costs(); }

  @Post('costs')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_MANAGE)
  setCosts(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.costing.setCosts(p, can(p, WAREHOUSE_PERMISSIONS.TX_MANAGE), dto);
  }

  /** Cost per piece for a month, against what it sold for. */
  @Get('costs/report')
  @Permissions(WAREHOUSE_PERMISSIONS.REPORT_VIEW)
  costReport(@Query('month') month?: string) {
    return this.costing.costReport(month);
  }

  /** What to make next, from 26 weeks of sales. */
  @Get('demand')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_PLAN)
  demand(@Query() q: { weeks?: string; safetyDays?: string; boostPct?: string }) {
    /* Both are the planner's decisions rather than constants: how long
       production takes is a fact, how much cover to hold after it and
       what a season will add are judgements. */
    const num = (v: string | undefined, fallback: number) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    return this.costing.demandPlan(
      q.weeks ? Number(q.weeks) : undefined,
      num(q.safetyDays, 30),
      num(q.boostPct, 0));
  }

  /* ------------------------------------------------------ QR labels -- */

  /** What goes on each label. The browser renders them. */
  @Post('labels')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  labels(@Body() dto: any) { return this.docs.labels(dto); }

  /* ----------------------------------------------------- documents -- */

  @Get('documents')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  documents(@Query('type') type?: string) {
    return this.docs.documents({ type });
  }

  /**
   * Reserve a serial before printing.
   *
   * The Apps Script leaves this open to anybody signed in, so any account
   * can burn through the Q.C and W.Q counters. Here it needs the permission
   * to post stock, because that is who prints these papers.
   */
  @Post('documents/reserve')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  reserveDoc(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.docs.reserve(p, dto);
  }

  @Post('documents/printed')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  recordPrint(@CurrentUser() p: Principal, @Body() dto: { serial: string }) {
    return this.docs.recordPrint(p, dto?.serial);
  }

  @Get('documents/handovers')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  handovers(@Query('operationOrder') oo?: string) {
    return this.docs.handovers(oo);
  }

  /* --------------------------------------------------- return issues -- */

  @Get('returns')
  @Permissions(WAREHOUSE_PERMISSIONS.RETURNS_HANDLE)
  issues(@Query() q: { status?: string; q?: string }) {
    return this.returns.issues(q);
  }

  /** The red number on the tab. */
  @Get('returns/count')
  @Permissions(WAREHOUSE_PERMISSIONS.RETURNS_HANDLE)
  openIssues() { return this.returns.openCount(); }

  @Post('returns')
  @Permissions(WAREHOUSE_PERMISSIONS.RETURNS_HANDLE)
  logIssue(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.returns.logIssue(p, dto);
  }

  @Post('returns/update')
  @Permissions(WAREHOUSE_PERMISSIONS.RETURNS_HANDLE)
  updateIssue(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.returns.updateIssue(p, dto);
  }

  /* ------------------------------------------------------- patch log -- */

  @Get('patches')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  patches(@Query('status') status?: string) {
    return this.returns.patches({ status });
  }

  @Get('patches/:patch/comments')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  patchComments(@Param('patch') patch: string) {
    return this.returns.comments(decodeURIComponent(patch));
  }

  /**
   * Register a patch sheet as sent.
   *
   * This is what creates the Patch Log row, and nothing was calling it — so
   * a patch printed from the portal was invisible to Quality and
   * Operations, and could not be completed either, because completing
   * refuses anything that is not `Sent`.
   */
  @Post('patches/sent')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  patchSent(
    @CurrentUser() p: Principal,
    @Body() dto: { patch: string; how?: 'save' | 'print'; orders?: number; units?: number },
  ) {
    return this.returns.recordPatchSent(p, dto);
  }

  @Post('patches/comment')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  patchComment(@CurrentUser() p: Principal,
               @Body() dto: { patch: string; comment: string }) {
    return this.returns.comment(p, dto?.patch, dto?.comment);
  }

  /** Which patch an order went out on, for the return issue form. */
  @Get('returns/patch-for-order')
  @Permissions(WAREHOUSE_PERMISSIONS.VIEW)
  patchForOrder(@Query('order') order: string) {
    return this.returns.patchForOrder(order);
  }

  @Post('patches/status')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  patchStatus(
    @CurrentUser() p: Principal,
    @Body() dto: {
      patch: string;
      status: 'Complete' | 'Issue reported' | 'Resolved';
    },
  ) {
    /* Resolving is a manager's answer to a reported problem, not part of
       checking a patch — the Apps Script asks for Manager or Admin. */
    if (dto?.status === 'Resolved' && !can(p, WAREHOUSE_PERMISSIONS.TX_MANAGE)) {
      throw new ForbiddenException('Only a manager can resolve a reported problem.');
    }
    return this.returns.setPatchStatus(p, dto?.patch, dto?.status);
  }

  /* ------------------------------------------------- quality check -- */

  /**
   * The batches this person may see.
   *
   * Two cycles share the tab — Q.C for Worood Quality, W.Q for Workshop
   * Quality — and each team sees its own. Managers see both.
   */
  @Get('qc')
  @Permissions(WAREHOUSE_PERMISSIONS.QC_HANDLE)
  qcBatches(@Query('cycle') cycle?: string) {
    const c = cycle === 'Q' || cycle === 'W' ? cycle : 'A';
    return this.qc.batches(c);
  }

  @Get('qc/:serial')
  @Permissions(WAREHOUSE_PERMISSIONS.QC_HANDLE)
  qcBatch(@Param('serial') serial: string) {
    return this.qc.batch(decodeURIComponent(serial));
  }

  /** Quality counts what arrived. */
  @Post('qc/receive')
  @Permissions(WAREHOUSE_PERMISSIONS.QC_HANDLE)
  qcReceive(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.qc.receive(p, dto);
  }

  /** Quality hands pieces back. Nothing reaches the ledger yet. */
  @Post('qc/hand-back')
  @Permissions(WAREHOUSE_PERMISSIONS.QC_HANDLE)
  qcHandBack(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.qc.handBack(p, dto);
  }

  @Post('qc/recall')
  @Permissions(WAREHOUSE_PERMISSIONS.QC_HANDLE)
  qcRecall(@CurrentUser() p: Principal,
           @Body() dto: { serial: string; round: number; reason?: string }) {
    return this.qc.recall(p, dto?.serial, dto?.round, dto?.reason);
  }

  /**
   * The warehouse keeper counts and confirms. This is where stock moves —
   * which is why it needs the warehouse's permission, not quality's.
   */
  @Post('qc/confirm')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  qcConfirm(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.qc.confirm(p, dto);
  }

  /**
   * The manager has seen a quantity difference.
   *
   * Needs the manage permission rather than quality's own: the point of the
   * step is that somebody with authority looked, and letting the desk that
   * reported the difference also sign it off would record nothing.
   */
  @Post('qc/acknowledge')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_MANAGE)
  qcAcknowledge(
    @CurrentUser() p: Principal,
    @Body() dto: { serial: string; note?: string },
  ) {
    return this.qc.acknowledge(p, dto.serial, dto.note);
  }

  /**
   * Pieces that were missing have turned up.
   *
   * The pair of `qc/short`. Recording a shortage without being able to
   * record it resolved left the sheet as the only place to put it right.
   */
  @Post('qc/found')
  @Permissions(WAREHOUSE_PERMISSIONS.QC_HANDLE)
  qcFound(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.qc.markFound(p, dto);
  }

  /**
   * Rebuild a Q.C batch from the audit log.
   *
   * Admin only. A transfer into WH-05 normally opens its own batch; this is
   * for the one that did not, which leaves Quality holding stock with no
   * template to work it through.
   */
  @Post('qc/backfill')
  @Permissions(WAREHOUSE_PERMISSIONS.QC_HANDLE)
  qcBackfill(@CurrentUser() p: Principal, @Body() dto: { serial: string }) {
    if (!can(p, 'admin.full')) {
      throw new ForbiddenException('Rebuilding a batch is for the admin.');
    }
    return this.sheetOnlyQc.backfill(p, dto?.serial);
  }

  @Post('qc/short')
  @Permissions(WAREHOUSE_PERMISSIONS.QC_HANDLE)
  qcShort(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.qc.markShort(p, dto);
  }

  /* ------------------------------------------------ workshop stages -- */

  /** One job order's whole workshop picture: cutting, lots, totals. */
  @Get('rolls/jobs/:oo/stages')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  stageOverview(@Param('oo') oo: string) {
    return this.stages.overview(decodeURIComponent(oo));
  }

  /**
   * The whole workshop, sorted into the five benches it works at.
   *
   * One call rather than five: each stage is worked out from the same two
   * tabs, and five requests would read them five times to answer one
   * screen.
   */
  @Get('stages/workshop')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  workshopStages() { return this.stages.workshop(); }

  @Post('stages/cut/start')
  @Permissions(WAREHOUSE_PERMISSIONS.STAGE_CUT)
  startCutting(@CurrentUser() p: Principal, @Body() dto: { operationOrder: string }) {
    return this.stages.startCutting(p, dto?.operationOrder);
  }

  @Post('stages/cut/lot')
  @Permissions(WAREHOUSE_PERMISSIONS.STAGE_CUT)
  releaseLot(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.stages.releaseLot(p, dto);
  }

  @Post('stages/cut/end')
  @Permissions(WAREHOUSE_PERMISSIONS.STAGE_CUT)
  endCutting(@CurrentUser() p: Principal, @Body() dto: { operationOrder: string }) {
    return this.stages.endCutting(p, dto?.operationOrder);
  }

  @Post('stages/production/send')
  @Permissions(WAREHOUSE_PERMISSIONS.STAGE_PRODUCTION)
  sendToQuality(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.stages.sendToQuality(p, dto);
  }

  /** Workshop quality's count, and the difference it produces. */
  @Post('stages/quality/count')
  @Permissions(WAREHOUSE_PERMISSIONS.STAGE_QUALITY)
  countLot(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.stages.count(p, dto);
  }

  @Post('stages/quality/handover')
  @Permissions(WAREHOUSE_PERMISSIONS.STAGE_QUALITY)
  handOver(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.stages.handOver(p, dto);
  }

  /* ---------------------------------------------------------- rolls -- */

  @Get('rolls')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  rollsList(@Query() q: { status?: string; operationOrder?: string }) {
    return this.rolls.rolls(q);
  }

  /**
   * How the rolls cycle has been performing over a period.
   *
   * The dates filter on when a job order was issued rather than when it
   * closed: "the last ninety days" means fabric that went out in them, and
   * one opened in August and finished in November belongs to August.
   */
  @Get('rolls/performance')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_REPORT)
  rollsPerformance(@Query() q: { from?: string; to?: string }) {
    const to = q.to || new Date().toISOString().slice(0, 10);
    const from = q.from
      || new Date(Date.now() - 89 * 86_400_000).toISOString().slice(0, 10);
    return this.rolls.performance(from, to);
  }

  @Get('rolls/jobs')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  jobOrders(@Query('status') status?: string) {
    return this.rolls.jobOrders({ status });
  }

  /**
   * The roll catalogue — what a receiving line may name.
   *
   * Its own route rather than the register, because they answer different
   * questions: the register is the rolls we have, the catalogue is the
   * fabrics that exist. Receiving needs the second.
   */
  @Get('rolls/catalogue')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  rollCatalogue() {
    return this.rolls.catalogue();
  }

  /**
   * Batches across every job order.
   *
   * The job order goes in the query string and not the path. A serial like
   * `J.O 001` carries a dot and a space, and a receiving paper's serial
   * carries a slash (`WSO391/1`) — percent-encoded, a slash in a path
   * segment is rejected before it ever reaches a controller, which is where
   * the 401 on Open / Print came from. A query value has no such problem.
   */
  @Get('rolls/batches')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  allBatches(
    @Query('job') job?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    if (job?.trim()) return this.rolls.batches(job.trim());
    return this.rolls.allBatches({
      status: status?.trim() || undefined,
      limit: Number(limit) > 0 ? Number(limit) : undefined,
    });
  }

  /* The old path form, kept so nothing already deployed breaks. */
  @Get('rolls/jobs/:oo/batches')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  batches(@Param('oo') oo: string) {
    return this.rolls.batches(decodeURIComponent(oo));
  }

  /* Each step is a different part of the business, so each has its own
     permission rather than one that opens the whole cycle. */

  @Post('rolls/receive')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_RECEIVE)
  receiveRoll(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.rolls.receive(p, dto);
  }

  @Post('rolls/plan')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_PLAN)
  planRoll(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.rolls.plan(p, dto);
  }

  /** The warehouse hands rolls over on one paper. No job order yet. */
  @Post('rolls/issue')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_RECEIVE)
  issueRolls(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.rolls.issue(p, dto);
  }

  /**
   * The workshop picks a roll up and opens a job order on it.
   *
   * Theirs, not the warehouse's: the number and the expected pieces are
   * worked out here, and the roll stops being the warehouse's problem the
   * moment somebody starts it.
   */
  @Post('rolls/start')
  @Permissions(WAREHOUSE_PERMISSIONS.STAGE_CUT)
  startJobOrder(@CurrentUser() p: Principal,
                @Body() dto: { rollId: string; note?: string }) {
    return this.rolls.startJobOrder(p, dto);
  }

  /** The workshop's own step. */
  @Post('rolls/report')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_REPORT)
  reportProduction(@CurrentUser() p: Principal, @Body() dto: any) {
    /* Only a manager may rewrite a patch already reported; anyone with the
       permission may add a new one. */
    return this.rolls.report(
      p, dto, can(p, WAREHOUSE_PERMISSIONS.TX_MANAGE));
  }

  /**
   * Register a paper as printed, and get its serial.
   *
   * Every document has one fixed serial and a count of reprints. A signed
   * paper existing in four copies is a problem; knowing there are four is
   * the difference between a reprint and a forgery.
   */
  @Post('rolls/document/print')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  printRollDocument(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.rolls.documentPrint(p, dto);
  }

  @Post('rolls/receive-batch')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_RECEIVE)
  receiveBatch(@CurrentUser() p: Principal, @Body() dto: any) {
    /* A manager may approve an over-delivery; nobody else may. The flag is
       read from the caller rather than taken from the body, which is the
       whole point of it being a manager's call. */
    return this.rolls.receiveBatch(
      p, dto, can(p, WAREHOUSE_PERMISSIONS.TX_MANAGE));
  }

  /** Closing is a manager's call: it is the step that cannot be undone. */
  /**
   * The warehouse completes a job order and it is reconciled.
   *
   * Separate from closing it, because they are two decisions: the warehouse
   * says everything is in, and a manager later says the numbers are
   * acceptable. Collapsed into one, nobody ever reviews a shortage.
   */
  /**
   * Save the whole plan at once.
   *
   * One call rather than one per row: reordering is a statement about the
   * list, and sending it a row at a time means two writes that can
   * half-succeed and leave both rolls at the same priority.
   */
  @Post('rolls/plan/save')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_PLAN)
  savePlan(@CurrentUser() p: Principal, @Body() dto: any) {
    return this.rolls.savePlan(p, dto);
  }

  /** What the plan has recorded about itself — History's other toggle. */
  @Get('rolls/plan/log')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  planLog(@Query('limit') limit?: string) {
    return this.rolls.planLog(Number(limit) > 0 ? Number(limit) : undefined);
  }

  /** The rolls log — every action, newest first. */
  @Get('rolls/events')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  rollEvents(@Query('q') q?: string, @Query('limit') limit?: string) {
    return this.rolls.events(q, Number(limit) > 0 ? Number(limit) : undefined);
  }

  /**
   * Rebuild the two tabs people read instead of opening the portal.
   *
   * Normally done after a write. Exposed as well so a sheet that drifted —
   * because something was edited by hand, or by the Apps Script — can be put
   * right without waiting for the next roll to move.
   */
  @Post('rolls/reading-tabs/rebuild')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  rebuildReadingTabs() {
    return this.rolls.refreshReadingTabs();
  }

  /** Expected against delivered, per job order — the counter's cross-check. */
  @Get('rolls/expected')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  expectedByJob(@Query('jobs') jobs?: string) {
    return this.rolls.expectedByJob(
      (jobs ?? '').split(',').map((j) => j.trim()).filter(Boolean));
  }

  /**
   * What a day in the workshop costs, and what each open job order carries.
   *
   * Admin only. The figure is built from salaries, which is the one number
   * on the costing page that nobody else should be able to read off a
   * banner.
   */
  @Get('rolls/day-cost')
  @Permissions(WAREHOUSE_PERMISSIONS.ROLLS_VIEW)
  dayCost(@CurrentUser() p: Principal, @Query('month') month?: string) {
    if (!can(p, 'admin.full')) {
      throw new ForbiddenException('The workshop day cost is for the admin.');
    }
    return this.costing.workshopDayCost(month);
  }

  /**
   * Rename odd job order serials to `J.O ###`.
   *
   * Run once, and a dry run by default: it rewrites the serial in three
   * tabs at the same time, so seeing the map before it happens is worth the
   * extra call. The workshop's own `WS####` numbers are never touched.
   */
  @Post('rolls/migrate-serials')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_MANAGE)
  migrateSerials(
    @CurrentUser() p: Principal,
    @Body() dto?: { apply?: boolean },
  ) {
    return this.sheetOnlyRolls.migrateJobOrderSerials(p, !dto?.apply);
  }

  @Post('rolls/complete')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  completeJob(
    @CurrentUser() p: Principal,
    @Body() dto: { operationOrder: string; note?: string },
  ) {
    return this.rolls.complete(p, dto?.operationOrder, dto?.note);
  }

  /** The workshop says no more patches are coming. */
  @Post('rolls/finish')
  @Permissions(WAREHOUSE_PERMISSIONS.STAGE_QUALITY)
  finishJob(
    @CurrentUser() p: Principal,
    @Body() dto: { operationOrder: string },
  ) {
    return this.rolls.finishJobOrder(p, dto?.operationOrder);
  }

  @Post('rolls/close')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_MANAGE)
  closeJob(@CurrentUser() p: Principal, @Body() dto: { operationOrder: string; note?: string }) {
    return this.rolls.close(p, dto?.operationOrder, dto?.note);
  }

  /* ------------------------------------------------------- insights -- */

  /** Each warehouse broken down by what is inside it, with shares. */
  /** Everything inside one warehouse, with each item's balance elsewhere. */
  @Get('dashboard/warehouses/:code')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  warehouseInventory(@Param('code') code: string) {
    return this.insights.warehouseInventory(code);
  }

  @Get('dashboard/warehouses')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  warehouseDetail() { return this.insights.warehouseDetail(); }

  /** One item as a card per warehouse, for the search box. */
  @Get('dashboard/find')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  findItem(@Query('item') item: string) {
    if (!String(item ?? '').trim()) {
      throw new BadRequestException('Which item?');
    }
    return this.insights.findItem(item);
  }

  /** How long the sellable stock lasts at the last week's pace. */
  @Get('dashboard/run-out')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  runOut() { return this.insights.runOutForecast(); }

  /** Stock by collection, optionally within one warehouse. */
  @Get('dashboard/collections')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  collections(@Query('warehouse') warehouse?: string) {
    return this.insights.byCollection(warehouse || undefined);
  }

  /** The items with the most pieces sitting in WH-04. */
  @Get('dashboard/defects')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  defects() { return this.insights.mostDefects(); }

  /* ---------------------------------------------------------- items -- */

  /** What the create-item form offers, and what is already in use. */
  @Get('items/options')
  @Permissions(WAREHOUSE_PERMISSIONS.ITEM_MANAGE)
  itemOptions() { return this.itemsSvc.options(); }

  /** What the sheet would compute, without creating anything. */
  @Post('items/preview')
  @Permissions(WAREHOUSE_PERMISSIONS.ITEM_MANAGE)
  previewItem(@Body() dto: CreateItemInput) { return this.itemsSvc.preview(dto); }

  @Post('items')
  @Permissions(WAREHOUSE_PERMISSIONS.ITEM_MANAGE)
  createItem(@CurrentUser() p: Principal, @Body() dto: CreateItemInput) {
    return this.itemsSvc.create(p, dto);
  }

  /* ----------------------------------------------------- dashboard -- */

  /** The four tiles, with the negative balances listed rather than counted. */
  @Get('dashboard/tiles')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  tiles() { return this.dashboard.tiles(); }

  /**
   * The charts, in the shapes the portal's own chart components take.
   *
   * One route rather than four: the screen draws them together, and four
   * round trips for one view is three too many.
   */
  @Get('dashboard/charts')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  async charts(@Query('warehouse') warehouse?: string) {
    const [trend, byWarehouse, byLocation, low] = await Promise.all([
      this.dashboard.movementTrend(),
      this.dashboard.stockByWarehouse(),
      warehouse ? this.dashboard.stockByLocation(warehouse) : Promise.resolve(null),
      this.dashboard.runningLow(),
    ]);
    return { trend, byWarehouse, byLocation, low };
  }

  /* ----------------------------------------------------- reference -- */

  /** The item catalogue, for the pickers. */
  @Get('items')
  @Permissions(WAREHOUSE_PERMISSIONS.VIEW)
  items() { return this.reader.items(); }

  /** Warehouses and the locations inside each. */
  @Get('warehouses')
  @Permissions(WAREHOUSE_PERMISSIONS.VIEW)
  warehouses() { return this.reader.warehouses(); }

  /** The nine kinds of movement, with what each one needs. */
  @Get('types')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  types() { return this.txs.types(); }

  /** The serial a receiving would get, so the form can show it. */
  @Get('next-serial')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  nextSerial(@Query('type') type: string) { return this.txs.nextSerial(type); }

  /** The colour, kind and material tables an item code is built from. */
  @Get('coding')
  @Permissions(WAREHOUSE_PERMISSIONS.ITEM_MANAGE)
  coding() { return this.reader.codingTables(); }

  /* -------------------------------------------------------- stock -- */

  @Get('balances')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  balances() { return this.reader.balances(); }

  /** One item, everywhere it sits. */
  @Get('item/:name/balances')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  itemBalances(@Param('name') name: string) {
    return this.reader.itemBalances(decodeURIComponent(name));
  }

  @Get('movements')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  movements(@Query() q: {
    item?: string; warehouse?: string; kind?: string;
    order?: string; patch?: string; limit?: string;
  }) {
    return this.reader.movements({
      item: q.item, warehouse: q.warehouse, kind: q.kind,
      order: q.order, patch: q.patch,
      limit: q.limit ? Number(q.limit) : undefined,
    });
  }

  /* ------------------------------------------------------ posting -- */

  /**
   * Post a movement.
   *
   * `warehouse.tx.manage` is read here and passed down rather than checked
   * inside the service, so the two permissions stay visible together: one
   * opens the route, the other opens the two kinds that can move a balance
   * with nothing physical behind them.
   */
  @Post('post')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  post(@CurrentUser() p: Principal, @Body() dto: PostInput) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('Nothing to post.');
    }
    return this.txWriter.post(p, dto, can(p, WAREHOUSE_PERMISSIONS.TX_MANAGE));
  }

  /* ---------------------------------------------------- approvals -- */

  /**
   * Ask for a row to be changed or removed.
   *
   * Open to anybody who can post: correcting your own mistake is part of
   * posting. What is gated is deciding, below.
   */
  @Post('approvals')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_WRITE)
  requestChange(@CurrentUser() p: Principal, @Body() dto: {
    kind: 'EDIT' | 'DELETE';
    rowNumber: number;
    changes?: Record<string, string | number>;
    reason?: string;
  }) {
    return this.approvals.request(p, dto);
  }

  @Get('approvals')
  @Permissions(WAREHOUSE_PERMISSIONS.APPROVAL_DECIDE)
  pendingApprovals() { return this.approvals.pending(); }

  /**
   * What was edited, and what was deleted — the two logs beside the queue.
   *
   * Same permission as deciding: the people who approve changes are the
   * people who need to see what the approvals did. A log nobody reads is
   * the same as no log, and these were kept and shown nowhere.
   */
  @Get('approvals/log/:action')
  @Permissions(WAREHOUSE_PERMISSIONS.APPROVAL_DECIDE)
  approvalLog(@Param('action') action: string) {
    if (action !== 'edits' && action !== 'deletes') {
      throw new BadRequestException(`"${action}" is not one of the logs.`);
    }
    return this.approvals.changes(action === 'edits' ? 'Edit' : 'Delete');
  }

  @Post('approvals/:id/decide')
  @Permissions(WAREHOUSE_PERMISSIONS.APPROVAL_DECIDE)
  decide(@CurrentUser() p: Principal,
         @Param('id', ParseUUIDPipe) id: string,
         @Body() dto: { approve: boolean; note?: string }) {
    return this.approvals.decide(p, id, !!dto?.approve, dto?.note);
  }

  /* -------------------------------------------------------- health -- */

  /**
   * Whether movements are reaching the sheet.
   *
   * Worth its own screen: the queue holding is invisible otherwise — posting
   * keeps working, and nothing says the sheet has stopped receiving.
   */
  @Get('sheet/health')
  @Permissions(WAREHOUSE_PERMISSIONS.TX_MANAGE)
  sheetHealth() { return this.queue.health(); }

  /** Drop the cached reads, so the next request goes to the sheet. */
  @Post('sheet/refresh')
  @Permissions(WAREHOUSE_PERMISSIONS.STOCK_VIEW)
  async refresh() {
    await this.reader.invalidate();
    return { ok: true };
  }
}

/**
 * One binding per domain: the token, the Sheets class, the PostgreSQL class.
 *
 * Written as data so that adding a domain is a line in this table rather
 * than a factory somebody copies and forgets to edit. The `as any` on the
 * implementations is confined here: `conformance.ts` has already proved
 * each pair satisfies its port, and Nest's provider types cannot express
 * "these two both satisfy that `Pick<>`".
 */
const WAREHOUSE_DOMAINS: Array<[string, any, any]> = [
  [WAREHOUSE_DOCUMENTS, WarehouseDocumentsService, WarehouseDocumentsPgService],
  [WAREHOUSE_APPROVALS, WarehouseApprovalsService, WarehouseApprovalsPgService],
  [WAREHOUSE_COSTING, WarehouseCostingService, WarehouseCostingPgService],
  [WAREHOUSE_RETURNS, WarehouseReturnsService, WarehouseReturnsPgService],
  [WAREHOUSE_STAGES, WarehouseStagesService, WarehouseStagesPgService],
  [WAREHOUSE_QC, WarehouseQcService, WarehouseQcPgService],
  [WAREHOUSE_ROLLS, WarehouseRollsService, WarehouseRollsPgService],
  [WAREHOUSE_ITEMS, WarehouseItemsService, WarehouseItemsPgService],
  /*
   * `orders` is storage-neutral: one class, bound to its own token so that
   * callers depend on the port like every other domain. See the note at the
   * bottom of `write/conformance.ts`.
   */
  [WAREHOUSE_ORDERS, WarehouseOrdersService, WarehouseOrdersService],
];

const domainBindings = () => WAREHOUSE_DOMAINS.map(([token, sheets, pg]) => ({
  provide: token,
  inject: [sheets, pg],
  useFactory: (sheetsImpl: any, pgImpl: any) =>
    (config.warehouseWrites.target === 'postgres' ? pgImpl : sheetsImpl),
}));

@Module({
  imports: [CoreModule, CatalogueModule],
  controllers: [WarehouseController],
  providers: [
    /*
     * The read side, and the only place that says which implementation
     * answers.
     *
     * Phase 5 step 2a made every service depend on the `WarehouseReader`
     * contract rather than on the Sheets class that satisfies it. Step 2c
     * turned this into a factory so that a comparison can be wrapped around
     * it — and the wrapping is the entire difference between the two modes:
     *
     *   off (the default)  this IS `WarehouseReaderService`. Not a wrapper
     *                      that forwards, not an equivalent object: the same
     *                      instance, so there is nothing to go wrong.
     *   on                 the Sheets reader still answers every call and
     *                      every response is still its. PostgreSQL is asked
     *                      the same question afterwards, off the request's
     *                      critical path, and disagreements are logged.
     *
     * **Google Sheets is authoritative in both modes.** Nothing here can
     * make PostgreSQL answer a request; that is step 3a and it is a
     * different change to this same line.
     *
     * `useExisting` became `useFactory` with `WarehouseReaderService`
     * injected rather than constructed, for the reason it was `useExisting`
     * before: that class holds the cache revision logic, and a second
     * instance would be a second cache racing the first.
     */
    {
      provide: WarehouseReader,
      inject: [WarehouseReaderService],
      useFactory: (sheets: WarehouseReaderService): WarehouseReader => {
        /*
         * Step 3a of the cutover, and the only line that decides who answers.
         *
         * Checked before comparison, because the two are mutually exclusive
         * rather than layered: once PostgreSQL is the answer there is no
         * second opinion to take, and a comparing reader wrapped around it
         * would read the same database twice and report that it agrees with
         * itself.
         *
         * `WarehousePgReader` is constructed rather than injected so that it
         * takes the shared pool, the same as any other caller. The scoped
         * READ ONLY runner belongs to comparison mode, where the reader is a
         * passenger on somebody else's request; here it IS the request.
         */
        if (config.warehouseReads.target === 'postgres') {
          new Logger('WarehouseReads').warn(JSON.stringify({
            evt: 'warehouse.reads.postgres',
            note: 'Warehouse reads are being answered from PostgreSQL. The '
              + 'spreadsheet is no longer read. Writes are unaffected and '
              + 'still go wherever WAREHOUSE_WRITES says.',
          }));
          return new WarehousePgReader();
        }
        if (!config.warehouseReadCompare.enabled) return sheets;
        const settings = compareSettingsFromConfig();
        new Logger('WarehouseReadCompare').warn(JSON.stringify({
          evt: 'warehouse.read.compare.enabled',
          note: 'Google Sheets remains authoritative; PostgreSQL is read for '
            + 'comparison only and cannot affect a response.',
          ...settings,
        }));
        return new WarehouseComparingReader(sheets, settings);
      },
    },

    /*
     * The write side, and the only place that says where a posting lands.
     *
     * Exactly the shape of the read binding above, for exactly the reason:
     * one line decides, and every caller — the controller, QC, Rolls —
     * depends on the contract rather than on whichever class satisfies it.
     * A service that kept hold of the Sheets class would go on writing to
     * Google after the switch, which is the specific failure this binding
     * exists to make impossible.
     *
     *   sheets (the default)  this IS `WarehouseTransactionsService`.
     *   postgres              `WarehousePgLedgerWriter`, and the Sheet stops
     *                         receiving movements.
     *
     * **Not flipped by this change.** Switching it is step 5 of the approved
     * order and comes after the backfill is verified, because the first
     * posting that lands only in PostgreSQL makes the Sheet stale.
     */
    {
      provide: WarehouseTxWriter,
      inject: [WarehouseTransactionsService, WarehousePgLedgerWriter],
      useFactory: (
        sheets: WarehouseTransactionsService,
        postgres: WarehousePgLedgerWriter,
      ): WarehouseTxWriter => {
        if (config.warehouseWrites.target !== 'postgres') return sheets;
        new Logger('WarehouseWrites').warn(JSON.stringify({
          evt: 'warehouse.writes.postgres',
          note: 'Movements are being written to PostgreSQL. Google Sheets no '
            + 'longer receives them and is stale from this point.',
        }));
        return postgres;
      },
    },

    /*
     * The other nine domains, bound exactly as the two above are.
     *
     * Every one is a `Pick<>` over the Sheets service (see `write/ports.ts`),
     * both implementations are proved to satisfy it at compile time by
     * `write/conformance.ts`, and this is the single place that says which
     * one answers. The factories are generated from one helper rather than
     * written out nine times, because nine near-identical factories is nine
     * chances to bind the wrong class to the right token.
     *
     * **Not flipped by this change.** `config.warehouseWrites.target` is
     * `sheets` until step 5.
     */
    ...domainBindings(),

    WarehousePgLedgerWriter,
    WarehouseDocumentsPgService, WarehouseApprovalsPgService,
    WarehouseCostingPgService, WarehouseReturnsPgService,
    WarehouseStagesPgService, WarehouseQcPgService, WarehouseRollsPgService,
    WarehouseItemCreator, WarehouseItemsPgService,

    WarehouseSheetClient, WarehouseReaderService, WarehouseQueueService,
    WarehouseWorker, WarehouseAttachmentsService,
    WarehouseTransactionsService, WarehouseApprovalsService,
    WarehouseDashboardService, WarehouseItemsService, WarehouseInsightsService,
    WarehouseRollsService, WarehouseStagesService, WarehouseQcService,
    WarehouseReturnsService, WarehouseDocumentsService, WarehouseCostingService,
    WarehouseOrdersService, WarehouseReportsService,
  ],
  exports: [
    WarehouseReader, WarehouseTxWriter,
    WAREHOUSE_DOCUMENTS, WAREHOUSE_APPROVALS, WAREHOUSE_COSTING,
    WAREHOUSE_RETURNS, WAREHOUSE_STAGES, WAREHOUSE_QC, WAREHOUSE_ROLLS,
    WAREHOUSE_ITEMS, WAREHOUSE_ORDERS,
    WarehouseSheetClient, WarehouseReaderService, WarehouseQueueService,
    WarehouseTransactionsService, WarehouseApprovalsService,
  ],
})
export class WarehouseModule {}