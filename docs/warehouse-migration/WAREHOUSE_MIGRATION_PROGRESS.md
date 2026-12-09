# Implementation progress

Everything below was executed against an isolated scratch database
(`wh_migration_scratch`, PostgreSQL 16 local) and against the **Test Sheet**
("Test New Copy Warehouse Project", 38 tabs). Nothing has been run against
production, no production workbook has been opened, and the Google Sheet
remains the source of truth.

**Every count in this document is test data.** None of it is a production
record count, a migration target, an expected balance or a reconciliation
baseline (§6a).

## Nothing in the pipeline is pinned to this workbook's shape

Re-checked against the whole of `migration/`, because a figure taken from the
Test Sheet and frozen into code would survive every test here and fail exactly
once, on the Real Sheet:

- **no row number, record count or extraction boundary is hard-coded.** The
  only literal above a thousand in the migration code is `WINDOW = 5000`,
  which is a page size, is overridable with `--window`, and bounds a request
  rather than the data.
- **the upper bound is the live grid height**, read per tab from the Sheets
  API at run time.
- **a blank window does not end a read.** The loop runs to the grid's height
  regardless, so the Test Sheet's gap — data to ~35,000, blank, then more at
  ~61,014 — is crossed rather than treated as the end. This is load-bearing:
  the first version of the row classifier got the *other* half of this wrong
  and quarantined 26,502 real rows.
- **tabs are discovered, not assumed**, and resolved by title against the
  file, which is how `Rolls Summury`'s misspelling is handled.
- **columns are matched by header name** wherever two sources are compared.

## The pipeline, end to end

```
extract.ts        the workbook → wh_import_rows, raw, nothing interpreted
transform.ts      staging → the domain, with a quarantine for what will not fit
seed-serials.ts   each counter set to carry on from the last number issued
reconcile.ts      the gate: arithmetic, and an honest BLOCKED where it cannot run
```

## Delivered

### Step 3 — tier 0 schema · `0052_warehouse_foundation.sql`

13 tables: places, reference, the status vocabulary, serial counters,
idempotency keys, staging. Additive — 0047's queue and cache untouched.

**Four seed faults found and corrected**, all caught by comparing the seed
against `sheets/tabs.ts`:

1. **`Return Check` was under WH-02.** It belongs to WH-05
   (`transactions.service.ts:344`). Not theoretical — all three return issues
   in the sheet are WH-05 / Return Check and every one would have failed to
   resolve.
2. **WH-04 was missing three locations** — seven seeded where
   `WAREHOUSE_LOCATIONS` has ten.
3. **The retired warehouses were absent.** Without them the historical
   backfill fails its foreign key on the first WH-06 movement.
4. **Warehouse names and Arabic labels were invented.** Now from
   `WAREHOUSE_PURPOSE` and `AR_TEXT`; `Counted` is left `NULL` rather than
   guessed.

### Step 1 — the extractor

`migration/extract.ts` + `tabs-to-extract.ts`. 21 tabs, read raw. `Rolls
Tracker` and `Rolls Receipts` excluded by design — they become views (step 8).

**The classification fault the real sheet exposed.** The first version asked
"is any column a person could type in non-blank", and that quarantined **26,502
of the ledger's 62,023 rows**: columns H and O are not blank in the pre-filled
block at all — H evaluates to `false`, O holds a data-entry name copied the
whole way down. The fix separates `probe` (does this row have the value that
identifies it?) from `substantive` (does it carry anything anybody must account
for?), giving three outcomes instead of two.

Afterwards: 35,520 ledger rows staged — **unchanged, no data row moved** —
26,498 correctly blank, 4 abandoned rows quarantined.

### Step 2 — the legacy item-name report

`migration/item-name-report.ts` + `0053_warehouse_item_name_map.sql`. Report
only.

Against the Test Sheet: 189 distinct names across 35,495 ledger rows; 10 not in
the items tab; 18 differing from another only by case, spacing or punctuation.
**9 of the 10 unknown names are double-space variants of names that are in the
catalogue.** Variants are reported, never merged. No `candidates` column until
the Items file.

### Step 4 — the rolls domain · `0054_warehouse_rolls_domain.sql`

Catalogue, settings, job orders, rolls, batches, stages, lots, plan log, roll
events. Every status column is a foreign key into the vocabulary through a
generated column carrying its domain, so a word the sheet never writes is
refused when written rather than becoming a filter that matches nothing.

### Step 5 — operations and documents · `0055_warehouse_operations_domain.sql`

§2.6's four tables and only those: return issues, patches, patch comments,
documents. Both document tabs land in one table keyed on (serial, kind).

| | rows | | rows |
|---|---|---|---|
| `wh_job_orders` | 273 | `wh_documents` | 15 |
| `wh_rolls` | 460 | `wh_patches` | 10 |
| `wh_roll_batches` | 235 | `wh_costs` | 9 |
| `wh_roll_catalogue` | 156 | `wh_return_issues` | 3 |
| `wh_roll_lots` | 28 | `wh_roll_plan_log` | 4 |
| `wh_roll_stages` | 27 | `wh_patch_comments` | 1 |
| `wh_roll_events` | 24 | | |

### Step 6 — serial counters · `migration/seed-serials.ts`

Each series set to carry on from the highest number already issued, keeping the
padding width the data uses.

| series | highest found | next |
|---|---|---|
| roll | 232 | `R000233` |
| job_order | 4 | `J.O 005` |
| handover | 1 | `W.R 002` |
| receiving | 19 | `R.O 020` |
| qc:Q | 1 | `Q.C 002` |
| qc:W | — | `W.Q 001` |
| patch_log | 10 | `11` |

`WS0393` sits beside `J.O 004` and does not perturb it — §2.10's rule, and the
reason the J.O pattern is anchored. A counter is **only ever raised**: one
already ahead of the data means numbers have been issued this scan cannot see.

### Step 7 — the reconciliation gate · `migration/reconcile.ts`

| check | result |
|---|---|
| Row accounting | PASS — all staged rows loaded or quarantined |
| **Balances, item by item and place by place** | **BLOCKED — the cutover gate** |
| Serial continuity | PASS — no duplicates, every counter ahead |
| Job order totals vs their batches | PASS — 235 job orders, all three grades agree |
| QC batch derived status | BLOCKED — needs `item_id` |
| References and vocabulary | PASS |
| Quarantine is empty | FAIL — 6 rows awaiting a decision |

A check that cannot run is reported BLOCKED, never as passed, and the run exits
non-zero while any is outstanding. A suite reporting "all passed" while
silently skipping the balance comparison would be worse than no suite.

### Step 8 — the two reading views · `0056_warehouse_reading_views.sql`

`wh_rolls_tracker` and `wh_rolls_receipts` replace the two tabs
`refreshReadingTabs` rebuilt after every write — seven Google round-trips per
write to recompute something already derivable, and stale the moment anybody
used the portal instead. As views they cannot go stale. `ROLL_STAGE_WORDS`
moves onto `wh_statuses.tracker_label` rather than into the SQL.

### Step 9 — the legacy tabs, investigated · `migration/investigate-legacy-tabs.ts`

Whether `Old Inventory` and `Clean Backup` belong in the migration is not a
question their row counts can answer, so this reads them and compares them
against what the extractor already staged. It writes to staging only, under
its own run that no transform step reads. **Nothing was imported.**

Three things it had to get right, and the first is the one that would have
produced a confidently wrong answer:

1. **Dates are compared as days, not as text.** `Scarves Inventory` renders 31
   July 2026 as `31 Jul 2026`; `Old Inventory` renders the same day as
   `7/31/2026`, and holds a third spelling, `3-Aug-2026`, in 2,120 rows.
   Compared as strings, every row of a perfect copy looks new and the
   recommendation would have been to import sixty thousand duplicates.
2. **Columns are matched by header name**, never by position.
3. **The comparison is run twice**, with the day and without, so a
   disagreement about dates is distinguishable from a disagreement about
   movements.

#### `Old Inventory` — not a copy, and not simply older

| | ledger (`Scarves Inventory`) | `Old Inventory` |
|---|---|---|
| rows carrying a movement | 35,520 | 29,449 |
| distinct movements | 11,131 | 9,377 |
| day range | 2026-04-11 … 2026-11-29 | 2026-01-09 … 2026-12-10 |
| rows the other has no match for | 30,378 | 23,784 (4,930 distinct) |

**Neither contains the other.** `Old Inventory` holds five months the ledger
has no row for at all — January, February, March, June and December 2026 —
and the ledger holds 30,378 rows `Old Inventory` does not.

The result is trustworthy on the point it would most likely be wrong about:
the two tabs use **the same 178 item names**, every one of them known to the
ledger, so "a movement the ledger does not have" cannot here be a rephrasing
of "a name the ledger does not use".

**Recommendation: `Old Inventory` must not be discarded, and must not be
appended either.** It is a second overlapping record of the same period and
needs a merge rule — which of the two wins where they disagree, and what to do
with the 3,216 rows that agree on everything except the day. That rule is a
business decision and is **not made here**.

#### `Clean Backup` — not a ledger

Two columns: `Warehouse (K) before`, `Location (L) before`. 35,283 rows, 12
distinct warehouses and 8 locations, no date, no item, no quantity. It is a
column-level snapshot taken before a bulk edit — a record of what two columns
held, not a record of anything moving. **There are no transactions in it to
migrate.**

#### `Old Summury (before 5 WH)` — also not a ledger

Found while enumerating the workbook and investigated on the same terms. 209
rows of per-warehouse totals, many of them `#N/A` from an unresolved VLOOKUP.
A derived summary from before the fifth warehouse existed, not history.

### Step 9a — `rolls.service.catalogue()` read the wrong column

Carried as a finding since step 4 and now **fixed**, because the register
settles it: of the register rows holding both a code and a name, **458 match
`Rolls Summury` column C exactly and none match column B**. The three that
match neither are the register's own typos and match C on every other word.

Column B is `SKU Group` — four values across the whole catalogue — so the
picker was offering 156 rolls named "Printed Cotton", "Plain Bamboo",
"Innercap Bamboo" or "RTW", and somebody receiving fabric could not tell one
from another. The column is now found **by header**, with the documented
positions as the fallback, so the two cannot silently swap roles again.
`test/warehouse-rolls-catalogue.test.ts` covers it, including the assertion
the old code fails: no entry is named for its group.

## Findings that need a decision

1. **A carton split into two rolls.** `R000196` and `R000197`: same fabric
   (`88AD10`), same CTN (`76`), same receipt date, both `In stock`, different
   metres (67.8 / 67.6). The application rule — one open CTN per fabric, now a
   partial unique index — forbids this; the data does it. Either a double entry
   or a rule that is too strict. The second roll is quarantined, not lost.
   **I have not changed the rule.**

2. ~~**`rolls.service.catalogue()` reads the wrong column.**~~ **Resolved** —
   verified against the register and fixed, with tests. See step 9a.

3. **Approval history cannot enter `wh_approvals` as it stands, and the
   self-approval is systemic rather than a one-off.** The Test Sheet's
   `App Approvals` holds exactly one row, and in it `finance@worood.co`
   approves their own request. `App Change Log` shows the same pattern on its
   role changes: `Requested By` and `Approved By` are the same address. The
   constraint `wh_approvals_no_self_decision` forbids it by design, and
   `requested_by uuid NOT NULL REFERENCES core_users(id)` cannot be satisfied
   for an actor who has since left.

   **Proposed representation, for approval before it is built:** a separate
   `wh_approvals_legacy` table that

   - keeps the sheet's own identities as the text they are (email, display
     name), so no user has to be invented to make a row fit;
   - carries a **nullable** `core_users` link, resolved by email where one
     matches, so the history joins up where it can and stays honest where it
     cannot;
   - has **no** self-approval constraint, because it records what happened
     rather than authorising anything;
   - is read-only — no write path, no service, nothing that can make a new
     row in it.

   This preserves the record whole, leaves `wh_approvals` and its constraint
   exactly as they are, and invents nothing. **Not built.** `App Approvals`
   remains extracted to staging and goes no further.

4. **Document kinds are spelled inconsistently** across the two tabs —
   `Handover`, `Receiving`, `QC`, `RO`, `Patch sheet`. Preserved as written.
   Normalising them to `DOC_TYPES` is a decision.

5. **`App Audit Log` and `App Change Log` have no destination.** The
   architecture folds them into `core_audit_logs` for new writes; whether years
   of history belong in the platform's audit table, which no other module
   backfills into, is the same kind of question.

6. **`Old Inventory` is a second overlapping record and needs a merge rule.**
   Investigated in step 9 and no longer an open question of fact: it is
   neither a superseded copy nor simply the earlier part of the ledger.
   23,784 of its rows have no counterpart in the ledger, 30,378 ledger rows
   have none in it, and five months exist only in it. **What must be decided
   is which source wins where they disagree** — in particular for the 3,216
   rows that agree on item, quantity and place but not on the day.

   The workbook's other unextracted tabs are `Clean Backup` and
   `Old Summury (before 5 WH)` — both investigated and neither a ledger — plus
   `Database`, `Database Global`, `App Users`, `Patch Temp.`, `Quality Temp.`,
   `Rolls Inventory`, `Workshop`, `Supervisor Reports`, dashboards and a pivot
   table, which are working surfaces rather than records.

7. **The new `WLS-` SKU scheme would collide with live Shopify SKUs on its
   first allocation, in every block.** See the SKU section below. This is the
   one finding that blocks a decision already taken rather than raising a new
   one, and it needs an answer before any item is created.

### Step 10 — the Item Master · `0057_catalogue_item_master.sql`

Both gates answered, so this is built: `cat_materials`, `cat_categories`,
`cat_sku_counters`, `cat_items`, in the `cat_` tier §6b argued for — beside
`core_`, not inside Warehouse, so that Warehouse, Sales and whatever follows
can reference an item without the first cross-module foreign key in
fifty-seven migrations.

**Every item has exactly one material, and the database is what says so.**
`material_id` is `NOT NULL` with no default, so there is nothing to fall into.
The harder half is that an item's category must belong to its material, and
that is a composite foreign key rather than a trigger or a service check:

```sql
category_id uuid NOT NULL,
FOREIGN KEY (category_id, material_id)
  REFERENCES cat_categories (id, material_id)
```

Filing an item under Modal with a Silk category does not insert. The test
proves it by writing straight to the table with SQL, because "the service
would not do that" is not the claim being made.

**The three-digit code is allocated and persisted, never computed.** The
obvious rule — material hundreds, category tens — fits Modal (100, 110) and
Bamboo (200, 210, 220) and then breaks on Silk, which is 310, 320, 330 with no
300 at all. A function deriving the code would have to reproduce that gap, and
the next irregularity would collide silently. So the allocator proposes, the
unique constraint disposes, and an existing code is never recomputed. The nine
seeded are recorded facts. (The suite allocates Silk a 300 afterwards and
checks the seeded three were not renumbered.)

**Material codes are sequential and never reused.** Retiring a material does
not free its hundred: items created under it carry 3xx SKUs, and a second
material in that hundred would make them ambiguous. A tenth material is
refused outright rather than widened into four digits — that is a decision
about every SKU rule there is.

### Step 11 — SKU generation · `modules/catalogue/`

Counters seeded exactly as approved: 100→056, 110→024, 200→026, 210→026,
220→027, 310→018, 320→019, 330→004, 400→022. Not one block starts at 1, and
the suite asserts that as a property rather than as nine numbers.

Allocation is one statement:

```sql
UPDATE cat_sku_counters SET next_value = next_value + 1
 WHERE sku_code = $1 AND next_value <= 999
RETURNING next_value - 1
```

A row lock for its duration, so concurrent creations serialise. There is no
window between the read and the write because there is no read — which is why
`MAX(sku) + 1` was not used, that and its re-issuing a number the moment the
highest item is deleted. Ten simultaneous creations in the suite produce ten
consecutive SKUs and move the counter by exactly ten.

**The three-digit ceiling is handled in two places on purpose.** The `UPDATE`
matches only while `next_value <= 999`, so the thousandth allocation updates
no row and surfaces as a named error; and a CHECK constraint refuses the value
anyway if anything allocates by another path. 999 is issuable, 1000 is not, and
neither produces a four-digit SKU.

Allocation happens **inside** the item's transaction, so a creation that fails
afterwards returns the number rather than spending it. Here a gap is worse than
a reuse — nothing has been printed yet.

### Step 12 — the existing SKUs, adopted · `migration/import-skus.ts`

Report-only by default; `--apply` writes. Run against a fresh database with
all three exports:

| | |
|---|---|
| rows read | 391 (175 CSV + 208 + 8) |
| **adopted** | **382, 0 failed** |
| duplicate rows, not adopted | 8 — `SPPOS-400014`…`400021`, repeated verbatim on the event file's second sheet |
| malformed, not adopted | 1 — `'50`, "The Deluxe Five - Bamboo" |

Placed by the SKU's **own three-digit code** and nothing else — no name
matched, no `Type` column consulted, no mapping inferred. Modal/Printed 108,
Bamboo/Scarf Set 50, Bamboo/Innercap 44, Modal/Plain 44, Bamboo/Scarf 43,
Silk/Rectangle 34, Silk/Square 33, Accessories 23, Silk/Mitzah 3.

