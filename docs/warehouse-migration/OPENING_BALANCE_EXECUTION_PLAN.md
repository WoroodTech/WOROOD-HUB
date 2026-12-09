# Production execution plan — opening balances

*Written for: whoever runs this against production, and whoever approves it.*

> **EXECUTED — 9 December 2026, 00:24–00:45 UTC.** This plan has been run
> against production. Release `20261209T002514Z-40eeec6`, migrations 0082–0085
> applied, opening position posted at **42,262 units across 823 places**,
> fabric **15,527.79 m**, December delta imported informational, and
> `reconcile.ts` **11 passed, 0 failed, 0 blocked — CLEAN**. Reads and writes
> are both on PostgreSQL. The record of what actually happened, including two
> things this plan did not anticipate, is in `WAREHOUSE_MIGRATION_PROGRESS.md`,
> "Step 33 — the deployment". Read this document as the plan that was approved,
> not as a description of the current system.

---

## 0. The one thing that makes this different from a normal deploy

`worood-hub-api.service` runs the migrator before the process starts:

```
ExecStartPre=/usr/bin/node /srv/worood-hub/current/api/db/migrate.js
```

So **deploying the code is a production data change**, and a migration that
fails does not merely fail — it stops the API from starting. Migration 0083
rewrites 56,434 rows and then builds a UNIQUE index over them. If that index
cannot be built, the service is down until somebody intervenes.

The plan therefore separates the two: **run the migrations by hand, verify,
and only then deploy.** By the time `ExecStartPre` runs, there will be
nothing left for it to do and it will be a no-op.

---

## 1. Pre-flight, read-only

Run against production before anything else. All four are `SELECT`s.

**a. The index 0083 will build must be buildable.**

```sql
SELECT count(*) AS movements,
       count(*) FILTER (WHERE k IS NULL) AS no_key,
       count(*) - count(DISTINCT (k, seq)) AS duplicates
  FROM (SELECT wh_scarves_content_key(r.cells) AS k,
               row_number() OVER (PARTITION BY m.source_spreadsheet_id,
                                               m.source_tab,
                                               wh_scarves_content_key(r.cells)
                                  ORDER BY m.source_row, m.id) AS seq
          FROM wh_movements m
          JOIN wh_import_rows r ON r.run_id = m.import_run_id
           AND r.tab = m.source_tab AND r.source_row = m.source_row
         WHERE m.source_tab = 'Scarves Inventory') t;
```

This needs the function, so run it after step 2a in a transaction that is
rolled back, or simply accept that 0083 itself will fail cleanly (it runs in
one transaction and rolls back). **Required: `no_key = 0`, `duplicates = 0`.**
Last measured read-only against production: 56,434 / 0 / 0.

**b. Nothing else is mid-flight.**

```sql
SELECT status, count(*) FROM wh_import_runs GROUP BY 1;
SELECT count(*) FROM wh_movements WHERE kind = 'Open Balance';  -- expect 134
```

**An earlier draft of this step said "expect 0", and that was wrong.**
`Open Balance` is one of the warehouse's own transaction kinds — `TX_TYPES`
has carried `OPENBAL` since before any of this — and the sheet holds 134 rows
the warehouse itself posted under it: `Scarves Inventory` rows 27700–30241,
14–21 October 2026, 106 items, **+3,226 units at the retired `Global`
warehouse**, imported by the 7–8 December ledger backfill. They are genuine
history. Step 4 must retire them with everything else; §4a says how, and why
the first attempt did not.

**c. The switches are still off.** On the server:

```bash
grep -E 'WAREHOUSE_(READS|WRITES|READ_COMPARE)' /etc/worood-hub/api.env
```

Expect nothing, or blank values. If any is set, **stop**: reads or writes are
already on PostgreSQL and this plan does not apply.

**d. Take a backup.** A full `pg_dump` of `worood_hub`, verified restorable,
retained until the cutover is signed off. Steps 3–5 are not reversible by a
later migration; the ledger is append-only and `wh_rebuild_balances()` cannot
restore a position it was never given.

---

## 2. The migrations

Run by hand, in a maintenance window, with the API still running on the old
release (it reads from Sheets, so it is unaffected by any of this).

```bash
cd /srv/worood-hub/current/api
node db/migrate.js
```

Expect `85 migration(s) applied` — 81 already there, four new.

