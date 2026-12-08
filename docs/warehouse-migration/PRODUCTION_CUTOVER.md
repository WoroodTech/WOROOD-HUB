# Warehouse migration: the production procedure

Everything here happens **after** `deploy/release.sh` has run and the new
version is serving. The release does not touch Warehouse data; this document
is what does.

Written for the person at the terminal. Every command names where it runs,
what it does, whether it changes production data, and what success looks
like. Nothing is invented: every path, script, flag and variable below was
read out of this repository, and the outputs quoted are from the local
rehearsal against the Real workbook (read-only), not from imagination.

**The Real Google Sheet is read-only throughout.** Not by convention — every
migration command builds its Sheets client with the read-only flag, which
mints a `spreadsheets.readonly` token. A token minted for read cannot write.
See `BACKFILL_RUNBOOK.md` § "It cannot write to the spreadsheet".

---

## Where this stands — 2026-12-08

**Steps 1 to 8 are done.** The backfill ran on production on 8 December and
the reconciliation gate came back `10 passed, 0 failed, 0 blocked — CLEAN`, on
56,434 movements and 2,301 balance rows, with 868 quarantined rows all
settled and none outstanding. The read path has been compared against the Real
workbook and agrees at 2,288 of 2,299 places, the rest being the delta window
and one approved exclusion. The figures and the evidence are in
`review/NAME-RESOLUTION-FIX.md` §6 and §7.

All three Warehouse switches are **absent** from `api.env`. The application
still reads and writes Google Sheets exactly as it did before.

Separately, and not blocking: the Warehouse service-account key was
exposed in a terminal session on 8 December and is to be replaced. The
procedure is `SA-KEY-ROTATION.md`. It is independent of the cutover and
can be done before or after it, but **not during the freeze** — a
credential change mid-cutover adds a failure mode to the one window that
cannot absorb one.

**What is left is steps 9 to 15, and step 9 is the blocker.** The Real
workbook is in active daily use — rows dated `12/8/2026` were being entered
while the comparison above was running. The freeze has to be arranged with the
warehouse team before the delta can be taken, because anything entered after
the final extract is lost. Nothing in the remaining sequence is safe to start
without it.

---

## The map

| # | step | changes production data? | reversible? |
|---|---|---|---|
| 1 | Verify the release and the schema | no | — |
| 2 | Back up | no | — |
| 3 | Place the SKU exports | no (files only) | yes |
| 4 | Plan the backfill — dry run | **no** | — |
| 5 | Review the plan | no | — |
| 6 | Run the backfill, once | **yes** — fills the Warehouse tables | yes, trivially: nothing reads them |
| 7 | Verify what landed | no | — |
| 8 | Read comparison against the Real workbook — **done** | no | — |
| 9 | Freeze Warehouse writes | no | yes |
| 10 | Final delta: re-extract, compare, import | **yes** | yes |
| 11 | Reconcile again | no | — |
| 11b | Re-run the read comparison against the frozen workbook | no | — |
| 12 | Switch reads | no data change | yes, one variable |
| 13 | **Switch writes** | **yes** | **point of no return** |
| 14 | Unfreeze, final checks | — | — |
| 15 | Remove the SKU exports from the server | no | — |

Steps 1–8 can be done on an ordinary working day with nobody inconvenienced.
Steps 9–14 are the freeze window, 20–30 minutes (see `DELTA_AND_CUTOVER.md`
§5 for how that was measured).

---

## Before you start

Two things the rest of this depends on:

- **`WAREHOUSE_SA_KEY_B64` is already in `/etc/worood-hub/api.env`.** The
  backfill reads the workbook with the same service account the application
  uses. Nothing new has to be issued.
- **The server's `api.env` names the *Test* workbook.**
  `WAREHOUSE_SPREADSHEET_ID` on production is `1JmOjN6x…`, which is where the
  application has always run. The workbook this migration imports is the
  **Real** one, `1887QJM7…`. Every command below therefore sets
  `WAREHOUSE_SPREADSHEET_ID` explicitly — `backfill.js` takes it from the
  environment and has no `--spreadsheet=` of its own, so an invocation that
  omits it extracts the wrong document. `delta.ts` refuses to compare two runs
  that read different workbooks, which turns that mistake into a stop rather
  than a corruption, but do not rely on it.

  After step 13 neither workbook is read or written and the setting stops
  mattering.

- **`JWT_SECRET` is not touched by any of this.** Nothing below reads or
  writes it.

---

## 1. Verify the release and the schema

**Where:** on the server, as a user with sudo.
**Changes production data:** no. Every command here reads.