Verified against the source files afterwards, not merely reported:

- **0 stored SKUs that are not in the files**, byte for byte;
- **0 SKUs generated** by this path — the generator is not reachable from it;
- prefixes preserved with their exact counts: `WGS-` 174, `WLPOS-` 187,
  `SPPOS-` 21;
- **0 items filed under a code their own SKU does not carry**;
- **0 items whose material disagrees with their category**.

**169 numerics are held by more than one item, and all 169 were kept apart.**
167 are a live `WGS-` SKU beside its event twin; two — `400001` and `400002` —
are the genuine collisions where `SPPOS-400001` is a scarf and `WLPOS-400001`
is a brooch. `sharedNumerics()` lists them for review. Nothing was merged.

### Step 13 — one item per product · `0058_catalogue_sku_aliases.sql`

0057 gave every SKU its own item row, which was right for an import whose job
was to lose nothing and wrong as a model. `WGS-100001` and `WLPOS-100001` are
one scarf in two channels; two item rows for it means two stock figures, two
reorder points and two lines in every picker.

So identity moved off the SKU and onto the item. `cat_item_skus` holds every
string an item answers to, with the file and row it was read from.
`cat_items.merged_into` marks a duplicate rather than deleting it — the row
keeps its name, gains a pointer to its survivor and is retired, so the
decision stays auditable and reversible.

**The numeric identifies; the prefix does not — but a shared numeric is
evidence, not proof.** `cat_sku_resolution` resolves a numeric to one item and
marks it `ambiguous` where more than one live item holds it, so an incoming
order matches across prefixes and is *refused* rather than guessed at where
the number is contested.

### Step 14 — verified merging · `catalogue/identity.ts`

A pure function of two names, so the judgement the merge rests on is testable
by writing two strings and reading the verdict. The order of its checks is the
policy:

1. **What kind of thing is it.** A scarf is not a brooch however alike the
   rest of the names look. This is why similarity alone is refused: a score
   cannot see that one word outranks the others.
2. **What shape is it.** `-SQ` and `-REC` are how the event file writes it.
3. **The design name**, where fuzziness is finally allowed, because the real
   files are full of drift — `Suger`, `Raspherry`, `Marshamllow`, `Royal
   Azur`, `Star Fall`.

Anything the names do not settle is `NEEDS_REVIEW`, never a default.

**The tolerance had to be calibrated against the real catalogue, and three
false matches were what calibrated it.** `pink` matched `pins`; `Rayan`
matched `Bayan` — two designs the catalogue genuinely holds side by side;
`passage` matched `package`. At four or five letters a single edit is as
likely to make a different word as to fix a typo, so at that length an edit is
forgiven only when it is one typists actually make: a letter added or dropped
(`Azur`/`Azure`) or one vowel written for another (`Suger`/`Sugar`). A swapped
consonant is not. Longer names get more latitude, which is what lets
`Ishibilliah` reach `Ishbiliyah` — 522 ledger rows that would otherwise have
resolved to nothing.

#### Result against the 382 imported records

| | |
|---|---|
| distinct numerics | 213 |
| held by one item already | 44 |
| contested | 169 |
| **CONFIRMED_DUPLICATE** | **164** — merged |
| **DIFFERENT_PRODUCTS** | **2** — kept apart |
| **NEEDS_REVIEW** | **3** — left separate |

382 SKU strings, **218 live items**. Every string is still stored; 164 item
rows are retired behind their survivor.

Of the 164 merges, **157 are exact design-name matches** and the other 7 are
the spelling and spacing variants listed above. No merge rests on anything
weaker.

The two genuine collisions are the ones the whole rule exists for:
`SPPOS-400001` "Alaria – THE LUCKY FIND" against `WLPOS-400001` "Premium
Brooch", and `400002` the same. Both stay separate and both numerics are
marked ambiguous, so an order quoting either is flagged rather than filled
from the wrong product.

### Step 15 — the ledger name mapping · `migration/item-name-mapping.ts`

180 distinct names across 35,520 staged ledger rows, matched against the 218
canonical items — **never against a SKU record**, since a merged row is
retired and matching it would record a decision that resolves to nothing.

**The ledger's kinds were learned, not declared.** Its Description is colour +
kind + material — "Sira Printed Cotton", "Black Plain Bamboo" — and the kind
tells a printed modal from a plain one. Writing that correspondence down would
be inventing a mapping between two vocabularies, so instead it is counted off
the names that resolved on their own:

| the ledger's kind | turned out to mean | agreement |
|---|---|---|
| `cotton printed` | Modal / Printed Modal | 55 / 55 |
| `bamboo innercap` | Bamboo / Innercap | 25 / 25 |
| `cotton plain` | Modal / Plain Modal | 21 / 21 |
| `silk square` | Silk / Square Silk Scarf | 17 / 17 |
| `rectangle silk` | Silk / Rectangle Scarf | 16 / 16 |
| `mitzah silk` | Silk / Mitzah | 3 / 3 |

Unanimous in every case. A rule needs three supporting names and 80%
agreement before it is used, so a kind that landed in three categories equally
would be treated as a coincidence rather than a rule.

**And an item can only be what one ledger name means.** "Black Plain Bamboo"
confirms against the Black inner cap, scarf and scarf set, because the design
name is just "Black" — but the ledger has a *separate* name, "Black Innercap
Bamboo", which resolved to the inner cap on its own. The inner cap is spoken
for, so this cannot also be it. That narrowing can only ever shorten a
candidate list, never invent a resolution.

| | names | ledger rows |
|---|---|---|
| **MATCH — one item fits** | **178** | **35,493** |
| `EXCLUDE` — decided, not stock | 2 | 2 |
| still unresolved | **0** | **0** |

**All but one name is now resolved — 35,488 of the 35,495 rows that carry a name.** Nothing was
written: `--apply-confirmed` would record the 171 in `wh_item_name_map_dev`,
and the backfill is a separate step behind its own approval.

Two of the 171 are matched on the **category rule rather than the names**, and
are reported in their own section so they get a glance: `Beaux Blue rectangle
Silk` → `Beau bleu Silk Scarf` and its square twin. `beaux`~`beau` matches but
`blue`/`bleu` does not, so the unanimous category rule is what carries them.

### Nothing here is bounded by the Test Sheet

Every figure above is **counted from what the run discovered**, never compared
against a remembered one. The mapper reads whatever is staged, maps every
distinct name it finds, and reports a name it cannot place rather than
skipping it — so pointing it at the Real Sheet needs no change and no
re-tuning. The run prints `ledger rows staged`, `distinct item names` and
`canonical items` for exactly this reason: so the comparison between a
rehearsal and the real thing is made afterwards, by a person, which is the
only place it belongs.

The learned kind rules are counted per run too, so a Real Sheet whose
vocabulary differs produces its own table rather than inheriting this one. A
rule needs three supporting names and 80% agreement before it is used.

### Step 16 — the review decisions, applied · `0059_catalogue_decisions.sql`

Four decisions came back. Each is recorded as **data** rather than written
into the rules, because loosening a rule until a hard case agrees quietly
changes every other verdict it has already given — and loses the fact that a
person who knows the products decided it.

#### Code 400 — the event listings are excluded, not deleted

`SPPOS-400xxx` numbers were issued by the event system to scarves that
already hold their own SKUs in blocks 100–330. Adopting them filed the same
scarf under an Accessories code a second time, and made `400001` and `400002`
look contested when a brooch owns those numbers.

`cat_items.excluded_at` is a third state beside retired and deleted:
`retired` means "was a product, no longer sold" and its history still belongs
to the warehouse; **excluded** means "was never meant to be a warehouse item
at all". The 21 rows keep their SKU strings and source references, so "why is
there no item for `SPPOS-400007`" has an answer, and they take no part in
matching. `cat_sku_resolution` was rebuilt to ignore them.

Code 400 now holds exactly the two required products, correctly separate:

| | |
|---|---|
| `WLPOS-400001` | Premium Brooch |
| `WLPOS-400002` | Premium Stone Brooch |

Both numerics resolve cleanly. **No numeric in the catalogue is ambiguous any
more** — down from 5.

The importer carries the rule as a pattern, so a re-run on the Real Sheet
excludes the series rather than a list of 21 strings.

#### Capitalisation and spacing

Already harmless — `tokenise` lower-cases, folds accents, strips punctuation
and collapses runs of whitespace before anything compares two names. Now
tested explicitly: `Premium Brooch` / `premium brooch`, doubled and trailing
spaces, hyphenation, `Frappé` / `Frappe`. And tested on the other side too:
`Premium Brooch` against `Premium Stone Brooch` stays DIFFERENT_PRODUCTS,
because formatting tolerance must not reach past formatting.

#### The three decided pairs

`cat_identity_decisions` records a verdict a person settled. The reconciler
reads it **in place of** its own comparison and keeps both in the evidence
trail, so a report can always say which produced a merge.

| numeric | | |
|---|---|---|
| `100033` | Pastel Modal / Pastel Queen | one item |
| `110003` | Caribbean Green / Caribbean Cotton | one item |
| `110004` | Chocolate Cocoa / Chocolate Cotton | one item |

#### `Plain Bamboo` → Bamboo / Scarf (210)

`wh_ledger_kind_rules` holds what a ledger kind means where it could not be
learned — and `plain bamboo` could not, because every design under it exists
as a Scarf, a Scarf Set and an Innercap, so no name of that kind ever
resolved unaided and there was nothing to count. The reason is recorded with
the rule: Scarf Set products carry the word "Set", so a Plain Bamboo name
without it is the standalone scarf.

Applied **by kind, not by name list** — a rule matches when its words are
contained in the ledger name's kind words, so `Pure Pearl Plain Bamboo`
(whose kind reads `bamboo plain pure`) is covered without being enumerated.

#### After it all

| | before | after |
|---|---|---|
| canonical items | 218 | **194** |
| merged duplicates (kept) | 164 | 167 |
| excluded records (kept) | — | 21 |
| SKU strings stored | 382 | **382** |
| ambiguous numerics | 5 | **0** |

### Two faults this pass found in my own matching

Both were caught by re-reading the output rather than by a test, and both
would have been wrong in the ledger.

**Narrowing was promoting weak candidates.** The "an item can only be what
one ledger name means" pass removed candidates already spoken for — and then
treated whatever survived as a match. It mapped "Black Hijab Pins Magnetic"
to the **Black Bamboo Scarf Set**, because once the scarf and inner cap were
claimed the set was the only Black thing left, and `Black` is the only word
the two names share. Worse, "Rose Gold Pins Magnetic" and "Rose Petals --
Chiffon" were both promoted onto the *same* item — exactly what the pass
exists to prevent. Being the last candidate standing is not evidence;
narrowing may now shorten a list but never strengthen what remains.

**An exact-key lookup missed a rule over one extra word.** `Pure Pearl Plain
Bamboo` produces the kind words `bamboo plain pure`, which did not equal
`bamboo plain`, leaving 310 ledger rows undecided for no reason.

### Step 17 — history gets somewhere to hang · `0060_ledger_name_decisions.sql`

Nine names were left. All nine are now decided, and the decisions are **data**
— `wh_ledger_name_decisions`, keyed on the ledger name and referring to items
by **SKU rather than uuid**, because a uuid differs in every database and a
decision seeded by id would only apply where it was written. By SKU, a
rehearsal genuinely rehearses the production decision.

**Four states, deliberately distinct:**

| | |
|---|---|
| **active** | on sale; appears in pickers |
| **retired** | was a product, is not sold now. **Its history and balance are real and counted.** |
| **excluded** | was never a warehouse item. Kept for audit, out of matching. |
| **merged** | a duplicate, folded into another item |

#### Six historical products, created as retired

Their Material and Category come from the sheet's **own items tab**, which
splits each Description into Colour / Kind / Material — the business's own
classification, not an inference from the name:

| ledger name | sheet says | → | rows / net |
|---|---|---|---|
| Black Hijab Pins Magnetic | Kind `Pins`, Material `Magnetic` | Accessories / Accessories · `WLS-400022` | 178 / 528 |
| Gold Hijab Pins Magnetic | same | `WLS-400023` | 14 / 868 |
| Rose Gold Pins Magnetic | same | `WLS-400024` | 15 / 851 |
| Silver Hijab Pins Magnetic | same | `WLS-400025` | 13 / 867 |
| Zircons tones -- Brooch | Material `Brooch` | `WLS-400026` | 3 / 14 |
| Beige Innercap -- | Kind `Innercap`, Material `--` | Bamboo / Innercap · `WLS-220027` | 14 / 189 |

Accessories / Accessories is not a default — it is where the catalogue
already puts a brooch: the ledger name `Plain -- Brooch` resolves to
`WLPOS-400001` "Premium Brooch" unaided. This follows that precedent rather
than setting one.

`Beige Innercap --` has **no** material in the sheet (`--`), so it was taken
from the rest of its family: `White Innercap --` and `Black Innercap --` both
resolve to Bamboo / Innercap unaided, two of two. It is created as a
*distinct* item because no Beige inner cap exists in the catalogue — the
nearest shades are Vanilla and Frappé and neither is confirmable from a name.

**`Zircons tones -- Brooch` was not merged into Premium Stone Brooch**, though
a zircon is a stone and they may well be the same product. The names do not
prove it, and a merge is not reversible in the balances.

**No excluded record was revived.** Each new item took a **freshly generated**
SKU from its pair's counter, through the same allocator everything else uses.
The 21 `SPPOS-400` rows stay excluded and stay out of matching — which is
exactly why the SKU is generated here rather than taken from a source file.

#### Two excluded, with their source rows kept

`Worood Gift Package Bag` (Kind `Package`, Material `Bag` — packaging, not
inventory) and `TEST Printed Cotton` (one row dated 16 Nov 2026 posting 400
into WH-01 and never moving again).

#### One approved match

`Beaux Blue rectangle Silk` → `Beau bleu Silk Scarf`, recorded so it no longer
rests on the category rule.

### Row accounting, which the coverage figure now reconciles to

A percentage nobody can tie back to the source is not a coverage figure, so
the run adds up:

```
  rows under a name                      35495
  rows with no item name                    25
  rows staged                            35520   accounted for in full
```

The 25 are ledger rows carrying **no item name at all** — they move nothing
identifiable and no mapping could ever cover them. They were being silently
skipped from the denominator; now they are counted and named.

### Step 18 — the SKU rule, verified rather than asserted

The rule — a SKU takes the code of its **own Material + Category combination**,
never a general one — was already implemented correctly. `create()` resolves
the pair from the category, reads `cat_categories.sku_code`, and allocates from
*that* combination's counter; there is no hardcoded code anywhere in
`modules/catalogue/` or `migration/`.

But "I checked and it looks right" is not evidence, so it is now a property
test over **every** combination: create one item in each of the nine pairs and
assert each is numbered under its own code, that each counter moved by exactly
one, that none restarted at 001, and that the counts are not one global run.

| | |
|---|---|
| Modal / Printed Modal | `WLS-100057` |
| Modal / Plain Modal | `WLS-110024` |
| Bamboo / Scarf Set | `WLS-200026` |
| Bamboo / Scarf | `WLS-210036` |
| Bamboo / Innercap | `WLS-220027` |
| Silk / Rectangle Scarf | `WLS-310018` |
| Silk / Square Silk Scarf | `WLS-320019` |
| Silk / Mitzah | `WLS-330004` |
| Accessories / Accessories | `WLS-400022` |

**A material code is not a SKU code**, and that is asserted too: Silk is
material 3 and owns three combination codes — 310, 320, 330 — none of which is
"3". `cat_materials.code` only proposes which hundred a new combination is
allocated from; the three digits a SKU carries belong to the pair.

### Step 19 — Chiffon and Satin, and the attribute the source will not give

Both are Materials in the sheet's own items tab, so both are now Materials,
with codes **5** and **6** taken from the existing allocator — which never
renumbers and only ever takes the next free number. Neither 5 nor 6 is a SKU
code and neither ever will be.

**No categories were created under them, and no items.** All seven Chiffon and
Satin rows carry Kind `--` — the sheet's own marker for "not stated", confirmed
by their item codes, whose kind segment is `AA`, the Keys code for `--`:

| | |
|---|---|
| Satin | `Golden Rose -- Satin`, `Bloom -- Satin`, `Icy Blossoms -- Satin`, `Azalea Package Satin` (item code `#N/A`) |
| Chiffon | `Bella -- Chiffon`, `Pearla -- Chiffon`, `Rose Petals -- Chiffon` |

A category cannot be read off a name that does not contain one. Choosing one
would be inventing exactly the attribute the source declines to give, so the
materials exist, **no combination code is allocated**, and `Rose Petals --
Chiffon` stays unresolved with its five rows accounted for and unmapped.

None of the Satin items has any ledger movement, so nothing is at stake there
today beyond the catalogue being complete.

### Step 20 — the 25 nameless rows, quarantined

Every one carries a date and nothing else — no item, no quantity, no place.
They are in `wh_import_quarantine` under `NO_ITEM_NAME` with all their cells,
which is where every other undecidable row goes and which the reconciliation
gate already counts.

**Quarantined, not excluded.** Exclusion says a thing was never stock; this
says it needs a person.

