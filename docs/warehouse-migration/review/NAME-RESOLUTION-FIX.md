# Warehouse backfill — name resolution fix and recovery plan

Branch `fix/warehouse-name-resolution`, off `worood-hub` at `4879178`.
Nothing here has been deployed. Production is untouched.

---

## 1. A correction to the earlier mapping report

My previous message proposed 177 name mappings in three buckets — 89 approved,
77 proposed, 11 unresolved — built by matching the sheet's names against the
SKU export files with string rules written for that purpose.

**That proposal is withdrawn**, and its file
(`review/proposed-name-decisions.json`) has been deleted rather than committed.

It was wrong in the way that matters: it treated a question as open that the
database had already answered. Every one of those 177 names **already has a
decision recorded in production**, made by the project's own resolver
(`item-name-mapping.ts`) during the production run on 7 December, and every one
of those decisions points at a live catalogue item. The eleven names I reported
as "no catalogue item found" all have one. So do the three Mitzah names, and
`Star Fall Printed Cotton`, and `Ishibilliah Printed Cotton`.

I did not find this earlier because I looked at `wh_item_name_map` — which is
empty, which *is* the bug — and did not then look in `wh_item_name_map_dev`,
where Defect A had sent the decisions. Reconstructing the mappings with my own
string rules was the wrong instinct; the right move was to read what the
resolver had already written.

**Consequence: no new business decision is required to finish the backfill.**
The three equivalences you approved are already embodied in the existing
decisions. The code fixes are sufficient on their own.

---

## 2. What the fixes do

### Defect A — the decision table was hardcoded

`item-name-mapping.ts` wrote every decision to `wh_item_name_map_dev`, even on
a production run, while `backfill-ledger.ts` reads `wh_item_name_map` on
production. Nothing in the codebase ever wrote the real table.

The fix makes the tool pick the table the same way the ledger already does —
from `run.source` — and print which run, which source and which table it is
using before it writes anything. If no extract run exists it now refuses rather
than guessing, because without a run there is no way to tell a rehearsal from a
production run.

`backfill.ts` also now passes `--run=` to the `names` and `names-again` steps,
as it already did to `ledger`. Without it those steps fall back to the newest
run in the database — correct on production today only because there is exactly
one, which is the same kind of accident that hid Defect A.

### Defect B — `CREATE_UNSKUED` was not resolved

Migration `0073` added a fourth disposition, `CREATE_UNSKUED`, for items that
exist but have no SKU. `create-historical-items.ts` and `item-name-mapping.ts`
were both updated for it; `backfill-ledger.ts` was missed. Its join matched
only `CREATE_RETIRED`, so every `CREATE_UNSKUED` name reported *"decided
CREATE_UNSKUED but has no item"* and its rows were filed as `ITEM_EXCLUDED` —
while the item it named was sitting in `cat_items` the whole time.

The fix names both dispositions in the join. Both are carried out by the same
step and both write the ledger name onto the new item as `legacy_item_name`,
which is the only handle a `CREATE_UNSKUED` item can have, so both resolve the
same way.

### Defect C — the quarantine could only grow

`backfill-ledger.ts` parked skipped rows with an insert guarded by
`NOT EXISTS`: idempotent, so a re-run could not stack duplicates, but it could
never take a row away either. That is harmless only while a re-run skips the
same rows as the run before it. The moment a re-run resolves something the
previous one could not — which is exactly what fixing A and B does — the old
quarantine record stays behind describing a row that is now in `wh_movements`.
56,061 such records would have survived the recovery, and the reconciliation
gate counts quarantine, so it would have blocked on rows that no longer had
anything wrong with them.

The step now rebuilds its own records for the rows it evaluated. The delete is
bounded four ways, and each bound is load-bearing:

| Bound | Why |
|---|---|
| `run_id` | another run's findings are not this run's to discard |
| `tab` | a tab this invocation did not select is not its business |
| `source_row` | only rows it evaluated — `--warehouses` can narrow the set |
| `reason` | only the twelve reasons this step emits, so the extractor's and the transform's records on the same source row survive |

