# Production dry-run execution plan

Written 2026-12-06, after the Test Sheet rehearsal was accepted.

This is the plan for everything between "the rehearsal works" and "production
is backfilled". It adds no phase to the migration: it is the existing sequence
in `BACKFILL_RUNBOOK.md`, with the production specifics filled in, the
read/write boundary marked on every step, and the blockers named.

**Nothing in Gate 1 touches the Production Sheet or production data.**

---

## Gate 0 — what is already true

The rehearsal is clean: 8 reconciliation checks pass, 31 quarantined rows all
decided, 18 warehouse test files and 855 assertions pass, and the backfill is
byte-identical on a second run.

Rehearsal figures are not targets and are not carried forward. What carries
forward is that the commands behave.

---

## 1. Production database preparation

### 1.1 What is pending: migrations 0052-0070

Nineteen migrations. The production-named database reachable from the
development machine is at **0051** — 54 applied, the most recent
`0051_workshop_stage_permissions.sql` on 2026-11-25. It holds 4 `wh_` tables
from `0047_warehouse_core` and **no `wh_movements` table at all**.

| # | What it changes |
|---|---|
| 0052 | Foundation, 13 tables: `wh_warehouses`, `wh_locations`, `wh_settings`, `wh_costs`, `wh_roll_catalogue`, `wh_status_domains`, `wh_statuses`, `wh_status_transitions`, `wh_serials`, `wh_operations`, and the staging trio `wh_import_runs` / `wh_import_rows` / `wh_import_quarantine`. Seeds the status vocabularies. |
| 0053 | `wh_item_name_map` and `wh_item_name_map_dev` — where a decision about a legacy ledger name is recorded. Production and rehearsal decisions live in separate tables **by design**. |
| 0054 | The rolls cycle, 8 tables: `wh_job_orders`, `wh_rolls`, `wh_roll_batches`, `wh_roll_stages`, `wh_roll_lots`, `wh_roll_plan_log`, `wh_roll_events`, `wh_transform_runs`. Adds `wh_rolls_open_ctn_idx` — one open roll per (fabric, carton). |
| 0055 | Operations and documents: `wh_return_issues`, `wh_patches`, `wh_patch_comments`, `wh_documents`. |
| 0056 | The two reading tabs as views (`wh_rolls_tracker`, `wh_rolls_receipts`); adds `wh_statuses.tracker_label` and populates it. |
| 0057 | The Item Master: `cat_materials`, `cat_categories`, `cat_sku_counters`, `cat_items`. This is where SKU allocation lives. |
| 0058 | One item, many SKUs: `cat_item_skus`, `cat_sku_resolution`. |
| 0059 | `cat_identity_decisions`, `wh_ledger_kind_rules` — where a person's decision outranks the classifier. |
| 0060 | `wh_ledger_name_decisions` — the vocabulary for an unplaceable ledger name. |
| 0061 | `wh_approvals_legacy`, and the materials seed. |
| 0062 | The `Unclassified` category, for items whose category the source does not state. |
| 0063 | **The ledger**: `wh_movements` (append-only) and `wh_balances` (projection), the maintaining trigger, and `wh_rebuild_balances()`. |
| 0064 | Quality: `wh_qc_batches`, `wh_qc_lines`, `wh_qc_rounds`, `wh_qc_round_lines`, `wh_qc_batch_status`. |
| 0065 | Quarantine decisions: `wh_quarantine_dispositions`, `wh_quarantine_decisions`, `wh_quarantine_status`. |
| 0066 | One item per name, enforced as a unique index. |
| 0067 | Ledger corrections: `wh_movement_effects`, `wh_movement_corrections`. |
| **0068** | `cat_item_names` — one item, many names. Lets a Sheet spelling attach to an existing item **without** touching `legacy_item_name`, which is the historical ledger join key. |
| **0069** | `wh_movements.checkpoint_global`. The ledger has two order channels and the schema had only one checkpoint column, so every global-channel movement imported without the checkpoint belonging to it. Column added; `checkpoint` deliberately **not** renamed. |
| **0070** | The `STRUCTURAL_ROW` quarantine disposition — a row a person typed as part of the sheet's layout, as distinct from one the spreadsheet produced itself. Counted separately in production reporting. |

