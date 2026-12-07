-- 0068_catalogue_item_names.sql
-- One item, many names.
--
-- `cat_item_skus` already says an item answers to several SKU strings across
-- channels. This says the same thing about its *names*, and for the same
-- reason: the migration reads three populations that each spell a product
-- their own way.
--
--     reference file   `Black Bamboo Inner Cap`     WGS-220003
--     Items tab        `Black  Innercap Bamboo`     17AD10
--     Items tab        `Black  Innercap --`         17AD08
--     ledger           `Black Innercap --`          685 movements
--
-- Four strings, one product. Before this migration there were exactly two
-- places to put a name — `cat_items.name` and `cat_items.legacy_item_name` —
-- and both are single-valued and uniquely indexed. A third name had nowhere
-- to go, so the Items-tab mapper tried to `UPDATE legacy_item_name`, which
-- could only ever do one of two things: nothing at all (its `IS NULL` guard
-- excludes every one of the items, all of which have the column set), or
-- overwrite the ledger's join key. Neither is a mapping.
--
--
-- ## What this does NOT change
--
-- **`legacy_item_name` keeps its column, its unique index and its meaning.**
-- It is the ledger's join key -- 0057 calls it a migration attribute, not
-- identity -- and `backfill-ledger`, `item-name-mapping` and `transform-qc`
-- all join through it. Nothing here writes to it, drops its index, or widens
-- what it is allowed to hold. Historical ledger joins resolve exactly as they
-- did before this file ran.
--
-- This table is additive: a second place to look, consulted by the Items-tab
-- mapper and by search. Every row that resolved yesterday resolves today.
--
--
-- ## One name may never mean two items
--
-- The unique index is the whole safety property. Two products that answer to
-- the same string cannot both be found by it, and a migration that let them
-- would post a movement against whichever row it happened to read first.
--
-- It is partial on live items, because a merged duplicate keeps its name (it
-- is kept precisely so "why is there no item for X" stays answerable) and
-- that name legitimately collides with the name of the item it merged into.
-- A merged row's names are folded onto its canonical owner by the backfill
-- below, not stored twice.

/* ============================================== the names an item has == */

CREATE TABLE cat_item_names (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id   uuid NOT NULL REFERENCES cat_items(id),

  -- Verbatim, as the source spells it: the double space in
  -- `Black  Innercap --` is kept, because it is how that cell reads and a row
  -- that cannot be found again in its own spreadsheet is not evidence.
  name      text NOT NULL,

  -- What a lookup compares. The same normalisation `cat_items_name_idx` uses,
  -- so a name matches here exactly when it would match there.
  name_key  text GENERATED ALWAYS AS
              (lower(btrim(regexp_replace(name, '\s+', ' ', 'g')))) STORED,

  -- Which population this spelling came from, so a disputed alias can be
  -- looked up in the file or tab it was read from rather than argued about.
  --   canonical  the item's own `cat_items.name`
  --   ledger     `legacy_item_name`, the transactions tab's spelling
  --   items_tab  the `Creating New Item` tab
  --   reference  an approved SKU reference file
  source    text NOT NULL,

  source_row integer,

  -- Why this string was attached to this item, for anything a classifier
  -- would not confirm on its own.
  note      text,

  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT cat_item_names_source_known
    CHECK (source IN ('canonical', 'ledger', 'items_tab', 'reference'))
);

CREATE INDEX cat_item_names_item_idx ON cat_item_names (item_id);

-- The safety property: one name, one item.
CREATE UNIQUE INDEX cat_item_names_key_idx ON cat_item_names (name_key);

COMMENT ON TABLE cat_item_names IS
  'Every name an item answers to, across the reference files, the Items tab '
  'and the ledger. Additive to cat_items.legacy_item_name, which keeps its '
  'meaning as the ledger join key and is never written from here.';

/* ================================================== backfill ============ */
-- Every name the catalogue already holds, recorded here so a lookup needs
-- one table rather than three. Names are folded onto the canonical item, so
-- a merged duplicate contributes its spelling without contributing a row.
--
-- `DISTINCT ON (name_key)` because the two columns usually agree: for all of
-- the items imported so far `legacy_item_name` was set to `name`. Where they
-- differ both are kept; where they do not, the canonical spelling wins.

INSERT INTO cat_item_names (item_id, name, source)
SELECT DISTINCT ON (lower(btrim(regexp_replace(n.name, '\s+', ' ', 'g'))))
       n.item_id, n.name, n.source
  FROM (
    SELECT COALESCE(i.merged_into, i.id) AS item_id, i.name, 'canonical' AS source, 1 AS rank
      FROM cat_items i
     WHERE i.name IS NOT NULL AND btrim(i.name) <> ''
    UNION ALL
    SELECT COALESCE(i.merged_into, i.id), i.legacy_item_name, 'ledger', 2
      FROM cat_items i
     WHERE i.legacy_item_name IS NOT NULL AND btrim(i.legacy_item_name) <> ''
  ) n
 ORDER BY lower(btrim(regexp_replace(n.name, '\s+', ' ', 'g'))), n.rank;
