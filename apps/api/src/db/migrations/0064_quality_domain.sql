-- 0064_quality_domain.sql
-- Quality, normalised — §2.5 of the implementation plan.
--
-- The plan is blunt about why this one matters:
--
--   *"The `QC Batches` tab stores `lines` and `state` as JSON strings, and the
--   whole quality cycle is read-modify-write on a JSON blob. **That is the one
--   place in this domain where concurrent writes genuinely corrupt data
--   today** — two people confirming rounds on the same batch, last write wins,
--   the other's count gone."*
--
-- Three columns of the sheet hold the entire cycle: `lines` is a JSON array of
-- what was sent and counted, `state` a JSON object of rounds and shortages.
-- Every operation reads the cell, edits the object in memory and writes the
-- whole cell back. Two people doing that at once lose one of the two edits
-- completely, and nothing anywhere records that it happened.
--
-- Rows fix it by construction: two people confirming different rounds touch
-- different rows, and two people confirming the *same* round collide on a
-- primary key instead of silently overwriting each other.

/* ======================================= the status vocabulary ========== */
-- Two domains, because a batch and a round are not the same kind of thing.
--
-- Only `New` and `Cancelled` are ever *stored* for a batch. Everything else a
-- person sees — "With quality", "Waiting for warehouse", "Complete" — is
-- computed from the numbers by the view at the bottom of this file, because
-- the plan requires it: *"Derived status stays derived … That becomes a view
-- or a generated column, not a stored field anybody can set."*

INSERT INTO wh_status_domains (domain, note) VALUES
  ('qc_batch', 'QC Batches column E — the stored part only; the rest is derived'),
  ('qc_round', 'A hand-back round inside a QC batch');

INSERT INTO wh_statuses (domain, code, label, sort_order, is_terminal) VALUES
  ('qc_batch', 'New',       'New',       1, false),
  ('qc_batch', 'Cancelled', 'Cancelled', 2, true),
  ('qc_round', 'Waiting',   'Waiting',   1, false),
  ('qc_round', 'Confirmed', 'Confirmed', 2, true),
  ('qc_round', 'Recalled',  'Recalled',  3, true);

/* ============================================== the batch =============== */

CREATE TABLE wh_qc_batches (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  serial        text NOT NULL UNIQUE,

  -- Which quality cycle: Worood's own (`Q.C`) or the workshop's (`W.Q`).
  -- Two series, two counters, and `wh_serials` already holds both.
  cycle         text NOT NULL CHECK (cycle IN ('Q', 'W')),

  -- The stored status, and only ever one of two values. The rest is derived.
  status        text NOT NULL DEFAULT 'New',
  status_domain text GENERATED ALWAYS AS ('qc_batch') STORED,

  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES core_users(id),
  created_by_name text,

  -- The transfer that sent the stock to quality. Nullable because the
  -- history predates the ledger: a batch backfilled from the sheet may name
  -- a transaction that was never imported, and refusing the batch on that
  -- ground would lose the batch as well.
  source_movement_id uuid REFERENCES wh_movements(id),
  source_tx_ref      text,

  received_at      timestamptz,
  received_by      uuid REFERENCES core_users(id),
  received_by_name text,
  received_comment text,

  -- Whether what arrived differed from what was sent. Stored because it is
  -- a judgement somebody made at the time, not arithmetic we can redo.
  has_difference   boolean NOT NULL DEFAULT false,
  acknowledged_at  timestamptz,
  acknowledged_by  uuid REFERENCES core_users(id),
  acknowledged_by_name text,

  updated_at    timestamptz NOT NULL DEFAULT now(),

  source_tab    text,
  source_row    integer,
  import_run_id uuid REFERENCES wh_import_runs(id),

  FOREIGN KEY (status_domain, status) REFERENCES wh_statuses (domain, code),
  -- Received means received: both halves or neither.
  CONSTRAINT wh_qc_batches_received_complete
    CHECK ((received_at IS NULL) = (received_by_name IS NULL AND received_by IS NULL))
);

CREATE INDEX wh_qc_batches_cycle_idx ON wh_qc_batches (cycle, created_at DESC);
CREATE INDEX wh_qc_batches_status_idx ON wh_qc_batches (status);

CREATE TRIGGER wh_qc_batches_updated BEFORE UPDATE ON wh_qc_batches
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

/* ============================================== the lines =============== */
-- One row per item in the batch. This is the JSON array, unpacked.
--
-- `got` is nullable and that is the point: null means quality has not counted
-- it yet, which is different from counting zero. The blob could not tell
-- those apart.

CREATE TABLE wh_qc_lines (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id  uuid NOT NULL REFERENCES wh_qc_batches(id) ON DELETE CASCADE,
  item_id   uuid NOT NULL REFERENCES cat_items(id),

  sent      integer NOT NULL,
  got       integer,
  done      integer NOT NULL DEFAULT 0,
  short     integer NOT NULL DEFAULT 0,

  UNIQUE (batch_id, item_id),

  -- Quantities are counts of physical things.
  CONSTRAINT wh_qc_lines_non_negative
    CHECK (sent >= 0 AND COALESCE(got, 0) >= 0 AND done >= 0 AND short >= 0)
);

