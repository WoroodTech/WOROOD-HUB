# The two workbooks, and what every tab of the real one is for

Corrected 2026-12-07. An earlier version of this analysis treated the
extractor's 21-tab list as the definition of a complete workbook and read the
real book as missing seventeen tabs. **That was wrong, and backwards.** The
list was built from what the application writes, not from what the business
keeps. The real workbook is the authority; the list has been corrected to
match it.

---

## 1. There are two workbooks, and the difference is not what it looked like

| | Real | Test |
|---|---|---|
| id | `1887QJM7…` | `1JmOjN6x…` |
| title | **WoRood Warehouse 2026 - Part 2** | Test New Copy Warehouse Project |
| tabs | **12**, all visible | **38**, of which **33 hidden** |
| visible tabs | 12 | 5 — `Dashboard`, ` Warehouses Summury`, `Scarves Inventory`, `Creating New Item`, `Patch Temp.` |
| role | **the authoritative source for the backfill** | where the application ran; reference for the old workflow |

### Which one the running application points at — **the Test one**

Found 2026-12-08, and worth stating plainly because every other document
assumed otherwise. `/etc/worood-hub/api.env` on production carries

```
WAREHOUSE_SPREADSHEET_ID=1JmOjN6x…
```

the **Test** workbook. That is consistent with everything above — the
application has only ever run against that copy — but it has three
consequences:

1. **`WAREHOUSE_READ_COMPARE` cannot be the cutover gate on this
   deployment.** It compares PostgreSQL against the workbook the application
   is pointed at, so it would compare the migrated Real-workbook data against
   a different document. The comparison that carries evidence is
   `compare-test-sheet.ts` pointed at the Real book; its result is in
   `review/NAME-RESOLUTION-FIX.md` §7.
2. **Every migration command must name the Real workbook explicitly.**
   `backfill.js` takes the id from the environment and has no
   `--spreadsheet=`. See BACKFILL_RUNBOOK.md, "What is already configured".
3. **After the cutover it stops mattering.** At `WAREHOUSE_READS=postgres`
   the sheet is no longer read; at `WAREHOUSE_WRITES=postgres` it is no
   longer written. The Test workbook goes inert and the Real workbook stays
   the read-only reference it is today.

The Test book's "5 tabs" are its five *visible* ones. The other 33 are hidden,
and 26 of them are tabs the **application created when it ran against that
copy** — `Rolls Register`, `QC Batches`, `App Approvals`, `App Audit Log` and
the rest. The real book has never had them because the application has never
run against it.

That is the whole explanation for the "17 missing tabs", and it means the
opposite of what it appeared to mean: the real book is not an incomplete copy
of the application's structure. It is the manual operational book, and the
application's structure is a copy of *it*, plus working tables.

**Consequence for the backfill:** the domains whose only tabs live in the Test
copy — quality batches, approvals, returns, patch log, batch comments,
document register, audit and change log — have **no production history to
migrate**. In the Test copy they hold 2 to 64 rows of test activity. They
start empty in PostgreSQL, which is correct, not a gap.

### Where the real history actually is

Two tabs carry substantial history in the Real book and almost none in the
Test copy. They were the ones missing from the extractor's list:

| tab | Real | Test |
|---|---:|---:|
| `Workshop` | **1,014 rows**, of which **315 are job orders** | 2 rows |
| `Rolls Inventory` | **897 rows** | 745 rows |

`Workshop` is where the job-order history is. The application's `Rolls
Workshop` tab, with 275 rows of test data, is not a substitute for it.

**Only 315 of its 1,014 rows are job orders.** Rows 317 to 1015 are 699
serials the office pre-allocated by dragging the numbering down the sheet —
WS0440 to WS1138, with a serial in column A and every other column blank or
the literal text `#N/A ()`. The last job order that happened is WS0439 at row
316, and the fabric ledger names 307 job orders, every one of them at or
below that row. Reading 1,014 as the number of job orders would have had the
transform importing seven hundred empty papers.

---

## 2. Every tab of the real workbook

### Extracted — substantive records