```bash
# the service is up and the new release is the live one
systemctl is-active worood-hub-api
cat /srv/worood-hub/current/RELEASE

# it answers
curl -fsS --max-time 3 http://127.0.0.1:3000/api/v1/health

# the schema advanced: these two numbers must be equal
sudo -u postgres psql -At -d worood_hub -c 'SELECT COUNT(*) FROM core_migrations'
ls /srv/worood-hub/current/api/db/migrations/*.sql | wc -l

# and no traffic setting has moved
grep -E '^WAREHOUSE_(WRITES|READS|READ_COMPARE)=' /etc/worood-hub/api.env
```

**Expect:** `active`; a `RELEASE` file naming the commit you deployed; the
health endpoint returning without error; **79 and 79**; and the three
`WAREHOUSE_*` lines either absent or empty.

**If the two counts disagree**, the release staged the compiled code but not
the migration SQL, or `ExecStartPre` failed. `journalctl -u worood-hub-api -n
80` will say which. Do not continue — the backfill refuses anyway (step 4),
but knowing why is faster than being refused.

---

## 2. Back up

**Where:** on the server.
**Changes production data:** no.

```bash
sudo worood-hub-backup
sudo worood-hub-restore --list | tail -3
```

**Expect:** the backup script finishes without error and the new dump is the
newest entry in the listing.

This is the rollback for steps 6 and 10. `deploy/rollback.sh` rolls back
**code only** — migrations are forward-only, and nothing in it removes
imported Warehouse rows. If the backfill has to be undone after the fact, it
is this dump, or the row-level undo in step 7.

For a cutover window, also take an EBS snapshot of the data volume. It is the
only thing that makes a schema problem recoverable without a restore.

---

## 3. Place the SKU exports

**Where:** your machine, then the server.
**Changes production data:** no — it puts three files on disk.

The three files, and why there are three: you supplied **two**, and one of
them is a workbook with two sheets. `import-skus.ts` reads CSV and TSV, not
`.xlsx`, so the workbook's two sheets were each written out as a TSV. No data
was generated, invented or added — the conversion is a format change and
nothing else.

| what you supplied | goes to the server as | rows |
|---|---|---|
| `products_with_sku (1).csv` | `/srv/import/products_with_sku.csv` | 175 + header |
| `SKUs for Event (3) Final.xlsx`, sheet 1 | `/srv/import/skus-sheet1.tsv` | 208 + header |
| `SKUs for Event (3) Final.xlsx`, sheet 2 | `/srv/import/skus-sheet2.tsv` | 8 + header |

```bash
# on the server
sudo install -d -o worood -g worood -m 0750 /srv/import

# from your machine
scp "products_with_sku (1).csv"            <server>:/tmp/products_with_sku.csv
scp "SKUs for Event (3) Final.sheet1.tsv"  <server>:/tmp/skus-sheet1.tsv
scp "SKUs for Event (3) Final.sheet2.tsv"  <server>:/tmp/skus-sheet2.tsv

# back on the server
sudo mv /tmp/products_with_sku.csv /tmp/skus-sheet1.tsv /tmp/skus-sheet2.tsv /srv/import/
sudo chown worood:worood /srv/import/*
sudo chmod 0640 /srv/import/*
```

**Expect:** three files, owned by `worood`, readable by nobody else.

### Why these are needed at all, and why only once

The migrations create the catalogue **tables**; they create **zero rows**.
The canonical Item Master is built during the backfill, from the workbook
plus these exports. Until the backfill runs, production's `cat_items` is
empty — so the information is not "already in PostgreSQL" anywhere that
production can reach.

They are a **migration input, not a runtime dependency**. Once step 6 has
run, nothing reads them again — not the application, not a restart, not a
future release. Step 15 deletes them.

They are **not in Git and must not be**. The two event sheets carry
`Price Before`, `Price After`, `Price of Bundle` and `Exclusive Price`
columns. `import-skus.ts` reads only the SKU and Name columns — the price
columns are never parsed and no price reaches the database — but the files
themselves are commercial data and belong on the server for an hour, not in
a repository forever. `.gitignore` carries patterns for all three.

---

## 4. Plan the backfill — dry run

**Where:** on the server.
**Changes production data:** **no.** Without `--apply` nothing runs at all;
the command prints what it would do and exits.

```bash
sudo install -d -o worood -g worood -m 0750 /srv/backfill
cd /srv/worood-hub/current/api

sudo -u worood env ENV_FILE=/etc/worood-hub/api.env \
  WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ \
  node modules/warehouse/migration/backfill.js \
    --sku-files=/srv/import/products_with_sku.csv,/srv/import/skus-sheet1.tsv,/srv/import/skus-sheet2.tsv \
    --decisions=/opt/worood-hub/docs/warehouse-migration/review/quarantine-decisions.real-workbook.json \
    --decided-by="<your name>" \
    --out=/srv/backfill/plan
```

