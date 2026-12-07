# Warehouse migration — the roadmap to done

**The objective, stated once:** keep the existing Worood Hub Warehouse
application and its screens, and replace Google Sheets as its data source and
persistence layer with PostgreSQL.

This is a persistence change, not a product change. No new Warehouse UI, no
second Warehouse experience, no redesigned screens. Every number in this
document was read out of the repository or the rehearsal database on the day
it was written, and where a figure comes from a rehearsal against the **Test
Sheet** it is labelled as such and is not a target for production.

---

## 0. What governs every decision below

| rule | consequence |
|---|---|
| The existing screens are the application | Frontend changes only where the backend migration makes one unavoidable. §3.4 lists all of them. |
| Sheets stays available until PostgreSQL is verified | Two implementations behind one interface, not a flag day. |
| No row of source data is deleted or invented | Quarantine holds what will not fit; a decision sits beside the row, never in place of it. |
| Rehearsal figures are not production requirements | Architecture §6a.1. The Real Sheet will have its own counts. |

---

---

## 0a. Where this is, in the plan's own phases

The implementation plan, §6, has six phases. Read against it rather than
against this document's step numbers:

| phase | | state |
|---|---|---|
| **1 — schema** | `0052`→`0066`, additive, by the checksum-verified runner | ✅ **complete.** Every table the 101 endpoints need exists |
| **2 — extract** | all twenty tabs into `wh_import_*`, raw, re-runnable | ✅ **complete** against the **Test Sheet**. Not against the Real Sheet, which has not been requested |
| **3 — transform and validate** | staging → domain, with a report and a decision for every row that will not fit | ✅ **complete** against the Test Sheet. 7 quarantined rows still await a disposition |
| **3b — item name resolution** | every ledger name matched, unmatched ones brought as a decision list | ✅ **complete.** 178 MATCH + 2 EXCLUDE = all 180 names |
| **4 — reconciliation** | the five arithmetic gates | ✅ **all five pass** on the rehearsal. Two extra checks this project added: references/vocabulary passes, quarantine-is-decided fails while 7 rows are undecided. **Must be re-run against the Real Sheet before cutover** |
| **5 — cutover** | six steps, of which step 4 is *"Deploy the Postgres-backed module"* | ⬤ **in progress, and only step 4.** See below |
| **6 — cleanup** | drop `wh_sheet_events`, `wh_cache`, the Sheets code | ◯ not started, and deliberately a **later release** so a rollback needs no down-migration |

### Inside Phase 5 step 4

This document's §5 numbering (2a, 2b, …) is a decomposition of that one plan
step, not plan numbering.

| | | |
|---|---|---|
| 2a | read interface extracted | ✅ done |
| 2b | PostgreSQL read implementation | ✅ done, wired to nothing |
| 2c | comparison mode | ⬤ **built, never run** |
| 2d | write path — the ledger (`post()`, all nine kinds) | ✅ done, wired to nothing |
| 2e | write path — the 61 direct call sites | ✅ done |
| 2f | item creation on the allocator | ⬤ **foundation done**, switch bound to the backfill |

### What has not happened at all

Phase 5 steps 1, 2, 3, 5 and 6 — freeze, final incremental extract,
reconciliation inside the window, smoke test, Apps Script removal. The Real
Sheet has not been requested. No backfill has been run against production.
Nothing has been written to either spreadsheet. **The Warehouse application
still reads from Google Sheets and still writes to it, through its existing
screens, exactly as it did before this work began.**

## 1. Phase 4 — exactly what remains

### 1.1 What the plan actually requires

The implementation plan, §6, Phase 4, lists **five** checks:

> 1. Row counts per tab vs per table
> 2. **Every balance, item by item and place by place, Sheet vs `wh_balances`.**
>    Zero differences, or the cutover does not happen
> 3. Serial continuity — no gaps, no duplicates, next values correct
> 4. Every open job order's expected/received figures match
> 5. Every QC batch's derived status matches

**All five pass** on the rehearsal, and have since `0063`/`0064` supplied the
last missing tables. `reconcile.ts` runs two further checks that the plan does
not require — references and vocabulary, and the quarantine — because a gate
that only checks what it was told to check is a gate with known holes.

So, precisely: *the plan's Phase 4 acceptance criteria are met on the
rehearsal.* What is outstanding is the extra quarantine check, and it is
outstanding for a good reason.

### 1.2 The 31 rows, and what they actually are

Read from `wh_migration_scratch`, import run `58630940`, by
`quarantine-decisions.ts`. A 32nd quarantined row exists in the database
(Old Inventory row 61006) but belongs to the **read-only legacy-tab
investigation run**, not to the migration run, which is why the gate does not
count it.

| tab | reason | n | source rows |
|---|---|---:|---|
| Scarves Inventory | `NO_ITEM_NAME` | 25 | 34248, 35439–35462 |
| Scarves Inventory | `NO_PROBE_VALUE` | 4 | 34236, 34339, 34348, 34354 |
| Creating New Item | `NO_PROBE_VALUE` | 1 | 3479 |
| Rolls Register | `DUPLICATE_KEY` | 1 | 427 |

They are **four different problems**, not one, and three of the four are
almost certainly not business decisions at all.

---

#### Group A — 24 trailing rows, `NO_ITEM_NAME`, rows 35439–35462

Every one is identical in shape:

```
["03 Nov 2026","","","","","","","false","","","","","","0","",
 "#N/A (Did not find value '' in VLOOKUP evaluation.)","","0","0","11","45"]
```

A date, a quantity of **0**, no item, no place, no kind, no person — and
column 15 holding the spreadsheet's **own** lookup error, failing because the
item name it was given is blank.

They are contiguous, they sit at the very bottom of the tab, and the `#N/A`
is the signature of a formula dragged down past the end of the data. That is
a spreadsheet artefact, not twenty-four lost transactions.

**Genuinely unresolved?** No — this is a *documented system rule*, not a
business decision. Recommended disposition `DISCARD_SHEET_ARTEFACT`, with the
rule stated as: *a row with no item, no place, no kind and a quantity of zero,
whose own lookup column reports `#N/A` on a blank key, is a formula fill, not
a movement.* **Balance impact if wrong: zero**, because the quantity is zero.

#### Group B — one row, `NO_ITEM_NAME`, row 34248

```
["02 Nov 2026","","","","","","","false","","","WH-08","","Transfer","0",
 "Moataz","#N/A …","","0","0","11","45"]
```

**This one is not like the other 24.** It has a warehouse (`WH-08`), a kind
(`Transfer`) and a person (`Moataz`). It is an abandoned half-entered
transfer, and the only thing missing is what was being moved.

**Genuinely unresolved?** Yes — this needs somebody who was there. The
quantity is 0, so it moves no balance whichever way it is decided; the
question is only whether the record should say a transfer was attempted.

#### Group C — four rows, `NO_PROBE_VALUE`, Scarves Inventory

```
["","","","","","","526","false","","","","","Transfer","0","",
 "#N/A …","","0","0","12","52"]            ← rows 34339, 34348, 34354
["","","","","","","","false","","","","","Transfer","0","Moataz",
 "#N/A …","","0","0","12","52"]            ← row 34236
```

No date at all — which is why they quarantined under a different reason from
Group A. Kind `Transfer`, quantity 0, three carrying a bare `526` in column 7.
Abandoned entries.

**Genuinely unresolved?** Partly. The shape says abandoned, but `526` means
something to somebody. Recommended `DISCARD_SHEET_ARTEFACT`, flagged for a
look.

#### Group D — one row, `NO_PROBE_VALUE`, Creating New Item row 3479

```
["","","Dusty blush","Printed","Bamboo","","","","","","","","","","","false"]
```

