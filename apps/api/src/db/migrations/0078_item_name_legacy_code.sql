-- 0078 — the Sheet's own item code, kept against the name it belonged to.
--
-- `cat_items.legacy_item_code` holds one code per item. The Items tab gives
-- some items two, because the same product was entered twice under different
-- codes, and the second one was being dropped:
--
--     row 44   17AD08   "Black  Innercap --"       colour 17, kind AD, material 08
--     row 87   17AD10   "Black  Innercap Bamboo"   colour 17, kind AD, material 10
--
-- Both names are already recorded in `cat_item_names` with the row they came
-- from, so the names survive. The codes did not: `legacy_item_code` is
-- written with COALESCE, so the first one to arrive wins and the other is
-- gone. A row in `Scarves Inventory` or `Creating New Item` that carries
-- `17AD10` then has nothing in the catalogue to find.
--
-- The code belongs with the name, not with the item, because that is the
-- grain at which the Sheet issued it: one code per Items-tab row, and
-- `cat_item_names` is already one row per Items-tab row.
--
-- `cat_items.legacy_item_code` keeps its meaning and is not touched. It is
-- the item's code; this is every code any of its names ever had.

ALTER TABLE cat_item_names ADD COLUMN legacy_code text;

COMMENT ON COLUMN cat_item_names.legacy_code IS
  'The Sheet item code this spelling was issued under -- 17AD08, 17AD10. '
  'Null for a name that never had one (a reference-file or ledger spelling). '
  'Not unique: the same code can appear on the canonical name and on an '
  'alias of it.';

-- Lookup by code, which is what a legacy row carries.
CREATE INDEX cat_item_names_legacy_code_idx
  ON cat_item_names (upper(btrim(legacy_code)))
  WHERE legacy_code IS NOT NULL;

-- What is already known: the item's own code, against the item's own name.
-- Only where the name is unambiguous about which item it is, which the
-- unique key on `name_key` guarantees.
UPDATE cat_item_names n
   SET legacy_code = i.legacy_item_code
  FROM cat_items i
 WHERE i.id = n.item_id
   AND n.legacy_code IS NULL
   AND i.legacy_item_code IS NOT NULL
   AND btrim(i.legacy_item_code) <> ''
   AND n.name_key = lower(btrim(regexp_replace(i.name, '\s+', ' ', 'g')));
