# The backfill: how it runs, and why that way

This describes the physical import of warehouse history from a Google Sheet
into PostgreSQL. It is written to be executed, so it says what you provide,
what is already configured, what each step prints, and what to do when a step
goes wrong.

It is deliberately **not** written around the Test Sheet. Every command takes
the workbook as an input and reports what it found there. Nothing is tuned to
a row count, a product name or a tab that happens to exist today.

> **Doing it, on the night:** [PRODUCTION_CUTOVER.md](PRODUCTION_CUTOVER.md) is the step-by-step
> server procedure, starting immediately after `deploy/release.sh`. This document
> explains the mechanism; that one is the checklist at the terminal.

---

## How the import is triggered — the recommendation

**A command run against the API, with the spreadsheet id supplied on the
command line. Not an endpoint, not an upload, not a UI screen.**

```
npx tsx src/modules/warehouse/migration/extract.ts \
    --spreadsheet=<the Real Sheet id> --source=production --confirm-production
```

That is what everything below assumes. The alternatives were considered and
each loses something that matters here:

| | why not |
|---|---|
| **Upload the file** | There is no file-upload path anywhere in this API — no multipart handling, no storage, nothing. It would all have to be built, and an uploaded `.xlsx` is a *copy*: the moment it is taken the live sheet can move on, and the import would silently be of a stale file nobody can point at afterwards. |
| **An authenticated API endpoint (Postman)** | A backfill runs for minutes and writes tens of thousands of rows. HTTP wants to answer in seconds, so this needs a job table, a worker, a progress endpoint and a way to resume — real infrastructure, built once, for an operation performed once. And a mistyped request body would start it, with no review step in between. |
| **A screen in Worood Hub** | Same job-and-worker problem, plus permission keys, a hub-registry entry and frontend work. It also puts a button that rewrites stock history in front of anybody with the permission, for an action taken once. |
| **Command with a sheet id** ✅ | The service account already reads sheets by id. Nothing new is built. The report and the import are separate commands, so review is a step rather than a hope. It runs as long as it needs, prints progress, and is safe to re-run. |

**If a UI is wanted later**, the right shape is a read-only screen showing the
Pre-Backfill Report and past import runs — the looking is worth a screen, the
button is not.

### What you provide

1. **The Real Sheet's id** — from its URL, the part between `/d/` and `/edit`.
2. **Read access for the service account** on that sheet. Share it with the
   service account's email, Viewer is enough. The migration never writes to a
   spreadsheet.
3. **Approval**, once, after reading the Pre-Backfill Report.

That is all. No file to export, nothing to upload, no credentials to handle.

### What is already configured

`WAREHOUSE_SA_KEY_B64` (the service account) and `DATABASE_URL` are in the
API's environment.

**`WAREHOUSE_SPREADSHEET_ID` is not.** The value in
`/etc/worood-hub/api.env` is `1JmOjN6x…`, the **Test** workbook the
application has always run against. The workbook this migration reads is
the **Real** one:

```
WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ
```

Every command below sets it explicitly, and so must any command you write.
Sourcing `api.env` and trusting what comes out of it reads the wrong
document — silently, because both workbooks have a `Scarves Inventory` tab
of the same shape.

`extract.ts` also takes `--spreadsheet=` for a single run. `backfill.js`
does **not**: it has no such flag and takes the id from the environment, so
on the orchestrator the environment variable is the only way to say it.

---

## The one command

Everything below this section is a step, and the steps have an order that
matters. That order now lives in the repository rather than in a script on
somebody's laptop:

```
cd /srv/worood-hub/current/api
set -a; . /etc/worood-hub/api.env; set +a

# The workbook this migration reads. api.env names the Test copy; this is
# the Real one, and it has to be said out loud or the extract reads the
# wrong document.
export WAREHOUSE_SPREADSHEET_ID=1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ

# 1. see exactly what would run. Touches nothing.
node modules/warehouse/migration/backfill.js \
  --sku-files=/srv/import/products_with_sku.csv,/srv/import/skus-sheet1.tsv,/srv/import/skus-sheet2.tsv \
  --decisions=/opt/worood-hub/docs/warehouse-migration/review/quarantine-decisions.real-workbook.json \
  --decided-by="<who approved them>"

# 2. run it
node modules/warehouse/migration/backfill.js --apply --confirm-production \
  --sku-files=/srv/import/products_with_sku.csv,/srv/import/skus-sheet1.tsv,/srv/import/skus-sheet2.tsv \
  --decisions=/opt/worood-hub/docs/warehouse-migration/review/quarantine-decisions.real-workbook.json \
  --decided-by="<who approved them>" \
  --out=/srv/backfill/$(date -u +%Y%m%dT%H%MZ)
```