| | what it does | data changed | risk |
|---|---|---|---|
| 0082 | `affects_balance` on `wh_movements`, trigger reads it, rebuild reads it, flag frozen against casual UPDATE | **none** — the column defaults to `true`, so every balance is exactly what it was | low. Column add with a non-volatile default does not rewrite the table |
| 0083 | content fingerprint, backfills it over 56,434 Scarves movements, replaces the row-number unique index with a content unique index and keeps the old rule for tabs with no fingerprint | 56,434 rows updated | **the one to watch.** Long-ish transaction; `CREATE UNIQUE INDEX` blocks writes to `wh_movements` while it builds. Fails cleanly if the pre-flight above would have failed |
| 0084 | `wh_roll_balances`, `affects_balance` generated on `wh_rolls`, `wh_roll_availability` view | 296 rolls rewritten (generated STORED column) | low |
| 0085 | `is_opening_position` on `wh_movements`, frozen by trigger outside the posting itself | **none** — the column defaults to `false`, and the opening position has not been posted yet | low. Column add with a non-volatile default does not rewrite the table |

Each migration file runs inside its own transaction and rolls back on error,
so a failure leaves no partial state.

**After 0082–0085, balances are unchanged.** `affects_balance` defaults to
`true` and `is_opening_position` to `false`; every movement still counts
exactly as it did. That is deliberate — the switch happens in step 4, in one
transaction, not as a side effect of a deploy.

### Verify

```sql
SELECT count(*) FROM wh_movements WHERE source_content_key IS NULL
  AND source_tab = 'Scarves Inventory';            -- expect 0
SELECT indexdef FROM pg_indexes
 WHERE indexname IN ('wh_movements_content_idx',
                     'wh_movements_source_row_unique_idx',
                     'wh_movements_source_row_idx');
SELECT COALESCE(SUM(qty), 0) FROM wh_balances;     -- expect the figure from before
SELECT count(*) FROM wh_movements WHERE is_opening_position;  -- expect 0
```

---

## 3. The catalogue

```bash
cd /srv/worood-hub/current/api
node -r tsx/cjs src/modules/warehouse/migration/import-catalogue.ts --run=<uuid>
```

Dry run first — it writes nothing without `--apply`. Measured against a
fresh extract of the Real workbook on 8 December 2026, 345 item rows:

* **301** matched by `Item Code`, nothing to do
* **37** created, filed under the category their sheet Group already uses —
  34 `RTW` under 700, 2 `Innercap --` under 220, and `141AL12` under 400
* **36 of those 37 without a SKU.** The thirty-seventh is `141AL12`, the one
  ruled exception, which takes the next number from the 400 counter
  (`WLS-400027` as the counter stands today). See §7.
* **5 skipped on purpose** — the packaging groups, verified to hold 0 units
  between them
* **2 of the 303 matched through a recorded alias** — `17AD10` and `57AD10`,
  **514 units**, resolved through `cat_item_names.legacy_code` onto
  `WGS-220003` and `WGS-220026`. Reported by name and unit count, not merged
  silently. See §7b
* **0 BLOCKED**
* **19 ledger name decisions recorded**, in the same run. See §7c

The two `Innercap --` rows in the created list are `47AD08` Premium
Adjustable and `59AD08` Cafe.

A second run is a no-op: 0 adopted, 0 created, 0 failed, 19 decisions already
present, and `141AL12` keeps `WLS-400027` — the counter is not spent twice.

Then `--apply --confirm-production --run=<uuid>`.

The importer refuses `--apply` outright while anything is blocked or while
any code on ` Warehouses Summury` holds stock no item will carry. It will not
write half a catalogue.

---

## 4. The opening balances — the irreversible step

```bash
node -r tsx/cjs src/modules/warehouse/migration/opening-balance.ts \
  --run=<uuid> --as-of=2026-12-08
```

Dry run first. **Read the report before approving it.** It prints, before
anything is written: every column it does not read and why, the stock by
place and by warehouse, the duplicate rows it counted once, the `#N/A` rows
it discarded, the WH-09 units it folded into WH-04 / Photoshots item by item,
and how many movements currently build the balances and will stop.

Expected totals:

| place | units |
|---|---|
| WH-02 Local | 28,689 |
| WH-02 Global | 652 |
| WH-03 | 23 |
| WH-04 (five locations) | 12,366 |
| WH-04 Photoshots, from WH-09 | 28 |
| WH-05 Worood Quality | 504 |
| **total** | **42,262** |

reconciling as 42,193 + 43 − 2 + 28. Roughly **826 movements** from 327 item
rows. Fabric: **80 non-zero SKUs, 15,527.79 m** (Innercap Bamboo 3,599.50 /
Plain Bamboo 7,052.00 / Printed Cotton 3,431.50 / RTW 1,444.79).

