/**
 * Where a request goes next, and what to call where it is.
 *
 * Kept apart from the service that writes rows, because this is the part Finance
 * actually described and the part most likely to be argued about later. It is
 * pure: given a request and a person, it says what may happen. Nothing here
 * reads or writes the database, so every rule below can be tested directly.
 *
 * The chain:
 *
 *     created ─▶ manager ─▶ [purchases] ─▶ finance ─▶ approved
 *
 * The manager step is skipped when the department has no manager, and when the
 * requester is the manager -- nobody approves their own request. The purchases
 * step applies only to requests routed there. Finance is always last, and its
 * approval is what makes a request In Progress.
 */
import type { Principal } from '../../common/auth';

export type ApprovalState =
  | 'DRAFT' | 'MANAGER_PENDING' | 'PURCHASES_PENDING' | 'FINANCE_PENDING'
  | 'APPROVED' | 'REJECTED';

export type PaymentState = 'UNPAID' | 'PARTIAL' | 'PAID';

/** What the states mean together, in the words Finance uses. */
export type RequestLabel =
  | 'Open' | 'On Hold' | 'In Progress' | 'Partial Pay' | 'Complete'
  | 'Rejected' | 'Draft';

/**
 * The single label a person sees.
 *
 * Approval, payment and the hold are separate facts and are stored
 * separately; this is the one place they are combined. The legacy app kept
 * one column and needed a second for the stage anyway, which is how a request
 * could read "Open" while sitting rejected in a pending tab.
 *
 * `held` comes last and is checked first, because a held request is still at
 * its step and still has its payment state -- the hold is the thing a person
 * scanning the list needs to see, and nothing else about the row has changed.
 */
export function labelFor(
  approval: ApprovalState, payment: PaymentState, held = false,
): RequestLabel {
  if (approval === 'REJECTED') return 'Rejected';
  if (approval === 'DRAFT') return 'Draft';
  if (approval !== 'APPROVED') {
    /* Still going through the chain -- and stopped there, if held. The
       database will not let a hold survive onto an APPROVED or REJECTED
       request, so this is the only branch that can be on hold. */
    return held ? 'On Hold' : 'Open';
  }
  if (payment === 'PAID') return 'Complete';
  if (payment === 'PARTIAL') return 'Partial Pay';
  return 'In Progress';                              // approved, nothing paid yet
}

/** Arabic, for the portal's other half. */
export const LABEL_AR: Record<RequestLabel, string> = {
  'Draft': 'مسودة',
  'Open': 'قيد الموافقة',
  'On Hold': 'معلّق',
  'In Progress': 'جاري التنفيذ',
  'Partial Pay': 'مدفوع جزئيًا',
  'Complete': 'مكتمل',
  'Rejected': 'مرفوض',
};

export interface RequestShape {
  requesterId: string;
  departmentId: string;
  route: 'finance' | 'purchases';
  approvalState: ApprovalState;
  paymentState: PaymentState;
  /** Whether it is currently on hold. Orthogonal to the step it is at. */
  held?: boolean;
}

/**
 * The first state a request enters when it is submitted.
 *
 * `departmentManagerIds` is who manages the requesting department. A request
 * from the manager himself skips straight past his own step -- the legacy app
 * has the same rule and it is the one piece of its routing that is unambiguous.
 */
export function firstState(
  r: { requesterId: string; route: 'finance' | 'purchases' },
  departmentManagerIds: string[],
): ApprovalState {
  /*
   * A department with no manager yet still has a manager step.
   *
   * This used to skip straight past it when `departmentManagerIds` was
   * empty, which is how a request raised before anybody was appointed ended
   * up at FINANCE_PENDING — permanently past a step nobody had taken. The
   * manager appointed an hour later never saw it, and nothing anywhere said
   * the department's own approval had been bypassed.
   *
   * It waits instead. Whoever is appointed picks it up in their inbox, in
   * the state it is actually in. Finance can see it meanwhile — see the
   * visibility rule, which no longer hides a MANAGER_PENDING request whose
   * department has nobody to wait for.
   *
   * The requester approving their own request is still skipped: that is a
   * step that would be taken by the person who just took it.
   */
  const requesterIsTheManager = departmentManagerIds.includes(r.requesterId);
  if (!requesterIsTheManager) return 'MANAGER_PENDING';
  return r.route === 'purchases' ? 'PURCHASES_PENDING' : 'FINANCE_PENDING';
}

/** Where an approval at the current step sends it. */
export function nextState(
  current: ApprovalState, route: 'finance' | 'purchases',
): ApprovalState {
  switch (current) {
    case 'MANAGER_PENDING':
      return route === 'purchases' ? 'PURCHASES_PENDING' : 'FINANCE_PENDING';
    case 'PURCHASES_PENDING':
      return 'FINANCE_PENDING';
    case 'FINANCE_PENDING':
      return 'APPROVED';
    default:
      return current;
  }
}