| tab | rows | what it is | PostgreSQL |
|---|---:|---|---|
| `Scarves Inventory` | 56,581 | the stock ledger: one row per movement, with date, item, quantities in/out, warehouse, location, kind, order references | `wh_movements` → `wh_balances` (projection) |
| `Creating New Item` | 342 | the item catalogue as the sheet builds it — colour, kind, material, the computed code, description and group | `cat_items`, `cat_item_names`, `cat_coding_keys` |
| `Keys` | 214 | the three coding tables a sheet item code is built from | `cat_coding_keys` |
| `Rolls Summury` | 177 | the roll catalogue — fabrics, not items. Columns A–D are the catalogue; F–H are a pivot over it and are not read as records | `wh_roll_catalogue` |
| `Rolls Inventory` | 897 | **the fabric ledger.** Date, roll name, CTN number, job order number, metres in/out, warehouse, kind (`Receiving`, `New Job Order`), running balance, issuance voucher. Columns W onward are a dropdown lookup block, not part of the row. Column G, headed "Warehouse", holds fabric **groups**, not warehouses | 522 `wh_rolls` from its 522 `Receiving` rows; its 374 `New Job Order` rows are the draws against them. **Built** |
| `Workshop` | 1,014 | **one row per job order**, for 315 of them. Serial (`WS0125`…), roll code, product name, fabric group, description, fabric date, status, roll count, roll length, expected production, grade A, grade B, fabrication waste, material waste, dry clean, variance, delivered date | 315 `wh_job_orders`; `legacy_source_row` carries the sheet row. The other 699 rows are unused serials, quarantined and decided. **Built** |

`Workshop` column B and `Rolls Inventory`'s roll codes are the same values, so
a job order and the metres it consumed reconcile against each other instead of
being taken on trust.

### Staged, investigated, never imported blind

| tab | rows | why |
|---|---:|---|
| `Old Inventory` (hidden) | 29,451 | legacy movements predating the current ledger. `investigate-legacy-tabs.ts` stages it under its own run and compares it to the ledger on content, never on position — the two books render the same day as `31 Jul 2026` and `7/31/2026`, so a text comparison would recommend importing sixty thousand duplicates |

### Excluded — derived views, on evidence

Each was read before being excluded, not judged by its name.

| tab | rows | what it actually contains |
|---|---:|---|
| ` Warehouses Summury` | 350 | a per-warehouse stock summary across WH-01…WH-08, BAZZAR and credit columns. Every figure is a formula over `Scarves Inventory` |
| `Supervisor Reports` | 14 | pivot: Group, Item Name, SUM of Stock In, SUM of Stock Out |
| `Pivot Table 7` | 193 | pivot: Group, Item Name, SUM per warehouse, Total |

Importing a derived view as a record would give the reconciliation a second
copy of the same figures to disagree with. All three are replaced by
`wh_balances`, which is rebuilt from the ledger in one pass and is the same
arithmetic done once.

### Excluded — live print templates, on evidence

| tab | rows | what it actually contains |
|---|---:|---|
| `Patch Temp.` | 348 | a header block of per-category quantity totals, then a working list of item names with a quantity column and a checkbox. **Every quantity is `0`** |
| `Quality Temp.` | 222 | the same shape, plus a dotted signature block |

These are the scratch sheets somebody fills in to print a patch or quality
sheet and then clears. They hold no history — the quantities are all zero
right now, and would be whatever was last typed otherwise. Their *function*
is `wh_patches` and `wh_qc_batches`, which the module already implements.

---

## 3. Canonical item identity — one item, many prefixes

Rule, confirmed 2026-12-07: the **base numeric is the matching key**, the
**names must support the merge**, all prefixes are kept as aliases, and no
original SKU is discarded.

**The model already supports this and needed no migration:**

- `cat_item_skus` — many SKUs per item, each with `sku_prefix` and
  `sku_digits`; `sku` is globally UNIQUE so nothing is lost or doubled; a
  partial unique index enforces exactly one `is_canonical` per item.
- `cat_item_names` — many names per item, tagged by source.
- `cat_items.merged_into` + `merge_note` — a folded duplicate keeps its row.