`wh_quarantine_decisions` is keyed by `(tab, source_row, reason)` and holds no
foreign key into `wh_import_quarantine`, so a decision already taken — the
`NO_WAREHOUSE` rule covering the 147-unit Innercap transfer among them —
cannot be orphaned. The record comes back under the same reason carrying the
same cells, and `wh_quarantine_status` still joins it to its disposition.

Delete and insert run in one transaction, so a failure leaves the previous
state rather than a half-rebuilt one, and the operation is safe to retry:
running it again recomputes the same answer from the same rows.

### Why the rehearsal passed and production did not

The rehearsal ran with `source != 'production'`, so the ledger read
`wh_item_name_map_dev` — the table `item-name-mapping.ts` had just populated.
The two halves agreed by accident. The production resolver path was never
exercised before 7 December.

---

## 3. What the fixes release — the evidence

Read-only `SELECT`s against production, run 7 December. Full per-name detail in
[`name-resolution-coverage.json`](name-resolution-coverage.json) (292 entries).

| Quarantined as | Names | Rows | Existing decision | Points at a live item | Released by |
|---|---:|---:|---|---|---|
| `ITEM_NAME_UNRESOLVED` | 177 | 54,501 | `MATCH` in `wh_item_name_map_dev` | 177 of 177 | Defect A |
| `ITEM_EXCLUDED` | 114 | 1,560 | `CREATE_UNSKUED` | 114 of 114 | Defect B |
| `ITEM_EXCLUDED` | 1 | 1 | `EXCLUDE` | — by design | nothing; stays out |

Coverage is complete: matched under the resolver's own normalisation
(lowercase, collapse internal whitespace), **zero** of the 177 names fall
outside the recorded decisions. The sixteen names that look unmatched on a
naive comparison — `Lunara  Printed Cotton` and friends — carry a double space
in the sheet and resolve correctly through `norm()`, which both sides of the
resolver already apply.

### The decisions agree with the equivalences you approved

| Your rule | Names | Rows | Example |
|---|---:|---:|---|
| Printed Cotton = Modal Scarf | 60 | 33,425 | `Velora Printed Cotton` → `Velora Modal Scarf` (WGS-100050) |
| Innercap Bamboo = Bamboo Inner Cap | 20 | 6,616 | `Black  Innercap Bamboo` → `Black Bamboo Inner Cap` (WGS-220003) |
| Plain Bamboo = Bamboo Scarf | 19 | 6,424 | `Black  Plain Bamboo` → `Black Bamboo Scarf` (WGS-210003) |
| Plain Cotton = Modal Scarf | 21 | 502 | `Mulberry  Plain Cotton` → `Mulberry Modal Scarf` (WGS-110014) |
| Silk / Square Silk / Mitzah / WLPOS channel names | 57 | 7,534 | `Divine Noire rectangle Silk` → `Divine Noire Silk Scarf` (WGS-310006) |

The last group is the one worth a glance. 36 of those 57 are the silk families
(`… rectangle Silk` → `… Silk Scarf`, `… Square Silk` → `… Square Silk Scarf`,
`… Mitzah Silk` → `… Silk Mitzah`); 19 are WLPOS-channel items whose catalogue
names carry the channel's own wording (`Marshamllow Plain Bamboo` →
`Marshamllow Bamboo`, WLPOS-210016, and `New Chocolate Plain Cotton` →
`New Chocolate Cotton modal- THE LUCKY FIND`, WLPOS-110015). These resolve to
live WLPOS catalogue rows, not to the WGS ones, because that is how the
catalogue itself is structured. Nothing is being merged here.

### 292 and 291 count different things

These two numbers are not a discrepancy of one; they are two populations that
happen to land one apart. The arithmetic, from production:

```
coverage JSON  292 = 177 + 114 + 1
                     177  raw distinct sheet names quarantined ITEM_NAME_UNRESOLVED
                     114  names quarantined ITEM_EXCLUDED under CREATE_UNSKUED
                       1  name quarantined ITEM_EXCLUDED under EXCLUDE

decision table 291 = 168 + 114 + 9
                     168  distinct *normalised* keys for those same 177 names
                     114  the CREATE_UNSKUED names, which also carry a MATCH
                       9  names that imported already — the 426 movements
```

