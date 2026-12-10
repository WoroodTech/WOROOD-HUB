import { Module } from '@nestjs/common';
import { CoreModule } from '../../core/core.module';
import { WebhookWorker } from './webhooks/webhook-worker';
import './descriptor';                    // side effect: registers the module
import { ShopifyHealthTracker, ShopifyService, ShopifyRegistry, TokenManager, CostGovernor } from './shopify/shopify.service';
import { ShopContext, SnapshotService } from './analytics/snapshot.service';
import { MetricsService } from './metrics/metrics.service';
import { CustomerMetricsService } from './metrics/customer-metrics.service';
import { AbandonedCheckoutService } from './sync/abandoned-checkout.service';
import { StoreCreditService } from './sync/store-credit.service';
import { AccessService } from './dashboards/access.service';
import { PaymentExportService } from './orders/payment-export.service';
/* Finance requests ride on this module's widget machinery, which is why the
   service is provided here rather than only in the finance module. */
import { FinanceRequestWidgetsService } from '../finance/request-widgets.service';
import { BulkCommentsService } from './orders/bulk-comments.service';
import { OrderNotesService } from './orders/order-notes.service';
import { DashboardsController } from './dashboards/dashboards.controller';
import { PortletsController } from './portlets/portlets.controller';
import { WebhooksController, WebhookProcessor } from './webhooks/webhooks';
import { SyncController, SyncService } from './sync/sync.service';
import { BackfillService } from './sync/backfill.service';
import { SalesScheduler } from './sync/scheduler.service';
import { SalesGateway } from './realtime/sales.gateway';

/**
 * Module 2, wired into the application root with two lines. Nothing in the core
 * platform, the meeting-rooms module or the portal shell is edited -- the one
 * exception being permission-gated portlets, which is a core capability this
 * module needed and every later module will want (see hub-registry.ts).
 */
@Module({
  imports: [CoreModule],
  controllers: [DashboardsController, PortletsController, WebhooksController, SyncController],
  providers: [WebhookWorker, 
    ShopifyHealthTracker, TokenManager, CostGovernor, ShopifyService, ShopifyRegistry,
    ShopContext, SnapshotService, MetricsService, CustomerMetricsService, AbandonedCheckoutService, StoreCreditService, AccessService,
    WebhookProcessor, SyncService, BackfillService, SalesScheduler, SalesGateway,
    OrderNotesService, PaymentExportService, BulkCommentsService,
    FinanceRequestWidgetsService,
  ],
  exports: [WebhookWorker, ShopContext, ShopifyRegistry, SnapshotService, SyncService, BackfillService, MetricsService],
})
export class SalesDashboardModule {}