**And the logic already existed**, in `catalogue/identity.ts` and
`migration/reconcile-item-identity.ts`. It was not being run. That was the
gap.

```
  167 groups merged, 167 duplicate item rows folded.
  live items now           194      (from 382)
  numerics still ambiguous 0
  SKU strings kept         382      (none discarded)
  items holding 2+ SKUs    167

  example: "Velora Modal Scarf"  canonical WGS-100050,
           also answers to WLPOS-100050
```

**It does not merge on the number alone, and must not.** Block 400 holds
`SPPOS-400001` "Alaria – THE LUCKY FIND" and `WLPOS-400001` "Premium Brooch":
one numeric, two unrelated products from two channels that were not
coordinating. Every pair in a group is compared and the strictest verdict
wins, so one `DIFFERENT_PRODUCTS` keeps the whole group apart.
`NEEDS_REVIEW` groups stay separate and are listed with their evidence.

Which record survives: the live Shopify SKU (`WGS-`), because it is the one on
the storefront, on orders and on printed packaging. Making the event listing
canonical would turn the webshop's own SKU into an alias of a pop-up stall's.

### What this fixed

| | before the merge | after |
|---|---:|---:|
| ledger names resolving to one item | 36 | **170** |
| ledger names ambiguous | 134 | **0** |
| rows blocked by ambiguity | 47,467 | **0** |
| rows ready to import | 121 | **48,548** |

---

## 4. "Plain Bamboo" — answered from the catalogue, not by asking

All 25 `<colour> Plain Bamboo` names now resolve to exactly one confirmed
candidate in the 210 block, `Bamboo / Scarf`:

```
  Black Plain Bamboo       1,564 rows → WGS-210003   Black Bamboo Scarf
  Espresso Plain Bamboo    1,476 rows → WGS-210010   Espresso Bamboo Scarf
  Marshamllow Plain Bamboo 1,298 rows → WLPOS-210016 Marshamllow Bamboo
  …25 of 25, 18,048 rows
```

The earlier ambiguity was entirely an artefact of the unmerged prefixes: with
`WGS-210003` and `WLPOS-210003` as separate items, every colour matched two.
No decision is required.

---

## 5. The two that were unresolved, and how they were settled

### The apparel line — 114 names, 1,554 rows — **settled, as you decided**

Every one of the 114 unresolved ledger names is clothing: leather balloon
pants, volume icon jackets, knit pullovers, contrast shirts, peplum jackets,
tweed coordinated tops — sized S, M, L, XL, S/M, M/L, L/XL. **Zero
exceptions.** The catalogue is scarves, innercaps, scarf sets, mitzah and
brooches, and the three SKU exports contain no apparel.

The line is **live, not historical**: first movement 1 Nov 2026, last 7 Dec
2026, 1,554 rows, 1,092 units on hand across WH-01/02/04/08. Kinds: Transfer
858, NEW ORDER 217, Receiving 183, Quality Check 161, Return 112, Cancelled
15, Defect 6. `CREATE_RETIRED` would therefore have hidden live stock from
every picker, which is why it was the wrong disposition and not merely an
unattractive one.

0073 adds an `Apparel` material and an `Unclassified` category, and a fourth
disposition `CREATE_UNSKUED` that creates an **active** item with `sku NULL`
and no `cat_item_skus` row — which 0057 already allows in as many words:
`sku` is "nullable because an item may exist before it has one". The original
names and every movement row are preserved; no SKU is invented. Assigning
real SKUs later is a catalogue edit, not a migration.

> One more apparel name appeared in the workbook during this work — "Black
> Elevated Casual Pants S/M", one row — which is not among the 114. The list
> is a snapshot of the ledger on the day it was read, and the final delta
> before the cutover is what catches the rest.

### The rolls transform — **built**

`transform.ts` now covers both tabs. From 896 rolls-ledger rows and 1,014
Workshop rows it writes **522 `wh_rolls`, 315 `wh_job_orders` and 159
`wh_roll_catalogue`**, linked to each other: all 307 job-order numbers the
fabric ledger names exist in `Workshop`, and all 307 roll codes agree.

