-- The Shopify code an order line carries *now*, as against when it was sold.
--
-- `sd_order_line_items.sku` is Shopify's `lineItem.sku`, and that field is a
-- snapshot: Shopify freezes it onto the line when the order is placed and
-- never revises it. Re-point a variant's SKU afterwards and every order
-- already taken keeps the old string for ever, so the mirror kept showing a
-- code the catalogue no longer knew -- which read on the patch screen as an
-- item that is not in the catalogue, beside an item that plainly is.
--
-- `lineItem.variant.sku` is the live one. Both are kept rather than one
-- replacing the other: the snapshot is what the customer was sold under and
-- belongs on the record, and the live code is what identifies the product
-- today. Matching reads the live one and falls back to the snapshot, which
-- is what remains when a product has since been deleted and the variant
-- comes back null.
--
-- Nullable with no default, and no backfill: NULL means not yet read, not
-- "this line has no variant code". An ordinary sync pass fills it.
ALTER TABLE sd_order_line_items
  ADD COLUMN IF NOT EXISTS variant_sku text;

-- The patch screen looks a line up by whichever code it carries.
CREATE INDEX IF NOT EXISTS sd_order_line_items_variant_sku_idx
    ON sd_order_line_items (variant_sku)
 WHERE variant_sku IS NOT NULL;
