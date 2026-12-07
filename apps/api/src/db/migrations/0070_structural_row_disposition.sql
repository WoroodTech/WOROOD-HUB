-- 0070 — a disposition for a row the sheet's own layout produced.
--
-- 0065 gave quarantine four dispositions. Three of them fit a row that holds
-- nothing: `DISCARD_SHEET_ARTEFACT` for one the grid or a dragged-down formula
-- produced, `EXCLUDE` for a real row that is deliberately not stock, `DEFER`
-- for one nobody can decide yet. None of them fits the row a person typed to
-- separate one block of movements from the next.
--
-- The ledger has them. A transfer is written as a block of OUT legs followed
-- by a block of IN legs, and between the two there is a line carrying the
-- date, the kind, the person and a holding warehouse, with no item and no
-- quantity:
--
--     ... | Nile Cascade Square Silk  | out 1  | WH-05 | Transfer | Moataz
--     ... | Lumen Passage Square Silk | out 0  | WH-05 | Transfer | Moataz
--     ... |                           |        | WH-08 | Transfer | Moataz   <- this
--     ... | Nile Cascade Square Silk  | in  1  | WH-04 | Transfer | Moataz
--     ... | Lumen Passage Square Silk | in  0  | WH-02 | Transfer | Moataz
--
-- Filing that as a sheet artefact says the spreadsheet made it, which is
-- untrue and loses the only thing worth knowing about it. Filing it as
-- EXCLUDE puts it in with genuine business exclusions — a new-item request,
-- a sample that was never stock — and makes both harder to count.
--
-- So it gets its own code, and the point is the counting. On the real Sheet
-- these rows are a recurring feature of how transfers are written, not a
-- handful of anomalies: an operator reviewing a production import needs to
-- see "412 structural rows skipped" as its own line and judge whether that
-- is the shape of the sheet or a mapping that has gone wrong. Under
-- DISCARD_SHEET_ARTEFACT that number is invisible, mixed in with formula
-- residue.
--
-- It settles the gate. The row is understood, and nothing about it is
-- outstanding — which is the difference between this and DEFER.
--
-- No existing decision is rewritten. The rows already filed as artefacts were
-- judged on their own evidence and are a different shape: no warehouse, no
-- kind, no person, nothing but a date a formula carried down.

INSERT INTO wh_quarantine_dispositions (code, description, closes_gate) VALUES
  ('STRUCTURAL_ROW',
   'Part of how the sheet is laid out rather than something that happened. A '
   'separator between blocks of movements, a sub-heading, a continuation '
   'line: typed by a person, carrying context such as a date or a name, and '
   'carrying no item and no quantity because it was never a movement. '
   'Nothing is imported. The cells stay in quarantine as evidence, and these '
   'rows are counted separately from rows the spreadsheet produced itself.',
   true);