Metres are charged carton-first and then FIFO — 347 draws come off a single
roll, 24 span several — and the register reconciles against the ledger **to
the centimetre for all 137 fabrics**.

---

## 5a. Three more defects this work found

### The ledger writes its dates month-first, and we were reading them day-first

`parseSheetDate` tries `dd/LL/yyyy` first, so `12/1/2026` was read as 12
January. Measured against the ledger's own cells rather than assumed:

```
  Scarves Inventory   18,631 rows can ONLY be month-first
                           0 rows can only be day-first
                       8,660 ambiguous
```

Those 8,660 were being filed up to eleven months from where they belong, and
**no balance total would ever have shown it** — a movement in the wrong month
still sums into the same balance. `dateOrderOf` now measures each tab and
`isoDay` reads its cells accordingly. The dash spellings the workbook
actually uses — `3-Jan-2026`, `23-December-2025`, `15-Oct-26` — were read by
nothing at all, which is why every Workshop job-order date came out null.

### 495 movements had nowhere to land

The ledger files stock into bins called `B`, `C`, `Sewing`,
`Hold for Revision` and `Photoshots` at six warehouses, and `Used` at WH-05.
0052 seeded those names only where the **application** offers them, so 495
real movements failed their foreign key and were reported as
`UNKNOWN_LOCATION`. 0077 seeds every (warehouse, location) pair the ledger
names, **retired**, so the rows land without any of them appearing in a
dropdown.

### The warehouse scope defaulted to five warehouses

Passing `--warehouses=WH-01..WH-05` explicitly imported 48,548 movements and
reported 5,806 as out of scope. The tool's documented default is every
warehouse, and `wh_warehouses` seeds WH-06…WH-09, BAZZAR and GLOBAL retired
*precisely so the backfill can land every row*. Run as documented it imports
**55,939**.

---

## 5b. QC — investigated, and there is no history to migrate

The reconciliation was blocked on QC, and the conclusion is that there is
nothing to reconcile. In full in
[COVERAGE_MATRIX.md](COVERAGE_MATRIX.md) §3; in short:

1. A QC batch is opened by a transfer into WH-05 and lives entirely in the
   app-created `QC Batches` tab, which the real book has never had.
2. In the real book WH-05 is an ordinary store — its locations are blank,
   `B`, `Sewing`, `C` and `Used`, not `Worood Quality` / `Workshop Quality`.
3. **No `Q.C` or `W.Q` serial appears anywhere in the 56,581 ledger rows.**
4. `Patch Temp.` and `Quality Temp.` hold nothing but zeros.

What is not missing is the stock: 2,236 rows carry `Tr. Kind = Quality Check`
and import as ordinary movements. Only the inspection paperwork is absent,
and it was never written anywhere but the application's own tab. The QC
tables start empty and every QC workflow works from there.

## 6. Two defects the corrected rehearsal found

**One bad row was costing 499 good ones.** Row 15947 of `Scarves Inventory`
carries `Stock Out = -6` — somebody wrote a minus to mean a transfer going the
other way. `wh_movements_qty_sign` rejects it, the rejection aborted the whole
500-row transaction, and the log blamed `batch at row 15096`, which was fine.
48,049 of 48,549 movements landed and the summary read "batches failed 500" as
though 500 rows were bad.

Both halves are fixed. A negative quantity is now `NEGATIVE_QUANTITY` in the
Pre-Backfill Report, caught before any write; and a failed batch is retried
row by row, so a failure costs one row and the log names the row that actually
failed. All 48,548 now land.

**`INCOMPLETE` meant nothing.** Every run against the real workbook was marked
INCOMPLETE because of the 17 application tabs, which trained the operator to
ignore the one word meant to stop a backfill. Those tabs are now `optional`:
reported as absent, not counted against completeness. A run against the real
book is `DONE`.

---

## 7. Where the cost data actually is

The costing service reads a key/value tab called `Rolls Settings` which the
application creates for itself. **The real workbook has never had it**, and
the first conclusion drawn from that — "there are no historical costs" — was
wrong. It was an answer about the tab the application knows about, not about
the workbook.

### The real workbook: per-item cost, in three unread columns