`--out` is given even though the dry run writes nothing: without it the
default is `backfill-output/` **inside the release directory**, which is
wrong twice over — a release directory is replaced by the next deploy, and
the evidence for a migration should not live somewhere a deploy can delete.

**`node`, not `npx tsx`.** The release directory is installed with
`npm ci --omit=dev`, so `tsx` is not there. Only the compiled `dist/` runs on
the server, which is why the path has no `src/` in it and the file ends
`.js`.

**`--decisions` points into `/opt/worood-hub`, not the release directory.** A
release carries `dist/` and its production dependencies; it carries nothing
from `docs/`. The checkout at `REPO_DIR` is where that file lives. The
command resolves the path and refuses in the first second if it is wrong,
rather than at step 11 of 12.

**Expect** a header like this, and then twelve numbered steps and
`Nothing was run. Re-run with --apply.`:

```
Warehouse backfill
  database     worood_hub   ** production **
  steps        extract -> skus -> identity -> names -> historical-items ->
               items-tab -> names-again -> ledger -> transform -> serials ->
               quarantine -> reconcile
  output       /srv/backfill/plan
  decisions    /opt/worood-hub/docs/warehouse-migration/review/quarantine-decisions.real-workbook.json
  mode         plan only, nothing runs
  schema       79 of 79 migrations applied
```

**If the schema line is short**, or says the database has no
`core_migrations` table, stop and fix the release. The backfill refuses to
start into a schema the code has outrun: a half-migrated import is the one
failure that is genuinely painful to unwind.

---

## 5. Review the plan

**Where:** at your desk.
**Changes production data:** no.

Read the twelve steps and check:

- the database line says `worood_hub` and is marked production;
- `schema 79 of 79`;
- the three `--sku-files` paths are the files you placed, spelled right;
- the decisions path resolved;
- `--decided-by` is a person's name, not a placeholder. It is written onto
  every one of the 862 quarantine decisions and is the audit trail.

The decisions this will apply, which you are approving by running step 6:

| tab | reason | rows | disposition |
|---|---|---:|---|
| `Workshop` | `WORKSHOP_UNUSED_SERIAL` | 699 | DISCARD_SHEET_ARTEFACT |
| `Scarves Inventory` | `NO_ITEM_NAME` | 93 | DISCARD_SHEET_ARTEFACT |
| `Scarves Inventory` | `NO_WAREHOUSE` | 53 | EXCLUDE |
| `Rolls Inventory` | `ROLL_SPLIT_BETWEEN_JOB_ORDERS` | 11 | NOTED_ON_RECORD — these rows **did** import |
| `Rolls Inventory` | `ROLL_DRAW_NOT_IN_STOCK` | 4 | NOTED_ON_RECORD — these rows **did** import |
| `Scarves Inventory` | `NO_PROBE_VALUE` | 1 | STRUCTURAL_ROW |
| `Scarves Inventory` | `ITEM_EXCLUDED` | 1 | EXCLUDE |

### The one decision keyed to a row number, and why that is safe

Six of the seven are **rules**: they say "every `Workshop` row the extractor
marked `WORKSHOP_UNUSED_SERIAL`", and they match on content, whatever the row
numbers turn out to be. One is not. `Scarves Inventory` row **56381** is a
blank separator inside a transfer block, and it is named by its position.

A row number in a live spreadsheet is a position, not an identity. Insert one
row above 56381 and everything below shifts down by one; the decision written
for a blank separator would then land on whatever movement now occupies that
position — and it would land **silently**, because a row numbered 56381 still
exists and still carries the same quarantine reason.

So that decision also carries an `expect` block naming what the row must
still contain:

```json
"expect": {
  "0": "", "1": "", "8": "", "9": "", "10": "", "11": "",
  "12": "Transfer", "14": "Moataz"
}
```

Both halves matter. The filled cells say what it is; the **empty** ones — no
date, no item, no quantity in or out, no warehouse, no location — are the
defining property of a structural row, and are what a real movement shifting
into that position would violate first.

`quarantine-decisions.ts` checks this before writing, and on any mismatch
**refuses the entire file and records nothing** — the whole apply is one
transaction, so a drifted row stops the other 861 decisions too. That is
deliberate: a sheet that has shifted under one decision has probably shifted
under others, and a partial apply would be the worst of both.

You will see this, and the backfill will stop at step 11:

```
  Nothing was recorded. The whole file is one transaction.
    decisions no longer match the rows they were made about:
    CONTENT CHANGED: Scarves Inventory row 56381 (NO_PROBE_VALUE) is not the
      record this decision was made about:
      column 1: expected (empty), found Pearl Plain Bamboo
```

**What to do if it happens.** Do not edit the row number to make it pass.
Find the separator again in the final extract, confirm it is still a blank
separator, and update `sourceRow` *and* re-verify `expect` against the new
row. If the row is genuinely gone, delete the entry — a decision about a row
that no longer exists is refused too, and correctly.

