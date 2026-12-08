/**
 * Finance requests: creating them, and moving them along the chain.
 *
 * The rules themselves live in `workflow.ts` and are tested on their own. This
 * service is about rows: reading what a person is allowed to read, writing what
 * they are allowed to write, and keeping the approval trail honest.
 *
 * Two habits run through it:
 *
 * Every decision is taken inside a transaction with the request locked, because
 * two managers pressing Approve at the same moment must not produce two trail
 * entries and one confused state. The legacy app used a script-wide lock for
 * this, which worked because only one script ever ran; a row lock is the same
 * idea without the single-threading.
 *
 * Nothing is trusted from the browser about who may do what. The decision
 * helpers take the principal and the request, and the controller's permission
 * decorator is a first gate rather than the only one.
 */
import {
  BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Principal, can } from '../../common/auth';
import { one, query, tx } from '../../common/db';
import { AuditService, NotificationsService } from '../../core/core.module';
import { NotificationMailer } from '../../core/notifications.controller';
import { awaitingDecisionMail, refusedMail } from './finance-mail';
import { PurchaseOrdersService, type PurchaseOrderLine } from './zoho/purchase-orders.service';
import { SheetsQueueService } from './sheets/sheets-queue.service';
import { config } from '../../common/config';
import {
  canDecide, canDelete, canEditDirectly, canHold, canRelease,
  firstState, labelFor, LABEL_AR,
  makeReference, nextState, stepOf, type ApprovalState, type PaymentState,
} from './workflow';
import { FormError, fieldsFor, validateRequest } from './request-form';
import { lensFor, project, type Lens } from './projection';

const MANAGE = 'finance.request.manage';
const REPORT = 'finance.report.view';
const PURCHASES = 'finance.purchases.decide';

/* What Purchases classifies spending into. The same two the Purchases
   department's own request types are, because a priced request becomes a
   Purchases Log row in the legacy app and feeds one of its two cash-flow
   columns. */
const PURCHASE_TYPES = ['Petty Cash', 'Vendors Payments'];

@Injectable()
export class FinanceRequestsService {
  private readonly log = new Logger('Finance');

  constructor(
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    /*
     * Required, unlike the two below.
     *
     * Raising the order is part of approving a vendor payment, not a
     * separate feature a server might be without — so a module that could
     * not raise one would approve requests Finance then cannot pay.
     */
    private readonly purchaseOrders: PurchaseOrdersService,
    /* Optional: the module works without it, and a server with no mail
       configured should still run the approval chain. */
    private readonly mailer?: NotificationMailer,
    /* Optional, like the mailer: a server with the sheet switched off runs
       the whole module and simply queues nothing. */
    private readonly sheetQueue?: SheetsQueueService,
  ) {}

  /**
   * Send one email alongside a bell notification.
   *
   * Never allowed to fail the thing it is reporting: the decision is already
   * committed and is the part that mattered. A mail server being down is a log
   * line, not a lost approval.
   */
  private async alsoEmail(
    userId: string, notificationId: string | null,
    mail: { subject: string; html: string; text: string },
  ) {
    if (!this.mailer || !config.mail.enabled || !notificationId) return;
    try {
      const person = await one<any>(
        `SELECT email FROM core_users WHERE id=$1 AND deleted_at IS NULL`, [userId]);
      if (!person?.email) return;
      await this.mailer.deliver(notificationId, person.email,
        mail.subject, mail.html, mail.text);
    } catch (e: any) {
      this.log.warn(`could not email ${userId}: ${e?.message ?? e}`);
    }
  }

  /* ------------------------------------------------------------ config -- */

  /**
   * Everything the request form needs, for the one department this person can
   * raise a request for: their own.
   *
   * There is no department picker. In the legacy app each department has its
   * own page behind its own link, so a Marketing employee cannot raise a Tech
   * request -- not because it is forbidden, but because there is nowhere to do
   * it. Offering a list here would have invented a capability nobody asked for
   * and nobody wants.
   *
   * The fields the form shows are computed here too, from the same function
   * the server validates with, so the two cannot disagree about what is being
   * asked for.
   */
  async requestForm(p: Principal) {
    if (!p.departmentId) return { department: null, banks: [], fields: null };

    const r = await one<any>(
      `SELECT f.department_id, f.page_key, f.code, f.route, f.lite,
              f.request_types, f.placeholder, f.placeholder_ar,
              d.name, d.name_ar
         FROM fin_departments f
         JOIN core_departments d ON d.id = f.department_id
        WHERE f.department_id = $1 AND f.active`, [p.departmentId]);

    if (!r) return { department: null, banks: [], fields: null };

    const banks = await query<any>(
      `SELECT name, name_ar FROM fin_banks WHERE active ORDER BY position, name`);

    const base = { lite: r.lite, requestTypes: r.request_types ?? [] };
    return {
      department: {
        id: r.department_id, pageKey: r.page_key, code: r.code,
        name: r.name, nameAr: r.name_ar,
        route: r.route, lite: r.lite,
        requestTypes: r.request_types ?? [],
        placeholder: r.placeholder, placeholderAr: r.placeholder_ar,
      },
      banks: banks.map((b) => ({ name: b.name, nameAr: b.name_ar })),
      /* Both shapes, because a `choice` department switches between them as
         the requester picks, and asking the server again on every click would
         make the form stutter. */
      fields: {
        finance: fieldsFor({ ...base, route: 'finance' }),
        purchases: fieldsFor({ ...base, route: 'purchases' }),
      },
    };
  }

  private async departmentConfig(departmentId: string) {
    const row = await one<any>(
      `SELECT f.*, d.name FROM fin_departments f
         JOIN core_departments d ON d.id = f.department_id
        WHERE f.department_id = $1 AND f.active`, [departmentId]);
    if (!row) {
      throw new BadRequestException('That department does not raise finance requests.');
    }
    return row;
  }

  /* ------------------------------------------------------------ writing -- */

  /**
   * Raise a request.
   *
   * The route is resolved here rather than taken from the browser: a `choice`
   * department's member picks between Finance and Purchases, and everybody else
   * gets what their department's configuration says. Letting the client send a
   * route would let it send `finance` for a department that must go through
   * Purchases.
   */
  async create(p: Principal, dto: {
    type?: string; description: string; moreDetails?: string;
    dueDate: string; requestedAmount?: number;
    paymentMethod?: string; accountNumber?: string;
    bankName?: string; beneficiaryName?: string;
    sendToPurchases?: boolean; submit?: boolean;
  }) {
    /* The department is the requester's own, always. In the legacy app each
       department has its own page reached by its own link, so raising a
       request for somebody else's department is not something that can be
       expressed -- and it should not become possible here just because the
       portal happens to know about all nine. */
    if (!p.departmentId) {
      throw new BadRequestException(
        'You are not in a department yet, so there is nobody to approve a request. '
        + 'Ask an administrator to add you to one.');
    }
    const cfg = await this.departmentConfig(p.departmentId);

    const route: 'finance' | 'purchases' =
      cfg.route === 'choice' ? (dto.sendToPurchases ? 'purchases' : 'finance')
      : cfg.route === 'purchases' ? 'purchases'
      : 'finance';

    /* One place decides what a request must contain, and it depends on where
       the request is going rather than on who is asking. A Marketing request
       sent to Purchases carries no amount, exactly as an Office one does. */
    let clean;
    try {
      clean = validateRequest(dto, {
        route, lite: cfg.lite, requestTypes: cfg.request_types ?? [],
      });
    } catch (e) {
      if (e instanceof FormError) throw new BadRequestException(e.message);
      throw e;
    }

    const managerIds = await this.managersOf(p.departmentId);
    const state: ApprovalState = dto.submit === false
      ? 'DRAFT'
      : firstState({ requesterId: p.id, route }, managerIds);

    const reference = makeReference(cfg.code, () => randomUUID().replace(/-/g, ''));

    const row = await one<any>(
      `INSERT INTO fin_requests
         (reference, department_id, requester_id, requester_department_id,
          charged_to_department_id, type, description, more_details, due_date,
          requested_amount, payment_method, payment_details,
          bank_name, account_number, beneficiary_name, route, approval_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING *`,
      [reference, p.departmentId, p.id, p.departmentId,
       /* Charged to the asking department until Purchases takes it over, which
          is the moment a lite department's spending becomes Purchases' line in
          the cash flow. */
       p.departmentId,
       clean.type, clean.description, clean.moreDetails, clean.dueDate,
       clean.requestedAmount, clean.paymentMethod, clean.paymentDetails,
       clean.bankName, clean.accountNumber, clean.beneficiaryName,
       route, state]);

    await this.audit.write({
      actorId: p.id, moduleKey: 'finance', action: 'request.create',
      entityType: 'fin_request', entityId: row.id,
      payload: { reference, route, state },
    });

    if (state !== 'DRAFT') await this.tellWhoeverIsNext(row);
    return this.view(p, row);
  }