### 1.2 Safety properties of the chain — verified, not assumed

- **Additive relative to the live application.** Every `CREATE TABLE` and
  `ALTER TABLE` in 0052-0070 targets a `wh_` or `cat_` object. No table the
  running application uses today is altered.
- **No destructive statement operates on pre-existing data.** The three that
  exist are internal to the chain: 0056 updates `wh_statuses` (created in
  0052), 0059 updates `cat_items` (created in 0057), and the
  `DELETE FROM wh_balances` in 0063 is inside the body of
  `wh_rebuild_balances()` — it runs when the function is called, not when the
  migration is applied.
- **Each migration runs in its own transaction** and records its SHA-256. A
  migration edited since it was applied makes the runner refuse to start,
  rather than drift silently.
- The runner has **no production confirmation prompt**, and should not — the
  safety here is the transaction and the checksum.

### 1.3 Verifying production without modifying it

Read-only. Run on the production host, or anywhere pointed at the production
database:

```
psql "$DATABASE_URL" -c "SELECT current_database(), current_user, version();"
psql "$DATABASE_URL" -c "SELECT count(*) applied, max(filename) latest FROM core_migrations;"
psql "$DATABASE_URL" -c "SELECT filename, applied_at FROM core_migrations ORDER BY id DESC LIMIT 5;"
psql "$DATABASE_URL" -c "SELECT to_regclass('wh_movements') AS ledger, to_regclass('cat_item_names') AS names;"
```

The last one answers the whole question in one line: both null means the
entire chain is outstanding.

### 1.4 What else can be prepared without the Sheet

- **Applying 0052-0070 needs no separate step.** The systemd unit runs the
  migration runner in `ExecStartPre`, so they apply when the release starts
  and the deploy rolls back if they fail. See §5.
- **The warehouse reference data needs no separate step either.** `0052` seeds
  it: WH-01 to WH-05 with their flags, the retired places (WH-06 to WH-09,
  BAZZAR, Global, WH-05 (Old Transit)) marked retired, the ten locations
  (`WH-02/Local`, `WH-02/Global`, `WH-04/B`, `WH-04/C`, `WH-04/Sewing`,
  `WH-04/Hold for Revision`, `WH-04/Photoshots`, `WH-05/Worood Quality`,
  `WH-05/Workshop Quality`, `WH-05/Return Check`), the five settings and the
  status vocabularies — each `ON CONFLICT DO NOTHING`, so it cannot disturb a
  row that already exists.

  **`npm run seed` is a different thing and must not be run.** It is the
  application's original fixture data, it is unrelated to the warehouse
  schema, and the warehouse migration never calls it.
- Place the three SKU reference files on the instance — see Prerequisite 2.
- Confirm `REDIS_URL` and the API build, since the Gate 4 endpoint switch
  depends on them.

### 1.5 Environment, credentials, permissions, infrastructure

| Name | Needed for | On the instance |
|---|---|---|
| `DATABASE_URL` | everything | written by `ec2-bootstrap.sh` |
| `WAREHOUSE_SA_KEY_B64` | the Sheet read | **not provisioned — see Blocker 2** |
| `WAREHOUSE_SPREADSHEET_ID` | the Sheet read | not provisioned, and **not required**: `--spreadsheet=<id>` supplies it per run, and the client only insists on the id *or* the override |
| `WAREHOUSE_SHEETS_MODE` | the runtime read path | not provisioned; defaults to `off`, which is correct until cutover |
| `REDIS_URL`, `PORT`, `PORTAL_URL` | the API itself | written by `ec2-bootstrap.sh` |

Infrastructure: PostgreSQL 16 on the instance itself, Redis, the API host. No
new infrastructure.

---

## 2. Production dry-run sequence

**R** = reads only. **W(db)** = writes to the production database.
**W(sheet)** = writes to the spreadsheet — nothing in this migration is ever
W(sheet).

Run from `apps/api`. Take the run id the extract prints and pass it to every
later step; do not rely on the default.

### Step 0 — prove the target (R)

```
npx tsx -e "import {one,closeDb} from './src/common/db'; \
  (async()=>{console.log(await one('select current_database() db, current_user u')); \
   await closeDb();})()"
```

`DATABASE_URL` is the only thing that decides this — not `NODE_ENV`, not the
working directory, not which terminal you are in.

