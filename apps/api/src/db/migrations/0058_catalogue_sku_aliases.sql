-- 0058_catalogue_sku_aliases.sql
-- One item, many SKUs.
--
-- 0057 gave every SKU its own item row, which was right for an import whose
-- job was to lose nothing. It is wrong as a model: `WGS-100001` and
-- `WLPOS-100001` are the Shopify listing and the event listing of **one
-- scarf**, and a warehouse that holds two items for it counts its stock twice,
-- reorders it twice and shows it twice in every picker.
--
-- So identity moves off the SKU column and onto the item, and the SKUs become
-- what they actually are: the names this product answers to in each channel.
--
--
-- ## The numeric identifies; the prefix does not
--
-- The three digits of the Material+Category code plus the three of the count
-- are the identifier. `WGS`, `WLPOS` and `SPPOS` say which channel issued the
-- label, not which product it is on. An order arriving as `WLPOS-100001` is
-- an order for the item whose canonical SKU is `WGS-100001`.
--
-- **But a shared numeric is evidence, not proof.** In block 400 the same
-- number was issued twice by two channels that were not coordinating:
-- `SPPOS-400001` is a scarf and `WLPOS-400001` is a brooch. So the schema
-- deliberately does *not* make the numeric unique. It records which items
-- share one, and `cat_sku_resolution` marks those numerics ambiguous so that
-- order matching refuses them rather than picking one.
--
-- That asymmetry is the whole design: merging is a decision backed by product
-- evidence, taken once and recorded; matching is a lookup that must never
-- guess.

/* ================================================ the SKUs an item has == */

CREATE TABLE cat_item_skus (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id     uuid NOT NULL REFERENCES cat_items(id),

  -- Verbatim, as exported. Never rewritten, never re-prefixed, never
  -- regenerated. This is the string a label, an invoice or an order carries.
  sku         text NOT NULL UNIQUE,

  -- Derived, for matching. Taken from the end so a prefix containing digits
  -- cannot confuse it.
  sku_digits  text GENERATED ALWAYS AS (substring(sku from '([0-9]+)$')) STORED,
  sku_prefix  text GENERATED ALWAYS AS (regexp_replace(sku, '[0-9]+$', '')) STORED,

  -- Exactly one per item: the SKU the catalogue shows and the labels carry.
  is_canonical boolean NOT NULL DEFAULT false,

  -- Where this string came from, so a disputed row can be looked up in the
  -- file it was read from rather than argued about.
  source_file text,
  source_row  integer,

  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX cat_item_skus_item_idx ON cat_item_skus (item_id);

-- The index order matters: this is the lookup an incoming order does.
CREATE INDEX cat_item_skus_digits_idx ON cat_item_skus (sku_digits);

-- One canonical SKU per item, enforced rather than conventional.
CREATE UNIQUE INDEX cat_item_skus_one_canonical
  ON cat_item_skus (item_id) WHERE is_canonical;

COMMENT ON TABLE cat_item_skus IS
  'Every SKU string an item answers to, across channels. The numeric portion '
  'identifies the item; the prefix says which channel issued the label.';

/* ================================================= merged duplicates ==== */
-- A duplicate is marked, never deleted.
--
-- The import created one item per SKU and some of those turned out to be the
-- same product. The loser of a merge keeps its row, keeps its name and gains
-- a pointer to the item it was folded into — so the decision is visible,
-- auditable and reversible. Deleting it would make "why is there no item for
-- WLPOS-100001" an unanswerable question.

ALTER TABLE cat_items
  ADD COLUMN merged_into uuid REFERENCES cat_items(id),
  ADD COLUMN merge_note  text,
  ADD CONSTRAINT cat_items_not_merged_into_self
    CHECK (merged_into IS NULL OR merged_into <> id);

CREATE INDEX cat_items_merged_idx ON cat_items (merged_into)
  WHERE merged_into IS NOT NULL;

-- A merged item is not a live item. Retiring it is what keeps it out of every
-- picker and every balance without a single query having to know about the
-- merge.
COMMENT ON COLUMN cat_items.merged_into IS
  'Set when this row was found to be a duplicate of another item. The row is '
  'kept so the decision stays auditable; it is retired at the same time.';

/* ============================================== backfill from 0057 ====== */
-- Every item imported before this migration gets its SKU recorded as its
-- canonical one. Nothing is merged here: merging needs product evidence and
-- that is a separate, reviewable step.

INSERT INTO cat_item_skus (item_id, sku, is_canonical)
SELECT id, sku, true FROM cat_items WHERE sku IS NOT NULL;

/* ============================================ resolution for matching === */
-- What an incoming Shopify order line resolves to.
--
-- One row per numeric identifier. `item_id` is filled only when the numeric
-- belongs to exactly one live item; when it belongs to more, `item_id` is null
-- and `ambiguous` is true, and the caller must flag the order for review
-- rather than choose.
--
-- Merged duplicates fold into their canonical here, which is the point: after
-- `WLPOS-100001` is merged into `WGS-100001`'s item, the numeric 100001 has
-- one live owner and matches cleanly. Before the merge it has two and does
-- not. The view needs no knowledge of either case — it counts.

CREATE VIEW cat_sku_resolution AS
WITH live AS (
  SELECT s.sku_digits,
         COALESCE(i.merged_into, i.id) AS item_id
    FROM cat_item_skus s
    JOIN cat_items i ON i.id = s.item_id
   WHERE s.sku_digits IS NOT NULL
)
-- `array_agg` rather than `MIN`, because uuid has no ordering aggregate. The
-- array is only ever read at index 1, and only when it has exactly one entry.
SELECT sku_digits,
       COUNT(DISTINCT item_id)                      AS item_count,
       (COUNT(DISTINCT item_id) > 1)                AS ambiguous,
       CASE WHEN COUNT(DISTINCT item_id) = 1
            THEN (array_agg(DISTINCT item_id))[1] END AS item_id
  FROM live
 GROUP BY sku_digits;

COMMENT ON VIEW cat_sku_resolution IS
  'Numeric identifier to item, for order matching across prefixes. item_id is '
  'null where the numeric is ambiguous; such an order is flagged, never '
  'guessed at.';