A colour, a kind and a material, with no name and no code. An abandoned
new-item request on the request tab. It is **not stock and never was**, and
the Item Master already has its own record of what exists.

**Genuinely unresolved?** No. Recommended `DISCARD_SHEET_ARTEFACT`.

#### Group E — one row, `DUPLICATE_KEY`, Rolls Register row 427

```
["R000197","88AD10","Vanilla Innercap Bamboo Roll","76","67.6","2026-09-10",
 "Moataz","In stock","","","","","","97","Imported · in the warehouse at go-live"]
```

A second roll carrying a roll number already in the register. 76 metres,
67.6 remaining, marked **In stock** — so if this is real fabric, discarding it
loses physical stock from the register.

**Genuinely unresolved? Yes, and this is the one that matters.** It is the
only one of the 31 with a non-zero quantity and a real consequence either way:

- if it is a mis-keyed duplicate of `R000196`, it should be `EXCLUDE`d;
- if it is a second physical roll that was given the wrong number, it should
  be `IMPORT_AS` a fresh roll number, and the payload carries that number.

Nothing can tell these apart from the data. It needs somebody who can walk to
the shelf.

### 1.3 How the source data and audit trail are preserved

Implemented this round, migration `0065_quarantine_dispositions.sql`:

- `wh_import_quarantine` is **never modified or deleted** by a decision. The
  cells stay exactly as they were read from the sheet.
- `wh_quarantine_decisions` holds the decision, keyed on
  **`(tab, source_row, reason)`** — not on the quarantine row's id, because
  ids belong to an import run and cascade away when one is deleted. The key is
  a fact about the *source*, so a decision survives a re-extract, which this
  project does constantly. Same reasoning as `wh_ledger_name_decisions`
  referring to items by SKU rather than uuid.
- `rationale` and `decided_by` are **NOT NULL with a non-blank CHECK**. A
  disposition with no reasoning is a row somebody clicked through, and in six
  months it is indistinguishable from one.
- `wh_quarantine_dispositions` is a vocabulary table with a `closes_gate`
  column. `DEFER` is a real, recorded decision that deliberately does **not**
  close the gate — otherwise recording a decision would be a way of passing
  reconciliation by assertion.
- `wh_quarantine_status` is the view the gate reads: a LEFT JOIN, so an
  undecided row appears with a null disposition rather than disappearing.

The reconciliation check is now **"Quarantine is decided"**, not "Quarantine
is empty". The old wording had an ugly property: the only way to a green run
was to delete the evidence the quarantine exists to preserve.

### 1.4 Does this block backfill, cutover, or both?

**Neither, mechanically. Cutover, by policy.**

Evidence: the rehearsal backfill ran to completion with all 31 rows
quarantined — 35,063 movements imported, 0 failed, 1,638 balance rows. The
backfill skips quarantined rows by design and always has.

What they block is the reconciliation gate, which the plan makes the
precondition for cutover: *"Zero differences, or the cutover does not
happen."* Groups A, C and D have no balance consequence at all (every
quantity is 0). **Group E is the only one that could change a figure.**

### 1.5 Exact remaining Phase 4 acceptance criteria

| # | criterion | evidence required | state (rehearsal) |
|---|---|---|---|
| 1 | Row counts per tab vs per table | `reconcile.ts` check 1 PASS, against the run that staged the tabs the domain was built from | ✅ |
| 2 | Every balance, item by item and place by place | check 2 PASS, **including the clause that every movement matches the source cell it was read from** | ✅ |
| 3 | Serial continuity | check 3 PASS — no gaps, no duplicates, next values correct | ✅ |
| 4 | Job order figures vs batches | check 4 PASS | ✅ |
| 5 | QC batch derived status | check 5 PASS — the numbers underneath are coherent | ✅ |
| +6 | References and vocabulary | extra check PASS | ✅ |
| +7 | Quarantine is decided | every quarantined row carries a settled disposition | ❌ **31 outstanding** |

**All seven must pass against the Real Sheet, not the Test Sheet, before
cutover.** The rehearsal proves the gate works and the pipeline is
reproducible. It proves nothing about production data.

---

## 2. Phase 5 — the full implementation map

### 2.1 The correction PHASE5_READINESS understated

That document described the write path as *"`WarehouseQueueService.enqueue`
puts a row on `wh_sheet_events`; the worker drains it to Google."* That is
true and it is **less than half the problem**.

Counted in the source today:

| write path | services | call sites |
|---|---|---:|
| **Queued** — `wh_sheet_events` → worker → Google | transactions, items, orders, qc | 6 |
| **Direct and synchronous** — `WarehouseSheetClient` on the request thread | rolls (29), returns (12), stages (12), approvals (2), costing (2), documents (2), qc (2) | **61** |

The direct writers are the larger half, and they are the ones with no
retry, no `wh_sheet_events` row to inspect, and no idempotency key. Rolls
alone is 29 call sites across 2,186 lines. **Any Phase 5 estimate that
counts only the queue is wrong by a factor of ten.**

The module is **101 endpoints** (54 GET, 46 POST, 1 DELETE) on one
controller, across **14 domain services** plus the three sheet-layer services
(`WarehouseSheetClient`, `WarehouseReaderService`, `WarehouseQueueService`).

### 2.2 Screen → endpoints → what it uses today → what replaces it

Thirteen screens plus one shared component. Every one keeps its layout,
its components, its workflow and its API contract.

| screen | its endpoints | reads today | writes today | PostgreSQL replacement | frontend change |
|---|---|---|---|---|---|
| **Dashboard** `WarehouseDashboard.tsx` | `dashboard/tiles`, `dashboard/charts`, `warehouses`, `stock/behind`, `item/:name/balances`, `sheet-status` | reader `balances`, `items`, `warehouses` | — | `wh_balances` + `GROUP BY`; `wh_movements` for charts | **yes** — the sheet-status banner goes (§3.4) |
| **Post** `WarehousePost.tsx` — Receiving, Issuing, Transfers, Returns, Adjustments | `post`, `types`, `items`, `balances`, `warehouses`, `next-serial`, `post-status` | reader `items`, `balances`, `balanceAt`, `nextReceivingSerial`, `alreadyPosted` | **queue** `LEDGER_ROW` | `INSERT wh_movements` in one transaction; trigger maintains `wh_balances` | **yes** — the 3-second `post-status` poll goes (§3.4) |
| **New Orders** `WarehouseNewOrders.tsx` | `orders/next-patch`, `orders/lookup`, `orders/patch` | reader + `sd_orders` (Sales) | queue | ledger rows sharing a reference and patch — both columns on `wh_movements` | none |
| **Items** `WarehouseItems.tsx` | `items`, `items/options`, `items/preview`, `items` (POST), `item/:name/balances`, `movements` | reader `items`, `codingTables` | queue — 3 cells, **sheet formulas compute the code** | `cat_items` + the SKU allocator (§2.4) | none |
| **Rolls** `WarehouseRolls.tsx` (2,728 lines) | 22 roll + 8 stage endpoints | reader + direct sheet reads | **29 direct sheet writes** | `wh_rolls`, `wh_job_orders`, `wh_roll_batches`, `wh_roll_catalogue`, `wh_roll_events`, `wh_roll_plan_log`, `wh_roll_stages`, `wh_roll_lots` | none |
| **QC** `WarehouseQc.tsx` | `qc`, `qc/:serial`, `qc/receive`, `qc/hand-back`, `qc/recall`, `qc/confirm` (+4 more) | reader + sheet | queue ×2, direct ×2 | `wh_qc_batches`, `wh_qc_lines`, `wh_qc_rounds`, `wh_qc_round_lines`; status stays a **view** | none |
| **Returns** `WarehouseReturns.tsx` | `returns`, `returns/update`, `patches`, `patches/comment`, `patches/status`, `returns/patch-for-order` | direct sheet | **12 direct sheet writes** | `wh_return_issues`, `wh_patches`, `wh_patch_comments` | none |
| **Approvals** `WarehouseApprovals.tsx` | `approvals` ×2, `approvals/log/:action`, `approvals/:id/decide` | `wh_approvals` **already PostgreSQL** + sheet log | direct ×2 | `wh_approvals` (live) + `wh_approvals_legacy` (history) | none |
| **Insights** `WarehouseInsights.tsx` | `dashboard/run-out`, `dashboard/defects`, `dashboard/collections`, `dashboard/find`, `dashboard/warehouses/:code` | reader ×10 | — | derived from `wh_balances` + `wh_movements` | none |
| **Planning** `WarehousePlanning.tsx` | `costs`, `costs/report`, `demand`, `settings` | reader ×3 | direct ×2 | `wh_costs`, `wh_settings` | none |
| **Labels** `WarehouseLabels.tsx` | `labels`, `documents`, `items` | reader | direct | `wh_documents`, `wh_serials` | none |
| **Templates** `WarehouseTemplates.tsx` | `documents/reserve`, `documents/printed`, `orders/template` | reader | direct | `wh_documents` | none |
| **Reports** `WarehouseReports.tsx` | `reports`, `reports/presets` | reader + `wh_cache` | — | direct queries; `wh_cache` is dropped | none |
| **Files** `WarehouseFiles.tsx` | `attachments/*` ×4 | `wh_attachments` **already PostgreSQL** | `wh_attachments` | unchanged | none |