A row-keyed decision with no `expect` block is now **refused outright**, so
this cannot be reintroduced by a future edit to the file.

The evidence behind each is in `SOURCE_OF_TRUTH.md` §8. **All seven are
settled** — see "The decision that went to the business" at the foot of this
document for the one that needed WoRood rather than the data, and which they
confirmed on 2026-12-07. Nothing in the quarantine review is still open, and
no step below is waiting on an answer.

---

## 6. Run the backfill — once

**Where:** on the server.
**Changes production data: YES.** This is the migration. It fills
`cat_items`, `wh_movements`, `wh_balances`, `wh_rolls`, `wh_job_orders` and
their neighbours. It does **not** change any traffic setting, so the
application carries on reading and writing Google Sheets exactly as before.

```bash
cd /srv/worood-hub/current/api
OUT=/srv/backfill/$(date -u +%Y%m%dT%H%MZ)

sudo -u worood env ENV_FILE=/etc/worood-hub/api.env \
  WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ \
  node modules/warehouse/migration/backfill.js --apply --confirm-production \
    --sku-files=/srv/import/products_with_sku.csv,/srv/import/skus-sheet1.tsv,/srv/import/skus-sheet2.tsv \
    --decisions=/opt/worood-hub/docs/warehouse-migration/review/quarantine-decisions.real-workbook.json \
    --decided-by="<your name>" \
    --out="$OUT"
```

`--confirm-production` is required and is typed once here; the orchestrator
passes it down to every step that writes. Without it the first writing step
refuses.

**Expect**, after roughly a minute, twelve `[ok]` steps and then:

```
  10 passed, 0 failed, 0 blocked

  CLEAN.

================================================================
Backfill complete in 1 min
================================================================
  movements                56434
  balances                 2301
  items                    509
  rolls                    522
  job orders               315
  quarantined, undecided   0
```

Those are the rehearsal's numbers against the Real workbook as of
2026-12-07. The workbook is live, so `movements` will be **at or above**
56,434 on the night — it only grows. `items`, `rolls` and `job orders` should
match closely; a large divergence in any of them is worth understanding
before step 12.

**`quarantined, undecided` must be 0.** It is the gate.

**If a step fails**, nothing after it runs. Read `$OUT/NN-<step>.txt` for the
full output of the step that failed, fix the cause, and resume:

```bash
sudo -u worood env ENV_FILE=/etc/worood-hub/api.env \
  WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ \
  node modules/warehouse/migration/backfill.js --apply --confirm-production \
    --from=<step-name> --run=<the import run id the extract printed> \
    --sku-files=... --decisions=... --decided-by="..." --out="$OUT"
```

Every step is idempotent: resuming at or before the failure is safe, and
re-running a completed step changes nothing.

**Run this once.** Running it a second time would not corrupt anything — the
ledger import is keyed on `(spreadsheet, tab, row)` and skips what it has
already taken — but there is no reason to, and a second run makes the
evidence directory ambiguous.

---

## 7. Verify what landed

**Where:** on the server.
**Changes production data:** no.

```bash
sudo -u postgres psql -d worood_hub <<'SQL'
\echo -- movements, balances, catalogue
SELECT (SELECT COUNT(*) FROM wh_movements)                              AS movements,
       (SELECT COUNT(*) FROM wh_balances)                               AS balance_rows,
       (SELECT SUM(qty)  FROM wh_balances)                              AS net_units,
       (SELECT COUNT(*) FROM cat_items
         WHERE merged_into IS NULL AND excluded_at IS NULL)             AS live_items,
       (SELECT COUNT(*) FROM wh_rolls)                                  AS rolls,
       (SELECT COUNT(*) FROM wh_job_orders)                             AS job_orders;

\echo -- the gate: must be 0
SELECT COUNT(*) AS undecided
  FROM wh_import_quarantine q
  LEFT JOIN wh_quarantine_decisions d
    ON d.tab = q.tab AND d.source_row = q.source_row AND d.reason = q.reason
  LEFT JOIN wh_quarantine_dispositions p ON p.code = d.disposition
 WHERE COALESCE(p.closes_gate, false) = false;

\echo -- quarantine, by group, with the decision taken
SELECT q.tab, q.reason, COUNT(*) AS rows, MAX(d.disposition) AS disposition
  FROM wh_import_quarantine q
  LEFT JOIN wh_quarantine_decisions d
    ON d.tab = q.tab AND d.source_row = q.source_row AND d.reason = q.reason
 GROUP BY 1, 2 ORDER BY 3 DESC;

\echo -- Apparel: every one of these must have sku NULL, by decision
SELECT COUNT(*) AS apparel_items,
       COUNT(i.sku) AS with_sku,
       COUNT(*) FILTER (WHERE i.sku IS NULL) AS sku_null
  FROM cat_items i JOIN cat_materials m ON m.id = i.material_id
 WHERE m.name = 'Apparel' AND i.merged_into IS NULL AND i.excluded_at IS NULL;

\echo -- source-to-database accounting for the ledger tab
-- Scoped to the newest run on purpose: after the step 10 re-extract there
-- are two runs staged, and an unscoped count doubles the staged figure.
SELECT (SELECT COUNT(*) FROM wh_import_rows
         WHERE tab = 'Scarves Inventory' AND source_row > 1
           AND run_id = (SELECT id FROM wh_import_runs
                          ORDER BY started_at DESC LIMIT 1))            AS staged,
       (SELECT COUNT(*) FROM wh_movements)                              AS imported,
       (SELECT COUNT(DISTINCT source_row) FROM wh_import_quarantine
         WHERE tab = 'Scarves Inventory')                               AS parked;
SQL
```

