-- 0057_catalogue_item_master.sql
-- The Item Master, as its own tier.
--
-- `cat_`, not `wh_` and not `core_`, per §6b. Core holds no domain entities
-- and an item is one; Warehouse owning it would breach the rule that has held
-- across seven modules and fifty-six migrations -- **zero cross-module foreign
-- keys** -- the moment anything but Warehouse needs an item, which it already
-- will. A tier everything may depend on is declared as such rather than
-- arrived at by accident.
--
-- Item identity is `cat_items.id`, a uuid, and nothing else. Not the SKU, not
-- the legacy Item Code, not the name. Every foreign key that will point here
-- points at the uuid.
--
--
-- ## What the real files proved, and what that forces
--
-- The 175 live Shopify SKUs and the 216 event SKUs were read before any of
-- this was designed. Three facts came out of them, and each one is a
-- constraint below rather than a comment.
--
-- **1. The existing SKUs already use this scheme.** Every numeric in the
-- Shopify export decomposes as a three-digit Material+Category code and a
-- three-digit count running from 001 upward: `WGS-100001` is Modal / Printed
-- Modal number 1. The new `WLS-` prefix changes the three letters in front and
-- nothing else. So the counters below do **not** start at 1. They start where
-- the live data ends, exactly as `wh_serials` was seeded from the sheet, and
-- for the same reason: a counter that starts at 1 re-issues a number that is
-- on a product today.
--
-- **2. The three-digit code cannot be computed from its parts.** The obvious
-- rule -- material hundreds, category tens -- fits Modal (100, 110) and Bamboo
-- (200, 210, 220) and then breaks on Silk, which is 310, 320, 330 and has no
-- 300 at all. Any function that derives the code would have to reproduce that
-- gap, and the next irregularity would silently collide. So the code is
-- **allocated once and persisted**, with the uniqueness enforced here; the
-- allocator proposes, the constraint disposes, and an existing code is never
-- recomputed. The nine seeded below are facts about the business, not outputs
-- of a formula.
--
-- **3. The numeric portion is not an identity.** It is, in eight of the nine
-- blocks -- 157 of 167 cross-file matches are plainly the same item and the
-- other 10 differ only by typo. But in block 400 `SPPOS-400001` is a scarf and
-- `WLPOS-400001` is a brooch: two unrelated items, one number, told apart only
-- by a prefix. So uniqueness is on the **whole SKU string** and the digits
-- carry a plain index. Deduplicating on digits would have merged those two.

/* ===================================================== materials ========= */
-- A material is the first half of what a SKU code means. Four exist today;
-- admins add more.
--
-- `code` is the small sequential number an admin never sees and which never
-- changes or gets reused. It is not the SKU code -- that belongs to the
-- Material+Category pair -- but it is what a new pair's code is proposed
-- from, which is why it is small and ordered rather than a uuid.

CREATE TABLE cat_materials (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- 1..9, because a SKU code is three digits and the material occupies the
  -- hundreds. The tenth material needs a decision about the format, and the
  -- constraint is here so that decision is forced rather than discovered when
  -- a code silently becomes four digits.
  code        smallint NOT NULL UNIQUE CHECK (code BETWEEN 1 AND 9),

  name        text NOT NULL,

  -- Retired, never deleted: items point here and history must stay readable.
  retired_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid REFERENCES core_users(id)
);

-- Case-insensitive, so "Silk" and "silk" cannot both exist and give one
-- material two hundreds blocks.
CREATE UNIQUE INDEX cat_materials_name_idx ON cat_materials (lower(name));

CREATE TRIGGER cat_materials_updated BEFORE UPDATE ON cat_materials
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

/* ==================================================== categories ======== */
-- A category belongs to exactly one material, and the pair owns a SKU code.

