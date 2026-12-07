-- 0069_movement_checkpoint_global.sql
-- The ledger has two order channels. It only had one checkpoint column.
--
-- `Scarves Inventory` carries them side by side:
--
--     C  Ch. Point_          D  National Order #
--     E  Ch. Point Global    F  Global Order #
--
-- and they are mutually exclusive per row. On the Test Sheet extract, of
-- 35,520 ledger rows: 20,363 carry the national pair, 2,452 carry the global
-- pair, and no row carries both. A movement belongs to one channel or the
-- other, and its checkpoint is the one its channel issued.
--
-- 0052 modelled `national_order` and `global_order` correctly but collapsed
-- the two checkpoints into a single `checkpoint`, which the backfill fills
-- from column C alone. So every global-channel movement imported with its
-- order number and **without the checkpoint that goes with it** — 2,441 of
-- them in the rehearsal, and nothing reported it, because a column nobody
-- reads cannot be missed.
--
-- This adds the missing half. It does not rename `checkpoint`: that column is
-- live, indexed by nothing but read by the movement list, and renaming an
-- applied column to gain symmetry would be a breaking change bought with
-- tidiness. The comment says what it holds instead.

ALTER TABLE wh_movements ADD COLUMN checkpoint_global text;

COMMENT ON COLUMN wh_movements.checkpoint IS
  'The national channel''s checkpoint — ledger column C, "Ch. Point_", the '
  'one that goes with national_order. Null on a global-channel movement.';

COMMENT ON COLUMN wh_movements.checkpoint_global IS
  'The global channel''s checkpoint — ledger column E, "Ch. Point Global", '
  'the one that goes with global_order. Null on a national-channel movement.';

COMMENT ON COLUMN wh_movements.notes IS
  'Free text typed against the movement — ledger column Q, "NOTES". The '
  'warehouse''s own annotation: a destination ("Warehouse Badr"), a reason '
  '("photo shoot", "blogers", "staff-outlet"), or a doubt ("Duplicate"). Not '
  'derived from anything and not reconstructable if dropped.';
