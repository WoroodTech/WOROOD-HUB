-- 0074_source_quantity_raw.sql
-- The quantity cells as the Sheet held them, where the import had to read
-- them as something other than what they say.
--
-- `wh_movements_qty_sign` requires both quantities to be at or above zero,
-- and it is right to: a movement moves stock one way, and a negative is not a
-- direction. The Real workbook has exactly one row that breaks it, out of
-- 48,549.
--
--
-- ## Row 15947, and what the Sheet itself does with it
--
--     Scarves Inventory, 11 Sep 2026, Fairy Garden Printed Cotton,
--     Stock Out = -6, WH-04, location B, Tr. Kind "Transfer"
--
-- It sits in a block of seventeen rows -- 15940 to 15956 -- every one of them
-- a Transfer out of WH-04 / B on the same day, every other one positive. One
-- person, one operation, one row typed with a minus.
--
-- What it meant is not recoverable from the row. What it **did** is not in
-- doubt, and that is the thing that has to survive the migration. The sheet's
-- own columns N, R and S are `SUMIF` over the ledger by item and warehouse,
-- and for this item at WH-04 they read:
--
--     TOTAL IN 482    TOTAL OUT 470    Balance 12
--
-- Summing the staged rows reproduces all three exactly -- with the -6 summed
-- as -6. So the warehouse's own current figure for Fairy Garden at WH-04
-- already counts this row as **six units in**, and has since September. Any
-- other reading disagrees with the source:
--
--     as a Stock In of 6     balance 12   <- what the Sheet says
--     as a Stock Out of 6    balance  6   wrong by 6
--     dropped entirely       balance 18   wrong by 6, the other way
--
-- The import therefore stores it as `qty_in = 6`, which is what the sheet's
-- arithmetic has been doing all along, and keeps the cells it read so that
-- nobody has to take that on trust. The alternative -- quarantining the row
-- -- would have left PostgreSQL six units short of the warehouse it is
-- supposed to be replacing, in a figure nobody would think to check.
--
-- The rule is narrow and it is a rule, not a special case for one row: a
-- negative in one quantity column, with the other empty, is that many units
-- the other way. A negative in both, or a negative facing a positive, is not
-- interpretable and still goes to the report as NEGATIVE_QUANTITY.

ALTER TABLE wh_movements ADD COLUMN source_qty_raw text;

COMMENT ON COLUMN wh_movements.source_qty_raw IS
  'The Stock In and Stock Out cells exactly as the Sheet held them, stored '
  'only where the import read them as something other than what they say -- '
  'today, a negative Stock Out read as a Stock In of the same size, because '
  'that is what the Sheet''s own balance formula does with it. Null on every '
  'row taken as it stood, and on every movement the application writes.';
