# Warehouse coverage — every screen, every table, every source

Written 2026-12-07 against the **real** workbook `1887QJM7…` and the
rehearsal database `wh_rehearsal8` (local, throwaway, 77 migrations).

**Updated 2026-12-08: the backfill has run on production.** The figures below
were rehearsal figures and are now production figures too — they landed
identically, bar the quarantine count, which §5 notes. §8 records the
production result and the read comparison against the real workbook.

The question this answers is not "does the reconciliation pass". It is: after
the cutover, **does every Warehouse screen still work, and does it show the
same thing**. Each row below names where its data comes from and how it is
filled.

Legend for **How it is filled**:

| | meaning |
|---|---|
| **imported** | read from the real workbook and written to the table |
| **derived** | computed from imported rows, not stored separately |
| **empty — correct** | the real workbook has no such tab, so there is no history; the Sheets path would show the same thing today |
| **reference** | configuration seeded by a migration, not migrated from the sheet |
| **gap** | something is missing or different. Each one is listed in §4 |

---

## 1. Screens

| screen | endpoints | reads | tables | source tab | how it is filled | after cutover |
|---|---|---|---|---|---|---|
| `WarehouseDashboard` | `/dashboard/tiles`, `/warehouses`, `/sheet-status` | `dashboard.service` (reader only) | `wh_balances`, `wh_movements`, `wh_warehouses` | `Scarves Inventory` | derived | works at the **read** switch |
| `WarehouseInsights` | `/dashboard/run-out`, `/dashboard/defects`, `/dashboard/warehouses`, `/items` | `insights.service` (reader only) | `wh_movements`, `wh_balances`, `cat_items` | `Scarves Inventory` | derived | works at the read switch |
| `WarehouseReports` | `/reports/presets` | `reports.service` (reader only) | `wh_movements`, `wh_balances` | `Scarves Inventory` | derived | works at the read switch |
| `WarehousePost` | `/post`, `/balances`, `/items`, `/types`, `/warehouses` | `transactions.service` → ledger writer | `wh_movements`, `wh_balances`, `wh_locations` | `Scarves Inventory` | imported | works at the write switch |
| `WarehouseItems` | `/items`, `/items/options`, `/items/preview` | `items.service` / `items.pg.ts` | `cat_items`, `cat_item_skus`, `cat_item_names`, `cat_coding_keys` | `Creating New Item`, `Keys`, SKU exports | imported | works at the write switch |
| `WarehouseLabels` | `/labels`, `/items` | `items.service` | `cat_items`, `wh_balances` | derived | derived | works at the read switch |
| `WarehouseNewOrders` | `/orders/patch`, `/orders/next-patch` | `orders.service` → ledger writer | `wh_movements` (`patch`), `wh_patches` | `Scarves Inventory` | imported; `wh_patches` empty — correct | works at the write switch |
| `WarehouseReturns` | `/returns`, `/returns/update`, `/patches/status`, `/patches/comment` | `returns.service` / `returns.pg.ts` | `wh_return_issues`, `wh_patches`, `wh_patch_comments`, `wh_movements` | `Scarves Inventory` (3,116 `Return` rows) | movements imported; issue/comment tables empty — correct | works at the write switch |
| `WarehouseQc` | `/qc/receive`, `/qc/hand-back`, `/qc/confirm`, `/qc/recall` | `qc.service` / `qc.pg.ts` | `wh_qc_batches`, `wh_qc_lines`, `wh_qc_rounds`, `wh_qc_round_lines`, `wh_qc_adjustments` | — (see §3) | empty — correct | works at the write switch, from empty |
| `WarehouseRolls` | 16 endpoints, `/rolls*`, `/stages/workshop` | `rolls.service` / `rolls.pg.ts`, `stages.pg.ts` | `wh_rolls`, `wh_job_orders`, `wh_roll_catalogue`, `wh_roll_batches`, `wh_roll_stages`, `wh_roll_lots`, `wh_roll_plan_log`, `wh_roll_events` | `Rolls Inventory`, `Workshop`, `Rolls Summury` | first three imported; the rest empty — correct | works at the write switch |
| `WarehousePlanning` | `/settings`, `/costs` | `costing.service` / `costing.pg.ts` | `wh_settings`, `wh_costs` | — | reference — **see §4.1** | works, on seeded defaults |
| `WarehouseApprovals` | `/approvals` | `approvals.service` / `approvals.pg.ts` | `wh_approvals`, `wh_approvals_legacy` | — | empty — correct | works at the write switch |
| `WarehouseTemplates` | `/documents/printed`, `/documents/reserve` | `documents.service` / `documents.pg.ts` | `wh_documents`, `wh_serials` | — | empty — correct; counters seeded from the ledger | works at the write switch |

