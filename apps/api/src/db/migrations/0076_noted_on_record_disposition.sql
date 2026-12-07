-- 0076 — a disposition for a row that landed and carries a note.
--
-- The rolls transform writes two different kinds of entry into
-- `wh_import_quarantine`, and until now only one of them had a vocabulary.
--
-- The first kind is the one quarantine was built for: a row that should have
-- become a domain row and did not. `Workshop` rows 317-1015 are that kind --
-- 699 pre-allocated serials, WS0440 to WS1138, every other column `#N/A ()`,
-- no job order, no product, no date.
--
-- The second kind is a note about a row that *did* land. A carton drawn by
-- two different job orders is in `wh_rolls`, with its metres and its status;
-- the entry says only that `job_order_id` was left null rather than naming
-- one of the two job orders and implying the other did not happen. A draw
-- charged to a carton that arrives a fortnight after it is the same shape:
-- the metres are accounted for -- the register reconciles to the centimetre
-- against the ledger -- and the entry records that the order of the two rows
-- is the wrong way round in the sheet.
--
-- `reconcile.ts` already tells the two apart for its row accounting, by name,
-- or it would report a roll as both loaded and quarantined. What it could not
-- do is let somebody settle the second kind honestly. DISCARD_SHEET_ARTEFACT
-- says the spreadsheet invented the row; EXCLUDE says nothing was imported.
-- Both are false here, and both lose the one fact worth keeping: the record
-- exists, and this is what is unusual about it.
--
-- It settles the gate, for the same reason STRUCTURAL_ROW does: there is
-- nothing outstanding. The row is in the domain and the note is on the
-- record. Counting it apart from the rows that did not land is the point --
-- an operator reading a production import needs "13 notes on records that
-- landed" to be a different line from "699 rows skipped".

INSERT INTO wh_quarantine_dispositions (code, description, closes_gate) VALUES
  ('NOTED_ON_RECORD',
   'The row became a domain record, and the quarantine entry is a note about '
   'it rather than a failure to import it: something about the row is worth '
   'knowing and is not representable in the domain column it would have gone '
   'in. Nothing is missing from the domain. The entry stays as the evidence '
   'for the note, and these rows are counted separately from rows that did '
   'not land.',
   true);