CREATE TABLE cat_categories (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  material_id  uuid NOT NULL REFERENCES cat_materials(id),
  name         text NOT NULL,

  -- The persisted three-digit prefix. Allocated when the pair is created and
  -- never changed afterwards, because every SKU already issued under it would
  -- otherwise stop meaning what it says.
  --
  -- `text` with a CHECK rather than `char(3)`: char pads, and a padded code
  -- compares unequal to the same code read back as text, which is the kind of
  -- fault that only shows up in a join.
  sku_code     text NOT NULL UNIQUE CHECK (sku_code ~ '^[0-9]{3}$'),

  retired_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid REFERENCES core_users(id),

  -- So an item can prove its category belongs to its material with a foreign
  -- key instead of a trigger. See `cat_items`.
  UNIQUE (id, material_id)
);

-- One "Scarf" per material, not one in the whole table: Bamboo / Scarf and a
-- future Silk / Scarf are different pairs with different codes.
CREATE UNIQUE INDEX cat_categories_name_idx
  ON cat_categories (material_id, lower(name));

CREATE INDEX cat_categories_material_idx ON cat_categories (material_id);

CREATE TRIGGER cat_categories_updated BEFORE UPDATE ON cat_categories
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

/* =================================================== SKU counters ======= */
-- One counter per Material+Category code. Never global.
--
-- A global counter, or `MAX(sku) + 1` read off the items table, would both be
-- wrong in the same way: the next Modal/Printed number has nothing to do with
-- how many Silk items exist, and `MAX` over a table skips nothing when a
-- transaction rolls back but *does* re-issue when the highest row is deleted.
-- A counter row is the only version of this that is safe to read concurrently.
--
-- Allocation is a single statement --
--
--   UPDATE cat_sku_counters SET next_value = next_value + 1
--    WHERE sku_code = $1 AND next_value <= 999
--   RETURNING next_value - 1
--
-- -- which takes a row lock for its duration, so two sessions allocating at
-- once serialise and get different numbers. No advisory lock, no SELECT then
-- UPDATE, no read-modify-write in application code.

CREATE TABLE cat_sku_counters (
  sku_code    text PRIMARY KEY REFERENCES cat_categories(sku_code),

  -- The next count to issue. 1..999 are issuable; 1000 means the block is
  -- exhausted and is the value the counter lands on after 999 is issued.
  --
  -- The three-digit limit is handled here, explicitly, rather than left to
  -- overflow into a four-digit SKU: the CHECK makes the thousandth allocation
  -- fail loudly, and the `next_value <= 999` guard in the UPDATE makes it fail
  -- as "no row updated" so the service can say which block is full.
  next_value  integer NOT NULL CHECK (next_value BETWEEN 1 AND 1000),

  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER cat_sku_counters_updated BEFORE UPDATE ON cat_sku_counters
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

/* ======================================================== items ========= */

CREATE TABLE cat_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  name         text NOT NULL,
  name_ar      text,

  -- Every item has exactly one material, and the database is what says so.
  --
  -- NOT NULL with no default: there is no "unspecified" material to fall into
  -- and nothing to accidentally inherit. An item that cannot name its material
  -- is refused at insert, which is the point -- the rule is that an item cannot
  -- exist without one, and a nullable column with a service check is a rule
  -- that holds until the next script.
  material_id  uuid NOT NULL REFERENCES cat_materials(id),
  category_id  uuid NOT NULL,

  -- Many items to one material; one material per item. The composite key is
  -- what makes the category's material and the item's material the same fact
  -- rather than two facts that have to be kept in step. Assigning an item a
  -- category belonging to a different material is not caught later -- it does
  -- not insert.
  FOREIGN KEY (category_id, material_id)
    REFERENCES cat_categories (id, material_id),

  -- The SKU exactly as it is stored today, prefix and all: `WGS-100001`,
  -- `WLPOS-210022`, `SPPOS-400001`. Never rewritten, never normalised, never
  -- regenerated. Nullable because an item may exist before it has one.
  sku          text,

  -- Derived from the SKU, never written. These exist so the reconciliation can
  -- ask about the numeric without anybody being tempted to store it twice and
  -- let the two drift.
  sku_prefix   text GENERATED ALWAYS AS (regexp_replace(sku, '[0-9]+$', '')) STORED,
  sku_digits   text GENERATED ALWAYS AS (substring(sku from '([0-9]+)$')) STORED,

  -- Migration attributes, not identity. `legacy_item_name` is the ledger's
  -- only join key -- the transactions tab stores a free-text description and
  -- has no item code column at all -- so it is what the backfill matches on.
  legacy_item_code text,
  legacy_item_name text,

  retired_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid REFERENCES core_users(id)
);