It runs the twelve steps in order, writes each step's full output to `--out`,
and **stops at the first failure** — nothing after a failed step runs. Fix the
cause and resume with `--from=<step>`; every step is idempotent, so resuming
at or before the failure is safe.

What it does for you that running the steps by hand does not:

- **It pins the import run.** The extract creates a run; the ledger step is
  given that id with `--run=`. On production `backfill-ledger` refuses to
  start without one, because left to resolve the newest matching run itself
  it can import a population nobody reviewed.
- **It checks the schema first.** It counts the `.sql` files in the release
  against `core_migrations` and refuses to start if the database is behind.
  A backfill into a half-migrated schema is the one failure that is genuinely
  painful to unwind.
- **It passes `--confirm-production` to every step.** Each writing command
  has its own guard and each wants the flag; typing it once on the
  orchestrator is the deliberate act. A step left without it stops the
  migration eleven steps in with a refusal that reads like a bug.
- **It checks what you gave it before it starts.** A missing SKU export or a
  decisions file that is not where you said is a refusal in the first second,
  not at step 2 or step 11 of a maintenance window.

It deliberately does **not** apply schema migrations (the service unit does
that in `ExecStartPre` on every deploy), and it does **not** cut any traffic
over. It ends with the evidence for that decision, not with the decision.

### It cannot write to the spreadsheet

Not "does not" — cannot. Every migration command builds its Sheets client
with the read-only flag, which asks Google for a `spreadsheets.readonly`
token and refuses `append`, `appendRows` and `write` before they reach the
API. A token minted for read cannot write whatever the code does, which is
what makes the Real workbook's safety a property rather than an intention.
`warehouse-extract.test.ts` asserts all three refusals.

---

## Before you start: check what you are pointed at

Four things, in this order. Each one has caught a real mistake in rehearsal.

### 1. The database

```
npx tsx -e "import {one,closeDb} from './src/common/db'; \
  (async()=>{const r=await one<any>('select current_database() db, current_user u, \
    version() v'); console.log(r); await closeDb();})()"
```

Confirm the name is the one you mean. **`DATABASE_URL` is the only thing that
decides this** — not `NODE_ENV`, not the working directory, not which terminal
you are in.

The commands check it too, and the check is on `current_database()`
deliberately. An earlier version keyed the guard off `NODE_ENV`, which is set
to `production` in this project's development `.env` — so the guard refused
every rehearsal and the only way to work was to pass `--confirm-production`
every time, until it became a reflex on the one run where it mattered. A guard
that cries wolf trains the override.

### 2. The migrations

```
npx tsx src/db/migrate.ts          # says "database already up to date"
```

Must be current before anything else. The runner verifies a checksum per
migration and refuses to start if an applied one has been edited.

### 3. The spreadsheet

```
npx tsx src/modules/warehouse/migration/extract.ts \
    --spreadsheet=<id> --tabs="Rolls Settings"
```

A small tab, read first, on purpose. It proves three things before anything
large is touched: the id is right, the service account can see the workbook,
and the credentials load. Check the printed title and tab list match the
workbook you intend.

### 4. The same source, report and import

**The report and the import must read the same staging, or the report
described something else.**

They do so by construction: both resolve an import run, the import defaults to
the newest run holding the tabs named, and every movement records
`import_run_id`. But do not rely on the default when it matters — take the run
id the report prints and pass it to both:

```
… backfill-ledger.ts --run=<run id> --tabs="Scarves Inventory" --json=pre.json
… backfill-ledger.ts --run=<run id> --tabs="Scarves Inventory" --apply
```

Same `--run`, same `--tabs`. If you re-extract between the two, the report is
stale — generate it again.

### How production confirmation is enforced

Two separate things have to be true, and neither implies the other:

| | |
|---|---|
| `--source=production` | says *the workbook* is the real one. Without it a production read is refused. |
| `--confirm-production` | says *the database* may be a production-looking one. Without it, writing to a database whose name starts `worood_hub` is refused. |

