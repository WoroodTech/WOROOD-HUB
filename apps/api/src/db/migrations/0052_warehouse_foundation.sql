-- 0052_warehouse_foundation.sql
-- Warehouse on PostgreSQL, tier 0: the things everything else references.
--
-- This is the first migration of the move off Google Sheets. Nothing here
-- changes how the module behaves today: the Sheet remains the source of truth
-- until the cutover, and these tables sit empty beside it until the backfill
-- fills them. 0047's queue and cache are untouched and keep running.
--
-- Six groups:
--   places      - warehouses and the locations inside them, which were a
--                 hard-coded map in tabs.ts and are now rows
--   reference   - settings, costs, the roll catalogue
--   vocabulary  - the statuses each workflow may hold, and the moves between
--                 them, seeded from the existing values and closed to users
--   serials     - one counter per numbered series, allocated transactionally
--   operations  - idempotency keys, so a retried request writes once
--   staging     - wh_import_*, where the Sheet is read into before transform
--
-- The staging tables are development tooling. They are populated from the Test
-- Sheet during rehearsals and from the Real Sheet once, at the production
-- backfill. Nothing reads them at runtime.

/* ======================================================== places === */
-- WAREHOUSE_LOCATIONS in tabs.ts is a constant, so adding a location is a
-- deployment. It is also five literals ('WH-01', 'WH-02') spread across the
-- services, which is how a warehouse comes to mean different things in
-- different files. Flags carry the meaning instead: what is a receiving
-- warehouse is a property of the row, not a string comparison.

CREATE TABLE wh_warehouses (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text NOT NULL UNIQUE,
  name          text NOT NULL,
  name_ar       text,

  -- Where a supplier delivery lands. Exactly one row has this.
  is_receiving  boolean NOT NULL DEFAULT false,
  -- Counted as stock the business can sell.
  is_sellable   boolean NOT NULL DEFAULT false,
  -- A staging step rather than a destination: stock passes through and is
  -- expected to leave again.
  is_staging    boolean NOT NULL DEFAULT false,

  sort_order    integer NOT NULL DEFAULT 0,
  -- Retired, not deleted: movements from years ago still point here.
  retired_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER wh_warehouses_updated BEFORE UPDATE ON wh_warehouses
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- One receiving warehouse, enforced rather than assumed. The transactions
-- service overrides whatever warehouse a Receiving names with this one; if two
-- rows claimed it the override would be arbitrary.
CREATE UNIQUE INDEX wh_warehouses_receiving_idx
  ON wh_warehouses (is_receiving) WHERE is_receiving AND retired_at IS NULL;

CREATE TABLE wh_locations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id  uuid NOT NULL REFERENCES wh_warehouses(id),
  name          text NOT NULL,
  name_ar       text,
  sort_order    integer NOT NULL DEFAULT 0,
  retired_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (warehouse_id, name)
);

CREATE TRIGGER wh_locations_updated BEFORE UPDATE ON wh_locations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE INDEX wh_locations_warehouse_idx
  ON wh_locations (warehouse_id) WHERE retired_at IS NULL;

-- Seeded from WAREHOUSE_PURPOSE in tabs.ts, whose words these are. No
-- warehouse name is invented here.
--
-- is_staging is WH-03 alone, and only because tabs.ts says so in as many
-- words: rlPostStock_ books a workshop receipt into WH-03 and then transfers
-- everything out of it again, so it is a step rather than a destination.
-- Nothing in the module describes WH-05 that way, so it is not marked.
INSERT INTO wh_warehouses (code, name, is_receiving, is_sellable, is_staging, sort_order) VALUES
  ('WH-01', 'Receiving', true,  false, false, 1),
  ('WH-02', 'Sellable',  false, true,  false, 2),
  ('WH-03', 'Store',     false, false, true,  3),
  ('WH-04', 'Workshop',  false, false, false, 4),
  ('WH-05', 'Quality',   false, false, false, 5)
ON CONFLICT (code) DO NOTHING;