### Step 21 — legacy approvals · `wh_approvals_legacy`

Built, isolated, and `wh_approvals` is **untouched** — same constraints, same
behaviour, still 0 rows.

The legacy table records rather than authorises, which is why it carries no
self-approval constraint and no foreign keys into the warehouse domain: the
rows it refers to may have been edited years ago, and a history that refuses
to load because its subject is gone is not a history. Identities are kept as
the sheet's own text with a **nullable** `core_users` link filled only where an
email matches an account that exists now — null is the honest answer for
somebody who has left.

Imported: 1 row, self-approved, linkable to 0 accounts (the scratch database
has no users). `self_approved` is stored as a column, because how often it
happened is the kind of thing somebody will want to ask.

### Step 22 — `Unclassified` · `0062_unclassified_category.sql`

Seven items carried Kind `--` — the sheet's marker for "not stated" — and had
nowhere to go, because every category in the catalogue names a real product
shape and none could be chosen without inventing the attribute the source
declines to give. `Unclassified` is that answer made explicit: it says *the
category is not known*, which is a different and more honest thing than filing
a chiffon scarf under Square Silk Scarf because something had to be picked.

**It is a real category, not a null.** A nullable category would make
"unknown" indistinguishable from "nobody has filled this in", and would unpick
the composite foreign key that guarantees an item's category belongs to its
material. It also has to be a category because of SKUs: the three digits
belong to a Material + Category *pair*, so without a pair there is no code, no
counter, and those seven items could never be numbered at all.

**It is per material and never shared.**

| combination | code | counter |
|---|---|---|
| Chiffon / Unclassified | **500** | starts at 1 |
| Satin / Unclassified | **600** | starts at 1 |

A single shared "unclassified" code across materials would collapse the one
job the first three digits do — saying which material it is. Both codes came
from the existing allocator, expressed in the migration as the same SQL rule
the service applies, so the migration cannot disagree with it about how a code
is chosen and no existing code could be taken.

They start at 1 because nothing live uses them, unlike the nine seeded from
the Shopify export which each had to carry on past its highest existing
number. The suite asserts both halves of that.

**`is_unclassified` is a flag, not a name match**, so no screen has to compare
strings, and a unique partial index allows at most one per material. The
category list sorts it **last**: a picker that offers "I do not know" at the
top invites it as the path of least resistance, which is the one thing it must
not be.

#### The seven, created retired

| | SKU | |
|---|---|---|
| `Rose Petals -- Chiffon` | `WLS-500003` | 5 ledger rows, net 15, preserved |
| `Bella -- Chiffon` | `WLS-500001` | no ledger movement |
| `Pearla -- Chiffon` | `WLS-500002` | no ledger movement |
| `Golden Rose -- Satin` | `WLS-600003` | no ledger movement |
| `Bloom -- Satin` | `WLS-600002` | no ledger movement |
| `Icy Blossoms -- Satin` | `WLS-600004` | no ledger movement |
| `Azalea Package Satin` | `WLS-600001` | Kind `Package`; its own item code is `#N/A` |

Retired because only one has ever moved stock and none appears in the Shopify
export — catalogue rows somebody made and, mostly, never used. It is the
reversible reading: an item wrongly retired is a line somebody asks about, an
item wrongly active is offered in every picker as something to receive stock
against. **If any of these are actually on sale, un-retiring one is a single
update.**

**The source Kind survives the mapping.** `legacy_item_code` carries the
sheet's own computed code — `67AA05` for Rose Petals, whose middle segment
`AA` *is* the Kind `--` — and the merge note records the Kind and Material as
the sheet wrote them. Without that, filing an item under Unclassified would
lose the fact that the source said "not stated" rather than saying nothing.

### Every ledger name now resolves

| | names | ledger rows |
|---|---|---|
| **MATCH** | **178** | **35,493** |
| `EXCLUDE` — decided, not stock | 2 | 2 |
| unresolved | **0** | **0** |
| quarantined, no item name | — | 25 |
| | **180** | **35,520** |

### The ledger and its projection · `0063_inventory_ledger.sql`

**`wh_movements` and `wh_balances` did not exist until now.** That was the
central gap, and it is why the reconciliation gate has reported BLOCKED since
its first run: its second check is *"Every balance, item by item and place by
place, Sheet vs `wh_balances`"*, and the table was not there. It could not be
— every column keys on an item, and there was no Item Master.

Built to §2.2: append-only movements, a projection maintained by trigger in
the same transaction, `location_key` so the primary key works for warehouses
with no locations, and negative stock permitted because the business runs that
way.

Three things the schema refuses outright: a movement that moves nothing, one
that moves both ways at once, and a location belonging to a different
warehouse than the movement names.

And the piece the whole backfill turns on:

```sql
CREATE UNIQUE INDEX wh_movements_source_idx
  ON wh_movements (source_spreadsheet_id, source_tab, source_row)
  WHERE source_row IS NOT NULL;
```

Every imported movement carries the spreadsheet, tab and row it came from.
That is both the traceability and the idempotency key.

> **Superseded by migration 0083.** The row number is traceability but it is
> *not* an idempotency key, because the warehouse back-fills rows into the
> middle of the ledger and everything below them shifts down. Over the 5,009
> rows dated 1–8 December, 995 sat at a number the earlier extract also had
> but holding different content, and 902 of those already had a movement
> posted against them — so on this index a re-import would have skipped 902
> genuine movements in silence. Identity is now the row's *content*
> (`wh_movements_content_idx`), and this index survives as the non-unique
> `wh_movements_source_row_idx`, for tracing a figure back to a line in the
> workbook and nothing more.

`wh_rebuild_balances()` rebuilds the projection in one pass — the plan says
the backfill loads with the trigger disabled and rebuilds at the end, and
writing it as a function means the reconciliation checks the projection with
*the same arithmetic* rather than a second implementation of it.

### The physical backfill · `migration/backfill-ledger.ts`

Report by default; writing takes `--apply`.

**Nothing in it is tuned to a workbook.** Tabs are named by the operator.
Columns are found by header name, with the positional map as a fallback that
is reported when used. Rows are whatever the tab contains. Items, warehouses
and locations are resolved by lookup, so anything unknown is reported, never
invented. No row count, product name, date or quantity is hard-coded.

**Duplicate policy, stated and not negotiable by the data:**

- the same source row imports once — the unique index makes a re-run *resume*;
- content-identical rows from **different** source rows all import, because a
  warehouse genuinely receives the same thing twice in a day and collapsing
  them would destroy stock;
- overlapping tabs are never merged. Only the tabs named are read, and the
  report measures cross-tab overlap first so the choice is made on evidence.

**A row with no identifiable product is never imported and never given a
placeholder.** It is skipped, counted, and listed with its tab, row, reason
and original values.

### The Pre-Backfill Report

Generated from the actual selected workbook, writing nothing: spreadsheet
identity and tabs; detected headers and the column mapping derived from them;
rows per tab; rows ready; every skipped row with its exact reason; item
matching results and unresolved names; duplicate findings and the policy;
expected movements, items, places, quantities and date span; and a risks
section that names missing required columns, unresolved names, unknown
warehouses and locations, unreadable dates and cross-tab overlap.

### The gate passes, for the first time

Rehearsal against the staged Test Sheet — **not a production figure**:

| | |
|---|---|
| ready to import | 35,063 |
| skipped, every one reported | 457 |
| imported | 35,063, 0 failed |
| balance rows built | 1,638 |
| **re-run immediately** | **0 imported, 35,063 `ALREADY_IMPORTED`** |

```
[PASS] Balances, item by item and place by place
       35063 movements, net 46435; the projection agrees with the ledger at
       every place, and all 35063 movements traceable to a staged row match
       the quantities in that row
```

### Running it against a real workbook

`extract.ts --spreadsheet=<id>` points one run at a different workbook without
touching the deployment's configuration, so the running application keeps
reading what it always read. The run records which workbook it read.

The operational workflow is in **`BACKFILL_RUNBOOK.md`**.

### Quality, normalised · `0064_quality_domain.sql`

The last BLOCKED check, and §2.5 is blunt about why it mattered: *"the whole
quality cycle is read-modify-write on a JSON blob. That is the one place in
this domain where concurrent writes genuinely corrupt data today — two people
confirming rounds on the same batch, last write wins, the other's count
gone."*

Four tables, and the corruption is fixed by construction: two people
confirming *different* rounds now touch different rows, and two confirming the
*same* round collide on a key instead of silently overwriting each other. The
suite proves both.

`got` is nullable, deliberately — **not yet counted is not the same as counted
zero**, a distinction the blob could not make.

The status is a **view**, per the plan: *"Derived status stays derived …
That becomes a view or a generated column, not a stored field anybody can
set."* Only `New` and `Cancelled` are ever stored; `With quality`, `Waiting
for warehouse` and `Complete` are computed. There is no column to set wrongly,
and the suite asserts that too.

#### Two things the rehearsal exposed that no fixture would have

**The stored round status is `"done"`.** `qc.service.ts` writes `Confirmed`,
so a vocabulary read off the service alone rejected every round in the live
blob. `normaliseQcRoundStatus` folds the spellings and returns an unknown word
*unchanged* so the caller refuses it rather than guessing.

**A round's lines are under `dist`, not `lines`.** Reading only `lines` found
every round and none of its contents — worse than finding nothing, because the
batch would have imported looking complete.

### Phase 4 — all five checks now run

`reconcile.ts` reports **zero BLOCKED** for the first time.

| check | |
|---|---|
| 1. Row accounting | PASS |
| 2. **Balances, item by item and place by place** | PASS — the cutover gate |
| 3. Serial continuity | PASS |
| 4. Job order totals against their batches | PASS |
| 5. QC batch derived status | PASS |
| *extra:* references and vocabulary | PASS |
| *extra:* quarantine is empty | **FAIL — 31 rows await a decision** |

The remaining FAIL is correct behaviour, not a defect: 25 nameless ledger
rows, 5 no-probe rows and 1 duplicate key are waiting for decisions, and a
gate that passed while rows awaited a decision would not be a gate.

**Check 5 needed its meaning pinned down.** The status is a view over the
numbers precisely so it cannot disagree with them, so comparing the view to
itself proves nothing. What it checks instead is that the numbers underneath
are coherent: nothing handed back and written off exceeds what was counted, no
hand-back names an item the batch never held, and a batch reading `Complete`
genuinely has nothing outstanding.

#### A real defect found in the gate itself

Row accounting was reporting `0 staged, 460 loaded` for every rolls tab —
reading as though 460 rows had appeared from nowhere. The domain was fine; the
check picked **the newest import run**, and the newest run was the legacy-tab
investigation, which stages only `Old Inventory`. It now picks the newest run
that actually staged the tabs the domain was built from, and `--run=` always
wins. Fixing it turned the check from FAIL to PASS.

### Phase 5 — reviewed, not started

**`PHASE5_READINESS.md`** inventories all **101 endpoints across 15 services**
— 54 reads, 46 writes — against the tables each needs.

**Every table the module needs now exists.** That was not true until 0063 and
0064. What is missing is not schema:

1. a read path that answers from the domain tables instead of the Sheet;
2. a write path that posts in a transaction instead of queueing to
   `wh_sheet_events`;
3. item creation, which still lets the sheet's formulas compute the code.

Orders turn out to need no table of their own — an order is ledger rows
sharing a reference and patch, and both are columns on `wh_movements`.

The proposed approach keeps the Sheet available throughout: both
implementations behind one interface, then a **comparison mode** that answers
from the Sheet, asks PostgreSQL the same question and logs every disagreement
without affecting the response. Given how much of this domain lives in
spreadsheet formulas rather than in code, that is the only honest way to find
out what the module really does before trusting a rewrite of it.

**Nothing has been switched, and no service reads PostgreSQL for warehouse
domain data.**

### For review · `docs/warehouse-migration/review/`

| file | |
|---|---|
| `canonical-items.csv` | the Item Master — **207** rows (194 active, 13 retired), each with every SKU it answers to and its state |
| `sku-merge-groups.csv` | the **167** merges, with evidence and source file/row for each |
| `excluded-records.csv` | the **21** kept-but-excluded `SPPOS-400` records and why |
| `numeric-collisions.csv` | **empty** — no numeric is ambiguous any more |
| `old-inventory-date-disagreements.csv` | the 2,832 rows agreeing on everything but the day, with both source row numbers |
| `old-inventory-only.csv` | 23,784 movements the ledger has never held |
| `ledger-only.csv` | 30,377 movements `Old Inventory` has never held |
| `old-inventory-conflicts.csv` | 16 rows: same item, place and day, different quantities |
| `old-inventory-per-item.csv` | the split per item, all 180 |
| `ledger-name-mapping.csv` | every ledger name discovered, its candidates and the reasoning |

### Not built, and deliberately

**No HTTP controller and no admin UI.** The catalogue services are complete
and tested, but exposing them means permission keys, hub-registry entries and
a frontend contract — portal surface added while the Google Sheet is still the
source of truth and before the catalogue has been reviewed. That is a separate
step and a better one to take when the catalogue is being populated for real.
Say the word and it is a short piece of work.

## The two SKU files, reconciled

Both files were read as they are, nothing was rewritten, and no mapping was
invented. Every original SKU string is preserved verbatim.

### What they actually contain

| | `products_with_sku (1).csv` | `SKUs for Event (3) Final.xlsx` |
|---|---|---|
| rows | 175 | 216 (two sheets) |
| prefixes | `WGS-` ×174 | `WLPOS-` ×187, `SPPOS-` ×29 |
| numeric part | 6 digits ×174 | 6 digits ×216 |
| malformed | 1 | 0 |

**The existing Shopify SKUs already use the new scheme.** Not approximately —
exactly. Every numeric in the CSV decomposes as `XXX` + `YYY` where `XXX` is
one of the nine codes in the Material + Category table, and the three-digit
`YYY` runs from 001 upward within each block. The only thing `WLS-XXXYYY`
changes is the three letters in front.

| block | Material / Category | CSV | event file | highest count seen |
|---|---|---|---|---|
| 100 | Modal / Printed Modal | 53 | 55 | **055** |
| 110 | Modal / Plain Modal | 21 | 23 | **023** |
| 200 | Bamboo / Scarf Set | 25 | 25 | **025** |
| 210 | Bamboo / Scarf | 18 | 25 | **025** |
| 220 | Bamboo / Innercap | 19 | 25 | **026** |
| 310 | Silk / Rectangle Scarf | 17 | 17 | **017** |
| 320 | Silk / Square Silk Scarf | 18 | 15 | **018** |
| 330 | Silk / Mitzah | 3 | — | **003** |
| 400 | Accessories / Accessories | — | 31 | **021** |

### Numeric identifiers do match across the files — with one exception

Of the event file's rows, **167 share a numeric identifier with a CSV row**.
Checked by name rather than assumed: **157 are plainly the same item**, and
the 10 that differ are typographical, not substantive —
`Suger`/`Sugar`, `Raspherry`/`Raspberry`, `Marshamllow`/`Marshmallow`,
`Star Fall`/`Starfall`, `Royal Azur`/`Royal Azure`,
`Olive Sunny Days`/`Sunny Days In Olive`. In blocks 100–330 the numeric is a
reliable key.

**Block 400 is the exception, and it is a real one.** Inside it the prefix is
load-bearing:

- `SPPOS-400001` is "Alaria – THE LUCKY FIND"
- `WLPOS-400001` is "Premium Brooch"

Two unrelated items on one number, told apart only by their prefix. The same
holds for `400002`. **Matching on the numeric alone would merge them.** No
merge was performed.

### Other defects found, none corrected

- **One malformed SKU**: "The Deluxe Five - Bamboo" carries `'50` — a leading
  apostrophe and a two-digit number. Its Type and Tags are empty too.
- **`SPPOS-400014` … `400021` appear twice**, once on each sheet of the event
  file, identical both times. Sheet2 looks like a continuation that repeats
  the tail of Sheet1.
- **Unused counts inside otherwise contiguous blocks** — 110 is missing 15 and
  16; 210 and 220 are each missing 4, 5, 6, 8, 15, 16, 18. The event file
  fills several of these, so they are items absent from the CSV rather than
  gaps in the numbering.
- **`Type` disagrees with the block** in places — `WGS-220009` "Earth Mist
  Bamboo Inner Cap" has Type `Bamboo` where its siblings have `Innercaps`.
  `Type` is Shopify's own taxonomy and is not the same axis as Material +
  Category; it is not evidence against the block.

### The conflict that needs your decision

**A `WLS-` counter starting at 001 would collide in all nine blocks**, because
the blocks are already populated 001-upward by live Shopify SKUs. `WLS-100001`
is "Althea Modal Scarf" today, under the prefix `WGS-`.

Three ways out, and the choice is yours:

1. **Continue the existing sequence per block** — the next Modal/Printed is
   `WLS-100056`. One numbering, two prefixes; `WGS-` and `WLS-` never collide
   because the number is never reused. The counters would be seeded from the
   files the way the serial counters were seeded from the sheet.
2. **Start `WLS-` at a reserved offset** — say 500 within each block — so old
   and new are distinguishable at a glance. Costs the three-digit limit: 500
   numbers per combination instead of 999.
