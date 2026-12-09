-- 0086_operation_note.sql
-- One note per posting, kept where the posting is.
--
-- A Receiving is one operation that becomes several movements -- one row per
-- item. The note a person writes when receiving ("short delivery, supplier to
-- complete", "replacement for the torn batch") describes the delivery, not
-- any one item in it, so it is written once and read by every movement the
-- operation produced.
--
-- `wh_movements.notes` is NOT where this goes. That column is ledger column Q
-- from the original workbook: free text typed against an individual
-- historical row, with 35,520 rows of it already imported. Copying one
-- operation note into every row it produced would duplicate the string, make
-- a correction mean an UPDATE over n rows, and blur the per-row annotation
-- that the import brought with it. `wh_movements.operation_id` already points
-- here (0063); this column is the thing it points at.
--
-- Null, not '', when there is no note: a posting with nothing to say has no
-- note rather than an empty one.

ALTER TABLE wh_operations ADD COLUMN note text;

COMMENT ON COLUMN wh_operations.note IS
  'The optional note for the whole posting, entered once however many items '
  'it moves. Every movement with this operation_id reads it. Distinct from '
  'wh_movements.notes, which is the per-row annotation imported from ledger '
  'column Q.';
