-- A Shopify id identifies a row within its store, not across stores.
--
-- Seven tables declare `shopify_gid text NOT NULL UNIQUE`, which has been
-- correct for as long as there has been one store to be unique within.
-- Shopify numbers each shop's objects from its own sequence, so
-- `gid://shopify/Order/450123` is a perfectly ordinary id for an order in the
-- Local store AND for a different order in the Global one. The first of the
-- two to sync would take the row; the second would collide with it.
--
-- What that collision does is worse than failing. Every one of these tables
-- is written through `ON CONFLICT (shopify_gid) DO UPDATE`, so the second
-- store's order would not be rejected -- it would be treated as an update to
-- the first store's order and overwrite it in place: a different customer, a
-- different total, a different currency, under the first store's shop_id.
-- The row would still look entirely well-formed afterwards.
--
-- So the uniqueness moves to the pair. Five tables carry `shop_id` and scope
-- by it directly. `sd_order_line_items` and `sd_refunds` have no `shop_id` --
-- they hang off `order_id`, which is already a uuid of ours and is therefore
-- store-unique on its own. `(order_id, shopify_gid)` is the tighter key and
-- needs no new column, so they are scoped that way rather than having
-- `shop_id` added to them for symmetry's sake.
--
-- Verified against production before this was written: all seven constraints
-- exist, **no foreign key anywhere depends on any of them**, and every
-- proposed pair is already unique with zero duplicate rows. The second of
-- those is what makes this a drop-and-add rather than a migration project --
-- a dependent FK would have had to be dropped and rebuilt alongside it.
--
-- The whole file runs in one transaction (see db/migrate.ts), so there is no
-- moment at which a table is left without a uniqueness guarantee.
--
-- NOTE: `ON CONFLICT (shopify_gid)` stops matching any constraint the instant
-- this runs, and Postgres raises rather than guessing. The nine upserts that
-- use it are changed in the same commit as this migration; they cannot ship
-- separately in either order.
DO $$
DECLARE
  t  record;
  cn text;
BEGIN
  FOR t IN
    SELECT * FROM (VALUES
      ('sd_customers',                 'shop_id'),
      ('sd_orders',                    'shop_id'),
      ('sd_products',                  'shop_id'),
      ('sd_abandoned_checkouts',       'shop_id'),
      ('sd_store_credit_transactions', 'shop_id'),
      ('sd_order_line_items',          'order_id'),
      ('sd_refunds',                   'order_id')
    ) AS v(tbl, scope)
  LOOP
    /* Found by shape, not by name.
     *
     * These constraints were created by an inline `UNIQUE` on the column, so
     * Postgres named them itself. Relying on that name would make this
     * migration depend on a string no migration file states and nobody
     * chose -- and local databases in this repository have already been shown
     * to be a blend of two branch lineages, which is exactly the condition
     * under which an assumed name is wrong on one machine and right on
     * another. The single-column unique on `shopify_gid` is unambiguous
     * whatever it is called. */
    cn := NULL;
    SELECT c.conname INTO cn
      FROM pg_constraint c
      JOIN pg_attribute  a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.conrelid = t.tbl::regclass
       AND c.contype  = 'u'
       AND array_length(c.conkey, 1) = 1
       AND a.attname  = 'shopify_gid';

    IF cn IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', t.tbl, cn);
    END IF;

    /* Skipped if the pair is already constrained, so a re-run is harmless
       even though the runner records a checksum and will not re-run it. */
    IF NOT EXISTS (
      SELECT 1
        FROM pg_constraint c
       WHERE c.conrelid = t.tbl::regclass
         AND c.contype  = 'u'
         AND array_length(c.conkey, 1) = 2
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
                FROM pg_attribute a
               WHERE a.attrelid = c.conrelid
                 AND a.attnum = ANY (c.conkey))
             = ARRAY[t.scope, 'shopify_gid']::text[]
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I UNIQUE (%I, shopify_gid)',
        t.tbl, t.tbl || '_' || t.scope || '_gid_key', t.scope);
    END IF;
  END LOOP;
END $$;

-- A note on what is NOT lost.
--
-- Dropping each single-column constraint drops the index behind it, and an
-- index on `(shop_id, shopify_gid)` cannot serve a lookup that knows only the
-- gid. Every such lookup in the application was already scoped or has been:
-- the customer lookups in the abandoned-checkout and store-credit syncs name
-- their shop, and the one remaining `shopify_gid = ANY(...)` in sync.service
-- is filtered by `order_id` first. Nothing is left reading a gid on its own,
-- so no standalone index is re-created here to serve a caller that does not
-- exist.