Three distinctions account for the difference:

- **Raw name versus normalised key.** The coverage file lists one entry per
  distinct sheet string, because that is what a reviewer reads. The decision
  table is keyed on `legacy_name`, and the resolver looks names up through
  `norm()` — lowercase, internal whitespace collapsed. The 177 raw names
  collapse to 168 keys: nine are double-space twins of a name already in the
  list, such as `Lunara  Printed Cotton` beside `Lunara Printed Cotton`. Both
  resolve to the same item; neither is lost.
- **The one EXCLUDE name** is in `wh_ledger_name_decisions`, not in the map,
  so it is in the coverage file and not in the 291.
- **The nine already-imported names** are in the map but were never
  quarantined, so they are in the 291 and not in the coverage file.

`177 − 168 = 9`, and `1 − 9 = −8`, so `292 − 291 = 1`. It is a counting
distinction, verified against production, not a real mismatch.

### The exact gate for step 5

After the re-run, `wh_item_name_map` must hold **291 rows identical to
`wh_item_name_map_dev` on `(legacy_name, decision, item_id)`**:

```sql
-- both must return 0
SELECT count(*) FROM (
  SELECT legacy_name, decision, item_id FROM wh_item_name_map
  EXCEPT SELECT legacy_name, decision, item_id FROM wh_item_name_map_dev) a;
SELECT count(*) FROM (
  SELECT legacy_name, decision, item_id FROM wh_item_name_map_dev
  EXCEPT SELECT legacy_name, decision, item_id FROM wh_item_name_map) b;

-- must return 291 | 291
SELECT (SELECT count(*) FROM wh_item_name_map)     AS real_table,
       (SELECT count(*) FROM wh_item_name_map_dev) AS dev_table;
```

One caveat that changes step 4. The 291 in `_dev` is the result of **both**
mapping passes — `names` ran before the Items tab contributed its aliases and
`names-again` after. Those catalogue steps have already run on production and
their state persists, so a single `--only=names` now should derive the whole
set; but to match the documented sequence rather than rely on that, step 4
runs `--only=names` and then `--only=names-again`. The second is a no-op if
the first was complete, and the gate above is what proves it either way.

### No conflicting decisions

123 names carry a decision in both `wh_item_name_map_dev` and
`wh_ledger_name_decisions`. All 123 point at **the same catalogue item**, so
the ledger's precedence rule cannot change an outcome. No `EXCLUDE` decision is
shadowed by a `MATCH`. No decision in the map names an item that is merged or
excluded. No decision names a ledger name that does not appear in the sheet.

---

## 4. The 147-unit Innercap transfer

Rows 50972 / 50973, `Frappe Innercap Bamboo`, 147 out and 147 in, Transfer,
entered by Moataz, warehouse blank on both legs.

Today they sit in quarantine as `ITEM_NAME_UNRESOLVED`, with all cells
preserved and zero movements imported. **After the fix they will stop being
unresolved** — `Frappe Innercap Bamboo` is decided `MATCH` — and will instead
fall out at the warehouse check as `NO_WAREHOUSE`.

### Where the approved disposition lives, and why it was rewritten

`wh_quarantine_decisions` holds **zero rows** on production. The approved
disposition is not in the database; it is in
`review/quarantine-decisions.real-workbook.json`, applied by
`quarantine-decisions.ts` at the backfill's `quarantine` step.

Until 7 December it took **rule form** — tab `Scarves Inventory`, reason
`NO_WAREHOUSE`, disposition `EXCLUDE`, **no `sourceRow`** — with rows 50972
and 50973 named only inside its rationale prose. That rule reads like one
line and means **53 rows**, of which only two were ever approved. The scope
gap was real and it has been closed.

The file now carries **53 row-level decisions** in place of that rule — the
same 53 rows the rule would have reached today, but each one named:

| | Rows | What is pinned |
|---|---:|---|
| Carry no quantity in either direction | 44 | `8` and `9` both empty |
| Carry a quantity, approved 7 December | 7 | the quantity, on the column that has it |
| The 147-unit transfer | 2 | `147` on the leg that has it |

The seven approved on 7 December are 3256, 3258 (`Althea Printed Cotton`,
1 out each, `Cancelled`), 6377 (`Oriana Printed Cotton`, 1 out, `Cancelled`),
21866 / 21867 (`Rosee Pastel Square Silk`, 1 out and 1 in) and 21868 / 21869
(`Leopardess Printed Cotton`, 3 out and 3 in). Each carries its own rationale
saying what it is and why it was excluded; the three `Cancelled` singles say
plainly that they are not a net-zero pair, rather than borrowing the pairs'
reasoning.

Each names its `sourceRow` and carries the `expect` block that
`quarantine-decisions.ts` requires whenever a row number is given, pinning
date, item, both quantity columns, the empty warehouse, the kind and the
clerk. The quantity columns are pinned deliberately: a row that later
acquires a quantity is no longer the row the decision was made about, and the
decision refuses rather than excluding it.

All 53 rows are now decided, so the scope question is closed. Keeping the
decisions row-level still buys something after that: a 54th blank-warehouse
row appearing in a later extract arrives **undecided** and shows up in the
gate, instead of being swept silently into an approval given for a different
set of rows.

### Why the ordering is load-bearing

`NO_WAREHOUSE` is precisely the reason the corrected resolver gives these
rows — but today they are `ITEM_NAME_UNRESOLVED`. A decision naming a row
that is not in quarantine under its reason is a hard failure in
`quarantine-decisions.ts` that aborts the entire file in one transaction,
recording nothing at all. That is why `wh_quarantine_decisions` is empty, and
it is a second, independent reason the backfill was right to stop where it
did.

So the sequence matters and is not interchangeable: the ledger step must
reach `NO_WAREHOUSE` and rebuild the quarantine **before** the `quarantine`
step applies the file. `backfill.ts` already orders them that way.

Worth stating plainly: the command's exit code is the state of the gate, not
whether it recorded. It reports after applying and exits `1` while anything
is open. With all 53 decided, a clean run of the `quarantine` step over this
scope exits `0` — and it does so because every row was named, not because a
rule covered the reason.

### Demonstrated, not asserted

**Section E** runs the sequence in an isolated database on production's own
row numbers, with the real `quarantine-decisions.ts` and decisions in the
real row-level form, including one quantity-bearing row. Both transfer legs
move to `NO_WAREHOUSE`; no rule is expanded over the reason;
`wh_quarantine_status` reads `EXCLUDE` rather than null for the legs, for the
zero-quantity row and for the quantity-bearing one; **no row of the run is
left undecided, and the command exits 0**; no movement is created for any of
them; the legs keep their 147 units with the rationale beside them. A structural row with its own `expect` check, mirroring the file's
`NO_PROBE_VALUE / 56381` entry, proves the ledger's rebuild leaves another
step's record — and the decision resting on it — intact. Finally a quantity
is written into an already-decided row and the decision is re-applied: the
tool refuses with `CONTENT CHANGED`, names the column, and records nothing.

**Section F** is a contract test over the committed decision file itself: no
blanket `NO_WAREHOUSE` rule exists, 53 rows are excluded by name and none
twice, all are `EXCLUDE`, each pins the record it was made about with the
warehouse column empty, 44 assert both quantity columns empty, the other 9
are listed row by row with the cells they pin, the two transfer legs still
carry their 147 units, each of the seven later-approved rows has a decision
of its own with a rationale in its own words, and the six unrelated entries
that were in the file before are still there, unchanged.

### The whole file, against a full rehearsal of the real workbook

Sections E and F run on a fixture. The file was also applied, unchanged, to a
local rehearsal database holding the complete corrected backfill of the real
workbook — 56,434 movements imported, 862 rows quarantined — with
`wh_quarantine_decisions` emptied first so the file had to carry the whole
weight:

```
  rule: Workshop / WORKSHOP_UNUSED_SERIAL -> 699 rows (317..1015)
  rule: Rolls Inventory / ROLL_SPLIT_BETWEEN_JOB_ORDERS -> 11 rows (56..438)
  rule: Rolls Inventory / ROLL_DRAW_NOT_IN_STOCK -> 4 rows (68..282)
  rule: Scarves Inventory / NO_ITEM_NAME -> 93 rows (56509..56601)
  rule: Scarves Inventory / ITEM_EXCLUDED -> 1 rows (157..157)
  Recorded 862 decisions.

  tab                reason            total  undecided  deferred  settled
  Scarves Inventory  NO_WAREHOUSE         53          0         0       53
  ...
  862 quarantined rows, 862 settled, 0 outstanding.
```

No rule is listed for `NO_WAREHOUSE`: those 53 arrive one row at a time. All
53 read `EXCLUDE` through `wh_quarantine_status`, **nothing is outstanding**,
and the command exits 0. The 53 rows are 1496, 1540, 1611, 1761–1763, 2309,
3256, 3258, 3290, 6377, 7051–7058, 7065, 7066, 7091, 7092, 7191–7193, 15674,
17821, 17822, 21866–21869, 27266, 27664, 27665, 28164, 28674, 30504, 30505,
31103, 35704, 35705, 36092, 38074, 40770, 43441, 48801, 50972, 50973, 51561,
52452 and 53652 — the same 53 the file names, no more and no fewer. Zero
movements exist for any of them, and the only other `EXCLUDE` in the run is
the single pre-existing `ITEM_EXCLUDED` row.

This was a local database. Production was not touched.

So the exclusion is preserved and scoped to what was approved, the audit
record is recoverable from the file that holds it, and every row's cells stay
in `wh_import_quarantine` exactly as they are now.

---

## 4b. The six `Rolls Inventory` rows of 7 December

The production extract ran at 15:50Z on 7 December and picked up six rows at
the foot of `Rolls Inventory` that the 14:16Z rehearsal did not have. They
are the only rows on that tab with a blank `Tr. Kind`, in 896 rows of
history.

| Rows | What they are | Decision |
|---|---|---|
| 901-905 | A date and nothing else | `STRUCTURAL_ROW`, one per row |
| 900 | Names a real roll, carries no transaction | `STRUCTURAL_ROW`, as an abandoned entry |

**Rows 901-905.** Every column a person fills is empty; the only other cells
carrying anything are computed — Balance 0, TOTAL IN 0, TOTAL OUT 0, Month
12, Week 50. They were staged because `tabs-to-extract` gives this tab probe
column 0, the date, and `classify()` calls a row data the moment the probe is
filled. Row 899, which has no date either, was classed blank and skipped, and
it is the only gap in rows 3 to 905.

**Row 900** names `Espresso Plain Bamboo Roll` — code `82AC10`, 801 metres on
hand across cartons 61, 62, 64 and 65 — and carries no transaction. The kind
cannot be established from the workbook:

- a `New Job Order` is affirmatively unsupported: all 374 issue rows name a
  WS serial, the newest job order anywhere in `Workshop` is WS0439 dated
  2-Dec-2026, and none exists for `82AC10` after WS0261 on 24-Jun-2026;
- a `Receiving` is unsupported too: all 522 receipts carry a carton number
  and metres in, and this row has neither;
- `Rolls Summury` row 53 still reads 801, exactly 1,807 received minus 1,006
  issued, so the workbook's own summary gives the row no weight;
- `7-December-2026` appears nowhere else in the workbook.

It was therefore parked `DEFER` first — which deliberately does **not** close
the reconciliation gate — rather than guessing between a receipt and an issue
and inventing a fabric movement. On 7 December, with the evidence above laid
out, it was judged an **abandoned entry** and settled `STRUCTURAL_ROW`: the
row is recorded as what it is rather than as a movement nobody can evidence.

No stock is invented by that. The row is parked before both transform
branches, columns E and F hold no quantity, and the rolls transform writes
neither `wh_movements` nor `wh_balances` — there is no figure anywhere that
this decision changes. Its cells stay in `wh_import_quarantine` in full, and
because the `expect` block pins the kind and both metre columns, anybody who
comes back and completes the row takes the decision off it: the tool refuses
with `CONTENT CHANGED` and the row returns for a fresh look.

