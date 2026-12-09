-- 0085_opening_position_marker.sql
-- Telling the opening position apart from a movement that is *called*
-- "Open Balance".
--
-- 0082 separated what stock is from what stock did. The switchover in
-- `opening-balance.ts` retires the history and posts the agreed position in
-- one transaction, and it told the two apart by `kind`:
--
--   UPDATE wh_movements SET affects_balance = false
--    WHERE affects_balance AND kind IS DISTINCT FROM 'Open Balance';
--
-- `Open Balance` is not ours. It is one of the warehouse's own transaction
-- kinds -- `TX_TYPES.OPENBAL` in `sheets/tabs.ts`, posted from the portal by
-- anyone with `warehouse.tx.manage`, and written in the `Tr. Kind` column of
-- the ledger tab like any other kind. Production holds **134 of them**:
-- real movements, rows 27700 to 30241 of `Scarves Inventory`, 14 to 21
-- October 2026, 106 items, +3,226 units, all at the retired `Global`
-- warehouse.
--
-- Against that data the predicate above retires everything EXCEPT those 134.
-- They keep counting, on top of an agreed position that already includes
-- their stock, and `wh_balances` comes out at 45,488 where the warehouse
-- signed off 42,262. Nothing looks wrong: every check that asks the same
-- question with the same predicate agrees with itself.
--
-- This is the null-`kind` bug of 0082's rehearsal in a second costume, and
-- the lesson is the same one. A fact about a movement belongs in a column,
-- not in a string the source also uses. So:
--
--   `kind`                  what the warehouse called the transaction.
--                           The source's word, kept verbatim.
--   `is_opening_position`   whether this row IS the agreed opening figure.
--                           Ours, written by one importer, read by the
--                           retirement and by the reconciliation.
--
-- The rehearsal did not catch it because the rehearsal database never held
-- those 134 rows: they were skipped as unresolved names early on, resolved
-- later, and no full backfill was re-run. Production imported them on
-- 7 December. A copy that differs from production in the one respect a
-- predicate turns on is not a rehearsal of that predicate.

ALTER TABLE wh_movements
  ADD COLUMN is_opening_position boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN wh_movements.is_opening_position IS
  'True only for the movements that carry the agreed opening position, '
  'posted from " Warehouses Summury" by opening-balance.ts. NOT the same as '
  'kind = ''Open Balance'', which is a transaction kind the warehouse itself '
  'posts and which 134 historical movements already carry. The retirement '
  'and the reconciliation read this column; nothing else does.';

/* ================================================== keeping it honest == */
-- The same freeze 0082 puts on `affects_balance`, for the same reason: this
-- flag decides whether a row is stock or history, and a stray UPDATE that
-- set it would move the opening position somewhere nobody could see. The
-- importer that writes it sets `wh.opening_switch` for the length of its own
-- transaction; everything else is refused.

CREATE OR REPLACE FUNCTION wh_freeze_opening_position() RETURNS trigger AS $$
BEGIN
  IF NEW.is_opening_position IS DISTINCT FROM OLD.is_opening_position
     AND COALESCE(current_setting('wh.opening_switch', true), '') <> 'on' THEN
    RAISE EXCEPTION
      'is_opening_position is set when the opening position is posted and '
      'not afterwards. If you are posting it, SET LOCAL wh.opening_switch = ''on''.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER wh_movements_freeze_opening
  BEFORE UPDATE ON wh_movements
  FOR EACH ROW EXECUTE FUNCTION wh_freeze_opening_position();
