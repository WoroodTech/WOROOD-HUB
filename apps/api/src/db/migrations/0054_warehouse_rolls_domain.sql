-- 0054_warehouse_rolls_domain.sql
-- The rolls cycle: the two thirds of the warehouse domain that does not
-- depend on the Item Master.
--
-- §1.3 of the plan separates what is blocked on items from what is not, and it
-- is measured rather than assumed: `stages.service.ts` contains no reference to
-- an item at all, and the rolls cycle touches one only at the moment stock is
-- posted on receiving. A roll is a fabric and an item is a finished product;
-- the sheet keeps them apart and so does this.
--
-- So everything here can be designed, built and backfilled while the SKU work
-- is still open. Movements, balances, QC lines and costing are not here, and
-- will not be until there is an `item_id` to key them by.
--
-- Still additive. The Sheet remains the source of truth, these tables sit
-- beside it, and nothing in the running module reads them yet.

/* =================================================== status columns === */
-- Every status column in this file is a foreign key into the vocabulary 0052
-- seeded, through a generated column holding its domain.
--
-- The alternative was a CHECK constraint listing the words, which is the same
-- list in a second place and drifts. This cannot drift: `wh_statuses` is the
-- one definition, and a value outside it is rejected at the moment it is
-- written rather than becoming a filter that silently matches nothing. That
-- specific failure -- 'Received' written against a register that says
-- 'In stock' -- is what cost this project several sessions.
--
-- The service keeps `assertCanMoveTo` and its message. This is a backstop
-- behind it, not a replacement for it.

/* ========================================================= catalogue === */
-- A roll's fabric. `wh_roll_catalogue` is in 0052; this adds the group, which
-- the live `Rolls Summury` carries and nothing was keeping.
ALTER TABLE wh_roll_catalogue ADD COLUMN group_name text;

COMMENT ON COLUMN wh_roll_catalogue.group_name IS
  'SKU Group from Rolls Summury column B -- Printed Cotton, Plain Bamboo, RTW.';

/* ======================================================= job orders === */
-- Created before rolls, because a roll points at the job order it was issued
-- to and not the other way round.

CREATE TABLE wh_job_orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- `J.O 001`, and the workshop's own `WS0125` alongside it. Legacy serials
  -- are preserved exactly: not renumbered, not migrated to the J.O series,
  -- and no new one is ever issued. They are numbers on papers people still
  -- hold. The J.O allocator takes its maximum over the `J.O ###` pattern
  -- only, so the WS series cannot perturb it.
  serial             text NOT NULL UNIQUE,

  issued_on          date,
  issued_by          text,
  roll_count         integer,
  metres             numeric(12,2),
  expected_units     integer,

  -- What the warehouse received back, by grade.
  grade_a            integer,
  grade_b            integer,
  grade_c            integer,

  fabrication_waste  numeric(12,2),
  material_waste     numeric(12,2),
  dry_clean          numeric(12,2),

  delivered_on       date,
  delivered_by       text,
  variance           numeric(12,2),

  status             text NOT NULL,
  status_domain      text GENERATED ALWAYS AS ('job_order') STORED,

  flag               text,
  note               text,

  -- What the workshop reported, before the warehouse counted it. Both are
  -- kept, side by side, because the difference is the thing anybody looking
  -- at a job order wants to see -- and reconciling one away would destroy
  -- the only evidence that the two desks disagreed.
  workshop_total     integer,
  workshop_a         integer,
  workshop_b         integer,
  workshop_c         integer,
  workshop_by        text,
  workshop_at        timestamptz,
  workshop_note      text,

  legacy_source_row  integer,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  FOREIGN KEY (status_domain, status) REFERENCES wh_statuses (domain, code)
);

CREATE TRIGGER wh_job_orders_updated BEFORE UPDATE ON wh_job_orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE INDEX wh_job_orders_status_idx ON wh_job_orders (status, issued_on DESC);

/* ============================================================ rolls === */

CREATE TABLE wh_rolls (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- `RH0001` in the register today, `R000001` from the portal's allocator.
  -- Both forms are preserved as written; this is the number painted on the
  -- physical roll and on the paper that came with it.
  roll_no         text NOT NULL UNIQUE,

  catalogue_id    uuid REFERENCES wh_roll_catalogue(id),
  -- Kept beside the foreign key, not instead of it: a register row whose code
  -- is not in the catalogue still has to land somewhere, and the original
  -- string is what lets somebody work out why.
  legacy_code     text,
  legacy_name     text,

  ctn             text,
  metres          numeric(12,2),

  received_on     date,
  received_by     text,
  po_number       text,

  status          text NOT NULL,
  status_domain   text GENERATED ALWAYS AS ('roll') STORED,

  plan_priority   integer,
  planned_date    date,
  plan_note       text,

  job_order_id    uuid REFERENCES wh_job_orders(id),
  issued_on       date,
  expected_units  integer,
  note            text,

  legacy_source_row integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  FOREIGN KEY (status_domain, status) REFERENCES wh_statuses (domain, code)
);

CREATE TRIGGER wh_rolls_updated BEFORE UPDATE ON wh_rolls
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The same carton of the same fabric, twice, while the first is still open.
--
-- Application logic today, in `receive()`. In the schema it cannot be defeated
-- by two people receiving at once. Partial, because a CTN genuinely does come
-- round again once its roll is closed -- the supplier reuses serials -- so
-- only an open row blocks another.
CREATE UNIQUE INDEX wh_rolls_open_ctn_idx
  ON wh_rolls (catalogue_id, lower(ctn))
  WHERE status <> 'Closed' AND catalogue_id IS NOT NULL AND ctn IS NOT NULL;

