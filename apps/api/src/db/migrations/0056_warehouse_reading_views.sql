-- 0056_warehouse_reading_views.sql
-- The two reading tabs, as views.
--
-- `Rolls Tracker` and `Rolls Receipts` are the only two of the twenty tabs
-- that are not data. Nothing is ever typed into them: `refreshReadingTabs`
-- rebuilds both from the register, the workshop and the batches after every
-- single write. That is seven Google round-trips on the request thread, on
-- every write, to recompute something that was already derivable -- and they
-- went stale the moment anybody used the portal instead of the Apps Script,
-- because only one of the two systems was rebuilding them.
--
-- As views they cannot go stale and cost nothing to maintain. This is the
-- single clearest win in §4's deletion list, and it is available now because
-- neither view touches an item: both are built from rolls, job orders and
-- batches, all of which are already migrated (§1.3).
--
-- Column names are the sheet's own headers, so somebody reading the view
-- recognises what they are looking at.

/* ============================================== the stage vocabulary === */
-- How a roll's status reads to somebody looking at the tracker.
--
-- `ROLL_STAGE_WORDS` in tabs.ts: a second vocabulary over the same six
-- statuses -- `In stock` is shown as "In warehouse", `Delivered` as
-- "Complete - all received". It belongs beside the statuses rather than
-- inside the view, for the same reason the statuses are a table and not a
-- CHECK: a vocabulary spelled out in one place cannot drift from itself.

ALTER TABLE wh_statuses ADD COLUMN tracker_label text;

UPDATE wh_statuses SET tracker_label = v.label
  FROM (VALUES
    ('In stock',    'In warehouse'),
    ('Planned',     'Planned for workshop'),
    ('Handed over', 'Handed to workshop'),
    ('At workshop', 'At workshop'),
    ('Delivered',   'Complete — all received'),
    ('Closed',      'Complete — closed')
  ) AS v(code, label)
 WHERE wh_statuses.domain = 'roll' AND wh_statuses.code = v.code;

/* ==================================================== rolls tracker === */
-- One row per roll, from the supplier to the end.
--
-- The batch figures are aggregated per job order, not per roll, because that
-- is what the sheet does and what the business means: a job order can carry
-- several rolls and production is reported against the job order. A roll
-- sharing a job order with another therefore shows that job order's totals,
-- exactly as the tab does today.

CREATE VIEW wh_rolls_tracker AS
WITH batch_totals AS (
  SELECT job_order_id,
         SUM(COALESCE(workshop_total, 0))                      AS workshop_reported,
         SUM(COALESCE(received_a,0) + COALESCE(received_b,0)
             + COALESCE(received_c,0))
           FILTER (WHERE status = 'Received')                  AS received_back,
         COUNT(*) FILTER (WHERE status = 'Received')           AS receipts,
         MAX(received_on) FILTER (WHERE status = 'Received')   AS last_receipt_on
    FROM wh_roll_batches
   GROUP BY job_order_id
)
SELECT
  r.id                                        AS roll_id,
  r.roll_no                                   AS "Roll ID",
  COALESCE(c.name, r.legacy_name)             AS "Roll (Top) Name",
  COALESCE(c.code, r.legacy_code)             AS "Roll Code",
  r.ctn                                       AS "Supplier CTN",
  r.po_number                                 AS "P.O (Q.D)",
  r.metres                                    AS "Meters",
  r.received_on                               AS "Received On",
  r.received_by                               AS "Received By",
  COALESCE(s.tracker_label, r.status)         AS "Stage",
  j.serial                                    AS "Operation Order (J.O)",
  r.issued_on                                 AS "Sent to Workshop On",
  r.expected_units                            AS "Expected Units",
  COALESCE(b.workshop_reported, 0)            AS "Workshop Reported (Units)",
  COALESCE(b.received_back, 0)                AS "Received Back (Units)",
  COALESCE(b.receipts, 0)                     AS "Receipts",
  b.last_receipt_on                           AS "Last Receipt On",
  -- What the workshop still owes. Negative means more came back than was
  -- expected, which happens and is worth seeing rather than clamping to nil.
  COALESCE(r.expected_units, 0)
    - COALESCE(b.received_back, 0)            AS "Still Out (Units)",
  j.delivered_on                              AS "Completed On",
  r.note                                      AS "Note"
FROM wh_rolls r
LEFT JOIN wh_roll_catalogue c ON c.id = r.catalogue_id
LEFT JOIN wh_job_orders j     ON j.id = r.job_order_id
LEFT JOIN batch_totals b      ON b.job_order_id = r.job_order_id
LEFT JOIN wh_statuses s       ON s.domain = 'roll' AND s.code = r.status;

COMMENT ON VIEW wh_rolls_tracker IS
  'Replaces the Rolls Tracker tab, which was rebuilt from the register on '
  'every write. Derived, never written.';

/* =================================================== rolls receipts === */
-- One row per batch the warehouse has received.
--
-- `Running Total Received` is the figure the tab is really for: how much of a
-- job order has come back by the time of each receipt, in the order the
-- receipts happened. A window function does in one pass what the Apps Script
-- rebuilt the whole tab to express.

CREATE VIEW wh_rolls_receipts AS
SELECT
  b.id                                        AS batch_id,
  b.received_on                               AS "Received On",
  j.serial                                    AS "Operation Order (J.O)",
  -- A job order can carry several rolls; the sheet names them together.
  (SELECT string_agg(COALESCE(c2.name, r2.legacy_name), ', ' ORDER BY r2.roll_no)
     FROM wh_rolls r2
     LEFT JOIN wh_roll_catalogue c2 ON c2.id = r2.catalogue_id
    WHERE r2.job_order_id = j.id)             AS "Roll (Top) Name",
  (SELECT string_agg(r3.ctn, ', ' ORDER BY r3.roll_no)
     FROM wh_rolls r3 WHERE r3.job_order_id = j.id) AS "Supplier CTN",
  b.batch_no                                  AS "Batch #",
  b.workshop_total                            AS "Workshop Reported (Units)",
  b.received_a                                AS "Received A (A+ & A)",
  b.received_b                                AS "Received B",
  b.received_c                                AS "Received C",
  COALESCE(b.received_a,0) + COALESCE(b.received_b,0)
    + COALESCE(b.received_c,0)                AS "Received Total",
  -- What the warehouse counted less what the workshop said. Kept, not
  -- reconciled away: the disagreement is the thing anybody reading this
  -- wants to see.
  (COALESCE(b.received_a,0) + COALESCE(b.received_b,0)
     + COALESCE(b.received_c,0)) - COALESCE(b.workshop_total,0)
                                              AS "Difference vs Reported",
  SUM(COALESCE(b.received_a,0) + COALESCE(b.received_b,0)
      + COALESCE(b.received_c,0))
    FILTER (WHERE b.status = 'Received')
    OVER (PARTITION BY b.job_order_id
          ORDER BY b.received_on NULLS LAST, b.batch_no
          ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
                                              AS "Running Total Received",
  j.expected_units                            AS "Expected Units",
  j.status                                    AS "Job Status",
  b.received_by                               AS "Received By",
  b.status                                    AS "Status",
  b.receiving_note                            AS "Note"
FROM wh_roll_batches b
JOIN wh_job_orders j ON j.id = b.job_order_id;

COMMENT ON VIEW wh_rolls_receipts IS
  'Replaces the Rolls Receipts tab. One row per batch received, with the '
  'running total per job order. Derived, never written.';