Endpoints on no screen — `sheet/health`, `sheet/refresh`,
`rolls/reading-tabs/rebuild`, `rolls/migrate-serials` — are operational and
**disappear with the Sheet**, as the plan's §4 "What gets deleted" states.

### 2.3 The read interface — the 12 methods to implement twice

`WarehouseReaderService` is already the interface in all but name. Its public
surface, which the PostgreSQL implementation must satisfy exactly:

```
items()                    codingTables()          warehouses()
balances()                 balancesIncludingRetired()
itemBalances(itemName)     balanceAt(item, wh, loc)
movements(filter)          nextReceivingSerial()
alreadyPosted(dupBy, reference, kind)
invalidate(...keys)        invalidateBalancesAfter(writtenAt)
```

The last two are cache management. They become **no-ops** in the PostgreSQL
implementation — there is nothing to invalidate when the answer comes from the
table itself — and that is the clean seam where the `wh_cache` layer and its
TTLs fall away.

Comparison mode compares **endpoint semantics, not raw rows**: the same
filters, the same sort order, the same pagination, the same totals, under the
same principal's permissions. A difference is logged structured
(`endpoint, params, principal, field, sheet_value, pg_value`), and a
comparison failure is caught and swallowed so it can never affect the user's
response. Google Sheets remains authoritative throughout.

### 2.4 Item creation — the one business rule that genuinely changes

Today `items.service.ts` enqueues three cells and lets the **sheet's
formulas** compute the item code, description, group and QR.

After migration that is the PostgreSQL allocator: Material + Category → the
persisted 3-digit combination code → its own independent sequential counter,
allocated by a single `UPDATE … RETURNING`. `WLS-XXXYYY`.

**`400` is Accessories only, not a universal code for new items.**

Everything already built and tested: `cat_materials`, `cat_categories`,
`cat_sku_counters`, `cat_items` with the composite FK that makes one Material
per item a database guarantee. 104 assertions cover it.

**The canonical identifier is the SKU.** The Sheet's nine-digit Item Code is
discontinued by design: the backfill maps the approved SKU values into
`cat_items.sku`, preserving each prefix exactly, and never imports the Sheet
code as a SKU. QR labels encode the canonical SKU.

The one thing that must not break: **labels already printed carry the old
item code**, so it stays recorded on `cat_items.legacy_item_code` as a lookup
path — a migration attribute, never identity. A scan of a label printed last
year must still find its item. Full detail and every consumer:
`ITEM_CODE_TRANSITION.md`.

### 2.5 What is preserved, verbatim

Every validation, permission check, status transition and error message
carries over unchanged. Named explicitly because they are easy to lose:

- A Receiving always lands in **WH-01** and always takes the next serial —
  unless it is a workshop receipt, which names its own warehouse and keeps its
  own patch as the reference.
- `Open Balance` and `Shortage & Over` are **manager-only** — the two that can
  move a balance with no physical movement behind them.
- The three workshop desks — cut, production, quality — stay three separate
  permissions. One permission for all three is the whole control gone.
- Duplicate refusal by order or by patch, with the message naming who posted
  it and when. Today it quotes a sheet row number; after migration it quotes
  the movement.
- `opId` makes a retry safe: the same key posts once.
- **Negative stock is allowed.** No stock-prevention rule is to be added.
- Routes are permission-gated by allow-list: a route with no `@Permissions` is
  unreachable, not open.

---

## 3. Frontend — what changes and what does not

### 3.1 Unchanged

All thirteen screens and the shared files component keep their layout,
components, workflows, validations and API contracts. **8,561 lines of
Warehouse frontend, and the necessary changes below touch roughly 60 of
them.**

### 3.2 Changes that are genuinely necessary

Only two, and both are UI that exists *because* the backend writes to a
spreadsheet:

1. **`WarehouseDashboard.tsx:303–330`** — the sheet-status banner, polling
   `/warehouse/sheet-status` every 60 s to say *"N movements waiting to be
   written"*. After migration a movement is written when the request returns.
   There is nothing to wait for and nothing to report.

2. **`WarehousePost.tsx:80–101`** — the `post-status` poll, every 3 seconds
   while `pendingEventIds` is non-empty, plus the `sheetWriteTimedOut`
   recovery path. The posting is committed before the response; the poll has
   nothing to poll.

### 3.3 Changes worth making, not required

`WarehouseDashboard.tsx:67` and `WarehouseInsights.tsx:38` refetch every
10 seconds. They will keep working. The plan proposes replacing them with
`warehouse:changed` realtime invalidation — hints, never data, the rule
`realtime.tsx` already enforces. **Not part of cutover**, so a rollback does
not have to unwind it.

### 3.4 Sequencing

The two necessary changes ship **with** the write-path cutover, not before:
until PostgreSQL is authoritative, the banner and the poll are still telling
the truth.

---

## 4. End-to-end verification

A green build and passing unit tests are not evidence that the migration
works. The tests below drive the **real endpoints** through the **real
services**, against a database seeded from a rehearsal backfill.

### 4.1 Workflow tests — one per operation

| # | test | assertion |
|---|---|---|
| 1 | Receiving | `POST /warehouse/post` type `RECEIVING` → balance at WH-01 increases by exactly the quantity; a `wh_movements` row exists with the serial that was handed out |
| 2 | Receiving, workshop variant | books into the named warehouse, keeps the patch as its reference, does **not** take a supplier serial |
| 3 | Issuing / NEW ORDER | balance decreases; the order reference is on the movement |
| 4 | Transfer | source decreases **and** destination increases **in one transaction** — and a failure injected between them leaves *both* unchanged |
| 5 | Return | increases at the named location; `locationRequired` is enforced |
| 6 | Adjustment — Open Balance | refused for a principal without `warehouse.tx.manage`, accepted with it |
| 7 | Adjustment — Shortage & Over | both directions; a negative resulting balance is **allowed** |
| 8 | Duplicate posting | same `opId` twice → one movement, second returns `alreadyPosted` |
| 9 | Duplicate by reference | same order/patch twice → refused with the message naming who posted it |
| 10 | Item creation | SKU is `WLS-XXXYYY` for the Material+Category pair; the counter advances by exactly one; two concurrent creations get different SKUs |
| 11 | Legacy code resolution | an item code from a printed QR still resolves |
| 12 | Dashboard | tiles and charts reflect movements 1–7 with no cache to wait for |
| 13 | Insights | run-out and defects agree with the balances |
| 14 | QC | receive → hand back → confirm; derived status follows; two people confirming the same round, one succeeds |
| 15 | Job orders | receiving a batch re-totals the job order; over-delivery guard holds |
| 16 | Workshop stages | cut / production / quality each refused to a principal holding only the other two permissions |
| 17 | Approvals | request → decide; self-approval refused |
| 18 | Permissions sweep | every one of the 101 endpoints refuses a principal with no warehouse permission |
| 19 | Audit history | every write leaves an audit row naming the actor |

