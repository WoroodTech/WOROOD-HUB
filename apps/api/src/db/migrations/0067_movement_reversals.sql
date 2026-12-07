-- 0067 — corrections to the ledger, and the rule that keeps them honest.
--
-- `wh_movements` is append-only: a movement is never updated and never
-- deleted, and a correction is a **new** movement with `reversal_of` set.
-- 0063 provided the column and said so; this is the constraint that makes it
-- a guarantee rather than a convention, and the view that lets reconciliation
-- and reporting read corrections by their **net** effect rather than by the
-- number of rows involved.
--
-- Approved 2026-12-03: deleting an approved movement creates a reversal;
-- editing one creates a reversal **and** a corrected movement; neither ever
-- touches the original row.

-- ------------------------------------------------- one reversal, ever --
--
-- The invariant the whole correction path rests on.
--
-- Without it, applying an approval twice -- a retry, a double-click reaching
-- two workers, a script run again -- reverses the same movement a second
-- time and takes the stock out twice. The quantity is right in neither the
-- ledger nor the projection, and nothing says which of the two reversals was
-- the mistake.
--
-- Partial, because almost every movement has a null here and nulls do not
-- collide in a unique index anyway; the partial form says the intent out
-- loud and keeps the index small.
--
-- An EDIT applied twice over time is not a collision: the second edit
-- reverses the **replacement**, which is a different row with its own null
-- `reversal_of`. That is exactly right -- the chain of corrections is
-- readable, and each link is reversed once.
CREATE UNIQUE INDEX wh_movements_one_reversal_idx
  ON wh_movements (reversal_of) WHERE reversal_of IS NOT NULL;

COMMENT ON INDEX wh_movements_one_reversal_idx IS
  'A movement is reversed at most once. Applying a correction twice would '
  'take the stock out twice, and nothing afterwards could say which of the '
  'two reversals was the mistake.';

-- A row cannot reverse itself. Unreachable through the service, and the kind
-- of thing a hand-written UPDATE does at two in the morning.
ALTER TABLE wh_movements
  ADD CONSTRAINT wh_movements_reversal_not_self
  CHECK (reversal_of IS NULL OR reversal_of <> id);

-- ----------------------------------------------- reading corrections --
--
-- What reconciliation and every report should read instead of counting rows.
--
-- A correction turns one movement into three: the original, its reversal,
-- and (for an edit) the replacement. The **stock activity** is still one
-- movement's worth -- the original and its reversal cancel exactly -- and a
-- report that counts rows instead of quantities shows three times the
-- traffic and no change in stock, which is the opposite of what happened.
--
-- `net_qty` is the signed effect each row has on a balance. Summing it over
-- any set of rows is the stock that moved, reversals included and correctly
-- cancelled.
CREATE VIEW wh_movement_effects AS
SELECT m.id,
       m.business_date,
       m.item_id,
       m.warehouse_id,
       m.location_id,
       m.kind,
       m.qty_in,
       m.qty_out,
       (m.qty_in - m.qty_out)            AS net_qty,
       m.reversal_of,
       -- What this row is, for a report that wants to say so.
       CASE
         WHEN m.reversal_of IS NOT NULL THEN 'reversal'
         WHEN EXISTS (SELECT 1 FROM wh_movements r WHERE r.reversal_of = m.id)
           THEN 'reversed'
         ELSE 'movement'
       END                               AS role,
       -- A reversed movement and its reversal are both history: together
       -- they move nothing, and a report of activity should say so rather
       -- than count them twice.
       (m.reversal_of IS NULL
        AND NOT EXISTS (SELECT 1 FROM wh_movements r WHERE r.reversal_of = m.id))
                                         AS is_live,
       m.source_tab,
       m.source_row,
       m.posted_at
  FROM wh_movements m;

COMMENT ON VIEW wh_movement_effects IS
  'Movements with their signed effect on a balance and whether they are '
  'still live. A correction adds rows and changes no stock; read net_qty, '
  'not the row count.';

-- --------------------------------------------- what a correction was --
--
-- One row per correction, with the original beside its replacement, so the
-- change log a manager reads does not have to be reassembled from three
-- tables every time.
--
-- Built from `wh_approvals` rather than kept as its own log: the approval
-- already holds who asked, who decided, when and why, and a second copy of
-- that is a second thing to keep in step. The Sheet's `App Change Log` tab
-- is what this replaces.
CREATE VIEW wh_movement_corrections AS
SELECT a.id                         AS approval_id,
       a.kind,
       a.status,
       a.reason,
       a.requested_at,
       a.requested_by,
       a.decided_at,
       a.decided_by,
       a.decision_note,
       orig.id                      AS original_id,
       orig.business_date           AS original_date,
       orig.kind                    AS original_kind,
       orig.qty_in                  AS original_in,
       orig.qty_out                 AS original_out,
       rev.id                       AS reversal_id,
       repl.id                      AS replacement_id,
       repl.qty_in                  AS replacement_in,
       repl.qty_out                 AS replacement_out
  FROM wh_approvals a
  LEFT JOIN wh_movements orig
         ON a.target_ref ~ '^[0-9a-fA-F-]{36}$'
        AND orig.id = a.target_ref::uuid
  LEFT JOIN wh_movements rev  ON rev.reversal_of = orig.id
  -- The replacement an EDIT wrote: recorded on the approval when it is
  -- applied, because nothing on the movement itself points back to it.
  LEFT JOIN wh_movements repl
         ON a.payload->>'replacementId' ~ '^[0-9a-fA-F-]{36}$'
        AND repl.id = (a.payload->>'replacementId')::uuid;

COMMENT ON VIEW wh_movement_corrections IS
  'Every approved correction: the original, its reversal, and the '
  'replacement an edit wrote, with who asked and who decided. Replaces the '
  'Sheet''s App Change Log tab.';