Both are required together to read a real workbook. Calling a production read
a rehearsal is refused, and so is pointing a rehearsal at a production
database. The run records which it was, so no count can later be quoted as a
baseline without its provenance attached.

`--source` belongs to the extractor, because only it reads a workbook.
`--confirm-production` belongs to **every command that writes**, and means the
same thing in each: this database may be the real one.

`backfill-ledger.ts --apply` additionally requires `--run` on production, so
the rows imported are the rows the approved report described. It used to
refuse a production-looking database outright, with no flag to get past it;
that was changed on 2026-12-06, because an unconditional refusal on a
mandatory step is not a safeguard — it is an instruction to edit the source at
the worst possible moment.

### How the report is approved

The report is a separate command that writes nothing, and the import is a
second command. That gap **is** the approval step — there is no flag that does
both, and no prompt to click through.

What to do with it:

1. Run with `--json=pre-backfill.json` and keep the file. It is the record of
   what was approved.
2. Read the **risks** section first. Anything there is a reason to stop.
3. Check `rows ready` and `skipped` add up to the rows below the header.
4. Check that **no required column is missing**. If one is, the command fell
   back to position — a guess — and says so.
5. Check unresolved item names is **zero**. Any other number means that
   stock will be absent from balances.
6. Check unknown warehouses and locations. These are usually a real gap in the
   reference data, not bad rows.
7. Only then run `--apply`, with the same `--run` and `--tabs`.

## The sequence

Each step prints what it found and writes nothing you have not asked for.
Steps 1–4 can be run as often as you like.

### On the server, these commands are `node`, not `npx tsx`

Every command below is written the development way. `tsx` is a devDependency
and the release installs `--omit=dev`, so it does not exist on the instance —
but it is not needed, because every one of these tools compiles into the
release alongside the API:

```
cd /srv/worood-hub/current/api
set -a; . /etc/worood-hub/api.env; set +a     # systemd's EnvironmentFile
node modules/warehouse/migration/<tool>.js  <the same flags>
```

Sourcing the env file is not optional: nothing here reads a `.env`, so without
it `DATABASE_URL` is unset and the command has no idea where to connect. See
`PRODUCTION_DRY_RUN_PLAN.md` §5.

### Writing to production: one rule, everywhere

Every command here is a **report by default**. Writing takes `--apply`, and
writing to a database whose name means production takes `--confirm-production`
as well — typed out, on every run.