-- The whole SKU is unique. The digits are NOT.
--
-- This asymmetry is the one thing in this file that looks like an oversight
-- and is not. `SPPOS-400001` is "Alaria - THE LUCKY FIND" and `WLPOS-400001`
-- is "Premium Brooch": two items, one numeric, distinguished only by prefix.
-- A unique index on the digits would refuse the second one, and the obvious
-- fix -- merging them -- would merge a scarf into a brooch.
CREATE UNIQUE INDEX cat_items_sku_idx ON cat_items (sku) WHERE sku IS NOT NULL;
CREATE INDEX cat_items_sku_digits_idx ON cat_items (sku_digits) WHERE sku IS NOT NULL;

CREATE INDEX cat_items_material_idx ON cat_items (material_id);
CREATE INDEX cat_items_category_idx ON cat_items (category_id);
CREATE UNIQUE INDEX cat_items_legacy_name_idx
  ON cat_items (lower(legacy_item_name)) WHERE legacy_item_name IS NOT NULL;

CREATE TRIGGER cat_items_updated BEFORE UPDATE ON cat_items
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

/* ======================================================== seed ========== */
-- The four materials and nine Material+Category pairs that exist today, with
-- the codes the live SKUs already use. These are recorded, not derived: see
-- the note at the top about Silk having no 300.

INSERT INTO cat_materials (code, name) VALUES
  (1, 'Modal'),
  (2, 'Bamboo'),
  (3, 'Silk'),
  (4, 'Accessories');

INSERT INTO cat_categories (material_id, name, sku_code)
SELECT m.id, v.name, v.sku_code
  FROM (VALUES
    ('Modal',       'Printed Modal',     '100'),
    ('Modal',       'Plain Modal',       '110'),
    ('Bamboo',      'Scarf Set',         '200'),
    ('Bamboo',      'Scarf',             '210'),
    ('Bamboo',      'Innercap',          '220'),
    ('Silk',        'Rectangle Scarf',   '310'),
    ('Silk',        'Square Silk Scarf', '320'),
    ('Silk',        'Mitzah',            '330'),
    ('Accessories', 'Accessories',       '400')
  ) AS v(material, name, sku_code)
  JOIN cat_materials m ON m.name = v.material;

-- The counters, carrying on from the highest count the live files actually
-- use. Every one of these is a measured figure, not a guess:
--
--   100  highest 055 (WLPOS-100055)      ->  next 056
--   110  highest 023 (WGS-110023)        ->  next 024
--   200  highest 025 (WGS-200025)        ->  next 026
--   210  highest 025 (WGS-210025)        ->  next 026
--   220  highest 026 (WGS-220026)        ->  next 027
--   310  highest 017 (WGS-310017)        ->  next 018
--   320  highest 018 (WGS-320018)        ->  next 019
--   330  highest 003 (WGS-330003)        ->  next 004
--   400  highest 021 (SPPOS-400021)      ->  next 022
--
-- A counter is only ever raised, never lowered -- the backfill re-seeds from
-- whatever it finds, and finding a lower number than the counter holds means
-- numbers have been issued that the scan cannot see.
INSERT INTO cat_sku_counters (sku_code, next_value) VALUES
  ('100', 56), ('110', 24), ('200', 26), ('210', 26), ('220', 27),
  ('310', 18), ('320', 19), ('330',  4), ('400', 22);

COMMENT ON TABLE cat_items IS
  'The Item Master. Identity is id; sku is the original string, preserved '
  'verbatim including its prefix, and is never regenerated.';
COMMENT ON COLUMN cat_items.sku_digits IS
  'The numeric portion, derived. Deliberately NOT unique: block 400 contains '
  'two different items sharing a numeric and differing only by prefix.';
COMMENT ON TABLE cat_sku_counters IS
  'One counter per Material+Category code, seeded from the live Shopify SKUs. '
  'Allocated with a single UPDATE ... RETURNING, which is what makes '
  'concurrent item creation safe.';
