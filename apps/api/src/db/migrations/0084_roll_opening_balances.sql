-- 0084_roll_opening_balances.sql
-- Fabric stock from the agreed figure, without throwing away the cartons.
--
-- Rolls have the same problem the item ledger has, and it is solved the same
-- way, deliberately: the opening position comes from a tab the warehouse has
-- agreed -- `Rolls Summury` columns A-D, 159 fabrics, 80 of them holding
-- 15,527.79 metres -- and the history that produced it must stop contributing
-- to stock so that nothing is counted twice.
--
-- What makes rolls different is that the history is not a list of movements,
-- it is a list of *objects*. 522 physical rolls, each with a carton number, a
-- purchase order, who received it and when, and 169 of them still holding
-- fabric. The agreed figure has none of that: it is metres per fabric, with no
-- carton anywhere in it.
--
-- Three ways to reconcile those were considered. Collapsing the cartons into
-- 80 pool records matches the agreed figure exactly but destroys carton
-- identity for every roll on the floor. Keeping the cartons and adjusting
-- their metres to add up to the agreed figure preserves identity but has to
-- invent a per-carton number, because the 1,202 metre difference between the
-- two sources belongs to no particular carton and nothing says where it goes.
--
-- This is the third. The agreed figure is stored once, per fabric, as what it
-- is -- an opening balance on a date -- and the cartons are left exactly as
-- they are. Nothing is collapsed and nothing is invented. Availability is
-- then the opening figure plus whatever has happened since, which is what the
-- warehouse actually means by "how much of this fabric do we have".

CREATE TABLE wh_roll_balances (
  catalogue_id uuid PRIMARY KEY REFERENCES wh_roll_catalogue(id),
  metres       numeric(12,2) NOT NULL,
  as_of        date NOT NULL,
  source       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER wh_roll_balances_updated BEFORE UPDATE ON wh_roll_balances
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE wh_roll_balances IS
  'The opening metres per fabric, as agreed on the Rolls Summury tab. One '
  'row per catalogue entry that held stock. Not a running total: it is the '
  'starting point, and it does not change as fabric moves.';
COMMENT ON COLUMN wh_roll_balances.metres IS
  'Metres of this fabric at as_of. Taken from Rolls Summury column D. '
  'Columns F-H of that tab are a pivot of the same numbers and are never '
  'read -- adding both blocks would double the fabric stock.';
COMMENT ON COLUMN wh_roll_balances.source IS
  'Where the figure came from, for the operator reading it back later.';

/* ======================================= the cartons stop counting ====== */
-- The same flag, the same word and the same reason as wh_movements: these
-- rolls are history now. Their fabric is already inside the opening figure,
-- so counting them again would report twice the stock that exists.
--
-- GENERATED, not a flag somebody sets.
--
-- This began as a plain column defaulting to true, with an UPDATE here to
-- mark the rolls that came from the sheet. That is correct for every row
-- that exists at this moment and wrong for every one written afterwards: a
-- legacy roll imported by a later `transform.ts` run would arrive with the
-- default, count towards availability, and add its metres on top of an
-- opening figure that already contains them. The test caught it inserting a
-- backfilled carton after the migration and watching 50 metres appear from
-- nowhere.
--
-- The condition is not a judgement, so it does not need to be recorded as
-- one: a roll that carries a `legacy_source_row` came from the sheet, and
-- the sheet's fabric is inside `wh_roll_balances`. Deriving the column from
-- that fact means the rule holds for rows nobody has written yet, and there
-- is no flag to forget to set.
--
-- A roll received through `receive()` tomorrow has no legacy row, so it
-- counts -- which is right: it arrived after the opening balance was struck.

ALTER TABLE wh_rolls
  ADD COLUMN affects_balance boolean
    GENERATED ALWAYS AS (legacy_source_row IS NULL) STORED;

COMMENT ON COLUMN wh_rolls.affects_balance IS
  'Whether this roll''s remaining metres count towards fabric availability. '
  'Derived, never set: false exactly when the roll came from the sheet '
  'backfill, because that fabric is already inside wh_roll_balances. True '
  'for everything received through the application since.';

/* ============================================== what is actually on hand = */
-- One place that answers "how much of this fabric is there", so that a screen,
-- a report and a check cannot each compute it slightly differently.
--
-- `metres - metres_issued` rather than `metres`, keeping the arithmetic
-- migration 0075 introduced: a roll can be drawn down in parts, and summing
-- lengths would report fabric that has already gone to the workshop.
--
-- Only 'In stock' and 'Planned' count, as before. A roll that has been handed
-- over is at the workshop, not in the store, and planning it does not move it.

CREATE VIEW wh_roll_availability AS
SELECT c.id                                   AS catalogue_id,
       c.code,
       c.name,
       c.group_name,
       COALESCE(b.metres, 0)                  AS opening_metres,
       COALESCE(r.metres, 0)                  AS since_metres,
       COALESCE(b.metres, 0) + COALESCE(r.metres, 0) AS metres
  FROM wh_roll_catalogue c
  LEFT JOIN wh_roll_balances b ON b.catalogue_id = c.id
  LEFT JOIN (
    SELECT catalogue_id, SUM(metres - metres_issued) AS metres
      FROM wh_rolls
     WHERE affects_balance
       AND catalogue_id IS NOT NULL
       AND status IN ('In stock', 'Planned')
     GROUP BY catalogue_id
  ) r ON r.catalogue_id = c.id

UNION ALL

-- Fabric that is on the floor but not in the catalogue.
--
-- `receive()` always names a catalogue entry, so the application cannot
-- create one of these; the transform can, from a sheet row whose roll name
-- matches nothing. It is still fabric, it was still counted before this view
-- existed, and dropping it here would quietly reduce the total metres the
-- planning screen reports. So it is carried as one uncatalogued bucket --
-- visible rather than absorbed, because a roll nobody can name is a data
-- problem somebody should see rather than a rounding difference.
SELECT NULL::uuid, NULL::text, NULL::text, NULL::text,
       0::numeric,
       SUM(metres - metres_issued),
       SUM(metres - metres_issued)
  FROM wh_rolls
 WHERE affects_balance
   AND catalogue_id IS NULL
   AND status IN ('In stock', 'Planned')
HAVING SUM(metres - metres_issued) IS NOT NULL;

COMMENT ON VIEW wh_roll_availability IS
  'Fabric on hand per catalogue entry: the agreed opening balance plus what '
  'has been received since, less what has been issued, with a final row for '
  'rolls that have no catalogue entry. The one definition of fabric '
  'availability -- every screen and report reads it rather than summing '
  'wh_rolls, which would double-count the opening balance. SUM(metres) over '
  'the view is the total fabric on hand.';