-- RETIRED_WAREHOUSES -- the Apps Script's own WH_HIDE -- seeded retired.
--
-- These are not live places and nothing may be posted into them, but the
-- ledger holds years of rows that name them, and the backfill has to land
-- every one of those rows somewhere. Without these the historical import
-- fails its foreign key on the first WH-06 movement it meets, and the only
-- ways out would be to drop the row or to invent a warehouse during the
-- backfill -- which is exactly the silent data loss the plan forbids.
--
-- retired_at is what `counts()` means: excluded from every total, still
-- visible on an item card, because somebody looking for a piece wants to be
-- told it is in WH-06 rather than told it does not exist. The timestamp is
-- the migration's own clock -- these were retired before this table existed
-- and no earlier date is recorded anywhere.
INSERT INTO wh_warehouses (code, name, sort_order, retired_at) VALUES
  ('WH-06',               'WH-06 (retired)',       6,  now()),
  ('WH-07',               'WH-07 (retired)',       7,  now()),
  ('WH-08',               'WH-08 (retired)',       8,  now()),
  ('WH-09',               'WH-09 (retired)',       9,  now()),
  ('BAZZAR',              'Bazaar (retired)',      10, now()),
  ('Global',              'Global (retired)',      11, now()),
  ('WH-05 (Old Transit)', 'Old transit (retired)', 12, now())
ON CONFLICT (code) DO NOTHING;

-- WAREHOUSE_LOCATIONS exactly as it stands: ten locations across three
-- warehouses. WH-01 and WH-03 have none, which is not an omission.
--
-- Return Check belongs to WH-05 and to no other warehouse. transactions.ts
-- forces a return into WH-05 onto it -- `dto.location = RETURN_LOCATION` --
-- because the other two shelves there are quality cycles a return has not
-- entered. Putting it under WH-02 instead would make that assignment name a
-- location that does not exist in the warehouse it is being written to.
INSERT INTO wh_locations (warehouse_id, name, sort_order)
SELECT w.id, l.name, l.ord
  FROM wh_warehouses w
  JOIN (VALUES
    ('WH-02', 'Local',             1),
    ('WH-02', 'Global',            2),
    ('WH-04', 'B',                 1),
    ('WH-04', 'C',                 2),
    ('WH-04', 'Sewing',            3),
    ('WH-04', 'Hold for Revision', 4),
    ('WH-04', 'Photoshots',        5),
    ('WH-05', 'Worood Quality',    1),
    ('WH-05', 'Workshop Quality',  2),
    ('WH-05', 'Return Check',      3)
  ) AS l(wh, name, ord) ON l.wh = w.code
ON CONFLICT (warehouse_id, name) DO NOTHING;

/* ===================================================== reference === */

