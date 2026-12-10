-- Which store a row in sd_shops *is*, rather than which one it happens to be.
--
-- There has only ever been one, so every part of the module that needed to
-- name it named it by `myshopify_domain` read from configuration. That works
-- exactly as long as the answer is unambiguous. With two stores the question
-- changes from "what is the configured domain" to "which of these is Local
-- and which is Global", and a domain cannot answer it: the domain is how the
-- store is reached, not what it is for.
--
-- LOCAL and GLOBAL rather than a boolean, because this is a classification
-- and not a flag. `is_global` would read as "the one that is not the normal
-- one", and three years from now the third store would be a second boolean.
--
-- DEFAULT 'LOCAL' is what backfills the existing row. It is deliberately the
-- safe default and not a guess: the store that exists today is the Local one,
-- and anything added later has to say what it is.
ALTER TABLE sd_shops
  ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'LOCAL';

-- Spelled out rather than left to the application. The whole point of the
-- column is that nothing downstream has to wonder what a value means, and a
-- typo that reaches the table would be read as "neither store" by every query
-- that filters on it -- which is silent, and is the failure this is for.
ALTER TABLE sd_shops
  DROP CONSTRAINT IF EXISTS sd_shops_channel_check;
ALTER TABLE sd_shops
  ADD CONSTRAINT sd_shops_channel_check CHECK (channel IN ('LOCAL', 'GLOBAL'));

-- Looking a store up by what it is for.
--
-- Not unique, and that is a decision rather than an omission.
--
-- A unique index on `channel` was written here first, on the reasoning that
-- two rows claiming to be Local would be picked up by whichever query ran
-- first -- and since allocation reads this to decide which shelf an order
-- comes off, ambiguity here is ambiguity about stock. The reasoning holds.
-- The constraint was still the wrong instrument.
--
-- `sd_shops` has never been a two-row table. Eight test suites create an
-- isolated fixture store with its own domain precisely so they do not touch
-- the real one, and a unique channel would have forced every one of them to
-- claim to be the Global store in order to exist. A constraint that makes
-- honest rows lie about what they are is in the wrong place.
--
-- So the ambiguity is detected where it can be reported instead:
-- `ShopContext.byChannel` refuses when more than one active row answers to a
-- channel, and says so, rather than silently taking the first. That is the
-- same shape as the bulk-comment refusal -- resolve when it is unambiguous,
-- refuse and name the problem when it is not -- and it fails safely, which a
-- silent pick never does.
CREATE INDEX IF NOT EXISTS sd_shops_channel_idx
    ON sd_shops (channel) WHERE is_active;

-- Credentials are deliberately NOT here.
--
-- Local's are read from the environment and the Global store's are read the
-- same way, from its own variables. Putting an access token in a table means
-- it is in every backup, in every pg_dump an engineer takes to reproduce a
-- bug, and on the screen of anyone who can run a SELECT. The registry maps
-- channel -> configuration; the database says only which store is which.
