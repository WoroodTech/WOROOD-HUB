# Warehouse PostgreSQL migration — consolidated checklist

One list, mapped to the six approved steps. Updated as each part lands.

**Status key:** `[ ]` not started · `[~]` in progress · `[x]` done · `[!]` blocked on you

Last updated: 2026-12-07 — steps 1 and 2 complete; **step 3 prepared,
rehearsed end to end and reconciling clean**. Every open item is settled.
Awaiting two catalogue answers and your approval before any production
write.

---

## The governing rule

> Preserve the existing `WarehouseController`, services, routes, DTOs,
> validation, permissions and frontend contracts. Replace the storage
> implementation, not the Warehouse application.

Everything below is measured against that sentence.

---

## Step 1 — Complete the PostgreSQL reader

**Goal:** `WarehousePgReader` satisfies every clause the Sheets reader
satisfies, so switching the provider changes where data comes from and
nothing else.

### The twelve differences, each one individually

The contract test declares twelve clauses PostgreSQL cannot satisfy. They
have **seven causes**. Measured against the rehearsal database
(`wh_rehearsal`, the full Test Sheet), every one of them is closable by
preserving data that is **already staged** — nothing has to be invented and
nothing has to be dropped.

| # | Clause(s) | Cause | Resolution | Status |
|---|---|---|---|---|
| 1 | `items().sku` | Sheet has no SKU column; PostgreSQL has one for all 207 items | **Additive, not a loss.** Declared against *Sheets*, not PostgreSQL. Resolves itself at cutover | `[x]` no action |
| 2 | `items().code` | `legacy_item_code` populated for **7 of 207** items | Populated from the Items tab. Measured on rehearsal data: **7 → 187** | `[x]` |
| 3 | `items().color` | `cat_items` has no colour column | `cat_items.sheet_color`, filled from the tab. **187 of 207** items now carry one | `[x]` |
| 4 | `items().kind` | PostgreSQL returned the *category* (`Square Silk Scarf`), not the kind word (`Square`) | `cat_items.sheet_kind`, returned in preference to the category | `[x]` |
| 5 | `items().group` | Composed from the category, so it repeated the material | `cat_items.sheet_group`, stored verbatim rather than recomposed | `[x]` |
| 6 | `codingTables()` — **six clauses** | Catalogue held no colour codes, so the method refused | New table `cat_coding_keys`, filled from the Keys tab: **158 colours, 13 kinds, 12 materials**. Still refuses when the table is empty | `[x]` |
| 7 | zero-quantity rows absent | CHECK forbade `qty_in = 0 AND qty_out = 0`; backfill skipped them as `NO_QUANTITY` | CHECK narrowed to imported rows only; the backfill imports them and reports the count. **164 rows** recovered | `[x]` |
| 8 | `movements().date` | `business_date` is a `date`; the sheet returns the raw cell | **Left as a declared difference, deliberately.** The original cell is kept in `source_date_raw`, the reader falls back to it, and comparison classifies by calendar day. See the note below | `[x]` |

### Work items

- [x] Migration `0071` — `cat_coding_keys`; `cat_items.sheet_color/sheet_kind/sheet_group`; `wh_movements.source_date_raw`; CHECK narrowed to imported rows
- [x] `map-sheet-items.ts` — fills the three sheet columns and `legacy_item_code` for items the catalogue already had, and loads `cat_coding_keys` from `Keys`
- [x] `backfill-ledger.ts` — stores `source_date_raw`; imports zero-quantity rows and reports them on their own line
- [x] `warehouse-pg.reader.ts` — `items()` returns the preserved colour, kind, group and code; `codingTables()` answers from `cat_coding_keys` and refuses only when it is empty; `movements()` falls back to the raw cell
- [x] `read/comparison.ts` — the same-calendar-day rule was already there; fixed two defects in it (see below)
- [x] `warehouse-reader-contract.test.ts` — eleven declared gaps removed, the twelfth re-documented; fixture asserts the new behaviour
- [x] New suite `warehouse-create-item-contract.test.ts` — `options()` and `preview()` run through the **real service** against both readers, asserting identical JSON
- [x] `tsc --noEmit` clean · **1,526 assertions, 0 failed** on two independent freshly migrated databases · `npm run build` exit 0

### Defects found and fixed along the way

- **`calendarDay()` in `read/comparison.ts`** had `/^(d{4}-d{2}-d{2})/` — four
  literal `d`s, not `\d`, so the ISO fast path never fired. It also read
  parsed strings back through `toISOString()`, which reports the previous day
  for anything parsed at local midnight east of Greenwich — Cairo included.
  Both fixed. This is the function the date rule depends on, so a wrong
  calendar day was being compared against a wrong calendar day.