  /**
   * Submit a draft.
   *
   * Separate from creation so a long request can be written in more than one
   * sitting without anyone being asked to approve a half-finished one.
   */
  /* Where a request first reaches the sheet. Not on create: a draft nobody
     has submitted is not a request the accountant should see. */
  async submit(p: Principal, id: string) {
    const row = await this.load(id);
    if (row.requester_id !== p.id) {
      throw new ForbiddenException('Only the person who raised it can submit it.');
    }
    if (row.approval_state !== 'DRAFT') {
      throw new BadRequestException('This request has already been submitted.');
    }

    const managerIds = await this.managersOf(row.department_id);
    const state = firstState({ requesterId: p.id, route: row.route }, managerIds);
    const updated = await one<any>(
      `UPDATE fin_requests SET approval_state=$2 WHERE id=$1 RETURNING *`, [id, state]);

    await this.tellWhoeverIsNext(updated);
    /* Queued, never awaited for its result: the sheet is a mirror, and a
       person pressing Submit should not wait on Google. */
    await this.sheetQueue?.enqueue(id);
    return this.view(p, updated);
  }

  /**
   * Change a request in place.
   *
   * Only the person who raised it, and only while it is still Open -- before
   * anybody has approved anything. After that the amount has been agreed by
   * everyone who decided it, and changing it is a new decision for all of them:
   * that is an edit request, which arrives in phase 3.
   */
  async update(p: Principal, id: string, dto: Record<string, any>) {
    const row = await this.load(id);
    const shape = this.shapeOf(row);

    if (!canEditDirectly(p, shape)) {
      if (row.requester_id !== p.id) {
        throw new ForbiddenException('Only the person who raised it can change it.');
      }
      throw new BadRequestException(
        'This request has been approved. Ask for a change instead, and say why.');
    }

    if (dto.requestedAmount !== undefined && !(dto.requestedAmount > 0)) {
      throw new BadRequestException('The amount must be more than zero.');
    }

    const updated = await one<any>(
      `UPDATE fin_requests SET
         description      = COALESCE($2, description),
         more_details     = COALESCE($3, more_details),
         due_date         = COALESCE($4, due_date),
         requested_amount = COALESCE($5, requested_amount),
         payment_method   = COALESCE($6, payment_method),
         payment_details  = COALESCE($7, payment_details),
         type             = COALESCE($8, type)
       WHERE id = $1 RETURNING *`,
      [id, dto.description ?? null, dto.moreDetails ?? null, dto.dueDate ?? null,
       dto.requestedAmount ?? null, dto.paymentMethod ?? null,
       dto.paymentDetails ?? null, dto.type ?? null]);

    await this.audit.write({
      actorId: p.id, moduleKey: 'finance', action: 'request.update',
      entityType: 'fin_request', entityId: id, payload: dto,
    });
    await this.sheetQueue?.enqueue(id);
    return this.view(p, updated);
  }

  /**
   * Approve or reject, at whichever step the request is waiting on.
   *
   * One endpoint for all three steps rather than one each. Who may act is
   * decided by the state the request is actually in, so a person with several
   * permissions cannot take a step that belongs to somebody else -- and the
   * check is the same one wherever the request came from.
   */
  async decide(
    p: Principal, id: string, decision: 'APPROVED' | 'REJECTED', reason?: string,
    pricing?: {
      type?: string; requestedAmount?: number;
      vendorName?: string; vendorZohoId?: string;
      paymentMethod?: string; accountNumber?: string;
      bankName?: string; beneficiaryName?: string;
    },
    /**
     * Raised with the approval, for a vendor payment.
     *
     * Purchasing commits to a supplier and raises the order in one act.
     * Two calls let the first succeed and the second never happen, which
     * left requests approved onto Finance with no order to pay against.
     */
    /**
     * The order's lines, raised with this approval.
     *
     * Lines only. The supplier comes from the pricing that is being approved
     * in the same call, not from the body: taking it from the body would let
     * an order name a supplier the request does not, and the two would
     * disagree about who is being paid with nothing to say which is right.
     */
    purchaseOrder?: { lines: PurchaseOrderLine[] },
  ) {
    /*
     * A vendor-payment approval and its order are one operation.
     *
     * The decision rules are checked first, so an approval that is not
     * allowed cannot leave an order behind in Zoho; then the order is
     * raised; then the transaction below re-checks everything under its row
     * lock and refuses to record the approval unless the order is there.
     *
     * Raising it inside the transaction instead would hold a row lock open
     * across a call to Zoho, which is how a slow afternoon becomes a locked
     * table.
     */
    const before = await this.load(id);
    const prepared = this.decisionDetails(
      p, before, decision, reason, pricing, purchaseOrder);

    if (prepared.step === 'PURCHASES' && prepared.requiresPurchaseOrder) {
      await this.purchaseOrders.draft(p, id, {
        vendorId: prepared.priced!.vendorZohoId,
        vendorName: prepared.priced!.vendorName,
        lines: purchaseOrder!.lines,
        expectedTotal: prepared.priced!.requestedAmount,
      });
    }

    const result = await tx(async (c) => {
      /* Locked for the duration: two managers pressing Approve together would
         otherwise both read MANAGER_PENDING and both write a trail entry. */
      const { rows } = await c.query(
        `SELECT * FROM fin_requests WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      const row = rows[0];
      if (!row) throw new NotFoundException('No such request.');

      /* The same checks as before the order was raised, now under the row
         lock — which is the pass that decides. */
      const { shape, step, priced, requiresPurchaseOrder } =
        this.decisionDetails(p, row, decision, reason, pricing, purchaseOrder);

      /*
       * The approval is not recorded unless the order actually exists.
       *
       * It was raised a moment ago, before this transaction. If Zoho took it
       * and something here failed, the retry finds it already drafted and
       * carries on; if Zoho refused, this refuses too, and the request stays
       * with Purchasing rather than reaching Finance with nothing to pay
       * against — which is the failure this whole arrangement is for.
       */
      if (requiresPurchaseOrder) {
        const order = await c.query(
          `SELECT status FROM fin_purchase_orders WHERE request_id=$1`, [id]);
        if (order.rows[0]?.status !== 'DRAFTED') {
          throw new BadRequestException(
            'The purchase order was not created in Zoho, so this cannot be '
            + 'approved yet. Try again.');
        }
      }

      const state: ApprovalState = decision === 'REJECTED'
        ? 'REJECTED' : nextState(shape.approvalState, row.route);

      const column = step === 'MANAGER' ? 'manager'
                   : step === 'PURCHASES' ? 'purchases' : 'finance';

      const { rows: out } = await c.query(
        `UPDATE fin_requests SET
           approval_state = $2,
           ${column}_decided_by_id = $3,
           ${column}_decided_at = now(),
           rejected_by_id = CASE WHEN $2 = 'REJECTED' THEN $3 ELSE rejected_by_id END,
           rejected_at = CASE WHEN $2 = 'REJECTED' THEN now() ELSE rejected_at END,
           rejection_reason = CASE WHEN $2 = 'REJECTED' THEN $4 ELSE rejection_reason END,
           /*
            * Deciding lifts the hold.
            *
            * Required, not tidying. A hold may only sit on a request that is
            * still going through the chain (fin_requests_hold_is_pending in
            * 0080), so leaving these set while the state becomes APPROVED or
            * REJECTED would make the row fail its own constraint and take
            * the whole decision down with it.
            *
            * It is also the behaviour that makes sense on its own: whoever
            * held this was waiting for something, and approving is what they
            * do when it arrives. The trail keeps both lines — HELD, then
            * APPROVED — so how long it was stopped for is still readable.
            */
           held_at          = NULL,
           held_by_id       = NULL,
           hold_reason      = NULL,
           type             = COALESCE($5, type),
           requested_amount = COALESCE($6, requested_amount),
           payment_method   = COALESCE($7, payment_method),
           payment_details  = COALESCE($8, payment_details),
           bank_name        = COALESCE($9, bank_name),
           account_number   = COALESCE($10, account_number),
           beneficiary_name = COALESCE($11, beneficiary_name),
           vendor_name      = COALESCE($12, vendor_name),
           /* Zoho's own id for the supplier, not just their name.
              Without it the purchase order has nothing to raise against:
              the next step could show "none on this request" beside a
              supplier the request plainly names. */
           vendor_zoho_id   = COALESCE($14, vendor_zoho_id),
           priced_by_id     = CASE WHEN $5 IS NULL THEN priced_by_id ELSE $3 END,
           priced_at        = CASE WHEN $5 IS NULL THEN priced_at ELSE now() END,
           /* Priced by Purchases means charged to Purchases: this is what the
              legacy app expressed by moving the row into the Purchases Log. */
           charged_to_department_id = CASE WHEN $5 IS NULL THEN charged_to_department_id
                                          ELSE $13 END
         WHERE id = $1 RETURNING *`,
        [id, state, p.id, reason ?? null,
         priced?.type ?? null, priced?.requestedAmount ?? null,
         priced?.paymentMethod ?? null, priced?.paymentDetails ?? null,
         priced?.bankName ?? null, priced?.accountNumber ?? null,
         priced?.beneficiaryName ?? null, priced?.vendorName ?? null,
         priced ? p.departmentId : null,
         priced?.vendorZohoId ?? null]);

      /* Appended, never updated: a request rejected, re-raised and approved
         should not look like one approved first time. */
      await c.query(
        `INSERT INTO fin_request_approvals
           (request_id, step, decision, decided_by_id, reason, amount_at_decision)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, step, decision, p.id, reason ?? null, row.requested_amount]);

      if (reason?.trim()) {
        await c.query(
          `INSERT INTO fin_request_notes (request_id, author_id, body) VALUES ($1,$2,$3)`,
          [id, p.id, reason.trim()]);
      }
      return out[0];
    });

