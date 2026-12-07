-- 0066 — one item per name, enforced by the database.
--
-- Phase 5 step 2f. The Warehouse refuses a duplicate item name today:
--
--     items.service.ts, create()
--       `"${clash.name}" already exists, with code ${clash.code}.`
--
-- It is a real rule and the reason for it is in that file's own comment --
-- "the catalogue's description is what the ledger uses, so two rows making
-- the same one is two items that cannot be told apart". The ledger joins a
-- movement to an item on a free-text name and nothing else (§1.2), so two
-- items answering to one name make every historical row ambiguous.
--
-- In PostgreSQL that rule lives only in a service check, which is a rule that
-- holds until the next script. `cat_items` already has a unique index on
-- `legacy_item_name` for exactly this reason; `name` -- the one going
-- forward -- has none.
--
-- The data supports it: 395 catalogue rows, 395 distinct names, 0 collisions,
-- counting merged and excluded rows as well as live ones.

-- Case- and spacing-insensitive, because the collisions that matter are the
-- ones a person makes. `Althea Modal Scarf` and `althea  modal scarf` are the
-- same item typed twice, and an index on the raw string would let both in --
-- which is the fault this exists to stop, not a different one.
--
-- The same normalisation the readers use to match a ledger name to an item:
-- collapse runs of whitespace, trim, lower-case. 216 items carry a double
-- space because the sheet's Description joins three cells, so the collapse is
-- not hypothetical.
--
-- Partial, on live rows only:
--
--   merged_into   the row is another item's former name. It is kept so that
--                 history resolves, and it necessarily names something that
--                 now belongs to the item it was merged into.
--   excluded_at   the row was never stock. Excluding something must not
--                 reserve its name for ever.
--
-- Retired rows ARE covered. A retired item keeps its name, its labels are
-- printed, and its ledger history still joins on that name -- letting a new
-- item take it back is precisely the ambiguity this prevents.
CREATE UNIQUE INDEX cat_items_name_idx
  ON cat_items (lower(btrim(regexp_replace(name, '\s+', ' ', 'g'))))
  WHERE merged_into IS NULL AND excluded_at IS NULL;

COMMENT ON INDEX cat_items_name_idx IS
  'One live item per name, normalised. The ledger joins on a free-text name, '
  'so two items sharing one make every historical row ambiguous. Carried over '
  'from the duplicate refusal in the Sheets item-creation path.';
