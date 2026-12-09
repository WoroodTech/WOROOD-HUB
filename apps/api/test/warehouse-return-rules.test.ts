/**
 * The Return duplicate rules, as rules.
 *
 *   npx tsx test/warehouse-return-rules.test.ts
 *
 * No database. `checkReturn` is pure on purpose — every fact it needs is an
 * argument — so the thing that decides whether stock may come back can be
 * read, and proved, without a server.
 *
 * The three cases it has to tell apart, which is the whole brief:
 *
 *   1. a legitimate second leg (the other warehouse, or a later instalment)
 *   2. a retry of the exact same request, under a *new* operation id
 *   3. a genuinely new partial return of the same order and the same item
 *
 * Case 2 is the one that got past the old code. On 9 December 2026 a WH-02
 * return was displayed as a failure after it had committed; the screen minted
 * a fresh operation id and the operator pressed Post again. Idempotency could
 * not help — the key was new — and a quantity ceiling alone would not have
 * helped either, which is the counter-example at the bottom of this file.
 */
import {
  PriorReturn, ReturnCheck, ReturnLine, checkReturn, returnFingerprint,
} from '../src/modules/warehouse/write/return-rules';

let pass = 0, fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; failures.push(`${name} ${detail}`); console.log(`  FAIL  ${name} ${detail}`); }
}
const section = (t: string) => console.log(`\n${t}`);

/* Two real items, by id, as the writer resolves them before calling in. */
const SCARF = '11111111-1111-4111-8111-111111111111';
const CAP = '22222222-2222-4222-8222-222222222222';

const NOW = new Date('2026-12-09T10:20:00.000Z');
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);

const line = (key: string, label: string, quantity: number): ReturnLine =>
  ({ key, label, quantity });

/** A return of one scarf to WH-02 / Local, against an order that shipped two. */
function base(over: Partial<ReturnCheck> = {}): ReturnCheck {
  return {
    reference: '108000',
    warehouse: 'WH-02',
    location: 'Local',
    lines: [line(SCARF, 'Dusty Blush Square Silk', 1)],
    shipped: new Map([[SCARF, 2]]),
    alreadyReturned: new Map(),
    priorReturns: [],
    ...over,
  };
}

/** The ledger's record of a posting that happened, for `priorReturns`. */
function prior(
  warehouse: string, location: string,
  lines: Array<[string, number]>, agoMinutes: number,
  by = 'Moataz Mohamed',
): PriorReturn {
  return {
    /* As `returnHistory` builds it: the operation that wrote the posting. */
    token: `op:${warehouse}-${location}-${agoMinutes}`,
    fingerprint: returnFingerprint('108000', warehouse, location,
      lines.map(([key, quantity]) => ({ key, quantity }))),
    postedAt: minutesAgo(agoMinutes),
    day: '2026-12-09',
    by,
  };
}

