-- 0063_inventory_ledger.sql
-- The ledger and its projection — §2.2 of the implementation plan.
--
-- These are the tables the whole migration has been building towards and the
-- reason the reconciliation gate has reported BLOCKED from the first run: its
-- second check is *"Every balance, item by item and place by place, Sheet vs
-- `wh_balances`. Zero differences, or the cutover does not happen"*, and
-- `wh_balances` has not existed until now. It could not: every column keys on
-- an item, and there was no Item Master.
--
-- The plan writes `item_id uuid NOT NULL REFERENCES wh_items(id)`. §6b later
-- moved the Item Master to its own tier as `cat_items`, for the removability
-- rule, so that is what this references. Nothing else about the shape changes.
--
--
-- ## Append-only, and what that buys
--
-- A movement is never updated and never deleted. A correction is a **new**
-- movement with `reversal_of` set — which is what the Apps Script's approved
-- Edit and Delete flows already do, and what `App Change Log` records.
--
-- It matters for the backfill specifically: an append-only table with a
-- natural key on its source row can be re-run without inventing an "update"
-- path, and a half-finished import can be resumed rather than undone.

/* ==================================================== the movements ===== */

CREATE TABLE wh_movements (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- When it was written here, and the day the business says it happened.
  -- Two columns because they are two facts: a backfill posts a 2024 movement
  -- today, and both of those are true.
  posted_at      timestamptz NOT NULL DEFAULT now(),
  business_date  date,

  -- Never a code, never a name. §1.2: the Sheet's only link between a
  -- movement and an item is a free-text description, and resolving it is a
  -- decision step that happens before this table, not inside it.
  item_id        uuid NOT NULL REFERENCES cat_items(id),

  warehouse_id   uuid NOT NULL REFERENCES wh_warehouses(id),
  location_id    uuid REFERENCES wh_locations(id),

  kind           text,

  qty_in         integer NOT NULL DEFAULT 0,
  qty_out        integer NOT NULL DEFAULT 0,

  checkpoint     text,
  national_order text,
  global_order   text,
  patch          text,
  ch_po          text,
  notes          text,

  entered_by_id   uuid REFERENCES core_users(id),
  entered_by_name text,

  operation_id   uuid REFERENCES wh_operations(id),
  reversal_of    uuid REFERENCES wh_movements(id),

  /* ---------------------------------------------- where it came from -- */
  -- Traceability, and the idempotency key. Every imported movement can name
  -- the spreadsheet, tab and row it was read from; every movement the
  -- application writes later leaves these null.
  source_spreadsheet_id text,
  source_tab            text,
  source_row            integer,
  import_run_id         uuid REFERENCES wh_import_runs(id),

  CONSTRAINT wh_movements_qty_sign CHECK (qty_in >= 0 AND qty_out >= 0),
  -- A row moves stock one way. Both at once is two movements.
  CONSTRAINT wh_movements_one_direction CHECK (NOT (qty_in > 0 AND qty_out > 0)),
  -- A movement that moves nothing is not a movement.
  CONSTRAINT wh_movements_moves_something CHECK (qty_in > 0 OR qty_out > 0),
  -- A location belongs to the warehouse it is in. Enforced in the composite
  -- foreign key below rather than left to the caller.
  CONSTRAINT wh_movements_source_complete CHECK (
    (source_spreadsheet_id IS NULL) = (source_tab IS NULL)
    AND (source_tab IS NULL) = (source_row IS NULL))
);

-- A location must belong to the movement's warehouse. Without this a
-- transfer could name WH-02 and a WH-04 shelf and nothing would object.
ALTER TABLE wh_locations ADD CONSTRAINT wh_locations_id_warehouse_key
  UNIQUE (id, warehouse_id);
ALTER TABLE wh_movements ADD CONSTRAINT wh_movements_location_in_warehouse
  FOREIGN KEY (location_id, warehouse_id)
  REFERENCES wh_locations (id, warehouse_id);

