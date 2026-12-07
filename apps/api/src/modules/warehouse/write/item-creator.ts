/**
 * Creating a Warehouse item in PostgreSQL.
 *
 * Phase 5 step 2f. The Warehouse's item creation today writes three cells to
 * the sheet and lets its formulas compute the code, the description, the
 * group and the QR. This is the same operation against the catalogue tier:
 * the SKU comes from the agreed allocator, and it is known when the request
 * returns rather than "on its way to the sheet".
 *
 * **Wired to nothing.** It is in no module's providers and no route reaches
 * it. `WarehouseItemsService` still owns `POST /warehouse/items` and still
 * writes to the sheet, which is the only thing that keeps the one guarantee
 * that matters here:
 *
 *   **Exactly one system allocates SKUs at any moment.**
 *
 * Two allocators running at once is the single worst outcome available in
 * this migration. The sheet's `=E&F&G` and this counter would issue numbers
 * with no knowledge of each other, and the collisions would land on printed
 * labels and live Shopify products. So there is no flag, no dual-write and no
 * "compare the writes" mode: the switch is one atomic change, in step 2e's
 * release, and until then this path is exercised only by its tests.
 *
 * ---
 *
 * ## What it preserves from the Sheets path
 *
 * - **The duplicate-name refusal.** `"X already exists"` — the ledger joins a
 *   movement to an item on a free-text name, so two items sharing one make
 *   every historical row ambiguous. In the Sheets path that is a service
 *   check; here it is `cat_items_name_idx` (0066) and the service only
 *   translates the constraint.
 * - **Refusing before creating.** The sheet refuses when the Keys tab has no
 *   code for a colour; this refuses when the Material + Category pair has no
 *   combination code, or when its block is full. The question changed; that
 *   it is asked before anything is written did not.
 * - **The audit row**, with the allocated SKU in its payload.
 *
 * ## What it deliberately does not do
 *
 * - It does not write to the sheet, enqueue anything, or invalidate a cache.
 * - It does not accept a SKU. A caller that has one wants `adopt`, which is a
 *   different operation with no path to the generator at all.
 * - It does not use the sheet's colour/kind/material coding. That scheme is
 *   retired; see `ITEM_CODE_TRANSITION.md`.
 */
import {
  BadRequestException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { one } from '../../../common/db';
import { CatalogueItemsService, Item } from '../../catalogue/items.service';
import { CatalogueSkuService, NEW_SKU_PREFIX } from '../../catalogue/sku.service';

/** What the create screen sends. A pair and a name; never a SKU, never a code. */
export interface NewItemInput {
  /** The Material + Category pair. The material comes from it, never separately. */
  categoryId: string;
  name: string;
  nameAr?: string;
}

/** What the screen can show before anything is created. */
export interface ItemPreview {
  /**
   * The SKU this item would get.
   *
   * **Not a reservation.** Two people looking at the same screen are both
   * shown `WLS-210026`, and whoever saves first gets it; the other gets
   * `…027` and never sees a clash. Said here because a preview that looks
   * like a promise is how duplicate numbers get written by hand.
   */
  sku: string | null;
  material: string;
  category: string;
  skuCode: string;
  /** Why there is no SKU to show, when there is none. */
  blocked: string | null;
  /** True when the name is already taken, so the screen can say so early. */
  nameTaken: boolean;
}

@Injectable()
export class WarehouseItemCreator {
  private readonly log = new Logger('WarehouseItemCreate');

  constructor(
    private readonly items: CatalogueItemsService,
    private readonly skus: CatalogueSkuService,
  ) {}

  /**
   * What would happen, without anything happening.
   *
   * **Allocates nothing.** `CatalogueSkuService.preview` is a `SELECT` of the
   * counter; nothing here updates it, and the suite asserts the counter is
   * unmoved after a preview. The same separation `nextReceivingSerial()` has
   * on the read side, for the same reason: a number shown and not used must
   * not become a gap in the series.
   */
  async preview(input: NewItemInput): Promise<ItemPreview> {
    const pair = await this.pair(input.categoryId);
    const name = normalise(input.name);

    const taken = name
      ? !!await one<any>(
        `SELECT 1 FROM cat_items
          WHERE lower(btrim(regexp_replace(name, '\\s+', ' ', 'g'))) = $1
            AND merged_into IS NULL AND excluded_at IS NULL`, [name])
      : false;

    const { sku, exhausted } = await this.skus.preview(pair.sku_code, NEW_SKU_PREFIX);

    return {
      sku,
      material: pair.material_name,
      category: pair.name,
      skuCode: pair.sku_code,
      blocked: exhausted
        ? `Block ${pair.sku_code} is full: 999 items have been numbered under `
          + `"${pair.material_name} / ${pair.name}". A new pair, or a wider `
          + 'format, is a decision rather than something this can work around.'
        : sku === null
          ? `"${pair.material_name} / ${pair.name}" has no SKU counter. A pair `
            + 'is created with its counter, so a pair without one was never '
            + 'allocated.'
          : null,
      nameTaken: taken,
    };
  }

  /**
   * Create the item and give it the next SKU in its pair's block.
   *
   * One transaction, in `CatalogueItemsService.create`: the counter advances
   * and the row inserts together, so a failure returns the number rather than
   * spending it. Concurrency is handled by the counter's row lock and by the
   * two unique indexes, not by checking first — a check followed by an insert
   * is a race whatever it checks.
   */
  async create(input: NewItemInput, createdBy?: string): Promise<Item> {
    const name = String(input.name ?? '').trim();
    if (!name) throw new BadRequestException('An item needs a name.');
    if (!input.categoryId) {
      throw new BadRequestException(
        'An item needs a Material and Category. Every item has exactly one '
        + 'material, and the category is what says which.');
    }

    const made = await this.items.create({
      name,
      nameAr: input.nameAr,
      categoryId: input.categoryId,
      /*
       * No `legacyItemCode`. The Google Sheets Item Code is retired by
       * design and a newly created item never had one -- writing a blank or
       * a generated value into a legacy column would be inventing history.
       */
    }, createdBy);

    this.log.log(JSON.stringify({
      evt: 'warehouse.item.created',
      sku: made.sku, name: made.name,
      material: made.materialName, category: made.categoryName,
    }));
    return made;
  }

  /** The pair, refusing a retired one before anything is allocated. */
  private async pair(categoryId: string) {
    if (!categoryId) {
      throw new BadRequestException('An item needs a Material and Category.');
    }
    const r = await one<any>(
      `SELECT c.id, c.name, c.sku_code, c.retired_at,
              m.name AS material_name, m.retired_at AS material_retired
         FROM cat_categories c
         JOIN cat_materials m ON m.id = c.material_id
        WHERE c.id = $1`, [categoryId]);
    if (!r) throw new NotFoundException('No such Material and Category pair.');
    if (r.retired_at || r.material_retired) {
      throw new BadRequestException(
        `"${r.material_name} / ${r.name}" is retired; new items cannot be `
        + 'created under it.');
    }
    return r;
  }
}

/** The index's normalisation, in TypeScript, so the probe matches the rule. */
const normalise = (s: unknown) =>
  String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