Then `--apply --confirm-production`.

**What `--apply` does, in one transaction:**

1. marks every existing movement `affects_balance = false`;
2. posts the opening balances;
3. writes the fabric balances;
4. rebuilds `wh_balances` from the ledger.

One transaction because the three are one decision. Retire the history first
and every balance reads zero; post the opening figures first and every one
reads double. Neither looks like an error from outside.

### Verify

```sql
SELECT COALESCE(SUM(qty), 0) FROM wh_balances;                    -- 42262
SELECT count(*) FROM wh_movements
 WHERE affects_balance AND NOT is_opening_position;               -- 0
SELECT count(*) FROM wh_movements WHERE is_opening_position;      -- 826
SELECT count(*) FROM wh_movements;                                -- 56434 + ~826
SELECT COALESCE(SUM(metres), 0) FROM wh_roll_balances;            -- 15527.79
SELECT count(*) FROM wh_job_orders;                               -- 315
SELECT count(*) FROM wh_rolls WHERE job_order_id IS NOT NULL;     -- unchanged
```

### 4a. Why the retirement asks a column and not the kind

The first version of step 4 retired the history with

```sql
UPDATE wh_movements SET affects_balance = false
 WHERE affects_balance AND kind IS DISTINCT FROM 'Open Balance';
```

so that the rows it was about to post would not be retired by the same
statement that retired everything else. On `wh_dryrun` that was correct,
because `wh_dryrun` holds no ledger row kinded `Open Balance`. **Production
holds 134 of them** (§1b), and that predicate would have spared every one:
**45,488 units across 929 places instead of the approved 42,262 across 823**,
with +3,226 of it standing at `Global`, a warehouse the business retired.

Worse, it would not have announced itself. Every check written at the time
asked the same question the bug asked — `affects_balance AND kind IS DISTINCT
FROM 'Open Balance'` — and that returns 0 whether the 134 were retired or
spared. The gate would have reported CLEAN over a position 7.6% too high.

Migration 0085 adds `is_opening_position`, a column that is true only for the
rows this step posts. The retirement, the standing-stock query and the three
cell-level exclusions in `reconcile.ts` all ask the column; nothing asks the
kind. The column is frozen by trigger outside the posting itself, so it
cannot later be set on a row that did not carry the agreed position.

The general rule, which is why this is written down rather than just fixed: a
fact about a movement belongs in a column, not in a string the source is also
free to use. `kind` is the warehouse's own vocabulary and the warehouse owns
every value in it.

**Rehearsed, 9 December 2026**, on a copy made production-shaped by importing
the 134 missing rows into a clone of `wh_dryrun` — 56,434 movements, 40,473
units, 315 job orders, 522 rolls, matching production exactly before step 4.
With 0085 the step posts 42,262 across 823 places; re-running the old
predicate inside a rolled-back transaction on the same database gives 45,488
across 929. The December delta then inserts 643 and moves nothing, and
`reconcile.ts` reports **11 passed, 0 failed — CLEAN**.

---

## 5. The December delta

```bash
node -r tsx/cjs src/modules/warehouse/migration/backfill-ledger.ts \
  --run=<uuid> --tabs="Scarves Inventory" \
  --from=2026-12-01 --to=2026-12-08 --informational
```

`--informational` is **not optional here** and the importer will not let it
be forgotten: an opening balance dated 2026-12-08 now exists, so a run
without the flag that touches dates on or before it refuses outright rather
than double-counting.

Expected, from the dry run against the fresh 8 December extract, **with the
19 ledger name decisions of §7c recorded**: **4,352 already present, 641
ready to insert, 0 refused** — of 57,098 rows below the header, with 52,101
outside the window and 4 with no warehouse.

Without those decisions the figure is **537**, and the 104 rows carrying the
19 names are skipped. That difference is the whole of §7c.

These are **not** the 4,385 / 624 an earlier analysis gave. The workbook has
been edited since. Believe the dry run on the day; if it disagrees with this
paragraph, this paragraph is the stale one.

The 104 unresolved names are 19 distinct RTW apparel items — exactly the
items step 3 creates — which is why the catalogue runs first.

4,385 movements already sit in that window but only 4,352 of them are matched
by the current extract. The 33-row difference is rows that have been **edited
in the workbook since they were first imported**: the old movement stays,
unmatched, and the edited row comes in as a new one. Nothing is overwritten
and no balance moves, because every movement in this window is
`affects_balance = false`. After the import the window holds **5,026**
historical movements — **5,852 rows in total**, because the 826 opening
balances are dated 2026-12-08 and fall inside it.

