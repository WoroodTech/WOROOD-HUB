-- 0060_ledger_name_decisions.sql
-- What to do with a ledger name the comparison could not place.
--
-- `item-name-mapping.ts` resolves most names on evidence and reports the rest.
-- This is where the answers to "the rest" live: a name, a decision, and the
-- reason — the same three decisions §6b named, recorded as data so that a
-- rerun produces the same answer and a reader can see why.
--
--   MATCH           this name is that item
--   CREATE_RETIRED  it was a real item, it is not sold any more, give it a
--                   row so its history has somewhere to hang
--   EXCLUDE         not stock; keep the rows out of balances
--
--
-- ## Keyed on the SKU, not on an item id
--
-- A uuid is different in every database — the scratch rehearsal, the verify
-- run, production — so a decision seeded by id would be a decision that only
-- applies to the database it was written in. The canonical SKU is the same
-- string everywhere, so these rows are portable and a rehearsal genuinely
-- rehearses the production decision.
--
--
-- ## Why these are decisions and not rules
--
-- Every one of them is a judgement about a product that the names alone do
-- not support. The alternative — loosening the matcher until "Black Hijab
-- Pins Magnetic" reaches some bamboo scarf — would be worse than useless: it
-- already nearly happened, and the result was magnetic pins filed as a scarf
-- set. The matcher stays strict and the judgements are written down.

CREATE TABLE wh_ledger_name_decisions (
  -- As the ledger spells it, with runs of whitespace collapsed. Compared
  -- case-insensitively, so one decision covers one name however it is typed.
  ledger_name  text PRIMARY KEY,

  decision     text NOT NULL CHECK (
                 decision IN ('MATCH', 'CREATE_RETIRED', 'EXCLUDE')),

  -- MATCH: the canonical SKU of the item this name means.
  sku          text,

  -- CREATE_RETIRED: the Material + Category the new item belongs to. The
  -- item is created under it with a generated SKU, so no excluded record is
  -- ever revived to carry one.
  create_sku_code text REFERENCES cat_categories(sku_code),

  -- Why. Written for somebody reading it in a year.
  note         text NOT NULL,

  decided_by   uuid REFERENCES core_users(id),
  decided_at   timestamptz NOT NULL DEFAULT now(),

  -- Each decision carries exactly what it needs and nothing it does not, so
  -- a half-filled row cannot look like a taken decision.
  CONSTRAINT wh_ledger_name_decisions_shape CHECK (
    (decision = 'MATCH'          AND sku IS NOT NULL AND create_sku_code IS NULL)
 OR (decision = 'CREATE_RETIRED' AND sku IS NULL AND create_sku_code IS NOT NULL)
 OR (decision = 'EXCLUDE'        AND sku IS NULL AND create_sku_code IS NULL)
  )
);

CREATE UNIQUE INDEX wh_ledger_name_decisions_name_idx
  ON wh_ledger_name_decisions (lower(ledger_name));

COMMENT ON TABLE wh_ledger_name_decisions IS
  'Decisions about ledger item names the automatic matching could not place. '
  'Keyed on the ledger name and referring to items by SKU, so the same rows '
  'apply in every database.';

/* ===================================== historical stock, not excluded === */
-- Six products that were genuinely in the warehouse and are no longer sold.
--
-- Their Material and Category come from the sheet's own items tab, which
-- splits each Description into Colour / Kind / Material — this is the
-- business's own classification of the product, not an inference from its
-- name:
--
--   Black Hijab  | Pins     | Magnetic
--   Gold Hijab   | Pins     | Magnetic
--   Silver Hijab | Pins     | Magnetic
--   Rose Gold    | Pins     | Magnetic
--   Zircons tones| --       | Brooch
--   Beige        | Innercap | --
--
-- Magnetic pins and a brooch are accessories, and Accessories / Accessories
-- (400) is the only accessory pair the catalogue has. It is also where a
-- brooch already goes: the ledger name "Plain -- Brooch" resolves to
-- `WLPOS-400001` "Premium Brooch" unaided, so this follows the catalogue's
-- own precedent rather than setting one.
--
-- **No excluded record is revived.** These are new items under code 400 with
-- freshly generated `WLS-400xxx` SKUs from the counter. The 21 `SPPOS-400`
-- rows stay excluded and stay out of matching.

INSERT INTO wh_ledger_name_decisions (ledger_name, decision, create_sku_code, note) VALUES
  ('Black Hijab Pins Magnetic', 'CREATE_RETIRED', '400',
   'Magnetic hijab pins. The items tab classifies it Kind "Pins", Material '
   '"Magnetic" — an accessory, and Accessories / Accessories is the only '
   'accessory pair in the catalogue. Real historical stock: 178 ledger rows '
   'across WH-01, WH-02 Local, WH-04 and WH-05, Jul-Oct 2026.'),
  ('Gold Hijab Pins Magnetic', 'CREATE_RETIRED', '400',
   'Magnetic hijab pins; items tab Kind "Pins", Material "Magnetic". Same '
   'classification as the other three pin lines.'),
  ('Silver Hijab Pins Magnetic', 'CREATE_RETIRED', '400',
   'Magnetic hijab pins; items tab Kind "Pins", Material "Magnetic".'),
  ('Rose Gold Pins Magnetic', 'CREATE_RETIRED', '400',
   'Magnetic hijab pins; items tab Kind "Pins", Material "Magnetic".'),

  ('Zircons tones -- Brooch', 'CREATE_RETIRED', '400',
   'A brooch: items tab Material "Brooch". Accessories / Accessories, '
   'following the catalogue''s own precedent — the ledger name '
   '"Plain -- Brooch" resolves to Premium Brooch there unaided. Created as a '
   'distinct item rather than merged into Premium Stone Brooch: a zircon is a '
   'stone and the two may be the same product, but the names do not prove it '
   'and a merge is not reversible in the balances.'),

  ('Beige Innercap --', 'CREATE_RETIRED', '220',
   'A bamboo inner cap. The items tab leaves Material as "--", but the rest '
   'of that family settles it: "White Innercap --" and "Black Innercap --" '
   'both resolve to Bamboo / Innercap unaided, two of two. Created as a '
   'distinct item because no Beige inner cap exists in the catalogue — the '
   'nearest shades are Vanilla and Frappé, and neither is confirmable from '
   'the name. 14 ledger rows, net 189.');

/* ============================================ not stock at all ========== */

INSERT INTO wh_ledger_name_decisions (ledger_name, decision, note) VALUES
  ('Worood Gift Package Bag', 'EXCLUDE',
   'Packaging, not inventory. Items tab Kind "Package", Material "Bag". One '
   'ledger row, net 11, on 31 Jul 2026. The source row is preserved and this '
   'is why it carries no item.'),
  ('TEST Printed Cotton', 'EXCLUDE',
   'A test record. One ledger row dated 16 Nov 2026 posting 400 into WH-01 '
   'and never moving again. The source row is preserved.');

/* ================================================ approved matches ====== */

INSERT INTO wh_ledger_name_decisions (ledger_name, decision, sku, note) VALUES
  ('Beaux Blue rectangle Silk', 'MATCH', 'WGS-310001',
   'Approved on review. "Beaux Blue" is "Beau bleu"; the matcher gets '
   'beaux~beau but not blue~bleu, so the category rule carried it. Recorded '
   'so it no longer rests on that rule.');