3. **Treat the prefix as part of the key**, so `WLS-100001` and `WGS-100001`
   are different SKUs. Cheapest to build and the most likely to be misread by
   a person holding two labels.

**I have not chosen, and no counter has been seeded.** Option 1 preserves the
property the data already has — that a number identifies an item — which
options 2 and 3 both give up. Note that whichever is chosen, **block 400
already contains a collision of its own** (`SPPOS-400001` vs `WLPOS-400001`)
that predates this scheme and needs resolving separately.

## The current Item Code, and what depends on it

Traced before proposing any replacement. The footprint is narrower than
expected, and in one place more physical.

**The Item Code is not the key to anything.** `Creating New Item` column H is
`=E&F&G` — the colour, kind and material codes from `Keys`, concatenated.
Column I, the Description (`=B&" "&C&" "&D`), is what the ledger stores in
`Item Name`, and **the ledger joins to the catalogue by that name alone**.
Every picker in the portal selects by name and shows the code as a hint.

| Where | Uses the code | Uses the name |
|---|---|---|
| Identification and lookup | no | **yes** — the ledger's only key |
| Shopify matching | **nothing at all** | no |
| Receiving / issuing | no | yes |
| Rolls and stock | no (rolls have their own codes) | yes |
| Sheets integration | written by formula, never by us | yes |
| Reports and dashboards | no | yes |
| Frontend forms and search | shown as a hint | **selected by** |
| **Printed QR labels** | **yes — this is what the QR encodes** | shown beside it |

Two consequences worth stating plainly:

1. **There is no Shopify link to preserve, because none exists.** The only
   `sku` in the codebase is `sd_order_line_items.sku`, captured verbatim from
   Shopify orders and never joined to a warehouse item. The new Item Master
   does not migrate an item↔SKU relationship; it **creates the first one**.
2. **Changing the Item Code invalidates printed labels.** `apps/web/src/lib/qr.ts`
   encodes the item code and nothing else — deliberately, so a scanner gets
   something lookup-able rather than a URL. Every label already in the
   warehouse carries the old code. Whatever replaces it, the old code has to
   stay resolvable, which argues for keeping it as a column rather than
   overwriting it.

## Checks actually run

| Check | Result |
|---|---|
| `migrate.ts`, 0001 → 0056, empty database | 56 applied, clean |
| `tsc --noEmit` / `npm run build` | clean / ok |
| Extract against the Test Sheet | 37,240 rows, 21 tabs, ~50s |
| Transform | 13 tables, 1 quarantined |
| Serial seeding | 7 series |
| Reconciliation | 4 pass, 1 fail, 2 blocked — NOT READY |
| `test/warehouse-foundation.test.ts` | 48/48 |
| `test/warehouse-extract.test.ts` | 42/42 |
| `test/warehouse-item-names.test.ts` | 35/35 |
| `test/warehouse-transform.test.ts` | 60/60 |
| `test/warehouse-serials.test.ts` | 25/25 |
| `test/warehouse-reconcile.test.ts` | 27/27 |
| `test/warehouse-views.test.ts` | 27/27 |
| `test/warehouse-rolls-catalogue.test.ts` | 13/13 |
| `test/warehouse-item-master.test.ts` | 104/104 |
| `test/warehouse-item-identity.test.ts` | 53/53 |
| `test/warehouse-backfill.test.ts` | 29/29 |
| `test/warehouse-qc.test.ts` | 28/28 |
| Legacy tab investigation (3 tabs, ~122k grid rows) | staging only, nothing imported |
| SKU import, report mode then `--apply` | 382 adopted, 0 failed |
| Identity reconciliation, then historical items | 167 merged, 21 excluded, 6 retired created → 200 items |
| Ledger name mapping | **180 of 180** names resolved, nothing written |

**491 assertions, all passing on a fresh database (`wh_verify11`) in any
order**, after 0001 → 0064 applied clean to it.

Two suites are fault-injected, per §6a.1's requirement that a rehearsal proves
the suite catches deliberately injected faults:

- reverting the three seed faults turns 6 foundation assertions red;
- the reconciliation suite injects each fault the gate exists to catch — a lost
  row, a counter that would re-issue a number, a job order disagreeing with its
  batches, a status outside the vocabulary — and checks the **exit code**, so a
  gate that reports a failure and exits 0 cannot pass.

Where the Test Sheet cannot exercise something, a fixture does. Every job order
in it has exactly one batch, so the receipts view's running total is never more
than its first row; a window function that reset per row would have passed
unnoticed against real data.

`npm test` (the main suite) was **not** run: it needs a live API server, Redis
and Shopify fixtures.

## Where the Item Master stands now

**Unblocked and built.** The material rule and the counter starting points
were decided, so steps 10 to 12 above are done: the schema, the generator, and
382 existing SKUs adopted without one of them being altered.

What still depends on a decision, and why each one is not something to guess:

1. **`Old Inventory`'s merge rule.** Its 23,784 unmatched movements stay in
   staging. Not imported, not discarded.
2. **33 ledger names, worth 5,463 rows.** The mapping report is done and 147
   names resolved; what is left needs decisions, and they fall into three
   shapes — one of which is a single question covering 23 of them. See the
   section below.
3. **The historical self-approval representation** (`wh_approvals_legacy`),
   proposed above and not built.

What remains keyed by `item_id`, and now has somewhere to point:

- `wh_movements` and `wh_balances` — the ledger, 35,520 rows staged and waiting
- `wh_qc_batches`, `wh_qc_lines`, `wh_qc_rounds`
- costing, dashboard, insights, reports, order lines

**What has now arrived, and what is still missing:**

| §6b input | Status |
|---|---|
| 1. the Items file with real items and their Shopify SKUs | **supplied** — both files read and reconciled above |
| 2. the Create New Items business logic | **supplied** — Material + Category + per-combination count |
| 3. the SKU generation rules and structure | **supplied**, but see the collision below |
| 4. the Materials logic — when an item needs one, the item↔material relationship, how material identifiers are generated | **supplied** — exactly one material per item, many items to one |

Both of the two answers that were outstanding have since been given, and both
are built:

1. **Where the `WLS-` counters start** — Option 1, continue each block's own
   sequence. Seeded 056 / 024 / 026 / 026 / 027 / 018 / 019 / 004 / 022 in
   `0057`, measured from the files rather than assumed.
2. **The Materials logic** — every item has exactly one material, many items
   to one material, enforced by `NOT NULL` plus the composite foreign key
   through the category. No null material, no default material, and no item
   assigned to an unrelated material to satisfy the constraint: creating one
   requires a real Material + Category pair, and a new pair gets its own
   persisted three-digit code.

So §6b is satisfied.

## Where this sits in the plan — and a correction

**The plan has no numbered steps 10, 16 or 19.** I have been using those
numbers for several rounds and they are not in either document. The honest
account:

- `WAREHOUSE_IMPLEMENTATION_PLAN.md` **§6. Migration plan** is organised as
  **Phases 1–6**: *"Phase 1 — schema"*, *"Phase 2 — extract"*, *"Phase 3 —
  transform and validate"*, *"Phase 3b — item name resolution"*, *"Phase 4 —
  reconciliation"*, *"Phase 5 — cutover"*, *"Phase 6 — cleanup"*.
- `WAREHOUSE_ARCHITECTURE.md` **§6a.1 "Isolation — everything before step 16
  is a rehearsal"** does use step numbers — *"steps 1–9 and 14 exercise the
  tooling; step 16 performs the migration"* — but **never enumerates them**.
  There is no list of steps 1–19 anywhere in either file.

The numbering came from your own first brief to me, which named "Step 10 —
Item Master", "Step 16 — Real Sheet" and "Step 19 — Cutover". Those are real
gates and I have respected them; they are just not quotable from the plan, and
I should have said so earlier rather than writing "step 16" as though the
document defined it.

### Current phase: Phase 3b, complete; Phase 4 partially

**Phase 3b — item name resolution.** The plan says of it:

> *"Its own step because it is the one that can lose data (§1.2). Every
> distinct `itemName` in the ledger is listed with its row count and net
> balance impact, matched against the items sheet, and the unmatched ones come
> to you as a decision list — match, create-retired, or exclude. The
> resolution map is stored, so a re-run is deterministic and the decisions are
> not made twice."*

Done, for the Test Sheet: 177 of 180 names resolved, 2 excluded, 1 unresolved,
decisions stored in `wh_ledger_name_decisions`, re-runs converge. The plan
adds:

> *"Until the Item Master is agreed, this phase runs in **report mode only**:
> it produces the list, it writes no items."*

The Item Master is now agreed, which is why items could be written.

**Phase 4 — reconciliation.** Five checks, and the plan is explicit about the
one that gates everything:

> *"2. **Every balance, item by item and place by place, Sheet vs
> `wh_balances`.** Zero differences, or the cutover does not happen"*

That check is **BLOCKED and always has been**, because `wh_balances` does not
exist yet — it cannot, until movements are posted, which is the backfill. Four
of the five checks pass; this one and the QC derived-status check report
BLOCKED and the gate exits non-zero.

### Why this phase has taken several rounds

Not drift — each round turned on a decision only you could make, and each
answer changed the shape of what came next:

1. The Item Master had no files, so nothing keyed on `item_id` could be built.
2. The files arrived and showed the existing SKUs *already* used the new
   scheme, so the counters could not start at 001.
3. One item per SKU turned out to be wrong: `WGS-100001` and `WLPOS-100001`
   are one scarf, so identity had to move off the SKU.
4. Merging on the numeric alone would have merged a scarf into a brooch, so
   the verification rules had to exist before any merge.
5. The unresolved residue needed judgements about real products — this round.

Three faults in my own matching were found and fixed along the way, each of
which would have been wrong in the ledger: narrowing promoting weak candidates
(magnetic pins onto a bamboo scarf set), `Rayan` fuzzy-matching `Bayan`, and
an exact-key rule lookup missing over one extra word.

### What remains before backfill

| | |
|---|---|
| 1 | the `Old Inventory` merge rule — see below |
| 2 | `Rose Petals -- Chiffon`, pending the Chiffon categories |
| 3 | the 25 quarantined nameless rows need a disposition |
| 4 | **the Real Sheet**, which the plan says is *"requested at the backfill stage and not before"* |
| 5 | `wh_movements` / `wh_balances` themselves — not yet built, because they are the backfill |

### What remains before application cutover

Everything above, then Phase 5, whose six steps the plan lists exactly:
announce a freeze and set the Apps Script read-only; final incremental
extract; reconciliation re-run, clean; deploy the Postgres-backed module;
smoke test the nine core flows; remove the Apps Script and revoke the service
account's sheet access.

Step 4 of that — *"Deploy the Postgres-backed module"* — is the largest piece
of unwritten work: every Warehouse service still reads the Sheet.

### What reads from where, today

**Still Google Sheets** — all warehouse domain data. `transactions`, `rolls`,
`stages`, `qc`, `returns`, `orders`, `documents`, `items`, `dashboard`,
`insights`, `reports` and `costing` all read through `WarehouseSheetClient` /
`WarehouseReaderService`. Nothing in the running portal reads inventory from
PostgreSQL.

**Already PostgreSQL** — the platform tables from 0047 and earlier: the write
queue `wh_sheet_events`, `wh_cache`, `wh_approvals`, attachments, audit, plus
all of `core_`.

**New, PostgreSQL, not yet wired to the portal** — everything built in this
migration: `cat_*`, the `wh_*` domain tables from 0052–0056, the staging
tables, `wh_approvals_legacy`. Populated and tested, but **no controller reads
them**, which is deliberate: wiring them up is Phase 5 step 4 and only becomes
safe once the data is in and reconciled.

## Old Inventory — the reconciliation report

Read-only. Nothing imported, merged, discarded or resolved. Full CSVs in
`review/`, with source row numbers on every comparison.

### First, a correction

I previously reported **3,216** rows agreeing on everything but the day. The
precise figure, comparing on item, both quantities, warehouse, location *and*
transaction kind, is **2,832**. The earlier number came from a coarser key.

### Where the two tabs stand

| | rows | net |
|---|---:|---:|
| exact matches (item, qty, place **and** day) | 2,833 | 20,581 |
| same movement, different day | 2,832 | −8,718 |
| in `Old Inventory` only | 23,784 | 28,617 |
| in the current ledger only | 30,377 | 36,372 |
| | | |
| `Old Inventory` total | 29,449 | 40,480 |
| current ledger total | 35,495 | 49,064 |

Coverage: the ledger runs 2026-04-11 → 11-29, `Old Inventory` 2026-01-09 →
12-10. No undated rows on either side.

Also found: **16 rows where the two tabs disagree outright** — same item,
place and day, different quantities. Those are not one tab failing to know
about a movement; they are the two tabs contradicting each other, and they are
listed individually.

A caveat that matters for reading any of the above: both tabs contain large
numbers of *internally identical* rows — 13,820 extra in `Old Inventory`,
16,739 in the ledger. Repeated movements are legitimate (the same item,
quantity and place on one day can genuinely happen twice), so the comparison
treats identical rows as interchangeable. "Exact matches" means each of those
2,833 rows has at least one twin, not that the multiset lines up.

### What each rule would do to the balances

Arithmetic, not a recommendation. The ledger alone is net **49,064**.

| rule | rows | net | vs ledger alone |
|---|---:|---:|---:|
| **A.** Ledger only | 35,495 | 49,064 | 0 |
| **B.** Ledger + Old-only | 59,279 | 77,681 | **+28,617** |
| **C.** B + the date disagreements | 62,111 | 68,963 | +19,899 |
| **D.** Everything from both | 64,944 | 89,544 | +40,480 |
| **E.** `Old Inventory` only | 29,449 | 40,480 | −8,584 |

- **A** drops every movement in the five months the ledger does not cover.
- **B** is the one that looks right and the one worth arguing about: it adds
  what only `Old Inventory` has and lets the ledger's date win on the 2,832
  disagreements.
- **C** counts each disagreeing movement twice.
- **D** counts the exact matches twice as well — shown for shape, not as a
  candidate.
- **E** drops 30,377 movements only the ledger has.

**No rule has been chosen and no date difference has been resolved.**

### The items most affected

`peacock printed cotton` (1,292 old-only), `velora printed cotton` (1,234),
`umbrea printed cotton` (1,129), `mariposa printed cotton` (916), `sira
printed cotton` (905). `darya printed cotton` is the outlier for date
disagreements at 557. Full per-item split in `old-inventory-per-item.csv`.

## The decisions waiting on you

### 1. The `Old Inventory` merge rule — the one blocking the backfill

Rule **B** (ledger + the 23,784 movements only `Old Inventory` holds) is the
obvious candidate. Two things to settle with it:

- should the ledger's date win on the **2,832** rows that agree on item,
  quantity, place and kind but not on the day?
- what to do with the **16** rows where the two tabs contradict each other
  outright — same item, place and day, different quantities.

Full detail and source row numbers in `review/old-inventory-*.csv`.

### 2. The 25 quarantined rows

Each carries a date and nothing else — no item, no quantity, no place. They
are in `wh_import_quarantine` under `NO_ITEM_NAME` with every cell preserved.
Almost certainly empty rows the sheet kept, but that is a call for somebody
who knows the sheet, and they are deliberately **quarantined rather than
excluded** until it is made.

### 3. Thirteen retired items — confirm the reading

Every historical item was created **retired**, because none appears in the
Shopify export and twelve of the thirteen have no ledger movement at all. If
any of them is actually on sale, say which and un-retiring is one update.

`Azalea Package Satin` is the one worth a second look: its Kind is `Package`
and its own item code is `#N/A`, so the sheet could not code it either.
Possibly packaging rather than stock, like `Worood Gift Package Bag` which you
excluded — though unlike that one it has no ledger movement either way.

## The standing gates

**The Real Sheet.** The plan: *"The Real Sheet is requested at the backfill
stage and not before."* Everything to date is a rehearsal against the Test
Sheet, and §6a.1 is explicit that no figure from it is a target or a baseline.

**Phase 4 reconciliation**, whose gating check the plan states as *"Every
balance, item by item and place by place, Sheet vs `wh_balances`. Zero
differences, or the cutover does not happen"* — still BLOCKED, because
`wh_balances` cannot exist until movements are posted, which is the backfill.
Four of five checks pass; the gate exits non-zero.

**Phase 5 cutover**, six steps, of which *"Deploy the Postgres-backed module"*
is the largest piece of unwritten work: every Warehouse service still reads
the Sheet.

No backfill has been run. Nothing has been written to either spreadsheet.
Production has not been touched. The Warehouse application still reads from
Google Sheets and has not been cut over.

---

## Step 23 — a decision record for quarantine · `0065_quarantine_dispositions.sql`

`reconcile.ts` said in its own comment that *"the run is not clean until it is
nil or every row in it has been decided"* — and there was no way to record
that a row **had** been decided. A row somebody had looked at, understood and
consciously set aside was indistinguishable from one nobody had opened, and
the only route to a green run was to delete the evidence. That is the exact
opposite of what quarantine is for.

`wh_quarantine_decisions` is keyed on **`(tab, source_row, reason)`**, not on
the quarantine row's id: ids belong to an import run and cascade away with
one, and this project re-extracts constantly. The key is a fact about the
source, so a decision survives a re-extract — the same reasoning that made
`wh_ledger_name_decisions` refer to items by SKU rather than uuid.

