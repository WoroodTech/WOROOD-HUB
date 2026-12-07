-- 0077 — the locations the real ledger actually uses.
--
-- 0052 seeded `wh_locations` from the application's own configuration: five
-- bins at WH-04 (B, C, Sewing, Hold for Revision, Photoshots), two channels
-- at WH-02, three quality benches at WH-05. That is the list the application
-- offers in its dropdowns, and as a list of what staff may choose today it is
-- right.
--
-- It is not the list the ledger holds. The same five bin names are written
-- against six other warehouses, in 495 rows of `Scarves Inventory`:
--
--     WH-06 / B           163      WH-05 / B            97      WH-03 / B     38
--     WH-06 / Sewing       86      WH-05 / Sewing       38      WH-03 / C      3
--     WH-06 / C            26      WH-05 / C             9      WH-03 / Sewing 2
--     WH-08 / B             6      WH-05 / Used          2      WH-02 / Photoshots 15
--     WH-08 / Sewing        6      BAZZAR / B            1      WH-02 / Hold for Revision 2
--                                  BAZZAR / Hold for Revision 1
--
-- `wh_movements.location_id` is a foreign key, so without a row here the
-- backfill has nowhere to put those movements and reports them as
-- UNKNOWN_LOCATION — 495 real movements of real stock, skipped, in a report
-- line that reads like a data-quality note rather than the loss it is.
--
-- This is the same shape of problem as the retired warehouses in 0052, and it
-- takes the same answer: the places the history names have to exist, or the
-- history cannot land. The comment there says it exactly — "the backfill has
-- to land every one of those rows somewhere".
--
-- **Every one of them is seeded retired**, including the ones on live
-- warehouses, and that is the whole point of the distinction.
--
-- `WAREHOUSE_LOCATIONS` in tabs.ts is what the application OFFERS. This is
-- what the history NAMES. The two are not the same list and must not be
-- conflated: seeding WH-03/Sewing live would put a bin in a dropdown that
-- the application has never offered, which is a change to what staff may
-- enter today and is not a migration's decision to take. Seeding it retired
-- lets 495 movements land on the place they actually happened while leaving
-- every dropdown exactly as it is.
--
-- This is precisely how 0052 treats the retired warehouses, and its comment
-- is the rule being followed here: these "are not live places and nothing
-- may be posted into them, but the ledger holds years of rows that name
-- them, and the backfill has to land every one of those rows somewhere".
--
-- The backfill resolves a location by (warehouse, name) and does not look at
-- `retired_at`, exactly as it does for warehouses, so the rows land.
--
-- Where the warehouse is itself retired the bin takes the warehouse's own
-- retirement date; otherwise it takes this migration's.
--
-- `Used` at WH-05 is the one name not already in the vocabulary. Two rows
-- carry it. It is seeded as written rather than folded into another bin:
-- nothing in the workbook says it means the same as any of them, and two
-- movements filed under a wrong bin are harder to find than two under a bin
-- somebody has to ask about.
--
-- Nothing is renamed, moved or merged, and every existing row is left as it
-- is: ON CONFLICT DO NOTHING, so a location 0052 already seeded keeps its
-- sort order and its retirement.

INSERT INTO wh_locations (warehouse_id, name, sort_order, retired_at)
SELECT w.id, l.name, l.ord, COALESCE(w.retired_at, now())
  FROM wh_warehouses w
  JOIN (VALUES
    -- bins the ledger names on warehouses that are themselves live
    ('WH-02', 'Photoshots',        5),
    ('WH-02', 'Hold for Revision', 4),
    ('WH-03', 'B',                 1),
    ('WH-03', 'C',                 2),
    ('WH-03', 'Sewing',            3),
    -- WH-05 already holds Worood Quality 1, Workshop Quality 2 and Return
    -- Check 3 from 0052, so its bins follow them rather than tie with them.
    ('WH-05', 'B',                 4),
    ('WH-05', 'C',                 5),
    ('WH-05', 'Sewing',            6),
    ('WH-05', 'Used',              7),
    -- bins on warehouses 0052 already retired
    ('WH-06',  'B',                 1),
    ('WH-06',  'C',                 2),
    ('WH-06',  'Sewing',            3),
    ('WH-08',  'B',                 1),
    ('WH-08',  'Sewing',            3),
    ('BAZZAR', 'B',                 1),
    ('BAZZAR', 'Hold for Revision', 4)
  ) AS l(wh, name, ord) ON l.wh = w.code
ON CONFLICT (warehouse_id, name) DO NOTHING;

-- The sort orders above are 0052's own numbering for those five bin names at
-- WH-04, reused deliberately: a bin called B sorts first wherever it is, so
-- one screen does not order the same five words differently from the next.
-- The exception is WH-05, which already had three locations of its own at 1,
-- 2 and 3; its bins are numbered after them, because two locations sharing a
-- sort order leaves their order down to whatever the planner returns.
