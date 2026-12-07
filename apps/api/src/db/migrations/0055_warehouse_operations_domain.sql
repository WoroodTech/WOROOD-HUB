-- 0055_warehouse_operations_domain.sql
-- Operations and documents: the last of the domain that does not wait for the
-- Item Master.
--
-- §2.6 of the architecture, and only what it specifies. Four tables:
-- return issues, patches, the conversation on a patch, and printed papers.
--
-- `wh_approvals` and `wh_attachments` are NOT here. They already exist (0047,
-- 0050) and the architecture reuses them unchanged. Whether the sheet's own
-- approval history moves into `wh_approvals` is a question this migration
-- deliberately does not answer -- see the note at the foot of this file.
--
-- People are stored as the name and the e-mail the sheet recorded, not as
-- `core_users` references. Two reasons, and they are the same reason twice:
-- the sheet names people who may never have had a HUB account, and a
-- historical row whose author cannot be resolved must still import. A
-- migration that needs every past actor to exist as a user is a migration that
-- stops on its first contractor.

/* =================================================== return issues === */
-- A return that did not match its order: logged by whoever opened the parcel,
-- closed by the Operations Manager with a comment.

CREATE TABLE wh_return_issues (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- The sheet's own `Issue ID`, which is already a uuid in the rows it
  -- writes. Kept as text because older rows may not be, and because it is the
  -- key `wh_attachments.subject_id` points at.
  reference       text NOT NULL UNIQUE,

  reported_at     timestamptz,
  order_no        text,
  order_type      text,
  patch           text,

  -- Lists of item names, as the sheet holds them -- "Vanilla Plain Bamboo,
  -- Sira Printed Cotton" -- and not counts. The architecture's sketch called
  -- these three "the counts"; the live tab writes names. Stored as written,
  -- because turning a list into a number here would lose which items were
  -- involved and that is the whole content of a return issue.
  --
  -- They resolve to items when there is an item master to resolve them
  -- against. Until then they are text, and honestly so.
  shipped         text,
  returned        text,
  unexpected      text,

  warehouse_id    uuid REFERENCES wh_warehouses(id),
  location_id     uuid REFERENCES wh_locations(id),
  legacy_warehouse text,
  legacy_location  text,

  reported_by      text,
  reported_by_email text,

  -- The picture. `wh_attachments` holds files uploaded through HUB; these
  -- historical rows carry a Drive link somebody pasted, which is exactly the
  -- arrangement 0050 was written to replace. The link is preserved so the
  -- evidence is not lost, and the column stays null until a file is uploaded
  -- properly.
  attachment_id   uuid REFERENCES wh_attachments(id),
  legacy_attachment_url text,

  status          text,
  comment         text,
  handled_by      text,
  handled_at      timestamptz,

  legacy_source_row integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER wh_return_issues_updated BEFORE UPDATE ON wh_return_issues
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE INDEX wh_return_issues_status_idx
  ON wh_return_issues (status, reported_at DESC);
CREATE INDEX wh_return_issues_order_idx ON wh_return_issues (order_no);

/* ========================================================= patches === */
-- One row per patch, counting how many times its paper has been sent out. A
-- patch sent twice is usually a reprint and occasionally a mistake worth
-- seeing, which is why the count is kept rather than a boolean.

CREATE TABLE wh_patches (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patch_no       text NOT NULL UNIQUE,

  -- The patch log's own running number. Unique where it is present: older
  -- rows predate it, and a null is not a collision.
  serial         integer,

  first_sent_at  timestamptz,
  last_sent_at   timestamptz,
  sent_by        text,
  sent_by_email  text,
  times_sent     integer,
  orders         integer,
  units          integer,

  status         text,
  closed_by      text,
  closed_at      timestamptz,

  -- What the sheet counted. The real count is `wh_patch_comments`; this is
  -- kept to reconcile against it, because a disagreement between the two is
  -- evidence that a comment was lost somewhere.
  comment_count  integer,

  legacy_source_row integer,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER wh_patches_updated BEFORE UPDATE ON wh_patches
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE UNIQUE INDEX wh_patches_serial_idx
  ON wh_patches (serial) WHERE serial IS NOT NULL;

CREATE TABLE wh_patch_comments (
  id         bigserial PRIMARY KEY,
  patch_id   uuid REFERENCES wh_patches(id),
  -- Kept beside the key: a comment on a patch the log never recorded is still
  -- somebody's words about a real patch, and dropping it to satisfy a foreign
  -- key would be the migration deciding the conversation did not happen.
  legacy_patch text,
  at         timestamptz,
  by_email   text,
  by_name    text,
  body       text,
  legacy_source_row integer
);

CREATE INDEX wh_patch_comments_patch_idx ON wh_patch_comments (patch_id, at);

/* ======================================================= documents === */
-- Every printed paper, by serial.
--
-- Both document tabs land here. `Documents Register` holds handover papers and
-- `Print Documents` holds quality notes and patch sheets; they are the same
-- thing -- a serial, what it is for, and how many times it has been printed --
-- kept apart in the sheet only because they were built at different times.
--
-- The reprint count matters: a quality note printed four times is four pieces
-- of paper that all look official, and knowing there are four is the
-- difference between a reprint and a forgery.

CREATE TABLE wh_documents (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  serial           text NOT NULL,
  -- 'Handover', 'QC', 'WQ', 'PATCH' -- as each tab wrote it, not a vocabulary
  -- invented here. The two tabs spell these differently and that difference
  -- is preserved rather than reconciled.
  document_kind    text NOT NULL,

  -- What the paper is about: the rolls on a handover, the transaction behind
  -- a quality note.
  reference        text,
  patch            text,
  units            integer,
  items            integer,

  first_printed_by text,
  first_printed_at timestamptz,
  times_printed    integer,
  last_printed_by  text,
  last_printed_at  timestamptz,

  source_tab       text NOT NULL,
  legacy_source_row integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  -- One serial per kind of paper. A handover W.R 001 and a quality note
  -- Q.C 001 are different papers; two handovers numbered W.R 001 are a
  -- problem, and this is where it surfaces.
  UNIQUE (serial, document_kind)
);

CREATE TRIGGER wh_documents_updated BEFORE UPDATE ON wh_documents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE INDEX wh_documents_kind_idx ON wh_documents (document_kind, first_printed_at DESC);

/* ============================================ what is NOT here, and why === */
--
-- `App Approvals`, `App Audit Log` and `App Change Log` have no destination in
-- this migration, and inventing one would be guessing at a decision that is
-- not mine.
--
-- Approvals. `wh_approvals` exists and the architecture reuses it, but it is
-- not shaped for this history and one of its constraints refuses it outright:
-- `wh_approvals_no_self_decision` forbids a row whose decider is its
-- requester, and the sheet's approval history contains exactly that. That
-- constraint is a deliberate control and relaxing it to fit old data would
-- throw away the control to keep the record of it being absent. It also wants
-- `requested_by` as a `core_users` id, which these rows cannot always supply.
--
-- Three ways out, and they are a decision rather than a default: keep the
-- history in a legacy table of its own; import what fits and quarantine the
-- self-approvals; or leave the history in the frozen sheet and start the
-- Postgres trail at cutover.
--
-- Audit and change logs. The architecture folds these into `core_audit_logs`.
-- That is right for new writes. Whether years of historical rows belong in the
-- platform's audit table -- which no other module backfills into -- is the
-- same kind of question and gets the same treatment: asked, not assumed.
