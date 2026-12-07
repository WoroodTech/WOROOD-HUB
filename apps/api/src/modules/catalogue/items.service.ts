/**
 * Creating an item, and bringing the existing ones in without touching them.
 *
 * Two entry points that must not be confused:
 *
 *   `create`  — a new item. Gets a generated `WLS-` SKU from its pair's
 *               counter.
 *   `adopt`   — an item that already exists in Shopify. Keeps the SKU it has,
 *               exactly as it is stored, prefix and all. **Nothing is
 *               generated, rewritten or normalised.**
 *
 * The second is the one that would do damage if it were careless, so it has no
 * path to the generator at all rather than a flag that turns it off.
 */
import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { one, query, tx } from '../../common/db';
import { CatalogueSkuService, splitSku, NEW_SKU_PREFIX } from './sku.service';

export interface CreateItemInput {
  name: string;
  nameAr?: string;
  /** The Material+Category pair. The material comes from it, never separately. */
  categoryId: string;
  legacyItemName?: string;
  legacyItemCode?: string;
}

export interface AdoptItemInput extends CreateItemInput {
  /** The SKU as it is stored today. Preserved verbatim. */
  sku: string;
}

export interface Item {
  id: string; name: string; nameAr: string | null;
  materialId: string; materialName: string;
  categoryId: string; categoryName: string; skuCode: string;
  sku: string | null; skuPrefix: string | null; skuDigits: string | null;
  legacyItemName: string | null; legacyItemCode: string | null;
  retiredAt: string | null;
}

const SELECT = `
  SELECT i.id, i.name, i.name_ar, i.material_id, m.name AS material_name,
         i.category_id, c.name AS category_name, c.sku_code,
         i.sku, i.sku_prefix, i.sku_digits,
         i.legacy_item_name, i.legacy_item_code, i.retired_at
    FROM cat_items i
    JOIN cat_materials m ON m.id = i.material_id
    JOIN cat_categories c ON c.id = i.category_id`;

const shape = (r: any): Item => ({
  id: r.id, name: r.name, nameAr: r.name_ar,
  materialId: r.material_id, materialName: r.material_name,
  categoryId: r.category_id, categoryName: r.category_name, skuCode: r.sku_code,
  sku: r.sku, skuPrefix: r.sku_prefix, skuDigits: r.sku_digits,
  legacyItemName: r.legacy_item_name, legacyItemCode: r.legacy_item_code,
  retiredAt: r.retired_at,
});

@Injectable()
export class CatalogueItemsService {
  private readonly log = new Logger('CatalogueItems');

  constructor(private readonly skus: CatalogueSkuService) {}

  /* ---------------------------------------------------------- reads -- */

  async items(filter: { materialId?: string; categoryId?: string;
    search?: string; includeRetired?: boolean } = {}): Promise<Item[]> {
    const rows = await query<any>(
      `${SELECT}
        WHERE ($1::uuid IS NULL OR i.material_id = $1::uuid)
          AND ($2::uuid IS NULL OR i.category_id = $2::uuid)
          AND ($3::text IS NULL OR i.name ILIKE '%' || $3 || '%'
               OR i.sku ILIKE '%' || $3 || '%')
          AND ($4 OR i.retired_at IS NULL)
        ORDER BY i.name`,
      [filter.materialId ?? null, filter.categoryId ?? null,
        filter.search ?? null, filter.includeRetired ?? false]);
    return rows.map(shape);
  }

  async byId(id: string): Promise<Item> {
    const r = await one<any>(`${SELECT} WHERE i.id = $1`, [id]);
    if (!r) throw new NotFoundException('No such item.');
    return shape(r);
  }

  /* --------------------------------------------------------- writes -- */