### Step 1 — the smallest possible Sheet read (W(db), ~10 rows)

```
npx tsx src/modules/warehouse/migration/extract.ts \
    --spreadsheet=<REAL_SHEET_ID> \
    --tabs="Rolls Settings" \
    --source=production --confirm-production
```

One tiny tab, on purpose. It proves the id resolves, the service account can
see the workbook, and the credentials load — before anything large is touched.
Check the printed workbook title and tab list are the workbook you mean.

### Step 2 — full extraction, gaps included (W(db), staging only)

```
npx tsx src/modules/warehouse/migration/extract.ts \
    --spreadsheet=<REAL_SHEET_ID> \
    --tabs="Scarves Inventory,Rolls Register,Rolls Workshop,Rolls Batches,Creating New Item,Keys" \
    --source=production --confirm-production
```

Writes to `wh_import_rows` and `wh_import_quarantine` only. **No movement, no
item, no roll is created.** The read is windowed to the live grid height, and
a window that comes back empty does not end the read — so data resuming after
a gap of thousands of blank rows is picked up. Check the rows-per-tab and the
source-row range against what the workbook looks like.

### Step 2b — build the Item Master (R, then W(db))

**This step was missing from the written sequence and is not optional.** On
production `cat_items` starts empty, and a ledger name can only resolve to an
item that exists. Without it every name in step 3 is unresolved and the
backfill has nothing to post against.

Three commands, in this order:

```
# a. adopt the approved SKUs from the reference files, exactly as exported
npx tsx src/modules/warehouse/migration/import-skus.ts
npx tsx src/modules/warehouse/migration/import-skus.ts --apply --confirm-production

# b. match the Sheet's own Items tab against them
npx tsx src/modules/warehouse/migration/map-sheet-items.ts
npx tsx src/modules/warehouse/migration/map-sheet-items.ts --apply --confirm-production

# c. one item per product, not one per SKU
npx tsx src/modules/warehouse/migration/reconcile-item-identity.ts --json=identity.json
npx tsx src/modules/warehouse/migration/reconcile-item-identity.ts --apply --confirm-production
```

**(a) never generates a SKU.** Every row is adopted with its string exactly as
exported, prefix and all; the generator is not reachable from that path.

**(b) is where the agreed matching process lives**, and the answer to whether
it is needed on production is yes. Exact name, then similar name compared on
Material *and* Category, then existing catalogue coverage, and only then a new
item — whose SKU comes from the Material/Category/counter allocator. An
approved SKU is never regenerated or renumbered; ambiguity comes out as
`REVIEW` and nothing is written for it. It is also the only path by which a
product that genuinely has no SKU reaches `cat_items`.

Run each as a report first and read it. The reports are the whole point of the
step: (b)'s report is what tells you whether the Items tab holds products the
reference files do not.

### Step 3 — reconcile the item names (R, then W(db))

```
npx tsx src/modules/warehouse/migration/item-name-mapping.ts --json=names.json
# decide each unresolved name: MATCH / CREATE_RETIRED / EXCLUDE
npx tsx src/modules/warehouse/migration/item-name-mapping.ts --apply-confirmed

# carry out the CREATE_RETIRED decisions — products that were really in the
# warehouse, are no longer sold, and have no catalogue item
npx tsx src/modules/warehouse/migration/create-historical-items.ts
npx tsx src/modules/warehouse/migration/create-historical-items.ts --apply --confirm-production
```

Production reads `wh_item_name_map`. **Rehearsal decisions are never
promoted** — they live in `wh_item_name_map_dev`, and every production name is
decided again.

### Step 4 — the rest of the domain (R, then W(db))

The ledger is not the only thing being migrated. These carry the rolls cycle,
the quality history, the approval history and the serial counters, and they
are independent of the ledger backfill — run them whenever the staging they
read exists.

```
npx tsx src/modules/warehouse/migration/transform.ts --apply --confirm-production
npx tsx src/modules/warehouse/migration/transform-qc.ts --apply --confirm-production
npx tsx src/modules/warehouse/migration/import-legacy-approvals.ts --apply --confirm-production
npx tsx src/modules/warehouse/migration/seed-serials.ts --apply --confirm-production
```

