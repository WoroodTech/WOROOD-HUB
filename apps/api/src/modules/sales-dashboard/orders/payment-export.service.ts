/**
 * Handing the gateway references to the accountant.
 *
 * Incremental by design: the first export covers everything from the first of
 * November, and each one after it starts where the last stopped. A reference
 * is handed over once, and none is skipped — which is the whole point, since
 * the person on the other end is matching these against a settlement
 * statement line by line.
 */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { one, query } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import { ShopContext } from '../analytics/snapshot.service';

/**
 * Where the first export begins.
 *
 * Finance has the earlier months already, reconciled by hand, so starting
 * from scratch would hand back thousands of rows somebody has already dealt
 * with. The first of November is where the portal's own record begins to be
 * the one they use.
 */
const FIRST_EXPORT_FROM = '2026-11-01T00:00:00+02:00';

export interface ExportRow {
  orderName: string;
  orderedAt: string;
  paymentId: string | null;
  authorization: string | null;
  gateway: string | null;
  total: number;
  currency: string;
  financialStatus: string | null;
}

@Injectable()
export class PaymentExportService {
  private readonly log = new Logger('PaymentExport');

  constructor(
    private readonly audit: AuditService,
    private readonly shops: ShopContext,
  ) {}

  /** What the next export would cover, for the button to say so. */
  async preview(range?: { from?: string; to?: string }) {
    const picked = parseRange(range);
    const from = picked?.from ?? await this.nextFrom();
    const to = picked?.to ?? null;
    /* Local, and only Local.
     *
     * This query filtered on a date and nothing else, which was indis-
     * tinguishable from correct while one store existed. A second one would
     * have walked straight into the accountant's settlement file -- in
     * another currency, against a gateway they do not reconcile, and with
     * nothing in the output saying where the rows came from. Global
     * settlement is a separate thing that has not been designed yet; until
     * it is, this export means the Local store.
     *
     * `local()` reads and does not create. A preview is a read, and asking
     * what the next export would cover is not a reason to write a shop row
     * into an empty database. Without one there are no orders either, so
     * zero is the honest count rather than a number conjured by the asking. */
    const shop = await this.shops.local();
    const row = shop ? await one<any>(
      `SELECT count(*) AS n FROM sd_orders
        WHERE shop_id = $3
          AND deleted_at IS NULL AND NOT test
          AND shopify_created_at >= $1
          AND ($2::timestamptz IS NULL OR shopify_created_at < $2)`,
      [from, to, shop.id]) : null;
    const last = await one<any>(
      `SELECT exported_at, rows FROM sd_payment_exports
        ORDER BY exported_at DESC LIMIT 1`);

    return {
      from,
      to,
      /* Whether this is the usual incremental export or a range somebody
         asked for — the screen says which, so nobody re-exports a month
         thinking the boundary has moved. */
      picked: !!picked,
      waiting: Number(row?.n ?? 0),
      lastExportAt: last?.exported_at ?? null,
      lastExportRows: last ? Number(last.rows) : null,
    };
  }

  /**
   * The orders to hand over, and the mark that moves the boundary.
   *
   * The window closes at the moment the export is taken rather than at "now"
   * when each row is read: an order created while the query runs would
   * otherwise fall between this export's end and the next one's start, and
   * nothing would ever pick it up.
   */
  async take(p: Principal, format: 'csv' | 'pdf',
             range?: { from?: string; to?: string }) {
    /*
     * A chosen range does not move the boundary.
     *
     * The normal export is incremental: it hands over everything since the
     * last one and writes a mark so the next starts there. Asking for a
     * particular fortnight is a different job — somebody re-sending a batch
     * the bank lost — and moving the mark for that would skip every order
     * between that range and today, silently and for ever.
     */
    const picked = parseRange(range);
    const from = picked?.from ?? await this.nextFrom();
    const to = picked?.to ?? new Date();

    /* The same store the preview counted. Two queries that disagree about
       scope would hand over a different number of rows from the one the
       screen promised, and nobody would think to check. */
    const shop = await this.shops.local();
    const rows = shop ? await query<any>(
      `SELECT o.name, o.shopify_created_at, o.payment_id, o.payment_authorization,
              o.payment_gateway, o.total_price, o.currency_code, o.financial_status
         FROM sd_orders o
        WHERE o.shop_id = $3
          AND o.deleted_at IS NULL AND NOT o.test
          AND o.shopify_created_at >= $1
          AND o.shopify_created_at < $2
        ORDER BY o.shopify_created_at`,
      [from, to, shop.id]) : [];

    const out: ExportRow[] = rows.map((r) => ({
      orderName: r.name,
      orderedAt: new Date(r.shopify_created_at).toISOString(),
      paymentId: r.payment_id,
      authorization: r.payment_authorization,
      gateway: r.payment_gateway,
      total: Number(r.total_price),
      currency: r.currency_code,
      financialStatus: r.financial_status,
    }));

    if (picked) {
      /* Handed over without touching the boundary. */
      return { rows: out, from, to, format, picked: true };
    }

    /*
     * The mark is written even when the export is empty.
     *
     * Otherwise an export taken on a quiet morning leaves the boundary where
     * it was, and the next one re-reads a window somebody has already seen
     * was empty. Recording it costs a row and keeps the sequence honest.
     */
    await query(
      `INSERT INTO sd_payment_exports (exported_by, covers_from, covers_to, rows, format)
       VALUES ($1,$2,$3,$4,$5)`,
      [p.id, from, to, out.length, format]);

    await this.audit.write({
      actorId: p.id, moduleKey: 'sales-dashboard', action: 'sales.payment.export',
      entityType: 'payment_export', entityId: `${out.length} orders`,
      payload: { from, to: to.toISOString(), rows: out.length, format },
    });

    return { rows: out, from, to: to.toISOString() };
  }

