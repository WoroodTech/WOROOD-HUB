-- 0061_materials_and_legacy_approvals.sql
--
-- Three things: two materials the source sheet names, one more approved
-- ledger mapping, and somewhere for the sheet's approval history to live.

/* ============================================= Chiffon and Satin ======== */
-- Both appear in the sheet's own items tab as Materials, so they are recorded
-- as Materials. Their codes come from the existing allocator -- the next
-- number up -- expressed here as the SQL it is, so the migration cannot
-- disagree with `materials.service.ts` about how a code is chosen.
--
-- **A material code is not a SKU code.** `cat_materials.code` is a small
-- ordinal, 1-9, that says which hundred a material's combinations are
-- proposed from. The three-digit code that appears in a SKU belongs to a
-- Material + Category *pair* and is allocated when that pair is created. So
-- nothing here assigns `5` or `6` to anything a SKU will ever carry, and no
-- existing code moves: the allocator only ever takes the next free number.

INSERT INTO cat_materials (code, name)
SELECT COALESCE(MAX(code), 0) + 1, 'Chiffon' FROM cat_materials
 WHERE NOT EXISTS (SELECT 1 FROM cat_materials WHERE lower(name) = 'chiffon');

INSERT INTO cat_materials (code, name)
SELECT COALESCE(MAX(code), 0) + 1, 'Satin' FROM cat_materials
 WHERE NOT EXISTS (SELECT 1 FROM cat_materials WHERE lower(name) = 'satin');

-- **No categories are created under them, and that is the finding.**
--
-- All seven Chiffon and Satin rows in the items tab carry Kind `--` — the
-- sheet's own marker for "not stated". Their item codes confirm it: the kind
-- segment is `AA`, the code the Keys tab gives `--`.
--
--   Golden Rose -- Satin      Bella -- Chiffon
--   Bloom -- Satin            Pearla -- Chiffon
--   Icy Blossoms -- Satin     Rose Petals -- Chiffon
--   Azalea Package Satin      (Kind "Package"; its item code is #N/A)
--
-- A category cannot be read off a name that does not contain one, and
-- choosing one would be inventing the attribute the source declines to give.
-- So the materials exist, no combination code is allocated, and no item is
-- created under them — including `Rose Petals -- Chiffon`, whose five ledger
-- rows stay accounted for and unmapped until the categories are decided.

COMMENT ON TABLE cat_materials IS
  'Materials. `code` is a small ordinal used to propose a combination code; '
  'it is never itself a SKU code. Chiffon and Satin exist with no categories '
  'because the source sheet states no Kind for any of their items.';

/* ========================================== one more approved mapping === */

INSERT INTO wh_ledger_name_decisions (ledger_name, decision, sku, note) VALUES
  ('Beaux Blue Square Silk', 'MATCH', 'WGS-320001',
   'Approved on review, on the same evidence as the rectangle: "Beaux Blue" '
   'is "Beau bleu". The matcher gets beaux~beau but not blue~bleu, so the '
   'category rule carried it; recorded so it no longer rests on that rule.')
ON CONFLICT (ledger_name) DO NOTHING;

/* ============================================== legacy approvals ======== */
-- The sheet's approval history, kept as what it is.
--
-- `wh_approvals` is the live table and it is **not touched**. It holds a
-- constraint — `wh_approvals_no_self_decision` — that the history violates:
-- the sheet contains a request approved by the person who raised it, and
-- `App Change Log` shows the same pattern on its role changes, so this is the
-- shape of the old system rather than a stray row. Relaxing that constraint
-- to let history in would weaken a rule that governs what happens next, in
-- order to describe what already happened. Those are different jobs and they
-- get different tables.
--
-- So this one records; it does not authorise.
--
--   * no self-approval constraint, because it is not deciding anything
--   * identities kept as the text the sheet holds, with a **nullable** link
--     to `core_users` filled only where an email matches a real account
--   * no foreign key to anything in the warehouse domain: the rows it refers
--     to may have been edited or deleted years ago, and a history that
--     refuses to load because its subject is gone is not a history
--   * no write path. Nothing in the application inserts here.

CREATE TABLE wh_approvals_legacy (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- The sheet's own identifier for the request, kept verbatim so a row can be
  -- traced to the tab it came from.
  request_ref     text,

  -- Who asked, as the sheet recorded them. Both the address and the display
  -- name, because the sheet holds both and either may be the one somebody
  -- recognises.
  requested_by_email text,
  requested_by_name  text,
  -- Filled only when the address matches an account that exists now. Null is
  -- the honest answer for somebody who has left, and is not an error.
  requested_by_id    uuid REFERENCES core_users(id),
  requested_at_text  text,          -- as written in the sheet
  requested_at       timestamptz,   -- parsed where it could be

  action          text,            -- 'Edit', 'Delete', … as the sheet says
  subject_ref     text,            -- the Tx ID the request was about
  subject_kind    text,            -- 'NEW ORDER', 'Transfer', …
  order_or_patch  text,

  -- What it would have changed, in the sheet's own words.
  before_text     text,
  after_text      text,
  payload         jsonb,

  status          text,
  decided_by_email text,
  decided_by_id    uuid REFERENCES core_users(id),
  decided_at_text  text,
  decided_at       timestamptz,
  decision_note    text,

  -- Whether the request was decided by the person who raised it. Recorded as
  -- a fact about the history rather than prevented: knowing how often it
  -- happened is the point of keeping these rows.
  self_approved   boolean,

  -- Where this came from, so any row can be read back in the source.
  source_tab      text NOT NULL,
  source_row      integer NOT NULL,
  import_run_id   uuid REFERENCES wh_import_runs(id),

  imported_at     timestamptz NOT NULL DEFAULT now(),

  UNIQUE (source_tab, source_row, import_run_id)
);

CREATE INDEX wh_approvals_legacy_requested_idx
  ON wh_approvals_legacy (requested_at);
CREATE INDEX wh_approvals_legacy_subject_idx
  ON wh_approvals_legacy (subject_ref);
CREATE INDEX wh_approvals_legacy_self_idx
  ON wh_approvals_legacy (self_approved) WHERE self_approved;

COMMENT ON TABLE wh_approvals_legacy IS
  'The approval history as the Google Sheet recorded it. Read-only: it '
  'records what happened and authorises nothing, which is why it carries no '
  'self-approval constraint and no foreign keys into the warehouse domain. '
  'wh_approvals is unchanged and remains the live table.';