Read-only services — `dashboard`, `insights`, `reports` — touch the sheet
**zero** times; they go through `WarehouseReader` alone, so they follow the
read switch and need no second implementation. Every service that does touch
the sheet has a `.pg.ts` beside it: approvals, costing, documents, items, qc,
returns, rolls, stages, plus the ledger writer behind `transactions` and
`orders`.

## 2. Tables, and what is in them after the backfill

| table | rows | source | how |
|---|---:|---|---|
| `wh_movements` | 56,434 | `Scarves Inventory` 56,581 data rows | imported |
| `wh_balances` | 2,301 | — | derived, trigger-maintained, rebuilt in one pass |
| `wh_warehouses` | 12 | `tabs.ts` + the codes the ledger names | reference |
| `wh_locations` | 26 (10 offered, 16 history-only) | 0052 + 0077, the bins the ledger names | reference |
| `cat_items` | 509 (329 live) | 3 SKU exports + `Creating New Item` + ledger names | imported |
| `cat_item_skus` | 395 | SKU exports | imported |
| `cat_item_names` | 177 | `Creating New Item` | imported |
| `cat_coding_keys` | 227 | `Keys` | imported |
| `wh_job_orders` | 315 | `Workshop` rows 2–316 | imported |
| `wh_rolls` | 522 | `Rolls Inventory`, `Receiving` rows | imported |
| `wh_roll_catalogue` | 159 | `Rolls Summury` A–D | imported |
| `wh_serials` | 7 | seeded ahead of the highest number in use | derived |
| `wh_settings` | 5 | 0052 defaults | reference — §4.1 |
| `wh_costs` | 3 | 0052 defaults | reference — §4.1 |
| `wh_statuses` / `_transitions` | 23 / 18 | 0052 + 0075 | reference |
| `wh_qc_*` (5 tables) | 0 | — | empty — correct, §3 |
| `wh_patches`, `wh_patch_comments` | 0 | — | empty — correct |
| `wh_return_issues` | 0 | — | empty — correct |
| `wh_approvals`, `wh_approvals_legacy` | 0 | — | empty — correct |
| `wh_documents`, `wh_attachments` | 0 | — | empty — correct |
| `wh_roll_batches`, `_stages`, `_lots`, `_plan_log`, `_events` | 0 | — | empty — correct |
| `wh_import_quarantine` | 713 | — | every row decided, §5 |

"Empty — correct" is a claim with evidence behind it, not an excuse: those
tables correspond to tabs the **application** creates, and the application has
never run against the real workbook. The Test copy has them with 2 to 64 rows
of test activity. Starting empty is what the Sheets path would also show
today, so nothing regresses at the cutover.

## 3. QC — investigated, and the conclusion

QC history **does not exist in the real workbook**, and cannot be
reconstructed. The evidence:

1. A QC batch is opened by a transfer into WH-05 and lives entirely in the
   app-created `QC Batches` tab. The real book has never had that tab.
2. In the real book WH-05 is an ordinary store. Its locations are blank, `B`,
   `Sewing`, `C` and `Used` — **not** `Worood Quality` / `Workshop Quality`,
   which is what a QC batch files into.