`Creating New Item` carries three columns the application has never read:

| column | what |
|---|---|
| M | Weight |
| N | **Products Cost** |
| O | **Shipping Cost** |

Measured on the staged rows: **73 items carry a product cost**, 34 of those a
shipping cost and a weight.

| group | items | product cost | shipping |
|---|---|---|---|
| Plain Cotton | 23 | 144.215 | 650 |
| Printed Cotton | 11 | 269.9 | 650 |
| RTW | 31 | 55.6 – 100, per item | — |
| Innercap `--` | 4 | 94.7 | — |
| Pins Magnetic | 3 | 32 | — |

Migration **0079** adds `cat_items.sheet_weight`, `sheet_product_cost` and
`sheet_shipping_cost`, and `map-sheet-items.ts` fills them from those cells.
They are migration attributes, like `sheet_color` and `legacy_item_code`
beside them: what the Sheet typed, not a costing model.

**Null means the cell was blank. It never means zero.** The 269 items with no
cost cell are 269 items whose cost the Sheet never recorded, and no number is
invented for them. At the rehearsal 58 of the 73 were written; the other 15
are rows the mapper will not confirm a match for, and their costs stay in the
review CSV and in staging rather than being charged to a guessed item.

### The test workbook: the overhead model, entered by Finance

The Test workbook's `Rolls Settings` tab is not empty and not defaults-only.
Nine values, every one stamped `finance@worood.co` / 2026-11-04 13:56:03:

```
rent 75000   utilities 7500   fabric 168
p_ap 2000    p_a 2000         p_b 0   p_c 0
sal_2026-10 500000            ind_2026-10 1000000
```

This settles something that read like a problem. `0052` seeds `wh_costs` with
rent 75000, utilities 7500, fabric 168, and `costing.service.ts` carries the
same three as `COST_DEFAULTS` — which looked like invented defaults nobody
could source. **They are exactly the figures Finance entered.** 0079 records
that provenance in a `COMMENT ON TABLE` so the next person to ask does not
have to open a workbook to find out.

The four keys the seed does not cover — `p_ap`, `p_a`, `sal_2026-10`,
`ind_2026-10` — are **deliberately not copied**. They are configuration a
person enters, in a workbook that is not the source of truth. Finance enters
them once in the application after cutover, the same way they were entered
the first time. Nothing is lost by waiting: the real workbook never had them
either, so the costing screen answers exactly as it answers today, before and
after.

---

## 8. Every ledger row, accounted for

The ledger tab holds **56,582 rows below its header that carry anything at
all**. 56,434 become movements and 148 do not. This is the whole of the
difference, and every one of the 148 reaches the reconciliation gate with a
recorded disposition.

The 148 are refused at two different places, and the distinction is worth
keeping because the two leave different evidence:

| | rows | refused at | disposition | why |
|---|---|---|---|---|
| imported | 56,434 | — | — | — |
| `NO_PROBE_VALUE` | 1 | **extraction** | STRUCTURAL_ROW | content, but nothing in the date column that identifies a movement. Never staged, so it has no `wh_import_rows` row — it exists only as its quarantine entry. The only decision keyed to a row number, and the only one carrying an `expect` block, which refuses it if the row is no longer that record — see PRODUCTION_CUTOVER.md |
| `NO_ITEM_NAME` | 93 | the ledger import | DISCARD_SHEET_ARTEFACT | the pre-filled block at the foot of the sheet |
| `NO_WAREHOUSE` | 53 | the ledger import | EXCLUDE | names an item but no place; the sheet's own Balance reads 0 on all 53 |
| `ITEM_EXCLUDED` | 1 | the ledger import | EXCLUDE | `Worood Gift Package Bag`, packaging, excluded at the item |
| **total** | **56,582** | | | |

**Staging holds 56,581 of those**, which is the number `wh_import_rows`
reports and the one quoted elsewhere in this document. The 147 the ledger
skips are 56,581 − 56,434. The extra one is the row extraction would not
stage, and leaving it out of the arithmetic is how a row goes missing without
anybody noticing: it is counted here instead.

