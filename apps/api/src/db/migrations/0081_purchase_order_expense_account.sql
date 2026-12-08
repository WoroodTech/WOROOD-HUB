-- 0081_purchase_order_expense_account.sql
-- Which account a purchase order's lines are booked to.
--
-- These lines are free text -- a description and a price -- not catalogue
-- items, so Zoho will not take them without an account to book each against.
-- Until now the code picked one for itself:
--
--   SELECT account_id FROM fin_zoho_accounts
--    WHERE active AND is_expense ORDER BY account_name LIMIT 1
--
-- which is to say: whichever expense account happens to sort first by name.
-- Every purchase order the portal has raised went to that same account,
-- silently, and nothing in the portal ever said which one it was. Out of a
-- chart of nearly two hundred lines, that is a guess dressed up as a default,
-- and it is Finance who finds out at the end of the month.
--
-- So Purchasing chooses it, the way the person recording a payment already
-- chooses one (fin_payments.zoho_expense_account_id, 0032). Stored here
-- rather than only sent, because "what did we book this to" is a question
-- asked months later, and Zoho's answer is not reachable from the portal.

ALTER TABLE fin_purchase_orders
  ADD COLUMN zoho_expense_account_id text;

-- No foreign key to fin_zoho_accounts on purpose. That table is a cache of
-- Zoho's chart and is rewritten on every sync; an account retired in Zoho
-- would take the history of what was booked to it along with it. The id is
-- kept as what it is -- Zoho's, recorded as it stood -- and the name is
-- looked up when there is still a row to look up.
COMMENT ON COLUMN fin_purchase_orders.zoho_expense_account_id IS
  'Zoho account the lines are booked against; chosen by Purchasing. Null on '
  'orders raised before 0081, which all went to the alphabetically first '
  'expense account.';