3. **No `Q.C` or `W.Q` serial appears anywhere in the 56,581 ledger rows.**
4. `Patch Temp.` and `Quality Temp.` are print scratch sheets; every quantity
   in them is `0`.

What is **not** missing: 2,236 rows carry `Tr. Kind = Quality Check` and are
imported as ordinary movements, so the stock that went through quality is in
the ledger and in the balances. Only the inspection paperwork is absent, and
it was never written down anywhere but the application's own tab.

`reconcile.ts` says this in as many words and passes rather than blocking —
with the opposite case asserted in `test/warehouse-reconcile.test.ts`: a
`QC Batches` tab that **is** staged and has not been transformed still
blocks.

## 4. The gaps, stated plainly

### 4.0 The next job order's number — **settled**

The workshop's papers are `WS0125` … `WS0439`. The application's own series
is `J.O 001`, and `seed-serials.ts` keeps the two apart deliberately — a rule
decided against the Test Sheet, where both series existed. The real workbook
has only `WS`, so after the write switch the application issues `J.O 001` and
the WS numbering stops. Either answer is workable; it is much cheaper to
decide before the first paper is printed than after.

**Settled.** The counter follows the workbook rather than the seeded series.
The real book has only `WS`, so the next job order is **WS1139** — past the
699 pre-allocated serials sitting in column A. `reconcile.ts` builds its
continuity check from the counter's own prefix instead of looking for a `J.O`
series that is not there. The production `serials` step on 8 December
confirmed it: `job_order  1329 found, highest 1138, next 1139`, unchanged.

### 4.1 `wh_settings` and `wh_costs` — **settled**

The real workbook has no Settings tab, so these fall back to the 0052 defaults:

| key | default | what it drives |
|---|---:|---|
| `unitsPerMeter` | 1.43 | pieces expected per metre of fabric |
| `shortagePct` | 5 | tolerated shortage |
| `checkPct` | 2 | sampling rate |
| `wastePct` | 5 | tolerated waste |
| `overdueDays` | 14 | when a job order is flagged late |
| rent | 75,000 | `WarehousePlanning` cost model |
| utilities | 7,500 | " |
| fabric | 168 | " |

The three money figures are the ones worth confirming: they drive the
planning screen's cost per piece, and nothing in the real workbook says what
they should be today.

**Settled.** The real workbook *does* carry cost, in `Creating New Item`
columns M, N and O, which the application had never read; 73 items have a
product cost and migration 0079 stores them, null meaning blank and never
zero. The three overhead figures are what Finance entered in the Test
workbook on 2026-11-04, and 0079 records that provenance. See
SOURCE_OF_TRUTH.md §7.

### 4.2 The 34 apparel names the Items tab cannot place

`map-sheet-items.ts` matches 303 of the 342 `Creating New Item` rows to
catalogue items (126 exactly, 177 confidently) and creates none. 34 are left
for a person and nothing is written for them: they are apparel size variants
whose names differ only in the size (`M/L` against `L/XL`), and the name
comparison treats the size tokens as noise. They are **not** lost stock —
every one of those names is already a `cat_items` row created from the ledger
with its movements posted. What is missing is only the Items-tab alias on the
item. 5 more are skipped as having no usable name.

### 4.3 `nextPatch` compared case-sensitively — fixed

The PostgreSQL reader compared `Tr. Kind` exactly where the Sheets reader
lowercases both sides. A ledger holding `transfer` against a caller asking
for `Transfer` would have restarted patch numbering at 1 on one path and
continued it on the other. Now both lowercase.

### 4.4 495 movements had nowhere to land — fixed by 0077

The ledger writes the five WH-04 bin names (`B`, `C`, `Sewing`,
`Hold for Revision`, `Photoshots`) against six other warehouses, plus `Used`
at WH-05. 0052 seeded them only where the application offers them, so 495 real
movements failed as `UNKNOWN_LOCATION`. 0077 seeds every (warehouse, location)
pair the ledger actually names, retiring those on retired warehouses.

