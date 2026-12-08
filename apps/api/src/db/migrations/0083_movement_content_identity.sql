-- 0083_movement_content_identity.sql
-- Giving an imported movement an identity that survives the sheet moving.
--
-- Until now a movement's source identity was (spreadsheet, tab, row number),
-- enforced by a unique index, and re-running an import was safe because a row
-- already taken was skipped. That reasoning holds only while a row number
-- means the same thing twice. It does not.
--
-- The warehouse back-fills historical transactions into the middle of the
-- ledger, which pushes everything below them down. Measured between the two
-- extracts of the Real workbook, over the 5,009 rows dated 1-8 December:
--
--     529  rows at a number the earlier extract never had
--   3,485  rows at the same number with the same content
--     995  rows at the same number with DIFFERENT content
--
-- 902 of those 995 already have a movement posted against that row number. On
-- the old index they would be skipped in silence -- not rejected, not counted,
-- just gone -- because the number is taken by a different movement that has
-- since slid down the sheet. The index that was supposed to prevent duplicates
-- would instead have lost 902 genuine movements.
--
-- So identity moves to the content of the row. The sheet offers no id column,
-- and the row number is the only other candidate, so this is not a preference
-- between two keys: it is the only stable one available.
--
-- Which columns count is the whole question, and getting it wrong fails in
-- both directions -- too narrow and two different movements merge into one and
-- a real movement is lost; too wide and one movement looks like two and stock
-- is counted twice.
--
-- Four columns are deliberately NOT part of identity, because the sheet
-- computes them rather than recording them:
--
--   Ch. Point_ (2)         a running counter. Across the two extracts the
--                          same 42 December movements read 1 -> 2, 2 -> 4,
--                          3 -> 6, 4 -> 8: it doubles as the ledger grows.
--                          Include it and those 42 import a second time.
--   Ch. Point Global (4)   the same, globally.
--   Ch. Po (7)             evaluates to `false` the whole way down.
--   Balance (13)           a formula over every row above it, so it changes
--                          whenever anything is inserted anywhere.
--   Group (15)             derived from the item name.
--
-- What remains is what a person typed, and what makes the movement what it
-- is: when, what, against which order or patch, how much, where, what kind,
-- who entered it, and anything they wrote down.

/* ================================================= one implementation === */
-- A function rather than the expression repeated in the migration and again
-- in the importer. 0063 made the same point about the balance trigger and the
-- rebuild: two implementations of one rule is how they drift, and here a
-- drift means either duplicated stock or lost movements.

CREATE OR REPLACE FUNCTION wh_scarves_content_key(cells jsonb) RETURNS text AS $$
  SELECT concat_ws(
    U&'\0001',
    btrim(COALESCE(cells->>0,  '')),   -- Date, as typed
    btrim(COALESCE(cells->>1,  '')),   -- Item Name
    btrim(COALESCE(cells->>3,  '')),   -- National Order #
    btrim(COALESCE(cells->>5,  '')),   -- Global Order #
    btrim(COALESCE(cells->>6,  '')),   -- Patch Nu.
    btrim(COALESCE(cells->>8,  '')),   -- Stock In
    btrim(COALESCE(cells->>9,  '')),   -- Stock Out
    btrim(COALESCE(cells->>10, '')),   -- Warehouse
    btrim(COALESCE(cells->>11, '')),   -- Location
    btrim(COALESCE(cells->>12, '')),   -- Tr. Kind
    btrim(COALESCE(cells->>14, '')),   -- Data Entry By
    btrim(COALESCE(cells->>16, ''))    -- NOTES
  );
$$ LANGUAGE sql IMMUTABLE;

COMMENT ON FUNCTION wh_scarves_content_key(jsonb) IS
  'The identity of a Scarves Inventory ledger row: the twelve columns a '
  'person fills in. Excludes every column the sheet computes, because those '
  'change when rows are inserted above them and would make an unchanged '
  'movement look new.';