**Expect:** `undecided` = **0**; the quarantine table matching the seven
groups listed in step 5; `with_sku` = 0 and `sku_null` = `apparel_items` for
Apparel; and `staged = imported + parked − 1` (the one extraction refusal was
never staged — see `SOURCE_OF_TRUTH.md` §8).

**`live_items` will not equal the `items` number the backfill printed, and
should not.** The backfill's summary counts every row in `cat_items`; this
counts the ones a screen would offer. In the rehearsal that is **509** and
**321**: 509 rows, less 167 duplicates merged into their canonical item and
21 excluded as never-stock, leaves 321 live. The merged and excluded rows
stay — they are how a historical movement written under an old name still
resolves.

Also read the reconciliation report in full:

```bash
less "$OUT/12-reconcile.txt"
```

### If you need to undo step 6

Before any traffic setting has moved, the Warehouse tables are a copy nobody
reads. The cleanest undo is the backup from step 2. A row-level undo is also
available, since every imported row carries its import run:

```sql
-- Which run brought which rows in. Every imported movement carries its
-- import_run_id; a movement posted by the application does not.
SELECT r.id, r.started_at, r.source,
       (SELECT COUNT(*) FROM wh_movements m WHERE m.import_run_id = r.id) AS movements
  FROM wh_import_runs r ORDER BY r.started_at;
```

Deleting by run is a destructive operation with a dependency order; do it
from the restore, not by hand, unless somebody who knows the schema is
driving.

---

## 8. Read comparison — done, and not the way this file first described it

**Where:** off the server, read-only on both sides.
**Changes production data:** no.

**The live switch is not the gate on this deployment, and cannot be.**
`WAREHOUSE_READ_COMPARE=on` compares PostgreSQL against whatever workbook the
application is pointed at, and that is the **Test** workbook. Comparing the
migrated Real-workbook data against a different document makes every figure
disagree, so "zero unexplained mismatches" would be unreachable and
meaningless. It was switched on 2026-12-08, confirmed to start cleanly, and
switched back off; all three switches are absent from `api.env` again.

The comparison that carries the evidence is `compare-test-sheet.ts`, pointed
at the **Real** workbook and at a copy of the post-backfill database:

```bash
# on a machine whose DATABASE_URL is a non-production copy of production
DATABASE_URL=postgresql://.../wh_prod_rehearsal WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ   npx tsx src/modules/warehouse/migration/compare-test-sheet.ts --json=out.json
```

Both sides are read-only by construction: the spreadsheet client is built
with `readOnly`, and every append and write path calls `refuseIfReadOnly`
before it touches Google. PostgreSQL is read in a read-only transaction. The
command refuses a production-named database outright.

**Result, 2026-12-08** — balances, every place an item sits, after mapping
each ledger name to the canonical item it was merged into:

```
  2,288 places agree exactly
     11 differ        — every one PostgreSQL = sheet + 1, at WH-02
      1 sheet-only    — Worood Gift Package Bag, 11 units, the approved EXCLUDE
      0 PostgreSQL-only
```

Warehouse totals are identical on both sides, warehouse by warehouse.

The eleven are **the delta window, not defects**: sales entered into the Real
workbook after the 7 December extract. The live tab now runs to row 60,003
against the 57,090 staged, its newest rows are dated `12/8/2026`, and the
sheet has reached patch 6662 where the import stopped at 6655. Step 10 is
what collects them.

Everything else the tool reported is item naming (ledger name against
canonical catalogue name), the decided material reclassification, the coding
tables being a superset, and the declared date representation. Each is set out
in `review/NAME-RESOLUTION-FIX.md` §7.

**Re-run this comparison inside the freeze, after step 10c.** With the book
frozen and the window imported, the eleven should become zero. That is the
check that step 12 is safe, and it is cheap.

---