A thing worth checking that turned out **not** to be a gap: 0077's retired
bins do appear in the posting screen's location dropdown, on live warehouses,
where stock actually sits in them — WH-05/B holds 52, WH-02/Hold for Revision
58, WH-03/B 25. Both readers build the same union of *configured* locations
and *locations a balance uses*, deliberately and in the same words, "because
a location that has stock in it must be offered whether or not anybody
remembered to configure it". Without that the 52 units in WH-05/B could never
be moved out. The Sheets path behaves identically today.

### 4.5 Dates were read day-first on a month-first ledger — fixed

`parseSheetDate` tries `dd/LL/yyyy` first, so `12/1/2026` became 12 January.
Measured against the ledger's own cells: **18,631 rows can only be
month-first, 0 can only be day-first, 8,660 are ambiguous**. The ambiguous
ones now follow the order the tab proved. Had this not been found, 8,660
movements would have been filed up to eleven months from where they belong,
and no balance total would have shown it.

### 4.6 Job-order statuses the application did not know — fixed

`Workshop` column O writes four states in Arabic. Two were already in the
vocabulary; `Waiting` (8 job orders) and `Finishing` (1) were not, and would
have fallen into the Rolls screen's `Other` chip. 0075 adds them, `tabs.ts`
lists them, the screen has chips for them and `i18n.ts` carries the Arabic.

## 5. Quarantine — 713 rows, every one decided

| tab | reason | rows | disposition |
|---|---|---:|---|
| `Workshop` | `WORKSHOP_UNUSED_SERIAL` | 699 | `DISCARD_SHEET_ARTEFACT` |
| `Rolls Inventory` | `ROLL_SPLIT_BETWEEN_JOB_ORDERS` | 9 | `NOTED_ON_RECORD` |
| `Rolls Inventory` | `ROLL_DRAW_NOT_IN_STOCK` | 4 | `NOTED_ON_RECORD` |
| `Scarves Inventory` | `NO_PROBE_VALUE` | 1 | `STRUCTURAL_ROW` |

The 699 are serials the office pre-allocated by dragging the numbering down
the sheet — WS0440 to WS1138, every other column `#N/A ()`. The 13 rolls
entries are notes on records that **did** land, which is what the new
`NOTED_ON_RECORD` disposition (0076) is for; the roll's own `note` carries
the same fact, so it is on the operational record and not only in quarantine.

Decisions are in
`review/quarantine-decisions.real-workbook.json`, three of them stated as
rules rather than as 713 near-identical rows.

> The 31 decisions approved on 2026-12-03 were made against the **old**
> source and match no quarantined row in the real workbook. They are kept for
> the record and are not applied.

## 6. Checked against the workbook's own figures

The strongest check available, and an independent one: ` Warehouses Summury`
is `SUMIF` formulas over the same ledger, so comparing it with `wh_balances`
tests **our** arithmetic against **the spreadsheet's**, by a different route.
327 items × 9 warehouse columns were compared:

```
  2,700 (item, warehouse) figures compared
  2,692 agree exactly
      8 differ
```

Per warehouse, the workbook's own column totals and ours:

| | WH-01 | WH-02 | WH-03 | WH-04 | WH-05 | WH-06 | WH-08 | GLOBAL | BAZZAR |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sheet | 0 | 25,893 | 2 | 12,040 | 0 | 0 | 1,041 | 359 | 0 |
| ours, before 0077 | 0 | 26,691 | −33 | 12,084 | −15 | −2,175 | 1,405 | 359 | −40 |

WH-03, WH-05, WH-06 and BAZZAR were **negative** before 0077 — stock issued
out of a bin whose receipt had been dropped for naming a location the table
did not have. Restoring those 495 movements brings all four to the
workbook's own figure exactly.

26 of the summary's 327 names are not in the catalogue. **Between them they
hold 11 units**, and all 11 are `Worood Gift Package Bag`, which is decided
`EXCLUDE` because it is packaging rather than stock. Every other one is at
zero: apparel names under the Items tab's own double-spaced spelling, five
`Bundles` names, and two `Innercap --` names. Nothing with stock in it is
unaccounted for.

