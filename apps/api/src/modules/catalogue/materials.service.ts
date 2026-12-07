/**
 * Materials and categories, and the three-digit code a pair owns.
 *
 * Admins add materials; admins add categories under them; every new pair gets
 * a unique three-digit SKU code that is **allocated once and then never
 * changes**, because every SKU already issued under it would otherwise stop
 * meaning what it says.
 *
 * ## Why the code is allocated rather than computed
 *
 * The obvious rule — material in the hundreds, category in the tens — fits the
 * data right up until it does not:
 *
 *   Modal        100, 110          hundreds 1, tens 0 and 1
 *   Bamboo       200, 210, 220     hundreds 2, tens 0, 1 and 2
 *   Silk         310, 320, 330     hundreds 3, tens 1, 2 and 3 — no 300
 *
 * Silk has no 300. Any function deriving the code would have to reproduce that
 * gap, and the next irregularity somebody introduces would collide silently
 * with a code already in use.
 *
 * So: the allocator **proposes** a code, the unique constraint **disposes**,
 * and an existing code is never recomputed from its parts. The nine that exist
 * today were seeded as the facts they are. What the allocator does is find a
 * free code inside the material's hundred, preferring the tens, and the
 * database is what guarantees it is free.
 */
import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { one, query, tx } from '../../common/db';

export interface Material {
  id: string; code: number; name: string; retiredAt: string | null;
}
export interface Category {
  id: string; materialId: string; materialName: string;
  name: string; skuCode: string; nextCount: number | null;
  retiredAt: string | null;
  /**
   * This category means "the category is not known".
   *
   * Selectable when creating an item, and deliberately **not** sorted first or
   * pre-selected: choosing it has to be somebody deciding they do not know,
   * not the shape of a dropdown deciding for them.
   */
  isUnclassified: boolean;
}

/** The highest material code a three-digit SKU can carry. */
export const MAX_MATERIAL_CODE = 9;

@Injectable()
export class CatalogueMaterialsService {
  private readonly log = new Logger('CatalogueMaterials');

  /* ---------------------------------------------------------- reads -- */

  async materials(includeRetired = false): Promise<Material[]> {
    const rows = await query<any>(
      `SELECT id, code, name, retired_at
         FROM cat_materials
        WHERE ($1 OR retired_at IS NULL)
        ORDER BY code`, [includeRetired]);
    return rows.map((r) => ({
      id: r.id, code: Number(r.code), name: r.name, retiredAt: r.retired_at,
    }));
  }

  async categories(materialId?: string, includeRetired = false): Promise<Category[]> {
    const rows = await query<any>(
      `SELECT c.id, c.material_id, m.name AS material_name, c.name,
              c.sku_code, c.retired_at, c.is_unclassified, s.next_value
         FROM cat_categories c
         JOIN cat_materials m ON m.id = c.material_id
         LEFT JOIN cat_sku_counters s ON s.sku_code = c.sku_code
        WHERE ($1::uuid IS NULL OR c.material_id = $1::uuid)
          AND ($2 OR c.retired_at IS NULL)
        /* Named categories first, Unclassified last wherever it appears.
           A picker that offers "I do not know" at the top invites it as the
           path of least resistance, which is the one thing it must not be. */
        ORDER BY c.is_unclassified, c.sku_code`,
      [materialId ?? null, includeRetired]);
    return rows.map((r) => ({
      id: r.id, materialId: r.material_id, materialName: r.material_name,
      name: r.name, skuCode: r.sku_code,
      nextCount: r.next_value === null ? null : Number(r.next_value),
      retiredAt: r.retired_at,
      isUnclassified: r.is_unclassified === true,
    }));
  }

  /* --------------------------------------------------------- writes -- */

  /**
   * Add a material.
   *
   * Its code is the next one up, and codes are never reused: retiring Silk
   * does not free 3 for the next material, because items created under Silk
   * still carry 3xx SKUs and a second material in that hundred would make
   * those SKUs ambiguous.
   *
   * `MAX(code) + 1` is safe here where it would not be for a SKU count,
   * because the table is locked for the length of the transaction. Material
   * creation is rare and administrative; a lock costs nothing and is easier to
   * be sure of than a counter row that could drift from the table it counts.
   */
  async createMaterial(name: string, createdBy?: string): Promise<Material> {
    const clean = name.trim().replace(/\s+/g, ' ');
    if (!clean) throw new BadRequestException('A material needs a name.');

    return tx(async (c) => {
      /* Serialises concurrent creations, so two admins adding a material at
         once get different codes rather than one failing on the constraint. */
      await c.query('LOCK TABLE cat_materials IN EXCLUSIVE MODE');

      const clash = await c.query(
        `SELECT name FROM cat_materials WHERE lower(name) = lower($1)`, [clean]);
      if (clash.rows.length) {
        throw new ConflictException(
          `The material "${clash.rows[0].name}" already exists.`);
      }

      const next = await c.query(
        `SELECT COALESCE(MAX(code), 0) + 1 AS code FROM cat_materials`);
      const code = Number(next.rows[0].code);
      if (code > MAX_MATERIAL_CODE) {
        /* Refused rather than worked around. A tenth material does not fit a
           three-digit code, and widening the format changes every SKU rule
           there is — which is a decision, not an edge case. */
        throw new BadRequestException(
          `All ${MAX_MATERIAL_CODE} material codes are in use. A tenth `
          + 'material needs a wider SKU format, which is a decision about '
          + 'every SKU rather than something this can allocate around.');
      }

      const row = await c.query(
        `INSERT INTO cat_materials (code, name, created_by)
         VALUES ($1, $2, $3) RETURNING id, code, name, retired_at`,
        [code, clean, createdBy ?? null]);
      this.log.log(`material ${clean} created with code ${code}`);
      const r = row.rows[0];
      return { id: r.id, code: Number(r.code), name: r.name, retiredAt: r.retired_at };
    });
  }

