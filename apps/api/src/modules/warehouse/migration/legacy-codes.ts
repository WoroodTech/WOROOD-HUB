/**
 * Resolving a Sheet item code to a catalogue item.
 *
 * ## Why this is not just `cat_items.legacy_item_code`
 *
 * An item can answer to more than one legacy code, and two of them do.
 * `cat_items.legacy_item_code` is a single column with a single value, so
 * when a review decides that two Sheet codes name one product, only one of
 * them can live there. The other is recorded on the item's name row, in
 * `cat_item_names.legacy_code` — which is where the catalogue has kept it
 * since 7 December 2026:
 *
 *   WGS-220003  Black Bamboo Inner Cap   "Black  Innercap --"      17AD08
 *                                        "Black  Innercap Bamboo"  17AD10
 *   WGS-220026  White Bamboo Inner Cap   "White Innercap --"       57AD08
 *                                        "White Innercap Bamboo"   57AD10
 *
 * with the note: *"settled by review: legacy 17AD08 and 17AD10 are one
 * design and one kind differing only in the material digits, where 08 is the
 * Sheet's `--`; every reference Innercap is Bamboo, and the ledger map
 * already resolves both spellings to this item"*.
 *
 * An importer reading only the column therefore sees `17AD10` and `57AD10`
 * as codes no item carries, and refuses the 514 units they hold on
 * ` Warehouses Summury` — 505 and 9. The units are not missing and the
 * catalogue is not wrong; the lookup was looking in one of the two places
 * the answer lives.
 *
 * ## The size of it
 *
 * Of 303 distinct legacy codes reachable across both tables, exactly two are
 * reachable only through `cat_item_names`. So this is a small mechanism and
 * it would be easy to inline a special case for those two codes instead.
 * That would be wrong in a way that costs nothing to avoid: the next review
 * that merges two codes will write the alias in the same place, and a
 * hard-coded pair would not notice.
 *
 * ## One index, three readers
 *
 * `import-catalogue.ts`, `opening-balance.ts` and `reconcile.ts` all have to
 * answer "which item is this code?" and they must answer it identically. The
 * reconciliation is only a check on the other two if it resolves codes the
 * same way they do; a second implementation here would make it a check on
 * itself. So there is one index and they share it.
 */
import { query } from '../../../common/db';

export interface CodeMatch {
  itemId: string;
  /** How the code was reached. Reported, because the two are not equal in
   *  standing: a column value is the item's own code, an alias is a review's
   *  decision that two codes mean one product. */
  via: 'item' | 'alias';
  /** The name row the alias was recorded against. Null for a column match. */
  aliasName?: string;
}

const key = (v: unknown) => String(v ?? '').trim().toUpperCase();

/**
 * Every legacy code that resolves to an item, from both tables.
 *
 * `cat_items.legacy_item_code` wins where a code appears in both, which is
 * the common case and not a conflict: the alias row usually records the same
 * code the column holds.
 *
 * A code that two DIFFERENT items claim is a real conflict and is returned
 * separately rather than resolved. Picking one silently would post stock
 * against whichever row happened to sort first.
 */
export async function loadCodeIndex(): Promise<{
  byCode: Map<string, CodeMatch>;
  conflicts: Array<{ code: string; itemIds: string[] }>;
}> {
  const byCode = new Map<string, CodeMatch>();
  const claims = new Map<string, Set<string>>();

  const claim = (code: string, itemId: string) => {
    const s = claims.get(code) ?? new Set<string>();
    s.add(itemId);
    claims.set(code, s);
  };

  /* Aliases first, so the column overwrites them where both exist. */
  for (const r of await query<any>(
    `SELECT upper(btrim(n.legacy_code)) AS code, n.item_id, n.name
       FROM cat_item_names n
       JOIN cat_items i ON i.id = n.item_id
      WHERE COALESCE(btrim(n.legacy_code), '') <> ''
        AND i.merged_into IS NULL`)) {
    byCode.set(key(r.code),
      { itemId: r.item_id, via: 'alias', aliasName: String(r.name ?? '') });
    claim(key(r.code), r.item_id);
  }

  for (const r of await query<any>(
    `SELECT upper(btrim(legacy_item_code)) AS code, id
       FROM cat_items
      WHERE COALESCE(btrim(legacy_item_code), '') <> ''
        AND merged_into IS NULL`)) {
    byCode.set(key(r.code), { itemId: r.id, via: 'item' });
    claim(key(r.code), r.id);
  }

  const conflicts = [...claims.entries()]
    .filter(([, s]) => s.size > 1)
    .map(([code, s]) => ({ code, itemIds: [...s] }));

  for (const c of conflicts) byCode.delete(c.code);

  return { byCode, conflicts };
}