/* ===================================================== the new columns == */
-- The sequence number exists because the ledger genuinely repeats itself. In
-- the December window 15 fingerprints appear exactly twice -- the same item,
-- same day, same order, same quantity, entered twice because two units went
-- out separately. Widening the key does not separate them; they are identical
-- in every column the sheet holds. They are two movements and must stay two,
-- so identity is (content, nth occurrence of that content).

ALTER TABLE wh_movements
  ADD COLUMN source_content_key text,
  ADD COLUMN source_content_seq integer;

COMMENT ON COLUMN wh_movements.source_content_key IS
  'wh_scarves_content_key() of the staged row this movement came from. Null '
  'for movements the application posted, which need no source identity.';
COMMENT ON COLUMN wh_movements.source_content_seq IS
  'Which occurrence of an identical row this is, 1-based. The ledger does '
  'legitimately repeat a row, and those repeats are separate movements.';

/* ========================================================== backfilling = */
-- Every movement in the table came from one import run, and that run's staged
-- rows are still present, so the key can be computed from the row the
-- movement was actually built from rather than reconstructed from the
-- movement itself -- which would be lossy, because the item name was resolved
-- to an id and the raw text is no longer there.

UPDATE wh_movements m
   SET source_content_key = k.key,
       source_content_seq = k.seq
  FROM (
    SELECT m2.id,
           wh_scarves_content_key(r.cells) AS key,
           row_number() OVER (
             PARTITION BY m2.source_spreadsheet_id, m2.source_tab,
                          wh_scarves_content_key(r.cells)
             ORDER BY m2.source_row, m2.id) AS seq
      FROM wh_movements m2
      JOIN wh_import_rows r
        ON r.run_id = m2.import_run_id
       AND r.tab = m2.source_tab
       AND r.source_row = m2.source_row
     WHERE m2.source_tab = 'Scarves Inventory'
  ) k
 WHERE m.id = k.id;

/* ============================================== replacing the old index = */
-- The row number stays on the movement: it is how somebody looking at a
-- figure finds the line in the workbook that produced it, and that is worth
-- keeping even though the number drifts. What goes is the claim that it is
-- unique, because that claim is what silently dropped movements.

DROP INDEX wh_movements_source_idx;

CREATE INDEX wh_movements_source_row_idx
  ON wh_movements (source_spreadsheet_id, source_tab, source_row)
  WHERE source_row IS NOT NULL;

COMMENT ON INDEX wh_movements_source_row_idx IS
  'Traceability only -- deliberately NOT unique. A row number identifies a '
  'line in the workbook today, not a movement; rows inserted above shift it.';

CREATE UNIQUE INDEX wh_movements_content_idx
  ON wh_movements (source_spreadsheet_id, source_tab,
                   source_content_key, source_content_seq)
  WHERE source_content_key IS NOT NULL;

COMMENT ON INDEX wh_movements_content_idx IS
  'What makes re-importing safe: the same ledger row cannot be posted twice, '
  'however far it has moved in the sheet, while genuinely repeated rows stay '
  'separate through the sequence number.';

/* ------------------------------ and the tabs that have no fingerprint -- */
-- The old index covered every tab. The new one covers only rows that have a
-- content key, which today means `Scarves Inventory` and nothing else -- so
-- dropping the old one without this would leave every other tab's movements
-- with no duplicate protection in the database at all, resting entirely on
-- the importer remembering what it had already written.
--
-- That is a worse guarantee than the one being replaced, and it would be
-- invisible: a second import of such a tab would simply double its
-- movements. So the old rule is kept for exactly the rows the new one does
-- not reach. The two indexes are complementary by construction -- their
-- predicates are each other's negation -- and between them every movement
-- that came from a sheet is covered by one or the other.

CREATE UNIQUE INDEX wh_movements_source_row_unique_idx
  ON wh_movements (source_spreadsheet_id, source_tab, source_row)
  WHERE source_content_key IS NULL AND source_row IS NOT NULL;

COMMENT ON INDEX wh_movements_source_row_unique_idx IS
  'The old row-number identity, kept for the tabs that have no content '
  'fingerprint. Unsound for a tab that is edited in place, which is why '
  'Scarves Inventory is excluded -- but far better than nothing for tabs '
  'that are only ever appended to.';
