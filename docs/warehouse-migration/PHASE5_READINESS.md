# Phase 5 — deploying the Postgres-backed module

Phase 5 of the plan is six steps, and step 4 is *"Deploy the Postgres-backed
module"*. This document is what has to exist before that step can be planned
honestly: an inventory of everything the Warehouse module does today, which
PostgreSQL tables each part needs, and what is actually missing.

**Nothing has been switched.** No service reads PostgreSQL for warehouse
domain data, and none will until this is agreed.

---

## The shape of the problem

The module is **101 endpoints** — 54 reads, 46 writes, 1 delete — on one
controller, across **14 domain services** plus the three sheet-layer services.
Every one of them goes through the Sheet today, and the path is not a thin
one:

```
read     service → WarehouseReaderService → wh_cache → WarehouseSheetClient → Google
write 1  service → WarehouseQueueService  → wh_sheet_events → worker → Google
write 2  service → WarehouseSheetClient → Google          -- on the request thread
```

**There are two write paths, not one.** An earlier draft of this document
described only the queue, which understates the work by roughly a factor of
ten. Counted in the source: **6 queued** call sites (transactions, items,
orders, qc) and **61 direct, synchronous** ones (rolls 29, returns 12,
stages 12, approvals 2, costing 2, documents 2, qc 2). The direct writers are
the larger half and the harder one — no retry, no `wh_sheet_events` row to
inspect, no idempotency key.

PostgreSQL is already in both paths — as a **cache** and as a **queue**. That
is the opposite of what it becomes after cutover, and it is why "point it at
Postgres" is not a change that can be made service by service without a plan:
the queue exists because writing to a spreadsheet is slow and unreliable, and
once the database is the source of truth the queue has nothing to be for.

---

## What each area needs, and whether it exists

| area | endpoints | tables it needs | state |
|---|---:|---|---|
| **Stock movements** — receiving, issuing, transfers, adjustments, `POST /post` | 4 | `wh_movements`, `wh_balances` | **✅ exist** (0063) |
| **Balances** — `/balances`, `/item/:name/balances`, `/stock/behind` | 3 | `wh_balances` | **✅ exists**, maintained by trigger |
| **Orders** — patch orders, lookup, templates | 4 | *none of its own* | ✅ an order is ledger rows sharing a reference and patch; both are columns on `wh_movements` |
| **Items** — list, options, preview, create, coding | 5 | `cat_items`, `cat_materials`, `cat_categories`, `cat_sku_counters` | **✅ exist** (0057–0062) |
| **Quality** | 10 | `wh_qc_batches`, `wh_qc_lines`, `wh_qc_rounds`, `wh_qc_round_lines` | **✅ exist** (0064) |
| **Rolls** | 22 | `wh_rolls`, `wh_job_orders`, `wh_roll_batches`, `wh_roll_catalogue`, `wh_roll_events`, `wh_roll_plan_log` | ✅ exist (0054) |
| **Workshop stages** | 8 | `wh_roll_stages`, `wh_roll_lots` | ✅ exist (0054) |
| **Returns and patches** | 8 | `wh_return_issues`, `wh_patches`, `wh_patch_comments` | ✅ exist (0055) |
| **Documents and labels** | 5 | `wh_documents`, `wh_serials` | ✅ exist (0052, 0055) |
| **Approvals** | 4 | `wh_approvals` (live), `wh_approvals_legacy` (history) | ✅ exist (0047, 0061) |
| **Attachments** | 4 | `wh_attachments` | ✅ exists (0047) |
| **Dashboard, reports, insights, costing** | 15 | derived from the above, plus `wh_settings`, `wh_costs` | ✅ exist |
| **Reference** — warehouses, locations, types | 3 | `wh_warehouses`, `wh_locations`, `wh_statuses` | ✅ exist (0052) |
| **Sheet plumbing** — health, refresh, post-status, reading-tabs rebuild | 6 | — | ⚠️ these **disappear** at cutover; §4 lists them for deletion |

**Every table the module needs now exists.** That was not true until 0063 and
0064; `wh_movements`, `wh_balances` and the quality tables were the last gaps,
and they were the reason two reconciliation checks reported BLOCKED from the
first run to the most recent.

---

## What is actually missing

Not tables. Three other things.

### 1. A read path that does not go through the Sheet

`WarehouseReaderService` is the single place every service reads through, and
it reads the Sheet and caches in `wh_cache`. The Postgres-backed module needs
an equivalent that answers the same questions from the domain tables.

This is the piece worth getting right, because **it is also the safety
mechanism**: if both implementations satisfy the same interface, they can be
run side by side and compared on live traffic before anything is switched.

### 2. A write path that posts instead of queueing

`WarehouseQueueService.enqueue` puts a row on `wh_sheet_events` and returns;
the worker drains it to Google. After cutover a write is a transaction against
`wh_movements` and friends, and the queue has nothing to do.

That is 6 of the 67 write call sites. The other **61 write to
`WarehouseSheetClient` directly, on the request thread**, and each of those is
its own small migration: find what it writes, find which table holds it, and
make the whole operation one transaction. `rolls.service.ts` alone is 29 of
them across 2,186 lines.

The write path is where the business rules live, and they are not all in the
services — several are in the sheet's own formulas and in the Apps Script.
Those have to be identified and reimplemented before the write path can be
trusted, which is the main body of work in Phase 5 step 4.

### 3. Item creation, which currently writes to the Sheet

`items.service.ts` enqueues three cells and lets the sheet's formulas compute
the code, description, group and QR. The catalogue tier now generates SKUs
properly, so this becomes a direct insert — but the **QR codes already printed
carry the old item code**, so the old code has to stay resolvable. It is kept
on `cat_items.legacy_item_code` for exactly that reason.

---

## How this should be done — proposed, not started

The requirement is that the Sheet implementation stays available until the
PostgreSQL one is fully implemented, tested and verified. That rules out
switching services one at a time, and it rules out a flag day.

**Both implementations behind one interface, selectable per deployment, with a
comparison mode in between.**

1. **Extract the interface.** Define what the services actually ask for —
   `items()`, `balances()`, `movements()`, and so on. `WarehouseReaderService`
   is already that interface in all but name; it has no second implementation
   yet.
2. **Write the PostgreSQL implementation** of each read, with the existing
   suite extended to run against both.
3. **Run them side by side.** A comparison mode answers from the Sheet, asks
   PostgreSQL the same question, and logs every disagreement without affecting
   the response. That turns "we think it matches" into a count of real
   differences on real traffic, and it is the only way to find the business
   rules that live in formulas rather than in code.
4. **Switch reads** once disagreements are zero for a period you choose.
   Reads are reversible; the Sheet is untouched by them.
5. **Then the write path**, which is where the risk is, and only after
   reconciliation passes clean on the real data.
6. **Then Phase 5's six steps** as the plan writes them: freeze, final
   incremental extract, reconcile, deploy, smoke test the nine core flows,
   remove the Apps Script.

Step 3 is the part that distinguishes this from a rewrite-and-hope. It costs
an extra implementation of the read path that is thrown away afterwards, and
it buys a list of every place the two disagree — which, given how much of this
domain lives in spreadsheet formulas, is the only honest way to find out what
the module really does.

---

## What this is not

This document does **not** claim Phase 5 has started. It has not. What it
records is that the data model is complete enough to begin, which was not true
before, and what the first real task is: the read interface and its second
implementation.

Nothing here is a reason to cut over. The plan's gate still stands —
reconciliation passes clean against the **Real Sheet**, which has not been
requested and must not be until the backfill stage.