That is the rule the architecture asks for (§6a.1: *"refuse to run against a
production database unless invoked with an explicit production flag"*). Until
2026-12-06 seven of these commands instead refused a production-named database
outright, with no flag to get past them — which does not prevent a dangerous
run, it prevents the intended one, and leaves whoever hits it at midnight
editing the source. They now all behave the same way.

Two things follow that are easy to miss:

- **A report always runs, including against production.** Being unable to look
  at production is not safety. Only writing is guarded.
- **Every command prints its target, and marks it.** A header reading
  `database  worood_hub   ** PRODUCTION **` is the last chance to notice.

`backfill-ledger.ts --apply` additionally requires `--run=<id>` on production.
See step 4.

### 1. Read the workbook into staging

```
npx tsx src/modules/warehouse/migration/extract.ts \
    --spreadsheet=<id> --source=production --confirm-production
```

Reads every tab it knows, bounded by each tab's **live grid height** rather
than a row count, and stores each row with its real row number. It does not
interpret anything: a value it has never seen is staged as text and dealt with
later.

`--source=production` and `--confirm-production` are both required to read a
real workbook, and the database is checked too — the command refuses to write
production-looking databases without the flag, and refuses to call a
production read a rehearsal.

**Re-running is safe.** Each run gets its own id and its own staged copy, so
re-extracting after the sheet has grown does not disturb what is already
imported.

### 2. Reconcile the item names

```
npx tsx src/modules/warehouse/migration/item-name-mapping.ts --json=names.json
```

The ledger stores items as free text, so every distinct name has to resolve to
a catalogue item before any of its movements can be posted. The report lists
what resolved, what did not, and how many rows and how much stock hang on
each unresolved name.

Unresolved names are decided — `MATCH`, `CREATE_RETIRED` or `EXCLUDE` — and
recorded, then:

```
npx tsx src/modules/warehouse/migration/item-name-mapping.ts --apply-confirmed
```

**Names from a rehearsal are never promoted.** Rehearsal decisions live in
`wh_item_name_map_dev`; a production run reads `wh_item_name_map`, so every
decision is taken again against the real names. They will differ.

### 2b. Quarantine the ledger rows that name no item

```
npx tsx src/modules/warehouse/migration/quarantine-nameless-rows.ts          # report
npx tsx src/modules/warehouse/migration/quarantine-nameless-rows.ts --apply  # record
```

**Do not skip this, and run it before the report.** A ledger row with no item
name can never be imported — there is nothing to map it to. Without this step
the backfill still skips it correctly, but it is skipped *in passing*: it
never reaches `wh_import_quarantine`, so the reconciliation's row accounting
and its "Quarantine is decided" check describe a smaller population than the
sheet actually holds, and the rows end up accounted for nowhere.

It is a report by default and writes only to `wh_import_quarantine`. Nothing
is excluded and nothing is decided here: a row arrives whole, with every cell
and its source row, and what it turns out to be is settled afterwards with
`quarantine-decisions.ts` — see **Rows with no product** below for which
disposition fits.

On the Test Sheet rehearsal this put 25 rows into quarantine: 24 formula rows
the grid filled past the end of the data, and one separator inside a transfer
block.

### 3. The Pre-Backfill Report — the review gate

```
npx tsx src/modules/warehouse/migration/backfill-ledger.ts \
    --tabs="Scarves Inventory" \
    --warehouses="WH-01,WH-02,WH-03,WH-04,WH-05" \
    --json=pre-backfill.json
```

**Writes nothing.** This is the default, and the import needs a separate flag.

#### `--warehouses` — which places the migration is for

Decided 2026-12-06: **the migration covers WH-01 to WH-05 only.** Everything
else in the ledger's Warehouse column — `WH-06` through `WH-09`, `BAZZAR`,
`Global` and `WH-05 (Old Transit)` — is retired structure the new system does
not carry forward.

Pass the list explicitly on every run. It is deliberately **not** compiled
into the command: the workbook this runs against has its own set of places,
and a list hidden in the source would decide the scope of a sheet nobody
reviewing the report has seen. Omitted, every warehouse is in scope, and the
report header says which of the two it is.

A name that is not a warehouse **stops the run** rather than narrowing it,
because a typo here would silently drop real stock and the run would still
look successful.

Rows outside the scope are skipped under `WAREHOUSE_OUT_OF_SCOPE`, counted
separately from `UNKNOWN_WAREHOUSE` — the first is a decision, the second is
a place nobody recognises, and reading one as the other hides a typo in the
sheet. Nothing is deleted: the staged rows keep their cells, so narrowing the
scope loses no evidence and widening it later is one re-run.

On the Test Sheet rehearsal this excluded **2,044 of 35,520 rows** and removed
the largest anomaly in the result — WH-06 had imported its outflows (recorded
with a blank location) but not its inflows (recorded against locations that
belong to WH-04), leaving it at −2,952. Negative balances across the whole
system fell from 52 item-places to 25, totalling −68.

It reports: the spreadsheet and tabs read; the headers found and the column
mapping derived from them; rows per tab; rows ready; every skipped row with
its reason; item matching results and any name still unresolved;
duplicate-detection findings; the movements, items, places, quantities and
date span that would result; and the risks.

**Read this before approving.** The things worth looking hardest at:

- any **required column missing** — the command falls back to position, which
  is a guess, and says so;
- **unresolved item names** — their stock will be absent from balances;
- **unknown warehouses or locations** — rows naming a place the database does
  not have are skipped, and those are usually a real gap in the reference data;
- **cross-tab duplicate groups**, if more than one tab was selected.

### 4. Import

```
npx tsx src/modules/warehouse/migration/backfill-ledger.ts \
    --run=<the run id the report printed> \
    --tabs="Scarves Inventory" \
    --warehouses="WH-01,WH-02,WH-03,WH-04,WH-05" \
    --apply --confirm-production
```

Pass the same `--warehouses` list as the report you approved. Leaving it off
here would import the places that report excluded.

**On production, `--run` is required** — the command refuses without it. Left
off, it resolves the newest run holding those tabs, which on a scratch
database is a convenience and on production is the gap between the report
somebody approved and the rows that actually import. Re-extract in between, or
leave the small probe run from the spreadsheet check sitting there, and the
default quietly resolves to something else. Take the id from the report and
pass it to both.

Prints the same report, then writes. Movements are inserted in batches of 500,
each batch its own transaction, with progress every 5,000 rows. The projection
trigger is disabled for the load and `wh_balances` is rebuilt in one pass at
the end — the plan's §2.2 says so, and it is the difference between a minute
and an hour at thirty thousand rows.

### 5. Verify against the source

```
npx tsx src/modules/warehouse/migration/reconcile.ts --run=<run id>
```

Exits non-zero unless every check passes. Five checks, from the plan's Phase 4.

The one that gates the cutover is *"Every balance, item by item and place by
place"*, and it checks two separate things:

- **the projection equals the ledger it is derived from** — cheap, and catches
  a trigger that missed a row or a bulk load whose rebuild never ran;
- **every movement still matches the quantities in the source row it was read
  from** — each one joined back to its staged cell and compared.

The second is the one that means anything. The first only proves two of our
own tables agree with each other, which they would even if both were wrong.

Three more things worth checking by hand, because they answer questions the
gate does not ask:

```sql
-- what landed, and from where
SELECT source_tab, count(*) movements,
       min(business_date) first_day, max(business_date) last_day,
       sum(qty_in) total_in, sum(qty_out) total_out
  FROM wh_movements WHERE import_run_id = '<run id>' GROUP BY source_tab;

-- every movement traces back to a staged row (expect zero)
SELECT count(*) FROM wh_movements m
 WHERE m.import_run_id = '<run id>'
   AND NOT EXISTS (SELECT 1 FROM wh_import_rows r
                    WHERE r.run_id = m.import_run_id
                      AND r.tab = m.source_tab AND r.source_row = m.source_row);

-- balances that look wrong to a person, rather than to a query
SELECT i.sku, i.name, w.code, l.name AS location, b.qty
  FROM wh_balances b
  JOIN cat_items i ON i.id = b.item_id
  JOIN wh_warehouses w ON w.id = b.warehouse_id
  LEFT JOIN wh_locations l ON l.id = b.location_id
 ORDER BY abs(b.qty) DESC LIMIT 40;
```

The last one is a judgement, not an assertion: somebody who knows the stock
should look at the largest balances and say whether they are plausible.
Negative balances are expected and are not errors — the business issues stock
before the paperwork catches up — so what to look for is a *magnitude* nobody
recognises, not a sign.

**Spot-check a handful of rows against the sheet itself.** Pick five movements
at random, note their `source_tab` and `source_row`, and open those rows in
the workbook. The reconciliation compares against staging; this compares
against the thing staging was read from, and it is the only check that closes
that last gap.

---

## Retrying, and what cannot go wrong

**Every movement carries the spreadsheet, tab and row it came from**, and a
unique index over those three is the key.

- **Re-run after a failure** and it imports only what is missing. A batch that
  failed leaves the others intact; the next run picks up the gap.
- **Re-run after the sheet has grown**: extract again, then import again. Only
  the new rows land.
- **Run it twice by accident** and the second run reports every row as
  `ALREADY_IMPORTED` and writes nothing.

**Identical content is not a duplicate.** Two different sheet rows holding the
same item, quantity, place and day are two real movements — a warehouse
genuinely receives the same thing twice in a day — so both are imported. Only
the *same source row* is ever treated as already imported. The report counts
content-identical rows so you can see them.

**A row edited in the sheet after import is not re-read.** The ledger is
append-only and the key is the row, not its contents. A correction is a new
movement with `reversal_of` set, which is what the Apps Script's approved Edit
and Delete flows already do.

### If an import fails partway through

It cannot leave the ledger in a state you have to unpick. Movements go in
batches of 500, each its own transaction, so a batch either lands whole or not
at all — there are no half-written rows. The command prints which batch failed
and carries on with the rest.

**Recovery is to run it again.** Rows already in are recognised and skipped;
only the gap is filled. Nothing is updated, so a second run cannot change a
movement that landed.

What to do, in order:

1. **Read the failure.** It names the first source row of the batch and the
   database's own message. A constraint violation is a data problem in those
   500 rows; a connection error is not.
2. **Check what landed:**
   ```sql
   SELECT source_tab, count(*), min(source_row), max(source_row)
     FROM wh_movements WHERE import_run_id = '<run id>' GROUP BY source_tab;
   ```
3. **Re-run the same command.** It reports the landed rows as
   `ALREADY_IMPORTED` and imports the rest.
4. **If it fails the same way again**, the batch has a row the schema refuses
   — a quantity, a place or an item the report's checks did not catch. Find it
   with the row range from step 1, decide what it should be, and fix the cause
   rather than the symptom.
5. **Rebuild the projection** before trusting any balance:
   ```sql
   SELECT wh_rebuild_balances();
   ```
   The load runs with the trigger off, so until this runs `wh_balances` is
   stale. A failed run that never reached the rebuild leaves it stale, and it
   is one statement to put right.
6. **Reconcile.** `reconcile.ts` exits non-zero until every check passes.

If the process is killed outright — terminal closed, machine lost — the same
applies. Whatever committed is in, nothing is half-written, and re-running
finishes the job.

### Rollback

Before cutover, rollback is complete and cheap: the Sheet is still the source
of truth, so the database can be discarded.

```sql
-- everything one import run wrote
DELETE FROM wh_movements WHERE import_run_id = '<run id>';
SELECT wh_rebuild_balances();
```

`wh_balances` is derived, so rebuilding it after any deletion restores
consistency in one statement. After cutover the Sheet is frozen and rollback
means restoring it and re-enabling the Apps Script — the plan treats that as
the point of no return, and so should we.

---

## Overlapping tabs

If two tabs record the same real movements, importing both counts them twice,
and nothing in the rows can say which is authoritative.

**The policy is explicit rather than clever: you name the tabs.** Before
writing anything the report measures content overlap between the tabs
selected, so the choice is made on evidence. The command never merges two
tabs, never picks a winner, and never drops a row because another tab looks
similar.

## Rows with no product

A row with no identifiable item is **never** imported and **never** given a
placeholder product. It is skipped, counted, and listed in the report with its
tab, row number, reason and original values. Rows already staged are also
recorded in `wh_import_quarantine`, which the reconciliation counts — so they
are accounted for rather than missing.

### Deciding them: which disposition

`quarantine-decisions.ts` records a decision beside each quarantined row and
never alters it. Six dispositions, and the distinction that matters on a real
sheet is between the first two:

| disposition | what it means | settles the gate |
|---|---|---|
| `DISCARD_SHEET_ARTEFACT` | the spreadsheet produced the row — a formula dragged past the end of the data, a blank the grid kept | yes |
| `STRUCTURAL_ROW` | a person typed it as part of the sheet's layout — a separator between the OUT and IN blocks of a transfer, a sub-heading — carrying a date or a name but no item and no quantity | yes |
| `EXCLUDE` | a real row, deliberately not stock | yes |
| `IMPORT_AS` | a real row with a correction in `payload` | yes |
| `NOTED_ON_RECORD` | the row **did** import; the entry is a note about it, not a failure to import it | yes |
| `DEFER` | understood, not yet decidable | **no** |

Keep artefacts and structural rows apart. On the real Sheet the structural
rows are a recurring feature of how transfers are written, not a handful of
anomalies, and an operator reviewing a production import needs to read
"N structural rows skipped" as its own line — a number that suddenly changes
shape is how a mapping error announces itself. Folded in with formula
residue it is invisible.

Neither is a judgement about the row's worth: nothing is imported under
either, and the cells stay in quarantine as evidence under both.

---

## Rehearsal against the real thing

| | rehearsal | the backfill |
|---|---|---|
| source | Test Sheet | Real Sheet, by id |
| `--source` | `test` (the default) | `production` **and** `--confirm-production` |
| target | a development database | production |
| name decisions | `wh_item_name_map_dev` | `wh_item_name_map`, decided again |
| quarantine decisions | `quarantine-decisions.approved.json` | **decided again** — the file is keyed on `(tab, source row, reason)` and a Test Sheet row number means nothing on the Real Sheet |
| what its numbers mean | that the tooling works | the migration's baseline |

Architecture §6a.1: *"steps 1–9 and 14 exercise the tooling; step 16 performs
the migration."* And §6a: *"The Real Sheet is requested at the backfill stage
and not before."*

**No figure from a rehearsal is ever a target.** Rehearsals prove the commands
behave — that the report is honest, that a retry is safe, that the
reconciliation catches injected faults. They say nothing about how much drift
the real ledger holds.