`rationale` and `decided_by` are NOT NULL with a non-blank CHECK. A
disposition with no reasoning is a row somebody clicked through, and in six
months it reads identically to one.

The vocabulary table carries **`closes_gate`**, and `DEFER` deliberately does
not close it. Without that column, recording a decision would be a way of
passing reconciliation by assertion.

The check is now **"Quarantine is decided"**. Five new assertions prove the
property the whole migration exists for: a row stops blocking the gate
**without being deleted**, `DEFER` still blocks, and a payload on a
non-importing disposition is refused.

### The 31, as the data actually reads

Four different problems, not one. Run `58630940`; a 32nd quarantined row
belongs to the read-only legacy-tab investigation run and is correctly not
counted.

| group | n | the evidence | needs a person? |
|---|---:|---|---|
| Scarves `NO_ITEM_NAME` 35439–35462 | 24 | contiguous trailing block; date only, qty 0, and column 15 holds the sheet's **own** `#N/A` from looking up a blank name — the signature of a formula dragged past the data | no — a documented rule |
| Scarves `NO_ITEM_NAME` 34248 | 1 | unlike the other 24: it has `WH-08`, kind `Transfer` and `Moataz`. An abandoned transfer | yes |
| Scarves `NO_PROBE_VALUE` ×4 | 4 | no date at all; qty 0; three carry a bare `526` | mostly no |
| `Creating New Item` 3479 | 1 | `Dusty blush` / `Printed` / `Bamboo`, no name, no code — an abandoned request, never stock | no |
| `Rolls Register` 427 | 1 | `R000197`, 76 m, 67.6 remaining, **In stock** | **yes — the only one with a non-zero quantity** |

Thirty of the thirty-one have a quantity of zero and move no balance however
they are decided. The roll is the one that can change a figure.

### What this does not block

The rehearsal backfill ran to completion with all 31 quarantined — 35,063
movements, 0 failed. The backfill skips quarantined rows by design. What the
31 block is the reconciliation gate, which the plan makes the precondition
for **cutover**, not for backfill.

### A correction worth recording

The plan's Phase 4 lists **five** checks. All five pass. "Quarantine is
decided" and "references and vocabulary" are **extra** checks this project
added, not plan requirements — a gate that only checks what it was told to
check is a gate with known holes, but it should not be described as the plan
demanding something it does not.

---

## Step 24 — the Phase 5 map · `MIGRATION_ROADMAP.md`

Screen → endpoint → what reads or writes Sheets today → the PostgreSQL
replacement → whether the frontend changes, for all 101 endpoints and all 13
screens.

**The finding that changes the estimate.** `PHASE5_READINESS.md` described
the write path as the queue draining to Google. Counted in the source, that
is **6 of 67 write call sites**. The other **61 write to
`WarehouseSheetClient` directly, on the request thread** — rolls 29, returns
12, stages 12, approvals 2, costing 2, documents 2, qc 2 — with no retry, no
`wh_sheet_events` row to inspect and no idempotency key. The direct writers
are the larger half and the harder one, and any estimate counting only the
queue is wrong by about a factor of ten. Both documents now say so.

**The frontend finding.** Across 8,561 lines of Warehouse frontend, exactly
**two** places are sheet-aware: the status banner at
`WarehouseDashboard.tsx:303–330` and the 3-second `post-status` poll at
`WarehousePost.tsx:80–101`. Both exist *because* the backend writes to a
spreadsheet, and both ship with the write-path cutover rather than before it —
until PostgreSQL is authoritative they are still telling the truth. Everything
else keeps its layout, components, workflows and API contracts.

### Verification this round

**496 assertions across 12 suites, 0 failing**, on fresh database
`wh_verify12`; migrations `0001`→`0065` applied clean; `tsc --noEmit` clean;
`npm run build` clean.

---

## Step 25 — the read contract · `read/warehouse-reader.ts`

Phase 5 step 2a. `WarehouseReaderService` had been the single place every
Warehouse service reads through since the module was written — already this
interface in all but name, with one implementation and no way to have a
second. This is the name.

An **abstract class**, not a TypeScript `interface`, because Nest resolves a
dependency by its runtime type and an interface has none. It is the contract
and the injection token at once, and one line in the module says which
implementation answers:

```ts
{ provide: WarehouseReader, useExisting: WarehouseReaderService }
```

`useExisting` rather than `useClass`: `WarehouseReaderService` holds the cache
revision logic, so a second instance would be a second cache racing the first.

Seven types that were inline or merely inferred now have names —
`CodingTables`, `WarehousePlace`, `MovementFilter`, `MovementRow`,
`PriorPosting` beside the two that already existed. `Balance` and
`WarehouseItem` are re-exported from the old path so none of the thirteen
files importing them had to change.

Thirteen consumers depend on the contract; none imports the Sheets class any
more. The Sheets implementation's bodies are untouched and it remains the only
implementation and the authoritative one.

### 109 assertions, written against the contract rather than the class

`warehouse-reader-contract.test.ts` names an implementation in exactly one
line. The sheet is faked from fixture rows — no Google call, no spreadsheet
read — so the expected answers are arithmetic rather than whatever the Test
Sheet happens to hold.

A type-check cannot make the claim that matters here. `tsc` proves the shapes
line up; it says nothing about whether the answers are the same. So the suite
pins the behaviours an extraction could silently lose: a **negative balance is
kept, not clamped**; retired warehouses are out of `balances()` and in
`balancesIncludingRetired()`; item names match with spacing normalised,
because the Description joins three cells and 216 items carry a double space;
an order matches with or without its leading `#`; the same reference under a
different kind is not a duplicate; and `movements` and `nextReceivingSerial`
are **never** cached — asserted by counting source reads, which is the only
way it is observable at all.

Three fixture faults the suite found by failing, all mine: the catalogue tab
has a blank row 1 before its headers, so the first item was being skipped; the
expected balance ignored the transfer out of the same place; and the
invalidation clauses read a cache that earlier clauses had already warmed, so
they were off by one for a reason that had nothing to do with invalidation.

### The wiring, checked where it cannot go stale

The first version read `design:paramtypes` and found every class with no
parameter types at all — `tsx` runs on esbuild, which does not implement
`emitDecoratorMetadata`. Reading `dist` instead would assert against whatever
was built last. So the declared types are read from the **source**, and
`tsc --noEmit` passing is what proves the name in it resolves to the real
contract.

The production build gives the direct confirmation, since `node dist/main.js`
is what actually runs:

```
dist/modules/warehouse/dashboard.service.js:266
  __metadata("design:paramtypes", [warehouse_reader_1.WarehouseReader])
```

**Nothing switched.** No endpoint reads PostgreSQL, no response shape moved,
no screen was touched, no write path begun. Comparison mode and the PostgreSQL
provider are steps 2b and 2c; when that provider arrives it joins this suite
as one more line, against exactly these assertions.

### Verification

**605 assertions across 13 suites, 0 failing** on `wh_verify12`;
`tsc --noEmit` clean; `npm run build` clean.

---

## Step 26 — the quarantine proposal, prepared not applied

`review/quarantine-decisions.proposed.json`. **29 proposed, 2 held back**,
generated from the rows themselves so every tab and row number is read rather
than typed — and the two held back were chosen by what their cells contain,
not by a row number written into the generator.

| rows | disposition | why |
|---:|---|---|
| 24 | `DISCARD_SHEET_ARTEFACT` | no item, no place, no kind, qty 0, and the row's own lookup reporting `#N/A` on a blank key |
| 4 | `DISCARD_SHEET_ARTEFACT` | no date at all, qty 0, abandoned |
| 1 | `DISCARD_SHEET_ARTEFACT` | an abandoned new-item request — not stock, and never was |

Held back: `Rolls Register` 427 (`R000197`, the only non-zero quantity) and
`Scarves Inventory` 34248 (carries `WH-08`, kind `Transfer`, and a person).

**Nothing applied.** A proposal is written by anybody; a decision is
somebody's, and `--decided-by=` is the act that turns one into the other. A
file applied without a name on it is refused rather than attributed to nobody.
All 31 rows and their source values are intact — applying a disposition never
modifies or deletes a quarantine row, which the reconcile suite asserts.

---

## Step 27 — PostgreSQL reads · `read/warehouse-pg.reader.ts`

Phase 5 step 2b. The second implementation of `WarehouseReader`, **wired to
nothing**: it is in no module's providers and no service resolves to it.
`WarehouseReaderService` remains the only bound provider and the only
authoritative source.

Twelve methods against `cat_items` / `cat_materials` / `cat_categories`,
`wh_balances`, `wh_movements`, `wh_warehouses` / `wh_locations` and
`wh_serials`. The item-name normalisation — collapse whitespace, trim,
lower-case — is the same rule, expressed in SQL, for the same reason: 216
items carry a double space because the Description is a join of three cells.

### `nextReceivingSerial()` — the separation, written down

Two operations, and this method is only the first:

| | |
|---|---|
| **read** | what the next serial *will be*. Advisory. No side effect. |
| **allocate** | take it, so nobody else can. A write. |

The Sheets implementation reads: it scans the ledger for the highest `R.O`
and adds one, touching nothing. The PostgreSQL one does the same against the
counter — a plain `SELECT` of `wh_serials.next_value`, **no `UPDATE`, no
`FOR UPDATE`, no lock**. Two reads return the same number and `next_value` is
unchanged, which the suite asserts by reading the counter either side.

That the read is advisory is not a defect introduced here; it is what the
method has always been, and two people receiving at the same moment both read
the same next serial today, in the Sheet. The fix belongs in the write path,
where §2.12 already specifies it — *"Serial allocation — same transaction,
always"* — as an atomic `UPDATE … RETURNING` inside the posting transaction.
**This method must never become that.** Two sources handing out one series
means every serial a screen showed and nobody used is a gap in the register.

On the rehearsal data the two agree: the highest in the ledger is `R.O 019`
and `wh_serials` holds `next_value = 20`. `seed-serials.ts` is what keeps
them in step.

### The four things PostgreSQL cannot answer equivalently

Found by writing it, and they are the result of this step. Each is declared
in the contract suite rather than papered over, because an implementation
that returns something plausible where it does not know would be scored as
agreement by comparison mode.

1. **`codingTables()` refuses.** The sheet composes a nine-digit item code
   from three-digit colour, kind and material codes on its `Keys` tab. The
   catalogue tier replaced that scheme with Material + Category and a SKU
   allocator, and holds **no colour codes at all**. Returning an empty colour
   map would tell the create-item screen every colour is new — a wrong answer
   dressed as a right one. It throws `WarehouseReadNotModelled`, a distinct
   type so comparison mode can tell *"they disagree"* from *"one declined to
   guess"*.

2. **`items().color` is always empty.** `cat_items` has no colour column.
   `items.service.options()` builds the colour dropdown from it.

3. **`items().kind` and `.group` differ for every item.** PostgreSQL answers
   with the **category** name (`Square Silk Scarf`); the sheet's kind is a
   single word (`Square`). `group` is composed the same way the sheet
   composes it — kind, space, material — so the rule survives but the inputs
   differ.

4. **`movements()` cannot return a row that moves nothing.** `wh_movements`
   refuses `qty_in = 0 AND qty_out = 0` by CHECK — *"a movement that moves
   nothing is not a movement"* — and the backfill skips such rows as
   `NO_QUANTITY`. The ledger's zero-quantity `Cancelled` rows have no
   representation. Five `Cancelled` rows **did** import, because they carried
   a quantity.

Plus one of shape: `movements().date` is a `date`, where the sheet returns
the raw cell — a serial number for a real date, a string for a hand-typed
one.

### A data gap, separate from the four above

`items().code` reads `cat_items.legacy_item_code`, which is where a printed
QR's code has to stay resolvable. **Only 7 of 207 live items carry one**: the
catalogue was built from the SKU files and the ledger names, and the Items
tab's own computed Item Code was never imported. Label printing
(`documents.service`) uses `item.code` as the QR.

This is backfill work, not a modelling question, and it has to close before
reads are switched.

### The suite now runs twice

`warehouse-reader-contract.test.ts` — **186 assertions, 0 failing, 11
declared differences across 6 causes.** The same `contract()` function,
called twice; not a copy of the assertions.

A declared gap that fails is reported as a difference and does not fail the
suite. A declared gap that **passes fails it**, because the declaration is
then stale and the next person reads a difference that is no longer there. A
gap closes by deleting its entry.

The PostgreSQL fixture is row-for-row with the sheet fixture, with
`source_row` carrying the sheet row number each movement stands for — which
is what the backfill does. Warehouses and locations are not re-seeded: `0052`
already seeds the five live places, the seven retired ones and the locations,
and using the migration's own seed rather than a copy of it is the point.

`legacy_item_code` **is** populated in the fixture, deliberately: the
mechanism that reads it is what the suite tests, and faking it away would
hide a code path that works. The 7-of-207 data gap is reported separately
rather than disguised as a modelling one.

### Verification

**682 assertions across 13 suites, 0 failing** on `wh_verify12`;
`tsc --noEmit` clean; `npm run build` clean. Nothing switched: no endpoint,
no consumer and no module provider resolves to `WarehousePgReader`.

---

## Step 28 — the five `NO_PROBE_VALUE` rows, named cell by cell

Read with the sheet's own header row rather than a column map, so every cell
is named rather than guessed at.

`Scarves Inventory` headers: Date · Item Name · Ch. Point_ · National Order #
· Ch. Point Global · Global Order # · Patch Nu. · Ch. Po · Stock In · Stock
Out · Warehouse · Location · Tr. Kind · Balance · Data Entry By · Group ·
NOTES · TOTAL IN · TOTAL OUT · Month · Week Nu.

**The distinction that matters: which cells a person typed, and which the
sheet computed.** Balance, Group, TOTAL IN, TOTAL OUT, Month, Week Nu. and
Ch. Po are all formulas. Stripping them out leaves very little.

| row | typed cells, in full | reading |
|---|---|---|
| **34236** | `Tr. Kind = Transfer`, `Data Entry By = Moataz` | A transfer somebody started and left: a kind and their own name, nothing else. No date, no item, no place, no quantity. |
| **34339** | `Patch Nu. = 526`, `Tr. Kind = Transfer` | A patch number and a kind. Nobody's name on it. |
| **34348** | `Patch Nu. = 526`, `Tr. Kind = Transfer` | Identical to 34339, including the patch. |
| **34354** | `Patch Nu. = 526`, `Tr. Kind = Transfer` | Identical again. Three rows, one patch number. |

The computed cells are the same on all four: `Ch. Po = false`,
`Balance = 0`, `Group = #N/A (Did not find value '' in VLOOKUP evaluation.)`,
`TOTAL IN = 0`, `TOTAL OUT = 0`, `Month = 12`, `Week Nu. = 52`.

`Month = 12` and `Week Nu. = 52` are **not December**. They are what those
formulas return for a **blank** date — compare the 25 `NO_ITEM_NAME` rows,
which carry real dates (`02`/`03 Nov 2026`) and read `Month = 11`,
`Week = 45`. Every one of these four has an empty Date, which is why they
quarantined under a different reason from the 25.

Group reports the sheet's own lookup failing on a blank Item Name.

**The three rows sharing patch `526`** are the only thing here that looks
like a deliberate entry: somebody appears to have begun three transfer lines
for one patch and filled in nothing else. Whether patch 526 is a real
transfer recorded elsewhere, or an abandoned attempt, is the question — and
it is not answerable from the cells.

### `Creating New Item` row 3479 — its own category, and not what it looked like

Headers: (code mirror) · Color · Products Kind · Material · Color Coding ·
Products Kind Coding · Material Coding · Item Code · Description · Group ·
QR Code · Location · Weight · Products Cost · Shipping Cost · …

| column | value |
|---|---|
| Color | *(blank)* |
| **Products Kind** | `Dusty blush` |
| **Material** | `Printed` |
| **Color Coding** | `Bamboo` |

**The values are one column to the right of where they belong.** `Dusty
blush` is a colour sitting in Products Kind; `Printed` is a kind sitting in
Material; `Bamboo` is a material sitting in Color Coding, which is a formula
column. Compare a good row: `Nude beige · Plain · Cotton · 03 · AC · 01`.

That shift is exactly why it quarantined: the probe column for this tab is
**B (Color)**, chosen because it is one a person fills in — and here it is
empty while the data sits beside it.

So the earlier reading, *"an abandoned new-item request"*, was incomplete.
It is a **mis-keyed** new-item request: somebody typed a real colour, kind
and material one column across. The item it describes would be
`Dusty blush Printed Bamboo`.

Whether that item already exists in the catalogue under another spelling is
worth a look before deciding, and it is the user's call either way. All five
rows remain in quarantine with every cell intact, and nothing has been
applied.

---

## Step 29 — comparison mode · `read/warehouse-comparing.reader.ts`

Phase 5 step 2c. The Sheet answers; PostgreSQL is asked the same question
afterwards; disagreements are classified and logged. **Off unless
`WAREHOUSE_READ_COMPARE=on`**, and with it off the module's factory returns
the Sheets reader *itself* — not an equivalent object, the same instance —
so the default path has nothing in it that can go wrong.

