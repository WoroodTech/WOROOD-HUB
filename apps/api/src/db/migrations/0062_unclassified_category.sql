-- 0062_unclassified_category.sql
-- A category for items whose category the source does not state.
--
-- Seven items in the sheet's items tab carry Kind `--`, its marker for "not
-- stated": three Chiffon, four Satin. Until now they had nowhere to go, because
-- every category in the catalogue names a real product shape and none of them
-- could be chosen without inventing the attribute the source declines to give.
--
-- `Unclassified` is that answer, made explicit. It says "the category is not
-- known", which is a different and more honest thing than filing a chiffon
-- scarf under Square Silk Scarf because something had to be picked.
--
--
-- ## Why it is a real category and not a null
--
-- A nullable category would make "unknown" indistinguishable from "nobody
-- filled this in yet", and would unpick the composite foreign key that
-- guarantees an item's category belongs to its material. Every item still has
-- exactly one material and one valid category; one of those categories happens
-- to mean "unspecified".
--
-- It also has to be a category because of SKUs: a SKU's three digits belong to
-- a Material + Category *pair*, so without a pair there is no code and no
-- counter, and those seven items could never be numbered.
--
--
-- ## Why it is per material and never shared
--
-- Chiffon / Unclassified and Satin / Unclassified are **two different
-- combinations with two different codes and two independent counters**. A
-- single shared "unclassified" code across materials would collapse exactly the
-- distinction the SKU scheme exists to carry — the first three digits would
-- stop telling you the material, which is their whole job.

/* ============================================== the flag on a category == */
-- Marked rather than matched on its name, so the application never has to
-- compare strings to know what this category means. A future material may
-- spell it differently and the flag still identifies it.

ALTER TABLE cat_categories
  ADD COLUMN is_unclassified boolean NOT NULL DEFAULT false;

-- At most one per material. Two "unclassified" categories under one material
-- would be two codes meaning the same nothing.
CREATE UNIQUE INDEX cat_categories_one_unclassified
  ON cat_categories (material_id) WHERE is_unclassified;

COMMENT ON COLUMN cat_categories.is_unclassified IS
  'This category means "the category is not known". Selectable when creating '
  'an item, but only ever as an explicit choice — never a default and never '
  'auto-selected.';

/* ================================ the combinations, from the allocator == */
-- The code comes from the same rule `materials.service.ts` applies: the first
-- free multiple of ten inside the material''s hundred. Written as SQL rather
-- than as a literal so the migration cannot disagree with the allocator about
-- how a code is chosen, and so no existing code can be taken — the candidate
-- is only accepted if nothing holds it.

INSERT INTO cat_categories (material_id, name, sku_code, is_unclassified)
SELECT m.id,
       'Unclassified',
       lpad((
         SELECT min(cand)
           FROM generate_series(m.code * 100, m.code * 100 + 90, 10) AS cand
          WHERE NOT EXISTS (
            SELECT 1 FROM cat_categories c
             WHERE c.sku_code = lpad(cand::text, 3, '0'))
       )::text, 3, '0'),
       true
  FROM cat_materials m
 WHERE lower(m.name) IN ('chiffon', 'satin')
   AND NOT EXISTS (
     SELECT 1 FROM cat_categories c
      WHERE c.material_id = m.id AND c.is_unclassified);

-- Each pair gets its own counter, starting at 1. Nothing live uses these
-- codes, so there is nothing to carry on from — unlike the nine seeded from
-- the Shopify export, every one of which had to start past its highest
-- existing number.
INSERT INTO cat_sku_counters (sku_code, next_value)
SELECT c.sku_code, 1
  FROM cat_categories c
 WHERE c.is_unclassified
   AND NOT EXISTS (
     SELECT 1 FROM cat_sku_counters s WHERE s.sku_code = c.sku_code);

/* ========================= where a decision''s name was written down ==== */
-- `wh_ledger_name_decisions` was built for names found in the ledger. Six of
-- the seven items below have no ledger movement at all: they are rows in the
-- items tab that were created and never used. The decisions are the same
-- shape, so they live in the same table, and this column records which tab the
-- name came from so the two are not confused.

ALTER TABLE wh_ledger_name_decisions
  ADD COLUMN source_tab text NOT NULL DEFAULT 'Scarves Inventory';

COMMENT ON COLUMN wh_ledger_name_decisions.source_tab IS
  'Which tab the name was read from. Most are ledger item names; some are '
  'items-tab rows that never moved stock.';

/* ================================================ the seven items ======= */
-- All seven created **retired**.
--
-- Only `Rose Petals -- Chiffon` has ever moved stock — five rows, net 15 — and
-- it is not in the current Shopify catalogue, so it is history. The other six
-- have no ledger movement whatsoever and are absent from the Shopify export
-- too: catalogue rows somebody made and never used.
--
-- Retired is the conservative reading and the reversible one. An item wrongly
-- retired is a line somebody asks about; an item wrongly active is offered in
-- every picker as something to receive stock against. If any of these are
-- actually on sale, un-retiring one is a single update.

INSERT INTO wh_ledger_name_decisions
  (ledger_name, decision, create_sku_code, source_tab, note)
SELECT v.name, 'CREATE_RETIRED', c.sku_code, v.tab, v.note
  FROM (VALUES
    ('Rose Petals -- Chiffon', 'Chiffon', 'Scarves Inventory',
     'Items tab says Material "Chiffon", Kind "--" — not stated. Mapped to '
     'Chiffon / Unclassified rather than guessing a shape. Five ledger rows, '
     'net 15, preserved.'),
    ('Bella -- Chiffon', 'Chiffon', 'Creating New Item',
     'Items tab: Material "Chiffon", Kind "--". No ledger movement; a '
     'catalogue row that was never used.'),
    ('Pearla -- Chiffon', 'Chiffon', 'Creating New Item',
     'Items tab: Material "Chiffon", Kind "--". No ledger movement.'),
    ('Golden Rose -- Satin', 'Satin', 'Creating New Item',
     'Items tab: Material "Satin", Kind "--". No ledger movement.'),
    ('Bloom -- Satin', 'Satin', 'Creating New Item',
     'Items tab: Material "Satin", Kind "--". No ledger movement.'),
    ('Icy Blossoms -- Satin', 'Satin', 'Creating New Item',
     'Items tab: Material "Satin", Kind "--". No ledger movement.'),
    ('Azalea Package Satin', 'Satin', 'Creating New Item',
     'Items tab: Material "Satin", Kind "Package", and its own item code is '
     '#N/A — the sheet could not code it either. Mapped to Satin / '
     'Unclassified; whether "Package" means packaging rather than stock is '
     'still worth confirming. No ledger movement.')
  ) AS v(name, material, tab, note)
  JOIN cat_materials m ON lower(m.name) = lower(v.material)
  JOIN cat_categories c ON c.material_id = m.id AND c.is_unclassified
 WHERE NOT EXISTS (
   SELECT 1 FROM wh_ledger_name_decisions d
    WHERE lower(d.ledger_name) = lower(v.name));
