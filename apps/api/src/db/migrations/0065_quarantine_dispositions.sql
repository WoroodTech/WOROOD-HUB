-- 0065 — a decision record for quarantined rows.
--
-- `reconcile.ts` says in its own comment that "the run is not clean until it
-- is nil or every row in it has been decided", and until now there was no
-- way to record that a row HAD been decided. So a row somebody looked at,
-- understood and consciously set aside was indistinguishable from a row
-- nobody had opened, and the only way to make the gate green was to delete
-- the evidence. That is the opposite of what quarantine is for.
--
-- This gives the decision somewhere to live, beside the row rather than
-- instead of it. Nothing in `wh_import_quarantine` is modified or removed by
-- deciding: the cells stay exactly as they were read.

-- --------------------------------------------------------- vocabulary --
--
-- A reference table rather than a CHECK, as every other status vocabulary in
-- this module is, so that a disposition can be added without a migration that
-- rewrites a constraint.
--
-- `closes_gate` is the whole point of the table. A disposition that does not
-- close the gate is a real, recorded decision -- "we have looked at this and
-- are waiting on the supplier" -- that still leaves the run outstanding. If
-- every disposition closed the gate, recording one would be a way of making
-- the reconciliation pass by assertion.
CREATE TABLE wh_quarantine_dispositions (
  code        text PRIMARY KEY,
  description text NOT NULL,
  closes_gate boolean NOT NULL
);

INSERT INTO wh_quarantine_dispositions (code, description, closes_gate) VALUES
  ('DISCARD_SHEET_ARTEFACT',
   'Not a record of anything. The spreadsheet produced the row itself -- a '
   'formula filled past the end of the data, a trailing blank kept by the '
   'grid. Nothing is imported. The cells stay in quarantine as evidence.',
   true),
  ('EXCLUDE',
   'A real row, deliberately not stock. Nothing is imported, and the reason '
   'is on the record.',
   true),
  ('IMPORT_AS',
   'A real row that was quarantined because something was missing or wrong. '
   'The correction is in `payload`, and the row is imported with it.',
   true),
  ('DEFER',
   'Looked at, understood, and not yet decidable -- waiting on somebody or '
   'something outside this system. Recorded so the next person does not '
   'start again, and the run stays outstanding.',
   false);

-- ---------------------------------------------------------- decisions --
--
-- Keyed on (tab, source_row, reason), NOT on the quarantine row's id.
--
-- Quarantine ids belong to an import run and `wh_import_quarantine` cascades
-- when a run is deleted, so a decision keyed on one would not survive a
-- re-extract -- and re-extracting is a thing this project does constantly.
-- The tab, the row number in the sheet and the reason are stable facts about
-- the source, which is why `wh_ledger_name_decisions` refers to items by SKU
-- rather than by uuid for the same reason: a decision has to outlive the
-- database it was first made in.
--
-- There is deliberately no foreign key to `wh_import_quarantine`. A decision
-- may be recorded before a run exists, and must not disappear with one.
CREATE TABLE wh_quarantine_decisions (
  id          bigserial PRIMARY KEY,
  tab         text NOT NULL,
  source_row  integer NOT NULL,
  reason      text NOT NULL,
  disposition text NOT NULL REFERENCES wh_quarantine_dispositions(code),

  -- Why. Not optional: a disposition with no reasoning is a row somebody
  -- clicked through, and in six months it is indistinguishable from one.
  rationale   text NOT NULL CHECK (btrim(rationale) <> ''),

  -- Who decided. Free text, because the person who knows the sheet may not
  -- have a portal account, and a decision attributed to nobody is worse than
  -- one attributed to a name.
  decided_by  text NOT NULL CHECK (btrim(decided_by) <> ''),
  decided_at  timestamptz NOT NULL DEFAULT now(),

  -- For IMPORT_AS: what to import it as.
  payload     jsonb,

  UNIQUE (tab, source_row, reason),

  -- A correction is the only thing a payload means, and IMPORT_AS is the only
  -- disposition that imports. A payload on any other disposition would be a
  -- correction nothing applies.
  CONSTRAINT wh_quarantine_decisions_payload_ck
    CHECK ((disposition = 'IMPORT_AS') = (payload IS NOT NULL))
);

CREATE INDEX wh_quarantine_decisions_tab_idx
  ON wh_quarantine_decisions (tab, reason);

-- ------------------------------------------------------------- the view --
--
-- What the reconciliation gate reads: every quarantined row with its decision
-- beside it, if it has one. A LEFT JOIN, so an undecided row appears with a
-- null disposition rather than vanishing -- the failure mode where a row
-- silently stops being counted is exactly what quarantine exists to prevent.
CREATE VIEW wh_quarantine_status AS
SELECT q.id,
       q.run_id,
       q.tab,
       q.source_row,
       q.reason,
       q.cells,
       q.detail,
       q.created_at,
       d.disposition,
       d.rationale,
       d.decided_by,
       d.decided_at,
       d.payload,
       COALESCE(p.closes_gate, false) AS settled
  FROM wh_import_quarantine q
  LEFT JOIN wh_quarantine_decisions d
         ON d.tab = q.tab
        AND d.source_row = q.source_row
        AND d.reason = q.reason
  LEFT JOIN wh_quarantine_dispositions p
         ON p.code = d.disposition;