function main() {
  /* ------------------------------------------------------------------ */
  section('The fingerprint is the request, not the typing');
  {
    const a = returnFingerprint('108000', 'WH-02', 'Local',
      [{ key: SCARF, quantity: 1 }, { key: CAP, quantity: 2 }]);
    const b = returnFingerprint('#108000', ' wh-02 ', 'local',
      [{ key: CAP, quantity: 2 }, { key: SCARF, quantity: 1 }]);
    check('the hash, the spacing, the case and the line order do not matter',
      a === b, `${a} vs ${b}`);

    check('a different quantity is a different request',
      a !== returnFingerprint('108000', 'WH-02', 'Local',
        [{ key: SCARF, quantity: 1 }, { key: CAP, quantity: 3 }]));
    check('a different warehouse is a different request',
      a !== returnFingerprint('108000', 'WH-05', 'Local',
        [{ key: SCARF, quantity: 1 }, { key: CAP, quantity: 2 }]));
    check('a different location is a different request',
      a !== returnFingerprint('108000', 'WH-02', 'Worood Quality',
        [{ key: SCARF, quantity: 1 }, { key: CAP, quantity: 2 }]));
    check('a different order is a different request',
      a !== returnFingerprint('108001', 'WH-02', 'Local',
        [{ key: SCARF, quantity: 1 }, { key: CAP, quantity: 2 }]));
  }

  /* ------------------------------------------------------------------ */
  section('1. A legitimate second leg is allowed');
  {
    /* The WH-02 half has gone in. The WH-05 half is a different request by
       construction, and must not need confirming. */
    check('the WH-05 leg of a return already half posted to WH-02',
      checkReturn(base({
        warehouse: 'WH-05',
        location: 'Worood Quality',
        shipped: new Map([[SCARF, 2]]),
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [prior('WH-02', 'Local', [[SCARF, 1]], 2)],
      })) === null);

    check('the same leg again, but of the other item on the order',
      checkReturn(base({
        lines: [line(CAP, 'Ivory Printed Bamboo', 1)],
        shipped: new Map([[SCARF, 2], [CAP, 1]]),
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [prior('WH-02', 'Local', [[SCARF, 1]], 1)],
      })) === null);
  }

  /* ------------------------------------------------------------------ */
  section('2. A retry of the same request, under a new operation id');
  {
    /* Exactly the 9 December shape: one unit returned to WH-02 and the same
       request sent again six minutes later with a fresh key. */
    const twin = prior('WH-02', 'Local', [[SCARF, 1]], 6);
    const retry = checkReturn(base({
      alreadyReturned: new Map([[SCARF, 1]]),
      priorReturns: [twin],
    }));
    check('refused', retry !== null);
    check('as a duplicate, not as an over-return',
      retry?.code === 'DUPLICATE_RETURN', String(retry?.code));
    check('and the refusal offers a way past it',
      retry?.confirmable === true);
    check('the message names the earlier posting',
      !!retry && /Moataz Mohamed/.test(retry.message) && /2026-12-09/.test(retry.message),
      retry?.message);
    check('and the refusal says which posting to acknowledge',
      retry?.priorToken === twin.token, String(retry?.priorToken));

    check('acknowledging that posting lets it through',
      checkReturn(base({
        confirmDuplicateOf: twin.token,
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [twin],
      })) === null);

    /*
     * The replay property, and the reason the confirmation is a token
     * rather than a flag.
     *
     * Once the confirmed posting commits it becomes the latest identical
     * return. A request replayed with the same body — same content, same
     * acknowledgement — now names a posting that is no longer the latest
     * one, and is refused rather than written a second time.
     */
    const written = prior('WH-02', 'Local', [[SCARF, 1]], 0);
    const replayed = checkReturn(base({
      confirmDuplicateOf: twin.token,
      shipped: new Map([[SCARF, 4]]),
      alreadyReturned: new Map([[SCARF, 2]]),
      priorReturns: [written, twin],
    }));
    check('a replay of the confirmed request is refused',
      replayed?.code === 'DUPLICATE_RETURN', String(replayed?.code));
    check('naming the posting it just made, not the one it acknowledged',
      replayed?.priorToken === written.token, String(replayed?.priorToken));

    /* A token nobody was given is not a confirmation. */
    check('an invented token confirms nothing',
      checkReturn(base({
        confirmDuplicateOf: 'op:made-up',
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [twin],
      }))?.code === 'DUPLICATE_RETURN');
  }

  section('Time is not what decides it');
  {
    /*
     * There was a ten-minute window here. It let an identical request
     * eleven minutes later through in silence, which is the whole failure
     * this rule exists to stop, only slower.
     */
    const old = prior('WH-02', 'Local', [[SCARF, 1]], 60 * 24 * 30);
    check('an identical return a month later still asks',
      checkReturn(base({
        shipped: new Map([[SCARF, 4]]),
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [old],
      }))?.code === 'DUPLICATE_RETURN');
    check('and acknowledging it still lets it through',
      checkReturn(base({
        confirmDuplicateOf: old.token,
        shipped: new Map([[SCARF, 4]]),
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [old],
      })) === null);
  }

  /* ------------------------------------------------------------------ */
  section('3. A genuinely new partial return of the same item');
  {
    /* Three shipped, one back on Monday, one more back now. Same item, same
       place, different request — the quantities differ, so the fingerprint
       does, and there is room under the ceiling. */
    check('allowed while the order has stock left to come back',
      checkReturn(base({
        lines: [line(SCARF, 'Dusty Blush Square Silk', 1)],
        shipped: new Map([[SCARF, 3]]),
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [prior('WH-02', 'Local', [[SCARF, 2]], 3)],
      })) === null);
  }

  /* ------------------------------------------------------------------ */
  section('The ceiling: nothing comes back that never went out');
  {
    const over = checkReturn(base({
      lines: [line(SCARF, 'Dusty Blush Square Silk', 2)],
      shipped: new Map([[SCARF, 2]]),
      alreadyReturned: new Map([[SCARF, 1]]),
      priorReturns: [prior('WH-02', 'Local', [[SCARF, 1]], 90)],
    }));
    check('two more against two shipped and one already back is refused',
      over?.code === 'OVER_RETURN', String(over?.code));
    check('and no confirmation moves it', over?.confirmable === false);
    check('the message says the arithmetic',
      !!over && /shipped 2/.test(over.message) && /3 back against 2 sold/.test(over.message),
      over?.message);

    check('an item the order never shipped cannot come back at all',
      checkReturn(base({
        lines: [line(CAP, 'Ivory Printed Bamboo', 1)],
        shipped: new Map([[SCARF, 2]]),
      }))?.code === 'OVER_RETURN');

    check('the ceiling is per item, not per order',
      checkReturn(base({
        lines: [line(SCARF, 'Dusty Blush Square Silk', 1),
          line(CAP, 'Ivory Printed Bamboo', 1)],
        shipped: new Map([[SCARF, 2], [CAP, 1]]),
        alreadyReturned: new Map([[CAP, 1]]),
        priorReturns: [prior('WH-02', 'Local', [[CAP, 1]], 90)],
      }))?.code === 'OVER_RETURN');

    check('acknowledging a duplicate does not get past the ceiling',
      checkReturn(base({
        confirmDuplicateOf: prior('WH-02', 'Local', [[SCARF, 1]], 1).token,
        lines: [line(SCARF, 'Dusty Blush Square Silk', 2)],
        shipped: new Map([[SCARF, 2]]),
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [prior('WH-02', 'Local', [[SCARF, 1]], 1)],
      }))?.code === 'OVER_RETURN');

    check('returning exactly what is left is allowed',
      checkReturn(base({
        lines: [line(SCARF, 'Dusty Blush Square Silk', 1)],
        shipped: new Map([[SCARF, 2]]),
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [prior('WH-05', 'Worood Quality', [[SCARF, 1]], 90)],
      })) === null);
  }

  /* ------------------------------------------------------------------ */
  section('An order the ledger never saw ship');
  {
    /* No NEW ORDER row: it predates the ledger or was sold outside the
       portal. There is no ceiling to measure against, so the old rule
       stands — one return and no more. */
    check('the first return is allowed',
      checkReturn(base({ shipped: null })) === null);

    const second = checkReturn(base({
      shipped: null,
      alreadyReturned: new Map([[SCARF, 1]]),
      priorReturns: [prior('WH-02', 'Local', [[SCARF, 1]], 2_000)],
    }));
    check('a second one is refused', second?.code === 'RETURN_ALREADY_POSTED',
      String(second?.code));
    check('and says why there is no ceiling to check it against',
      !!second && /no\s+NEW ORDER row/.test(second.message), second?.message);
    check('it is not confirmable', second?.confirmable === false);

    check('a second leg of an unshipped order is refused too, not merely warned',
      checkReturn(base({
        warehouse: 'WH-05', location: 'Worood Quality',
        shipped: null,
        alreadyReturned: new Map([[SCARF, 1]]),
        priorReturns: [prior('WH-02', 'Local', [[SCARF, 1]], 2)],
      }))?.code === 'RETURN_ALREADY_POSTED');
  }

  /* ------------------------------------------------------------------ */
  section('The counter-example: why the ceiling alone is not enough');
  {
    /*
     * The case from the brief. Two units shipped, one legitimately returned,
     * and the request retried under a new operation id. Cumulative is 2,
     * which clears the ceiling — so rule 2 would have let it through, and
     * one unit of stock that never came back would be on the shelf.
     */
    const ceilingWouldAllow = (1 + 1) <= 2;
    check('the ceiling, on its own, would have accepted the retry',
      ceilingWouldAllow);

    const refusal = checkReturn(base({
      shipped: new Map([[SCARF, 2]]),
      alreadyReturned: new Map([[SCARF, 1]]),
      priorReturns: [prior('WH-02', 'Local', [[SCARF, 1]], 4)],
    }));
    check('the content check refuses it instead',
      refusal?.code === 'DUPLICATE_RETURN', String(refusal?.code));
    check('and the operator can still say it is a second lot of goods',
      refusal?.confirmable === true && !!refusal?.priorToken);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main();