Two rows on this tab have no warehouse in the source and come in under an
approved decision that supplies one — see §7d. They are 8 units of reference
history and no stock, and the figure above includes them.

The report prints `movements inserted` as the number that actually landed,
not the number attempted — if `refused` is anything but zero, the run exits
non-zero and **the import is not complete**; stop and reconcile.

Then add `--apply --confirm-production`.

### Verify

```sql
SELECT count(*) FROM wh_movements
 WHERE business_date BETWEEN '2026-12-01' AND '2026-12-08';       -- 5854
SELECT count(*) FROM wh_movements
 WHERE business_date BETWEEN '2026-12-01' AND '2026-12-08'
   AND affects_balance;                                           -- 826, the
                                       -- opening balances and nothing else
SELECT count(*) FROM wh_movements
 WHERE affects_balance AND NOT is_opening_position;               -- 0
SELECT COALESCE(SUM(qty), 0) FROM wh_balances;                    -- still 42262
```

5,854, not the 5,852 an earlier draft gave: the two rows of §7d, which the
sheet leaves without a warehouse and an approved decision supplies one for,
are in the window too. Measured on the 9 December rehearsal.

Run it a second time. It must insert **zero**.

---

## 6. Reconcile, then stop

```bash
node -r tsx/cjs src/modules/warehouse/migration/reconcile.ts --run=<uuid>
```

The cutover gate compares the ledger against its own projection and every
imported movement against the cell it was read from. Both now respect
`affects_balance`, and the cell-level check excludes the opening position —
it comes from a tab of positions, where column 8 is "WH-04 Credits of B",
not a tab of movements. Those exclusions ask `is_opening_position`, not the
kind: the 134 ledger rows the warehouse itself posted as `Open Balance` are
ordinary movements read from the movement tab, and they must be checked
against their cells like any other (§4a). Null `kind` is no longer part of
the question — 1,491 movements had none at the moment the opening balances
were posted, 1,503 once the December delta had run, none of them affecting a
balance.

**Section 2b is the one that says the stock is right.** It compares
`wh_balances` against ` Warehouses Summury` item by item and place by place,
reporting missing, unexpected and mismatched balances separately. It inherits
every approved decision through the column map it imports from
`opening-balance.ts`, and applies the three rules that map cannot express —
`#N/A` discarded, a repeated code counted once, WH-09 folded into WH-04 /
Photoshots per item — naming and counting each in its result line.

**Two runs, and it prints both.** Row accounting and the fabric checks
compare staged rows against what the *transform* made of them, so they are
counted against the run `wh_transform_runs` names — not the run the operator
passed. Point them at a later extract, taken to get ` Warehouses Summury`,
and they report 699 `Workshop` rows "unaccounted for" that are perfectly
well accounted for under the run that loaded them. The opening-balance
checks use the named run, which is the one holding the summary tab.

An earlier draft of this paragraph blamed a narrow extract for a warning
about `Rolls Workshop` (315) and `Rolls Register` (522). **That diagnosis
was wrong and the tabs do not exist.** A full read-only extract of the Real
workbook — run `31e3aadf`, 60,102 rows across 7 tabs — shows the workbook
has never had either: job orders come from `Workshop` and rolls from
`Rolls Inventory`. The real cause was the run mismatch above. Against the
full extract the gate reports **11 passed, 0 failed** — CLEAN.

**The switches stay off.** `WAREHOUSE_READS`, `WAREHOUSE_WRITES` and
`WAREHOUSE_READ_COMPARE` remain blank. Turning them on is a separate
decision, after this is reviewed.

---

## 7. What needs a decision before step 3

### 7a. The packaging items — settled

Six items were decided out of scope on the grounds that they hold no
warehouse stock. The importer checked that premise instead of trusting it,
and it held for five of them:

| group | items | units on ` Warehouses Summury` |
|---|---|---|
| Bundles Bamboo | 1 — `140AF10` | 0 |
| Bundles Cotton | 4 — `136AF01`, `137AF01`, `138AF01`, `139AF01` | 0 |
| Package Bag | 1 — `141AL12` *Worood Gift Package Bag* | **11, at WH-02 / Local** |

The five that hold nothing are skipped, reported as skipped on purpose, and
stop nothing.

`141AL12` was **ruled a valid catalogue item**: created under **Accessories
(400)**, with a **SKU taken from the 400 counter** — the only SKU this
migration issues — and keeping its 11 units at WH-02 / Local. The approved
grand total therefore stays **42,262**, not 42,251.