-- **The idempotency key.** One movement per source row, per spreadsheet.
--
-- This is what makes the backfill safe to retry: a second run inserts
-- `ON CONFLICT DO NOTHING` and lands exactly the rows the first one missed.
-- It is scoped to the spreadsheet id, so the Test Sheet and the Real Sheet
-- can both be imported into a development database without colliding.
--
-- **It does not deduplicate by content, deliberately.** Two different sheet
-- rows holding the same item, quantity, place and day are two real movements
-- — the warehouse genuinely receives the same thing twice in a day — and
-- collapsing them would silently destroy stock. Only the *same source row*
-- is ever treated as already imported.
CREATE UNIQUE INDEX wh_movements_source_idx
  ON wh_movements (source_spreadsheet_id, source_tab, source_row)
  WHERE source_row IS NOT NULL;

CREATE INDEX wh_movements_item_idx ON wh_movements (item_id, business_date);
CREATE INDEX wh_movements_place_idx ON wh_movements (warehouse_id, location_id);
CREATE INDEX wh_movements_date_idx ON wh_movements (business_date);
CREATE INDEX wh_movements_run_idx ON wh_movements (import_run_id);

COMMENT ON TABLE wh_movements IS
  'The inventory ledger. Append-only: a correction is a new row with '
  'reversal_of set. Imported rows carry the spreadsheet, tab and row they '
  'came from, which is also the key that makes a backfill retryable.';

/* ==================================================== the projection ==== */
-- Maintained by trigger in the same transaction as the movement.
--
-- `location_key` exists because the primary key has to work for warehouses
-- with no locations: WH-01 and WH-03 have none, so `location_id` is null
-- there and a null in a primary key is not allowed. The nil uuid stands in.

CREATE TABLE wh_balances (
  item_id      uuid NOT NULL REFERENCES cat_items(id),
  warehouse_id uuid NOT NULL REFERENCES wh_warehouses(id),
  location_id  uuid REFERENCES wh_locations(id),
  location_key uuid NOT NULL,

  -- **Negative is allowed and is not an error.** The business runs this way:
  -- stock is issued before the paperwork catches up, and a balance that
  -- refuses to go below zero would either reject a real movement or hide it.
  qty          integer NOT NULL,

  updated_at   timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (item_id, warehouse_id, location_key)
);

CREATE INDEX wh_balances_item_idx ON wh_balances (item_id);
CREATE INDEX wh_balances_place_idx ON wh_balances (warehouse_id, location_key);

COMMENT ON COLUMN wh_balances.qty IS
  'May be negative. Negative stock is permitted by the business and must not '
  'be prevented or clamped.';

/* The nil uuid, for places with no location. */
CREATE OR REPLACE FUNCTION wh_location_key(loc uuid) RETURNS uuid AS $$
  SELECT COALESCE(loc, '00000000-0000-0000-0000-000000000000'::uuid);
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION wh_apply_movement() RETURNS trigger AS $$
BEGIN
  INSERT INTO wh_balances AS b
    (item_id, warehouse_id, location_id, location_key, qty)
  VALUES (NEW.item_id, NEW.warehouse_id, NEW.location_id,
          wh_location_key(NEW.location_id), NEW.qty_in - NEW.qty_out)
  ON CONFLICT (item_id, warehouse_id, location_key)
  DO UPDATE SET qty = b.qty + EXCLUDED.qty, updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER wh_movements_project AFTER INSERT ON wh_movements
  FOR EACH ROW EXECUTE FUNCTION wh_apply_movement();

COMMENT ON FUNCTION wh_apply_movement() IS
  'Keeps wh_balances in step with wh_movements inside the same transaction. '
  'The upsert is atomic, so concurrent movements on one item serialise on the '
  'balance row for microseconds rather than needing application locking.';

/* ============================================ rebuilding the projection = */
-- The plan, §2.2: *"If a future bulk import inserts 30,000 movements, the
-- trigger fires 30,000 times. The backfill therefore inserts with the trigger
-- disabled and builds `wh_balances` with one `GROUP BY` at the end."*
--
-- Written as a function rather than left to the backfill script, because the
-- reconciliation needs exactly the same arithmetic to check the projection
-- against the ledger. Two implementations of one sum is how they drift.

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
   GROUP BY item_id, warehouse_id, wh_location_key(location_id);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION wh_rebuild_balances() IS
  'Rebuilds wh_balances from wh_movements in one pass. Used after a bulk '
  'backfill runs with the projection trigger disabled, and by the '
  'reconciliation check that proves the projection matches the ledger.';