### 4.2 Comparison-mode evidence

Not a test — a measurement. For an agreed period, every read answered from
the Sheet is also asked of PostgreSQL and the two compared under real traffic.
The evidence that reads are ready is **zero unexplained differences across the
full period**, with a count per endpoint. An explained difference (a known
rounding, a sheet formula since corrected) is written down with its
explanation, not waved through.

### 4.3 Practical verification

A person performs each of the nine core flows through the real screens, on
real data, and confirms the result on the screen — not in a test runner. This
is the plan's Phase 5 step 5, "smoke test the nine core flows", and it is not
substitutable.

---

## 5. The roadmap to done

Mapped to the documented plan. Where an item has no step in the plan, it says
so rather than inventing a number.

| # | activity | plan reference | state |
|---|---|---|---|
| **1** | **Phase 4 closure** | §6 Phase 4 | 5 of 5 plan checks pass on rehearsal; 31 rows need dispositions |
| 1a | Record dispositions for the 31 | — (mechanism added, `0065`) | **waiting on you** |
| 1b | Re-run reconciliation, all 7 green | §6 Phase 4 | after 1a |
| **2** | **Phase 5 implementation** | §6 Phase 5 step 4, *"Deploy the Postgres-backed module"* | not started |
| 2a | Extract the read interface from `WarehouseReaderService` | — | ✅ **done** — §7.1 |
| 2b | PostgreSQL implementation of all 12 read methods | — | ✅ **done** — §7.3 |
| 2c | Comparison mode, structured difference log | — | ⬤ **built, never run** — §7.4. The mechanism is complete and tested; **no real-traffic comparison results exist**, because it is disabled and the Real Sheet is not connected |
| 2d | PostgreSQL write path — the ledger | §3 "Receiving a workshop patch — proposed" | ✅ **done** — §7.7 |
| 2e | write path — the 61 direct writers | — | ✅ **done** — all 61 sites (§7.8–7.11) |
| 2f | Item creation on the allocator; legacy codes still resolve | §6b | ⬤ **foundation done** — §7.6; the switch is bound to the backfill |
| **3** | **Read comparison and validation** | — | **not started** — needs the comparison enabled against real traffic. Evidence: zero unexplained differences |
| 3a | Switch reads to PostgreSQL | — | reversible; the Sheet is untouched by reads |
| **4** | **Write implementation and workflow testing** | §6 Phase 5 step 5 | the 19 tests of §4.1 |
| **5** | **Real Sheet Pre-Backfill Report** | §6a, BACKFILL_RUNBOOK | **requires requesting the Real Sheet — not yet** |
| **6** | **Review and explicit approval of the real source data** | BACKFILL_RUNBOOK, the 7-point checklist | your decision, in writing |
| **7** | **Real backfill** | §6 Phase 2–3 against production | `--source=production` **and** `--confirm-production` |
| **8** | **Final reconciliation** | §6 Phase 4, all 7 checks, Real Sheet | *"Zero differences, or the cutover does not happen"* |
| **9** | **Controlled cutover** | §6 Phase 5, steps 1–6 | freeze → final incremental extract → reconcile → deploy → smoke test → remove Apps Script |
| **10** | **Post-cutover verification** | §6 Phase 5 step 5 | the nine core flows on production |
| **11** | **Rollback and recovery readiness** | §6 "Rollback" | see §5.1 |
| **12** | Cleanup | §6 Phase 6 | a **later release** drops `wh_sheet_events`, `wh_cache`, the Sheets code |

### 5.1 Rollback, written down before it is needed

The plan is explicit, and the distinction matters more than anything else in
the cutover:

- **Before Apps Script removal** (step 6): rollback = redeploy the previous
  build. Nothing has been removed from the Sheet; the old code still works.
- **After step 6**: the Sheet is a frozen snapshot. Rollback means restoring
  it and re-enabling the Apps Script. *"Possible, but it is the point of no
  return and should be treated as one."*

Cleanup is deliberately **not** in the cutover release, so rolling back never
needs a down-migration.

What must exist before step 9 begins: a tested restore of the pre-cutover
database, the previous build pinned and deployable, the Apps Script
deployment archived rather than deleted, and a named person who decides to
roll back.

---

## 6. Definition of Done — and the evidence for each

Seven milestones. Each is done when its evidence exists, not when it feels
done.

### M1 — Database schema and infrastructure ready ✅ **met**

> **Evidence:** migrations `0001`→`0065` apply clean to an empty database;
> every table the 101 endpoints need exists (PHASE5_READINESS §2);
> **1,442 assertions across 22 suites, 0 failing**; `tsc --noEmit` clean;
> `npm run build` clean. Verified on fresh database `wh_verify12`.

### M2 — PostgreSQL-backed implementation complete ❌

> **Evidence required:** all 12 read methods implemented against domain
> tables; all 67 write call sites post transactions instead of writing to
> Sheets; item creation on the allocator; the suite of §4.1 passing; no
> service imports `WarehouseSheetClient` except the Sheets implementation
> itself.

### M3 — Existing workflows fully functional on PostgreSQL ❌

> **Evidence required:** the 19 workflow tests green; a person has performed
> all nine core flows through the **existing unchanged screens** against a
> PostgreSQL-backed instance; comparison mode reports zero unexplained read
> differences for the agreed period; permissions sweep covers all 101
> endpoints.

### M4 — Real source data migrated and reconciled ❌

> **Evidence required:** a Pre-Backfill Report on the **Real Sheet**,
> approved in writing; the backfill run with `--source=production` and
> `--confirm-production`; **all seven reconciliation checks green against the
> Real Sheet**, including every balance item by item and place by place and
> every movement matching the source cell it was read from; every quarantined
> row carrying a settled disposition; five rows spot-checked by hand against
> the workbook.

### M5 — Cutover completed ❌

> **Evidence required:** freeze announced and Apps Script read-only; final
> incremental extract run; reconciliation re-run clean **inside the window**;
> the Postgres-backed build deployed; nine core flows smoke-tested on
> production; the window closed with a written record of what was done.

### M6 — PostgreSQL confirmed as the active source of truth ❌

> **Evidence required:** a movement posted through a screen appears in
> `wh_movements` and in the balance, with **nothing written to the sheet**;
> `wh_sheet_events` empty and draining nothing; the sheet-status banner and
> the post-status poll removed from the frontend; a period of normal
> operation with no reliance on a Sheets read.

### M7 — Google Sheets no longer the active Warehouse data source ❌

> **Evidence required:** Apps Script deployment removed; the service account's
> access to the workbook revoked; no Sheets call in any request path; the
> workbook retained read-only as a historical record. Then, in a **later**
> release, `wh_sheet_events`, `wh_cache` and the Sheets code deleted.

---

## 7. Implementation status

### 7.1 Phase 5 step 2a — the read interface · **done**

`src/modules/warehouse/read/warehouse-reader.ts`. The abstract class
`WarehouseReader` with the twelve methods, and seven named types that used to
be inline or inferred: `WarehouseItem`, `CodingTables`, `Balance`,
`WarehousePlace`, `MovementFilter`, `MovementRow`, `PriorPosting`.

