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
decisions. The two code fixes are sufficient on their own.

---

## 2. What the two fixes do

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

That is the correct destination. The approved decision in
`quarantine-decisions.real-workbook.json` is a rule covering
`Scarves Inventory / NO_WAREHOUSE`, disposition `EXCLUDE`, with the 147-unit
pair named explicitly in its rationale and the reason it is excluded rather
than imported recorded in full. The rule was never premature in substance; it
was simply waiting for rows to reach the reason it governs.

So the exclusion is preserved, the audit record is preserved, and both rows'
cells stay in `wh_import_quarantine` exactly as they are now.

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

Both defects are provably caught, not merely covered: reverting the Defect B
fix produces 5 failures that reproduce the production symptom exactly
(`ITEM_EXCLUDED`, net 3 instead of 8, `CREATE_RETIRED` still fine); reverting
the Defect A fix produces 2 failures in which a production run names the dev
table.

Full warehouse suite on a freshly migrated database — see §8 for the result.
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
| 4 | Re-run `--only=names` against the same run id | `wh_item_name_map` |
| 5 | **Gate:** `wh_item_name_map` must equal `wh_item_name_map_dev` row for row — 291 names, same items. Any difference, stop. | — |
| 6 | Clear the stale quarantine (see below) | `wh_import_quarantine` |
| 7 | Re-run `--from=ledger` with the same run id | `wh_movements`, `wh_balances` |
| 8 | Remaining steps: transform, serials, quarantine decisions, reconcile | as documented |
| 9 | Reconciliation gate must pass with no undecided quarantine | — |

Switches stay disabled throughout. Reads and writes continue through Google
Sheets. This plan does not touch application cutover.

### The one open question: stale quarantine rows — step 6

`backfill-ledger.ts` parks skipped rows in quarantine idempotently — a re-run
will not stack duplicates — but it never *removes* a quarantine row whose
underlying row has since become importable. So after the re-run, the 54,501
`ITEM_NAME_UNRESOLVED` and 1,560 `ITEM_EXCLUDED` rows would still be sitting in
`wh_import_quarantine` describing rows that are now in `wh_movements`. The
reconciliation gate counts quarantine, so it would block, and the quarantine
would be actively misleading.

`transform.ts` and `transform-qc.ts` both handle this by deleting their own
tab's quarantine for the run before re-writing it. `backfill-ledger.ts` is the
odd one out.

Two ways to resolve it, and this is a decision for you:

- **(a) Operational, recommended for this recovery.** A single scoped
  `DELETE FROM wh_import_quarantine WHERE run_id = '99c46ff8…' AND tab =
  'Scarves Inventory' AND reason IN ('ITEM_NAME_UNRESOLVED','ITEM_EXCLUDED')`
  immediately before step 7, inside the backup window. The re-run then re-parks
  whatever genuinely still cannot be imported, including the `NO_WAREHOUSE`
  pair. Nothing else is touched; `wh_quarantine_decisions` is empty, and no
  foreign key points at these rows. Reversible from the step-3 backup.
- **(b) Code change.** Make `backfill-ledger.ts` delete-then-rebuild its own
  run/tab quarantine, matching `transform.ts`. Better in the long run — it
  closes the same trap for every future resume — but it is a third change
  beyond the two you asked for, so I have not written it.

I would do (a) now and (b) as a separate, reviewed change afterwards. Say if
you would rather have (b) in this branch instead.

### Rollback

`worood_hub-20261207T155228Z.dump` restores the database to the state before
the first import attempt. `deploy/release.sh` keeps the previous release and
swaps the symlink back; the migration set is unchanged, so a code rollback
needs no database rollback.

---

## 8. What is not done

- Nothing is deployed. Nothing on production has been modified in this work —
  every query above was a read-only `SELECT`.
- The branch is not merged.
- Steps 3–9 of the recovery plan await your approval.