```
service → WarehouseReader ─┬─ WarehouseReaderService ──► the answer
                           │   (awaited, authoritative, unchanged)
                           └─ void compare(...)
                               (not awaited; bounded; swallowed)
```

The `void` is the whole safety argument in one character: the comparison's
promise is never joined to the caller's. If it rejects, it has already been
caught; if it hangs, PostgreSQL cancels it; if it is slow, the user had their
response long ago.

### What it cannot do, and why each is enforced rather than intended

| | |
|---|---|
| **write** | every read runs inside `BEGIN TRANSACTION READ ONLY`. A write fails with `25006`, enforced by the database, including one hidden in a function |
| **allocate a serial** | same reason, and `nextReceivingSerial()` is a plain `SELECT` |
| **invalidate a cache** | `invalidate` and `invalidateBalancesAfter` pass straight through and are **never compared** — they are the two methods that change something, and comparing them would mean calling them twice |
| **run long** | `SET LOCAL statement_timeout` makes PostgreSQL *cancel* the query. Racing a promise against a timer only stops the caller waiting; the query carries on burning a connection and a core, which is the opposite of a safeguard under load |
| **pile up** | at most `maxConcurrent` (default 2) at once. Past that, dropped and counted, never queued — a queue that grows under load turns a diagnostic into the incident |

`SET LOCAL` rather than `SET`, so the timeout dies with the transaction and
cannot leak to whatever uses that pooled connection next.

The read-only transaction also made the PostgreSQL reader take an injectable
`QueryRunner` instead of reaching for the shared pool helpers. The safety is
then in the runner, not spread through twelve methods — and the same class
serves both the suite's plain pool and the comparison's scoped, bounded,
read-only one without knowing which it has.

### Classifying, not counting

The default category is **`MISMATCH`** — *nobody has explained this*. An
explanation has to be written into the causes table to change that, which is
what stops the feature from quietly absorbing everything it sees.

| cause | applies to |
|---|---|
| `ITEM_COLOUR_NOT_MODELLED` | `items.color` |
| `ITEM_KIND_IS_CATEGORY` | `items.kind` |
| `ITEM_GROUP_FROM_CATEGORY` | `items.group` |
| `ITEM_CODE_RETIRED` | `items.code` — retired by design, not a data fault |
| `DATE_REPRESENTATION` | `movements.date`, `alreadyPosted.date` |
| `LEDGER_ZERO_QTY_ABSENT` | a movement absent from PostgreSQL **only when both quantities are zero** |
| `CODING_TABLES_NOT_MODELLED` | `codingTables()` refusing |

Beside those: `PG_MISSING`, `PG_EXTRA`, `NOT_MODELLED`, `PG_ERROR`,
`PG_TIMEOUT`, `SKIPPED`.

**A known cause is not a licence to stop looking.** Every expected difference
still carries both values, truncated, so a classification can be checked
rather than taken on trust. And the rules are deliberately narrow: a movement
missing from PostgreSQL that *did* move stock is `PG_MISSING`, not explained
away by sitting beside one that did not. A balance of 11 against 12 is a
`MISMATCH` with both numbers kept.

`57014` — PostgreSQL's own code for a statement cancelled by
`statement_timeout` — is told apart from a query that broke, because one says
the comparison is too slow and the other says it is wrong.

### Bounded in space as well as time

The tally is keyed by *what a finding is* — method, category, cause, field —
not by which row produced it. A ledger of 35,000 rows produces a handful of
counters rather than 35,000 map entries, which is the difference between an
observability feature and a memory leak. Values are logged for the first few
occurrences of each finding and then only counted;
`WAREHOUSE_READ_COMPARE_SAMPLES=0` logs no values at all.

Every setting is **clamped where it is read**, so a typo in a deployment
variable cannot point a thousand concurrent comparisons at the database.

### Evidence

`warehouse-read-compare.test.ts` — **66 assertions**. The ones worth naming:

- the answer is the Sheets **object itself** for all ten compared methods,
  while PostgreSQL returns nonsense on every one;
- a deliberate 400 ms PostgreSQL delay costs the caller under 150 ms;
- five failed comparisons produce **zero** unhandled rejections;
- a `CREATE TEMP TABLE` and an `UPDATE wh_serials` inside the comparison's
  transaction are both refused with `25006`;
- `pg_sleep(5)` is **cancelled** at about 120 ms with `57014` — it stops
  working, not just being waited for;
- three of five concurrent comparisons are dropped, not queued;
- `wh_serials.next_value` is unchanged by a `nextReceivingSerial()`
  comparison against the real reader.

**No comparison has been run against production traffic**, because the
feature is off and the Real Sheet has not been requested. What exists is a
mechanism and the proof that each category is produced by the condition it
names — not results.

**749 assertions across 14 suites, 0 failing** on `wh_verify12`;
`tsc --noEmit` clean; `npm run build` clean.

---

## Step 30 — the Item Code is retired · `ITEM_CODE_TRANSITION.md`

**The canonical identifier is the SKU.** The Sheet's nine-digit Item Code is
discontinued by design — not migrated, not promoted, not used as a fallback.

- The backfill maps the **approved SKU values** into `cat_items.sku`,
  preserving each prefix exactly. `WGS-`, `WLPOS-` and `SPPOS-` are not
  interchangeable; the distinction is part of the identity.
- The Sheet Item Code is **never** imported as a SKU and never overwrites
  one. It stays recorded on `legacy_item_code` as a lookup path so that
  labels already printed remain resolvable — a migration attribute, never
  identity.
- A new item's SKU comes from the agreed allocator: Material + Category → the
  persisted combination code → that combination's own counter. Dynamic and
  persisted, with no static range and no assumption drawn from how many rows
  exist today.

**This supersedes step 27's finding** that 7-of-207 `legacy_item_code`
coverage was a migration blocker. It is a gap in a field being retired.

Twelve consumers identified and documented — seven in the API
(`WarehouseItem.code`, the PostgreSQL reader, two in `documents.service` for
the label and the QR, the duplicate-name refusal, `preview()` and the
`create()` response) and five in the frontend (`WarehouseItems` search hint,
code tile, create-flow copy and response types; `WarehouseLabels` code, QR
and picker hint). `rolls.service`'s `code` is a **roll** code and is not
affected.

None was changed here. Three questions still to decide are listed in §4 of
that document; they block step 2f, not step 3a.

---

## Step 31 — the quarantine proposal, revised

**24 proposed, 7 pending**, down from 29/2. Two readings changed, and both
changed because the cells were read more carefully rather than because
anything about the data changed.

| | |
|---|---|
| `Creating New Item` 3479 | moved to pending. **Mis-keyed product data**, not an abandoned request: the values sit one column right of where they belong, and it describes a real item — `Dusty blush Printed Bamboo` |
| the four `NO_PROBE_VALUE` rows | moved to pending. **Three carry the same `Patch Nu. = 526`**, which is the only deliberate-looking thing among them, and the relationship to patch 526 has to be investigated first |

Still pending as before: `Rolls Register` 427 and `Scarves Inventory` 34248.

`review/quarantine-pending.md` carries every non-blank cell of each of the
seven, so a decision can be made from the evidence rather than from a
summary. All 31 rows and their source values are intact, and nothing has been
applied.

---

## Step 32 — the canonical SKU foundation · `0066` + `write/item-creator.ts`

Phase 5 step 2f, taken before 2e because the dependency graph allows it and
nothing in it needs the write path.

### What already existed, and was not rewritten

The allocator was built in steps 11–22 and is proven by 104 assertions:
per-pair counters advanced by a single `UPDATE … RETURNING`, codes allocated
rather than computed, `adopt` with no path to the generator at all, the
three-digit limit failing loudly, rollback returning a number.

Step 2f found **one** real gap.

### The gap: PostgreSQL would let two items share a name

`items.service.ts` refuses a duplicate name today, for the reason in its own
comment: *"the catalogue's description is what the ledger uses, so two rows
making the same one is two items that cannot be told apart."* The ledger
joins a movement to an item on a free-text name and nothing else — §1.2, the
finding the whole Item Master exists because of.

In PostgreSQL that rule lived only in a service check, which is a rule that
holds until the next script. `cat_items` already had a unique index on
`legacy_item_name`; `name` — the one going forward — had none.

`cat_items_name_idx` is a partial unique index on
`lower(btrim(regexp_replace(name, '\s+', ' ', 'g')))`. Normalised, because
the collisions that matter are the ones a person makes and 216 items carry a
double space from the sheet's three-cell join. Merged and excluded rows sit
outside it — a merged row is another item's former name, and excluding
something must not reserve its name for ever. **Retired rows sit inside it**:
a retired item keeps its name, its labels are printed, and its history still
joins on that name.

It applies clean to the rehearsal catalogue — **395 rows, 395 distinct names,
0 collisions**.

### `WarehouseItemCreator`, wired to nothing

`POST /warehouse/items` still writes three cells to the sheet. The new path
is in no module's providers and no route reaches it, which is what keeps the
one guarantee that matters:

> **Exactly one system allocates SKUs at any moment.**

No flag, no dual-write, no compare-the-writes mode. Two allocators at once is
the worst outcome available in this migration — the sheet's `=E&F&G` and the
counter would issue numbers with no knowledge of each other, and the
collisions would land on printed labels and live Shopify products. The switch
is one atomic change in a later release, alongside disabling the Apps
Script's item creation.

`preview()` **allocates nothing** — a `SELECT` of the counter, with the
counter asserted unmoved after two previews. The same separation
`nextReceivingSerial()` has on the read side, for the same reason: a number
shown and not used must not become a gap in the series.

It gains two things the sheet's preview cannot do: it says **the name is
already taken** before the button is pressed, and it says **why** there is no
SKU to show — the pair has no counter, or its block is full — instead of
*"The Keys tab has no code for …"*.

### 64 assertions

Beyond the allocator's own suite: twelve concurrent creations get twelve
consecutive SKUs; **five concurrent creations of one name** leave one winner,
four named refusals and exactly one number spent — the losers do not leave
permanent gaps; all four prefixes in live use (`WGS-`, `WLPOS-`, `SPPOS-`,
`WLS-`) stored verbatim and kept distinct; adopting raises the counter past
an adopted number and never lowers it; every refusal path spends no number;
999 issues and the thousandth is refused; deleting the highest item does not
free its number; a fresh service instance continues from the table.

The suite caught its own author twice, both times by enforcing a rule this
project had already written down. A hardcoded block `320` was refused —
*"codes are allocated, not computed"*, and in a fresh database Silk/Square is
`100`. And `WLS-…004` was refused as already belonging to another item,
because the generator had issued it earlier in the same run. Both fixtures
now read the allocated code back rather than assuming one.

### Verification

**813 assertions across 15 suites, 0 failing** on `wh_verify12`;
`tsc --noEmit` clean; `npm run build` clean. `0066` applied clean to both
`wh_verify12` and the rehearsal database.

### What remains, and the order after it

2f cannot *complete* here, and not for want of code: switching the endpoint
needs the catalogue populated from the approved SKU data and the Apps
Script's item creation disabled, which is a cutover bound to the backfill.

The dependency graph then says something the step numbering does not.
**`rolls.service` and `qc.service` both call
`WarehouseTransactionsService.post()`** — receiving a workshop patch posts
five movements through the ledger writer. So rolls (29 direct call sites) and
QC cannot be migrated before **2d**, the ledger write path. `returns` (12)
and `stages` (12) are self-contained and could go first; `documents.service`
is held until the Item Code questions are answered, because its label and QR
writes depend on them.

**2d, then 2e — not 2e immediately.**

---

## Step 33 — the ledger write path · `write/ledger-writer.ts`

Phase 5 step 2d. Stock postings into `wh_movements`, in one transaction, with
`wh_balances` maintained by the trigger inside it. Wired to nothing:
`POST /warehouse/post` still queues to the sheet.

### The rules moved, they did not get rewritten

`cleanLines`, `assertPlaces`, `assertReferences`, `directionOf` and
`normalise` came out of `transactions.service.ts` **verbatim** into
`write/posting-rules.ts`, and both writers import them. 203 lines deleted
from the service, 23 added; every refusal message checked present in exactly
one place afterwards.

Two writers enforcing slightly different rules is the failure that would be
hardest to see and worst to have: a posting one path refuses and the other
accepts is a count somebody reconciles against physical stock months later.

### Three things better than the Sheets path, by construction

**Idempotency is a claim, not a check.** Today `post()` reads
`wh_sheet_events` for the op id and then writes, which two tabs pressing at
once can both pass. Here the op id is `INSERT`ed first and the second caller
blocks on the unique index until the first commits, then finds the row and is
told the posting already happened. No window, because no read.

**The stock guard holds.** Today the balance is a cached sheet read taken
before the transaction, so two issues of five against a balance of eight both
pass. Here the balance row is locked `FOR UPDATE` before it is read; the
second waits, sees three, and is refused. Rows are locked in a fixed order —
sorted by item — so two postings over the same items cannot deadlock.

**The serial is allocated, not derived.** `UPDATE wh_serials … RETURNING`
inside the posting's own transaction, which is §2.12's rule written out:
*"Serial allocation — same transaction, always"*. A posting that rolls back
gives its number back rather than leaving a gap in the register.
`WarehouseReader.nextReceivingSerial()` stays a plain `SELECT` of the same
counter — if both took numbers, every serial a screen showed and nobody used
would be a gap.

### `Cancelled` has somewhere to live

`wh_movements` refuses `qty_in = 0 AND qty_out = 0` by CHECK — *"a movement
that moves nothing is not a movement"* — and `Cancelled` is exactly that: a
row saying an order was raised and not fulfilled.

It is recorded as a `wh_operations` row with its lines in the payload and no
movements. The record survives, the CHECK stands, no balance moves. Step 2b
reported this as declared difference 5; for the write path it was never a
blocker, only a question about where the record belongs.

### Two bugs the suite found

**A supplier Receiving was refused for a number nobody is asked for.** The
Sheets path fills `dto.patch` with the next serial *before* checking
references; this one allocates inside the transaction, which is the right
place, so the patch was legitimately still empty when `assertReferences` ran.
`assertReferences` now takes `patchIssuedByServer`.

**The test's own duplicate case used the wrong kind** — a Receiving's serial
reused under `TRANSFER`, which the kind-scoped check correctly allows,
because a patch is transferred and then quality-checked under one number.

### 78 assertions

Receiving (WH-01, serial allocated, workshop variant keeping its own
warehouse and patch), Issuing, Transfer (both ends, total conserved, a
failure moving neither), Returns (WH-02/WH-05 only, WH-05 forced to Return
Check), Adjustments (manager-only, both directions), Cancelled, idempotency
under retry and under two simultaneous presses, duplicate-by-reference scoped
to kind, the concurrent over-draw race, rollback leaving no movement/no
operation/no serial spent, a failed op id freeing itself for retry, negative
balances reachable and not clamped, and the trigger's projection matching
`wh_rebuild_balances()` row for row.

**891 assertions across 16 suites, 0 failing** on `wh_verify12`;
`tsc --noEmit` clean; `npm run build` clean.

---

## Step 34 — the Sheets posting path, now covered

`warehouse-sheets-post.test.ts`. Step 2d moved five functions out of
`WarehouseTransactionsService` into `write/posting-rules.ts` so both writers
share one definition. The move was verbatim and `tsc` was happy, but neither
is evidence: this is what the Warehouse actually posts through, and it had no
direct test.

**65 assertions** over the live service with the sheet, queue and catalogue
stubbed. Row shapes and the response contract; the server-issued Receiving
serial overwriting whatever was typed, and the workshop receipt keeping its
own warehouse and patch; seventeen refusals with their exact wording; the
stock guard; WH-05 returns forced to Return Check; the same item twice added
into one row; the duplicate message naming the row, the day and the person;
op-id idempotency including the stamp on `wh_sheet_events`.

The last section is the one the second writer made necessary. Three postings,
and afterwards: no movement, no balance, no operation row, no catalogue row,
and **no serial taken from `wh_serials`** — only four rows on the queue. The
Receiving did take a serial, from the reader, which is the Sheets path's own
mechanism and not the counter the PostgreSQL writer allocates from.

---

## Step 35 — Returns and Stages on PostgreSQL · `write/returns.pg.ts`, `write/stages.pg.ts`

Phase 5 step 2e, first deliverable. Together because they share nothing:
returns live in `wh_return_issues` / `wh_patches` / `wh_patch_comments`,
stages in `wh_roll_stages` / `wh_roll_lots`, and neither touches the ledger.
Both wired to nothing.

### Returns — ten operations, three sharp edges gone

`updateIssue` reads column B of the tab alone to find a row number, because
reading every column of every row to locate one was passing nginx's sixty
seconds and returning 504 **while the change had gone through**. Here it is
`WHERE reference = $1`.

`comment()` increments `comment_count` as a second write; if it fails, the
list shows a conversation the count denies for ever. Here they are one
transaction, and the count is **recomputed from the rows** rather than
incremented — so a count that is already wrong heals on the next comment.
Asserted by corrupting it to 99 on purpose.

The patch serial is `MAX(serial) + 1` over the tab, read then written, which
two sends at once both pass. Here it is the `patch_log` counter `0052`
already seeds, advanced by one `UPDATE … RETURNING`.

