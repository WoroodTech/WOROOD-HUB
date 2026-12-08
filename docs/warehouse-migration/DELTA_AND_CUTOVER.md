# The final delta, the freeze, and the cutover

Approved strategy, 2026-12-06: **initial full backfill while the Sheet stays
live → validation → short write freeze → final delta → reconcile → switch
reads → switch writes → resume.**

> **Doing it, on the night:** [PRODUCTION_CUTOVER.md](PRODUCTION_CUTOVER.md) is the step-by-step
> server procedure, starting immediately after `deploy/release.sh`. This document
> explains the mechanism; that one is the checklist at the terminal.

This document says exactly how the delta is calculated, what it cannot see,
how long the freeze has to be, and what rollback actually means at each point.
Figures in it were measured against the **real** workbook `1887QJM7…` on
2026-12-06, before `Rolls Inventory` and `Workshop` were added to the
extractor, and are rehearsal figures, not production baselines.

---

## 1. Why the obvious delta mechanisms do not work

### `updated_at` — there isn't one

A Google Sheets grid carries no per-row modification time the Sheets API will
return. Drive exposes a per-**file** `modifiedTime`, which says the workbook
changed and nothing about which of sixty thousand rows did. There is nothing
to build on, so nothing is built on it.

### The row number — it is not an identity

This is the trap, and it is not hypothetical.

`wh_movements` carries a **UNIQUE** index on
`(source_spreadsheet_id, source_tab, source_row)`. That index is what makes
re-running the backfill idempotent, and it is correct for appends.

Delete one row in the middle of the ledger and every row below it moves up by
one. Row 40,000 now holds what row 40,001 held. Re-importing then does the
worst available thing:

> the unique index **rejects the row as already imported**, so the shifted
> content is never written, and the ledger keeps the old content under that
> row number for ever. No error. No count. Nothing to notice.

**Measured, not argued.** One row deleted at position 50 of the real
workbook's `Scarves Inventory`:

```
  tab                       base     head  unchg  added  remvd  moved  modif
  Scarves Inventory        56444    56443    180      0      1  56263      0

  120 of those rows are ALREADY IN THE LEDGER at a row
  number whose content has since changed.
```

One deletion invalidated the import key of **120 of the 121** movements that
had been imported. A delta built on row numbers would have reported this as
"nothing to do".

---

## 2. What the delta actually does

`migration/delta.ts`. It compares two extraction runs already in
`wh_import_rows`, reads nothing from Google, and writes nothing anywhere
except an optional JSON report.

### The fingerprint

Each row is reduced to its cells, each trimmed with internal whitespace
collapsed, joined with `U+0001` — a character no spreadsheet cell can hold, so
two different rows cannot fingerprint alike by joining differently.

**Nothing is parsed.** No dates, no numbers. The extractor stores the sheet's
own text and so does this. Interpreting a value here would let two rows that
render differently compare equal, which is the exact failure being guarded
against.

### The comparison, per tab

1. Fingerprints are counted as a **multiset**, not a set. The same row content
   legitimately occurs many times — a warehouse can receive the same thing
   twice in a day — and set logic would lose rows.
2. Same row number **and** same fingerprint → `UNCHANGED`.
3. Of the rest, equal fingerprints are paired **nearest-row-first** →
   `MOVED`. Nearest-first matters: one deletion near the top shifts tens of
   thousands of rows by exactly one, and arbitrary pairing would invent a
   plausible-looking but wrong scatter of moves.
4. Still unpaired, at a row number both sides still hold → `MODIFIED`.
5. Head rows still unpaired → `ADDED`. Base rows still unpaired → `REMOVED`.

### What it then checks against the ledger

Every `MOVED` and `MODIFIED` row is looked up in `wh_movements` by
`(spreadsheet, tab, source_row)`. Any hit is reported as **BLOCKED**, with the
sentence above about why re-importing will not fix it. The command does not
report a clean delta that would quietly fail to apply.

### Proven on

`test/warehouse-delta.test.ts` — **27 assertions, 0 failed**. Append, edit in
place, delete at the end, **delete in the middle**, insert in the middle,
content that occurs two and three times, a 20,000-row shift (47 ms), a tab
present on one side only, and the three ledger guards below, asserted against
a real schema so that an index quietly dropped would fail the suite rather
than leave this document describing a safety that no longer exists.

---

## 3. What the delta cannot see

State these to whoever signs the cutover off; none of them is hidden by the
tooling, and none is fixed by running it again.