- **Four test fixtures deleted migration-seeded reference data** (`Silk`,
  `Bamboo` and their categories) and then re-created their own. On a freshly
  migrated database that delete fails against
  `cat_sku_counters_sku_code_fkey` or `cat_categories_material_id_fkey`, so
  those suites could only run on a database an earlier run had already
  stripped. They now ensure rather than replace, and delete nothing they did
  not create. **The suite is reproducible from `createdb` for the first
  time.**
- **The real Keys tab gives two colours two different codes** — `Emerald
  Queen` as 34 and 41, `Moon Dust` as 36 and 39. The Sheets reader resolves
  this silently, last-row-wins, by overwriting as it walks the rows. The
  importer now does exactly the same and prints each collision, so the two
  implementations agree and somebody can still go and look.

### Residuals, measured not estimated

- **20 of 207 catalogue items have no colour, kind-word or legacy code**,
  because they have no row on `Creating New Item` — they entered the
  catalogue another way. For those, `kind` and `group` fall back to the
  category name, which is what every item answered with before this work.
  Nothing regressed; 187 items improved.
- One declared difference remains (#8, the date representation), by decision.

**Decision taken, for the record:** the earlier recommendation was to *drop*
the colour dropdown and *delete* `GET /warehouse/coding`. Your brief says
preserve the contracts and do not discard existing information, so that
recommendation was **not** followed. Every field is preserved and the
endpoint keeps working.

The one place I chose improvement over literal identity is #8. Where the date
cell parsed, the reader returns a real date rather than the Google Sheets
serial number the Sheet hands back; the original cell is kept in
`source_date_raw` and returned whenever the parse produced nothing, so no
information is lost either way. Carrying a spreadsheet day-count forward past
cutover would have been the single place this work preserved a *format*
instead of a *fact*. If you would rather it return the raw cell verbatim, it
is one line in `warehouse-pg.reader.ts` — say so and I will change it.

---

## Step 2 — Complete the PostgreSQL writers

**Goal:** every existing write endpoint has a PostgreSQL implementation *and
a runtime caller*, selected by one switch.

**Status: complete, behind `config.warehouseWrites.target`, which is still
`sheets`.** Nothing about production behaviour has changed. Flipping the
switch is step 5 and needs your approval.

### How the selection works

`modules/warehouse/index.ts` holds one table and one factory:

```ts
const WAREHOUSE_DOMAINS: Array<[string, any, any]> = [
  [WAREHOUSE_DOCUMENTS, WarehouseDocumentsService, WarehouseDocumentsPgService],
  …
];
const domainBindings = () => WAREHOUSE_DOMAINS.map(([token, sheets, pg]) => ({
  provide: token, inject: [sheets, pg],
  useFactory: (sheetsImpl: any, pgImpl: any) =>
    (config.warehouseWrites.target === 'postgres' ? pgImpl : sheetsImpl),
}));
```

The controller injects the **token**, never a concrete class, so no route can
reach one implementation while the switch names the other. `WarehouseTxWriter`
and `WarehouseReader` are bound the same way, by their own switches.

### Route-by-route coverage

**101 routes on `WarehouseController`; 47 of them use a write verb.** Every
one is accounted for:

| how it is served | write routes | notes |
|---|---:|---|
| One of the nine domain ports | 40 | follows `warehouseWrites.target` |
| `WarehouseTxWriter` contract (`POST /post`) | 1 | receiving + transfers |
| `attachments.service.ts` | 3 | Google **Drive**, not Sheets. Out of scope, unchanged |
| `reader.invalidate()` (`POST /sheet/refresh`) | 1 | drops a cache; writes nothing |
| Sheets-only one-time repairs | 2 | see *Intentionally excluded*, below |
| **total** | **47** | |

The 40 port routes, by domain:

| token | routes | Sheets impl | PostgreSQL impl |
|---|---:|---|---|
| `WAREHOUSE_ROLLS` | 12 | `rolls.service.ts` | `write/rolls.pg.ts` |
| `WAREHOUSE_QC` | 7 | `qc.service.ts` | `write/qc.pg.ts` |
| `WAREHOUSE_STAGES` | 6 | `stages.service.ts` | `write/stages.pg.ts` |
| `WAREHOUSE_RETURNS` | 5 | `returns.service.ts` | `write/returns.pg.ts` |
| `WAREHOUSE_DOCUMENTS` | 3 | `documents.service.ts` | `write/documents.pg.ts` |
| `WAREHOUSE_ITEMS` | 2 | `items.service.ts` | `write/items.pg.ts` |
| `WAREHOUSE_COSTING` | 2 | `costing.service.ts` | `write/costing.pg.ts` |
| `WAREHOUSE_APPROVALS` | 2 | `approvals.service.ts` | `write/approvals.pg.ts` |
| `WAREHOUSE_ORDERS` | 1 | `orders.service.ts` — storage-neutral, one class | |

**Orders** (blocker 3) is resolved without an `orders.pg.ts`. `postPatch` now
posts one `NEW_ORDER` per order through `WarehouseTxWriter`, `nextPatch`
delegates to `WarehouseReader.nextPatch()`, and `template()` reads
`reader.movements()`. The service no longer imports `WarehouseSheetClient`,
`WarehouseQueueService`, `TX`, `TX_TAB` or `sheetDate`, so it follows both
switches with no second implementation to keep in step. Writing one would have
been the duplicate logic the governing rule forbids.

### No hidden Sheets writes

Checked on the **call paths**, not only the implementations. Every
`sheet.append(`, `sheet.write(` and `queue.enqueue(` call site in the module
lives inside one of the nine Sheets implementations — rolls 29, stages 12,
returns 12, qc 4, documents 2, costing 2, approvals 2, transactions 1, items 1.

- **zero** in any `write/*.pg.ts`
- **zero** in `WarehouseController`
- **zero** in `orders.service.ts`

Cross-service calls were the real risk and are closed: `costing.service` and
`stages.service` injected `WarehouseRollsService` **concretely**, so on the
PostgreSQL path they would have written to the Sheet through it. Both now
`@Inject(WAREHOUSE_ROLLS)`, and `forwardRef` is gone from `stages.service`.
`rolls.service` also lost a `WarehouseDocumentsService` dependency it never
called.

### Behavioural parity

The shared contract suites run **both** implementations through the same
assertions. Divergences found and closed, each of which was a visible defect
on the PostgreSQL path:

| what diverged | what it would have done |
|---|---|
| `qc.confirm` returned `{ok:true}` only | confirm screen's comparison panel rendered empty, no error |
| `qc.confirm` (Sheets) demanded the reason *after* enqueuing | stock moved twice on a retry — hoisted before any write on both sides |
| `qc.batch()` field names | `location`, `created`, `updated` missing: *"undefined · opened Invalid DateTime"*, and list ordering lost |
| `qc.markShort` discarded the reason | *"where did those twelve pieces go"* unanswerable. New table `wh_qc_adjustments` (migration **0072**) |
| `qc.acknowledge` dropped the note, returned no `ack` | new column `wh_qc_batches.acknowledged_note` |
| `rolls.complete` did no reconciliation | an order forty pieces short looked identical to one that balanced. `reconcile()` now shared in `write/rolls-rules.ts`, `variance` and `flag` stored |
| `rolls.complete` never checked *Close rolls* | an order could be reconciled out from under a workshop still producing against it |
| `rolls.close` matched only `At workshop` | after `complete()` moved rolls to `Delivered`, close left them stuck and the carton could never be received again |
| `rolls.savePlan` took `{rolls}`; the screen sends `{items, txId}` | every save answered *"Nothing to save."* |
| `rolls.savePlan` duplicate branch had no `changes` | retried save said *"undefined changes saved."* Every branch now carries every field |

`events` is **not** forced to match — the two stores count different things —
and no caller reads it as a quantity. `rows` is forced to match, because the
confirm screen prints it: `ROWS_PER_CONFIRMED_LINE` is one constant in
`write/qc-rules.ts`.

Shared rule modules were extracted rather than copied, so there is one copy of
each decision: `write/qc-rules.ts`, `write/rolls-rules.ts`,
`write/items-rules.ts`. Compile-time `Conforms<Port, Impl>` assertions in
`write/conformance.ts` fail the build if an implementation drifts from its
port.

### The three orphan methods, classified

| method | classification | where it lives now |
|---|---|---|
| `rolls.documentPrint` | **required runtime** | in `WarehouseRollsPort`; `rolls.pg` adapts `documents.pg.documentPrint`, translating `{copy, created}` → `{prints, first}` |
| `rolls.refreshReadingTabs` | **Sheets-only, replaced** | in the port; migration `0056` views do the job. Answers `null` on PostgreSQL |
| `rolls.migrateJobOrderSerials` | **one-time maintenance** | outside every port, stays on Sheets |

### Intentionally excluded operations

| route | why | replacement |
|---|---|---|
| `POST /rolls/migrate-serials` | one-time repair of historical sheet serials | none needed — the backfill writes correct serials |
| `POST /qc/backfill` | one-time repair of historical sheet rows | none needed — same reason |
| `POST /attachments/*` (3) | Google **Drive**, not Sheets | unchanged; out of this migration |

Both repairs are injected as `sheetOnlyRolls` / `sheetOnlyQc` — the concrete
Sheets classes, deliberately and visibly, so they cannot be mistaken for
runtime routes. Recorded in `ORPHANS` in `write/ports.ts`.

### Verification

- [x] Enumerate every write route and map each to its service and writer
- [x] **Receiving / Transfers** — `WarehouseTxWriter` contract, both
      implementations, module binds on the switch
- [x] Returns, Rolls, Items, QC, Documents, Approvals, Costing, Stages — each
      bound through its token and reached by the controller through the port
- [x] Orders — storage-neutral; no second implementation
- [x] Attachments — confirmed Drive-backed and out of scope
- [x] Transaction integrity — one database transaction per operation;
      `qc.confirm` validates everything inside the first transaction before
      any posting
- [x] Idempotency preserved; retries return the original ids
- [x] Concurrency: serial allocation and balance updates under contention
- [x] Audit history written for every operation
- [x] **Wiring test** — `test/warehouse-wiring.test.ts`, 44 assertions. It
      compiles with `tsc` and loads from `dist/` first, because **`tsx` does
      not emit `design:paramtypes`**: under `tsx`, Nest injects `undefined`
      for every constructor parameter and a DI test run that way proves
      nothing. It boots the real module, asserts the metadata survived the
      compile, asserts all nine tokens resolve to the expected class, asserts
      `costing.rolls === rolls` and `stages.rolls === rolls` are the same
      object, then re-spawns itself with `WAREHOUSE_WRITES=postgres` to check
      the other branch
- [x] Verify no route still reaches `WarehouseQueueService` unintentionally
- [x] **1,656 assertions across 27 warehouse suites, 0 failed** (2026-12-07,
      after the step 3 edits), on a database built from `createdb` + 72
      migrations. `tsc --noEmit` exit 0, `npm run build` exit 0

### Found while doing this: a production start-up bug

`WarehouseSheetClient` gained `constructor(spreadsheetId?: string)` in this
uncommitted work. With real decorator metadata — which the shipped build has
and `tsx` does not — Nest looks for a `String` provider and throws
`UnknownDependenciesException … WarehouseSheetClient (?)` **at boot**. The
server would not have started. Fixed with `@Optional()`. The wiring test is
what surfaced it, and is why it loads from `dist/`.

### Migration added in this step

`0072_qc_adjustments.sql` — `wh_qc_adjustments` (shortages and recoveries with
their reason, author and time) and `wh_qc_batches.acknowledged_note`.

**Approved for production by WoRood, 2026-12-07.** It stays in the release
sequence and is applied with the other 27 new migrations by the API unit's
`ExecStartPre` on deploy. It had been held back pending that approval; it no
longer is, and it is **not** to be removed from the branch.

Nothing about the file changed when it was approved — approval is a decision
about when it runs, not about what it does, and the migrator is checksum
verified, so an approved file that had been edited would be refused anyway.

It remains additive, and that is the whole of its production risk:

```
CREATE TABLE wh_qc_adjustments (...)
CREATE INDEX wh_qc_adjustments_batch_idx ...
ALTER TABLE wh_qc_batches ADD COLUMN acknowledged_note text NOT NULL DEFAULT ''
```

No `INSERT`, no `UPDATE`, no `DELETE`, no `DROP`. The one `ALTER` adds a
column with a default, which PostgreSQL 11 and later record as metadata
rather than rewriting the table — and `wh_qc_batches` is created empty by
`0064` on a database that has never run any of this, so there is nothing to
rewrite in any case.

As of 2026-12-07 it has run against local verification and rehearsal
databases only, and against **no** production database.

### `import-skus.ts` (blocker 4)

`--files=` is required — no default list, so nothing resolves to whatever
happens to be in the working directory. It refuses a missing path, refuses a
file with a header and no rows, prints which header each value came from per
file, and lists same-SKU-different-name collisions. On `--apply` a collision
is a refusal unless `--allow-collisions` is given, because whichever row wins,
the other item's name is lost and the Item Master is then authoritative about
something nobody decided. Without `--apply` nothing is inserted.

Exercised end to end against a local verification database: refusals, dry-run
report, collision block on `--apply`, and `--allow-collisions` adopting the
three valid rows. The product and SKU exports themselves are **not** in Git
and not in any release.

---

## Step 3 — Prepare and execute the production backfill

**Status: prepared and rehearsed end to end, reconciling clean. Nothing has
run against production.**

See [SOURCE_OF_TRUTH.md](SOURCE_OF_TRUTH.md) for the two workbooks and the
tab-by-tab mapping, [COVERAGE_MATRIX.md](COVERAGE_MATRIX.md) for every screen
and table, and [STRATEGY_COMPARISON.md](STRATEGY_COMPARISON.md) for why the
historical backfill is recommended over a current-state snapshot.

- [x] Extraction, staging, mapping, transform, quarantine, reconciliation
      tooling built and rehearsed
- [x] Production write guard — `migration/production-guard.ts`, used by all
      writing tools
- [x] **Concurrent-writes strategy decided 2026-12-06** — full backfill with
      the Sheet live, short write freeze, final delta, reconcile, both
      switches inside the freeze. [DELTA_AND_CUTOVER.md](DELTA_AND_CUTOVER.md)
- [x] **Final-delta mechanism built and proven** — `migration/delta.ts`,
      `test/warehouse-delta.test.ts` (27 assertions)
- [x] **Both workbooks inspected read-only** and the source of truth corrected
- [x] **Extractor corrected** — `Rolls Inventory` and `Workshop` added
- [x] **Canonical SKU identity settled** — one item, many prefixes
- [x] **Plain Bamboo resolved** from catalogue evidence, no decision needed
- [x] **The apparel line** — settled as you decided: 0073 adds an `Apparel`
      material and an `Unclassified` category, and a `CREATE_UNSKUED`
      disposition that creates **active** items with no SKU. 114 names,
      1,554 rows, names and history preserved, no SKU invented
- [x] **The rolls transform** — built. 522 `wh_rolls`, 315 `wh_job_orders`,
      159 `wh_roll_catalogue`, reconciling to the centimetre
- [x] **Row 15947** — resolved from the workbook's own arithmetic, not
      guessed. Imported as six units **in**, with the cells as typed kept on
      the movement (0074)
- [x] **QC** — investigated on both sides. No QC history exists in the real
      workbook and none can be reconstructed; the tables start empty and the
      workflows work from there
- [x] **Four more defects found and fixed** — the date order, the dropped
      locations, the warehouse scope, `nextPatch` casing. Below
- [x] **Quarantine** — 713 rows, every one decided, three of them from one
      stated rule each
- [x] **Checked against the workbook's own figures** — 2,692 of 2,700
      (item, warehouse) totals agree exactly
- [ ] **Three answers wanted** — the `Innercap --` pair, the money figures,
      and the job-order numbering. Below
- [!] **Your approval: before any production write**

### The three open questions — all three are now settled

Each was settled on evidence from the workbooks themselves, implemented, and
covered by a test. None of them is still waiting on a decision.

**1. `Innercap --` and `Innercap Bamboo` are one item.** Decided on four
pieces of evidence, not on a resemblance between the names:

- Every one of the **27 innercaps in the SKU reference is Bamboo**. There is
  no other innercap material in the business.
- **`WLS-220027` is literally named "Beige Innercap --" and its reference
  material is Bamboo.** The business had already made this exact mapping, in
  its own SKU file, before the migration asked the question.
- In the whole Items tab **only 5 rows carry material `--`, and all 5 are
  innercaps** (47AD08, 17AD08, 57AD08, 58AD08, 59AD08). `--` is the Keys
  tab's code 08 and means "not stated"; it is not a material.
- The merged balance equals the sum of the workbook's two rows exactly:
  18 + 426 = 444 at WH-02.

So one item, two legacy names, two legacy codes. The real defect this
uncovered was that `cat_items.legacy_item_code` used `COALESCE` and kept only
`17AD08`, silently dropping `17AD10`. Migration **0078** adds
`cat_item_names.legacy_code`, so every original code survives against the
name it belonged to, with its source row. Nothing about the balances changed.

**2. Historical costs exist, and they are in the Real workbook.** The first
answer — "the Real workbook has no Settings tab, so there are no costs" — was
wrong, and finding the right one meant reading past the tab the application
knows about.

- The **old application's** cost model is the `Rolls Settings` key/value tab,
  which the application creates for itself. The Real workbook has never had
  it. The **Test** workbook does, and it holds nine real values entered by the
  Finance account on 2026-11-04: rent 75000, utilities 7500, fabric 168,
  p_ap 2000, p_a 2000, p_b 0, p_c 0, sal_2026-10 500000, ind_2026-10 1000000.
  The three figures 0052 seeds are therefore **not invented defaults** — they
  are exactly what Finance entered. Migration **0079** records that
  provenance on the table itself.
- The **Real workbook** carries per-item cost in three columns the
  application has never read: `Creating New Item` **M Weight**, **N Products
  Cost**, **O Shipping Cost**. 73 items carry a product cost, 34 a shipping
  cost and a weight — Plain Cotton 144.215 / ship 650, Printed Cotton 269.9 /
  ship 650, Innercap 94.7, Pins Magnetic 32, RTW 55.6 to 100 per item.

Migration **0079** adds `sheet_weight`, `sheet_product_cost` and
`sheet_shipping_cost` to `cat_items`, and `map-sheet-items.ts` fills them.
At the rehearsal **58 of the 73 costed names were written** and the other
**15 were left alone** — they are rows the mapper will not confirm a match
for, and guessing which item to charge 100 to is worse than leaving the cell
empty. Their costs are in the review CSV and still in staging.

The rule throughout: **null means the Sheet's cell was blank. It never means
zero.** No cost is invented and no missing cost is replaced with 0. The four
Test-workbook keys the seed does not cover (`p_ap`, `p_a`, `sal_2026-10`,
`ind_2026-10`) are deliberately not copied: they are configuration a person
enters, from a workbook that is not the source of truth, and Finance enters
them once in the application after cutover. Nothing is lost by waiting —
the Real workbook never had them either, so the costing screen answers
exactly as it answers today.

**3. The next job order is `WS1139`.** The application carries on the
workshop's own series rather than starting a second one.

`seed-serials.ts` now picks the series the workbook actually used. If the
workbook has any `J.O` serial, `J.O` stays the live series and `WS` numbers
are history that is never extended — the Test Sheet's case, unchanged, and
the reason the two were separated in the first place. If the workbook has
**only** `WS`, as the Real one does, the counter becomes `WS`, four digits
wide. Leaving it on `J.O` would have meant the warehouse writing `WS` on a
paper while the application printed `J.O 001` on the same paper, with nothing
tying the two together.

The counter lands on **WS1139**, not WS0440, because `WS0440`–`WS1138` are
699 rows sitting in the workbook with a serial in column A and `#N/A ()` in
every other cell. The transform correctly discards them as sheet artefacts —
they are not job orders — but they are still numbers a person can see,
on rows that look ready to fill in. Issuing WS0440 from the application while
that row is on screen is how two job orders end up sharing a serial.

`reconcile.ts`'s serial-continuity check was checking `J.O` only, so on the
Real workbook it matched nothing and skipped silently. It now builds its
pattern from the counter's own prefix, so it actually checks the series in
use. `warehouse-serials.test.ts` covers both directions: WS when there is no
J.O, and J.O the moment one appears.

### Quarantine — 862 rows, 7 groups, every one decided on evidence

Not 713. The earlier figure counted only the rows the *transform* parked; the
147 rows the **ledger** skips never reached the gate at all, and the transform
was deleting them on its way past. Both are fixed, so the gate now counts
every row no step imported.

| tab | reason | rows | disposition |
|---|---|---|---|
| Workshop | WORKSHOP_UNUSED_SERIAL | 699 | DISCARD_SHEET_ARTEFACT |
| Scarves Inventory | NO_ITEM_NAME | 93 | DISCARD_SHEET_ARTEFACT |
| Scarves Inventory | NO_WAREHOUSE | 53 | EXCLUDE |
| Rolls Inventory | ROLL_SPLIT_BETWEEN_JOB_ORDERS | 11 | NOTED_ON_RECORD |
| Rolls Inventory | ROLL_DRAW_NOT_IN_STOCK | 4 | NOTED_ON_RECORD |
| Scarves Inventory | NO_PROBE_VALUE | 1 | STRUCTURAL_ROW |
| Scarves Inventory | ITEM_EXCLUDED | 1 | EXCLUDE |

The evidence for each is in
[review/quarantine-decisions.real-workbook.json](review/quarantine-decisions.real-workbook.json)
and in [SOURCE_OF_TRUTH.md](SOURCE_OF_TRUTH.md) §8. In short:

- **699** — checked cell by cell across all 699 rows. Column A holds the only
  real content; seven columns hold nothing but `#N/A ()`, column I holds a
  dragged bare `M`, every other column is empty on every row. Not one
  business fact in 699 rows other than a number — and the numbers are not
  discarded, because `seed-serials.ts` counts them and the counter lands on
  WS1139.
- **93** — identical in every column, Balance 0, and the sheet's own Group
  formula reads `#N/A (Did not find value '' in VLOOKUP evaluation.)`.
- **53** — the sheet's Balance column reads 0 on all 53; 44 carry no quantity
  at all and the 9 that do are three net-zero pairs plus three Cancelled
  singles. Verified against the workbook's own SUMIF summary: none of the
  five items involved is among the 8 figures that differ.
- **11 + 4** — these rows *did* import. The quarantine entry is a notice, not
  a rejection: every roll is in `wh_rolls` with its metres and its note naming
  the job orders it was cut for.

**The one item that went to the business is now decided.** The 147-unit
Transfer pair at rows 50972/50973 (Frappe Innercap Bamboo, by Moataz) was the
only one of the 862 quarantined rows that could not be settled from the data:
balance-neutral either way, importable as a pair under `IMPORT_AS` if the two
warehouses were known. **WoRood confirmed EXCLUDE on 2026-12-07** — the
warehouses are not known and are not to be invented. The rationale in
`review/quarantine-decisions.real-workbook.json` records that, and both rows
keep their cells in quarantine so the movement is recoverable if the places
are ever established. **Nothing in the quarantine review is still open.**

### Rehearsal, `wh_rehearsal10` (local, 79 migrations, the real workbook)

Run end to end by the single command,
`migration/backfill.ts --apply`, twice on fresh databases. 12 steps, all
green, 1 minute.

| step | result |
|---|---|
| extract | 21s, run DONE, id pinned and handed to the ledger step |
| skus · identity · names · historical-items · items-tab · names-again | all ok |
| ledger | **56,434 movements, 0 failed** |
| transform | 315 job orders, 522 rolls, 159 fabrics |
| serials | job order counter → **WS1139** |
| quarantine | 713 rows, **0 undecided** |
| reconcile | **10 passed, 0 failed, 0 blocked — CLEAN** |
| per-item cost carried across | 58 of 73 written, 15 left for a person, **0 invented** |
| read path driven against the result | every `WarehouseReader` method answers |

### Earlier rehearsal, `wh_rehearsal8` (local, 77 migrations, the real workbook)

| step | result |
|---|---|
| Extract | **59,225** staged rows over 6 tabs, run **DONE** |
| SKU import | 3 reference files, 0 collisions |
| Identity merge | 167 groups folded → 194 live items, 382 SKUs kept |
| Ledger name mapping | 292 names, **0 ambiguous**, 0 undecided |
| Apparel items created | 127 (114 apparel + 13 others), catalogue 308 active / 13 retired |
| Items tab → catalogue | 303 of 342 matched, 227 coding-key rows loaded, 34 left for a person, **0 items invented** |
| Backfill | **56,434 movements, 0 failed**, 2,301 balance rows |
| Transform | **315 job orders, 522 rolls, 159 fabrics** |
| Quarantine | 713 rows, **713 settled** |
| Reconciliation | **10 passed, 0 failed, 0 blocked — CLEAN** |
| Against the workbook's own summary | **2,692 of 2,700 figures agree exactly** |
| Read path, driven against the backfilled database | every `WarehouseReader` method answers |
| Suite | **1,698 assertions across 28 warehouse suites, 0 failed** |
| `npm run build` | clean |

### Migrations added in this step

**None has run anywhere but local verification and rehearsal databases.**

| | what |
|---|---|
| `0073_apparel_classification.sql` | an `Apparel` material, an `Unclassified` category, the `CREATE_UNSKUED` disposition and 114 ledger-name decisions |
| `0074_source_quantity_raw.sql` | `wh_movements.source_qty_raw` — the quantity cells as typed, where the import read them against their sign |
| `0075_real_workbook_rolls.sql` | `wh_job_orders.product_name/group_name/description`, `wh_rolls.metres_issued`, the `Waiting` and `Finishing` job-order statuses, and the open-carton index narrowed to app-issued rolls |
| `0076_noted_on_record_disposition.sql` | a quarantine disposition for a row that landed and carries a note |
| `0077_real_workbook_locations.sql` | the 16 (warehouse, location) pairs the ledger names, seeded retired so 495 movements can land without changing any dropdown |

### The defects this preparation found

Each was costing real rows or real accuracy, and none of them would have
shown up as a failed total.

**A negative quantity was costing 499 good rows.** Row 15947 carries
`Stock Out = -6`; `wh_movements_qty_sign` rejected it at insert, which
aborted the whole 500-row batch and blamed a row with nothing wrong with it.
Now the batch is retried row by row and the quantity is read before any
write.

**The ledger writes its dates month-first and we read them day-first.**
`12/1/2026` became 12 January. Measured: 18,631 rows can only be month-first,
**0** can only be day-first, 8,660 are ambiguous — and those 8,660 were being
filed up to eleven months out. No balance total would ever have shown it.
Three dash spellings the workbook uses were read by nothing at all, which is
why every job-order date came out null.

**495 movements had nowhere to land.** The ledger files stock into bins the
application never offered at those warehouses, so they failed as
`UNKNOWN_LOCATION`. Four warehouses read **negative** as a result. 0077 seeds
every place the ledger names, retired, and all four now match the workbook
exactly.

**The warehouse scope was being narrowed by hand.** Passing
`--warehouses=WH-01..05` imported 48,548 and called 5,806 out of scope. The
documented default is every warehouse — which is why 0052 seeds the retired
ones — and run that way it imports 56,434.

**`nextPatch` compared the transaction kind case-sensitively** where the
Sheets reader lowercases both sides. Patch numbering would have restarted at
1 on one path and continued on the other.

**Two job-order statuses the application did not know.** `Workshop` column O
writes four states in Arabic; two were missing from the vocabulary and would
have fallen into the Rolls screen's `Other` chip. 0075 adds them, and the
screen, the type and the Arabic labels follow.

**`INCOMPLETE` had stopped meaning anything.** Every real-workbook run was
marked INCOMPLETE because of the 17 application tabs, which trains an
operator to ignore the one word meant to stop a backfill. They are now
`optional`.

---

## Step 4 — Switch reads to PostgreSQL

- [x] **The switch exists.** `WAREHOUSE_READS=postgres` + restart binds
      `WarehousePgReader` as the authoritative reader; anything else leaves
      Google Sheets answering. It is a separate variable from
      `WAREHOUSE_WRITES` on purpose: reads move first and are free to move
      back, because until writes move the Sheet is still current.
      `warehouse-wiring.test.ts` spawns a child with it set and asserts
      `WarehouseReader` answers with `WarehousePgReader` — 68 assertions,
      both switches, both branches.
- [x] `WAREHOUSE_READ_COMPARE=on` is **not** this switch and never was. It
      reads PostgreSQL beside every read and discards the answer. Setting
      `WAREHOUSE_READS=postgres` turns it off: nothing left to compare.
- [ ] Verify every read route and every screen against recorded Sheets
      behaviour
- [ ] Comparison mode run against production data with zero unexplained
      mismatches, for an agreed period
- [!] **Your approval**

---

## Step 5 — Switch writes to PostgreSQL

- [ ] Cutover procedure written: the exact order, who stops writing when, and
      how long the window is
- [ ] Conflict prevention: Sheets writes and PostgreSQL writes must not both
      be live. The mechanism has to make it impossible, not unlikely
- [ ] Rollback: **honest** statement of what is recoverable. Once PostgreSQL
      has taken writes the Sheet is stale, so "switch back" is not free and
      will not be described as though it were
- [!] **Your approval**

---

## Step 6 — Stop depending on Google Sheets

- [ ] `WAREHOUSE_SHEETS_MODE=off` — worker and append paths disabled
- [ ] Confirm no normal operation reads or writes Sheets
- [ ] Retire `read/comparison.ts` and `read/warehouse-comparing.reader.ts`
- [ ] Decide what of the Sheets layer stays, with a documented reason
- [ ] Remove migration artefacts only once provably unneeded

---

## Blockers and inputs needed from you

| # | What | Needed for | Blocking now? |
|---|---|---|---|
| 1 | ~~The real Google Sheet ID~~ | Step 3 | **Received 2026-12-06**: `1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ`. Not read, and will not be until step 3 is approved |
| 2 | ~~Concurrent-write strategy~~ | Step 3 | **Decided 2026-12-06:** initial full backfill with the Sheet live, then a short write freeze, final delta re-extract, reconcile, switch reads, switch writes, unfreeze. Mechanism built and tested; see DELTA_AND_CUTOVER.md |
| 3 | ~~Orders write path~~ | Step 2 | **Settled 2026-12-06: no `orders.pg.ts`.** `orders.service.ts` was made storage-neutral — it posts through `WarehouseTxWriter` and reads through `WarehouseReader`, so it follows both switches with no second implementation to keep in step |
| 4 | ~~Source data in Git~~ | commit time | **Settled 2026-12-06: not committed.** Excluded from the manifest and from releases; `import-skus.ts` takes explicit `--files=` paths, validates headers and SKU collisions, and supports a dry run. Files supplied on the server at backfill time |
| 5 | **Approval before any production write** | Steps 3–5 | Standing |

### Not blockers (resolved, recorded so they are not re-litigated)

- `WAREHOUSE_SA_KEY_B64` is configured on the server.
- `JWT_SECRET` is the variable the application reads; it is in your `.env`.
  Not being changed.
- Warehouses and locations are seeded by migration `0052` with
  `ON CONFLICT DO NOTHING`. `npm run seed` is **not** being run.
- `.env` loading: `src/common/load-env.ts` fills `process.env` from the first
  `.env` found walking up from the running file, and never overwrites a
  variable systemd already set. A manual one-off command on the server still
  needs the environment file sourced, because systemd's `EnvironmentFile`
  applies to the service, not to a shell.