  /**
   * Where this export starts.
   *
   * The end of the last one, or the first of November if there has not been
   * one. Taken from the stored `covers_to` rather than recomputed, so a later
   * change to the starting date cannot move a boundary that has already been
   * handed over.
   */
  private async nextFrom(): Promise<string> {
    const last = await one<any>(
      `SELECT covers_to FROM sd_payment_exports ORDER BY exported_at DESC LIMIT 1`);
    return last ? new Date(last.covers_to).toISOString() : FIRST_EXPORT_FROM;
  }

  /**
   * The file.
   *
   * CSV rather than anything cleverer: it opens in the spreadsheet the
   * accountant already reconciles in, and a reference pasted from it is the
   * reference, with no formatting in the way.
   */
  toCsv(rows: ExportRow[]): string {
    const cell = (v: any) => {
      const s = v === null || v === undefined ? '' : String(v);
      /* Quoted whenever it could be misread — and a leading quote on every
         reference, because a spreadsheet otherwise turns something like
         0012345 into a number and loses the zeros. */
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const header = ['Order', 'Ordered at', 'Payment ID', 'Authorization',
                    'Gateway', 'Total', 'Currency', 'Status'];

    const lines = rows.map((r) => [
      cell(r.orderName),
      cell(r.orderedAt.slice(0, 10)),
      /* Prefixed with a tab so Excel keeps it as text: a reference like
         c148977776.1 is otherwise read as a number and rounded. */
      r.paymentId ? cell(`\t${r.paymentId}`) : '',
      r.authorization ? cell(`\t${r.authorization}`) : '',
      cell(r.gateway ?? ''),
      cell(r.total.toFixed(2)),
      cell(r.currency),
      cell(r.financialStatus ?? ''),
    ].join(','));

    /* A BOM, so Excel opens it as UTF-8 rather than mangling anything
       non-ASCII in a gateway name. */
    return '\uFEFF' + [header.join(','), ...lines].join('\r\n');
  }
}

/**
 * A range somebody asked for, if they asked for one.
 *
 * Both ends or neither: half a range is almost always a half-filled form,
 * and guessing the other end would hand over a different set of orders from
 * the one on screen.
 */
function parseRange(range?: { from?: string; to?: string }):
  { from: Date; to: Date } | null {
  const rawFrom = String(range?.from ?? '').trim();
  const rawTo = String(range?.to ?? '').trim();
  if (!rawFrom && !rawTo) return null;

  if (!rawFrom || !rawTo) {
    throw new BadRequestException('Give both dates, or neither.');
  }

  const from = new Date(`${rawFrom}T00:00:00.000Z`);
  /* Inclusive of the last day: somebody picking 1–14 means the whole of the
     fourteenth, not up to midnight at its start. */
  const to = new Date(`${rawTo}T00:00:00.000Z`);
  to.setUTCDate(to.getUTCDate() + 1);

  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new BadRequestException('Those are not dates. Use 2026-11-01.');
  }
  if (to <= from) {
    throw new BadRequestException('The end date is before the start date.');
  }

  const days = (to.getTime() - from.getTime()) / 86_400_000;
  if (days > 366) {
    throw new BadRequestException('A range can cover up to a year.');
  }

  return { from, to };
}