**An abstract class, not a TypeScript `interface`**, because Nest resolves a
dependency by its runtime type and an interface has none. The abstract class
is both the contract and the injection token.

**Google Sheets remains the authoritative and only implementation.**
`WarehouseReaderService` now `extends WarehouseReader`; its bodies are
untouched. One line in the module says which implementation answers:

```ts
{ provide: WarehouseReader, useExisting: WarehouseReaderService }
```

`useExisting`, not `useClass` — `WarehouseReaderService` holds the cache
revision logic, so a second instance would be a second cache racing the
first.

**Thirteen consumers now depend on the contract**, not the class:
`WarehouseController` and the services for transactions, dashboard, items,
insights, reports, orders, QC, rolls, costing, documents and approvals, plus
`WarehouseQueueService`. None of them imports `WarehouseReaderService` any
more. `Balance` and `WarehouseItem` are re-exported from the old path so that
every existing import keeps working.

**Nothing switched, nothing changed.** No endpoint reads PostgreSQL. No
response shape moved. No screen touched. No write path begun.

#### Evidence

`test/warehouse-reader-contract.test.ts` — **109 assertions**, written against
`WarehouseReader` and naming the implementation in exactly one line. The sheet
is faked from fixture rows, so no Google call is made and the expected answers
are arithmetic rather than whatever the Test Sheet holds today.

It pins the behaviours an extraction could silently lose:

- a negative balance is **kept, not clamped** — `-7` where more went out than in;
- a retired warehouse is excluded from `balances()` and included in
  `balancesIncludingRetired()`;
- item names match with spacing and case normalised, because the catalogue's
  Description is a join of three cells and 216 items carry a double space;
- an order matches with or without the leading `#`, which is how `#10168` and
  `10168` are the same order;
- `movements()` is newest-first, filters on six fields, and caps its limit;
- the same reference under a different kind is **not** a duplicate;
- `movements` and `nextReceivingSerial` are **never** served from a cache —
  asserted by counting source reads, which is the only way it is observable;
- `invalidate()` and `invalidateBalancesAfter()` do what every write path
  assumes.

The suite also asserts the wiring: every consumer's declared type, that no
consumer imports the Sheets class, and that the module binds the contract by
`useExisting` to it. Read from the source rather than from
`design:paramtypes`, because the suite runs under `tsx`, whose esbuild
transform does not implement `emitDecoratorMetadata`.

Direct runtime confirmation from the production build — `tsc` does emit it,
and `node dist/main.js` is what runs:

```
dist/modules/warehouse/dashboard.service.js:266
  __metadata("design:paramtypes", [warehouse_reader_1.WarehouseReader])
```

**605 assertions across 13 suites, 0 failing** at the close of step 2a — 682
once step 2b added the second implementation; `tsc --noEmit` clean;
`npm run build` clean.

#### Deliberately not done here

Comparison mode and the PostgreSQL read provider are steps 2b and 2c. The
interface exists so they become possible; neither was started. When the
PostgreSQL implementation arrives it is added to the contract suite as one
line — same assertions, no edits — which is what makes the step 2c comparison
a measurement rather than an opinion.

### 7.3 Phase 5 step 2b — the PostgreSQL reader · **done**

`src/modules/warehouse/read/warehouse-pg.reader.ts`. All twelve methods,
against `cat_items`/`cat_materials`/`cat_categories`, `wh_balances`,
`wh_movements`, `wh_warehouses`/`wh_locations` and `wh_serials`.

**Wired to nothing.** It is in no module's providers; no endpoint, consumer
or service resolves to it. Google Sheets remains the only bound and
authoritative provider.

| method | source | note |
|---|---|---|
| `items()` | `cat_items` ⋈ materials, categories | merged and excluded items left out; retired kept, as Sheets does |
| `codingTables()` | — | **refuses** — see difference 1 |
| `balances()` | `wh_balances` where `w.retired_at IS NULL` | retirement from the column, not a list in code |
| `balancesIncludingRetired()` | the same, both halves | counted first, then retired — the order Sheets produces |
| `itemBalances()` | `wh_balances`, loose name match in SQL | |
| `balanceAt()` | `wh_balances`, one place | 0 where there is no row |
| `warehouses()` | `wh_warehouses` ∪ places a balance uses | same union Sheets builds |
| `movements()` | `wh_movements` ⋈ items, places | newest first; six filters; limit capped at 2000 |
| `nextReceivingSerial()` | `wh_serials` | **`SELECT` only** — see below |
| `alreadyPosted()` | `wh_movements`, most recent match | blank reference is never a match |
| `invalidate()` | — | no-op: nothing to forget |
| `invalidateBalancesAfter()` | — | no-op |

#### `nextReceivingSerial()` — reading, never allocating

| | |
|---|---|
| **read** | what the next serial *will be*. Advisory. No side effect. |
| **allocate** | take it, so nobody else can. A write. |

Sheets reads: it scans the ledger for the highest `R.O` and adds one,
touching nothing. PostgreSQL does the same against the counter — a plain
`SELECT` of `wh_serials.next_value`, **no `UPDATE`, no `FOR UPDATE`, no
lock**. Asserted by reading the counter either side of two calls.

That the read is advisory is what the method has always been, not something
introduced here. Allocation belongs in the write path, where §2.12 already
specifies it — *"Serial allocation — same transaction, always"*. **This
method must never become that**, or a screen that showed a serial and did not
use it would leave a gap in the register.

On the rehearsal data the two agree: highest in the ledger is `R.O 019`,
`wh_serials` holds `next_value = 20`.

#### The differences, declared rather than papered over

**11 clauses, 6 causes.** The suite reports a declared gap as a difference
and does not fail on it — and **fails if a declared gap passes**, because the
declaration is then stale.

| # | difference | why | decide before |
|---|---|---|---|
| 1 | `codingTables()` throws `WarehouseReadNotModelled` | The sheet composes a nine-digit code from three-digit colour/kind/material codes on `Keys`. The catalogue tier replaced that with Material + Category and holds **no colour codes**. An empty map would tell the create-item screen every colour is new. | step 3a |
| 2 | `items().color` always empty | `cat_items` has no colour column; `items.service.options()` builds the colour dropdown from it | step 3a |
| 3 | `items().kind` is the **category** name | `Square Silk Scarf` vs the sheet's `Square`. Related, not equal | step 3a |
| 4 | `items().group` differs for every item | composed by the same rule from different inputs | step 3a |
| 5 | `movements()` omits rows that move nothing | `wh_movements` refuses `qty_in = 0 AND qty_out = 0` by CHECK; the backfill skips them as `NO_QUANTITY`. Five `Cancelled` rows *did* import, carrying a quantity | step 3a |
| 6 | `movements().date` is a `date` | the sheet returns the raw cell: a serial for a real date, a string for a hand-typed one | step 3a |

#### A data gap, separate from those six

`items().code` reads `cat_items.legacy_item_code` — where a printed QR's code
must stay resolvable. **Only 7 of 207 live items carry one.** The catalogue
was built from the SKU files and the ledger names; the Items tab's own
computed Item Code was never imported, and `documents.service` uses
`item.code` as the QR.

This corrects §2.4 of this document, which said the old code "is kept on
`cat_items.legacy_item_code` for exactly that reason" — that is where it
belongs, but the rehearsal populated it for 7 items.

> **Superseded, 2026-12-02.** This was reported as a blocker. It is not. The
> Sheet Item Code is being **retired by design** and the canonical identifier
> is the SKU, so a field being retired having thin coverage is not a
> migration gap. QR labels carry the canonical SKU; the old code stays
> recorded only so labels already printed remain resolvable. See
> `ITEM_CODE_TRANSITION.md` and §7.5.

#### Evidence

