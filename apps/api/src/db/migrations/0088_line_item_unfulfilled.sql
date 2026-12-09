-- How much of each Shopify line has not shipped yet.
--
-- The warehouse books stock out when it leaves the building, so it needs to
-- know which units of an order have actually gone. Until now the finest
-- grain the mirror held was the order's own `displayFulfillmentStatus`, on
-- `sd_orders` -- which cannot say that two of three pieces shipped, and so
-- forced a partly fulfilled order to be taken whole or refused whole.
--
-- Shopify's GraphQL `LineItem` has no fulfilment status: the field of that
-- name is deprecated and carries no replacement. What it does have is
-- `unfulfilledQuantity: Int!`, "the number of units not yet fulfilled",
-- which is the figure this column mirrors.
--
-- **Nullable on purpose, and never defaulted.** NULL means "this line has
-- not been read since the sync learned to ask", which is every one of the
-- rows already here. It does NOT mean nought unfulfilled, and it must never
-- be read as though it did -- that would post the whole of every unshipped
-- order. The reader refuses a line whose figure is unknown and says so.
-- A DEFAULT 0 here would have made that distinction impossible to draw.
ALTER TABLE sd_order_line_items
  ADD COLUMN unfulfilled_quantity integer;

COMMENT ON COLUMN sd_order_line_items.unfulfilled_quantity IS
  'Shopify LineItem.unfulfilledQuantity: units not yet fulfilled. NULL means '
  'not yet synced -- unknown, not zero. Fulfilled units are '
  'current_quantity - unfulfilled_quantity, floored at zero.';

COMMENT ON COLUMN sd_order_line_items.quantity IS
  'Shopify LineItem.quantity: units ordered, INCLUDING refunded and removed '
  'ones. This is the quantity discounted_total and original_total cover, '
  'which is what makes them divisible into a per-unit value.';

COMMENT ON COLUMN sd_order_line_items.current_quantity IS
  'Shopify LineItem.currentQuantity: units ordered, EXCLUDING refunded and '
  'removed ones. Shopify leaves a cancelled line in place at zero rather '
  'than deleting it.';

COMMENT ON COLUMN sd_order_line_items.discounted_total IS
  'Shopify LineItem.discountedTotalSet.shopMoney: the WHOLE LINE total after '
  'line-level discounts, covering `quantity` units -- not a unit price.';

-- Only the lines a sale could ever be booked from are worth indexing: a
-- partial-fulfilment lookup asks for one order at a time and wants the few
-- rows of it that still have units on them.
CREATE INDEX sd_order_line_items_postable_idx
  ON sd_order_line_items (order_id)
  WHERE current_quantity > 0;