| limitation | consequence | mitigation |
|---|---|---|
| **A row edited *and* moved in the same window** | matched as `MOVED` to the nearest equal fingerprint; if the edit changed the fingerprint it is reported as one `REMOVED` + one `ADDED` instead | both are reported; neither is silent. The `REMOVED` must be dispositioned |
| **Two rows swapped** | identical multiset, reported as two `MOVED` | harmless to the ledger's content; the keys still need correcting |
| **A tab renamed** | the tab reads as entirely removed and entirely added | the extractor reports a tab it cannot find by name; it does not guess |
| **Formula results that recalculate** | a cell whose *text* changed is a change, correctly | measured noise floor is **zero**: two extracts 129 s apart were byte-identical across all 57,180 rows |
| **`=TODAY()` tail rows** | the ledger's tail holds 113 empty rows carrying only today's date; across a midnight boundary every one of them changes | they carry no item, quantity or place, are already quarantined as `NO_ITEM_NAME`, and import nothing either way. **Do not straddle midnight anyway** |
| **A change made during the delta extract itself** | invisible to that extract | this is what the freeze is for. The freeze must start **before** the final extract and end **after** the write switch |

---

## 4. The three dispositions for a BLOCKED row

The ledger is append-only. None of these deletes anything.

**`MOVED` and already imported.** The content is right; only the pointer is
stale. The movement happened and the balances are correct. Correct the
`source_row` on those movements to the new number. This is a metadata
correction — no ledger row is added, removed or changed, and no balance moves.
This is the common case and the cheap one.

**`REMOVED` and already imported.** Somebody deleted from the Sheet a movement
we have already posted. It cannot be deleted from the ledger. It must be
**reversed** — `wh_movements.reversal_of` exists for exactly this — which
leaves both the original and the correction visible, and moves the balance
back.

**`MODIFIED` and already imported.** The old content must be reversed and the
new content imported as a fresh movement. Two rows, both visible.

> **None of these three is applied automatically, and `delta.ts` applies
> none of them.** It reports. Which disposition fits is a decision about what
> actually happened in the warehouse, and a tool that guessed would be
> writing fiction into an append-only ledger.

---

## 5. The freeze — measured

Against the real workbook as it then stood (57,176 rows across the 4 tabs the
extractor covered at the time; `Scarves Inventory` is 56,444 of them). The
extract now also covers `Rolls Inventory` and `Workshop`, 1,911 rows more, so
re-measure before the dress rehearsal rather than reusing these:

| step | measured | note |
|---|---:|---|
| Final full re-extract | **129 s** | the floor. Bounded by the Sheets API, not by us |
| Delta comparison | **3.2 s** | 57,180 rows, both sides |
| Import the delta | seconds | it is the window's additions only, not the workbook |
| Reconcile | minutes | `reconcile.ts`, the existing gate |
| Switch reads, verify | minutes | `WAREHOUSE_READ_COMPARE` then the reader switch |
| Switch writes | seconds | one environment variable, one restart |

**A freeze of 20–30 minutes is realistic** for a workbook of this size, with
the dominant cost being human verification rather than machine time. The
production workbook's size is not yet known; the extract scales linearly in
rows, so measure it during the dress rehearsal rather than extrapolating.

**The freeze is of Warehouse *writes* only.** Reads stay up throughout. It
does not stop the rest of the application.

What "frozen" has to mean, mechanically:

- Warehouse write routes refused at the API, with a message that says why and
  for how long — not a silent failure and not a 500.
- Nobody edits the spreadsheet by hand during the window. This is the part no
  code can enforce, and it has to be arranged with the warehouse team rather
  than assumed.

---

## 6. Cutover procedure

**Before any of it: every command names the Real workbook.** The server's
`api.env` points at the Test copy `1JmOjN6x…`; this migration reads
`1887QJM7Y-rDp5Mm26yvfZRy7UI-dyFtuRAG5mPO8rHQ`. `backfill.js` has no
`--spreadsheet=` and takes the id from the environment, so step 5's
re-extract must set `WAREHOUSE_SPREADSHEET_ID` itself. Step 6 is protected
either way — `delta.ts` refuses to compare two runs that read different
workbooks — but a cutover that stops at step 6 on a confusing error has
still burned the freeze window.

Each step names what makes it reversible.

| # | step | reversible? |
|---|---|---|
| 1 | Initial full extract + backfill into production PostgreSQL, Sheet still live and authoritative | **Yes, trivially.** Nothing reads PostgreSQL. Drop and redo |
| 2 | Validate: `reconcile.ts`, quarantine dispositions, name decisions | Yes |
| 3 | Run with `WAREHOUSE_READ_COMPARE=on` for an agreed period; zero unexplained mismatches | Yes. Comparison never affects a response |
| 4 | **Freeze Warehouse writes** | Yes — unfreeze |
| 5 | Final re-extract into a new run | Yes. A new run disturbs nothing |
| 6 | `delta.ts` → review → disposition every BLOCKED row | Yes |
| 7 | Import the delta; reconcile again | Yes, while the Sheet is still authoritative |
| 8 | **Switch reads** to PostgreSQL — `WAREHOUSE_READS=postgres`, restart | Yes. One variable back |
| 9 | Verify both paths against the frozen Sheet | Yes |
| 10 | **Switch writes** to PostgreSQL — `WAREHOUSE_WRITES=postgres`, restart | **This is the point of no return** |
| 11 | Unfreeze | — |

### Rollback, stated honestly

### The two variables, and why reads is its own