The `expect` blocks pin the item name, carton, both metre columns and the
kind. They do **not** pin the date: on these rows it may be computed rather
than typed, and pinning a value the sheet can change on its own would make
the decision refuse for the wrong reason.

### A second defect the six rows exposed

`reconcile.ts` counts, per domain table, `staged = loaded + quarantined`. For
`wh_rolls` the staged side is filtered to `cells->>8 = 'Receiving'` — only a
receipt was ever going to become a roll — while the parked side counted every
quarantined row on the tab. A row with no `Tr. Kind` is in neither the staged
set nor the domain, so counting it as parked made the equation short by
exactly the number of such rows:

```
[FAIL   ] Row accounting
            Rolls Inventory -> wh_rolls: 522 staged, 522 loaded, 5 quarantined — -5 unaccounted
```

That reads as five lost rolls and is nothing of the kind. The workbook had
never had a nameless row before, so `ROLL_ROW_NO_NAME` had never fired and
the arithmetic had never been wrong. The parked count now applies the same
filter as the staged count, and a `Receiving` row that really does go missing
is still caught — both are asserted in `warehouse-reconcile`.

### The rehearsal

The whole sequence was run against a restore of the 20:55Z production backup
— the same staged run `99c46ff8…`, `source = production`, the corrected code
and the approved decisions file:

| | |
|---|---|
| names / names-again | 291 MATCH decisions; the step-5 gate reads 0, 0, 291 \| 291, 0 disagreeing targets |
| ledger | 56,008 attempted, **0 that would not insert**, 56,434 movements, 2,301 balance rows |
| | the rebuild cleared the 56,062 stale records: quarantine went 56,876 → 868 |
| transform | 315 job orders, 159 catalogue rows, 522 rolls |
| serials | every counter already ahead; nothing changed |
| quarantine | 868 decisions recorded, **868 settled, 0 outstanding** |
| reconcile | **all 10 checks PASS** |

Including the cutover check: 56,434 movements, net 40,473, the projection
agreeing with the ledger at every place and every movement matching the
quantities in the cell it was read from; 138 fabrics to the centimetre;
1,536 staged rows across 11 tabs all accounted for.

The rehearsal was run twice, the second time from `--from=ledger` over a
database that had already been through it, to prove a resume changes
nothing.

---

## 5. Testing

New suite `apps/api/test/warehouse-name-resolution.test.ts`, which documents
both defects in its header and stages its own fixture.

- **A.** The decision table follows the run. A `test` run names
  `wh_item_name_map_dev`; a `production` run names `wh_item_name_map`.
- **B.** `CREATE_UNSKUED` resolves. A decision naming an item that has no SKU
  imports its rows; `CREATE_RETIRED` still does; a blank-warehouse Transfer
  pair does not; nothing lands in `ITEM_EXCLUDED`.
- **C.** The blank-warehouse pair quarantines as `NO_WAREHOUSE` with its
  evidence cells intact, a second run imports nothing further, and every
  rebuilt balance equals its ledger.
- **D.** A row quarantined as unresolved, then decided, then re-run: it
  imports and its stale record is gone, while the row that genuinely cannot
  import stays quarantined with its cells. Another run's records, another
  tab's records and another step's reason on the same source row all survive.
  An `EXCLUDE` disposition already recorded still reaches its row through
  `wh_quarantine_status`. A third pass changes nothing and duplicates nothing.
- **E.** The approved exclusions end to end, through the real
  `quarantine-decisions.ts` in row-level form — see §4.
- **F.** The committed decision file says what was approved and no more —
  see §4.

Every defect is provably caught, not merely covered:

| Reverted | Failures | What they say |
|---|---:|---|
| Defect A | 2 | a production run names `wh_item_name_map_dev` |
| Defect B | 5 | `ITEM_EXCLUDED`, net 3 instead of 8; `CREATE_RETIRED` still fine |
| Defect C, back to top-up | 2 | the stale record survives; the gate sees an extra undecided row |
| Defect C, delete too broad | 3 | the other tab, the other step's reason and the approved disposition are all destroyed |