Each is a report without `--apply`. `seed-serials.ts` sets each counter to
carry on from the last number issued, and leaves a counter already ahead of
the data alone — so running it twice cannot rewind a series.

### Step 5 — quarantine the rows that name no item (R, then W(db))

```
npx tsx src/modules/warehouse/migration/quarantine-nameless-rows.ts
npx tsx src/modules/warehouse/migration/quarantine-nameless-rows.ts --apply
```

**Do not skip, and run before the report.** Without it those rows are skipped
in passing and never reach `wh_import_quarantine`, so the reconciliation
describes a smaller population than the sheet holds. Writes to
`wh_import_quarantine` only; decides nothing. **See Blocker 2.**

### Step 6 — decide the quarantine (R, then W(db))

```
npx tsx src/modules/warehouse/migration/quarantine-decisions.ts            # report + CSV
npx tsx src/modules/warehouse/migration/quarantine-decisions.ts \
    --apply=<production decisions file> --decided-by="<name>"
```

**A new decisions file.** The rehearsal file is keyed on
`(tab, source row, reason)`, and a Test Sheet row number means nothing on the
Real Sheet. Dispositions `DISCARD_SHEET_ARTEFACT`, `STRUCTURAL_ROW`,
`EXCLUDE` and `IMPORT_AS` settle the gate; `DEFER` leaves it open.

### Step 7 — the Pre-Backfill Report (R) — the review gate

```
npx tsx src/modules/warehouse/migration/backfill-ledger.ts \
    --run=<run id from step 2> \
    --tabs="Scarves Inventory" \
    --warehouses="WH-01,WH-02,WH-03,WH-04,WH-05" \
    --json=pre-backfill.json
```

**Writes nothing — that is the default, and importing takes a separate flag.**
This is what you read and authorize. Look hardest at: any required column
reported missing; unresolved item names; unknown warehouses or locations;
`DUPLICATE_KEY` findings on rolls; and the movement, quantity and date-span
totals.

→ **STOP. Gate 3 begins here and needs explicit approval.**

### Step 8 — the import (W(db)) — Gate 3 only

```
npx tsx src/modules/warehouse/migration/backfill-ledger.ts \
    --run=<the same run id> \
    --tabs="Scarves Inventory" \
    --warehouses="WH-01,WH-02,WH-03,WH-04,WH-05" \
    --apply --confirm-production
```

Same `--run`, same `--tabs`, same `--warehouses` as the approved report, or
the report described something else. Both `--confirm-production` and `--run`
are **required** here and the command refuses without either — the first so it
cannot default into production, the second so it cannot import a run the
approved report did not describe.

### Step 9 — reconcile (R)

```
npx tsx src/modules/warehouse/migration/reconcile.ts
```

Must read `CLEAN`. A check that cannot run reports BLOCKED, never PASSED.

---

## 3. Data safety confirmations

**No Test-Sheet row-number decision is reused in production.** Quarantine
decisions are keyed on `(tab, source row, reason)`, and the apply path refuses
a decision for a row that is not in quarantine. Ledger name decisions live in
a physically separate table (`wh_item_name_map_dev` vs `wh_item_name_map`). A
new production decisions file is written at Step 6.

**Empty rows, formula residue, structural rows and incomplete records are
handled generically.** Classification is `data` | `orphan` | `blank`, from a
probe column that is always typed and never computed, plus the substantive
columns — per tab, by header name. Verified by scan: no row number, row count,
gap boundary or Test-Sheet product name appears anywhere in `extract.ts`,
`backfill-ledger.ts`, `tabs-to-extract.ts`, `tabs.ts` or `transform.ts`. The
only numeric constant is the 5,000-row read window, a batch size overridable
with `--window`.

**Every imported record stays traceable.** Each movement carries
`import_run_id`, `source_spreadsheet_id`, `source_tab` and `source_row`, and
the reconciliation joins all of them back to a staged row and compares
quantities. In rehearsal all 33,295 movements joined back and matched.

**Duplicate roll keys are reported and quarantined, never discarded or
modified.** `wh_rolls_open_ctn_idx` rejects a second *open* roll for one
(fabric, carton); the row goes to `wh_import_quarantine` whole, with every
cell, and appears in the Pre-Backfill Report under `DUPLICATE_KEY`. Carton
numbers recurring after a roll closes are permitted — in rehearsal 10 of 402
(fabric, carton) pairs repeated, and all 10 had at most one roll open.

