# Historical backfill, or a current-state snapshot

Written 2026-12-07. The question: should PostgreSQL be filled by importing
the movement history, or by importing a snapshot of today's balances as
opening entries?

Both were investigated against the real workbook. **One of them turns out not
to have a source.**

---

## 1. The finding that decides it

Option B needs a trustworthy snapshot of current balances in the real
workbook. Every candidate was opened and traced back, rather than trusted
because it displays totals.

| tab | rows | what it actually is |
|---|---:|---|
| ` Warehouses Summury` | 350 | per-warehouse stock across WH-01…WH-08, BAZZAR and credit columns. **Every figure is a `SUMIF` over `Scarves Inventory`** |
| `Supervisor Reports` | 14 | a pivot over `Scarves Inventory` |
| `Pivot Table 7` | 193 | a pivot over `Scarves Inventory` |
| `Rolls Summury` | 177 | columns A–D are the fabric catalogue; **column D was proved equal to the ledger's own arithmetic for all 137 fabrics** |
| `Patch Temp.` | 348 | a print scratch sheet. Every quantity is `0` |
| `Quality Temp.` | 222 | the same. Every quantity is `0` |

There is no stored snapshot anywhere in the workbook. **Every current-balance
figure in it is computed from the movement ledger.** So Option B's input is
derived from Option A's input, and the only way to obtain the snapshot is to
read the ledger — which is Option A.

A snapshot could be taken by reading the formula *results* rather than the
ledger. That is strictly worse: it is the same arithmetic, done by a
spreadsheet we cannot inspect row by row, imported as values we cannot
reconcile against anything. The current implementation compares every single
movement against the cell it was read from. A snapshot import can be compared
only against the number it was copied from.

There is one more thing the ledger has and a snapshot has not. The sheet's own
`SUMIF` has been counting row 15947's `Stock Out = -6` as **six units in**
since September. Importing the movement and keeping the raw cells makes that
visible and auditable. Copying a total swallows it.

## 2. The two strategies, side by side

| | **A — historical backfill** | **B — opening balances** |
|---|---|---|
| source | 56,581 ledger rows | a snapshot that does not exist; would have to be computed from the same 56,581 rows |
| what lands | 55,939 movements, 2,034 balance rows | ~2,034 opening movements |
| current balances | reconstructed, and checked movement-by-movement against the source cells | copied; checkable only against the figure copied |
| **verification available** | every movement against its cell; ledger total against projection total; 137 fabrics to the centimetre; 315 job orders against the fabric issued | a total against a total |
| history on screen | **56,581 rows.** Item history, patch history, transfer history, `WarehouseInsights` run-out and defect trends, `WarehouseReports` presets, the dashboard's movement tiles | **nothing before the cutover.** Every history screen starts at day one |
| `nextPatch` | continues from the highest patch in the ledger (1,298 distinct numbers, max 89,651 on `NEW ORDER`) | restarts at 1, and re-issues patch numbers that are on paper in the warehouse |
| `alreadyPosted` duplicate guard | works — it searches the ledger | cannot work; there is no prior posting to find |
| returns against an original | the original movement is there | it is not |
| audit and traceability | every row keeps `source_tab`, `source_row`, `source_spreadsheet_id`, the date cell as typed, and the quantity cells where they were read against their sign | each opening row traces to a total somebody computed |
| rollback | the sheet stays authoritative until the write switch; PostgreSQL is a copy that can be dropped and rebuilt | the same, but rebuilding tells you nothing new, because there is nothing to re-verify against |
| double-counting risk | none: the import key is UNIQUE on (spreadsheet, tab, row), so a re-run is idempotent | **this is its main risk**: an opening balance plus any later decision to import history double-counts every item, and nothing in the schema would refuse it |
| effort remaining | **none. It is built, rehearsed and clean** | a new extractor, a new transform, a new reconciliation, new tests |
| time to run | extract 129 s, backfill a few minutes | marginally faster, on a step that is run once |