The ruling lives in `APPROVED_ITEMS` in `import-catalogue.ts`, keyed by code,
and it beats the group rule because a decision about one item is more
specific than a rule about its group. The number is allocated by
`CatalogueSkuService` inside the insert's own transaction — not chosen in the
plan, not `MAX(sku) + 1` — so it cannot be issued twice and a failed insert
gives it back. A second run matches the item by code and does nothing: no
second row, no second number.

### 7b. `17AD10` and `57AD10` — 514 units — **settled: Option A, implemented**

**An earlier draft of this section proposed a code transposition. That was
written before `cat_item_names.legacy_code` was found, and it is withdrawn.**
The catalogue already holds a recorded decision on exactly this question.

#### What the codes mean

The `Keys` tab, loaded into `cat_coding_keys`, builds an item code as
colour + kind + material:

| part | `17AD08` | `17AD10` |
|---|---|---|
| colour | `17` Black | `17` Black |
| kind | `AD` Innercap | `AD` Innercap |
| material | `08` `--` | `10` Bamboo |

So the four codes read as *Black Innercap --*, *Black Innercap Bamboo*,
*White Innercap --*, *White Innercap Bamboo* — exactly the four names on
`Creating New Item`. The sheet is internally consistent.

#### The catalogue records them as one item

`cat_item_names` carries a `legacy_code` per name, and both codes of each
pair point at a single item:

| item | name | items-tab row | `legacy_code` |
|---|---|---|---|
| `WGS-220003` Black Bamboo Inner Cap | Black  Innercap -- | 44 | `17AD08` |
| `WGS-220003` | Black  Innercap Bamboo | 87 | `17AD10` |
| `WGS-220026` White Bamboo Inner Cap | White Innercap -- | 45 | `57AD08` |
| `WGS-220026` | White Innercap Bamboo | 99 | `57AD10` |

The note stored against the first and third rows, verbatim, dated
2026-12-07:

> settled by review: legacy 17AD08 and 17AD10 are one design and one kind
> differing only in the material digits, where 08 is the Sheet's "--"; every
> reference Innercap is Bamboo, and the ledger map already resolves both
> spellings to this item

`wh_item_name_map` agrees: all four ledger spellings resolve to the same two
items.

#### So the defect is in the importers, not the data

Of **303** distinct legacy codes reachable across the two tables, exactly
**two** are reachable only through `cat_item_names.legacy_code` — `17AD10`
and `57AD10`. `import-catalogue.ts` and `opening-balance.ts` read only
`cat_items.legacy_item_code`, so those two codes look unknown and their 514
units look unpostable. Measured on the staged tab:

| resolution path | units reachable |
|---|---|
| `cat_items.legacy_item_code` only | 41,546 |
| plus `cat_item_names.legacy_code` | 42,060 |
| plus the items this import creates | **42,234** (+28 WH-09 = **42,262**) |

The alias closes exactly 514. Nothing is left unresolvable.

#### The ledger has been treating them as one item for months

| item | movements | net | source ledger names |
|---|---|---|---|
| `WGS-220003` | 1,096 | 535 | *black innercap bamboo* 1,086 · *black innercap --* 8 · other spellings 2 |
| `WGS-220026` | 13 | 48 | *white innercap --* 10 · *white innercap bamboo* 3 |

`WGS-220026`'s net of 48 is exactly the summary's 39 + 9. Splitting the codes
now would contradict four months of posted history.

#### The two options, and what each does to the units

Summary rows, place by place:

| code | WH-02 Local | WH-04 B | WH-04 Photoshots | WH-02 Global | total |
|---|---|---|---|---|---|
| `17AD08` | 18 | 9 | — | — | 27 |
| `17AD10` | 423 | 77 | — | 5 | 505 |
| `57AD08` | 30 | 6 | 3 | — | 39 |
| `57AD10` | — | 9 | — | — | 9 |

**Option A — honour the recorded decision.** Teach the importers and
reconcile §2b to resolve a code through `cat_item_names.legacy_code` as well.

* `WGS-220003` ← 441 Local, 86 WH-04/B, 5 Global = **532**
* `WGS-220026` ← 30 Local, 15 WH-04/B, 3 Photoshots = **48**
* Total **42,262**. No catalogue record changes. No approved decision is
  overturned. Two items carry the stock, as the ledger already has it.
* Work: code resolution in two importers, and §2b must aggregate expected
  stock **by item rather than by code**, or it will report the merge as a
  mismatch plus a missing.

