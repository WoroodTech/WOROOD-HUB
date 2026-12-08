-- 0080_finance_request_hold.sql
-- Putting a request on hold at whichever step it has reached.
--
-- A hold is not a step. The request has not moved and nobody has decided
-- anything -- it is still with the same desk, waiting on something outside the
-- portal: a quote that has not come back, a supplier who has not answered, a
-- figure somebody wants to check before committing to it.
--
-- So it is NOT a value of approval_state. Making it one would throw away the
-- thing that matters most when the hold is lifted: which step it was held at.
-- A request held at Purchases and then approved has to go to Finance; one held
-- at the manager's step has to go to Purchases or Finance by its route. With
-- 'ON_HOLD' in the state column that information is gone, and the only ways
-- back are to guess or to keep a second column saying where it came from --
-- which is this, with an extra state nobody can trust.
--
-- Held is an orthogonal fact, like payment_state. The request keeps its step,
-- gains a flag, and nextState() is untouched: lifting the hold and approving
-- resumes exactly where it was. That is the same separation 0029 made between
-- approval and payment, and for the same reason.

ALTER TABLE fin_requests
  ADD COLUMN held_at     timestamptz,
  ADD COLUMN held_by_id  uuid REFERENCES core_users(id),
  ADD COLUMN hold_reason text;

-- A hold says who and why, the way a rejection does. Being stopped with no
-- reason given is the complaint the legacy app generated most, and a hold is
-- more frustrating than a rejection because nothing has been decided at all.
ALTER TABLE fin_requests
  ADD CONSTRAINT fin_requests_hold_is_complete
    CHECK (held_at IS NULL
           OR (held_by_id IS NOT NULL AND length(btrim(hold_reason)) > 0));

-- Only a request still going through the chain can be held. Holding a rejected
-- or fully approved one would be a flag on a row nobody is waiting on, and it
-- would show up in the approvals queue for a step that is already past.
ALTER TABLE fin_requests
  ADD CONSTRAINT fin_requests_hold_is_pending
    CHECK (held_at IS NULL
           OR approval_state IN
              ('MANAGER_PENDING', 'PURCHASES_PENDING', 'FINANCE_PENDING'));

-- "What is held, and whose step is it on." Partial, because held requests are
-- the rare case and the index should stay small enough to be worth having.
CREATE INDEX fin_requests_held_idx
  ON fin_requests (approval_state, held_at DESC)
  WHERE held_at IS NOT NULL AND deleted_at IS NULL;

-- The trail records a hold and a release the way it records an approval: as
-- its own line, at the step it happened on. Without this a request could be
-- held for three weeks and the history would show nothing between the
-- manager's approval and Finance's -- which is exactly the stretch somebody
-- asking "why did this take a month" needs to see.
ALTER TABLE fin_request_approvals
  DROP CONSTRAINT fin_request_approvals_decision_check;

ALTER TABLE fin_request_approvals
  ADD CONSTRAINT fin_request_approvals_decision_check
    CHECK (decision IN ('APPROVED', 'REJECTED', 'HELD', 'RELEASED'));