**Source quantities and historical records are preserved.** Nothing in the
import adjusts a quantity, invents a correcting movement, or rewrites a source
row. `wh_movements` is append-only; a correction is a separate reversal row
under 0067, and in rehearsal none was applied. Negative balances are left
exactly as the source produced them.

---

## 4. Approval gates

| Gate | What happens | Needs |
|---|---|---|
| **1. Preparation, no Sheet access** | Deploy the release — 0052-0070 apply in `ExecStartPre`; run the post-deployment checks; seed WH-01 to WH-05 and their locations | A deploy window |
| **2. First read-only access, and the report** | Steps 1-7: small read, full extraction, staging, name mapping, quarantine, Pre-Backfill Report | Real Sheet id; Viewer for the service account |
| **3. Staging to backfill** | Step 8, then Step 9 | **Explicit approval, after reading the Pre-Backfill Report** |
| **4. Endpoint switch and cutover** | `WAREHOUSE_SHEETS_MODE`, read-path switch, cutover | **Explicit approval** |

Gate 2 writes staging rows, catalogue items and quarantine records to the
production database. It creates **no movement and no balance**. If Gate 3 is
never approved, nothing in the ledger has changed and the staging can be
deleted — `wh_import_rows` and `wh_import_quarantine` cascade from the run.

---

## 5. Where the migration tools live once deployed

The migration tooling is TypeScript run with `npx tsx` during development.
`tsx` is a **devDependency** and the release installs `--omit=dev`, so that
command does not exist on the instance. It does not need to: `tsconfig.json`
includes all of `src/**/*`, so every tool compiles to plain JavaScript and the
release already carries it.

On EC2 the same commands are `node`, against the current release:

```
cd /srv/worood-hub/current/api
set -a; . /etc/worood-hub/api.env; set +a
node modules/warehouse/migration/backfill-ledger.js --tabs="Scarves Inventory" ...
```

| development | deployed |
|---|---|
| `npx tsx src/modules/warehouse/migration/X.ts` | `node modules/warehouse/migration/X.js` |
| `npx tsx src/db/migrate.ts` | `node db/migrate.js` |

Three things make that work, each verified rather than assumed:

- **The tools compile.** `npm run build` emits all twenty of them to
  `dist/modules/warehouse/migration/`, and a compiled one connects and runs.
- **Their dependencies are production dependencies.** The only external import
  across the whole directory is `luxon`; `pg`, `googleapis` and
  `@nestjs/common` are the rest, and all four are in `dependencies`.
- **Nothing loads `.env`.** No tool reads a dotenv file — configuration comes
  from the process environment. systemd supplies it to the service through
  `EnvironmentFile=`, so a one-off command must source
  `/etc/worood-hub/api.env` itself. The `set -a` above is what does that.

### Migrations apply themselves on deploy

`release.sh` does **not** run migrations. The systemd unit does, in
`ExecStartPre`:

```
ExecStartPre=/usr/bin/node /srv/worood-hub/current/api/db/migrate.js
```

So 0052-0070 apply when the new release starts, before it serves a single
request. A migration that fails means the unit never reaches `ExecStart`,
`release.sh` sees an unhealthy service, and it swaps the symlink back to the
previous release and restarts it. **Gate 1 is therefore part of the deploy,
not a separate manual step.**

The SQL files are copied into the release explicitly, because they are data
the runner reads rather than code the compiler bundles. The runner resolves
them with `join(__dirname, 'migrations')`, which in a release is
`/srv/worood-hub/current/api/db/migrations` — exactly where `release.sh` puts
them. If they were ever missing, `readdirSync` throws, so the failure is loud
rather than a silent no-op.

### The release procedure to use

Unchanged, and no new step is needed for this migration:

```
sudo bash /opt/worood-hub/deploy/release.sh            # the current checkout
sudo bash /opt/worood-hub/deploy/release.sh v1.3.0     # or a tag
```

