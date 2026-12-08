/**
 * Which fields of a request each person may see.
 *
 * Visibility decides *which rows* come back. This decides *which fields* of
 * those rows, and it is a separate question with a separate answer: a member of
 * Office may be entitled to see that his request exists and was approved, and
 * not entitled to see what it cost.
 *
 * The rule, from the legacy app and confirmed against its source:
 *
 *   Office, Workshop and Warehouse never see money. Not an amount, not a
 *   vendor, not transfer details -- anywhere. Not in a list, not on the
 *   request, not in a notification, not in an email, not in an export.
 *
 * In the legacy app this is enforced function by function, and three of them
 * miss it: the rejection email carries the amount, the receipt email carries
 * the requested, paid and remaining figures, and the purchase-order field is
 * left on the list rows with the supplier's name in it. Enforcing it in one
 * projection instead means a new screen cannot forget.
 *
 * The other half of the rule is about colleagues, and it has been tightened:
 * a colleague sees that a request exists and where it has got to, and nothing
 * about the money at all. It used to show them the amount -- the thinking
 * being that within one department the figure is not a secret -- but that is
 * not the company's view of it. What a colleague's request cost is between
 * that colleague, their manager and Finance. The account number was never
 * shown and still is not.
 *
 * What Purchases priced a request at is tighter still, and the reason is
 * particular: the requester asked for a thing, not for a sum. Purchases
 * sources it, negotiates it and prices it, and that price is a commercial
 * figure belonging to Purchases and Finance. Showing it back to the person
 * who asked for a new chair turns every request into a conversation about
 * whether the chair was worth it, which is not their decision to take part
 * in. So on a purchases-routed request, even the requester does not see the
 * amount.
 *
 * Pure, so every combination can be checked without a database.
 */
import type { Principal } from '../../common/auth';

const MANAGE = 'finance.request.manage';
const REPORT = 'finance.report.view';
const PURCHASES = 'finance.purchases.decide';

/** What the viewer is, relative to one request. */
export interface ViewerFacts {
  /** They raised it. */
  own: boolean;
  /** They manage the department it came from. */
  managesDepartment: boolean;
  /** The request came from a department that must never see money. */
  requestingDepartmentIsLite: boolean;
  /**
   * Purchases is sourcing and pricing this one.
   *
   * The figure on it is Purchases' commercial price, not something the
   * requester named, so it does not belong to them the way their own stated
   * amount on a finance-routed request does.
   */
  pricedByPurchases?: boolean;
}

export interface Lens {
  /** Amount, and anything derived from it. */
  money: boolean;
  /** Bank, account number, beneficiary, wallet or InstaPay number. */
  transferDetails: boolean;
  /** Supplier name and purchase-order references. */
  vendor: boolean;
}

/**
 * What this person may see of this request.
 *
 * Finance, Purchases and read-only Top Management see everything: they are the
 * people who price, pay and report on it.
 *
 * Everyone else is bounded by the asking department. A lite department's own
 * member -- the person who raised it -- is still shown nothing about money,
 * because the department is not permitted to know what its spending costs.
 * That is deliberate in the original and the one place where "own request"
 * does not open everything.
 */
export function lensFor(p: Principal, f: ViewerFacts): Lens {
  const finance = p.permissions.includes(MANAGE)
    || p.permissions.includes(PURCHASES)
    || p.permissions.includes(REPORT);

  if (finance) return { money: true, transferDetails: true, vendor: true };

  /* The lite rule comes before everything else, including ownership. */
  if (f.requestingDepartmentIsLite) {
    return { money: false, transferDetails: false, vendor: false };
  }

  if (f.own) {
    /*
     * Your own request — but not Purchases' price for it.
     *
     * On a finance-routed request the amount is the one you typed, so
     * hiding it from you would be absurd. On a purchases-routed one it is
     * what Purchases negotiated with a supplier, and that is theirs and
     * Finance's. You still see the supplier and the state; what it cost,
     * no.
     */
    return f.pricedByPurchases
      ? { money: false, transferDetails: true, vendor: true }
      : { money: true, transferDetails: true, vendor: true };
  }

  /* The department's manager approves it, so the manager needs the figure.
     Not the account number: where the money lands is the requester's own
     business and Finance's. */
  if (f.managesDepartment) return { money: true, transferDetails: false, vendor: true };

  /*
   * A colleague: no money at all.
   *
   * This used to return `money: true`, which meant any employee could open
   * any request from their own department and read what it cost — and, on
   * the list, read the amount of every request in it. Nothing about holding
   * a job in the same department entitles somebody to that. They can still
   * see the request exists and where it has reached, which is what makes
   * the list useful for the one legitimate purpose it had.
   */
  return { money: false, transferDetails: false, vendor: false };
}

/**
 * Apply the lens to one request, as it is about to leave the API.
 *
 * Fields that may not be seen are **removed**, not blanked: a null amount
 * already means "Purchases has not priced this yet", and reusing it for "you
 * may not see this" would make the two indistinguishable to the page drawing
 * it. `hidden` says which were taken away, so a screen can say "not shown"
 * rather than inventing a zero.
 */
export function project<T extends Record<string, any>>(
  row: T, lens: Lens,
): T & { hidden?: string[] } {
  const out: Record<string, any> = { ...row };
  const hidden: string[] = [];

  if (!lens.money) {
    for (const k of ['requestedAmount', 'paidTotal', 'remaining']) {
      if (k in out) { delete out[k]; hidden.push(k); }
    }
  }
  if (!lens.transferDetails) {
    for (const k of ['paymentMethod', 'paymentDetails', 'bankName',
                     'accountNumber', 'beneficiaryName']) {
      if (k in out) { delete out[k]; hidden.push(k); }
    }
  }
  if (!lens.vendor) {
    for (const k of ['vendorName', 'vendorZohoId', 'purchaseOrderReference']) {
      if (k in out) { delete out[k]; hidden.push(k); }
    }
  }

  out.hidden = hidden;
  return out as T;
}

/**
 * The same rule, for a line of text rather than a row.
 *
 * Notifications and emails are where the legacy app leaks: the message is
 * assembled somewhere far from the list that was so careful. Anything built
 * for a person goes through here, and a figure for somebody who may not see
 * one is simply not mentioned.
 */
export function moneyPhrase(amount: number | null, lens: Lens): string {
  if (!lens.money || amount === null) return '';
  return amount.toFixed(2);
}