  /**
   * Create an item and give it the next SKU in its pair's block.
   *
   * The allocation and the insert are **one transaction**. If the insert fails
   * the number is returned rather than spent, which is the right way round
   * here: nothing has been printed yet, so a gap would be a number lost for no
   * reason, while a spent number is one the next item silently skips.
   *
   * The material is never passed in. It comes from the category, because the
   * category is what knows it — asking the caller for both invites them to
   * disagree, and the composite foreign key would refuse the row anyway.
   */
  async create(input: CreateItemInput, createdBy?: string): Promise<Item> {
    const name = clean(input.name);
    if (!name) throw new BadRequestException('An item needs a name.');

    return tx(async (c) => {
      const pair = await loadPair(c, input.categoryId);

      /* Allocated inside the transaction, so a failure below returns it. */
      const allocated = await this.skus.allocate(pair.sku_code, c, NEW_SKU_PREFIX);

      const row = await c.query(
        `INSERT INTO cat_items
           (name, name_ar, material_id, category_id, sku,
            legacy_item_name, legacy_item_code, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [name, input.nameAr ?? null, pair.material_id, pair.id, allocated.sku,
          input.legacyItemName ?? null, input.legacyItemCode ?? null,
          createdBy ?? null]).catch(rethrow);

      this.log.log(`item "${name}" created as ${allocated.sku}`);
      const made = await c.query(`${SELECT} WHERE i.id = $1`, [row.rows[0].id]);
      return shape(made.rows[0]);
    });
  }

  /**
   * Bring in an item that already has a SKU.
   *
   * **The SKU is stored exactly as given.** Not uppercased, not re-prefixed,
   * not reformatted, and never regenerated — `WGS-100001`, `WLPOS-210022` and
   * `SPPOS-400001` all go in as they are. The whole string is what is unique;
   * see below for why the digits are not.
   *
   * The counter is raised past the adopted number so the generator can never
   * later hand out a SKU whose digits collide with this one inside the same
   * block. Raised, never lowered.
   */
  async adopt(input: AdoptItemInput, createdBy?: string): Promise<Item> {
    const name = clean(input.name);
    if (!name) throw new BadRequestException('An item needs a name.');
    const sku = String(input.sku ?? '').trim();
    if (!sku) throw new BadRequestException('An adopted item needs its SKU.');

    return tx(async (c) => {
      const pair = await loadPair(c, input.categoryId);
      const parsed = splitSku(sku);

      /*
       * A mismatch is reported, not corrected.
       *
       * If somebody files `WGS-320018` under Modal / Printed Modal, the SKU
       * says 320 and the category says 100, and there is no way to tell from
       * here which of the two is the mistake. Rewriting the SKU to match the
       * category would destroy the live Shopify identifier; silently filing it
       * under the wrong pair would make the catalogue lie. So it refuses and
       * says what disagrees with what.
       */
      if (parsed.skuCode && parsed.skuCode !== pair.sku_code) {
        throw new BadRequestException(
          `"${sku}" carries code ${parsed.skuCode}, but `
          + `"${pair.material_name} / ${pair.name}" is ${pair.sku_code}. `
          + 'One of the two is wrong and this cannot tell which, so nothing '
          + 'has been changed.');
      }

      const row = await c.query(
        `INSERT INTO cat_items
           (name, name_ar, material_id, category_id, sku,
            legacy_item_name, legacy_item_code, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [name, input.nameAr ?? null, pair.material_id, pair.id, sku,
          input.legacyItemName ?? null, input.legacyItemCode ?? null,
          createdBy ?? null]).catch(rethrow);

      /* Clear the number so it is never generated again under this block. */
      if (parsed.count !== null && parsed.skuCode === pair.sku_code) {
        await c.query(
          `UPDATE cat_sku_counters
              SET next_value = LEAST(GREATEST(next_value, $2), 1000)
            WHERE sku_code = $1`,
          [pair.sku_code, parsed.count + 1]);
      }

      const made = await c.query(`${SELECT} WHERE i.id = $1`, [row.rows[0].id]);
      return shape(made.rows[0]);
    });
  }

  /**
   * Items sharing a numeric identifier, for review.
   *
   * Never a merge, and never automatic. `SPPOS-400001` is "Alaria – THE LUCKY
   * FIND" and `WLPOS-400001` is "Premium Brooch": one number, two unrelated
   * items. Which is why the unique index is on the whole SKU string and this
   * returns candidates for somebody to look at.
   */
  async sharedNumerics(): Promise<Array<{ digits: string; items: Item[] }>> {
    const rows = await query<any>(
      `${SELECT}
        WHERE i.sku_digits IN (
          SELECT sku_digits FROM cat_items
           WHERE sku_digits IS NOT NULL
           GROUP BY sku_digits HAVING count(*) > 1)
        ORDER BY i.sku_digits, i.sku`);
    const out = new Map<string, Item[]>();
    for (const r of rows) {
      const item = shape(r);
      const k = item.skuDigits!;
      if (!out.has(k)) out.set(k, []);
      out.get(k)!.push(item);
    }
    return [...out.entries()].map(([digits, items]) => ({ digits, items }));
  }

  async retire(id: string): Promise<void> {
    const r = await one<any>(
      `UPDATE cat_items SET retired_at = now()
        WHERE id = $1 AND retired_at IS NULL RETURNING id`, [id]);
    if (!r) throw new NotFoundException('No such active item.');
  }
}

const clean = (s: unknown) => String(s ?? '').trim().replace(/\s+/g, ' ');

/** The category, its material, and the code the pair owns. */
async function loadPair(c: any, categoryId: string) {
  if (!categoryId) {
    throw new BadRequestException(
      'An item needs a category. Every item has exactly one material, and the '
      + 'category is what says which.');
  }
  const r = await c.query(
    `SELECT c.id, c.name, c.sku_code, c.retired_at,
            m.id AS material_id, m.name AS material_name,
            m.retired_at AS material_retired
       FROM cat_categories c
       JOIN cat_materials m ON m.id = c.material_id
      WHERE c.id = $1`, [categoryId]);
  if (!r.rows.length) throw new NotFoundException('No such category.');
  const pair = r.rows[0];
  if (pair.retired_at || pair.material_retired) {
    throw new BadRequestException(
      `"${pair.material_name} / ${pair.name}" is retired; new items cannot be `
      + 'created under it.');
  }
  return pair;
}

/** Turn the constraint that fired into something that says what happened. */
function rethrow(e: any): never {
  if (e?.code === '23505' && String(e?.constraint ?? '').includes('sku')) {
    throw new ConflictException(
      `That SKU already belongs to another item. Existing SKUs are never `
      + 'reassigned.');
  }
  if (e?.code === '23505' && String(e?.constraint ?? '').includes('legacy_name')) {
    throw new ConflictException(
      'Another item already claims that legacy name. The ledger joins on it, '
      + 'so two items cannot share one.');
  }
  /*
   * The rule the Sheets path enforces in code and 0066 moved into the
   * database. Checked after `legacy_name` because both constraints contain
   * "name" and the more specific one has to win.
   */
  if (e?.code === '23505' && String(e?.constraint ?? '').includes('name')) {
    throw new ConflictException(
      'An item with that name already exists. The ledger joins a movement to '
      + 'an item on its name, so two items sharing one would make every '
      + 'historical row ambiguous.');
  }
  if (e?.code === '23503') {
    throw new BadRequestException(
      'That category does not belong to that material.');
  }
  throw e;
}