Everything else is carried over exactly: a comment required to resolve,
anything that is not `Resolved` is Open, `save` opens or reopens and `print`
only counts a reprint, reopening clears both settlement columns, and the four
status words move in the Apps Script's order.

### Stages — ten operations, and the ordering that matters

The lot number is allocated under a lock on the stage row, and
`UNIQUE (job_order_id, lot_no)` refuses a collision anyway. The cut-metres
total is recomputed from the lots inside the same transaction rather than
written as a second call that can fail on its own.

`handOver` keeps the Apps Script's ordering — *"the batch first, the lot's
own row second. If reporting fails nothing has been written and the lot is
still counted and waiting"* — and re-checks the lot under its lock
afterwards, because the batch call is a gap somebody else could move it in.
Proven by making the batch fail and asserting the lot is still `Difference`.

The status words are enforced by the composite foreign key into
`wh_statuses`, so the portal's invented set (`Cut`, `In production`,
`With warehouse`) is unreachable rather than merely discouraged. The aliases
still **read** old rows, which the suite checks by writing `In production`
with the constraint dropped and confirming it comes back as `Quality`.

`handOver` reports a batch against the job order, which is the rolls cycle.
Taken as a one-method collaborator (`BatchReporter`) rather than
reimplemented — the rolls provider satisfies it next.

### A live defect found, and deliberately not fixed

`WarehouseStagesService.overview()` compares lot statuses against
`'With warehouse'`, which `normaliseLotStatus` never produces: it maps that
spelling **to** `Warehouse`. So on the Sheets path `totals.withWarehouse` is
always 0 and `totals.open` is always every lot — the same class of bug the
file's own header documents at length.

Left alone, because this deliverable does not change live behaviour. The
PostgreSQL provider is correct, so comparison mode will surface it as a real
finding instead of it staying invisible.

### Verification

`warehouse-returns-stages.test.ts` — **128 assertions**, following the
workflows end to end rather than a method at a time, because what matters
here is order: a patch that cannot be completed before it is sent, a lot that
cannot be handed over before it is counted, a comment count that must not
drift from the conversation it describes.

**1,084 assertions across 18 suites, 0 failing** on `wh_verify12`;
`tsc --noEmit` clean; `npm run build` clean.

---

## Step 36 — Rolls, QC and Costing on PostgreSQL

Phase 5 step 2e, second deliverable. `write/rolls.pg.ts`, `write/qc.pg.ts`,
`write/costing.pg.ts`. All wired to nothing; the Sheets services still own
every endpoint.

### One roll, lorry to shelf

`receive → plan → hand over → job order → report → receive the batch →
complete → close`, with the balances checked at the end of it. The three
allocators — roll id, job order serial, handover serial — are `wh_serials`
counters now rather than `MAX(…) + 1` over a tab, which re-issues a number
the moment the highest row is deleted. These numbers are written on cartons
and signed papers.

`receiveBatch` is the piece everything else waited on. It is `rlPostStock_`:
one Receiving into WH-03 for the total, then a Transfer out of it per grade.
Without it receiving is cosmetic — the batch goes to Received, the paper
prints, the job order closes, and not one piece reaches the stock the
business sells from.

### The collision the tests found

All five legs of a workshop receipt carry the **job order as their patch** —
that is what ties them together on the paper. The ledger writer's
duplicate-by-reference guard refused the second leg and left the stock in
the staging warehouse.

**The Sheets path never hit this, and not because it was designed not to.**
Its legs go on a queue, so `alreadyPosted()` reads a sheet that does not have
the earlier legs in it yet. The guard was being skipped by accident, which is
exactly the kind of thing that stops working the moment the write becomes
immediate.

So it is declared instead: `PostInput.partOf` says a posting is one leg of an
operation the module composed itself, and the reference check does not apply
to it. Set only by `rolls.receiveBatch` and `qc.confirm`, never from a request
body — the screens cannot reach it. Each leg still carries its own `opId`, so
a retry of a half-finished run skips what already went in, which the suite
proves by replaying all five legs and asserting not one new movement.

### Quality: nothing reaches the ledger until it is counted

Quality saying it handed back thirty and the keeper finding twenty-eight is
normal, and **the ledger records what the warehouse counted**. The suite
posts exactly that case and checks twenty-eight moved, two became a shortage
on the line, and the round reads Confirmed with the keeper's own figure.

Three things the JSON blob could not do, now that rounds are rows: two people
confirming different rounds no longer overwrite each other; `got` is nullable,
so not-counted is distinguishable from counted-zero; and the status is a view
over the numbers, so it cannot disagree with them.

A recall keeps its lines — *"where did those twelve pieces go"* is a question
asked weeks later.

### Costing: the settings store, and only that

`wh_settings` and `wh_costs` replace the flat key/value tab, and `put()` —
costing's only write, and both of its direct sheet writes — becomes an
upsert. Settings need an admin, costs need somebody who can manage the
ledger, as today.

**Not** `costReport()`, `demandPlan()` or `workshopDayCost()`. Those compute
over the ledger and the register and write nothing; they are read-path work
and they stay on Sheets. Saying so is better than a provider that answers
three of six questions and looks finished.

### The Stages overview bug, fixed

`WarehouseStagesService.overview()` compared lot statuses against
`'With warehouse'`, which `normaliseLotStatus` maps **to** `Warehouse` — so
`lots()` could never return it. `totals.withWarehouse` read 0 however many
lots had been handed over, and `totals.open` counted every lot including the
finished ones.

Two words changed, and a regression test drives the real service with a
stubbed sheet holding one lot under each spelling: both read as `Warehouse`,
two are with the warehouse, two are open.

### Verification

**1,197 assertions across 19 suites, 0 failing** on `wh_verify12`;
`tsc --noEmit` clean; `npm run build` clean. 101 endpoints, none switched.

---

## Step 37 — corrections to an append-only ledger · `0067`, `write/approvals.pg.ts`

Phase 5 step 2e, last deliverable. Approved 2026-12-03: deleting an approved
movement creates a reversal; editing one creates a reversal **and** a
replacement; the original is never touched.

```
DELETE  →  one reversal, qty swapped, reversal_of → original
EDIT    →  a reversal AND a replacement. Both, or neither.
```

What the ledger then says is: this movement happened, it was wrong, and here
is what it should have been — which is more than the Sheet could say, because
there the first of those three facts was erased to record the third.

### Three guards, each for a different failure

- **The claim.** `UPDATE … WHERE status = 'PENDING'` is one statement, so two
  managers pressing together produce one winner and one "already decided".
- **`wh_movements_one_reversal_idx`.** A movement is reversed at most once,
  whatever reaches the database. A retry that slips past the claim still
  cannot take the stock out twice — and nothing afterwards could say which of
  the two reversals was the mistake.
- **The transaction.** An edit's reversal and replacement are one
  transaction. Demonstrated rather than asserted: the suite makes the
  replacement fail after the reversal is written and checks that **not one
  movement** was written and the stock is exactly where it was.

An EDIT applied twice over time is not a collision — the second reverses the
*replacement*, a different row with its own null `reversal_of`. The chain
stays readable and each link is reversed once.

### The target is a movement id

`target_ref` holds the movement's uuid. A row number is a position, and
positions move; `source_row` is 0 for every movement the application wrote,
so it cannot identify one at all.

`resolveSheetRow(tab, row)` exists for the cutover and is deliberately
strict: exactly one movement, or it refuses. `wh_movements_source_idx` makes
one workbook's row one movement, so the ambiguous case is two workbooks —
a rehearsal import and a production import both present — and guessing there
would attach a correction to the wrong movement, which is the exact thing row
numbers were abandoned for.

> **Since migration 0083** the row number is no longer unique, so the
> "more than one" branch is reachable within a single workbook: a row that
> shifted now holds the movement that used to be there and the one that is
> there now. Nothing breaks — `resolveSheetRow` already checks the count at
> runtime rather than trusting the index, and refuses instead of guessing,
> which is the behaviour that was wanted all along. What changes is that an
> old approval naming such a row must now name the movement itself.

### Net effect, not row count

A correction turns one movement into three and moves no stock. Anything
counting rows reads three times the traffic and no change in stock, which is
the opposite of what happened.

`wh_movement_effects` gives each row its signed `net_qty` and whether it is
still live. `wh_movement_corrections` assembles the change log from the
approval and the movements it produced — the Sheet keeps a separate
`App Change Log` tab, and a second copy of who decided what is a second thing
to keep in step.

`reconcile.ts` gained **Corrections cancel what they reverse**: every
reversal must undo its original exactly — same item, same place, quantities
swapped — the counts must match, and the pair must net to zero. The suite
forces a reversal that does not cancel and checks the gate goes red.

### A latent bug in the live Sheets path, found and reported

`WarehouseApprovalsService.decide()` sets `decided_by` in the claim
statement, and `wh_approvals` has a constraint refusing
`decided_by = requested_by`. So the constraint fires **inside** the claim,
and the friendly message after it — *"You raised this request, so somebody
else has to decide it"* — is unreachable. A requester deciding their own
request gets a raw constraint violation.

The PostgreSQL provider reads first and claims second. The live service is
**unchanged**: it is a one-line fix and this round's brief says not to touch
the Sheets path.

### Verification

`warehouse-approvals.test.ts` — **91 assertions**: request validation,
self-decision refused, rejection changing nothing, reversal-only deletes,
reversal-plus-replacement edits, item/place/reference corrections, the return
rule surviving into corrections, atomic rollback, duplicate prevention,
`FAILED` rather than stuck in `PROCESSING`, the change log, the sheet-row
mapping, the net-effect view, and the reconciliation gate both green and red.

**1,288 assertions across 20 suites, 0 failing** on `wh_verify12`;
`tsc --noEmit` clean; `npm run build` clean. 101 endpoints, none switched.
`0067` applied clean to the 35,063-movement rehearsal database, which also
proves no existing movement violates the one-reversal rule.

---

## Step 38 — Documents, labels and the canonical SKU

Phase 5 step 2e, finished. `write/documents.pg.ts`, plus the `sku`/`blocked`
contract changes across the API and the four frontend files they touch.

### What a QR encodes outlives every decision made about it

That is the whole reason this step was held until the three decisions were
settled. A label is printed, stuck to a box, and read for years.

So: **the QR encodes the canonical SKU and only the canonical SKU.** An item
with no SKU gets **no label at all** — the retired Sheet Item Code is not
promoted to fill the gap, which is precisely the substitution this transition
exists to stop. The old code rides along as a small secondary line where the
item still has one, so somebody holding last year's label can match it by
eye.

Item search takes the SKU, its numeric without the prefix, the retired code,
or the name, and says which it matched on. A numeric alone is **not** an
identity — in block 400 `SPPOS-400001` is a scarf and `WLPOS-400001` is a
brooch — so it returns candidates and never picks.

### The serial, and the paper that does not exist yet

`reserve()` in the Sheets path scans the register for the highest serial of
its prefix and adds one: two people printing at once both pass, producing two
papers with the same number that nothing downstream can tell apart. Here each
kind has its own `wh_serials` counter.

`documentPrint` had a subtler version of the same fault. `SELECT … FOR UPDATE`
locks a row that exists, and the **first** print of a paper has none — so
three people printing at once all find nothing and all insert. An advisory
lock keyed on the paper itself closes it, and the suite proves it: three
concurrent prints, one serial, three copies, exactly one registration.

### The compatibility shim lives on the consumer side

While the Sheet is authoritative there is no canonical SKU to return — the
Items tab never had one. The Sheets reader answers `sku: ''` and every
consumer reads **`sku || code`**.

Filling `sku` with the retired code would have been easier and would have
been the exact substitution being eliminated. Comparison mode classifies the
difference as `ITEM_SKU_SHEET_HAS_NONE` rather than a mismatch.

### The Sheets self-approval bug, fixed

`decide()` set `decided_by` in the claim statement, and `wh_approvals`
refuses `decided_by = requested_by` — so the constraint fired *inside* the
claim and the friendly check after it was unreachable. Read first, claim
second; the constraint still has the last word.

Seven assertions against the live service with the sheet stubbed: the
requester gets a sentence and a 400, the request stays `PENDING` and
unclaimed, and somebody else can still decide it.

### Frontend — 84 lines across four files

`contract.ts` (the canonical field), `WarehouseItems.tsx` (search hint, SKU
headline with `was <code>` beneath, `blocked` instead of composing a sentence
from `missing`), `WarehouseLabels.tsx` (SKU printed and encoded, old code
small beneath), and one new CSS rule. No layout changed and no screen was
redesigned.

### Verification

**1,354 assertions across 21 suites, 0 failing**; `tsc --noEmit` clean in both
apps; both production builds clean. 101 endpoints, none switched.

---

## Step 39 — the last five reads, and two decision reports

Phase 5. `costReport`, `demandPlan`, `workshopDayCost`, `performance` and
`expectedByJob` — the reads that were not expressible against PostgreSQL.

None is a new query. Each is **arithmetic over reads that already exist**,
which is the point: one definition of what a job order's totals are, used by
every screen that asks. `WarehouseCostingPgService` takes the
`WarehouseReader` **interface** rather than an implementation, so the same
arithmetic runs over the Sheet or over PostgreSQL and a difference in the
answer is a difference in the data rather than in two copies of a formula
that drifted.

### Dashboard, Insights and Reports were already covered

Verified by grep rather than by assumption: **zero** `this.sheet` calls
between them. All twenty-odd of their reads go through `this.reader`, so
they follow the moment reads are switched and need no work of their own.

### A timezone bug the suite found

`performance()` compared dates as instants. `pg` hands a `date` back as a JS
Date at **local** midnight, while `Date.parse('2026-10-01')` reads the bound
as **UTC** midnight — east of Greenwich those are different days, so a job
order issued on the first day of the window fell outside it.

A day is a day. It compares calendar days now, through a `calendarDay()`
helper that takes a JS Date, an ISO string or a spreadsheet serial — because
the same arithmetic has to work over either reader.

### The suite can now declare a gap on either side

`items().sku` is a difference the **Sheets** implementation cannot satisfy:
the Items tab never had a SKU column. Until now the contract suite could only
declare gaps against PostgreSQL, so that one was invisible — a difference
nobody had written down, which is exactly what the mechanism exists to
prevent. `SHEETS_GAPS` is the fix, and the count went from 11 to 12.

### Two reports, written from the evidence rather than from a summary

`review/DECISIONS-quarantine.md` — the seven pending rows. Three were held
for an investigation that has now been done:

- **Patch 526 is complete.** 26 rows, all imported, one transfer on 2 Nov
  moving eight Silk items WH-02 → WH-05 and partly back; out and in balance
  exactly. The three quarantined rows carrying `526` sit **interleaved** at
  the points where one leg ends and the next begins — blank separator lines
  inside a finished block, not missing data.
- **`Dusty blush Printed Bamboo` does not exist.** Four items match "dusty"
  or "blush"; **zero** match "printed bamboo". The only Dusty Blush item is a
  Modal scarf. The mis-keyed request was never fulfilled.
- **`R000196` and `R000197` share a CTN.** Same fabric, same carton `76`,
  same day, same note, differing by **0.2 m** of remaining length. Two
  physical rolls would have two CTNs — the receiving path refuses "the same
  carton of the same fabric" for exactly this reason. It reads as one roll
  measured twice.

`review/DECISIONS-read-differences.md` — all twelve, each with what Sheets
does, what PostgreSQL does, whether it is intentional, and whether it needs a
data decision, a code change or nothing. Four need a decision, one is a code
change that follows from another, three need nothing.

### Verification

**1,430 assertions across 22 suites, 0 failing**; `tsc --noEmit` clean in
both apps; both production builds clean. 101 endpoints, none switched.

---

## Step 40 — the Items tab, the first real comparison, and what they found

### The Sheet's own Items tab was never read into the catalogue

The catalogue was built from the two SKU reference files and from the
ledger's names. The **Items tab** is a third population: 202 names, of which
13 were in the catalogue. `migration/map-sheet-items.ts` closes that.

**The finding that mattered.** The first pass took the Sheet's Material
column literally and proposed creating **79 new Cotton items** — a material
the catalogue does not have. The reference files say otherwise: the event
file lists twenty-three items of `TYPE = Plain Cotton`, every one named
`… Cotton modal- THE LUCKY FIND`, every one carrying a `WLPOS-110xxx` SKU,
and **block 110 is Plain Modal**. The same names are already in the
catalogue under Modal.

The Sheet's "Cotton" is the SKU scheme's **Modal**. Creating a Cotton
material would have duplicated seventy-nine products that already hold
approved SKUs — the one thing the brief forbids. It is written into the
mapper's own table with the evidence beside it, not left to a string match.

The second finding: the Sheet's **Kind** column disambiguates what the name
classifier cannot. `Apple Green Plain Bamboo` matches the scarf, the inner
cap and the set equally on design name — and `Kind = Plain` says which. That
is structured data the source gives, not a guess, and using it took the
review list from **108 to 8**.

| outcome | rows | |
|---|---:|---|
| EXACT | 13 | already in the catalogue under this name |
| CONFIDENT | 172 | matched to an existing approved SKU |
| NEW | 2 | **both are test rows** — `TEST Printed Cotton`, `Testtttttt` |
| REVIEW | 8 | listed with candidates; nothing written |
| SKIPPED | 7 | bundles, which are several products sold together |

