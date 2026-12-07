-- 0079 — the cost the Real workbook actually holds.
--
-- The costing service reads a key/value tab called `Rolls Settings`, which
-- the application creates for itself. The Real workbook has never had that
-- tab: the extractor lists it `optional` and finds six tabs, not seven. So
-- the first answer to "where are the historical costs" was "there are none",
-- and the next step would have been to seed something.
--
-- That answer was wrong. `Creating New Item` carries three columns the
-- application has never read:
--
--     M  Weight
--     N  Products Cost
--     O  Shipping Cost
--
-- and they are filled in. Measured on the Real workbook's staged rows:
--
--     343 rows staged (header + 342)
--      74 carry a Products Cost  (73 items; row 2 is the header)
--      35 carry a Shipping Cost and a Weight
--
--     Plain Cotton     23 items   144.215   ship 650   weight 0.1111
--     Printed Cotton   11 items   269.9     ship 650   weight 0.0909
--     RTW              31 items   55.6 .. 100, per item
--     Innercap --       4 items    94.7
--     Pins Magnetic     3 items    32
--
-- That is the business's own per-item cost, typed into the Real Sheet, and
-- it is the only cost data the Real workbook has. Dropping it would be
-- losing history; so would replacing it with a model. It goes here.
--
-- Nullable, and null means the cell was blank. It does NOT mean zero. An
-- item with no Products Cost has no Products Cost, and a reader that wants
-- to show one has to say so rather than print 0.00 and look authoritative.
-- The 269 items with no cost cell are 269 items whose cost the Sheet never
-- recorded, and no number is invented for them here or anywhere else.
--
-- Migration attributes, like `sheet_color` and `legacy_item_code` beside
-- them (0071): they are what the Sheet typed, not a costing model. An item
-- created after cutover has no Sheet row and so has none of them.

ALTER TABLE cat_items ADD COLUMN sheet_weight        numeric(12,4);
ALTER TABLE cat_items ADD COLUMN sheet_product_cost  numeric(14,4);
ALTER TABLE cat_items ADD COLUMN sheet_shipping_cost numeric(14,4);

COMMENT ON COLUMN cat_items.sheet_weight IS
  'The Weight cell from `Creating New Item`, as the Sheet held it. Null '
  'means the cell was blank, not that the item weighs nothing.';
COMMENT ON COLUMN cat_items.sheet_product_cost IS
  'The Products Cost cell from `Creating New Item`. The only per-item cost '
  'the Real workbook holds. Null means the cell was blank -- never 0.';
COMMENT ON COLUMN cat_items.sheet_shipping_cost IS
  'The Shipping Cost cell from `Creating New Item`. Null means blank.';

/* ============================== what the overhead figures are, and are not */

-- `wh_costs` was seeded by 0052 with rent 75000, utilities 7500, fabric 168,
-- which read like invented defaults. They are not invented, and the record
-- of where they come from belongs next to them rather than in a report:
-- they are the figures the Finance account entered through the application
-- itself, and they are still in the Test workbook's `Rolls Settings` tab,
-- stamped `finance@worood.co` / 2026-11-04. The service's COST_DEFAULTS are
-- the same three numbers.
--
-- The Test workbook holds four more keys that neither the seed nor the
-- service defaults cover -- p_ap, p_a, and the monthly sal_/ind_ pair for
-- 2026-10. They are configuration a person enters, not history a ledger
-- records, and they belong to a workbook that is not the source of truth.
-- They are deliberately NOT copied here. Finance enters them once, in the
-- application, after cutover -- the same way they were entered the first
-- time.
--
-- Nothing is lost by waiting: the Real workbook never had them either, so
-- the costing screen answers exactly as it answers today.

COMMENT ON TABLE wh_costs IS
  'Overhead and monthly money figures, keyed as the `Rolls Settings` tab '
  'keyed them. The three seeded rows are the values Finance entered in the '
  'application (Test workbook, 2026-11-04), not defaults chosen here. The '
  'Real workbook has no `Rolls Settings` tab, so the backfill writes none '
  'of these and the seeded three stand until Finance changes them.';