It builds the API and the portal into
`/srv/worood-hub/releases/<timestamp>-<sha>`, installs production
dependencies, stages the migration SQL, swaps `/srv/worood-hub/current`
atomically, restarts the API and the worker, reloads nginx, waits for
`/api/v1/health` on loopback, and rolls back automatically if it does not come
up. Roll back by hand with `bash /opt/worood-hub/deploy/rollback.sh`.

### Post-deployment checks

Read-only. Run on the instance after the release reports healthy, before any
Sheet access:

```
# 1. the schema advanced
cd /srv/worood-hub/current/api
set -a; . /etc/worood-hub/api.env; set +a
node -e "const{Client}=require('pg');const c=new Client({connectionString:process.env.DATABASE_URL});c.connect().then(()=>c.query(\"SELECT count(*)::int n, max(filename) latest FROM core_migrations\")).then(r=>{console.log(r.rows[0]);return c.end()})"

# 2. the ledger and the alias table exist
psql "$DATABASE_URL" -c "SELECT to_regclass('wh_movements') ledger, to_regclass('cat_item_names') names, to_regclass('wh_quarantine_decisions') decisions;"

# 3. the new disposition arrived (proves 0070 applied, not just 0067)
psql "$DATABASE_URL" -c "SELECT code, closes_gate FROM wh_quarantine_dispositions ORDER BY code;"

# 4. the tooling runs here — a report, which writes nothing
node modules/warehouse/migration/quarantine-nameless-rows.js

# 5. the guard is live on this database
node modules/warehouse/migration/backfill-ledger.js --tabs="Scarves Inventory" --apply
#    must print: Refusing to import movements into "worood_hub" ...

# 6. the service is serving
curl -fsS http://127.0.0.1:3000/api/v1/health
```

Check 5 is the important one: it proves the guard is active on the real
database, and it is safe precisely because it is expected to fail.

---

## Prerequisites before Gate 2

Reassessed 2026-12-06 against the project's actual state. The code-level
issues are closed; what is listed here is access, placement, or a check.

**1. Commit and push the warehouse migration.** Expected and not a defect —
the work simply has not been uploaded yet. It matters only because
`release.sh` builds from the git checkout at `/opt/worood-hub` and, given a
ref, runs `git fetch` and `git checkout --detach` first. It deploys committed
code from the remote, so a deploy before the push would ship the API with the
schema still at 0051 and `ExecStartPre` succeeding by having nothing to
apply — a silent no-op rather than a visible failure. The file list is in the appendix below; nothing is `.gitignore`d.

**2. The three SKU reference files must be readable on the instance.**
`import-skus.ts` (step 2b a) resolves its files **relative to the working
directory** and its defaults are bare names:

```
products_with_sku (1).csv            176 lines
SKUs for Event (3) Final.sheet1.tsv  209 lines
SKUs for Event (3) Final.sheet2.tsv    9 lines
```

`release.sh` copies `dist/`, `package.json`, the lockfile and the migration
SQL — not repository data files. From `/srv/worood-hub/current/api` none of
the three is found, each is reported as `missing`, and the command ends with
*"No rows read. Nothing to do."*

The cleanest fix is to commit them: they are small text files, they are the
approved reference the whole catalogue is built from, and the checkout exists
on the instance. Then pass them explicitly — the names contain spaces and
parentheses, so quote them:

```
node modules/warehouse/migration/import-skus.js   --files="/opt/worood-hub/products_with_sku (1).csv,/opt/worood-hub/SKUs for Event (3) Final.sheet1.tsv,/opt/worood-hub/SKUs for Event (3) Final.sheet2.tsv"
```

**3. Reports need a writable `--out=`.** Several tools default to
`docs/warehouse-migration/review` *relative to the working directory*. Inside
a release that resolves under `/srv/worood-hub/current/api`, which
`release.sh` creates `chmod -R go-w` and owns as `worood`, and which is pruned
after five releases. Pass `--out=/var/tmp/warehouse-migration` or similar, so
the evidence survives the next deploy.

**4. The Real Sheet id and Viewer access for the service account.** To be
provided later, once the real workbook is ready.

---

## Two things checked and found not to be problems

**The warehouse service account is configured on the server.** Confirmed by
the migration owner, and consistent with what the scripts show:
`ec2-bootstrap.sh` does not write any `WAREHOUSE_*` variable, so
`/etc/worood-hub/api.env` has been maintained by hand since bootstrap. No
action. If ever worth re-checking, without revealing anything:

```
sudo grep -c '^WAREHOUSE_SA_KEY_B64=' /etc/worood-hub/api.env     # expect 1
```

`WAREHOUSE_SPREADSHEET_ID` is not required for a migration run —
`--spreadsheet=<id>` supplies the workbook per run — and
`WAREHOUSE_SHEETS_MODE` should stay unset until cutover, since it defaults to
`off`.

**JWT configuration: no established production issue, and nothing changed.**
The facts, separated from the inference:

| | |
|---|---|
| What the code reads | `JWT_SECRET` only. `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` are read by nothing in `src/`. |
| What `ec2-bootstrap.sh` writes | `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` — neither of which the application uses. |
| The repository `.env` | Contains `JWT_SECRET`. It is `.gitignore`d, nothing in the codebase loads a `.env` file, and no deploy script copies it. **It never reaches the server** and has no bearing on production. |
| The server's environment | `/etc/worood-hub/api.env`, supplied by systemd's `EnvironmentFile=`. Not readable from a developer machine. |

So the bootstrap script's variable names are stale relative to the code. That
is a documentation-level defect in a provisioning script, not evidence about
the running service: `api.env` is demonstrably hand-maintained (see the
service-account key above), so `JWT_SECRET` may well have been added with it.

It cannot be settled from here, and **"the application works" settles nothing
either**, because the fallback in `config.ts` is a constant — behaviour is
identical whether the variable is set or not, including across restarts. One
line answers it without printing anything:

```
sudo grep -c '^JWT_SECRET=' /etc/worood-hub/api.env     # 1 = set, 0 = fallback
```

**Nothing was rotated, replaced or modified, and nothing should be as part of
this migration.** If that check ever returns 0, setting the variable for the
first time changes the signing key and ends every live session — a decision
with its own timing, entirely separate from the warehouse work. It does not
block deployment or the backfill either way.

---

## Appendix — what needs to be committed

Verified 2026-12-06 with `git status --untracked-files=all`. Nothing here is
`.gitignore`d; it has simply never been added.

### Required — the migration does not work without these

| Group | Files | Path |
|---|---|---|
| Schema | 19 | `apps/api/src/db/migrations/0052…0070*.sql` |
| Migration tooling | 21 | `apps/api/src/modules/warehouse/migration/*.ts` |
| Catalogue module | 5 | `apps/api/src/modules/catalogue/` |
| Warehouse read path | 4 | `apps/api/src/modules/warehouse/read/` |
| Warehouse write path | 10 | `apps/api/src/modules/warehouse/write/` |
| Tests | 23 | `apps/api/test/warehouse-*.test.ts` |
| Authored documentation | 8 | `docs/warehouse-migration/*.md` |
| Decision records | 3 | `docs/warehouse-migration/review/DECISIONS-*.md`, `review/quarantine-decisions.approved.json` |
| SKU reference data | 3 | `products_with_sku (1).csv`, `SKUs for Event (3) Final.sheet1.tsv`, `SKUs for Event (3) Final.sheet2.tsv` |

**96 new files.** The SKU reference data is in this list rather than the
optional one because `import-skus.ts` cannot build the Item Master without it
and the release does not carry repository data files — see Prerequisite 2.

Plus **26 modified tracked files**, which are the application changes the
migration depends on: `apps/api/src/common/{config,db}.ts`,
`apps/api/src/app.module.ts`, eleven `modules/warehouse/*.service.ts`, four
`modules/warehouse/sheets/*`, `.env.example`, and five `apps/web/` files.

### Optional — rehearsal evidence

Generated by the tools and regenerated against the real workbook, so
committing them preserves provenance rather than function:
`docs/warehouse-migration/review/*.csv` (12),
`review/comparison-test-sheet.json`, `review/quarantine-decisions.proposed.json`,
`review/quarantine-pending.md`, and `SKUs for Event (3) Final.xlsx` — the
source the two `.tsv` files were converted from.

### Do not commit

`apps/api/docs/warehouse-migration/review/{quarantine,sku-mapping}.csv` — a
duplicate output directory created by running a tool from `apps/api` instead
of the repository root, since the tools' `--out` default is relative to the
working directory. It is a stray, not a second copy of anything.