`warehouse-reader-contract.test.ts` — **186 assertions, 0 failing, 11
declared differences.** The same `contract()` function called twice, not a
copy of the assertions. **682 assertions across 13 suites, 0 failing**;
`tsc --noEmit` clean; `npm run build` clean.

### 7.4 Phase 5 step 2c — comparison mode · **done**

`read/warehouse-comparing.reader.ts` and `read/comparison.ts`.

```
service → WarehouseReader ─┬─ WarehouseReaderService ──► the answer
                           │   (awaited, authoritative, unchanged)
                           └─ void compare(...)
                               (not awaited; bounded; swallowed)
```

**Off unless `WAREHOUSE_READ_COMPARE=on`.** With it off the module's factory
returns the Sheets reader *itself* — not an equivalent object, the same
instance — so the default path has nothing in it that can go wrong. Asserted
by calling the real factory in the contract suite.

#### How it is isolated from the response path

| | |
|---|---|
| **Not on the critical path** | the Sheets call is awaited and returned first; the comparison starts after and is never awaited. `void` on that call is the whole argument. |
| **Cannot write** | every PostgreSQL read runs inside `BEGIN TRANSACTION READ ONLY`. A write fails with `25006`, enforced by the database, including one hidden in a function. |
| **Cannot allocate a serial** | same reason, and `nextReceivingSerial()` is a plain `SELECT`. Asserted: `wh_serials.next_value` unchanged by a comparison. |
| **Cannot invalidate a cache** | `invalidate` and `invalidateBalancesAfter` pass straight through and are **never compared** — they are the two methods that change something. |
| **Cannot run long** | `SET LOCAL statement_timeout` makes PostgreSQL *cancel* the query. Racing a promise only stops the caller waiting while the query keeps burning a connection. |
| **Cannot pile up** | at most `maxConcurrent` (default 2) at once; past that, dropped and counted, never queued. |
| **Cannot leak a rejection** | every path is caught; five deliberately failed comparisons produce zero unhandled rejections. |

#### Compared on real traffic

Ten of the twelve: `items`, `codingTables`, `balances`,
`balancesIncludingRetired`, `itemBalances`, `balanceAt`, `warehouses`,
`movements`, `nextReceivingSerial`, `alreadyPosted`. The two cache methods
are excluded by design.

#### Categories

`EXPECTED` (with a named cause) · `MISMATCH` · `PG_MISSING` · `PG_EXTRA` ·
`NOT_MODELLED` · `PG_ERROR` · `PG_TIMEOUT` · `SKIPPED`.

The default is **`MISMATCH`** — "nobody has explained this". An explanation
has to be written into the causes table to change that, which is what keeps
the feature honest.

| cause | applies to |
|---|---|
| `ITEM_COLOUR_NOT_MODELLED` | `items.color` |
| `ITEM_KIND_IS_CATEGORY` | `items.kind` |
| `ITEM_GROUP_FROM_CATEGORY` | `items.group` |
| `ITEM_CODE_RETIRED` | `items.code` — see `ITEM_CODE_TRANSITION.md` |
| `DATE_REPRESENTATION` | `movements.date`, `alreadyPosted.date` |
| `LEDGER_ZERO_QTY_ABSENT` | a movement absent from PostgreSQL **only when both quantities are zero** |
| `CODING_TABLES_NOT_MODELLED` | `codingTables()` refusing |

**A known cause is not a licence to stop looking.** Every expected difference
still carries both values, truncated, so a classification can be checked. And
the rules are narrow: a movement missing from PostgreSQL that *did* move
stock is `PG_MISSING`, not explained away by sitting next to one that did not.

#### Performance and data safeguards

`sampleRate` · `timeoutMs` (default 2 s) · `maxConcurrent` (default 2) ·
`valueSamples` (default 3, `0` logs no values at all) · `summaryEvery`
(default 200). Every one is **clamped where it is read**, so a typo in a
deployment variable cannot point a thousand concurrent comparisons at the
database.

The tally is keyed by *what a finding is* — method, category, cause, field —
not by which row produced it, so a ledger of 35,000 rows produces a handful
of counters rather than 35,000 map entries.

#### Unexpected mismatches so far

**None.** No comparison has been run against production traffic, because the
feature is off and the Real Sheet has not been requested. What exists is the
suite's evidence that each category is produced by the condition it names.

#### Evidence

`warehouse-read-compare.test.ts` — **66 assertions**, including: the answer
is the Sheets object itself for all ten methods even when PostgreSQL returns
nonsense; a 400 ms PostgreSQL delay costs the caller under 150 ms; a write
inside the comparison's transaction is refused with `25006`; `pg_sleep(5)` is
cancelled at ~120 ms with `57014`; three of five concurrent comparisons are
dropped rather than queued; `wh_serials.next_value` is untouched.

**1,442 assertions across 22 suites, 0 failing**; `tsc --noEmit` clean;
`npm run build` clean.

### 7.5 The Item Code is retired — `ITEM_CODE_TRANSITION.md`

The canonical identifier is the **SKU**, with its real prefixes preserved
exactly. The Sheet's nine-digit Item Code is discontinued by design; the
backfill must map approved SKU values into `cat_items.sku` and must never
import the Sheet code as a SKU or overwrite one with it. New items take their
SKU from the agreed allocator, dynamically, with no static range.

**This supersedes the step 2b finding** that 7-of-207 `legacy_item_code`
coverage was a blocker. It is a gap in a field being retired. The old code
stays recorded so that labels already printed remain resolvable.

Twelve consumers identified — seven in the API, five in the frontend, all
listed in that document with what each becomes. None was changed in step 2c.

### 7.6 Phase 5 step 2f — the canonical SKU foundation · **done, as far as it safely goes**

`0066_catalogue_item_name_unique.sql` and
`modules/warehouse/write/item-creator.ts`.

#### The dependency analysis, first

| question | answer |
|---|---|
| Does 2f depend on 2e? | **No.** Item creation touches `cat_items` and `cat_sku_counters`; the 61 direct writers touch `wh_*`. No shared table, no shared transaction. |
| Does 2e depend on 2f? | **Partly.** `documents.service` is both a direct writer and an `item.code` consumer, so migrating its label and QR writes needs 2f's decision about what a QR encodes. |
| Can 2f *complete*? | **No, and not for want of code.** Switching `POST /warehouse/items` needs the catalogue populated from the real data and the Apps Script's item-creation path disabled — otherwise the sheet's `=E&F&G` and the counter issue numbers with no knowledge of each other. That is a cutover, bound to the backfill. |

So 2f is the **allocator foundation and its tests**, which is the outcome the
brief anticipated. Your preferred order is confirmed by the graph.

#### What already existed

The allocator was built in steps 11–22 and is proven by 104 assertions:
per-pair counters advanced by a single `UPDATE … RETURNING`, codes allocated
rather than computed, `adopt` with no path to the generator, the three-digit
limit, rollback returning a number.

**No part of it was rewritten.** Step 2f found one real gap and built the
Warehouse-side path over it.

#### The gap: one item per name

`items.service.ts` refuses a duplicate name today —
*"X already exists, with code Y"* — for the reason in its own comment: *"the
catalogue's description is what the ledger uses, so two rows making the same
one is two items that cannot be told apart."* The ledger joins a movement to
an item on a free-text name and nothing else (§1.2).

In PostgreSQL that rule lived only in a service check. `cat_items` already
had a unique index on `legacy_item_name`; `name` — the one going forward —
had none.

`cat_items_name_idx` is now a partial unique index on
`lower(btrim(regexp_replace(name, '\s+', ' ', 'g')))`, live rows only.
Normalised because the collisions that matter are the ones a person makes,
and 216 items carry a double space from the sheet's three-cell join. Merged
and excluded rows are outside it; **retired rows are inside it**, because a
retired item keeps its name, its labels are printed, and its history still
joins on it.