CREATE INDEX wh_qc_lines_batch_idx ON wh_qc_lines (batch_id);
CREATE INDEX wh_qc_lines_item_idx ON wh_qc_lines (item_id);

COMMENT ON COLUMN wh_qc_lines.got IS
  'What quality counted on arrival. NULL means not yet counted, which is not '
  'the same as counted zero — a distinction the JSON blob could not make.';

/* ============================================== the rounds ============== */
-- A hand-back: quality returns some of what it holds to the warehouse, and
-- the warehouse confirms what it actually received.
--
-- `UNIQUE (batch_id, round_no)` is the fix for the corruption the plan
-- describes. Two people confirming the same round now collide on a key; two
-- confirming different rounds do not touch each other at all.

CREATE TABLE wh_qc_rounds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id      uuid NOT NULL REFERENCES wh_qc_batches(id) ON DELETE CASCADE,
  round_no      integer NOT NULL CHECK (round_no >= 1),

  status        text NOT NULL DEFAULT 'Waiting',
  status_domain text GENERATED ALWAYS AS ('qc_round') STORED,

  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES core_users(id),
  created_by_name text,

  done_at       timestamptz,
  done_by       uuid REFERENCES core_users(id),
  done_by_name  text,
  note          text,

  UNIQUE (batch_id, round_no),
  FOREIGN KEY (status_domain, status) REFERENCES wh_statuses (domain, code),
  -- A round that is finished says when and by whom; one that is waiting
  -- says neither.
  CONSTRAINT wh_qc_rounds_done_complete
    CHECK ((status = 'Waiting') = (done_at IS NULL))
);

CREATE INDEX wh_qc_rounds_batch_idx ON wh_qc_rounds (batch_id, round_no);

/* ========================================= the lines of a round ========= */

CREATE TABLE wh_qc_round_lines (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id     uuid NOT NULL REFERENCES wh_qc_rounds(id) ON DELETE CASCADE,
  item_id      uuid NOT NULL REFERENCES cat_items(id),

  -- Where the stock is going back to. A hand-back names a destination and
  -- the destination has to be real.
  warehouse_id uuid NOT NULL REFERENCES wh_warehouses(id),
  location_id  uuid REFERENCES wh_locations(id),

  planned_qty  integer NOT NULL CHECK (planned_qty >= 0),
  -- What the warehouse actually took. NULL until confirmed.
  actual_qty   integer CHECK (actual_qty IS NULL OR actual_qty >= 0),

  UNIQUE (round_id, item_id),
  FOREIGN KEY (location_id, warehouse_id)
    REFERENCES wh_locations (id, warehouse_id)
);

CREATE INDEX wh_qc_round_lines_round_idx ON wh_qc_round_lines (round_id);

/* ============================================ the derived status ======== */
-- `qcStatus_` in the Apps Script, and `statusOf` in `qc.service.ts`, as a view.
--
-- The plan: *"Derived status stays derived — `qcStatus_` computes it from the
-- numbers so it can never disagree with them."* A stored label drifts the
-- first time somebody edits a line; a computed one cannot.
--
-- The order of the tests is the behaviour, copied from the service:
--
--   Cancelled            the stored status says so, and nothing overrides it
--   New                  nothing has been received yet
--   Waiting for warehouse  a hand-back is out and unconfirmed
--   With quality         something counted is neither handed back nor written off
--   Complete             nothing left

CREATE VIEW wh_qc_batch_status AS
SELECT b.id AS batch_id,
       b.serial,
       b.cycle,
       b.status AS stored_status,
       COALESCE(l.lines, 0)        AS line_count,
       COALESCE(l.sent, 0)         AS total_sent,
       l.got                       AS total_got,
       COALESCE(l.done, 0)         AS total_done,
       COALESCE(l.short, 0)        AS total_short,
       COALESCE(l.outstanding, 0)  AS outstanding,
       COALESCE(r.waiting, 0)      AS rounds_waiting,
       CASE
         WHEN b.status = 'Cancelled'        THEN 'Cancelled'
         WHEN b.received_at IS NULL         THEN 'New'
         WHEN COALESCE(r.waiting, 0) > 0    THEN 'Waiting for warehouse'
         WHEN COALESCE(l.outstanding, 0) > 0 THEN 'With quality'
         ELSE 'Complete'
       END AS status
  FROM wh_qc_batches b
  LEFT JOIN (
    SELECT batch_id,
           count(*)                                        AS lines,
           SUM(sent)                                       AS sent,
           SUM(got)                                        AS got,
           SUM(done)                                       AS done,
           SUM(short)                                      AS short,
           -- The service's `left`: what quality counted, less what has been
           -- handed back and less what is written off, never below zero per
           -- line.
           SUM(GREATEST(0, COALESCE(got, 0) - done - short)) AS outstanding
      FROM wh_qc_lines GROUP BY batch_id
  ) l ON l.batch_id = b.id
  LEFT JOIN (
    SELECT batch_id, count(*) FILTER (WHERE status = 'Waiting') AS waiting
      FROM wh_qc_rounds GROUP BY batch_id
  ) r ON r.batch_id = b.id;

COMMENT ON VIEW wh_qc_batch_status IS
  'The status a person sees, computed from the numbers rather than stored, so '
  'it cannot disagree with them. Mirrors statusOf() in qc.service.ts and '
  'qcStatus_ in the Apps Script.';
