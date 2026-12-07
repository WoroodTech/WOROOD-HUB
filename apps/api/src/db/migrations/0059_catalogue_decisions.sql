-- 0059_catalogue_decisions.sql
-- Where a person's decision outranks the classifier's.
--
-- `identity.ts` compares two product names and says CONFIRMED_DUPLICATE,
-- DIFFERENT_PRODUCTS or NEEDS_REVIEW. It is deliberately conservative, so it
-- produces a residue it cannot settle — and the answer to that residue is a
-- person looking at the products, not a looser rule.
--
-- The temptation is to loosen the rule until the residue disappears. That
-- would be the wrong fix twice over: it would silently change every other
-- verdict the rule has already given, and it would lose the fact that these
-- particular three were decided by somebody who knows the products rather
-- than inferred from their spelling. So the decision is recorded as data, the
-- classifier is left exactly as it is, and the evidence trail says which of
-- the two produced each merge.

/* ======================================== excluded from the catalogue === */
-- Not retired, and not deleted. A third thing.
--
-- `retired_at` means "this was a product and is not sold any more" — its
-- history still belongs to the warehouse. These records are different: they
-- are rows in a source file that were never meant to become warehouse items
-- at all. The event system issued `SPPOS-400xxx` numbers to scarves that
-- already have their own SKUs in blocks 100-330, so importing them would put
-- the same scarf in the catalogue twice under an Accessories code.
--
-- The rows are kept, with their SKU strings and source references, because
-- "why is there no item for SPPOS-400007" has to have an answer. They are
-- simply not part of the canonical set and take no part in matching.

ALTER TABLE cat_items
  ADD COLUMN excluded_at timestamptz,
  ADD COLUMN exclusion_reason text;

CREATE INDEX cat_items_excluded_idx ON cat_items (excluded_at)
  WHERE excluded_at IS NOT NULL;

COMMENT ON COLUMN cat_items.excluded_at IS
  'Set when a source record was never meant to be a warehouse item. The row '
  'and its SKUs are kept for audit; it is not part of the canonical set and '
  'does not participate in order matching.';

-- Apply it to anything already imported. An empty database updates no rows,
-- which is what should happen.
UPDATE cat_items
   SET excluded_at = now(),
       exclusion_reason =
         'Code 400 is Accessories. SPPOS-400xxx numbers were issued by the '
         || 'event system to scarves that already hold their own SKUs in '
         || 'blocks 100-330, so these are duplicate listings rather than '
         || 'accessories. Excluded by decision, kept for audit.'
 WHERE sku LIKE 'SPPOS-400%'
   AND excluded_at IS NULL;

/* ============================================= decided identity cases === */
-- A numeric whose verdict a person has settled.
--
-- Keyed on the numeric rather than on a pair of SKUs, because that is the
-- unit the question is asked about: "does 110003 mean one product or two".

CREATE TABLE cat_identity_decisions (
  sku_digits  text PRIMARY KEY,

  -- The same vocabulary the classifier uses, so a decision and an inference
  -- are directly comparable and the report can say which it was.
  verdict     text NOT NULL CHECK (
                verdict IN ('CONFIRMED_DUPLICATE', 'DIFFERENT_PRODUCTS')),

  -- Why. Written for somebody reading this in a year, not for a log.
  note        text NOT NULL,

  decided_by  uuid REFERENCES core_users(id),
  decided_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE cat_identity_decisions IS
  'Verdicts settled by a person. Read by the reconciler in place of its own '
  'comparison; the classifier is never loosened to accommodate one.';

-- The three the classifier could not settle, now settled.
--
-- In each the design names overlap and then one carries a word the other does
-- not — which is exactly the shape the classifier is built to refuse, because
-- "Caribbean Green" against "Caribbean Blue" would look the same to it. These
-- three are the same product under a shop name and an event name.
INSERT INTO cat_identity_decisions (sku_digits, verdict, note) VALUES
  ('100033', 'CONFIRMED_DUPLICATE',
   'Pastel Modal and Pastel Queen are the same product; the event listing '
   'drops "Queen". Confirmed on review.'),
  ('110003', 'CONFIRMED_DUPLICATE',
   'Caribbean Green and Caribbean Cotton are the same product; one names the '
   'colour, the other the fabric. Confirmed on review.'),
  ('110004', 'CONFIRMED_DUPLICATE',
   'Chocolate Cocoa and Chocolate Cotton are the same product; one names the '
   'shade, the other the fabric. Confirmed on review.');

/* ========================================= what a ledger kind means ===== */
-- The ledger writes colour + kind + material: "Black Plain Bamboo".
--
-- Most of those kinds are learned by counting the names that resolve on their
-- own — `cotton printed` turned out to mean Modal / Printed Modal in 55 of 55
-- cases — and nothing needs recording for those. This table is for the kind
-- that cannot be learned, because none of its names ever resolved alone.
--
-- `plain bamboo` is that case. Every design under it exists as a Scarf, a
-- Scarf Set and an Innercap, so "Black Plain Bamboo" confirms against all
-- three on the design name and the ledger's own words settle nothing.

CREATE TABLE wh_ledger_kind_rules (
  -- The kind words, lower case and sorted, as the mapper derives them from
  -- the ledger name. Sorted so that "Plain Bamboo" and "Bamboo Plain" are one
  -- key rather than two.
  kind_key    text PRIMARY KEY,
  sku_code    text NOT NULL REFERENCES cat_categories(sku_code),
  note        text NOT NULL,
  decided_by  uuid REFERENCES core_users(id),
  decided_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE wh_ledger_kind_rules IS
  'What a ledger kind means, where it could not be learned from the names '
  'that resolved unaided. Consulted before the learned rules.';

INSERT INTO wh_ledger_kind_rules (kind_key, sku_code, note) VALUES
  ('bamboo plain', '210',
   'The standalone Bamboo Scarf, not the Scarf Set and not the Innercap. '
   'Scarf Set products carry the word "Set" in their names, so a Plain Bamboo '
   'name without it is the scarf. The ledger names inner caps separately as '
   '"Innercap Bamboo".');

/* ================================== resolution ignores excluded rows === */
-- Rebuilt so an excluded record cannot make a numeric look contested.
--
-- This is the point of the exclusion: before it, 400001 belonged to both
-- "Alaria - THE LUCKY FIND" and "Premium Brooch" and every order quoting it
-- had to be flagged. With the event listings out, the brooch owns its number
-- outright and the order matches.

CREATE OR REPLACE VIEW cat_sku_resolution AS
WITH live AS (
  SELECT s.sku_digits,
         COALESCE(i.merged_into, i.id) AS item_id
    FROM cat_item_skus s
    JOIN cat_items i ON i.id = s.item_id
   WHERE s.sku_digits IS NOT NULL
     AND i.excluded_at IS NULL
)
SELECT sku_digits,
       COUNT(DISTINCT item_id)                        AS item_count,
       (COUNT(DISTINCT item_id) > 1)                  AS ambiguous,
       CASE WHEN COUNT(DISTINCT item_id) = 1
            THEN (array_agg(DISTINCT item_id))[1] END AS item_id
  FROM live
 GROUP BY sku_digits;