CREATE TABLE wh_settings (
  key         text PRIMARY KEY,
  value       numeric(18,4) NOT NULL,
  updated_by  uuid REFERENCES core_users(id),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- RL_DEFAULTS, unchanged. unitsPerMeter is 1.43 because the workshop sheet
-- yields 286 units from 200 m; the rest are reconciliation thresholds.
INSERT INTO wh_settings (key, value) VALUES
  ('unitsPerMeter', 1.43),
  ('shortagePct',   5),
  ('checkPct',      2),
  ('wastePct',      5),
  ('overdueDays',   14)
ON CONFLICT (key) DO NOTHING;

-- Separate from settings because these are money and admin-only, and because
-- the monthly keys (sal_2026-03) are an open set while settings are five
-- fixed names.
CREATE TABLE wh_costs (
  key         text PRIMARY KEY,
  value       numeric(18,4) NOT NULL,
  updated_by  uuid REFERENCES core_users(id),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO wh_costs (key, value) VALUES
  ('rent',      75000),
  ('utilities',  7500),
  ('fabric',      168)
ON CONFLICT (key) DO NOTHING;

-- The fabrics a roll may be. NOT the item catalogue: a roll is a fabric and an
-- item is a finished product, and the Sheet keeps them apart. The Item Master
-- is a separate domain and is not designed yet.
CREATE TABLE wh_roll_catalogue (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  retired_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER wh_roll_catalogue_updated BEFORE UPDATE ON wh_roll_catalogue
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

/* ==================================================== vocabulary === */
-- Statuses as reference tables rather than CHECK constraints.
--
-- The difference matters here more than it usually would. The portal spent
-- months filtering on status words the sheet never wrote - 'Received' against
-- a register full of 'In stock', 'Issued' against 'At workshop' - and a
-- mismatch of that kind is silent: a filter matches nothing and the screen
-- shows an empty table that looks like an empty warehouse. A foreign key makes
-- the same mistake a constraint violation at the moment it is written.
--
-- These are closed. There is no endpoint, no screen and no permission that
-- creates a status; a new one is a code change and a migration, as it is
-- today. The table is a vocabulary, not a feature.

CREATE TABLE wh_status_domains (
  domain  text PRIMARY KEY,
  note    text NOT NULL
);

INSERT INTO wh_status_domains (domain, note) VALUES
  ('roll',      'Rolls Register column H'),
  ('job_order', 'Rolls Workshop column O'),
  ('batch',     'Rolls Batches column J'),
  ('lot',       'Rolls Lots column M');

CREATE TABLE wh_statuses (
  domain       text NOT NULL REFERENCES wh_status_domains(domain),
  code         text NOT NULL,
  label        text NOT NULL,
  label_ar     text,
  sort_order   integer NOT NULL DEFAULT 0,
  -- Nothing follows a terminal status.
  is_terminal  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (domain, code)
);

-- The sheet's own words, exactly. Not one value is invented, renamed or
-- tidied: these strings are compared against years of existing rows.
--
-- label_ar is taken from AR_TEXT in apps/web/src/lib/i18n.ts, which is where
-- this module's Arabic already lives and what the screens already render. A
-- second Arabic wording held here would put two different words for one
-- status in front of the same reader, which is the whole failure this table
-- exists to prevent, moved one language across. 'Counted' has no entry there
-- and gets none here: a status nobody has translated is left untranslated
-- rather than given a guess that then looks authoritative.
INSERT INTO wh_statuses (domain, code, label, label_ar, sort_order, is_terminal) VALUES
  ('roll', 'In stock',    'In stock',    'في المخزن',         1, false),
  ('roll', 'Planned',     'Planned',     'مخططة',             2, false),
  ('roll', 'Handed over', 'Handed over', 'تم التسليم للورشة', 3, false),
  ('roll', 'At workshop', 'At workshop', 'في الورشة',         4, false),
  ('roll', 'Delivered',   'Delivered',   'تم التسليم',        5, false),
  ('roll', 'Closed',      'Closed',      'مغلق',              6, true),

  ('job_order', 'At workshop', 'At workshop', 'في الورشة',    1, false),
  ('job_order', 'Delivered',   'Delivered',   'تم التسليم',   2, false),
  ('job_order', 'Closed',      'Closed',      'مغلق',         3, true),

  ('batch', 'Reported', 'Reported', 'تم التقرير',  1, false),
  ('batch', 'Received', 'Received', 'تم الاستلام', 2, true),

  ('lot', 'Production', 'Production', 'الإنتاج', 1, false),
  ('lot', 'Quality',    'Quality',    'الجودة',  2, false),
  ('lot', 'Counted',    'Counted',    NULL,      3, false),
  -- A sibling of Counted, not a step after it: quality has counted either
  -- way, and the difference is what it found. The portal wrote 'Counted'
  -- whichever way it went, so the disagreement vanished on recording.
  ('lot', 'Difference', 'Difference', 'الفرق',   4, false),
  ('lot', 'Warehouse',  'Warehouse',  'المخزن',  5, true);

CREATE TABLE wh_status_transitions (
  domain     text NOT NULL,
  from_code  text NOT NULL,
  to_code    text NOT NULL,
  PRIMARY KEY (domain, from_code, to_code),
  FOREIGN KEY (domain, from_code) REFERENCES wh_statuses (domain, code),
  FOREIGN KEY (domain, to_code)   REFERENCES wh_statuses (domain, code)
);

-- ROLL_NEXT and LOT_NEXT as they stand, plus the job order and batch moves
-- the services already enforce. A backstop behind assertCanMoveTo, not a
-- replacement for it: the service keeps its message and its permission check,
-- because a constraint violation is a worse error than a written one.
INSERT INTO wh_status_transitions (domain, from_code, to_code) VALUES
  ('roll', 'In stock',    'Planned'),
  ('roll', 'In stock',    'Handed over'),
  ('roll', 'Planned',     'Handed over'),
  -- Planning moves no fabric, so it is the one step that undoes freely.
  ('roll', 'Planned',     'In stock'),
  ('roll', 'Handed over', 'At workshop'),
  ('roll', 'At workshop', 'Delivered'),
  ('roll', 'Delivered',   'Closed'),

  ('job_order', 'At workshop', 'Delivered'),
  ('job_order', 'Delivered',   'Closed'),

  ('batch', 'Reported', 'Received'),

  ('lot', 'Production', 'Quality'),
  ('lot', 'Quality',    'Counted'),
  ('lot', 'Quality',    'Difference'),
  ('lot', 'Counted',    'Warehouse'),
  ('lot', 'Difference', 'Warehouse');

/* ======================================================= serials === */
-- One counter per numbered series.
--
-- next_value is THE NEXT NUMBER TO ALLOCATE, not the last one issued. The
-- allocator is a single statement:
--
--   UPDATE wh_serials AS s SET next_value = s.next_value + 1
--    WHERE scope = $1 RETURNING s.next_value - 1 AS allocated;
--
-- RETURNING evaluates against the post-update row, so `- 1` recovers the
-- value just claimed. The row lock is held until the transaction ends, so a
-- rolled-back operation does not consume a number - which is the whole reason
-- this is a table and not a sequence. nextval() is deliberately
-- non-transactional, and these serials are read off printed paper where a gap
-- is a question somebody has to answer.
--
-- Every serial column also carries a unique constraint. If an allocator is
-- ever bypassed - a script, a backfill, a future endpoint - the database
-- refuses rather than producing two J.O 007s.

CREATE TABLE wh_serials (
  scope       text PRIMARY KEY,
  prefix      text NOT NULL DEFAULT '',
  -- Zero padding, widened rather than truncated when a series outgrows it:
  -- R000418 follows R000417, and R999999 is followed by R1000000.
  pad_width   integer NOT NULL DEFAULT 0,
  next_value  bigint NOT NULL DEFAULT 1 CHECK (next_value >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER wh_serials_updated BEFORE UPDATE ON wh_serials
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Seeded at 1 here and re-seeded to MAX + 1 by the backfill, per series. An
-- empty system starts at 1, which is what these values mean.
--
-- Batch number and lot number are deliberately absent: they are scoped to a
-- job order and derived live as max + 1 under the parent's FOR UPDATE, so
-- there is no counter to drift out of step with the rows.
INSERT INTO wh_serials (scope, prefix, pad_width, next_value) VALUES
  ('roll',       'R',    6, 1),
  -- J.O only. The workshop's own WS#### serials are preserved and never
  -- extended, so they must not perturb this series.
  ('job_order',  'J.O ', 3, 1),
  ('handover',   'W.R ', 3, 1),
  ('receiving',  'R.O ', 3, 1),
  ('qc:Q',       'Q.C ', 3, 1),
  ('qc:W',       'W.Q ', 3, 1),
  ('patch_log',  '',     0, 1)
ON CONFLICT (scope) DO NOTHING;

/* ==================================================== operations === */
-- Idempotency. A retried request writes once and returns what the first
-- attempt returned.
--
-- This replaces two things: the opId carried in wh_sheet_events, and the
-- Apps Script's rlSeen_, which scans the last 500 log rows on every write.
-- A unique index answers the same question without reading anything.

CREATE TABLE wh_operations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  op_id       text NOT NULL UNIQUE,
  kind        text NOT NULL,
  actor_id    uuid REFERENCES core_users(id),
  payload     jsonb,
  result      jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX wh_operations_kind_idx ON wh_operations (kind, created_at DESC);

/* ======================================================= staging === */
-- Where the Sheet is read into, before anything is interpreted.
--
-- Raw and untyped on purpose: every cell arrives as text in a jsonb array with
-- its source row number, so the extractor cannot fail on a value the transform
-- has not been taught yet. Parsing, validating and deciding happen later,
-- against data already safely out of Google.
--
-- Re-runnable: a second extract of the same tab replaces the first.
--
-- DEVELOPMENT TOOLING. These tables hold Test Sheet data during rehearsals and
-- Real Sheet data once, at the production backfill. Nothing reads them at
-- runtime, and the extractor refuses a production target without an explicit
-- flag that is only set at that step.

CREATE TABLE wh_import_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 'test' or 'production'. The production backfill runs exactly once and
  -- every rehearsal before it is marked test, so a figure can never be quoted
  -- as a baseline without its provenance.
  source        text NOT NULL CHECK (source IN ('test', 'production')),
  spreadsheet_id text NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  status        text NOT NULL DEFAULT 'RUNNING',
  error         text,
  started_by    uuid REFERENCES core_users(id)
);

CREATE TABLE wh_import_rows (
  id          bigserial PRIMARY KEY,
  run_id      uuid NOT NULL REFERENCES wh_import_runs(id) ON DELETE CASCADE,
  tab         text NOT NULL,
  -- The row's position in the sheet, 1-based including the header, so a
  -- problem found in transform can be pointed at in the original.
  source_row  integer NOT NULL,
  cells       jsonb NOT NULL,
  UNIQUE (run_id, tab, source_row)
);

CREATE INDEX wh_import_rows_tab_idx ON wh_import_rows (run_id, tab, source_row);

-- Rows the transform could not place, kept whole rather than dropped. A row
-- here is a decision waiting to be made, not data that has been lost.
CREATE TABLE wh_import_quarantine (
  id          bigserial PRIMARY KEY,
  run_id      uuid NOT NULL REFERENCES wh_import_runs(id) ON DELETE CASCADE,
  tab         text NOT NULL,
  source_row  integer NOT NULL,
  reason      text NOT NULL,
  detail      jsonb,
  cells       jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX wh_import_quarantine_run_idx
  ON wh_import_quarantine (run_id, tab, reason);