    await this.audit.write({
      actorId: p.id, moduleKey: 'finance', action: `request.${decision.toLowerCase()}`,
      entityType: 'fin_request', entityId: id,
      payload: { reference: result.reference, state: result.approval_state },
    });

    /*
     * Finance approving is what issues the order.
     *
     * Draft → Open in Zoho, which is the moment the order stops being a
     * working copy and becomes something the supplier is held to. That is
     * exactly what Finance's approval means, so the two happen together.
     *
     * It used to be a button on the purchase-order card, pressed by
     * Purchasing whenever they remembered. Two things went wrong with that.
     * Purchasing could issue an order before Finance had approved the money
     * for it — committing the company to a figure nobody had signed off —
     * and far more often nobody pressed it at all, so approved orders sat in
     * Zoho as drafts and the supplier was never sent anything.
     *
     * After the commit, not inside it. The approval is the part that
     * matters and is already recorded; an order Zoho would not issue must
     * not roll back a decision three people made. `markReceived` is
     * idempotent and refuses politely when there is nothing to issue, so a
     * failure here leaves the order drafted and re-issuable rather than
     * lost — and the card says which state it is in.
     */
    /* Read from the committed row rather than from the step computed before
       the lock: APPROVED is reachable only from FINANCE_PENDING, so this is
       the same condition stated in terms of what actually happened. */
    if (decision === 'APPROVED' && result.approval_state === 'APPROVED') {
      await this.issueTheOrder(id, result.reference);
    }

    await this.tellTheRequester(result, decision, p);
    if (decision === 'APPROVED') await this.tellWhoeverIsNext(result);

