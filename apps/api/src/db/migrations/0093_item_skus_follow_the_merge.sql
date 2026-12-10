-- 0093_item_skus_follow_the_merge.sql
-- A SKU row belongs to the item that is live, not the one that used to be.
--
-- 0058 built `cat_item_skus` to say which strings a product answers to in
-- each channel, and backfilled one canonical row per item. Merging then moved
-- identity around: when `WLPOS-100001`'s row was folded into `WGS-100001`'s
-- item, its SKU was repointed at the survivor and demoted to an alias. 167
-- merges, 167 aliases: that part worked.
--
-- What nothing maintained is the reverse. On 9 December seven Bamboo sets had
-- their merge direction swapped -- the `WLPOS` row became the live one and the
-- `WGS` row became the duplicate -- because the components only existed under
-- `WLPOS` and a set whose parts are unreachable cannot be picked. `merged_into`
-- moved. `cat_item_skus` did not.
--
-- So seven live items hold no SKU row at all, and fourteen rows sit on items
-- that are now dead:
--
--     Butter Yellow, Caramel, Cinnamon, Crimson Berry,
--     Indigo Blue, Marshmallow, Navy
--
-- The visible cost is small, because matching has other routes to the same
-- item -- the catalogue row still carries `cat_items.sku`, and since the SKU
-- scheme landed a line can resolve on its digits. The invisible cost is that
-- the table meant to be the record of which channels sell a product is wrong
-- about seven of them, and anything built on it later -- the Creating New Item
-- tab first -- would inherit that quietly.
--
--
-- ## This migration states the invariant rather than patching seven rows
--
-- A live item's own `cat_items.sku` is its canonical row; every other string
-- it answers to is an alias on the same item; no row points at a merged item.
-- Written that way it repairs the seven, repairs `WLS-400027` which was never
-- recorded at all, and is a no-op on the 348 items that were already right.
--
-- It is also idempotent, which matters: a future merge reversal leaves exactly
-- this state behind, and the fix is to run these four statements again.
--
-- Excluded items are left alone. Exclusion is not merging -- an excluded item
-- has no survivor to hand its SKUs to -- so its rows stay where they are.

/* ================================================ 1. follow the merge === */
-- Every item resolves to the live item at the end of its merge chain. The
-- recursion walks down from the roots rather than up from the leaves, so a
-- chain of any depth costs one pass and a cycle cannot spin: `merged_into`
-- is checked against self by 0058 and every step strictly descends.

WITH RECURSIVE chain (id, root_id) AS (
      SELECT id, id FROM cat_items WHERE merged_into IS NULL
    UNION ALL
      SELECT i.id, c.root_id
        FROM cat_items i
        JOIN chain c ON i.merged_into = c.id
)
UPDATE cat_item_skus s
   SET item_id = c.root_id,
       is_canonical = false
  FROM chain c
 WHERE c.id = s.item_id
   AND c.root_id <> s.item_id;

/* ====================================== 2. demote the wrong canonical === */
-- A canonical row that is not the item's own SKU. After step 1 the survivor
-- may hold two rows and neither of them is right; this clears the way for
-- step 4 without ever having two canonical rows at once, which the unique
-- index on (item_id) WHERE is_canonical would reject mid-statement.

UPDATE cat_item_skus s
   SET is_canonical = false
  FROM cat_items i
 WHERE i.id = s.item_id
   AND i.merged_into IS NULL
   AND i.sku IS NOT NULL
   AND s.is_canonical
   AND s.sku <> i.sku;

/* ========================================= 3. record what was missing === */
-- `WLPOS-200004` and its six siblings, plus `WLS-400027`, which has been live
-- and unrecorded since the import. Guarded on the SKU string rather than on
-- the item, because `cat_item_skus.sku` is globally unique: a string that
-- already exists anywhere is step 4's problem, not an insert.

INSERT INTO cat_item_skus (item_id, sku, is_canonical)
SELECT i.id, i.sku, true
  FROM cat_items i
 WHERE i.merged_into IS NULL
   AND i.sku IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM cat_item_skus s WHERE s.sku = i.sku);

/* ============================================ 4. promote the right one === */
-- The item's own SKU becomes its canonical row, wherever that row currently
-- sits. This is what moves `WLPOS-200016` back onto the Marshmallow set that
-- is actually live, and leaves `WGS-200016` beside it as the alias it is.

UPDATE cat_item_skus s
   SET is_canonical = true,
       item_id = i.id
  FROM cat_items i
 WHERE i.merged_into IS NULL
   AND i.sku IS NOT NULL
   AND s.sku = i.sku
   AND (s.is_canonical IS FALSE OR s.item_id <> i.id);

/* ================================================== 5. prove it holds === */
-- The migration runs in a transaction, so a failure here rolls the whole
-- thing back rather than leaving the table half-repaired. These are the two
-- halves of the invariant, asserted rather than assumed.

DO $check$
DECLARE
  n integer;
  detail text;
BEGIN
  SELECT count(*), coalesce(string_agg(i.sku, ', ' ORDER BY i.sku), '')
    INTO n, detail
    FROM cat_items i
   WHERE i.merged_into IS NULL
     AND i.excluded_at IS NULL
     AND i.sku IS NOT NULL
     AND NOT EXISTS (
           SELECT 1 FROM cat_item_skus s
            WHERE s.item_id = i.id AND s.sku = i.sku AND s.is_canonical);
  IF n > 0 THEN
    RAISE EXCEPTION
      '% live item(s) still have no canonical SKU row: %', n, detail;
  END IF;

  SELECT count(*), coalesce(string_agg(s.sku, ', ' ORDER BY s.sku), '')
    INTO n, detail
    FROM cat_item_skus s
    JOIN cat_items i ON i.id = s.item_id
   WHERE i.merged_into IS NOT NULL;
  IF n > 0 THEN
    RAISE EXCEPTION
      '% SKU row(s) still point at a merged item: %', n, detail;
  END IF;
END
$check$;
