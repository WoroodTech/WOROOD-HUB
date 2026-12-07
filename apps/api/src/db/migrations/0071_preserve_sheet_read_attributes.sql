-- 0071 — keep the attributes the Sheet's read path returns.
--
-- Step 2b left twelve clauses that PostgreSQL could not answer the way the
-- Sheets reader answers them, and recommended accepting most of them: drop
-- the colour dropdown, delete `GET /warehouse/coding`, let `kind` become the
-- category name. That recommendation was not taken. The instruction is to
-- preserve the existing response contracts and discard nothing, so this
-- migration adds the places the missing information goes.
--
-- Nothing here is invented. Every column below is filled from a tab the
-- extractor already stages, and the counts were measured against the full
-- Test Sheet before the columns were designed:
--
--     Creating New Item   203 rows, 203 with Color, 203 with Products Kind,
--                         203 with Group, 202 with an Item Code
--     Keys                161 colour codes, 14 kind codes, 13 material codes
--     Scarves Inventory   164 rows that move no stock, 121 of them Cancelled
--
-- So the information exists for every item. What was missing was somewhere
-- to put it.
--
-- None of this makes the catalogue tier model colour. `cat_items` still has
-- one material and one category, and the SKU still comes from the allocator.
-- These columns are what the Sheet typed, kept so that a screen reading the
-- old shape keeps working and so that nothing a person entered is lost on the
-- way across. They are migration attributes, like `legacy_item_code` beside
-- them, and they are nullable because an item created after cutover has no
-- Sheet row to have come from.

/* ============================================ the item's typed attributes */

-- The three columns a person actually filled in on `Creating New Item`, plus
-- the Group the sheet computed from two of them.
--
-- `sheet_group` is stored rather than recomposed. The sheet computes it as
-- `=C&" "&D` -- kind, space, material -- and recomposing it here would be
-- right until somebody had hand-edited one, at which point it would be
-- silently wrong and there would be no way to tell. Storing the cell means
-- the answer is the answer.
ALTER TABLE cat_items ADD COLUMN sheet_color text;
ALTER TABLE cat_items ADD COLUMN sheet_kind  text;
ALTER TABLE cat_items ADD COLUMN sheet_group text;

COMMENT ON COLUMN cat_items.sheet_color IS
  'The Color cell from `Creating New Item`, verbatim. The catalogue tier does '
  'not model colour; this is kept so items().color keeps answering and so the '
  'create-item colour list is not emptied at cutover.';
COMMENT ON COLUMN cat_items.sheet_kind IS
  'The Products Kind cell, verbatim -- `Square`, not the category name '
  '`Square Silk Scarf`. Related to the category, not equal to it.';
COMMENT ON COLUMN cat_items.sheet_group IS
  'The Group cell the sheet computed, verbatim. Stored rather than recomposed '
  'so a hand-edited one is not silently replaced.';

/* ==================================================== the coding tables == */

-- The `Keys` tab, as three name -> code maps.
--
-- `codingTables()` refused rather than return an empty colour map, because an
-- empty map tells the create-item screen that every colour is new -- the
-- difference between adding an item and extending the coding scheme, which is
-- exactly what the screen exists to show. Refusing was the right answer while
-- there was nothing to answer with. This table is the something.
--
-- Deliberately not folded into `cat_materials.code` and `cat_categories.code`.
-- Those are the catalogue's own codes and they are a different scheme: a
-- material's catalogue code is a single digit, its Keys code is three. Writing
-- one into the other would make two schemes look like one and break the nine-
-- digit item code the moment anybody relied on it.
--
-- One row per name per table, so a name cannot hold two codes. A code may
-- legitimately repeat across tables -- `01` is a colour and a kind and a
-- material -- so the key is (table, name) and not the code.
CREATE TABLE cat_coding_keys (
  coding_table text NOT NULL
    CHECK (coding_table IN ('color', 'kind', 'material')),
  name         text NOT NULL,
  code         text NOT NULL,

  -- Where it came from, on the same terms as every other imported row.
  source_spreadsheet_id text,
  source_row            integer,
  imported_at           timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (coding_table, name),

  -- A blank name or a blank code is not a coding entry. The sheet's reader
  -- skips those rows; so does this table, one layer lower down.
  CONSTRAINT cat_coding_keys_not_blank
    CHECK (btrim(name) <> '' AND btrim(code) <> '')
);

COMMENT ON TABLE cat_coding_keys IS
  'The Keys tab: the three name -> code maps an item code was built from. '
  'Read by codingTables(). Not the catalogue''s own material and category '
  'codes, which are a different and shorter scheme.';

CREATE INDEX cat_coding_keys_code_idx ON cat_coding_keys (coding_table, code);

/* ================================================ rows that move nothing = */

-- A movement that moves nothing is not a movement -- and the ledger has 164
-- of them anyway.
--
-- 121 are `Cancelled`, and every one of those names an item. They are the
-- record that an order was raised and then cancelled. They change no balance,
-- they never could, and the original constraint was right to say so. But
-- refusing them meant the item's movement history lost 121 entries that a
-- person had typed, and the instruction is that nothing a person entered is
-- dropped on the way across.
--
-- So the rule is narrowed rather than removed. History may contain a row that
-- moves nothing; the application may not write one. `source_row IS NOT NULL`
-- is precisely the distinction -- it is set for every imported row and left
-- null by every application write (0063). A posting that moves nothing is
-- still refused at the point where someone could make that mistake.
--
-- Balances are unaffected in the strict sense: the projection sums qty_in and
-- qty_out, and these contribute zero to both. `wh_rebuild_balances()` gives
-- the same answer before and after.
ALTER TABLE wh_movements DROP CONSTRAINT wh_movements_moves_something;
ALTER TABLE wh_movements ADD CONSTRAINT wh_movements_moves_something CHECK (
  qty_in > 0 OR qty_out > 0
  -- An imported row is a record of what the Sheet held, including the rows
  -- that recorded an intention rather than a movement.
  OR source_row IS NOT NULL);

/* ================================================= the date, as it came == */

-- `business_date` is a date, and the Sheet's cell is not always one.
--
-- The sheet returns the raw cell: a serial number where somebody picked a
-- date, a string where somebody typed `Jan 2023`. Parsing is the right thing
-- to do and the parsed value is what every query should use -- but where the
-- cell did not parse, the parsed value is null and the only information left
-- is the text. Keeping the cell means the reader can answer with the date
-- when there is one and the original text when there is not, and a date that
-- turns out to have been misread can be checked against what it was read from
-- rather than against the Sheet.
ALTER TABLE wh_movements ADD COLUMN source_date_raw text;

COMMENT ON COLUMN wh_movements.source_date_raw IS
  'The date cell exactly as the Sheet held it, before parsing. Null for '
  'application-written movements, which never had one. Read when '
  'business_date is null, so a hand-typed date is shown rather than lost.';