## 3. How Option B *would* be represented, if it were chosen

For completeness, because the question was asked specifically.

It needs no new tables. The workbook itself shows how: the ledger already
holds **134 movements with `Tr. Kind = Open Balance`** — the warehouse's own
opening entries from when the current ledger was started. A snapshot would be
the same thing again:

- one `wh_movements` row per (item, warehouse, location) with a non-zero
  balance, `kind = 'Open Balance'`, dated the cutover, `qty_in` set to the
  balance (or `qty_out` for a negative one);
- `wh_balances` is a trigger-maintained projection, so it would fill itself,
  and `wh_rebuild_balances()` would still work;
- every later movement, transfer, adjustment and reversal would work
  unchanged, because they only ever add rows;
- `source_spreadsheet_id` / `source_tab` / `source_row` would be null, which
  is how the schema already distinguishes an application row from an imported
  one.

Double-counting would be avoided only by **never importing the history
afterwards**, and nothing enforces that: the unique import key stops the same
row twice, but it cannot know that an opening balance already contains the
sum of those rows. That is a procedural guarantee, not a schema one, and it
is the main structural risk of Option B.

## 4. Recommendation — Option A, the historical backfill

Against the six criteria that were asked for:

**Complete operational coverage.** A wins outright. Every history screen —
Insights, Reports, item history, patch history, returns against their
original — has data under A and is blank under B. See
[COVERAGE_MATRIX.md](COVERAGE_MATRIX.md).

**Accuracy of current balances.** A is more accurate, not merely equally so.
Both end at the same 2,034 balances, but only A can be checked: 55,939
movements each compared against the cell it was read from, and three domain
cross-checks that a snapshot cannot have. A also preserves the reading of row
15947 that the sheet's own arithmetic has been using.

**Data integrity and traceability.** A keeps the source row, the date as
typed, and the raw quantity cells on every movement. B traces to a total.

**Migration complexity and risk.** A is **lower**, which is the opposite of
how this usually goes — and it is not because A is already built. B has no
source, so choosing it means building an extractor for data that exists only
as formula output, plus a reconciliation with nothing to reconcile against.
B's one structural risk, double-counting, has no schema defence.

**Future operations.** Under B, `nextPatch` restarts at 1 and re-issues patch
numbers on paper in the warehouse; the duplicate-posting guard has nothing to
search; a return cannot find its original. Each would need work that A does
not need.

**Rollback and reconciliation.** Identical up to the write switch — the sheet
stays authoritative and PostgreSQL can be dropped and rebuilt. After it, A
can still be re-verified against the frozen workbook row by row. B cannot.

> The instruction was to choose the simplest reliable strategy, and not to
> favour the backfill merely because it exists. The honest answer is that the
> snapshot is not the simpler option here: it is the one with no trustworthy
> source, no verification, less function, and a double-counting risk nothing
> in the schema prevents. **The backfill is recommended.**

### Where a snapshot still earns its place

One narrow use, and it is worth keeping: as an **independent check** on the
backfill. That has now been done, and it is the strongest evidence in this
document. ` Warehouses Summury` is `SUMIF` formulas over the same ledger, so
comparing it with `wh_balances` tests our arithmetic against the
spreadsheet's by a different route:

```
  2,700 (item, warehouse) figures compared
  2,692 agree exactly
      8 differ — all one catalogue question, no stock lost
```

It also caught something no internal check could: WH-03, WH-05, WH-06 and
BAZZAR were reading **negative** before 0077, because 495 movements had been
dropped for naming a location the table did not have. Restoring them brings
all four to the workbook's own figure exactly. See
[COVERAGE_MATRIX.md](COVERAGE_MATRIX.md) §6.

The same approach had already proved `Rolls Summury` column D correct for all
137 fabrics. **This is a verification step, not an import** — and it is worth
noting that it is only possible under Option A. A snapshot import would have
copied these totals, so comparing them back would prove nothing.