The last row is the one worth noting: a rebuild that simply cleared the tab
would pass every other assertion in the file.

Full warehouse suite on a freshly migrated database: **30 suites, 1,802
assertions, 0 failed** (the new suite contributes 61).
`tsc --noEmit` and `npm run build` both exit 0.

---

## 6. Current production state

Verified read-only, 7 December.

| | |
|---|---|
| Release | `20261207T152851Z-4879178` |
| Services | `worood-hub-api` active, `worood-hub-worker` active |
| `WAREHOUSE_READS` / `WAREHOUSE_WRITES` / `WAREHOUSE_READ_COMPARE` | absent from `/etc/worood-hub/api.env` — all three disabled |
| `/etc/worood-hub/api.env` | `root:worood 0640`, as `ec2-bootstrap.sh` intends |
| `wh_movements` | 426, 9 distinct items, one transaction at 16:01:00Z |
| `wh_balances` | 50 |
| `wh_import_rows` | 59,237 |
| `wh_import_quarantine` | 56,876 |
| `wh_item_name_map` | 0 |
| `wh_quarantine_decisions` | 0 |
| Import run | `99c46ff8-b920-468a-8018-c67dfa9aaf78` |
| Latest verified backup | `s3://worood-hub-backups/postgres/2026/12/07/worood_hub-20261207T155228Z.dump` (236 MB) |

The Real Google Sheet has not been written to, and nothing in this work reads
it again — the backfill reads staging, never the spreadsheet.

---

## 7. Recovery plan — for your approval, not yet executed

The 426 movements already committed stay valid. The unique index on
`(source_spreadsheet_id, source_tab, source_row)` makes a re-run **resume**:
already-imported rows are skipped as `ALREADY_IMPORTED`, not duplicated. This
is asserted by the new suite, not assumed.

| # | Step | Writes |
|---|---|---|
| 1 | Merge `fix/warehouse-name-resolution` into `worood-hub` | repo |
| 2 | Deploy — `deploy/release.sh`, migrations unchanged (79, none new) | server |
| 3 | Fresh verified backup, immediately before any data step | S3 |
| 4 | Re-run `--only=names`, then `--only=names-again`, with `--run=99c46ff8…` | `wh_item_name_map` |
| 5 | **Gate:** the row-for-row comparison above must return 0, 0 and 291 \| 291. Any difference, stop. | — |
| 6 | Re-run `--from=ledger` with the same run id — the quarantine rebuild happens inside it | `wh_movements`, `wh_balances`, `wh_import_quarantine` |
| 7 | Remaining steps: transform, serials, quarantine decisions, reconcile — in that order, because the 53 `NO_WAREHOUSE` decisions can only find their rows once step 6 has rebuilt the quarantine | `wh_quarantine_decisions` |
| 8 | Reconciliation gate — all 53 `NO_WAREHOUSE` rows are decided, so nothing in this scope holds it open | — |

Switches stay disabled throughout. Reads and writes continue through Google
Sheets. This plan does not touch application cutover.

There is no longer a manual quarantine step. Clearing the stale records is
part of the ledger step itself (Defect C above), scoped to the run, tab, rows
and reasons it owns, in the same transaction that writes the new ones. Nothing
is deleted by hand on production.

### Rollback

`worood_hub-20261207T155228Z.dump` restores the database to the state before
the first import attempt. `deploy/release.sh` keeps the previous release and
swaps the symlink back; the migration set is unchanged, so a code rollback
needs no database rollback.

---

## 8. What is not done

- Nothing is deployed. Nothing on production has been modified in this work —
  every query above was a read-only `SELECT`.
- The branch is pushed. It is not merged — that is yours.
- Every step of the recovery plan awaits your approval.
- The reconciliation gate has not been run against production. On a local
  rehearsal of the real workbook every quarantined row settles and nothing is
  outstanding (§4), but a rehearsal is not the gate: step 8 is.