`WAREHOUSE_READ_COMPARE=on` is **not** the read switch. It reads PostgreSQL
beside every Warehouse read, compares, logs the disagreements and throws the
PostgreSQL answer away — Google Sheets still answers. That is what makes it
safe to leave on in production for a week, and it is also why it cannot be
the cutover: proving the two agree is not the same as acting on it.

`WAREHOUSE_READS=postgres` is the one that acts on it. `WarehousePgReader`
becomes the authoritative reader and the spreadsheet stops being read.
Comparison turns itself off when it is set, because reading the same database
twice to report that it agrees with itself is not a comparison.

Until this existed, "switch reads" was a code change made during the freeze —
the one moment in the migration when editing and rebuilding is least
affordable. It is now an environment variable and a restart, like the write
switch it precedes.

**Before step 10** rollback is genuinely free. The Sheet has taken every write
and is still authoritative; PostgreSQL is a copy. Set `WAREHOUSE_WRITES` and
`WAREHOUSE_READ_COMPARE` back, restart, and nothing has been lost.

**After step 10 it is not free, and will not be described as though it were.**
The moment one write lands in PostgreSQL the Sheet is stale. Going back means
replaying every PostgreSQL write into the Sheet in order — which is the
outbox path, so it is possible, but it is a recovery operation with its own
verification, not a flag.

**Dual writes are not part of this plan.** They were considered and rejected:
two authoritative stores with no distributed transaction between them produce
divergence that nobody notices until a count is wrong, and the recovery story
for a half-failed dual write is worse than the freeze it would avoid. If dual
writes are wanted later they need a proven consistency and failure-recovery
design first — they are not a shortcut around step 10.

---

## 7. Open decisions

Corrected 2026-12-07. See [SOURCE_OF_TRUTH.md](SOURCE_OF_TRUTH.md).

**Settled since the first draft, and no longer blockers:**

1. ~~`WGS-` versus `WLPOS-`~~ — settled. One canonical item, many prefix
   aliases, merged on the base numeric *with* name evidence.
   `reconcile-item-identity.ts` folded 167 groups; 382 SKU strings all kept;
   ledger ambiguity went from 134 names / 47,467 rows to **zero**.
2. ~~"<colour> Plain Bamboo"~~ — settled from catalogue evidence, not by
   asking. All 25 names resolve to one item each in the 210 block.
3. ~~Which workbook is the production source~~ — the **Real** book,
   `1887QJM7…`, 12 tabs. The Test book's 33 hidden tabs are where the
   application ran, not a fuller copy of the business data.
4. ~~`Rolls Inventory` and `Workshop`~~ — both carry real history (897 and
   1,014 rows, of which 315 are job orders) and are now extracted **and
   transformed**.

**Nothing is still open.** The three that were are settled on evidence and
implemented — see [MIGRATION_CHECKLIST.md](MIGRATION_CHECKLIST.md), "The
three open questions":

1. ~~`Innercap --` against `Innercap Bamboo`~~ — **one item**. All 27
   innercaps in the SKU reference are Bamboo; `WLS-220027` is named "Beige
   Innercap --" with reference material Bamboo; only 5 Items-tab rows carry
   material `--` and all 5 are innercaps; 18 + 426 = 444 at WH-02. Migration
   0078 keeps both legacy codes against the names they belonged to, which
   `legacy_item_code`'s COALESCE had been dropping.
2. ~~`wh_costs`~~ — the real workbook **does** carry cost, in `Creating New
   Item` columns M/N/O, which the application has never read. 73 items have
   a product cost. Migration 0079 stores them, null meaning blank and never
   zero. The three seeded overhead figures turn out to be exactly what
   Finance entered in the Test workbook on 2026-11-04, and 0079 records that
   provenance. See [SOURCE_OF_TRUTH.md](SOURCE_OF_TRUTH.md) §7.
3. ~~The job order series~~ — the counter follows the workbook. The real one
   has only `WS`, so the next job order is **WS1139**, past the 699
   pre-allocated serials sitting in column A. `reconcile.ts` now builds its
   continuity check from the counter's own prefix instead of checking a
   `J.O` series that is not there.

**Settled since the last draft:**

3. ~~The apparel line~~ — settled as you decided. 0073 adds an `Apparel`
   material, an `Unclassified` category and a `CREATE_UNSKUED` disposition;
   114 names and 1,554 rows are preserved as **active** items with no SKU.
4. ~~The rolls transform~~ — built. 522 rolls, 315 job orders, 159 fabrics,
   reconciling to the centimetre against the ledger.
5. ~~Row 15947~~ — resolved from the workbook's own arithmetic. Columns N, R
   and S are `SUMIF` over this ledger and read Fairy Garden Printed Cotton at
   WH-04 as IN 482, OUT 470, balance 12, which the staged rows reproduce
   exactly **with the −6 summed as −6**. So the warehouse has been counting
   it as six units *in* since September, and that is how it imports — with
   the cells as typed kept on the movement (0074). It is the only negative
   row in 56,581.