**Option B — treat them as four items** (the withdrawn transposition
reading). Re-point `WGS-220003` to `17AD10` and `WGS-220026` to `57AD10`,
create items for `17AD08` and `57AD08`, and re-point two `wh_item_name_map`
rows.

* Total **42,262** as well — rehearsed and confirmed; the units land on four
  items instead of two.
* Overturns the 2026-12-07 review. Leaves 8 + 10 historical movements
  attached to the item they were posted against, which under this reading is
  the wrong one.

**Both reach 42,262.** The question is whether the business sells one
Black Innercap or two. The evidence for one is a recorded review decision,
the ledger history, and the merge of `WLPOS-220003` into `WGS-220003` as a
CONFIRMED_DUPLICATE. The evidence for two is the coding table, which treats
`08` and `10` as different materials, and the summary tab, which carries
separate stock lines — though the approved 42,262 counts both lines either
way, so the total does not decide it.

There is one real consequence either way: a `--` *Innercap* can be a separate
item elsewhere in the catalogue (`47AD08` Premium Adjustable, `58AD08` Beige,
`59AD08` Cafe all exist in their own right), so Option A says Black and White
are exceptions to that pattern.

#### Approved and implemented: Option A

Approved 8 December 2026. What was built:

* **`legacy-codes.ts`** — one shared index of every legacy code that resolves
  to an item, built from `cat_items.legacy_item_code` **and**
  `cat_item_names.legacy_code`. The column wins where both hold the same
  code; a code two different items claim is withheld as a conflict rather
  than resolved to whichever row sorted first.
* `import-catalogue.ts`, `opening-balance.ts` and `reconcile.ts` all read
  that one index. A second implementation in the reconciliation would have
  made it a check on itself rather than on the importers.
* **§2b now aggregates by item and place, not by code.** Keyed by code it
  would have reported the merge as a mismatch plus a missing.
* Both importers and the reconciliation **report** the alias resolutions by
  name and unit count, so nobody has to infer the merge from a total.

Measured on `wh_dryrun` against extract
`31e3aadf-73ea-49d6-999e-3c71ce854df1`:

| | |
|---|---|
| codes resolved through an alias | 2 — `17AD10`, `57AD10` |
| `WGS-220003` *Black Bamboo Inner Cap* | **532** |
| `WGS-220026` *White Bamboo Inner Cap* | **48** |
| catalogue items created for these codes | **0** |
| duplicate legacy codes in `cat_items` | **0** |
| grand total | **42,262** |

Of 303 distinct legacy codes reachable across both tables, exactly **two**
are reachable only through `cat_item_names`. The mechanism is small, which is
why it was easy to miss and why it is implemented as a shared index rather
than a special case for two codes: the next review that merges two codes
writes the alias in the same place.

### 7c. 19 ledger names — **settled: all 19 mapped, implemented**

The December delta skips **104 rows** across **19** item names.
`backfill-ledger.ts` resolves a movement by the name the ledger uses, through
`wh_item_name_map`, and the catalogue importer does not write to that table:
creating an item is not the same as deciding that a ledger name means it.

An earlier note here said the catalogue import would resolve these. **It does
not** — the 34 RTW items get created and the names stay unresolved.

A previous draft put this at 21 names. That count included *black innercap --*
and *white innercap --*, which were unresolved only inside a rehearsal that
had deleted their mappings. On the real baseline both resolve, and the figure
is 19 names / 104 rows.

No balance is affected: every December movement is `affects_balance = false`,
so this costs reference history, not stock. Step 5 can run without it, and
the ledger is then 104 rows short.

Each of the 19 matches exactly one `Creating New Item` row on its normalised
name, giving the code of the item the catalogue import creates:

| ledger name | rows | source code |
|---|---|---|
| black elevated casual pants s / m / l / xl | 8 / 9 / 5 / 8 | `17BD16` `17BD17` `17BD18` `17BD19` |
| brown elevated casual pants s / m / l / xl | 5 / 9 / 8 / 8 | `161BD16` `161BD17` `161BD18` `161BD19` |
| burgundy elevated casual pants m / l / xl | 5 / 5 / 5 | `162BD17` `162BD18` `162BD19` |
| navy defined waist pants s / m / l / xl | 6 / 3 / 3 / 3 | `143BE16` `143BE17` `143BE18` `143BE19` |
| off-white defined waist pants s / m / l / xl | 3 / 5 / 3 / 3 | `26BE16` `26BE17` `26BE18` `26BE19` |