## 9. Freeze Warehouse writes

**Where:** with the warehouse team, and on the server.
**Changes production data:** no.

**Be straight about this: there is no API-level freeze switch.** It was
considered and is not built. What "frozen" means in practice is:

1. **Tell the warehouse team to stop** — no postings in HUB, and no hand
   edits to the spreadsheet. The second half no code can enforce, and it has
   to be arranged rather than assumed.
2. **Confirm the outbox is empty** before the final extract. Anything still
   queued is a write that has not reached the Sheet yet, and extracting
   before it lands loses it:

```bash
sudo -u postgres psql -At -d worood_hub -c \
  "SELECT status, COUNT(*) FROM wh_sheet_events
    WHERE status IN ('PENDING','SENDING','FAILED') GROUP BY 1"
```

**Expect:** no rows. If there are any, wait for the worker to drain them
(`systemctl status worood-hub-worker`) and check again. Do not go to step 10
until this is empty.

Do **not** set `WAREHOUSE_SHEETS_MODE=dry` as a freeze. Dry mode leaves the
movement queued and it flushes to the Sheet when the mode changes back —
which during a cutover means a write landing in the Sheet after PostgreSQL
has become authoritative.

Reads stay up throughout. This does not stop the rest of the application.

---

## 10. Final delta: re-extract, compare, import

**Where:** on the server, inside the freeze.
**Changes production data:** the re-extract writes staging rows only; the
import writes the window's new movements.

### 10a. Re-extract, nothing else

```bash
cd /srv/worood-hub/current/api
DOUT=/srv/backfill/delta-$(date -u +%Y%m%dT%H%MZ)

sudo -u worood env ENV_FILE=/etc/worood-hub/api.env \
  WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ \
  node modules/warehouse/migration/backfill.js --apply --confirm-production \
    --only=extract \
    --sku-files=/srv/import/products_with_sku.csv \
    --decisions=/opt/worood-hub/docs/warehouse-migration/review/quarantine-decisions.real-workbook.json \
    --decided-by="<your name>" --out="$DOUT"
```

**Expect:** one step, `[ok]`, and a line naming the new run:

```
  import run: 71e05674-ac87-42d3-bbd0-42e49b95bd04
```

**Write that id down.** Step 10c needs it.

(The `--sku-files` and `--decided-by` arguments are still required by the
pre-flight check even for a single step. One file satisfies it; the SKU step
is not in this run.)

### 10b. Compare the two runs

```bash
sudo -u worood env ENV_FILE=/etc/worood-hub/api.env \
  WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ \
  node modules/warehouse/migration/delta.js
```

**Changes production data:** no. It reads two staged runs and writes nothing
anywhere — not to the database and not to Google.

**Expect** a table per tab and a verdict. From the rehearsal:

```
  tab                       base     head  unchg  added  remvd  moved  modif
  Scarves Inventory        56582    56582  56582      0      0      0      0
  ...
  0 added · 0 removed · 0 moved · 0 modified
--------------------------------------------------------
  No moved or modified row is already in the ledger, so the
  additions can be imported by row number safely.
--------------------------------------------------------
```

On the night there will be some additions — the window's real work. **Review
every `moved`, `modified` or `removed` row before continuing.** Those are
rows that changed under a row number already imported, and the importer
cannot resolve them on its own. If the verdict warns rather than clears, stop
and decide each one.

### 10c. Import the delta and rebuild

```bash
sudo -u worood env ENV_FILE=/etc/worood-hub/api.env \
  WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ \
  node modules/warehouse/migration/backfill.js --apply --confirm-production \
    --from=ledger --run=<the id from 10a> \
    --sku-files=/srv/import/products_with_sku.csv \
    --decisions=/opt/worood-hub/docs/warehouse-migration/review/quarantine-decisions.real-workbook.json \
    --decided-by="<your name>" --out="$DOUT"
```

`--run=` is **required** on production. Left to pick a run itself, the ledger
step could import a population nobody reviewed, so it refuses.

This runs ledger → transform → serials → quarantine → reconcile. Rows already
imported are skipped; only the window's additions land.

---

## 11. Reconcile — the gate

Step 10c ends with it. Read it in full:

```bash
less "$DOUT/05-reconcile.txt"
```

**Expect:** `10 passed, 0 failed, 0 blocked` and `CLEAN.`

**Do not continue past a failed or blocked check.** Every check names what it
compared; a failure is a real disagreement between the Sheet and the
database, and switching reads over a disagreement is how a wrong number
reaches a screen with nobody's name on it.

---

## 11b. Re-run the read comparison — the eleven must become zero

**Where:** off the server, read-only on both sides.
**Changes production data:** no.

Step 8 compared the migrated data with the Real workbook and found 2,288
places agreeing, 11 differing, and 1 sheet-only. The 11 were the window's
sales, entered after the 7 December extract. Step 10 has just imported that
window, so **they should now be zero.**