Rows below the header carrying nothing at all are not in either figure. The
tab's last used row is 57,090, so 508 positions below the header are blank —
the grid keeping space, not data withheld.

**A coincidence worth naming, because it will otherwise be read as
agreement.** `delta.ts` also prints **56,582** for this tab. That is a
different 56,582: staged rows *including the header row*, which the delta
compares like any other row. 56,581 data + 1 header. The two numbers match by
accident — 1 header on one side, 1 extraction refusal on the other — and
nobody should take one as confirming the other.

### Where "56,509" came from

An earlier draft of this document recorded 56,509 rows. That figure is from an
extract taken before 2026-12-06; the workbook is live and the warehouse kept
working. Two independent extracts since both read 56,581. Nothing was lost
between them — the sheet grew. The number has been corrected throughout.

### The 93 with no item name

Identical in every column across all 93. Date holds the same dragged
`12/6/2026`; Balance, TOTAL IN and TOTAL OUT hold 0; Month holds 12 and Week
50, both formulas off that date; and the Group column holds the literal
`#N/A (Did not find value '' in VLOOKUP evaluation.)` — the sheet stating that
it was asked to look up an empty name. Item, quantities, warehouse, location,
kind, order references, patch number, entered-by and notes are empty on every
one. Rows waiting to be typed into, not movements.

### The 53 with no warehouse

A movement posts against (item, warehouse, location). There is no place here,
so importing one would mean inventing the warehouse it happened in.

The evidence that excluding them is *right* and not merely necessary is the
sheet's own arithmetic: **the Balance column reads 0 on all 53.** 44 carry no
quantity at all (26 Cancelled, 3 Return, 2 Shortage & Over, 1 Receiving, 12
with no kind). The 9 that do are three complete net-zero pairs typed on one
date for one item with neither leg's warehouse filled in —

| rows | item | |
|---|---|---|
| 21866 / 21867 | Rosee Pastel Square Silk | 1 out, 1 in |
| 21868 / 21869 | Leopardess Printed Cotton | 3 out, 3 in |
| 50972 / 50973 | Frappe Innercap Bamboo | 147 out, 147 in, Transfer, by Moataz |

— plus three Cancelled single rows of 1 unit (3256, 3258 Althea Printed
Cotton; 6377 Oriana Printed Cotton), each scoring 0.

Verified independently against the workbook's own ` Warehouses Summury`, which
is `SUMIF` over this same ledger: **2,692 of 2,700 item-by-warehouse figures
agree exactly**, and not one of those five items is among the 8 that differ.
The 8 are all the Innercap merge, where our single item equals the sum of the
sheet's two rows. **No valid historical movement is lost.**

> **Decided by WoRood, 2026-12-07 — EXCLUDE, confirmed.** The 147-unit
> Transfer pair at rows 50972/50973 is the largest quantity in this group and
> was the one item in all 862 quarantined rows put to the business rather than
> settled from the data. It could have been imported as a pair under
> `IMPORT_AS` if the two warehouses were known. **They are not known, and
> WoRood confirmed the exclusion rather than supply them**, on the explicit
> instruction not to invent warehouse assignments.
>
> What that gives up is the record that the transfer happened and which two
> places it moved between. What it does not give up is any stock figure: the
> pair nets to zero and the sheet's own Balance column reads 0 on both legs.
> Both rows keep their cells in `wh_import_quarantine` in full, so if the two
> warehouses are ever established the movement is recoverable from the
> evidence. **An exclusion here is a decision not to guess, not a deletion.**
>
> No quarantine question remains open.

### How they reach the gate

`backfill-ledger.ts` parks every row it skips at the moment it skips it. That
is the only place that cannot drift from what was actually imported — a skip
reported in a console summary is not an accounting of it, and the gate counts
`wh_import_quarantine`, not console output.

A defect found doing this and worth recording: `transform.ts` used to clear
*every* quarantine row of the run except two reasons. It ran after the ledger
and deleted all 147 on its way past, so the gate read "0 undecided" because
the rows it would have counted no longer existed. The reset is now scoped to
the tabs the transform itself parks against, and
`warehouse-transform.test.ts` asserts it.