**No genuine product is missing a SKU.** Nothing was applied: there is
nothing legitimate to create, and attaching the Sheet's names to existing
items needs a decision about where an alternate name lives.

### The first comparison against the real Test Sheet

`migration/compare-test-sheet.ts` — read-only on both sides, the Sheet
through the same client every screen uses and PostgreSQL inside
`BEGIN TRANSACTION READ ONLY`.

**10 comparisons, 44 explained differences, 10,263 unexplained** — and the
shape of them is the whole value:

```
 1854  MISMATCH    movements.date        1848  MISMATCH    movements.item
 1776  PG_MISSING  balancesIncl…         1606  PG_EXTRA    balancesIncl…
 1256  PG_MISSING  balances              1234  PG_EXTRA    balances
  195  PG_EXTRA    items                  189  PG_MISSING  items
```

Almost all of it is **one root cause**: every one of those reads is keyed on
the item name, and the two sides use different names for the same products —
exactly the mapping above, not yet applied. It collapses when that is.

Two more, both real and neither a defect:

- **The rehearsal data is stale.** The Test Sheet now holds 62,022 ledger
  rows; the extract staged 35,521. "The newest 2000 from each" is therefore
  two different populations, which is where most of the `movements`
  differences come from. A comparison has to be run over a matched set or
  after a fresh extract.
- **`nextReceivingSerial` differs by one.** The Sheet says `R.O 021`, the
  counter says `R.O 020` — because an `R.O 020` has been issued on the Test
  Sheet since the extract. Same cause.

### The date rule, tightened

Exempting `movements.date` entirely meant every movement agreed on a field
neither side had checked, so a genuinely wrong date would have been absorbed
as expected. It now compares the **calendar day**, through a reader that
takes a PostgreSQL `date`, a spreadsheet serial or an ISO string; a
different day, or one either side cannot read, is a `MISMATCH`.

That immediately surfaced 1,854 date differences which the old rule had been
silently accepting — all from the stale-data cause above, and all invisible
until the rule got stricter.

It also exposed a bug in the logger: `brief()` rendered a `Date` through
`toISOString()`, so a Cairo local midnight printed as the **previous day** —
in a date mismatch, the disputed field itself, logged wrong.

### `items().group`

The category already names the material, so composing it the sheet's way
gave `Square Silk Scarf Silk`. It is the category alone now.

### `codingTables()` — the dependency check

`GET /warehouse/coding` has **no consumer**: no frontend file references it.
The only two internal callers are `items.service.options()` and `preview()`,
both in the item-creation flow that the allocator replaces. Safe to delete
at cutover, and not before.

### Verification

**1,442 assertions across 22 suites, 0 failing**; `tsc --noEmit` clean in
both apps; both production builds clean. Reconciliation on the rehearsal
database: **7 of 8 checks pass**, the eighth being the 31 undecided
quarantine rows.

---

## Step 30 — the opening-balance model

The movement-history backfill is no longer how stock gets into PostgreSQL.
Replaying the ledger and reading the warehouse's own summary are two
different numbers — the ledger says WH-02 holds 26,739 and the summary says
28,689 — and the summary is the one the business stands behind. So the
agreed position is imported directly, and the history is kept for reference
without touching a balance.

Four pieces, all local, none executed against production:

- **`0082_movement_affects_balance.sql`** — `affects_balance` on
  `wh_movements`, read by the projection trigger and by
  `wh_rebuild_balances()`, with a trigger that refuses a casual change to
  it. Defaults to `true`, so applying the migration changes no balance.
- **`0083_movement_content_identity.sql`** — identity by content rather than
  row number. See [MOVEMENT_IDENTITY.md](MOVEMENT_IDENTITY.md); the short
  version is that the old unique index would have silently dropped 902
  genuine December movements.
- **`0084_roll_opening_balances.sql`** — `wh_roll_balances`, and
  `wh_rolls.affects_balance` **generated** from `legacy_source_row` rather
  than set by an UPDATE, so the rule also holds for rolls imported after the
  migration ran. It did not, at first; the test caught 50 metres appearing
  from nowhere.
- **`migration/import-catalogue.ts`** and **`migration/opening-balance.ts`**,
  plus a date window and an `--informational` mode on `backfill-ledger.ts`.

### The switchover is one transaction

`opening-balance.ts --apply` retires the history, posts the agreed figures,
writes the fabric balances and rebuilds the projection together. Separately,
in either order, there is a window where every balance in the warehouse
reads zero or reads double, and neither looks like an error from outside.

### Three faults this pass found in its own work

- **`reconcile.ts` was a third implementation of "what a balance is"** and
  summed `wh_movements` unfiltered, which after 0082 would have reported
  phantom drift at the cutover gate. Found by grepping for
  `SUM(qty_in - qty_out)`.
- **The first `wh_roll_availability` silently dropped 300 m of fabric** by
  requiring a catalogue entry. Caught by `warehouse-read-path`.
- **Dropping the old unique index left every non-ledger tab with no
  duplicate protection at all.** The old rule is now kept, as a partial
  index, for exactly the rows the new one does not reach.

### Verification

**2,064 assertions across 34 suites, 0 failing**, each suite on its own
freshly migrated database; `tsc --noEmit` clean. The four fixture failures
that predated this work — `item-create`, `ledger-write`, `read-path`,
`returns-stages`, all of them foreign-key violations against seeded
reference data — are **fixed**, not excluded.

The execution plan is [OPENING_BALANCE_EXECUTION_PLAN.md](OPENING_BALANCE_EXECUTION_PLAN.md).

---

## Step 31 — two codes, nineteen names, and a null that cost 59,609 units

### A code can live in two places, and two of them do

`17AD10` and `57AD10` hold 514 units on ` Warehouses Summury` and no
`cat_items` row carries either. They are not missing data: a review of
7 December 2026 recorded each as an alias of an existing item, in
`cat_item_names.legacy_code`, having decided that `--` and `Bamboo` name one
product. The importers read only `cat_items.legacy_item_code`, so they saw
two unknown codes and refused the stock.

An earlier draft of the execution plan proposed a code transposition. It was
written before the alias table was found, and it is withdrawn.

`legacy-codes.ts` is now the single index of every legacy code that resolves
to an item, built from both tables, shared by `import-catalogue.ts`,
`opening-balance.ts` and `reconcile.ts`. A second implementation inside the
reconciliation would have made it a check on itself. Of 303 distinct codes
reachable across both tables, exactly two are reachable only through the
alias table — which is why it is an index rather than a special case: the
next review that merges two codes writes the alias in the same place.

§2b of the reconciliation now aggregates expected stock **by item and
place** rather than by code. Keyed by code it would have reported the merge
as a mismatch plus a missing.

### Nineteen ledger names, recorded rather than inferred

104 December movements carry names the summary tab never uses. The catalogue
importer now writes the 19 approved decisions to `wh_item_name_map` in the
same run that creates the items — a separate step can be skipped, and
skipping it loses the rows in silence. Each is resolved by *code*, through
the same shared index, so a decision cannot point at an item carrying a
different code; a name already decided onto another item is reported and
left alone.

A decision whose code the workbook being imported never mentions is reported
as not applicable rather than failed, so the importer still runs against a
test fixture or a second sheet.

### `kind <> 'Open Balance'` does not match a null

1,491 backfilled movements have no `kind`, because the ledger tab leaves
`Tr. Kind` blank. The retirement skipped every one of them and they kept
building the balances on top of the opening position meant to replace them:
101,871 units instead of 42,262, in a step the plan calls irreversible. The
dry run could not show it either — it counted with the same predicate.

Both statements in `opening-balance.ts` and all three cell-level exclusions
in `reconcile.ts` now use `IS DISTINCT FROM`. A fixture movement with a null
`kind` holds them there.

### The reconciliation was comparing two different runs

Row accounting compares staged rows against what the transform made of them.
Run against a fresh extract taken to get the summary tab, it reported 699
`Workshop` rows unaccounted for that were perfectly well accounted for under
the run that loaded them. The transform-shaped checks now follow
`wh_transform_runs` back to the import run the transform actually read,
while the opening-balance checks use the run the operator named. Both ids
are printed.

The warning this replaced was blamed on a narrow extract. A full read-only
extract — 60,102 rows across 7 tabs — shows `Rolls Workshop` and
`Rolls Register` do not exist in the workbook at all and never have.

### Measured, on a production-shaped copy

42,262 units across 823 places; 15,527.79 metres across 80 fabric SKUs; 315
job orders, 23 of them open; 522 rolls; `WGS-220003` 532 and `WGS-220026`
48; `141AL12` 11 units at WH-02 / Local with `WLS-400027`; 104 December
movements on the 19 names, none affecting a balance; 0 duplicate legacy
codes. Every importer run a second time wrote nothing.

### A warehouse the sheet never recorded

Two `Scarves Inventory` rows entered the morning of the extract carry no
warehouse: the out leg of a transfer whose Defect in legs name WH-04 and
total exactly the out quantity. WoRood approved **WH-02 / Local** for both
as an operational assumption, to be corrected by a manual Transfer if it
turns out otherwise.

It is recorded as two `IMPORT_AS` decisions rather than written into the
import. The sheet is not touched, the cells stay blank, and the quarantined
copy of each row keeps every cell as it was read.

`IMPORT_AS` had been in the vocabulary since 0065 and nothing had ever acted
on a payload, so recording one would have settled the gate without importing
anything — passing by assertion, which is the failure 0065 exists to stop.
`backfill-ledger.ts` now applies the correction, and guards it: a decision is
keyed on (tab, source row, reason), which are stable facts about the source
but not an identity. This database already holds two earlier movements at
exactly those row numbers, from an extract taken before the sheet grew. So
each decision pins nine cells of the row it was made about, checked when the
decision is recorded and again at every import. A row that no longer matches
is not imported, the mismatching columns are named, and the run exits
non-zero.

## Step 32 — the kind the warehouse already owned

Pre-deployment verification found a defect that every test and every check
agreed with.

Step 4 of the execution plan retires the whole ledger and posts the agreed
position in its place. It has to spare the rows it is about to post, and it
did that by asking the kind:

```sql
UPDATE wh_movements SET affects_balance = false
 WHERE affects_balance AND kind IS DISTINCT FROM 'Open Balance';
```

`Open Balance` is not a label this migration invented. It is `TX_TYPES.OPENBAL`,
one of the warehouse's own transaction kinds, and the warehouse has used it:
`Scarves Inventory` rows 27700–30241, 14–21 October 2026, **134 movements,
106 items, +3,226 units at `Global`** — a warehouse the business has since
retired. Production holds every one of them. The predicate would have spared
them all and left the opening position at **45,488 units across 929 places
instead of 42,262 across 823**.

Three things hid it.

`wh_dryrun`, where every figure in the plan was measured, never imported
those 134 rows, so the rehearsal could not reproduce it. A note in the plan
asserted the opposite — that the 134 in `wh_prod_rehearsal` were left over
from a rehearsal — and that note was simply wrong.

Every check asked the same question the bug asked. `affects_balance AND kind
IS DISTINCT FROM 'Open Balance'` returns 0 whether the 134 were retired or
spared, so the gate would have reported CLEAN over a position 7.6% too high.

And the suites agreed, because they were written against the same idea.

Migration 0085 adds `is_opening_position`: true only for the rows the opening
step posts, frozen by trigger outside that posting. The retirement, the
standing-stock query, the double-count guard in `backfill-ledger.ts` and the
three cell-level exclusions in `reconcile.ts` all ask the column. Nothing
asks the kind.

The rule worth keeping: **a fact about a movement belongs in a column, not in
a string the source is also free to use.** `kind` is the warehouse's
vocabulary, and the warehouse owns every value in it. This is the second time
the same mistake has been paid for — Step 31's null `kind` cost 59,609 units
for the same reason.

The rehearsal was rebuilt to match production rather than to be convenient: a
clone of `wh_dryrun` with the 134 rows imported, checked against production
at 56,434 movements, 40,473 units, 315 job orders and 522 rolls before step 4
ran. With 0085 it posts 42,262 across 823 places; the old predicate, replayed
in a rolled-back transaction on that same database, gives 45,488 across 929.
The December delta then inserts 643 and moves nothing, and the gate reports
11 passed, 0 failed.

### Verification

**2,128 assertions across 34 suites, 0 failing, 0 skipped**, each suite on
its own database cloned from a freshly migrated template; `tsc --noEmit`
clean. `reconcile.ts` against the full extract, on the production-shaped
copy: **11 passed, 0 failed, 0 blocked — CLEAN**.

## Step 33 — the deployment

Run against production on 9 December 2026, 00:20–00:45 UTC, from merge commit
`40eeec6`. Release `20261209T002514Z-40eeec6`.

The sequence was the one in `OPENING_BALANCE_EXECUTION_PLAN.md`: backup,
migrations by hand, deploy, health checks, catalogue, opening balances,
December delta, reconcile. Every approved figure came out as approved:

| | approved | production |
|---|---|---|
| opening position | 42,262 across 823 places | 42,262 across 823 places |
| opening movements | ~826 | 826, all marked `is_opening_position` |
| fabric | 15,527.79 m, 80 SKUs | 15,527.79 m, 80 SKUs |
| December delta | 641 + 2 by decision | 643, none affecting a balance |
| job orders | 315 (23 open) | 315 (14 At workshop, 8 Waiting, 1 Finishing) |
| physical rolls | 522 | 522, 296 on a job order |
| gate | 11 passed | 11 passed, 0 failed, 0 blocked — CLEAN |

**The marker earned its keep on the first real run.** Production's 134
ledger rows kinded `Open Balance` were retired with everything else, and the
dry run said so before it was approved: *56434 historical movement(s)
currently build the balances.* The predicate it replaced would have said
56,300 and left 45,488 standing. Step 32 is why that did not happen.

Three things the plan did not anticipate, all found and fixed during the run.

### The migrations were applied as the wrong role

The plan says "run the migrations by hand", and by hand meant `psql` as the
`postgres` superuser. Migrations 0082–0084 had always run through the service
unit's `ExecStartPre`, as the application role, so every one of the database's
118 tables was owned by `worood_hub`. Applying 0084 as `postgres` left its new
table and view owned by `postgres` instead, and the opening balance refused
with `permission denied for table wh_roll_balances` — cleanly, in a
transaction, having written nothing.

Five objects were reassigned to the application role: `wh_roll_balances`,
`wh_roll_availability`, and the three functions 0082/0083/0085 created.
Nothing else in the schema was touched and no data moved.

**If these migrations are ever applied by hand again, apply them as the
application role**, or reassign afterwards. Ownership is not something the
migration files can assert for themselves.

### The configured workbook is not the Real workbook

`WAREHOUSE_SPREADSHEET_ID` on the server names a *different* workbook from
the one this migration was built against. Every one of the 56,434 imported
movements carries the Real book's id; the configured id is the book the
application itself has been running against, which is why that book has
`Rolls Register`, `QC Batches`, `App Audit Log` and the other tabs the
application creates, and why its `Workshop` tab holds 2 rows where the Real
book holds 1,015.

The first production extract was run without naming a workbook, so it read
the configured one and staged 38,252 rows of it under a run marked
`source=production`. Nothing domain-level was written — extract only writes
`wh_import_*` — but two of those rows were a `QC Batches` tab, and the
reconciliation gate counts staged `QC Batches` rows across every run. It
reported **BLOCKED**, correctly, over data that had no business being there.

The run was removed in one transaction, after a guard confirmed it had
produced no movements, no transform run, no QC batch and no approval. The
re-run named the Real book explicitly and staged 60,102 rows across 7 tabs,
and the extractor's own report confirmed the identification: *application
tabs this workbook has never had, which is expected of the Real book.*

**Name the workbook on every migration command.** A default that is right in
development and wrong in production is not a default, it is a trap.

### The decisions could not be recorded before the rows existed

`quarantine-decisions.ts` refuses to record a decision about a row that is
not in quarantine, which is the right rule and makes the order matter: the
ledger backfill parks the row, and only then can the decision be recorded.
So the December delta ran twice — 641 movements, then the two `IMPORT_AS`
rows once their decisions were in — and a third run inserted zero, which is
the idempotency check the plan asks for.

### Cutover

`WAREHOUSE_READS=postgres` and `WAREHOUSE_WRITES=postgres` were appended to
the environment file (both lines were absent, not empty) and the service
restarted, and the application logged both switches itself:
`warehouse.reads.postgres` and `warehouse.writes.postgres`. Health is ok on
loopback and through nginx, the worker is running, the Sheet outbox holds
nothing queued, and reconcile after the cutover is still CLEAN.

`WAREHOUSE_READ_COMPARE` was deliberately **not** enabled. It compares the
PostgreSQL answer against the Sheets answer, and the Sheets answer would come
from the configured workbook — the wrong one. It would have produced
mismatches that meant nothing. That is a decision to revisit once the
workbook question above is settled.

Backups: `worood_hub-20261209T002043Z.dump` taken before the migrations and
verified by a full restore into a scratch database with every count matching,
and `worood_hub-20261209T004234Z.dump` taken after the import and before the
cutover.
