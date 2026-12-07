/**
 * Creating an item.
 *
 * Only three columns are ever written: Color, Products Kind, Material. The
 * code, the description, the group and the QR formula are all computed by the
 * sheet from those three. Writing any of them from here would replace a
 * formula with a value, and the next row that refers to it would stop
 * working.
 *
 * That constraint is why this is so short, and it is a good constraint: the
 * sheet stays the one place that decides what an item is called.
 */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Principal } from '../../common/auth';
import { AuditService } from '../../core/core.module';
import { WarehouseReader } from './read/warehouse-reader';
import { WarehouseQueueService } from './sheets/warehouse-queue.service';
import { WarehouseSheetClient } from './sheets/warehouse-sheet.client';
import { ITEMS } from './sheets/tabs';
import {
  CreateItemInput, CreatedItem, ItemPreviewView, assertCreatable,
  cleanItemInput, itemOptions, itemPreview,
} from './write/items-rules';

/**
 * `CreateItemInput` now lives in `write/items-rules.ts`, so the PostgreSQL
 * implementation can accept the same body without importing this service.
 * Re-exported here because this is where callers look for it.
 */
export type { CreateItemInput };

@Injectable()
export class WarehouseItemsService {
  private readonly log = new Logger('WarehouseItems');

  constructor(
    private readonly reader: WarehouseReader,
    private readonly queue: WarehouseQueueService,
    private readonly audit: AuditService,
  ) {}

  /**
   * What the form offers, and what each choice will produce.
   *
   * The coding tables are returned with the item's own columns so the screen
   * can show the code before it is created. An item whose colour has no code
   * yet is not an error — it means the coding scheme is being extended, which
   * is worth knowing before pressing the button rather than after.
   */
  async options() {
    return itemOptions(this.reader);
  }

  /**
   * What the sheet will compute for a given three, without creating anything.
   *
   * Lets the screen show the code and the name as they are typed. If any of
   * the three has no code, the item code cannot be predicted and this says so
   * rather than guessing at one.
   */
  async preview(dto: CreateItemInput): Promise<ItemPreviewView> {
    return itemPreview(this.reader, dto);
  }

  /**
   * Create it.
   *
   * Queued like a movement rather than written straight away, for the same
   * reason: the sheet can be slow or briefly unreachable, and somebody told
   * the item was created should not find out later that it was not.
   */
  async create(p: Principal, dto: CreateItemInput): Promise<CreatedItem> {
    const { color, kind, material } = cleanItemInput(dto);
    const preview = await itemPreview(this.reader, { color, kind, material });
    assertCreatable(preview, await this.reader.items());

    /*
     * Three cells, in their own columns, with everything else left empty so
     * the sheet's formulas fill them. A row shorter than the tab is extended
     * with blanks by the API, which is exactly what is wanted here.
     */
    /*
     * As wide as the description column, so a chosen name has a place to sit
     * — the cells between stay empty and the sheet's formulas fill them.
     */
    const row = new Array(ITEMS.description + 1).fill('');
    row[ITEMS.color] = WarehouseSheetClient.safe(color);
    row[ITEMS.kind] = WarehouseSheetClient.safe(kind);
    row[ITEMS.material] = WarehouseSheetClient.safe(material);

    /*
     * A chosen name goes in as the row's own value, over the formula.
     *
     * Sent with the row rather than written afterwards: the row's position
     * is decided when it is written, and a second call would have to guess
     * at it or read the tab again, with another item possibly created in
     * between.
     */
    const chosen = WarehouseSheetClient.safe(dto.name ?? '');
    if (chosen && chosen.toLowerCase() !== preview.name.toLowerCase()) {
      row[ITEMS.description] = chosen;
    }

    const eventId = await this.queue.enqueue('ITEM', row);

    await this.audit.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.item.create',
      entityType: 'warehouse_item', entityId: eventId,
      payload: { color, kind, material, expectedCode: preview.code },
    });

    await this.reader.invalidate('items');

    return {
      ok: true,
      eventId,
      /* Null until item creation moves to the allocator; the screen reads
         `sku ?? code` for this release. */
      sku: null,
      /* @deprecated use `sku`. */
      code: preview.code,
      name: preview.name,
      /* The formulas run when the row lands, so the code here is what it
         will be rather than what it is. Said plainly so nobody reports it
         missing a second later. */
      note: 'The item is on its way to the sheet. Its code and QR are '
          + 'computed there, so it appears in the catalogue once the row lands.',
    };
  }

  /** Trim, and refuse the three ways this goes wrong. */
}