### The 8 that differ — **settled: one item**

All eight are three colour pairs of inner cap. The Items tab keeps **two
codes**, which in its own coding are two different materials:

```
  17AD08   Black  Innercap --        material 08, "not stated"
  17AD10   Black  Innercap Bamboo    material 10, Bamboo
```

There is one SKU for the pair — `WGS-220003 Black Bamboo Inner Cap` — so both
ledger names resolve to one catalogue item, and our balance is the **sum** of
the workbook's two rows: 18 + 426 = 444 at WH-02. **No stock is lost or
invented**, and the warehouse total is identical; the two differ only on
whether this is one product or two.

The ledger has 8 rows (32 units) under `Black  Innercap --` against 1,087
rows (4,517 units) under `Black  Innercap Bamboo`, and 10 against 3 for
White. That shape — a handful of early rows under a name whose material
column was never filled in — suggests one product, but the sheet's own coding
says two, and **this is a catalogue decision rather than one the migration
should take silently.** Nothing has been changed either way. Say which, and
it is either left as it is or recorded as a decision in
`wh_ledger_name_decisions`.

**Settled: one item.** All 27 innercaps in the SKU reference are Bamboo;
`WLS-220027` is named "Beige Innercap --" with reference material Bamboo; and
only 5 Items-tab rows carry material `--`, all five of them innercaps.
18 + 426 = 444 at WH-02. Migration 0078 keeps both legacy codes against the
names they belonged to, which `legacy_item_code`'s COALESCE had been
dropping.

## 7. What the rehearsal proves

`reconcile.ts` against `wh_rehearsal8`: **10 passed, 0 failed, 0 blocked —
CLEAN**, on 56,434 movements and 2,301 balance rows, including the two checks written for the rolls domain (137 fabrics
agreeing with the ledger to the centimetre; 315 job orders, every serial the
fabric ledger names existing, 295 with the roll they were cut from).

The read path was then driven directly against that database: `items()`,
`codingTables()`, `warehouses()`, `balances()`, `balancesIncludingRetired()`,
`movements()`, `itemBalances()`, `nextReceivingSerial()` and `nextPatch()` all
answer.

---

## 8. What production shows — 2026-12-08

The backfill ran on production on 8 December. `reconcile.ts` against
`worood_hub`: **10 passed, 0 failed, 0 blocked — CLEAN**, on 56,434 movements
and 2,301 balance rows.

Every figure in §2 landed identically on production, with one difference:
`wh_import_quarantine` holds **868** rows, not the 713 in §2. The extra 155
are the five `ROLL_ROW_NO_NAME` and one `ROLL_UNKNOWN_KIND` rows of
7 December, plus the `Scarves Inventory` rows the corrected name resolution
re-evaluated. All 868 are decided and settled; none is outstanding and none
is deferred.

### The screens, answered from PostgreSQL

The read path in §1 was driven against a copy of the post-backfill database
and compared, read-only, with the **real** workbook:

```
  2,288 places agree exactly
     11 differ        — every one PostgreSQL = sheet + 1, at WH-02
      1 sheet-only    — Worood Gift Package Bag, 11 units, the approved EXCLUDE
      0 PostgreSQL-only
```

Warehouse totals are identical on both sides. The eleven are sales entered
into the real workbook after the 7 December extract — the delta window step 10
collects — and not defects. Full account in
`review/NAME-RESOLUTION-FIX.md` §7.

### What this does not cover

The comparison exercises the reader clauses the screens in §1 read through.
It does not exercise the **write** path, which has no production history to
compare against: every table in §2 marked "empty — correct" starts empty, and
the first row in each will be written by the application after step 13. Those
paths are covered by the suite — `warehouse-writer-contract`,
`warehouse-ledger-write`, `warehouse-approvals`, `warehouse-documents`,
`warehouse-qc`, `warehouse-returns-stages`, `warehouse-rolls-qc` and the rest
— not by a comparison against a sheet that never held them.
