-- 0082_movement_affects_balance.sql
-- Separating what stock *is* from what stock *did*.
--
-- The migration changes its source of truth. Opening balances no longer come
-- from replaying the ledger; they come from the ` Warehouses Summury` tab,
-- which is the figure the warehouse has agreed. Historical movements are kept
-- for reference -- what was posted, by whom, against which order -- but they
-- must never be added to or deducted from a balance again, because their
-- effect is already inside the opening figure. Replaying them would count
-- every unit twice.
--
-- The obvious implementation is to put history in another table. That is
-- wrong, and the reason is worth writing down because it is not obvious:
-- history is not inert. Two production read paths query the ledger for
-- answers that have nothing to do with stock.
--
--   nextPatch()      the next patch number for a kind is max(patch) + 1 over
--                    the whole ledger. The highest NEW ORDER patch is 89,651,
--                    and all but 6,655 of that history is dated before
--                    December. Move it out of reach and the next order is
--                    issued patch 6,656 -- a number already used.
--
--   alreadyPosted()  duplicate detection asks whether this order or patch has
--                    been posted under this kind before. 16,818 of the 18,185
--                    distinct (order, kind) pairs exist only in pre-December
--                    rows. Move them out and an order posted in October can be
--                    posted again, undetected.
--
-- So the rows stay exactly where they are and gain a flag. The flag is read in
-- the only two places a balance is ever derived -- the projection trigger and
-- the rebuild function -- and nowhere else. Everything that queries the ledger
-- for patch numbers, duplicates or history keeps seeing all of it.
--
-- DEFAULT true is deliberate and is the safety property. A movement the
-- application posts tomorrow, through code written by somebody who has never
-- read this file, affects stock -- which is correct. Only rows explicitly
-- marked otherwise are excluded, and the only thing that marks them is the
-- backfill.

ALTER TABLE wh_movements
  ADD COLUMN affects_balance boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN wh_movements.affects_balance IS
  'Whether this movement contributes to wh_balances. True for everything the '
  'application posts and for the opening balance. False for imported history, '
  'which is kept for reference, patch numbering and duplicate detection but '
  'whose stock effect is already inside the opening balance. Read only by '
  'wh_apply_movement() and wh_rebuild_balances().';

/* ===================================== the projection, now conditional == */
-- WHEN on the trigger rather than IF inside the function: a trigger that does
-- not fire costs nothing, and the condition is then visible in \d wh_movements
-- instead of hidden in a function body somebody has to go and read.

DROP TRIGGER wh_movements_project ON wh_movements;

CREATE TRIGGER wh_movements_project AFTER INSERT ON wh_movements
  FOR EACH ROW WHEN (NEW.affects_balance)
  EXECUTE FUNCTION wh_apply_movement();

/* ====================================== the rebuild, now with the filter = */
-- 0063 made the point that the trigger and this function must agree, because
-- "two implementations of one sum is how they drift". That applies with more
-- force now: the two are the complete definition of what a balance is, and if
-- only one of them learns about the flag then a rebuild silently resurrects
-- every historical movement into stock.

CREATE OR REPLACE FUNCTION wh_rebuild_balances() RETURNS integer AS $$
DECLARE
  n integer;
BEGIN
  DELETE FROM wh_balances;
  INSERT INTO wh_balances (item_id, warehouse_id, location_id, location_key, qty)
  SELECT item_id, warehouse_id,
         -- One representative location id per key; null where there is none.
         (array_agg(location_id))[1],
         wh_location_key(location_id),
         SUM(qty_in - qty_out)
    FROM wh_movements
   WHERE affects_balance
   GROUP BY item_id, warehouse_id, wh_location_key(location_id);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION wh_rebuild_balances() IS
  'Rebuilds wh_balances from the movements that affect it. Must stay in step '
  'with the WHEN clause on wh_movements_project: together they are the whole '
  'definition of a balance.';

/* ============================================== the flag cannot drift ==== */
-- wh_movements is append-only: nothing in the application updates it, and a
-- search of the codebase finds no UPDATE against it at all. The flag is
-- therefore set once, when a row is inserted, and never afterwards -- except
-- by the backfill, which demotes the imported history in one transaction and
-- rebuilds the balances in the same one.
--
-- Guarding it matters because the failure is silent. Flipping a row's flag
-- changes what the balance *should* be without changing wh_balances, and
-- nothing notices until a rebuild months later moves stock for no reason
-- anybody can trace. So the change is refused unless the caller has said, in
-- this transaction, that it is about to rebuild.

CREATE OR REPLACE FUNCTION wh_movements_flag_frozen() RETURNS trigger AS $$
BEGIN
  IF NEW.affects_balance IS DISTINCT FROM OLD.affects_balance
     AND COALESCE(current_setting('wh.rebalancing', true), '') <> 'on' THEN
    RAISE EXCEPTION
      'wh_movements.affects_balance cannot be changed here (movement %). '
      'Changing it desynchronises wh_balances. If you mean to, set '
      'wh.rebalancing to ''on'' for the transaction and call '
      'wh_rebuild_balances() before it commits.', OLD.id
      USING ERRCODE = 'raise_exception';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER wh_movements_flag_frozen BEFORE UPDATE ON wh_movements
  FOR EACH ROW EXECUTE FUNCTION wh_movements_flag_frozen();

COMMENT ON FUNCTION wh_movements_flag_frozen() IS
  'Refuses a change to affects_balance unless wh.rebalancing is on for the '
  'transaction, because the change silently invalidates wh_balances until a '
  'rebuild runs.';