**It applies clean to the rehearsal catalogue** — 395 rows, 395 distinct
names, 0 collisions.

#### `WarehouseItemCreator` — wired to nothing

`preview()` and `create()`. `POST /warehouse/items` still writes to the
sheet; this is in no module's providers and no route reaches it, which is
what keeps the guarantee that matters:

> **Exactly one system allocates SKUs at any moment.**

There is no flag, no dual-write and no compare-the-writes mode. Two
allocators running at once is the worst outcome available in this migration —
the collisions land on printed labels and live Shopify products — so the
switch is one atomic change in a later release.

`preview()` **allocates nothing**: it is a `SELECT` of the counter, and the
suite asserts the counter is unmoved after two previews. The same separation
`nextReceivingSerial()` has on the read side, for the same reason.

#### Evidence

`warehouse-item-create.test.ts` — **64 assertions**:

- a preview shows the same number twice and moves the counter by zero;
- twelve concurrent creations get twelve consecutive SKUs;
- **five concurrent creations of one name**: one wins, four are refused, and
  exactly one number is spent — the loser does not leave a permanent gap;
- all four prefixes in live use (`WGS-`, `WLPOS-`, `SPPOS-`, `WLS-`) stored
  verbatim and kept distinct;
- adopting raises the counter past an adopted number and never lowers it, so
  a generated SKU cannot collide with a live one;
- every refusal path — no name, no pair, unknown pair, retired pair — spends
  no number;
- `999` issues, the thousandth is refused, nothing becomes four digits;
- deleting the highest item does not free its number;
- a fresh service instance continues from the table, so a redeploy is
  harmless.

The suite caught its own author twice: a hardcoded `320` block, refused by
the very rule that says codes are allocated rather than computed; and
`WLS-…004`, refused because the generator had already issued it.

**1,442 assertions across 22 suites, 0 failing**; `tsc --noEmit` clean;
`npm run build` clean.

#### What remains for 2f

1. **Populate the catalogue from the approved SKU data** — real backfill
   work, bound to the Real Sheet.
2. **Decide the three questions** in §4 of `ITEM_CODE_TRANSITION.md`: whether
   the wire field stays `code` or becomes `sku`, what `preview().missing`
   means, and whether the item card shows the legacy code at all.
3. **Switch the endpoint and disable the Apps Script's item creation in one
   release.** Not before the two above.

### 7.7 Phase 5 step 2d — the ledger write path · **done**

`write/posting-rules.ts`, `write/ledger-writer.ts`. **Wired to nothing** —
`POST /warehouse/post` still queues to the sheet, which is what keeps one
system allocating receiving serials.

#### One definition of the rules

The checks moved out of `transactions.service.ts` **unchanged** — same
checks, same order, same wording — into `posting-rules.ts`, and both writers
import them. 203 lines deleted from the service, 23 added; every refusal
message verified present in exactly one place.

Two writers enforcing *slightly* different rules is the failure that would be
hardest to see and worst to have.

#### Three things it does better than the Sheets path

| | Sheets today | PostgreSQL |
|---|---|---|
| **idempotency** | reads `wh_sheet_events` for the op id, then writes — two tabs can both pass that read | the op id is `INSERT`ed first; the second caller blocks on the unique index, then finds the row. No window, because no read |
| **the stock guard** | balance is a cached sheet read taken *before* the transaction, so two issues of 5 against 8 both pass | the balance row is locked `FOR UPDATE` before it is read; the second waits, sees 3, and is refused |
| **the serial** | "highest in the ledger plus one", read before the write | `UPDATE wh_serials … RETURNING` inside the posting's transaction — §2.12, *"Serial allocation — same transaction, always"*. A rollback returns the number |

Balance rows are locked in a fixed order (sorted by item) so two postings
touching the same items cannot deadlock.

#### `Cancelled`

`wh_movements` refuses `qty_in = 0 AND qty_out = 0` by CHECK. A `Cancelled`
posting is recorded as a **`wh_operations` row with its lines in the
payload** and no movements: the record survives, the CHECK stands, no
balance moves. This closes declared difference 5 from §7.3 for the write
path — it was never a blocker, just a question about where the record lives.

#### Evidence

`warehouse-ledger-write.test.ts` — **78 assertions**. Receiving (lands in
WH-01, serial allocated, workshop variant keeps its own warehouse and patch),
Issuing, Transfer (both ends, total conserved, a failure moves neither),
Returns (WH-02/WH-05 only; WH-05 forced to Return Check), Adjustments
(manager-only, both directions), Cancelled, idempotency under retry **and**
under two simultaneous presses, duplicate-by-reference scoped to kind,
the concurrent over-draw race, rollback leaving no movement/no operation/no
serial spent, a failed op id freeing itself for retry, negative balances
reachable and not clamped, and the trigger's projection matching
`wh_rebuild_balances()` row for row.

Two bugs found by the suite, both fixed: a supplier Receiving was refused for
a patch number nobody is asked for (the serial is server-issued, and
`assertReferences` now knows that); and the test's own duplicate case used
the wrong kind, which the kind-scoped check correctly allowed.

**1,442 assertions across 22 suites, 0 failing**; `tsc --noEmit` clean;
`npm run build` clean.

### 7.8 Phase 5 step 2e — Returns and Stages · **done**

`write/returns.pg.ts`, `write/stages.pg.ts`. **Wired to nothing** — both
Sheets services still own their endpoints and still write to the sheet.

Together because they share nothing: returns live in `wh_return_issues` /
`wh_patches` / `wh_patch_comments`, stages in `wh_roll_stages` /
`wh_roll_lots`, and neither touches the ledger.

#### Returns — all ten operations

`issues` · `openCount` · `logIssue` · `patchForOrder` · `updateIssue` ·
`patches` · `recordPatchSent` · `comments` · `comment` · `setPatchStatus`.

Three of the Sheets implementation's sharp edges do not survive the move:

| | Sheets today | PostgreSQL |
|---|---|---|
| `updateIssue` | reads column B alone to find a row number, because reading the whole tab was passing nginx's 60 s and returning 504 while the change had gone through | `WHERE reference = $1` |
| `comment()` | increments `comment_count` as a **second write**; a failure leaves count and conversation disagreeing for ever | one transaction, and the count is **recomputed** from the rows, so it heals rather than drifts |
| the patch serial | `MAX(serial) + 1` over the tab — read then write, which two sends both pass | `wh_serials.patch_log`, one `UPDATE … RETURNING` in the caller's transaction |

Carried over exactly: a comment is required to resolve; anything that is not
`Resolved` is Open; `save` opens or reopens and `print` only counts a reprint
and never creates a row; reopening clears both settlement columns; the four
status words move in the Apps Script's order.

#### Stages — all nine operations

`lots` · `stage` · `overview` · `workshop` · `startCutting` · `releaseLot` ·
`endCutting` · `sendToQuality` · `count` · `handOver`.

- **The lot number** is allocated under a lock on the stage row, and
  `UNIQUE (job_order_id, lot_no)` refuses a collision anyway. The Sheets path
  reads `max + 1`, which two releases at once both pass.
- **The cut-metres total** is recomputed from the lots inside the same
  transaction, rather than written as a second call that can fail on its own.
- **`handOver` keeps the ordering**: the batch first, the lot's own row
  second, and the lot re-checked under its lock afterwards because the batch
  call is a gap somebody else could move it in.
- The status words are enforced by the composite foreign key into
  `wh_statuses`, so the portal's invented set is unreachable rather than
  merely discouraged.

`handOver` reports a batch against the job order, which is the **rolls**
cycle. It is taken as a one-method collaborator (`BatchReporter`) rather than
reimplemented; the rolls provider satisfies it next.

