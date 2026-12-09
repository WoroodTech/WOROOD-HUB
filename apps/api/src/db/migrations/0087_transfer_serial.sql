-- 0087_transfer_serial.sql
-- Transfers get an issued number, the way receipts do.
--
-- A Receiving has been getting `R.O 001`, `R.O 002` from `wh_serials` since
-- 0052. A Transfer had nothing: the reference was typed, so the ledger holds
-- `604`, `611`, `Q-14`, `359 + 338` and three stray values in the thousands,
-- none of them issued by anything and none guaranteed unique. Two people
-- transferring at the same time could and did reuse a number.
--
-- The format is `TRA-00001`, five digits, widened rather than truncated when
-- the series outgrows it -- `TRA-100000` follows `TRA-99999`.
--
-- ## Where the counter starts
--
-- At one past the highest `TRA-<digits>` already in the ledger, so a database
-- that has been given these numbers by hand continues its own series instead
-- of re-issuing numbers it has already used. A database with none starts at
-- 1. Old free-typed references (`604`, `Q-14`) are deliberately NOT counted:
-- they are a different, unprefixed series, they cannot collide with a
-- `TRA-` string, and the largest of them are mistyped one-offs that would
-- push the first issued number into the thousands for no reason.
--
-- Idempotent: re-running leaves an existing counter alone.

INSERT INTO wh_serials (scope, prefix, pad_width, next_value)
SELECT
  'transfer',
  'TRA-',
  5,
  COALESCE(MAX((substring(patch from 5))::bigint), 0) + 1
FROM wh_movements
WHERE kind = 'Transfer'
  -- Anchored and length-capped: `substring(... from 5)` is only a safe cast
  -- because the pattern guarantees every character after `TRA-` is a digit,
  -- and 16 digits cannot overflow bigint.
  AND patch ~ '^TRA-[0-9]{1,16}$'
ON CONFLICT (scope) DO NOTHING;

-- The SELECT above returns one row even when the ledger has no Transfer at
-- all (MAX over nothing is NULL, coalesced to 0), so the counter always
-- exists after this migration.