  /**
   * Add a category under a material, and allocate the pair its SKU code.
   *
   * The category and its counter are created together. A category without a
   * counter is a pair nothing can be numbered under, which is a half-made
   * state nobody should be able to observe — so both happen in one
   * transaction or neither does.
   */
  async createCategory(
    materialId: string, name: string, createdBy?: string,
  ): Promise<Category> {
    const clean = name.trim().replace(/\s+/g, ' ');
    if (!clean) throw new BadRequestException('A category needs a name.');

    return tx(async (c) => {
      const mat = await c.query(
        `SELECT id, code, name, retired_at FROM cat_materials WHERE id = $1
         FOR UPDATE`, [materialId]);
      if (!mat.rows.length) throw new NotFoundException('No such material.');
      const material = mat.rows[0];
      if (material.retired_at) {
        throw new BadRequestException(
          `"${material.name}" is retired; a new category under it would be `
          + 'unreachable.');
      }

      const clash = await c.query(
        `SELECT name FROM cat_categories
          WHERE material_id = $1 AND lower(name) = lower($2)`,
        [materialId, clean]);
      if (clash.rows.length) {
        throw new ConflictException(
          `"${material.name} / ${clash.rows[0].name}" already exists.`);
      }

      const skuCode = await allocateCode(c, Number(material.code));

      const row = await c.query(
        `INSERT INTO cat_categories (material_id, name, sku_code, created_by)
         VALUES ($1, $2, $3, $4)
         RETURNING id, material_id, name, sku_code, retired_at`,
        [materialId, clean, skuCode, createdBy ?? null]);

      /* A brand-new pair counts from 1. Only the nine that already have live
         SKUs start higher, and those were seeded in the migration from the
         files rather than guessed at here. */
      await c.query(
        `INSERT INTO cat_sku_counters (sku_code, next_value) VALUES ($1, 1)`,
        [skuCode]);

      this.log.log(`category ${material.name} / ${clean} allocated code ${skuCode}`);
      const r = row.rows[0];
      return {
        id: r.id, materialId: r.material_id, materialName: material.name,
        name: r.name, skuCode: r.sku_code, nextCount: 1, retiredAt: r.retired_at,
        isUnclassified: false,
      };
    });
  }

  /**
   * Retire a category or material. Nothing is ever deleted.
   *
   * Items point here and their history has to stay readable, so retiring hides
   * it from the pickers and leaves every existing row intact. The code stays
   * allocated for the same reason.
   */
  async retireCategory(id: string): Promise<void> {
    const r = await one<any>(
      `UPDATE cat_categories SET retired_at = now()
        WHERE id = $1 AND retired_at IS NULL RETURNING id`, [id]);
    if (!r) throw new NotFoundException('No such active category.');
  }

  async retireMaterial(id: string): Promise<void> {
    await tx(async (c) => {
      const r = await c.query(
        `UPDATE cat_materials SET retired_at = now()
          WHERE id = $1 AND retired_at IS NULL RETURNING id`, [id]);
      if (!r.rows.length) throw new NotFoundException('No such active material.');
      /* Its categories go with it: a live category under a retired material
         would be offered in a picker that cannot produce a valid item. */
      await c.query(
        `UPDATE cat_categories SET retired_at = now()
          WHERE material_id = $1 AND retired_at IS NULL`, [id]);
    });
  }
}

/**
 * Find a free three-digit code inside this material's hundred.
 *
 * Preference order, and each step exists because the one before it can fail
 * against real data:
 *
 *   1. the tens — 310, 320, 330 — which is the shape every existing code has;
 *   2. any free number in the hundred, if all ten tens are taken;
 *   3. nothing, and a refusal that says so.
 *
 * Step 2 is reached only by a material with more than ten categories, and the
 * code it produces (`314`) does not match the shape of the others. That is
 * reported rather than hidden: a code that breaks the pattern is worth
 * knowing about, and it is still unique and still permanent.
 *
 * The `FOR UPDATE` on the material row in the caller is what makes this safe —
 * two categories being added to one material serialise on it.
 */
async function allocateCode(c: any, materialCode: number): Promise<string> {
  const base = materialCode * 100;
  const taken = new Set<number>(
    (await c.query(
      `SELECT sku_code FROM cat_categories
        WHERE sku_code >= $1 AND sku_code < $2`,
      [String(base).padStart(3, '0'), String(base + 100).padStart(3, '0')]))
      .rows.map((r: any) => Number(r.sku_code)));

  for (let k = 0; k < 10; k++) {
    const candidate = base + k * 10;
    if (!taken.has(candidate)) return String(candidate).padStart(3, '0');
  }
  for (let n = base; n < base + 100; n++) {
    if (!taken.has(n)) return String(n).padStart(3, '0');
  }
  throw new BadRequestException(
    `Every code from ${base} to ${base + 99} is allocated. This material `
    + 'cannot take another category without a wider SKU format.');
}
