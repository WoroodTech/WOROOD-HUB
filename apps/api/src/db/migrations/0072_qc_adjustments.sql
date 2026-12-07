/*
 * Why pieces went missing, and why they came back.
 *
 * `wh_qc_lines.short` already counts *how many* are unaccounted for on a
 * line, and the PostgreSQL implementation stopped there. The Sheets one
 * keeps a list in `state.shortages` — item, quantity, **reason**, when, and
 * who — and the quality screen prints it under every batch:
 *
 *     12 Plain Bamboo — dropped in the wash
 *
 * Without this table that line renders empty on the PostgreSQL path, and the
 * reason the keeper typed is discarded at the moment it is typed. "Where did
 * those twelve pieces go" is a question asked weeks later, and `short = 12`
 * does not answer it.
 *
 * Found pieces go in the same table rather than a second one. A shortage and
 * a recovery are the same event with opposite signs, they are always read
 * together, and one table means the history of a line reads in order.
 */

CREATE TABLE wh_qc_adjustments (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id  uuid NOT NULL REFERENCES wh_qc_batches(id) ON DELETE CASCADE,
  item_id   uuid NOT NULL REFERENCES cat_items(id),

  -- `short`: written off as never handed back. `found`: turned up later.
  kind      text NOT NULL CHECK (kind IN ('short', 'found')),

  -- Always positive. The kind carries the direction.
  quantity  integer NOT NULL CHECK (quantity > 0),

  -- What the keeper typed. Required for a shortage, which is the whole
  -- point of the row; optional for a recovery, where the quantity says it.
  reason    text NOT NULL DEFAULT '',

  at        timestamptz NOT NULL DEFAULT now(),
  by_id     uuid REFERENCES core_users(id),
  by_name   text NOT NULL DEFAULT '',

  CONSTRAINT wh_qc_adjustments_short_says_why
    CHECK (kind <> 'short' OR btrim(reason) <> '')
);

CREATE INDEX wh_qc_adjustments_batch_idx
  ON wh_qc_adjustments (batch_id, at);

COMMENT ON TABLE wh_qc_adjustments IS
  'Why stock on a quality batch was written off or recovered. Read back as '
  'state.shortages and state.found, the shape the quality screen expects.';

/* ======================================= what the acknowledgement said === */
/*
 * The note somebody typed when they signed off a discrepancy.
 *
 * `acknowledged_at` and `acknowledged_by_name` record *that* a difference
 * between what was sent and what quality counted was looked at and accepted.
 * The Sheets implementation also keeps what the person wrote — `ack.note` —
 * and returns the whole `{ by, at, note }` to the screen. There was nowhere
 * to put it here, so the PostgreSQL service took the note as an argument and
 * dropped it on the floor.
 */

ALTER TABLE wh_qc_batches ADD COLUMN acknowledged_note text NOT NULL DEFAULT '';

COMMENT ON COLUMN wh_qc_batches.acknowledged_note IS
  'What the person who accepted the discrepancy wrote. Read back as '
  'state.ack.note.';