Take a copy of production into a non-production-named database and run:

```bash
DATABASE_URL=postgresql://.../wh_cutover_check WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ   npx tsx src/modules/warehouse/migration/compare-test-sheet.ts --json=out.json
```

**Expect:** every place agreeing except `Worood Gift Package Bag`, which is
the approved `EXCLUDE` and stays. Any other difference is a row the delta did
not carry across — **stop and find it before step 12.** This is cheap, it is
the last check that costs nothing to fail, and it is the one that proves the
screens will show the frozen sheet's own figures.

---

## 12. Switch reads to PostgreSQL

**Where:** on the server, inside the freeze.
**Changes production data:** no — it changes which store answers a question.
**Reversible:** yes, completely. Until step 13, the Sheet is still receiving
every write and is still current.

```bash
sudo sed -i 's/^WAREHOUSE_READS=.*/WAREHOUSE_READS=postgres/' /etc/worood-hub/api.env
grep -E '^WAREHOUSE_READS=' /etc/worood-hub/api.env    # must read exactly: postgres
sudo systemctl restart worood-hub-api
curl -fsS --max-time 3 http://127.0.0.1:3000/api/v1/health
journalctl -u worood-hub-api -n 50 | grep warehouse.reads.postgres
```

**Expect** one log line at startup saying reads are being answered from
PostgreSQL and the spreadsheet is no longer read.

Setting this turns read comparison off by itself — there is nothing left to
compare against.

**Then verify by eye, before step 13.** Open the Warehouse screens and check
them against the frozen Sheet: item list, balances by warehouse, a few
movement histories, the rolls register, a job order. This is the last
checkpoint where going back costs nothing.

**To roll back:** set `WAREHOUSE_READS=` empty, restart. The Sheet answers
again and nothing has been lost.

---

## 13. Switch writes to PostgreSQL

**Where:** on the server, inside the freeze.
**Changes production data: YES, and this is the point of no return.** The
first movement that lands only in PostgreSQL makes the Sheet stale.

```bash
sudo sed -i 's/^WAREHOUSE_WRITES=.*/WAREHOUSE_WRITES=postgres/' /etc/worood-hub/api.env
grep -E '^WAREHOUSE_WRITES=' /etc/worood-hub/api.env    # must read exactly: postgres
sudo systemctl restart worood-hub-api
curl -fsS --max-time 3 http://127.0.0.1:3000/api/v1/health
journalctl -u worood-hub-api -n 50 | grep warehouse.writes.postgres
```

**Expect** one log line saying movements are being written to PostgreSQL and
Google Sheets no longer receives them.

One switch moves all nine write domains at once, by design. A receive landing
in PostgreSQL while a transfer landed in the Sheet would leave two partial
records of the same day and no way to reconcile them.

### Rollback after this point, stated honestly

It is not free and will not be described as though it were. Going back means
replaying every PostgreSQL write into the Sheet, in order. That is the outbox
path, so it is possible — but it is a recovery operation with its own
verification, not a flag. Budget for it accordingly, and treat step 12's
verification as the real decision point.

---

## 14. Unfreeze and final checks

**Where:** with the team, and on the server.

```bash
# nothing is queued for the Sheet any more
sudo -u postgres psql -At -d worood_hub -c \
  "SELECT COUNT(*) FROM wh_sheet_events WHERE status IN ('PENDING','SENDING','FAILED')"

# movements are arriving in PostgreSQL
sudo -u postgres psql -At -d worood_hub -c \
  "SELECT COUNT(*) FROM wh_movements
     WHERE import_run_id IS NULL AND posted_at > now() - interval '30 minutes'"
```

**Prove it before you tell anybody writes are open.** Post one real movement
yourself and watch it land in `wh_movements` with `import_run_id IS NULL`,
and confirm the spreadsheet did **not** receive it:

```bash
# the movement you just posted, by its own account
sudo -u postgres psql -At -d worood_hub -c   "SELECT posted_at, source_tab, COALESCE(source_row,0)
     FROM wh_movements WHERE import_run_id IS NULL
    ORDER BY posted_at DESC LIMIT 3"

# and nothing was queued for Google by it
sudo -u postgres psql -At -d worood_hub -c   "SELECT COUNT(*) FROM wh_sheet_events WHERE created_at > now() - interval '10 minutes'"
```

**Expect:** the movement present, `source_row` 0 (the application writes no
row number), and **zero** new sheet events. Open the Real workbook and
confirm by eye that no row was added to `Scarves Inventory`.

That is the end-to-end proof, and it is the gate on unfreezing. If the
movement is not in `wh_movements`, or a sheet event appeared, roll back to
`WAREHOUSE_WRITES=` empty and restart before anyone else posts.

