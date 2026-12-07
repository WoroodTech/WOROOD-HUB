-- 0053_warehouse_item_name_map.sql
-- Where the decisions about legacy item names are recorded.
--
-- The ledger stores the item as a name, not a code: TX column B is `itemName`
-- and `balances()` groups on `String(r[TX.itemName]).trim()`. There is no item
-- code column in the transactions tab at all. So across the whole history, the
-- only link between a movement and an item is a free-text description string,
-- and any row written before somebody corrected a typo in the items sheet now
-- points at a name that no longer exists.
--
-- That makes name resolution the step of this migration that can actually lose
-- data, which is why it gets its own tables and its own report rather than
-- being a clause inside the transform. A name that resolves to nothing is not
-- dropped and not guessed at: it is listed, with its row count and its balance
-- impact, and somebody decides.
--
-- Three decisions, and nothing else:
--
--   MATCH           this name is that item
--   CREATE_RETIRED  it was a real item, it is not sold any more, give it a
--                   row so its history has somewhere to hang
--   EXCLUDE         not an item; keep the rows in quarantine, out of balances
--
-- Nothing here creates an item, and `item_id` carries no foreign key. The Item
-- Master is a separate domain whose tier is agreed and whose columns are not,
-- and no table named `cat_items` or `wh_items` exists yet. The column is a
-- uuid because that is what identity will be when it does.

/* ================================================ the real decisions === */
-- Taken once, against the Real Sheet, at the backfill. This table is empty
-- until then and that is the whole point of it being separate from the one
-- below.

CREATE TABLE wh_item_name_map (
  -- The exact original string, unmodified. Not trimmed, not case-folded, not
  -- tidied: it is the join key the ledger actually holds, and two names that
  -- differ by a double space are two keys here because they are two keys
  -- there. Collapsing them is a decision somebody makes, recorded as a row,
  -- not something this table does on their behalf.
  legacy_name  text PRIMARY KEY,

  decision     text NOT NULL,
  item_id      uuid,
  decided_by   uuid REFERENCES core_users(id),
  decided_at   timestamptz NOT NULL DEFAULT now(),
  note         text,

  CONSTRAINT wh_item_name_map_decision_check
    CHECK (decision IN ('MATCH', 'CREATE_RETIRED', 'EXCLUDE')),

  -- A MATCH names the item it matches; the other two do not get to.
  -- Otherwise 'MATCH' with a null item_id is a decision that looks taken and
  -- resolves to nothing -- which is the exact failure this table exists to
  -- make impossible.
  CONSTRAINT wh_item_name_map_match_has_item
    CHECK ((decision = 'MATCH') = (item_id IS NOT NULL))
);

/* ============================================= the rehearsal's copy === */
-- Identical in shape, separate by design.
--
-- Rehearsals run against the Test Sheet, whose item names are test data. A
-- decision taken against them is evidence that the workflow works; it is not
-- an answer about production, because the names themselves differ. So they are
-- written here and are never promoted: when the Real Sheet arrives the report
-- is generated fresh and every decision is taken again against real names.
--
-- Two tables rather than one with a flag, because a flag can be defaulted
-- wrongly by one INSERT and a table cannot be written to by accident.

CREATE TABLE wh_item_name_map_dev (
  legacy_name  text PRIMARY KEY,
  decision     text NOT NULL,
  item_id      uuid,
  decided_by   uuid REFERENCES core_users(id),
  decided_at   timestamptz NOT NULL DEFAULT now(),
  note         text,

  CONSTRAINT wh_item_name_map_dev_decision_check
    CHECK (decision IN ('MATCH', 'CREATE_RETIRED', 'EXCLUDE')),
  CONSTRAINT wh_item_name_map_dev_match_has_item
    CHECK ((decision = 'MATCH') = (item_id IS NOT NULL))
);