    return this.view(p, result);
  }

  /**
   * Move this request's purchase order from Draft to Open in Zoho.
   *
   * Swallows everything. The caller is a decision that has already been
   * written down, and the whole point of doing this afterwards is that it
   * cannot take that decision with it when Zoho is unreachable, in dry mode,
   * or simply has no order for this request — which is the ordinary case for
   * every request Purchasing never routed an order through.
   */
  private async issueTheOrder(id: string, reference: string) {
    try {
      /*
       * `issue`, not `markReceived`.
       *
       * The same work without the principal check. `markReceived` is the
       * route's entry point and demands `finance.purchases.decide`, which
       * Finance does not hold — it is Purchasing's permission. Calling it
       * here would have failed on every single approval, silently, because
       * this method swallows.
       *
       * The authorisation that matters has already happened: this runs only
       * after a Finance approval that `canDecide` allowed and the
       * transaction above recorded.
       */
      const issued = await this.purchaseOrders.issue(id);
      if (issued) {
        this.log.log(`${reference}: purchase order issued in Zoho on Finance approval`);
      }
    } catch (e: any) {
      /* Warned, not thrown. The order stays drafted in Zoho and on the card,
         where somebody can see it did not go out. */
      this.log.warn(
        `${reference}: approved, but the purchase order could not be issued `
        + `in Zoho — ${e?.message ?? e}`);
    }
  }

  /**
   * Stop the clock without deciding.
   *
   * The third thing the desk holding a step can do. Approve sends it on,
   * reject ends it, and this says "not yet" — the quote has not come back,
   * the supplier has not answered, somebody wants to check a figure before
   * committing to it.
   *
   * Before this existed those requests were either rejected (which ends them,
   * and means re-raising the whole thing when the answer arrives) or left
   * sitting in the queue looking exactly like one nobody had got to yet.
   * Neither says what is actually true, and the second is why the queue could
   * not be trusted as a list of work outstanding.
   *
   * The request does not move. It keeps its step, so when the hold is lifted
   * it carries on from where it was rather than from somewhere a second state
   * column had to remember for it.
   */
  async hold(p: Principal, id: string, reason: string) {
    const text = (reason ?? '').trim();
    /*
     * A reason is required, not optional.
     *
     * A request that simply reads "On Hold" is worse than one that reads
     * "Open": the requester can see something has deliberately stopped it and
     * has nothing to act on, so they come and ask. The reason is the entire
     * value of the feature — it is what lets them get on with unblocking it.
     */
    if (!text) {
      throw new BadRequestException(
        'Say why it is on hold. The requester sees this, and it is what tells '
        + 'them what to chase.');
    }
    if (text.length > 1000) {
      throw new BadRequestException('Keep the reason under 1000 characters.');
    }

    const result = await tx(async (c) => {
      const { rows } = await c.query(
        `SELECT * FROM fin_requests WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
        [id]);
      const row = rows[0];
      if (!row) throw new NotFoundException('No such request.');

      /*
       * Re-checked under the lock, like every other decision here: two people
       * pressing Hold together would otherwise both pass and the second would
       * overwrite the first one's reason.
       *
       * Permission first, then the state. The other order told somebody with
       * no business touching this request that it was "already on hold",
       * which is both a misleading answer and a fact they had not earned.
       */
      if (!canDecide(p, this.shapeOf(row))) {
        throw new ForbiddenException(
          'Only the desk this request is waiting on can put it on hold.');
      }
      if (!canHold(p, this.shapeOf(row))) {
        throw new BadRequestException('This is already on hold.');
      }

      const { rows: out } = await c.query(
        `UPDATE fin_requests
            SET held_at = now(), held_by_id = $2, hold_reason = $3
          WHERE id = $1 RETURNING *`, [id, p.id, text]);

      /* On the trail at the step it happened, so a request that was stopped
         for three weeks does not read as one that took three weeks to
         approve. */
      await c.query(
        `INSERT INTO fin_request_approvals
           (request_id, step, decision, decided_by_id, reason, amount_at_decision)
         VALUES ($1,$2,'HELD',$3,$4,$5)`,
        [id, stepOf(row.approval_state), p.id, text, row.requested_amount]);

      await c.query(
        `INSERT INTO fin_request_notes (request_id, author_id, body) VALUES ($1,$2,$3)`,
        [id, p.id, text]);

      /* `RETURNING *` carries no joined name, and the holder is the person
         making this call — so the answer says who held it rather than coming
         back with a blank where the name goes until the page refetches. */
      return { ...out[0], held_by_name: p.fullName };
    });

    await this.audit.write({
      actorId: p.id, moduleKey: 'finance', action: 'request.held',
      entityType: 'fin_request', entityId: id,
      payload: { reference: result.reference, state: result.approval_state },
    });

    await this.tellTheRequesterItIsHeld(result, text, p);
    return this.view(p, result);
  }

  /**
   * Lift the hold and put it back in the queue, undecided.
   *
   * Separate from approving on purpose. Whatever was being waited for has
   * arrived, but that does not say the answer is yes — the quote may have
   * come back at twice the figure. This returns the request to the step it
   * never left, for a decision to be taken on its merits.
   *
   * Approving a held request directly also works and lifts the hold as part
   * of the decision; this is for when the answer is "carry on looking at it",
   * not "yes".
   */
  async release(p: Principal, id: string, reason?: string) {
    const text = (reason ?? '').trim().slice(0, 1000);

    const result = await tx(async (c) => {
      const { rows } = await c.query(
        `SELECT * FROM fin_requests WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
        [id]);
      const row = rows[0];
      if (!row) throw new NotFoundException('No such request.');

      /* Permission first here too, for the same reason. */
      if (!canDecide(p, this.shapeOf(row))) {
        throw new ForbiddenException(
          'Only the desk this request is waiting on can lift the hold.');
      }
      if (!canRelease(p, this.shapeOf(row))) {
        throw new BadRequestException('This is not on hold.');
      }

      const { rows: out } = await c.query(
        `UPDATE fin_requests
            SET held_at = NULL, held_by_id = NULL, hold_reason = NULL
          WHERE id = $1 RETURNING *`, [id]);

      await c.query(
        `INSERT INTO fin_request_approvals
           (request_id, step, decision, decided_by_id, reason, amount_at_decision)
         VALUES ($1,$2,'RELEASED',$3,$4,$5)`,
        [id, stepOf(row.approval_state), p.id, text || null, row.requested_amount]);

      return out[0];
    });

    await this.audit.write({
      actorId: p.id, moduleKey: 'finance', action: 'request.released',
      entityType: 'fin_request', entityId: id,
      payload: { reference: result.reference, state: result.approval_state },
    });

    /* Back in somebody's queue, so whoever that is hears about it — the same
       bell as an approval arriving at their step. */
    await this.tellWhoeverIsNext(result);
    return this.view(p, result);
  }

  async remove(p: Principal, id: string) {
    const row = await this.load(id);
    if (!canDelete(p, this.shapeOf(row))) {
      throw new ForbiddenException(
        row.payment_state !== 'UNPAID'
          ? 'A request that has been paid cannot be deleted.'
          : 'You cannot delete this request.');
    }
    await query(
      `UPDATE fin_requests SET deleted_at=now(), deleted_by_id=$2 WHERE id=$1`, [id, p.id]);
    await this.audit.write({
      actorId: p.id, moduleKey: 'finance', action: 'request.delete',
      entityType: 'fin_request', entityId: id, payload: { reference: row.reference },
    });
    return { removed: true };
  }

  /* ------------------------------------------------------------ reading -- */

  /**
   * What a person may see.
   *
   * Three widening circles: own requests always; a manager's departments; and
   * everything for Finance and for read-only Top Management. The projection
   * that decides which *fields* come back is phase 2 -- this is only about
   * which rows.
   */
  private visibility(p: Principal): { sql: string; params: any[] } {
    const managed = p.managedDepartmentIds ?? [];
    const financeEyes = can(p, MANAGE) || can(p, REPORT) || can(p, PURCHASES);

    /* A request still with its department manager has not left the department
       yet, and neither has a draft. Finance seeing either would mean seeing
       spending the department has not finished deciding whether to ask for --
       and would fill the Finance list with requests nobody has committed to.
       So the finance permissions are broad, but they begin where the
       department's own step ends.
    
       Own requests and a manager's own departments are always visible, which
       is what lets the requester watch his draft and the manager see what is
       waiting for him. */
    const departmentPrivate = `(
      r.approval_state NOT IN ('DRAFT', 'MANAGER_PENDING')
      /* Except one waiting on a department that has nobody to wait for.
         Hiding it would strand it: the requester can see it and nobody else,
         until a manager is appointed — which may be never. */
      OR (r.approval_state = 'MANAGER_PENDING'
          AND NOT EXISTS (
            SELECT 1 FROM core_department_managers m
             WHERE m.department_id = r.department_id))
    )`;

    if (financeEyes) {
      if (managed.length) {
        return {
          sql: `(${departmentPrivate} OR r.requester_id = $1 OR r.department_id = ANY($2::uuid[]))`,
          params: [p.id, managed],
        };
      }
      return { sql: `(${departmentPrivate} OR r.requester_id = $1)`, params: [p.id] };
    }

    if (managed.length) {
      return {
        sql: `(r.requester_id = $1
               OR (r.department_id = ANY($2::uuid[]) AND r.approval_state <> 'DRAFT'))`,
        params: [p.id, managed],
      };
    }
    /* Everyone else sees their own, drafts included -- a draft is a private
       note to yourself until you submit it. */
    return { sql: 'r.requester_id = $1', params: [p.id] };
  }

  /**
   * What each department has asked for and been paid, for the page header.
   *
   * Built on the same `visibility` clause the list uses, deliberately. The
   * numbers here are an aggregate of exactly the rows the person could already
   * open one by one, so the cards can never reveal a department somebody is
   * not allowed to see -- and nobody has to keep two notions of who sees what
   * in step as the rules change.
   *
   * A consequence worth stating: a department manager sees their own
   * department's totals and nothing else. That is not a reduced version of an
   * executive's view; it is the same query answering a narrower question.
   *
   * Drafts are excluded whatever the viewer's rights. A draft is money nobody
   * has committed to asking for, and counting it would make a department's
   * total move when somebody opens a form and wanders off.
   */
  async summary(p: Principal, opts: { state?: string } = {}) {
    const v = this.visibility(p);
    const params: any[] = [...v.params];
    const where: string[] = [
      'r.deleted_at IS NULL',
      v.sql,
      `r.approval_state <> 'DRAFT'`,
    ];

    if (opts.state === 'open') where.push(`r.approval_state IN
      ('MANAGER_PENDING','PURCHASES_PENDING','FINANCE_PENDING')`);
    if (opts.state === 'approved') where.push(`r.approval_state = 'APPROVED'`);
    if (opts.state === 'rejected') where.push(`r.approval_state = 'REJECTED'`);
    /* Held requests are still open, so they are in 'open' too. This is the
       narrower question — "what is stopped" — which is the one worth asking
       at the end of a week, and the only way to ask it without reading every
       open row. */
    if (opts.state === 'held') where.push(`r.held_at IS NOT NULL`);

    const rows = await query<any>(
      `SELECT r.department_id,
              d.name AS department_name, d.name_ar AS department_name_ar,
              f.code AS department_code,
              count(*) AS requests,
              /* Unpriced requests are real requests with no number yet — a
                 Purchases-routed one carries none until Purchases prices it.
                 Counted in the count, absent from the money, and reported
                 separately so a total that looks low is explained rather
                 than just wrong. */
              count(*) FILTER (WHERE r.requested_amount IS NULL) AS unpriced,
              COALESCE(sum(r.requested_amount), 0) AS requested,
              COALESCE(sum(paid.total), 0) AS paid
         FROM fin_requests r
         JOIN core_departments d ON d.id = r.department_id
         LEFT JOIN fin_departments f ON f.department_id = r.department_id
         LEFT JOIN LATERAL (
           SELECT sum(amount) AS total FROM fin_payments WHERE request_id = r.id
         ) paid ON true
        WHERE ${where.join(' AND ')}
        GROUP BY r.department_id, d.name, d.name_ar, f.code
        ORDER BY sum(r.requested_amount) DESC NULLS LAST`,
      params);

    const departments = rows.map((r) => ({
      departmentId: r.department_id,
      name: r.department_name,
      nameAr: r.department_name_ar,
      code: r.department_code ?? null,
      requests: Number(r.requests),
      unpriced: Number(r.unpriced),
      requested: Number(r.requested),
      paid: Number(r.paid),
      outstanding: Number(r.requested) - Number(r.paid),
    }));

    return {
      departments,
      total: {
        requests: departments.reduce((n, d) => n + d.requests, 0),
        unpriced: departments.reduce((n, d) => n + d.unpriced, 0),
        requested: departments.reduce((n, d) => n + d.requested, 0),
        paid: departments.reduce((n, d) => n + d.paid, 0),
        outstanding: departments.reduce((n, d) => n + d.outstanding, 0),
      },
      /* The page shows the cards only when they say something: one department
         is the person's own list with a heading on it. */
      meaningful: departments.length > 1,
    };
  }

  /**
   * The departments this person has any requests visible in.
   *
   * Built from the same clause, so the filter can only offer what the list
   * would answer. Naming every department in the company instead would tell a
   * requester which departments exist and how many — not theirs to learn from
   * a dropdown.
   */
  async departmentsInScope(p: Principal) {
    const v = this.visibility(p);
    const rows = await query<any>(
      `SELECT DISTINCT r.department_id, d.name, d.name_ar
         FROM fin_requests r
         JOIN core_departments d ON d.id = r.department_id
        WHERE r.deleted_at IS NULL AND ${v.sql}
        ORDER BY d.name`, v.params);
    return rows.map((r) => ({
      departmentId: r.department_id, name: r.name, nameAr: r.name_ar,
    }));
  }

  async list(p: Principal, opts: {
    mine?: boolean; departmentId?: string; state?: string;
    limit?: number; offset?: number;
  } = {}) {
    const v = this.visibility(p);
    const params: any[] = [...v.params];
    const where: string[] = ['r.deleted_at IS NULL', v.sql];

    if (opts.mine) { params.push(p.id); where.push(`r.requester_id = $${params.length}`); }
    if (opts.departmentId) {
      params.push(opts.departmentId); where.push(`r.department_id = $${params.length}`);
    }
    if (opts.state === 'open') where.push(`r.approval_state IN
      ('MANAGER_PENDING','PURCHASES_PENDING','FINANCE_PENDING')`);
    if (opts.state === 'approved') where.push(`r.approval_state = 'APPROVED'`);
    if (opts.state === 'rejected') where.push(`r.approval_state = 'REJECTED'`);
    /* Held requests are still open, so they are in 'open' too. This is the
       narrower question — "what is stopped" — which is the one worth asking
       at the end of a week, and the only way to ask it without reading every
       open row. */
    if (opts.state === 'held') where.push(`r.held_at IS NOT NULL`);

    const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
    const offset = Math.max(opts.offset ?? 0, 0);
    params.push(limit, offset);

    const rows = await query<any>(
      `SELECT r.*, u.full_name AS requester_name, d.name AS department_name,
              d.name_ar AS department_name_ar, f.lite AS department_is_lite,
              hu.full_name AS held_by_name
         FROM fin_requests r
         LEFT JOIN core_users u ON u.id = r.requester_id
         JOIN core_departments d ON d.id = r.department_id
         LEFT JOIN fin_departments f ON f.department_id = r.department_id
         LEFT JOIN core_users hu ON hu.id = r.held_by_id
        WHERE ${where.join(' AND ')}
        ORDER BY r.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`, params);

    const total = await one<any>(
      `SELECT count(*) AS n FROM fin_requests r WHERE ${where.join(' AND ')}`,
      params.slice(0, params.length - 2));

    return {
      requests: await Promise.all(rows.map((r) => this.view(p, r))),
      total: Number(total?.n ?? 0),
    };
  }

  /**
   * What is waiting for this person to decide.
   *
   * Asked as three separate conditions rather than one clever query, because
   * the three steps have genuinely different rules and a union of them is
   * easier to read -- and to correct -- than a disjunction of joins.
   */
  async approvalsQueue(p: Principal) {
    const clauses: string[] = [];
    /* Nothing is bound up front any more: the own-request exclusion was the
       only thing that used p.id, and Postgres refuses a parameter the
       statement never mentions. */
    const params: any[] = [];

    const managed = p.managedDepartmentIds ?? [];
    if (managed.length) {
      params.push(managed);
      clauses.push(`(r.approval_state = 'MANAGER_PENDING'
                     AND r.department_id = ANY($${params.length}::uuid[]))`);
    }
    if (can(p, PURCHASES)) clauses.push(`r.approval_state = 'PURCHASES_PENDING'`);
    if (can(p, MANAGE)) clauses.push(`r.approval_state = 'FINANCE_PENDING'`);

    if (!clauses.length) return { requests: [], total: 0 };

    const rows = await query<any>(
      `SELECT r.*, u.full_name AS requester_name, d.name AS department_name,
              d.name_ar AS department_name_ar, f.lite AS department_is_lite,
              hu.full_name AS held_by_name
         FROM fin_requests r
         LEFT JOIN core_users u ON u.id = r.requester_id
         JOIN core_departments d ON d.id = r.department_id
         LEFT JOIN fin_departments f ON f.department_id = r.department_id
         LEFT JOIN core_users hu ON hu.id = r.held_by_id
        WHERE r.deleted_at IS NULL
          AND (${clauses.join(' OR ')})
          /* Your own included, when the step is yours.
             Excluding them hid exactly the requests nobody else could take —
             Purchasing's own purchases, Finance's own expenses — so they
             never appeared in anyone's queue and sat Open for ever. */
        ORDER BY r.due_date, r.created_at`, params);

    return {
      requests: await Promise.all(rows.map((r) => this.view(p, r))),
      total: rows.length,
    };
  }

  async get(p: Principal, id: string) {
    const row = await one<any>(
      `SELECT r.*, u.full_name AS requester_name, d.name AS department_name,
              d.name_ar AS department_name_ar, f.lite AS department_is_lite,
              hu.full_name AS held_by_name
         FROM fin_requests r
         LEFT JOIN core_users u ON u.id = r.requester_id
         JOIN core_departments d ON d.id = r.department_id
         LEFT JOIN fin_departments f ON f.department_id = r.department_id
         LEFT JOIN core_users hu ON hu.id = r.held_by_id
        WHERE r.id = $1 AND r.deleted_at IS NULL`, [id]);
    if (!row) throw new NotFoundException('No such request.');

    /* The same rule as the list, so a request that is not in somebody's list
       cannot be opened by guessing its address either. */
    const own = row.requester_id === p.id;
    const managesIt = (p.managedDepartmentIds ?? []).includes(row.department_id);
    const departmentPrivate =
      row.approval_state === 'DRAFT' || row.approval_state === 'MANAGER_PENDING';
    const financeEyes = can(p, MANAGE) || can(p, REPORT) || can(p, PURCHASES);

    const maySee = own
      || (managesIt && row.approval_state !== 'DRAFT')
      || (financeEyes && !departmentPrivate);
    if (!maySee) throw new NotFoundException('No such request.');

    const view = await this.view(p, row);
    return {
      ...view,
      /* The same answer the request itself gave: if the amount was taken
         out of `view`, it does not come back in the history underneath. */
      approvals: await this.trail(id, !view.hidden?.includes('requestedAmount')),
      notes: await this.notes(p, id),
    };
  }

  /**
   * Who decided what, and when.
   *
   * `showAmounts` is the request's own lens, passed in. The trail records
   * what the figure was at each decision — which is the right thing to keep
   * and the wrong thing to show to somebody the figure is hidden from. It
   * was the third place the price of a purchases request stayed readable
   * after the Amount row had been taken off the request and the total off
   * the order: "Purchases · Approved · at EGP 4,500", on the same page.
   */
  private async trail(id: string, showAmounts: boolean) {
    const rows = await query<any>(
      `SELECT a.step, a.decision, a.reason, a.created_at, a.amount_at_decision,
              u.full_name AS decided_by_name
         FROM fin_request_approvals a
         JOIN core_users u ON u.id = a.decided_by_id
        WHERE a.request_id = $1 ORDER BY a.created_at`, [id]);
    return rows.map((a) => ({
      step: a.step, decision: a.decision, reason: a.reason,
      decidedBy: a.decided_by_name,
      amountAtDecision: !showAmounts || a.amount_at_decision === null
        ? null : Number(a.amount_at_decision),
      at: new Date(a.created_at).toISOString(),
    }));
  }

  async notes(p: Principal, id: string) {
    /* Internal notes are for Finance and Purchases to talk among themselves.
       The legacy app rewrote note text for departments that must not see
       money, which lost the real note; keeping them as separate rows means the
       note survives and simply is not shown. */
    const internalToo = can(p, MANAGE) || can(p, PURCHASES) || can(p, REPORT);
    const rows = await query<any>(
      `SELECT n.id, n.body, n.internal, n.created_at, u.full_name AS author_name
         FROM fin_request_notes n
         JOIN core_users u ON u.id = n.author_id
        WHERE n.request_id = $1 AND n.deleted_at IS NULL
          AND ($2::boolean OR NOT n.internal)
        ORDER BY n.created_at`, [id, internalToo]);
    return rows.map((n) => ({
      id: n.id, body: n.body, internal: n.internal,
      author: n.author_name, at: new Date(n.created_at).toISOString(),
    }));
  }

  async addNote(p: Principal, id: string, body: string, internal = false) {
    const row = await this.load(id);
    if (internal && !(can(p, MANAGE) || can(p, PURCHASES))) {
      throw new ForbiddenException('Only Finance and Purchases can leave an internal note.');
    }
    const text = body.trim();
    if (!text) throw new BadRequestException('Write something first.');

    const note = await one<any>(
      `INSERT INTO fin_request_notes (request_id, author_id, body, internal)
       VALUES ($1,$2,$3,$4) RETURNING id, created_at`, [id, p.id, text, internal]);
    return {
      id: note.id, body: text, internal,
      author: p.fullName, at: new Date(note.created_at).toISOString(),
    };
  }

  /**
   * What Purchases must supply when it approves.
   *
   * The same rules the request form applies when a department prices its own
   * spending -- a type, a positive amount, a way to send the money, and a
   * beneficiary for a bank transfer -- because it is the same question being
   * answered by somebody else. Validating it here rather than trusting the
   * screen means a request cannot leave Purchases half-priced.
   */
  /**
   * Everything the decision needs, checked without writing anything.
   *
   * Called twice: once before the transaction, so an approval that is not
   * allowed cannot leave a purchase order behind in Zoho, and once inside
   * it under the row lock, which is the check that counts.
   */
  private decisionDetails(
    p: Principal, row: any, decision: 'APPROVED' | 'REJECTED', reason?: string,
    pricing?: any, purchaseOrder?: { lines: PurchaseOrderLine[] },
  ) {
    const shape = this.shapeOf(row);
    const step = stepOf(shape.approvalState);
    if (!step) {
      throw new BadRequestException(
        row.approval_state === 'DRAFT'
          ? 'This request has not been submitted yet.'
          : 'This request has already been decided.');
    }
    if (!canDecide(p, shape)) {
      /* Own-request is no longer a reason on its own — the step's own
         authority may take it, or it would strand. What is left is simply
         not holding the step. */
      throw new ForbiddenException('This request is not waiting for you.');
    }
    if (decision === 'REJECTED' && !reason?.trim()) {
      throw new BadRequestException('Say why it is being rejected.');
    }

    const priced = step === 'PURCHASES' && decision === 'APPROVED'
      ? this.validatePricing(pricing, row) : null;

    /* A vendor payment is raised as an order against the supplier, so the
       lines are part of the approval rather than a later step somebody can
       skip — which is what left requests approved with no order to pay
       against. */
    const requiresPurchaseOrder = priced?.type === 'Vendors Payments';
    if (requiresPurchaseOrder && !purchaseOrder?.lines?.length) {
      throw new BadRequestException(
        'Add the purchase order lines before approving this vendor payment.');
    }

    return { shape, step, priced, requiresPurchaseOrder };
  }

  private validatePricing(pricing: any, row: any): Record<string, any> {
    if (!pricing) {
      throw new BadRequestException(
        'Say what this costs and how it should be paid before approving it.');
    }
    const cfg = { route: 'finance' as const, lite: false, requestTypes: PURCHASE_TYPES };
    try {
      const clean = validateRequest({
        /* The description and dates are the department's and are not being
           re-asked; only the pricing half is checked. */
        description: row.description,
        moreDetails: row.more_details ?? 'priced by Purchases',
        dueDate: row.due_date instanceof Date
          ? row.due_date.toISOString().slice(0, 10) : String(row.due_date),
        type: pricing.type,
        requestedAmount: pricing.requestedAmount,
        paymentMethod: pricing.paymentMethod,
        accountNumber: pricing.accountNumber,
        bankName: pricing.bankName,
        beneficiaryName: pricing.beneficiaryName,
      }, cfg);

      const vendorName = (pricing.vendorName ?? '').trim() || null;
      const vendorZohoId = (pricing.vendorZohoId ?? '').trim() || null;

      /*
       * A vendor payment needs the vendor.
       *
       * It is the next step's whole input: Purchasing raises the order
       * against this supplier, and without one they are stopped with
       * nothing to do about it but send the request back. Caught here, at
       * the point the choice is made, rather than one desk later.
       */
      if (clean.type === 'Vendors Payments' && !vendorName) {
        throw new BadRequestException(
          'Choose the supplier. A vendor payment is raised as a purchase '
          + 'order against them, and there is nothing to raise it against '
          + 'without one.');
      }

      /*
       * And Zoho's id for them, not only the name.
       *
       * The order is raised against the id. A name typed rather than chosen
       * from the list matches nobody in Zoho, and the approval would fail at
       * the order with the supplier apparently named — which is exactly how
       * "none on this request" appeared beside a supplier the request
       * plainly showed.
       */
      if (clean.type === 'Vendors Payments' && !vendorZohoId) {
        throw new BadRequestException(
          'Choose the supplier from the list rather than typing one: the '
          + 'purchase order is raised against their record in Zoho.');
      }

      return {
        type: clean.type,
        requestedAmount: clean.requestedAmount,
        paymentMethod: clean.paymentMethod,
        paymentDetails: clean.paymentDetails,
        bankName: clean.bankName,
        accountNumber: clean.accountNumber,
        beneficiaryName: clean.beneficiaryName,
        vendorName,
        vendorZohoId,
      };
    } catch (e) {
      if (e instanceof FormError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  /**
   * Why no email arrived.
   *
   * Five things have to line up, and from the outside every failure looks the
   * same -- nothing in the inbox. This reports each separately, and optionally
   * sends a real message so the answer is what SES actually said rather than
   * what ought to happen.
   */
  async mailCheck(p: Principal, to?: string) {
    const holders = await query<{ id: string; full_name: string; email: string }>(
      `SELECT DISTINCT u.id, u.full_name, u.email FROM core_users u
         JOIN core_user_roles ur ON ur.user_id = u.id
         JOIN core_role_permissions rp ON rp.role_id = ur.role_id
         JOIN core_permissions p2 ON p2.id = rp.permission_id
        WHERE p2.key = $1 AND u.deleted_at IS NULL AND u.status = 'ACTIVE'`,
      [MANAGE]);

    const managers = await query<{ department: string; full_name: string; email: string }>(
      `SELECT d.name AS department, u.full_name, u.email
         FROM core_department_managers m
         JOIN core_users u ON u.id = m.user_id
         JOIN core_departments d ON d.id = m.department_id
        WHERE u.deleted_at IS NULL AND u.status = 'ACTIVE'
        ORDER BY d.name`);

    const result: Record<string, unknown> = {
      mailEnabled: config.mail.enabled,
      from: config.mail.from || '(not set)',
      /* The quiet one: an email that arrives with a link to localhost is worse
         than no email, because it looks like it worked. */
      portalOrigin: config.portalOrigin,
      portalOriginLooksReal: !/localhost|127\.0\.0\.1/.test(config.portalOrigin),
      mailerWired: !!this.mailer,
      /* Nobody holding the permission means nobody is in the list to email,
         however well the rest of it works. */
      financeApprovers: holders.map((h) => ({
        name: h.full_name, email: h.email, hasAddress: !!h.email,
      })),
      departmentManagers: managers.map((m) => ({
        department: m.department, name: m.full_name,
        email: m.email, hasAddress: !!m.email,
      })),
    };

    if (to) {
      if (!this.mailer) {
        result.testSend = { sent: false, error: 'the mailer is not available' };
      } else {
        const id = await this.notifications.notify(
          p.id, 'finance', 'Mail check', 'A test from the Finance module.', 'INFO');
        try {
          await this.mailer.deliver(id ?? 'mail-check', to,
            'WOROOD HUB — mail check',
            '<p>If you are reading this, Finance emails will reach you.</p>',
            'If you are reading this, Finance emails will reach you.');
          result.testSend = { sent: true, to };
        } catch (e: any) {
          result.testSend = { sent: false, to, error: e?.message ?? String(e) };
        }
      }
    }
    return result;
  }

  /* ------------------------------------------------------------ helpers -- */

  private async load(id: string) {
    const row = await one<any>(
      `SELECT * FROM fin_requests WHERE id=$1 AND deleted_at IS NULL`, [id]);
    if (!row) throw new NotFoundException('No such request.');
    return row;
  }

  private shapeOf(row: any) {
    return {
      requesterId: row.requester_id,
      departmentId: row.department_id,
      route: row.route as 'finance' | 'purchases',
      approvalState: row.approval_state as ApprovalState,
      paymentState: row.payment_state as PaymentState,
      held: !!row.held_at,
    };
  }

  private async managersOf(departmentId: string): Promise<string[]> {
    const rows = await query<{ user_id: string }>(
      `SELECT user_id FROM core_department_managers WHERE department_id = $1`,
      [departmentId]);
    return rows.map((r) => r.user_id);
  }

  /**
   * Which departments must never see money.
   *
   * Cached for the life of the process: it is nine rows that change when
   * somebody reorganises the company, and the alternative was reading it from
   * whatever row happened to be at hand -- which is how the privacy rule
   * silently stopped applying on the paths that build a row with RETURNING *
   * instead of the join. Looking it up here means no caller can forget.
   */
  private liteDepartments: Set<string> | null = null;
  private async isLite(departmentId: string): Promise<boolean> {
    if (!this.liteDepartments) {
      const rows = await query<{ department_id: string }>(
        `SELECT department_id FROM fin_departments WHERE lite`);
      this.liteDepartments = new Set(rows.map((r) => r.department_id));
    }
    return this.liteDepartments.has(departmentId);
  }

  private async view(p: Principal, row: any) {
    const held = !!row.held_at;
    const label = labelFor(row.approval_state, row.payment_state, held);

    /* Which fields leave this API at all. Applied once, here, so every screen
       and every message is bound by it -- the legacy app checks in each
       function and three of them forget. */
    const lens = lensFor(p, {
      own: row.requester_id === p.id,
      managesDepartment: (p.managedDepartmentIds ?? []).includes(row.department_id),
      requestingDepartmentIsLite: row.department_is_lite !== undefined
        ? !!row.department_is_lite
        : await this.isLite(row.department_id),
      /* Purchases priced it, so the figure is theirs and Finance's — not
         the requester's, even though they raised it. */
      pricedByPurchases: row.route === 'purchases',
    });

    return project({
      id: row.id,
      reference: row.reference,
      departmentId: row.department_id,
      departmentName: row.department_name ?? null,
      departmentNameAr: row.department_name_ar ?? null,
      requester: {
        id: row.requester_id,
        /* A migrated request may have no account behind it -- its author has
           left -- so the name the spreadsheet recorded stands in. Without this
           the oldest requests would show no requester at all. */
        fullName: row.requester_name ?? row.legacy_requested_by ?? null,
        formerColleague: !row.requester_id && !!row.legacy_requested_by,
      },
      type: row.type,
      description: row.description,
      moreDetails: row.more_details,
      dueDate: row.due_date instanceof Date
        ? row.due_date.toISOString().slice(0, 10) : row.due_date,
      /* Null until Purchases prices it, and it must stay null: Number(null) is
         zero, which would show a request nobody has costed yet as costing
         nothing -- and would quietly feed a zero into the cash flow. */
      requestedAmount: row.requested_amount === null ? null : Number(row.requested_amount),
      paymentMethod: row.payment_method,
      paymentDetails: row.payment_details,
      route: row.route,
      approvalState: row.approval_state,
      paymentState: row.payment_state,
      label, labelAr: LABEL_AR[label],
      waitingOn: stepOf(row.approval_state),
      rejectionReason: row.rejection_reason,
      vendorName: row.vendor_name,
      /* So the purchase order can be raised against the supplier the
         request already names, rather than asking for one again. */
      vendorZohoId: row.vendor_zoho_id,
      createdAt: new Date(row.created_at).toISOString(),
      canDecide: canDecide(p, this.shapeOf(row)),
      canEdit: canEditDirectly(p, this.shapeOf(row)),
      canDelete: canDelete(p, this.shapeOf(row)),
      /*
       * The hold, as four fields rather than one flag.
       *
       * Who and why are the whole point of it. A request that simply reads
       * "On Hold" with no reason is the thing people chase round the office
       * asking about, and the reason is already stored — not sending it
       * would be withholding the only part that saves anybody a phone call.
       */
      held,
      heldAt: row.held_at ? new Date(row.held_at).toISOString() : null,
      heldBy: row.held_by_name ?? null,
      holdReason: row.hold_reason ?? null,
      canHold: canHold(p, this.shapeOf(row)),
      canRelease: canRelease(p, this.shapeOf(row)),
      /* Purchases has to supply the pricing when it approves, so the screen
         needs to know to ask for it. */
      needsPricing: row.approval_state === 'PURCHASES_PENDING' && !row.priced_at,
      pricedAt: row.priced_at ? new Date(row.priced_at).toISOString() : null,
      bankName: row.bank_name ?? null,
      accountNumber: row.account_number ?? null,
      beneficiaryName: row.beneficiary_name ?? null,
    }, lens);
  }

  /* ------------------------------------------------------ notifications -- */

  /**
   * Tell whoever the request is now waiting on.
   *
   * Failures are logged and swallowed. The decision is already committed and
   * is the part that mattered; a bell that did not ring is worth a log line,
   * not a rolled-back approval. The legacy app takes the same view, and it is
   * the right one.
   */
  private async tellWhoeverIsNext(row: any) {
    try {
      const step = stepOf(row.approval_state);
      if (!step) return;

      const title = `${row.reference} needs your approval`;
      /* The description, never the amount: this message goes to managers and
         to permission holders alike, and the request itself shows each of them
         whatever they are entitled to see. */
      const body = `${row.description}`.slice(0, 160);
      const link = `/finance/requests/${row.id}`;

      if (step === 'MANAGER') {
        const managers = await this.managersOf(row.department_id);
        const mail = awaitingDecisionMail({
          reference: row.reference, description: row.description,
          departmentName: row.department_name ?? '', 
          requesterName: row.requester_name ?? row.legacy_requested_by ?? 'a colleague',
          url: `${config.portalOrigin}${link}`,
        }, 'MANAGER');

        await Promise.all(managers
          .filter((id) => id !== row.requester_id)
          .map(async (id) => {
            /* A manager is one person and the whole chain stops at them, so
               this is one of the two things worth an email. */
            const notificationId = await this.notifications
              .notify(id, 'finance', title, body, 'INFO', link).catch(() => null);
            await this.alsoEmail(id, notificationId, mail);
          }));
        return;
      }
      /*
       * Finance and Purchases, by permission.
       *
       * Not notifyPermissionHolders: it sends and returns nothing, so there is
       * no notification id to hang an email on, and no link either. That left
       * the two steps where work actually queues up -- Purchases pricing and
       * Finance approving -- with a bell and no email, which is the opposite
       * of the right way round. A bell is seen by somebody already in the
       * portal; an email reaches somebody who is not.
       */
      const holders = await query<{ id: string }>(
        `SELECT DISTINCT u.id FROM core_users u
           JOIN core_user_roles ur ON ur.user_id = u.id
           JOIN core_role_permissions rp ON rp.role_id = ur.role_id
           JOIN core_permissions p ON p.id = rp.permission_id
          WHERE p.key = $1 AND u.deleted_at IS NULL AND u.status = 'ACTIVE'`,
        [step === 'PURCHASES' ? PURCHASES : MANAGE]);

      const mail = awaitingDecisionMail({
        reference: row.reference, description: row.description,
        departmentName: row.department_name ?? '',
        requesterName: row.requester_name ?? row.legacy_requested_by ?? 'a colleague',
        url: `${config.portalOrigin}${link}`,
      }, step);

      await Promise.all(holders
        /* Nobody is told about their own request, at any step. */
        .filter((u) => u.id !== row.requester_id)
        .map(async (u) => {
          const notificationId = await this.notifications
            .notify(u.id, 'finance', title, body, 'INFO', link).catch(() => null);
          await this.alsoEmail(u.id, notificationId, mail);
        }));
    } catch (e: any) {
      this.log.warn(`could not notify for ${row.reference}: ${e?.message ?? e}`);
    }
  }

  /**
   * Tell the person who raised it what happened.
   *
   * No figure appears in any of these. The legacy app puts the amount in the
   * rejection email and the requested, paid and remaining figures in the
   * receipt email, which is how a department that must never see money sees
   * it -- the list was careful and the message, written somewhere else, was
   * not. The safest way not to leak a number is not to send one: the request
   * itself is one click away and shows whatever the reader may see.
   */
  private async tellTheRequester(row: any, decision: string, actor: Principal) {
    /* Only a refusal is emailed. Approved, part-paid and paid all stay in the
       bell: an inbox that fills with progress updates is one where the message
       that needed acting on gets missed. */
    try {
      const approved = decision === 'APPROVED';
      const done = row.approval_state === 'APPROVED';
      const link = `/finance/requests/${row.id}`;
      const notificationId = await this.notifications.notify(
        row.requester_id, 'finance',
        approved
          ? (done ? `${row.reference} is approved` : `${row.reference} moved forward`)
          : `${row.reference} was rejected`,
        approved
          ? (done ? 'It is now waiting to be paid.' : `Approved by ${actor.fullName}.`)
          : (row.rejection_reason ?? ''),
        approved ? 'INFO' : 'WARNING',
        link);

      /* A refusal ends the request, and the person has to do something about
         it -- raise a new one, or stop waiting. That earns an email. Moving to
         the next step does not. */
      if (!approved && row.requester_id) {
        await this.alsoEmail(row.requester_id, notificationId, refusedMail({
          reference: row.reference, description: row.description,
          departmentName: row.department_name ?? '',
          requesterName: row.requester_name ?? '',
          reason: row.rejection_reason ?? undefined,
          url: `${config.portalOrigin}${link}`,
        }));
      }
    } catch (e: any) {
      this.log.warn(`could not notify requester of ${row.reference}: ${e?.message ?? e}`);
    }
  }

  /**
   * Tell the requester their request has been stopped, and why.
   *
   * The bell, not an email, on the same reasoning as the rest: a hold is not
   * the end of the request and does not demand an answer today. But it does
   * get the reason in full, because the reason is usually a thing only the
   * requester can clear -- a missing quote, an unanswered supplier -- and
   * leaving them to discover a stalled request by checking is how a week goes
   * by on something that needed a phone call.
   *
   * WARNING rather than INFO: nothing is wrong, but it is stopped, and that
   * is worth the stronger of the two the bell has.
   */
  private async tellTheRequesterItIsHeld(row: any, reason: string, actor: Principal) {
    try {
      if (!row.requester_id) return;    // a migrated request whose author has left
      await this.notifications.notify(
        row.requester_id, 'finance',
        `${row.reference} is on hold`,
        `${reason} — ${actor.fullName}`.slice(0, 500),
        'WARNING',
        `/finance/requests/${row.id}`);
    } catch (e: any) {
      this.log.warn(`could not notify requester of hold on ${row.reference}: `
        + `${e?.message ?? e}`);
    }
  }
}