Only then tell the team writes are open.

Take another backup once the first hour of real traffic has landed.

---

## 15. Remove the SKU exports

**Where:** on the server.
**Changes production data:** no.

```bash
sudo shred -u /srv/import/products_with_sku.csv \
               /srv/import/skus-sheet1.tsv \
               /srv/import/skus-sheet2.tsv
sudo rmdir /srv/import
```

Nothing reads them after step 6. Leaving commercial pricing on a web server
because a migration once needed the SKU column is not a trade anybody chose.

Keep `/srv/backfill/` — it is the evidence for what was imported and what was
decided, and it is the only copy.

---

## Step 6 is not part of any release, and never will be

Verified in the files, not assumed:

- `deploy/release.sh` builds, swaps the symlink, restarts and health-gates.
  It contains no reference to the Warehouse backfill.
- `deploy/systemd/worood-hub-api.service` has exactly one `ExecStartPre` —
  the schema migrator — and one `ExecStart`, the application.
  `worood-hub-worker.service` has no `ExecStartPre` at all.
- No runtime code anywhere imports `modules/warehouse/migration/`.
- Every one of the 21 command files in that directory is guarded with
  `if (require.main === module)`, so importing one would not run it either.
  (The other two files there are libraries with no `main` at all.)
- `apps/api/package.json` has no `postinstall`, `prepare` or any other npm
  lifecycle script. `npm ci` on the server cannot trigger it.
- The release directory does not even contain the decisions file the
  backfill requires — that lives in `docs/`, which a release never stages —
  so a backfill started by accident would refuse in its first second.

A future release applies new migrations and restarts the service. It does not
and cannot re-run the historical import.

---

## The decision that went to the business — settled

Two rows on `Scarves Inventory` — **50972 and 50973** — are a Transfer of
**147 units of Frappe Innercap Bamboo**, entered by Moataz: 147 out on one
row, 147 in on the next, with no warehouse named on either.

This was the only one of the 862 quarantined rows that could not be settled
from the data. It could have been imported as a pair under `IMPORT_AS` if the
two source and destination warehouses were known.

**WoRood confirmed EXCLUDE on 2026-12-07.** The warehouses are not known, and
the instruction was explicit that they are not to be invented. The
disposition in
`docs/warehouse-migration/review/quarantine-decisions.real-workbook.json`
stays `EXCLUDE` for all 53 `NO_WAREHOUSE` rows including this pair, and the
rationale there records the decision, its date and its reasoning.

**Nothing to do before step 6.** The decision is already in the file the
backfill reads.

What the exclusion gives up is the record that the transfer happened and
which two places it moved between. What it does not give up is any stock
figure: the pair nets to zero, and the sheet's own Balance column reads 0 on
both legs. Both rows keep their cells in `wh_import_quarantine` in full, so
if the two warehouses are ever established the movement is recoverable from
the evidence. An exclusion here is a decision not to guess, not a deletion.

You can confirm it landed after step 6:

```sql
-- the decision, and who made it
SELECT q.source_row, d.disposition, d.decided_by, d.decided_at
  FROM wh_import_quarantine q
  JOIN wh_quarantine_decisions d
    ON d.tab = q.tab AND d.source_row = q.source_row AND d.reason = q.reason
 WHERE q.tab = 'Scarves Inventory' AND q.source_row IN (50972, 50973);

-- that nothing was imported from them
SELECT COUNT(*) AS imported FROM wh_movements
 WHERE source_tab = 'Scarves Inventory' AND source_row IN (50972, 50973);

-- and that the movement is still recoverable from the evidence
SELECT source_row,
       cells->>0  AS date,
       cells->>1  AS item,
       cells->>8  AS stock_in,
       cells->>9  AS stock_out,
       cells->>12 AS tr_kind,
       cells->>13 AS sheet_balance,
       cells->>14 AS entered_by
  FROM wh_import_quarantine
 WHERE tab = 'Scarves Inventory' AND source_row IN (50972, 50973)
 ORDER BY source_row;
```

**Expect:** two decisions, both `EXCLUDE`, both carrying the name you passed
to `--decided-by`; `imported` = **0**; and both rows still holding all 21 of
their cells. In the rehearsal that last query returns

```
 50972 | 11/29/2026 | Frappe Innercap Bamboo |     | 147 | Transfer | 0 | Moataz
 50973 | 11/29/2026 | Frappe Innercap Bamboo | 147 |     | Transfer | 0 | Moataz
```

— the 147 out, the 147 in, the date, the kind and the person, all kept. The
`sheet_balance` of 0 on both is the sheet's own arithmetic agreeing that the
pair nets to nothing. Only the two warehouse columns are empty, which is the
whole reason the rows could not be imported and the whole reason they were
not guessed at.
