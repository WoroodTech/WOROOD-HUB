-- Looking an order up by the number printed on it, within one store.
--
-- This is how a human finds an order: the bulk-comment file, the search box,
-- the reference an operator reads off a packing slip. The application already
-- scopes those lookups to a shop; what it did not have was an index shaped
-- like the query, so each one fell back to scanning `sd_orders` -- 107,899
-- rows today and growing with every order taken.
--
-- `lower(ltrim(name, '#'))` rather than `name`, because that is the
-- expression the lookups actually use, and an index on the bare column does
-- not serve it. An export from Shopify writes `#1001`, a spreadsheet writes
-- `1001`, and somebody typing it in may do either; matching had to ignore the
-- hash and the case, so the index has to be built on the same normalisation
-- or it is decoration.
--
-- Not unique. Two orders sharing a number inside one store is a real state
-- this schema has to be able to hold -- the bulk-comment path detects it and
-- refuses the run rather than guessing, and it can only detect what the
-- database is willing to store. A unique index here would turn a reportable
-- ambiguity into a sync failure, which is the wrong end to fail at.
CREATE INDEX IF NOT EXISTS sd_orders_shop_name_idx
    ON sd_orders (shop_id, lower(ltrim(name, '#')))
 WHERE deleted_at IS NULL;

-- Partial on `deleted_at IS NULL` because every one of these lookups excludes
-- deleted orders, and a deleted order is precisely the row somebody must not
-- be handed when they ask for that reference again.