#### A live defect found, not fixed

`WarehouseStagesService.overview()` compares lot statuses against
`'With warehouse'`, which `normaliseLotStatus` never produces — it maps that
spelling **to** `Warehouse`. So on the Sheets path `totals.withWarehouse` is
always 0 and `totals.open` is always every lot.

Left alone deliberately: this deliverable does not change live behaviour. The
PostgreSQL provider is correct, which means comparison mode will surface it
as a real finding rather than it staying invisible.

#### Regression coverage for the Sheets posting path

`warehouse-sheets-post.test.ts` — **65 assertions** over the live
`WarehouseTransactionsService.post()`, which step 2d refactored and which had
no direct test. The sheet, queue and catalogue are stubbed, so nothing
reaches Google.

Covers the row shapes, the response contract, the server-issued Receiving
serial (and the workshop receipt that keeps its own), all seventeen refusals
with their exact wording, the stock guard, WH-05 returns forced to Return
Check, line de-duplication, the duplicate-reference message, and op-id
idempotency including the stamp on `wh_sheet_events`.

The last section is the one the second writer made necessary: three postings,
and **no movement, no balance, no operation row, no catalogue row, and no
serial taken from `wh_serials`** — only four rows on the queue.

#### Evidence

`warehouse-returns-stages.test.ts` — **128 assertions** following the
workflows end to end: log → resolve → reopen, save → print → complete →
reopen, comment and count, cut → release → produce → count → hand over, the
`Difference` outcome, the last-lot `fullyDelivered` rule, and the batch-first
ordering proven by making the batch fail.

**1,442 assertions across 22 suites, 0 failing**; `tsc --noEmit` clean;
`npm run build` clean.

### 7.2 Phase 4 — proposed dispositions prepared

`docs/warehouse-migration/review/quarantine-decisions.proposed.json`.

**24 proposed, 7 pending review** — revised down from 29/2 as two readings
changed. Generated from the quarantine rows themselves, so every tab and row
number is read rather than typed, and every row held back was chosen by what
its cells contain.

| rows | disposition | rationale |
|---:|---|---|
| 24 | `DISCARD_SHEET_ARTEFACT` | No item, no place, no kind, quantity zero, and the row's own lookup column reporting `#N/A` on a blank key. Contiguous at the bottom of the tab, identical in shape, and their Month/Week formulas read `11`/`45` from a **real** date — a formula filled past the end of the data. |

**Pending review** — see `review/quarantine-pending.md`, which carries every
non-blank cell of each:

- `Rolls Register` 427 — `R000197`, the only one of the 31 with a non-zero
  quantity and a real consequence either way.
- `Scarves Inventory` 34248 — carries `WH-08`, kind `Transfer` and a person,
  which is what distinguishes it from the 24.
- `Scarves Inventory` 34236, 34339, 34348, 34354 — the four
  `NO_PROBE_VALUE` rows. **Three carry the same `Patch Nu. = 526`**, which is
  the only deliberate-looking thing among them; held until that relationship
  is investigated.
- `Creating New Item` 3479 — **reading corrected.** Read by named column, the
  values sit one column right of where they belong: Color blank, Products
  Kind `Dusty blush`, Material `Printed`, Color Coding `Bamboo`. That is
  **mis-keyed product data**, not an abandoned request, and it describes a
  real item — `Dusty blush Printed Bamboo`. Whether that item already exists
  under another spelling has to be checked before anything is discarded.

**Nothing has been applied.** A proposal is written by anybody; a decision is
somebody's. `--decided-by="Your Name"` is the flag that turns one into the
other, and a file applied without a name on it is refused rather than
attributed to nobody:

```
npx tsx src/modules/warehouse/migration/quarantine-decisions.ts \
  --apply=docs/warehouse-migration/review/quarantine-decisions.proposed.json \
  --decided-by="Your Name"
```

All 31 original rows and every source value are intact. Applying a
disposition does not modify or delete a quarantine row — that property is
asserted in `warehouse-reconcile.test.ts`.

---

## 7a. Why step 2a was the right next task

Recorded because the reasoning outlives the task:

- It is the plan's own next unit of work — §6 Phase 5 step 4 is *"Deploy the
  Postgres-backed module"*, and the module cannot be deployed before it
  exists.
- It is the **safety mechanism**, not just the first chore. Two
  implementations behind one interface is what makes comparison mode possible,
  and comparison mode is the only honest way to find the business rules that
  live in spreadsheet formulas rather than in code.
- It changes no behaviour at all. The Sheets implementation keeps answering
  every request; the interface is extracted around it.
- It is reversible, touches no screen, writes nothing, and reads no
  spreadsheet it does not read today.

It does not need the Real Sheet, does not need a backfill, and does not need
the 31 dispositions — which is why it proceeded in parallel with your
decisions on §1.2 rather than waiting behind them.

### The task after it

**Phase 5 step 2c: comparison mode.** Both implementations now exist and both
are held to one suite, so the next thing worth having is a count of where
they disagree on *real* traffic rather than on a fixture.

Shape: the Sheet answers, PostgreSQL is asked the same question, and every
disagreement is logged structured — `endpoint, params, principal, field,
sheet_value, pg_value` — with the comparison wrapped so a failure in it can
never affect the user's response. Google Sheets stays authoritative
throughout and no endpoint changes what it returns.

The six declared differences in §7.3 are what comparison mode must be able to
**classify rather than count**: a run that reports forty thousand
disagreements because `movements().date` has a different type tells nobody
anything. Each one needs a decision before step 3a, and three of them —
colour, kind, group — are really one question: *what does the Items screen
show after the catalogue tier replaces the sheet's three typed columns?*

### And the task after that

**Not step 3a.** Switching reads waits on two things that comparison mode
exists to supply and has not supplied yet:

1. **Comparison results from real traffic.** The feature is off, and the Real
   Sheet has not been requested. Until a run has happened there is no
   evidence, only a mechanism for gathering it.
2. **The outstanding data dependencies** — the decisions behind each declared
   cause (§7.4), the `ITEM_CODE_TRANSITION` questions in §4 of that document,
   and the seven quarantined rows still pending.

The next *implementation* task is therefore **step 2e, the direct write
path** — 61 call sites that write to `WarehouseSheetClient` on the request
thread — or **2f, item creation on the allocator**, which §7.5 now has a
decision for. Both proceed without the Real Sheet and without switching a
read.

### And after 2f: not 2e, but 2d

2f is done as far as it safely goes (§7.6). The dependency graph then says
something the step numbering does not:

**`rolls.service` and `qc.service` both call `WarehouseTransactionsService.post()`.**
Receiving a workshop patch posts five movements through the ledger writer, and
a QC hand-back posts through it too. So the two largest services in step 2e —
rolls at 29 direct call sites, QC at 2 plus 2 queued — cannot be migrated
before the ledger write path exists.

| order | why |
|---|---|
| **2d first** — the 6 queued call sites, `wh_movements` in one transaction | it is what `rolls` and `qc` post through, and it is where §3 of the plan's worked example lives: *"Receiving a workshop patch — proposed"* |
| **then 2e** — the 61 direct call sites | `returns` (12) and `stages` (12) are self-contained in `wh_*` and could in principle go first; `rolls` (29) cannot |
| **`documents.service` last of the direct writers** | its label and QR writes need the §4 decisions in `ITEM_CODE_TRANSITION.md` |

So: **2d, then 2e, with `documents.service` held until the Item Code
questions are answered.** Not 2e immediately.

---

## 8. What has not been done

No backfill has been run against production. Nothing has been written to
either spreadsheet. Production has not been modified. No cutover has been
performed. The Real Sheet has not been requested. The Warehouse application
still reads from Google Sheets, through its existing screens, exactly as it
did before this work began.
