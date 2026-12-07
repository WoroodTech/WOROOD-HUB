-- 0073_apparel_classification.sql
-- APPAREL: a material for a product line the SKU exports have never heard of.
--
-- 114 names in the Real workbook's ledger resolve to no catalogue item, and
-- every one of them is clothing: leather balloon pants, volume icon jackets,
-- knit pullovers, contrast shirts, peplum jackets, sculpted coats, tweed
-- coordinated tops -- sized S, M, L, XL, S/M, M/L, L/XL. Zero exceptions, and
-- the partial matches the mapper found were all false positives off a shared
-- colour word ("Black Leather Balloon Pants M" against "Black Bamboo Scarf
-- Set").
--
--
-- ## This is not history. It is a line that started five weeks ago.
--
--     first movement   1 Nov 2026        last movement   7 Dec 2026
--     1,554 rows       3,741 in, 2,649 out, 1,092 units on hand
--     across WH-01, WH-02, WH-04 and WH-08
--     kinds: Transfer 858, NEW ORDER 217, Receiving 183, Quality Check 161,
--            Return 112, Cancelled 15, Defect 6
--
-- That matters for one reason above all others: `CREATE_RETIRED`, the
-- disposition used for every other unmatched name in this migration series,
-- would have been exactly wrong here. A retired item is hidden from every
-- picker, and 1,092 units of live stock would have become unreceivable and
-- unissuable the day reads moved to PostgreSQL. These items are created
-- **active**.
--
--
-- ## Why no SKU is generated
--
-- Every other created item takes a freshly allocated SKU from its pair's
-- counter. These do not, and the instruction is explicit: do not generate
-- fake SKUs or invent product identities, keep the classification flexible so
-- proper SKUs can be assigned later.
--
-- An allocated SKU would not stay internal. It would be printed, scanned,
-- quoted on an order and eventually reconciled against Shopify, where it
-- means nothing -- and by then the number would be on labels. `cat_items.sku`
-- is nullable, and 0057 says why in as many words: "an item may exist before
-- it has one". That is this case.
--
-- So a fourth decision joins the three: the item is created, under a real
-- material and category, carrying its ledger name, with `sku` null and no row
-- in `cat_item_skus`. When the apparel SKUs exist, assigning them is an
-- update, not a merge.

/* ======================================== the material and its category = */
-- Apparel takes the next material code, as Chiffon and Satin did in 0061.
INSERT INTO cat_materials (code, name)
SELECT COALESCE(MAX(code), 0) + 1, 'Apparel' FROM cat_materials
 WHERE NOT EXISTS (SELECT 1 FROM cat_materials WHERE lower(name) = 'apparel');

-- Unclassified under it, by the same rule 0062 used: the category is the one
-- that says "the shape is not known", and for apparel it genuinely is not --
-- the ledger name carries the garment and the size, and nothing in the
-- business's own classification splits jackets from pullovers yet.
--
-- The code comes from the allocator's rule written as SQL, not as a literal,
-- so this cannot disagree with `materials.service.ts` about how a code is
-- chosen and cannot take a code something else already holds.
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
 WHERE lower(m.name) = 'apparel'
   AND NOT EXISTS (
     SELECT 1 FROM cat_categories c
      WHERE c.material_id = m.id AND c.is_unclassified);

-- A counter, so the pair can issue SKUs the day somebody decides what they
-- should be. Nothing uses it today; every item below is created without one.
INSERT INTO cat_sku_counters (sku_code, next_value)
SELECT c.sku_code, 1
  FROM cat_categories c
  JOIN cat_materials m ON m.id = c.material_id
 WHERE lower(m.name) = 'apparel' AND c.is_unclassified
   AND NOT EXISTS (
     SELECT 1 FROM cat_sku_counters s WHERE s.sku_code = c.sku_code);

/* ============================================== the fourth disposition == */
-- `CREATE_UNSKUED` -- create the item, under this Material + Category, and
-- allocate no SKU.
--
-- It carries `create_sku_code` for the same reason `CREATE_RETIRED` does: an
-- item cannot exist without a category, and the category's code is how a
-- decision names one in a form that applies in every database. It is the
-- pair's identifier here, not a SKU to be issued.

ALTER TABLE wh_ledger_name_decisions
  DROP CONSTRAINT wh_ledger_name_decisions_decision_check;
ALTER TABLE wh_ledger_name_decisions
  ADD CONSTRAINT wh_ledger_name_decisions_decision_check CHECK (
    decision IN ('MATCH', 'CREATE_RETIRED', 'CREATE_UNSKUED', 'EXCLUDE'));

ALTER TABLE wh_ledger_name_decisions
  DROP CONSTRAINT wh_ledger_name_decisions_shape;
ALTER TABLE wh_ledger_name_decisions
  ADD CONSTRAINT wh_ledger_name_decisions_shape CHECK (
    (decision = 'MATCH'          AND sku IS NOT NULL AND create_sku_code IS NULL)
 OR (decision = 'CREATE_RETIRED' AND sku IS NULL AND create_sku_code IS NOT NULL)
 OR (decision = 'CREATE_UNSKUED' AND sku IS NULL AND create_sku_code IS NOT NULL)
 OR (decision = 'EXCLUDE'        AND sku IS NULL AND create_sku_code IS NULL));

COMMENT ON COLUMN wh_ledger_name_decisions.create_sku_code IS
  'CREATE_RETIRED and CREATE_UNSKUED: the Material + Category the new item '
  'belongs to, named by the pair''s code. CREATE_RETIRED allocates a SKU '
  'under it; CREATE_UNSKUED deliberately does not.';

/* ===================================================== the 114 names ==== */
-- Each with the number of ledger rows it carries, so the size of what a later
-- change to one of these decisions would move is on the page.

INSERT INTO wh_ledger_name_decisions
  (ledger_name, decision, create_sku_code, source_tab, note)
SELECT v.name, 'CREATE_UNSKUED', c.sku_code, 'Scarves Inventory',
       'Apparel line, live since 1 Nov 2026. No SKU exists for it in any of '
       'the three exports and none is invented here: created active under '
       'Apparel / Unclassified with the ledger name preserved, sku null. '
       || v.rows || ' ledger rows.'
  FROM (VALUES
    ('Beige Cowhide Contrast Peplum Jacket L', 14),
    ('Beige Cowhide Contrast Peplum Jacket M', 16),
    ('Beige Cowhide Contrast Peplum Jacket S', 5),
    ('Beige Cowhide Contrast Peplum Jacket XL', 11),
    ('Beige Leather Contrast Peplum Jacket L', 16),
    ('Beige Leather Contrast Peplum Jacket M', 15),
    ('Beige Leather Contrast Peplum Jacket S', 12),
    ('Beige Leather Contrast Peplum Jacket XL', 7),
    ('Beige Sculpted Coat L/XL', 8),
    ('Beige Sculpted Coat M/L', 5),
    ('Beige Sculpted Coat S/M', 10),
    ('Black Contrast Shirt L/XL', 17),
    ('Black Contrast Shirt M/L', 17),
    ('Black Contrast Shirt S/M', 12),
    ('Black Cowhide Contrast Peplum Jacket L', 9),
    ('Black Cowhide Contrast Peplum Jacket M', 24),
    ('Black Cowhide Contrast Peplum Jacket S', 13),
    ('Black Cowhide Contrast Peplum Jacket XL', 16),
    ('Black Leather Balloon Pants L', 21),
    ('Black Leather Balloon Pants M', 37),
    ('Black Leather Balloon Pants S', 19),
    ('Black Leather Balloon Pants XL', 33),
    ('Black Leather Contrast Peplum Jacket L', 13),
    ('Black Leather Contrast Peplum Jacket M', 16),
    ('Black Leather Contrast Peplum Jacket S', 13),
    ('Black Leather Contrast Peplum Jacket XL', 7),
    ('Black Reversible Wool Jacket L/XL', 18),
    ('Black Reversible Wool Jacket S/M', 11),
    ('Black Sculpted Coat L/XL', 8),
    ('Black Sculpted Coat S/M', 15),
    ('Black Signature Striped Leather Jacket L/XL', 8),
    ('Black Signature Striped Leather Jacket M/L', 12),
    ('Black Signature Striped Leather Jacket S/M', 5),
    ('Black Statement High-Collar Leather Jacket L/XL', 7),
    ('Black Statement High-Collar Leather Jacket M/L', 13),
    ('Black Statement High-Collar Leather Jacket S/M', 6),
    ('Black Volume Icon Jacket L/XL', 18),
    ('Black Volume Icon Jacket M/L', 9),
    ('Black Volume Icon Jacket S/M', 25),
    ('Brown × Navy Contrast Shirt L/XL', 35),
    ('Brown × Navy Contrast Shirt M/L', 24),
    ('Brown × Navy Contrast Shirt S/M', 21),
    ('Brown Cowhide Pocket Pullover L/XL', 5),
    ('Brown Cowhide Pocket Pullover M/L', 4),
    ('Brown Cowhide Pocket Pullover S/M', 4),
    ('Brown Leather Balloon Pants L', 44),
    ('Brown Leather Balloon Pants M', 31),
    ('Brown Leather Balloon Pants S', 20),
    ('Brown Leather Balloon Pants XL', 49),
    ('Brown Reversible Wool Jacket L/XL', 18),
    ('Brown Reversible Wool Jacket S/M', 20),
    ('Brown Signature Striped Leather Jacket L/XL', 10),
    ('Brown Signature Striped Leather Jacket M/L', 9),
    ('Brown Signature Striped Leather Jacket S/M', 11),
    ('Brown Statement High-Collar Leather Jacket L/XL', 9),
    ('Brown Statement High-Collar Leather Jacket M/L', 10),
    ('Brown Statement High-Collar Leather Jacket S/M', 5),
    ('Burgundy Knit Pullover L', 14),
    ('Burgundy Knit Pullover M', 11),
    ('Burgundy Knit Pullover S', 16),
    ('Burgundy Knit Pullover XL', 17),
    ('Burgundy Statement High-Collar Leather Jacket L/XL', 14),
    ('Burgundy Statement High-Collar Leather Jacket M/L', 14),
    ('Burgundy Statement High-Collar Leather Jacket S/M', 14),
    ('Burgundy Volume Icon Jacket L/XL', 40),
    ('Burgundy Volume Icon Jacket M/L', 6),
    ('Burgundy Volume Icon Jacket S/M', 18),
    ('Café & Brown Two-Tone Tweed Coordinated Pants L', 13),
    ('Café & Brown Two-Tone Tweed Coordinated Pants M', 18),
    ('Café & Brown Two-Tone Tweed Coordinated Pants S', 14),
    ('Café & Brown Two-Tone Tweed Coordinated Pants XL', 14),
    ('Café & Brown Two-Tone Tweed Coordinated Top L/XL', 15),
    ('Café & Brown Two-Tone Tweed Coordinated Top S/M', 20),
    ('Cafe Statement Pocket Pullover L/XL', 4),
    ('Cafe Statement Pocket Pullover M/L', 5),
    ('Cafe Statement Pocket Pullover S/M', 5),
    ('Dark Blue Signature Denim Pants 36', 9),
    ('Dark Blue Signature Denim Pants 38', 7),
    ('Dark Blue Signature Denim Pants 46', 17),
    ('Grey & Black Two-Tone Tweed Coordinated Pants L', 15),
    ('Grey & Black Two-Tone Tweed Coordinated Pants M', 14),
    ('Grey & Black Two-Tone Tweed Coordinated Pants S', 13),
    ('Grey & Black Two-Tone Tweed Coordinated Pants XL', 10),
    ('Grey & Black Two-Tone Tweed Coordinated Top L/XL', 12),
    ('Grey & Black Two-Tone Tweed Coordinated Top S/M', 16),
    ('Navy Defined Waist Top L', 3),
    ('Navy Defined Waist Top M', 3),
    ('Navy Defined Waist Top S', 3),
    ('Navy Defined Waist Top XL', 7),
    ('Navy Leather Contrast Peplum Jacket L', 16),
    ('Navy Leather Contrast Peplum Jacket M', 12),
    ('Navy Leather Contrast Peplum Jacket S', 13),
    ('Navy Leather Contrast Peplum Jacket XL', 7),
    ('Ochre Statement Pocket Pullover L/XL', 4),
    ('Ochre Statement Pocket Pullover M/L', 4),
    ('Ochre Statement Pocket Pullover S/M', 4),
    ('Off-white Defined Waist Top L', 3),
    ('Off-white Defined Waist Top M', 3),
    ('Off-white Defined Waist Top S', 3),
    ('Off-white Defined Waist Top XL', 3),
    ('Off-white Knit Pullover L', 24),
    ('Off-white Knit Pullover M', 13),
    ('Off-white Knit Pullover S', 11),
    ('Off-white Knit Pullover XL', 15),
    ('Sage Knit Pullover L', 10),
    ('Sage Knit Pullover M', 10),
    ('Sage Knit Pullover S', 7),
    ('Sage Knit Pullover XL', 11),
    ('White × Brown Contrast Shirt L/XL', 18),
    ('White × Brown Contrast Shirt M/L', 24),
    ('White × Brown Contrast Shirt S/M', 16),
    ('White × Light Beige Contrast Shirt L/XL', 18),
    ('White × Light Beige Contrast Shirt M/L', 18),
    ('White × Light Beige Contrast Shirt S/M', 16)
  ) AS v(name, rows)
  CROSS JOIN LATERAL (
    SELECT c.sku_code FROM cat_categories c
      JOIN cat_materials m ON m.id = c.material_id
     WHERE lower(m.name) = 'apparel' AND c.is_unclassified) c
 WHERE NOT EXISTS (
   SELECT 1 FROM wh_ledger_name_decisions d
    WHERE lower(d.ledger_name) = lower(v.name));