All 19 are RTW apparel, all `BD` (Elevated Casual Pants) or `BE` (Defined
Waist Pants) in the kind table, with the trailing digits being the size:
`16` S, `17` M, `18` L, `19` XL. Decoded, every code agrees with its name.

They were listed rather than inserted, because a ledger name decision is
approved in this project, not inferred — even when the match is exact.

#### Approved and implemented

Approved 8 December 2026. The 19 pairs live in `APPROVED_LEDGER_NAMES` in
`import-catalogue.ts`, and the catalogue import writes them to
`wh_item_name_map` (or `wh_item_name_map_dev`, by the run's source) **in the
same run that creates the items** — a separate step can be skipped, and
skipping it loses 104 movements with nothing failing.

Each name is resolved by its *code*, through the same shared index as §7b, so
a decision can never point at an item that carries a different code. A name
already decided onto another item is **reported and left alone**: that is a
disagreement between two approvals and not the importer's to settle.

Measured on `wh_dryrun`:

| | |
|---|---|
| decisions recorded | **19** (second run: 0 added, 19 already present) |
| December movements on those items | **104** |
| of which affect a balance | **0** |
| `ITEM_NAME_UNRESOLVED` rows remaining | **0** |
| December delta, second run | **0 movements to write** |

A decision whose code the workbook being imported never mentions is reported
as *not applicable to this workbook* rather than failed, so the importer runs
against a test fixture or a second sheet without inventing a reason to stop.

### 7d. Two December rows with no warehouse — **settled: WH-02 / Local**

The only reconciliation check still red. Two rows on `Scarves Inventory`,
both dated 12/8/2026, both entered the morning the extract was taken, both
with **the Warehouse column empty**:

| row | item | out |
|---|---|---|
| 57003 | *Azalea  Printed Cotton* | 7 |
| 57061 | *Navy Plain Bamboo* | 1 |

Neither is a data defect this migration can fix, and neither is an extract
artefact: the cells are read correctly and the cell is blank in the source.

What the surrounding rows show is a consistent shape. Every other transfer
that day is a pair — an **out** leg from `WH-02` followed by a **Defect**
**in** leg at `WH-04`:

```
57001  Rayan Printed Cotton    out 3  WH-02           Transfer
57002  Rayan Printed Cotton    in  3  WH-04 / B       Defect
57003  Azalea  Printed Cotton  out 7  (blank)         Transfer   <-- quarantined
57004  Azalea  Printed Cotton  in  6  WH-04 / B       Defect
57005  Azalea  Printed Cotton  in  1  WH-04 / Sewing  Defect
```

The in legs of both pairs total exactly the quantity of the blank out leg
(6 + 1 = 7, and 1 = 1), and the sheet's own derived columns on those two rows
read 0 because the lookup they feed has no warehouse to look in. Both items
exist in the catalogue, both are already mapped, and both hold ample stock at
WH-02 / Local — so `WH-02` is the obvious reading.

Obvious is not the same as stated, so it is recorded as a decision rather
than written into the import. **Approved 9 December 2026: WH-02 / Local for
both, as an operational assumption** — read off the matching in legs and the
available stock, not off a cell in the sheet. If the warehouse turns out to
be a different one, WoRood corrects the position with a manual Transfer in
the relevant tab; neither movement affects a balance, so no figure turns on
it either way.

#### How it is recorded

Two `IMPORT_AS` decisions in
`review/quarantine-decisions.real-workbook.json`, each naming one row, each
carrying `"payload": { "warehouse": "WH-02", "location": "Local" }`.

**The Google Sheet is not touched.** The Warehouse cells stay blank, the
quarantined copy of each row keeps every cell as it was read, and the
warehouse is supplied at import time from the decision beside it. The
movement's `source_tab` and `source_row` lead straight back to that
decision, with its rationale and the name of whoever approved it.

#### Why a row number is not enough, and what guards it

A decision is keyed on (tab, source row, reason). Those are stable facts
about the source but they are not an identity: insert a row above and
everything below shifts down, so row 57003 in next week's extract may be a
different movement — and this database already holds two earlier movements
at exactly those row numbers, from an extract taken before the sheet grew.
A correction that applied anyway would place somebody else's stock without
anything looking wrong.

So each decision carries an `expect` block naming nine cells of the row it
was made about, and that block is checked **twice**:

* by `quarantine-decisions.ts` when the decision is recorded — which is all
  it can do, since it runs long before the import; and
* by `backfill-ledger.ts` **every time it runs**, against whatever is staged
  then. `quarantine-decisions.ts` copies `expect` into the stored payload so
  there is one statement of it rather than two that can drift apart.

A row that no longer matches is **not imported**. It stays quarantined under
its original reason, the mismatching columns are named in the report, and
the run exits non-zero — which leaves the reconciliation red, correctly: the
question the decision answered is no longer the question being asked. A
payload with no `expect` at all is refused before a single row is read.

With the decisions recorded, `reconcile.ts` reports **11 passed, 0 failed —
CLEAN**, and the two movements are in the ledger at WH-02 / Local, 7 and 1
units out, dated 2026-12-08, both `affects_balance = false`.

---

## 8. Rollback

| step | reversible? | how |
|---|---|---|
| 2 (migrations) | yes, with care | 0084's table and view can be dropped; 0083's columns and indexes can be dropped and the old index recreated; 0082's column and triggers likewise. No data is lost by any of the three |
| 3 (catalogue) | partially | the 37 created items can be deleted while nothing references them. **The SKU on `141AL12` does not come back** — the 400 counter is never wound down, so deleting the item leaves a gap in the numbering rather than returning the number. That is the correct behaviour and it is worth knowing before anyone tries |
| 4 (opening balances) | **no** | the ledger is append-only. The opening movements can be reversed, and `affects_balance` can be flipped back under `SET LOCAL wh.rebalancing = 'on'`, but this is surgery, not a rollback |
| 5 (December delta) | no | same reason |

**The backup from §1d is the real rollback.** Treat step 4 as the point of no
return.

---

## 9. Where this stands

**Nothing is open. `reconcile.ts` against the full extract: 11 passed,
0 failed, 0 blocked — CLEAN.** Every figure below was measured on a
production-shaped copy, not estimated.

* The retirement collision with the warehouse's own `Open Balance` kind is
  **settled** (§4a): migration 0085 marks the opening position in a column
  of its own and every predicate now asks that column. Rehearsed on a
  production-shaped copy: 42,262 with the fix, 45,488 without.
* The two December rows with no warehouse are **settled** (§7d): WH-02 /
  Local for both, recorded as `IMPORT_AS` decisions with a content check the
  importer re-applies on every run. Stated in the file as an operational
  assumption rather than a value from the sheet, and correctable by a manual
  Transfer if it turns out otherwise.
* `17AD10` and `57AD10` are **settled** (§7b): Option A, approved and
  implemented. 514 units, two codes, two items, 42,262.
* The 19 ledger names are **settled** (§7c): all 19 recorded, 104 December
  movements resolved, none of them affecting a balance.
* The packaging items are settled (§7a): five skipped, `141AL12` ruled in
  under Accessories with a SKU, `WLS-400027` as the counter stands.
* The direct check of `wh_balances` against ` Warehouses Summury` **now
  exists** — `reconcile.ts` §2b, reporting missing, unexpected and
  mismatched balances item by item and place by place, with the column map
  imported from `opening-balance.ts` rather than restated. It is a cutover
  gate, and it aggregates **by item and place**, so a code reached through
  an alias is counted on the item that holds the stock.
* The transform-shaped checks follow `wh_transform_runs` back to the import
  run the transform actually read, while the opening-balance checks use the
  run the operator named. Both ids are printed. Without that, a fresh
  extract taken to get ` Warehouses Summury` reports 699 `Workshop` rows
  "unaccounted for" that are perfectly well accounted for under the run that
  loaded them.
* Figures throughout were measured on a production-shaped copy (`wh_dryrun`)
  on 8 December 2026, against a fresh read-only extract of the Real
  workbook. They are not estimates. Where the workbook has been edited
  since an earlier analysis, the dry run is right and this document is the
  stale one — **believe the dry run**, and re-approve if the numbers differ.
* An earlier note here said `wh_prod_rehearsal` was "not pristine
  production" because it carried 134 `Open Balance` movements "left by an
  earlier rehearsal". **That was wrong, and it mattered.** Production holds
  those 134 itself; they are real ledger rows read from `Scarves Inventory`
  (§1b, §4a). The production ledger is **56,434** movements, not 56,300 —
  56,300 is `wh_dryrun`, which never imported them. 1,491 movements have a
  null `kind`. Production is on migration 0081 and has no `affects_balance`
  column at all, so it can hold no opening balances yet.
* **A rehearsal database is only evidence where it is shaped like
  production.** The gap above was invisible for as long as every rehearsal
  ran on a copy that did not have the rows. The 9 December rehearsal
  therefore imported them first and checked the movement count, balance
  units, job orders and rolls against production before running step 4.