CREATE INDEX wh_rolls_status_idx ON wh_rolls (status, received_on DESC);
CREATE INDEX wh_rolls_job_idx ON wh_rolls (job_order_id) WHERE job_order_id IS NOT NULL;

/* ========================================================== batches === */
-- One job order is reported several times as production finishes, which is why
-- this is a table rather than more columns on the job order.

CREATE TABLE wh_roll_batches (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_order_id      uuid NOT NULL REFERENCES wh_job_orders(id),

  -- Scoped to the job order and allocated as max + 1 under the parent's
  -- FOR UPDATE, so there is no counter anywhere that can drift out of step
  -- with the rows. The unique constraint is what makes that safe.
  batch_no          integer NOT NULL,

  reported_at       timestamptz,
  reported_by       text,
  workshop_total    integer,
  workshop_a        integer,
  workshop_b        integer,
  workshop_c        integer,
  workshop_global   integer,
  workshop_note     text,

  status            text NOT NULL,
  status_domain     text GENERATED ALWAYS AS ('batch') STORED,

  received_on       date,
  received_by       text,
  received_a        integer,
  received_b        integer,
  received_c        integer,
  received_global   integer,
  receiving_note    text,

  flag              text,
  fully_delivered   boolean NOT NULL DEFAULT false,

  legacy_source_row integer,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  UNIQUE (job_order_id, batch_no),
  FOREIGN KEY (status_domain, status) REFERENCES wh_statuses (domain, code)
);

CREATE TRIGGER wh_roll_batches_updated BEFORE UPDATE ON wh_roll_batches
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

/* =================================================== workshop stages === */
-- Cutting, one row per job order.

CREATE TABLE wh_roll_stages (
  job_order_id    uuid PRIMARY KEY REFERENCES wh_job_orders(id),
  cut_started_at  timestamptz,
  cut_started_by  text,
  cut_metres      numeric(12,2),
  cut_ended_at    timestamptz,

  legacy_source_row integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER wh_roll_stages_updated BEFORE UPDATE ON wh_roll_stages
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- A lot of metres released from cutting, followed to the warehouse.
CREATE TABLE wh_roll_lots (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_order_id      uuid NOT NULL REFERENCES wh_job_orders(id),
  lot_no            integer NOT NULL,

  metres            numeric(12,2),
  cut_at            timestamptz,
  cut_by            text,

  production_qty    integer,
  sent_at           timestamptz,
  sent_by           text,

  quality_count     integer,
  quality_at        timestamptz,
  quality_by        text,
  -- What quality found less what production claimed. Kept rather than
  -- reconciled: `Difference` is a sibling of `Counted`, not a step after it,
  -- and the number is the whole point of counting twice.
  difference        integer,

  status            text NOT NULL,
  status_domain     text GENERATED ALWAYS AS ('lot') STORED,

  to_warehouse_at   timestamptz,
  to_warehouse_by   text,
  note              text,

  legacy_source_row integer,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  UNIQUE (job_order_id, lot_no),
  FOREIGN KEY (status_domain, status) REFERENCES wh_statuses (domain, code)
);

CREATE TRIGGER wh_roll_lots_updated BEFORE UPDATE ON wh_roll_lots
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

/* ============================================================= logs === */
-- Append-only, both of them. They are the record of what happened and are
-- never corrected -- a wrong entry is followed by another entry.

CREATE TABLE wh_roll_plan_log (
  id            bigserial PRIMARY KEY,
  at            timestamptz,
  by_email      text,
  by_name       text,
  roll_id       uuid REFERENCES wh_rolls(id),
  legacy_roll   text,
  change        text,
  before_value  text,
  after_value   text,
  op_id         text,
  legacy_source_row integer
);

CREATE INDEX wh_roll_plan_log_roll_idx ON wh_roll_plan_log (roll_id, at DESC);

CREATE TABLE wh_roll_events (
  id            bigserial PRIMARY KEY,
  at            timestamptz,
  action        text,
  by_email      text,
  by_name       text,
  reference     text,
  detail        text,
  op_id         text,
  legacy_source_row integer
);

CREATE INDEX wh_roll_events_at_idx ON wh_roll_events (at DESC);
CREATE INDEX wh_roll_events_reference_idx ON wh_roll_events (reference);

/* ======================================================= provenance === */
-- Which extract run each domain table was last transformed from.
--
-- A rehearsal fills these tables and truncates them again many times before
-- the one run that counts. Without a record of which extract a table came
-- from, a half-finished rehearsal is indistinguishable from a finished one,
-- and the figure somebody reads off it has no provenance at all.

CREATE TABLE wh_transform_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_run_id uuid NOT NULL REFERENCES wh_import_runs(id) ON DELETE CASCADE,
  -- Carried from the import run rather than passed again, so a transform
  -- cannot claim a provenance its source did not have.
  source        text NOT NULL CHECK (source IN ('test', 'production')),
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  status        text NOT NULL DEFAULT 'RUNNING',
  counts        jsonb,
  error         text
);

CREATE INDEX wh_transform_runs_import_idx ON wh_transform_runs (import_run_id);
