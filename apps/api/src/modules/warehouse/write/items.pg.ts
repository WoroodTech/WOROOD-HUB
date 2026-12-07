/**
 * Creating a Warehouse item in PostgreSQL, behind the route's own contract.
 *
 * `WarehouseItemCreator` is the allocator: it takes a Material + Category
 * pair and a name, and issues a SKU. It is **not** a counterpart to
 * `WarehouseItemsService.create` and was never meant to be — it takes a
 * different description of the item and answers with a catalogue row rather
 * than the shape `POST /warehouse/items` returns.
 *
 * This is the adapter between the two, and it exists because the route is
 * live. Without it `items` would have been a runtime write route with no
 * PostgreSQL implementation at all, which is the one outcome step 2 is not
 * allowed to end in.
 *
 * ## What it has to bridge
 *
 * The Create Item screen describes an item as **colour · kind · material**,
 * which is the retired Sheets coding scheme. The catalogue describes one as
 * a **Material + Category pair** plus a name. The two are not in conflict —
 * `kind` is the category's name and `material` is the material's — so the
 * trio resolves to a pair by name, and that is all the bridging needed.
 *
 * The retired `code` is still answered, computed from `cat_coding_keys`
 * exactly as the sheet's `=E&F&G` computes it, because the screen and the
 * label printer still read it for this release. What changes is that `sku`
 * is no longer null: the allocator issues it, and it is known when the
 * request returns rather than whenever the sheet's formulas next run.
 *
 * ## The one guarantee this must not break
 *
 * **Exactly one system allocates SKUs at any moment.** The sheet's `=E&F&G`
 * and the catalogue counter have no knowledge of each other, and numbers
 * issued by both would collide on printed labels and live Shopify products.
 * So this is bound through `WAREHOUSE_ITEMS` behind
 * `config.warehouseWrites.target` like every other domain — one switch, one
 * allocator, never both.
 */
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { one } from '../../../common/db';
import { Principal } from '../../../common/auth';
import { AuditService } from '../../../core/core.module';
import { WarehouseReader } from '../read/warehouse-reader';
import { WarehouseItemCreator } from './item-creator';
import {
  CreateItemInput, CreatedItem, ItemPreviewView, assertCreatable,
  cleanItemInput, itemOptions, itemPreview,
} from './items-rules';

const who = (p: Principal) => p.fullName ?? p.email ?? '';

@Injectable()
export class WarehouseItemsPgService {
  private readonly log = new Logger('WarehouseItemsPg');

  constructor(
    private readonly reader: WarehouseReader,
    private readonly creator: WarehouseItemCreator,
    private readonly audit?: AuditService,
  ) {}

  /**
   * The same preview, from the same reader.
   *
   * Not reimplemented: `itemPreview()` is the one copy, and it reads nothing
   * but the coding tables, so this answers whatever the selected reader
   * answers. A second implementation here would be a second place for an
   * item's name to be computed — and the name is what the ledger joins on.
   */
  async preview(dto: CreateItemInput): Promise<ItemPreviewView> {
    return itemPreview(this.reader, dto);
  }

  /** The same options, from the same reader, for the same reason. */
  async options() {
    return itemOptions(this.reader);
  }

  async create(p: Principal, dto: CreateItemInput): Promise<CreatedItem> {
    const { color, kind, material } = cleanItemInput(dto);
    const preview = await itemPreview(this.reader, dto);
    assertCreatable(preview, await this.reader.items());

    /*
     * The trio, resolved to the pair the catalogue counts under.
     *
     * Refused by name rather than created under a guess: a pair that does
     * not exist means either a typo or a genuinely new kind of product, and
     * the second one is a decision somebody should make deliberately, with
     * the SKU block that comes with it.
     */
    const pair = await one<{ id: string }>(
      `SELECT c.id
         FROM cat_categories c JOIN cat_materials m ON m.id = c.material_id
        WHERE lower(btrim(c.name)) = lower(btrim($1))
          AND lower(btrim(m.name)) = lower(btrim($2))
          AND c.retired_at IS NULL AND m.retired_at IS NULL`,
      [kind, material]);

    if (!pair) {
      throw new BadRequestException(
        `There is no live "${material} / ${kind}" pair in the `
        + 'catalogue. Every item is numbered under one, so the pair — and '
        + 'the SKU block that comes with it — has to be created first.');
    }

    /* The name the sheet's formula would have produced, unless the caller
       named it themselves. Same rule, same column, either store. */
    const chosen = String(dto.name ?? '').trim();
    const name = chosen || preview.name;

    const made = await this.creator.create(
      { categoryId: pair.id, name }, who(p));

    await this.audit?.write({
      actorId: p.id, moduleKey: 'warehouse', action: 'warehouse.item.create',
      entityType: 'warehouse_item', entityId: made.id,
      payload: {
        color, kind, material,
        sku: made.sku, expectedCode: preview.code,
      },
    });

    await this.reader.invalidate('items');

    this.log.log(JSON.stringify({
      evt: 'warehouse.item.created', sku: made.sku, name: made.name,
    }));

    return {
      ok: true,
      eventId: made.id,
      /* No longer a promise. The allocator issued it inside this request. */
      sku: made.sku,
      /* @deprecated use `sku`. The retired coding, for this release. */
      code: preview.code,
      name: made.name,
      note: `The item exists now, numbered ${made.sku}. Nothing is pending.`,
    };
  }
}