/** Which step a state is waiting on, for the approvals queue. */
export function stepOf(state: ApprovalState): 'MANAGER' | 'PURCHASES' | 'FINANCE' | null {
  if (state === 'MANAGER_PENDING') return 'MANAGER';
  if (state === 'PURCHASES_PENDING') return 'PURCHASES';
  if (state === 'FINANCE_PENDING') return 'FINANCE';
  return null;
}

/**
 * May this person decide this request right now?
 *
 * Deliberately narrow. Holding `finance.request.manage` does not let somebody
 * decide a request that is still with its department manager: the legacy app
 * blocked that too, and it is the rule that stops an approval chain from being
 * quietly skipped by whoever happens to have the most permissions.
 *
 * A hold does not appear here on purpose. Whoever put the request on hold was
 * waiting for something, and when it arrives the natural move is to approve --
 * not to clear the hold and then approve, which is a second button for no
 * reason and a state somebody will forget to leave. Deciding a held request
 * lifts the hold as part of the decision; see `requests.service.ts`.
 */
export function canDecide(p: Principal, r: RequestShape): boolean {
  const step = stepOf(r.approvalState);
  if (!step) return false;

  /* Whoever this step belongs to. */
  const holdsTheStep =
    step === 'MANAGER' ? p.managedDepartmentIds.includes(r.departmentId)
    : step === 'PURCHASES' ? p.permissions.includes('finance.purchases.decide')
    : p.permissions.includes('finance.request.manage');

  if (!holdsTheStep) return false;

  /*
   * Including your own request, when this step is yours.
   *
   * A blanket "never your own" stranded every request raised by the desk it
   * was routed to: Purchasing asking for something that goes to Purchasing,
   * or Finance asking for something that comes back to Finance. Nobody else
   * holds the step, so nobody could ever take it, and the request sat Open
   * for ever with no control anywhere to move it.
   *
   * `firstState` already skips the manager step on the same reasoning — a
   * step taken by the person who just took it is not a check. This is that
   * rule applied to the other two.
   *
   * Nothing else is relaxed. The lifecycle is unchanged: Purchasing still
   * prices the request, names the supplier and raises the order before it
   * can leave their step, and Finance still records the payment against it.
   * What goes is an approval that could never happen, not the work it was
   * standing in front of.
   */
  return true;
}

/**
 * May this person put this request on hold?
 *
 * Exactly the people who could decide it, and for the same reason: a hold is
 * the third thing the desk holding the step can do with it. Approve, reject,
 * or say "not yet, and here is why". Anyone who cannot decide it has no
 * business stopping it either, and anyone who can decide it can already stop
 * it dead by rejecting -- a hold is the gentler version of a power they have.
 *
 * Not for a request already held: holding a held request would overwrite
 * somebody's reason with another one and lose the first.
 */
export function canHold(p: Principal, r: RequestShape): boolean {
  if (r.held) return false;
  return canDecide(p, r);
}

/**
 * May this person lift the hold?
 *
 * Whoever holds the step now, not only the person who placed it. A hold put
 * on by a manager who then went on leave would otherwise outlast anybody's
 * ability to clear it, and the request would sit there with no control
 * anywhere to move it -- which is the failure this whole module keeps being
 * rewritten to avoid.
 */
export function canRelease(p: Principal, r: RequestShape): boolean {
  if (!r.held) return false;
  return canDecide(p, r);
}

/**
 * May this request be edited in place?
 *
 * Only while it is still Open -- before anybody has approved anything. Once the
 * chain has started, a change to the amount is a new decision for everyone who
 * already made one, so it goes through an edit request instead (phase 3).
 *
 * This is the rule that removes the legacy app's worst inconsistency: there,
 * two different code paths could change an amount, one of which checked it
 * against what had been paid and one of which did not.
 */
export function canEditDirectly(p: Principal, r: RequestShape): boolean {
  if (r.requesterId !== p.id) return false;
  return r.approvalState === 'DRAFT' || isOpen(r.approvalState);
}

/** Still going through the chain: submitted, not yet approved or rejected. */
export function isOpen(state: ApprovalState): boolean {
  return state === 'MANAGER_PENDING'
      || state === 'PURCHASES_PENDING'
      || state === 'FINANCE_PENDING';
}

/**
 * May this request be removed?
 *
 * Never once money has moved against it. A request with payments is part of the
 * financial record, and deleting it would leave payments pointing at nothing.
 * Taking it out of circulation is what rejection and archiving are for.
 */
export function canDelete(p: Principal, r: RequestShape): boolean {
  if (r.paymentState !== 'UNPAID') return false;
  return p.permissions.includes('finance.request.manage');
}

/**
 * The reference people quote to each other: PUR-a1b2c3d.
 *
 * The legacy shape is kept on purpose. Staff recognise these, they appear on
 * Zoho records, and migrated rows keep the reference they already had -- which
 * is what makes reconciliation after the migration possible at all.
 */
export function makeReference(code: string, random: () => string): string {
  return `${code}-${random().slice(0, 7).toLowerCase()}`;
}