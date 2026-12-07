# Warehouse on PostgreSQL — target architecture and migration plan

**Proposal for discussion. Nothing is implemented.**

**Decisions taken (this revision):** the Catalogue tier is approved as a
foundational domain for ownership purposes only (§6b); status vocabularies are
tables, closed to users (§2.9); legacy `WS####` job orders are preserved
unchanged (§2.10); migration follows option (c) — build and reconcile now, one
cutover after the Item Master (§7). Two technical guarantees are written out in
§2.11 and §2.12.

**The Sheet studied here is the Test copy.** See §6a: its structure is the
design input; its record counts and balances are not migration targets.

Read against the repository at `Dev-Worood-Hub`, the twenty sheet tabs the
module touches, and the Apps Script sources (`roll.gs`, `Stages.gs`, `Qc.gs`,
`extras.gs`).

---

## 0. What I got wrong last round

You were right to stop me. I investigated how to make the Sheet integration
faster and proposed keeping the outbox. That is optimising the thing you asked
me to delete. This document starts from the Sheet being gone.

One consequence worth stating immediately, because it changes the shape of
everything below: **once the Sheet is not a writer, the hardest problem in the
current design disappears.** Most of the machinery in the module — the queue,
the leases, the retry ladder, the shape assertions, the `wh_cache` TTLs, the
three-second polling — exists to survive a slow, lockable, externally-editable
store. None of it is needed against a local database. The new system is
*smaller* than the one it replaces, not larger.

---

## 1. The domain, as it actually is

Twenty tabs, which collapse into seven groups. This is the inventory I am
designing against.

| Group | Sheet tabs today |
|---|---|
| **Reference** | `Creating New Item`, the coding keys, `Rolls Summury`, `Rolls Settings`, warehouse/location validation lists |
| **Inventory** | the transactions tab (the ledger) |
| **Rolls** | `Rolls Register`, `Rolls Workshop`, `Rolls Batches`, `Rolls Plan Log`, `Rolls Events` |
| **Workshop stages** | `Rolls Stages`, `Rolls Lots` |
| **Quality** | `QC Batches` |
| **Operations** | `Return Issues`, `Patch Log`, `Batch Comments`, `App Approvals` |
| **Documents & audit** | `Documents Register`, `Print Documents`, `App Audit Log`, `App Change Log` |

Two of the twenty are **not data**: `Rolls Tracker` and `Rolls Receipts` are
rebuilt from the other tabs on every write. They become database views and stop
being written at all. That alone removes seven Google round-trips per write.

### 1.1 The finding that shapes the inventory model

**Negative stock is permitted, and surfaced.** `dashboard.service.ts` collects
balances below zero into a `negative` tile and lists them. Nothing anywhere
refuses a movement because stock would go below zero.

This is not an oversight — it is correct for this business. A shipment leaves
before the receipt is keyed, and the warehouse needs to see the negative rather
than be blocked by it.

It also settles the concurrency question I asked you last round, and the answer
is better than either option I offered: **because no operation reads a balance
and then decides, inventory is a pure accumulator.** Two concurrent movements on
the same item never conflict. No `SELECT … FOR UPDATE`, no serialisation, no
retry loop. That is the single most important consequence of the domain, and it
means the hard part of this migration is not inventory at all — it is serials.

### 1.2 The item has no stable key anywhere in the sheet

This is the finding that most affects the Item Master decision, and it is worse
than it sounds.

**The ledger stores the item as a name, not a code.** `TX` column B is
`itemName`, and `balances()` groups on `String(r[TX.itemName]).trim()`. There is
no item-code column in the transactions tab at all. `rlPostStock_` resolves its
item by matching the name against the items sheet. The rolls cycle matches
Shopify products to sheet items by colour prefix, because the two have no shared
identifier.

So across the whole ledger, **the only link between a movement and an item is
a free-text description string.** If anybody has ever corrected a typo in the
items sheet, every historical ledger row written before that edit now points at
a name that no longer exists.

Three consequences:

1. Your decision to make identity a UUID is not a preference, it is the fix for
   a real defect. Today renaming an item silently orphans its history.
2. The backfill's hardest step is **name resolution**, not schema mapping. §6
   treats it as its own phase with its own report.
3. Any ledger row whose name resolves to nothing cannot be imported silently. It
   needs a decision: match it to an item, create a retired item for it, or
   exclude it with the balance impact stated.

I would expect a non-trivial number of these. I cannot tell you how many without
reading the live sheet.

### 1.3 What depends on items, and what does not

Measured, not guessed — `stages.service.ts` contains zero references to items,
and the rolls cycle's only contact with an item is at the moment stock is posted
on receiving.

| Independent of the Item Master | Blocked on it |
|---|---|
| warehouses, locations | movements / the ledger |
| rolls, job orders, batches | balances |
| plan log, roll events | dashboard, insights, reports |
| stages, lots | orders and order lines |
| approvals, attachments | QC batches and lines |
| documents, patch log, comments | costing (prices are per grade, per item) |
| settings, roll catalogue | |
| return issues | |

The left column is roughly two thirds of the domain and can be designed, built
and migrated while the SKU work is still open. The right column waits.

Worth noting: the roll catalogue (`Rolls Summury`) is **not** the item
catalogue. A roll is a fabric, an item is a finished product, and the sheet
keeps them apart. So rolls are not blocked by the Item Master.

---

## 2. Proposed data model

Prefix `wh_`, UUID primary keys, `timestamptz` in UTC, `updated_at` by trigger —
the conventions from `0001_core_platform.sql`, unchanged.

### 2.1 Reference

```
wh_warehouses        (id, code UNIQUE, name, name_ar, is_receiving, is_sellable,
                      sort_order, retired_at)
wh_locations         (id, warehouse_id FK, name, name_ar, sort_order, retired_at,
                      UNIQUE (warehouse_id, name))

wh_items             (id uuid PK,                    -- the only identity
                      sku text NULL,                 -- business id, rules TBD
                      name text NOT NULL, name_ar, group_name,
                      colour, kind, material,
                      weight, cost, shipping,
                      legacy_item_code text NULL,    -- migration attribute only
                      legacy_item_name text NOT NULL,-- the ledger's join key
                      retired_at, created_by, …)
```

**Item identity is `wh_items.id`, a UUID, and nothing else.** Every foreign key
in this document — movements, QC lines, order lines, costing — references
`item_id`. Neither the SKU nor the legacy Item Code appears in any other table.

`sku` is nullable and carries no constraint yet. When the real product files and
the agreed generation logic are reviewed, adding uniqueness is one migration
that touches one column, and no relationship anywhere has to move.

`legacy_item_code` and `legacy_item_name` exist for the backfill and for
tracing a row back to the sheet afterwards. They are not identity.

The coding tables (colour/kind/material → code) are **deliberately not modelled
here.** They are the input to a code-generation scheme that is being replaced,
and designing around them now would build the thing we have agreed to throw
away. They stay in staging until the Item Master review:

```
wh_import_item_codes  (axis, label, code, source_row)   -- staging, not domain

wh_roll_catalogue    (id, code UNIQUE, name, retired_at)
wh_settings          (key PK, value numeric, updated_by, updated_at)
wh_costs             (key PK, value numeric, updated_by, updated_at)
```

`wh_warehouses` and `wh_locations` as tables rather than constants: today
`WAREHOUSE_LOCATIONS` is a hard-coded map, and adding a location is a
deployment. `is_receiving` and `is_sellable` replace the `WH-01` / `WH-02`
literals scattered through the services.

Item creation and material logic are **out of scope for this document** and
wait for the real product files. Nothing else in the design depends on how an
item comes into existence — only that it has an `id` once it does.

### 2.2 Inventory — ledger plus projection

```
wh_movements (
  id, posted_at timestamptz, business_date date,
  item_id uuid NOT NULL REFERENCES wh_items(id),   -- never a code, never a name
  warehouse_id FK, location_id FK NULL,
  kind text,                       -- 'NEW ORDER' | 'Receiving' | 'Transfer' | …
  qty_in integer NOT NULL DEFAULT 0,
  qty_out integer NOT NULL DEFAULT 0,
  checkpoint text, national_order text, global_order text,
  patch text, ch_po text,
  notes text,
  entered_by_id FK core_users, entered_by_name text,
  operation_id FK wh_operations,  -- what produced it
  reversal_of FK wh_movements NULL,
  CHECK (qty_in >= 0 AND qty_out >= 0),
  CHECK (NOT (qty_in > 0 AND qty_out > 0))
)

wh_balances (
  item_id FK, warehouse_id FK, location_id FK NULL,
  qty integer NOT NULL,
  updated_at timestamptz,
  PRIMARY KEY (item_id, warehouse_id, location_key)
)
```

**Append-only.** A movement is never updated or deleted. A correction is a new
movement with `reversal_of` set — which is what `App Change Log` records today
and what every approved Edit/Delete in the Apps Script actually does.

**The projection is maintained in the same transaction**, by trigger:

```sql
INSERT INTO wh_balances AS b (item_id, warehouse_id, location_key, qty)
VALUES (…, NEW.qty_in - NEW.qty_out)
ON CONFLICT (item_id, warehouse_id, location_key)
DO UPDATE SET qty = b.qty + EXCLUDED.qty, updated_at = now();
```

That statement is atomic. Two concurrent receipts of the same item take the row
lock for the duration of one increment and release it — microseconds, not a
transaction. No application-level locking anywhere.

`location_key` is a generated column (`coalesce(location_id, uuid-nil)`) so the
primary key works for warehouses with no locations.

**Why a projection at all, rather than a view that sums?** The ledger is already
large and grows continuously. The dashboard reads every balance on every
load. Summing is milliseconds today and seconds in three years. The
projection is O(1) per read and is verifiable against the ledger by one query,
which is the reconciliation test in §6.

**Trade-off I want you to see:** the trigger means a movement write touches two
tables. A bulk historical import fires it once per row. The backfill therefore
inserts with the trigger disabled and builds `wh_balances` with one `GROUP BY`
at the end.

**This is the only bypass, and it is fenced:**

- it happens inside the backfill command and nowhere else — no flag, no
  environment variable, no endpoint can reach it
- the whole import runs in **one transaction**, so a failure leaves neither
  movements nor balances
- the rebuild is `INSERT INTO wh_balances SELECT … GROUP BY …` over the full
  ledger, not an incremental patch
- the trigger is re-enabled **in the same transaction**, so it cannot be left
  off by a crash between steps
- the drift query runs immediately after, **in the same transaction**, and a
  non-zero result aborts the import

So the data is never visible in a state where the trigger was off. The import
either commits with a verified projection or does not commit at all.

### 2.3 Rolls

```
wh_rolls            (id, roll_no UNIQUE,         -- R000001
                     catalogue_id FK, ctn, metres numeric,
                     received_on date, received_by, po_number,
                     status, plan_priority int NULL, planned_date date NULL,
                     plan_note, job_order_id FK NULL, issued_on date,
                     expected_units int, note,
                     UNIQUE (catalogue_id, ctn) WHERE status <> 'Closed')

wh_job_orders       (id, serial UNIQUE,          -- J.O 001 (and legacy WS####)
                     issued_on, issued_by, roll_count, metres, expected_units,
                     grade_a, grade_b, grade_c,
                     fabrication_waste, material_waste, dry_clean,
                     delivered_on, delivered_by, variance, status, flag, note,
                     workshop_total, workshop_a, workshop_b, workshop_c,
                     workshop_by, workshop_at, workshop_note)

wh_roll_batches     (id, job_order_id FK, batch_no int,
                     reported_at, reported_by,
                     workshop_total, workshop_a, workshop_b, workshop_c,
                     workshop_global, workshop_note,
                     status, received_on, received_by,
                     received_a, received_b, received_c, received_global,
                     receiving_note, flag, fully_delivered bool,
                     UNIQUE (job_order_id, batch_no))

wh_roll_plan_log    (id, at, by_user, roll_id FK, change, before, after, op_id)
wh_roll_events      (id, at, action, by_email, by_name, reference, detail, op_id)
```

The partial unique index on `(catalogue_id, ctn)` is the "same carton twice
while open" rule, which is application logic today. Moving it into the schema
means it cannot be defeated by concurrency.

The status vocabularies become `CHECK` constraints or enum tables. Given how
much of this project was spent on invented status words, I would make them
tables (`wh_roll_statuses`, `wh_lot_statuses`) so the vocabulary is data and a
bad value is a foreign-key violation rather than a silent filter miss.

### 2.4 Workshop stages

```
wh_roll_stages  (job_order_id PK FK, cut_started_at, cut_started_by,
                 cut_metres numeric, cut_ended_at)
wh_roll_lots    (id, job_order_id FK, lot_no int, metres numeric,
                 cut_at, cut_by, production_qty, sent_at, sent_by,
                 quality_count, quality_at, quality_by, difference,
                 status, to_warehouse_at, to_warehouse_by, note,
                 UNIQUE (job_order_id, lot_no))
```

### 2.5 Quality

The `QC Batches` tab stores `lines` and `state` as JSON strings, and the whole
quality cycle is read-modify-write on a JSON blob. **That is the one place in
this domain where concurrent writes genuinely corrupt data today** — two people
confirming rounds on the same batch, last write wins, the other's count gone.

Normalised:

```
wh_qc_batches      (id, serial UNIQUE, cycle CHECK IN ('Q','W'),
                    created_at, created_by, source_movement_id FK,
                    status, received_at, received_by, received_comment,
                    has_difference bool, acknowledged_at, acknowledged_by)
wh_qc_lines        (id, batch_id FK, item_id FK, sent int, got int NULL,
                    done int DEFAULT 0, short int DEFAULT 0,
                    UNIQUE (batch_id, item_id))
wh_qc_rounds       (id, batch_id FK, round_no int, created_at, created_by,
                    status, done_at, done_by, note,
                    UNIQUE (batch_id, round_no))
wh_qc_round_lines  (id, round_id FK, item_id FK, warehouse_id FK,
                    location_id FK, planned_qty int, actual_qty int NULL)
```

Derived status stays derived — `qcStatus_` computes it from the numbers so it
can never disagree with them. That becomes a view or a generated column, not a
stored field anybody can set.

### 2.6 Operations and documents

```
wh_return_issues   (id, reported_at, reference, order_no, order_type, patch,
                    shipped, returned, unexpected, warehouse_id, location_id,
                    reported_by, attachment_id FK wh_attachments,
                    status, comment, handled_by, handled_at)

wh_patches         (id, patch_no UNIQUE, serial int UNIQUE,
                    first_sent_at, last_sent_at, sent_by, times_sent,
                    orders int, units int, status,
                    closed_by, closed_at, comment_count)
wh_patch_comments  (id, patch_id FK, at, by_email, by_name, body)

wh_documents       (id, serial, document_kind, reference, patch, units, items,
                    first_printed_by, first_printed_at,
                    times_printed, last_printed_by, last_printed_at,
                    UNIQUE (serial, document_kind))
```

`wh_approvals` and `wh_attachments` already exist in Postgres (`0047`, `0050`)
and are reused unchanged.

The audit and change logs fold into `core_audit_logs`, which the module already
writes to. `App Audit Log` and `App Change Log` disappear.

### 2.7 Serials — the real concurrency problem

Nine allocators, every one of them read-max-then-write today:

| Serial | Example | Scope |
|---|---|---|
| Roll id | `R000001` | global |
| Job order | `J.O 001` | global |
| Handover | `W.R 001` | global |
| Receiving | `R.O 001` | global |
| Quality | `Q.C 001` / `W.Q 001` | per cycle |
| Patch | per `kind` | per movement kind |
| Batch no | 1, 2, 3 | per job order |
| Lot no | `J.O 001-1` | per job order |
| Patch-log serial | 1, 2, 3 | global |

Proposal: one table, one atomic statement.

```
wh_serials (
  scope      text PRIMARY KEY,   -- 'roll' | 'job_order' | 'handover' | …
  prefix     text NOT NULL,      -- 'R' | 'J.O ' | 'W.R ' | '' …
  pad_width  int  NOT NULL,      -- 6 for R000001, 3 for J.O 001
  next_value bigint NOT NULL     -- the NEXT number to allocate
)

UPDATE wh_serials AS s
   SET next_value = s.next_value + 1
 WHERE scope = $1
RETURNING s.next_value - 1 AS allocated;
```

`next_value` is **the next number to allocate**, not the last one allocated.
Seeded to `MAX + 1`, so an empty series starts at 1 and a migrated series
continues from where the Sheet left off.

The `- 1` is not an off-by-one: Postgres's `RETURNING` evaluates against the
**post-update** row, so `next_value - 1` recovers the value that was just
claimed. One statement, no read-then-write.

The row lock is held for one statement. **And every serial column carries a
unique constraint regardless**, so if an allocator is ever bypassed the database
refuses rather than producing two `J.O 007`s.

Not Postgres sequences: sequences are non-transactional, and a rolled-back
receiving would burn a roll number. The warehouse reads these serials off
printed paper, and a gap is a question somebody has to answer.

### 2.9 Status vocabularies

Tables, not `CHECK` constraints — and closed.

```
wh_roll_statuses  (code PK, label, label_ar, sort_order, is_terminal)
wh_job_statuses   (code PK, …)
wh_lot_statuses   (code PK, …)
wh_batch_statuses (code PK, …)

wh_status_transitions (domain, from_code, to_code, PRIMARY KEY (domain, from_code, to_code))
```

**Seeded from the existing values and nothing else:**

| Domain | Values, exactly as the sheet writes them |
|---|---|
| Roll | `In stock` · `Planned` · `Handed over` · `At workshop` · `Delivered` · `Closed` |
| Job order | `At workshop` · `Delivered` · `Closed` |
| Lot | `Production` · `Quality` · `Counted` · `Difference` · `Warehouse` |
| Batch | `Reported` · `Received` |

Transitions seeded from the existing `ROLL_NEXT` and `LOT_NEXT` maps and from
`Stages.gs`. No value and no transition is invented.

**No write path creates a status.** There is no endpoint, no admin screen and
no permission for it. The tables are reference data owned by a migration; a new
status is a code change and a migration, exactly as today. The table exists so
that a wrong value is a foreign-key violation rather than a filter that
silently matches nothing — which is the specific failure that cost this project
several sessions.

**Transitions stay enforced in the services.** `assertCanMoveTo` keeps its
message and its permission check; `wh_status_transitions` is a backstop behind
it, not a replacement. A constraint violation is a worse error message than a
written one.

### 2.10 Legacy job order numbers

`WS####` serials are preserved exactly. They are not renumbered, not migrated
to `J.O`, and no new one is ever issued.

- `wh_job_orders.serial` holds whichever form the row has
- the internal identity is `wh_job_orders.id`, a UUID; every reference —
  rolls, batches, lots, stages, documents — is by that UUID
- the `J.O` allocator takes `max(n)` over serials matching `J.O ###` only, so
  the `WS` series cannot perturb it
- lookup by serial accepts either form, normalised for case and spacing, so
  a workshop paper carrying `WS0391` still resolves

The Apps Script's own `rlMigrateJo_` renames only serials that are *neither*
form — rows an earlier portal version wrote. That rule carries over: it is a
cleanup of malformed values, never a renumbering of the workshop's papers.

### 2.11 Inventory concurrency — the guarantee, written out

You asked how concurrent movements are serialised and how the ledger and the
projection cannot drift. Three separate mechanisms, and they are worth
separating because they fail differently.

**1. Increments compose; they do not overwrite.**

```sql
INSERT INTO wh_balances AS b (item_id, warehouse_id, location_key, qty)
VALUES ($1, $2, $3, $4)
ON CONFLICT (item_id, warehouse_id, location_key)
DO UPDATE SET qty = b.qty + EXCLUDED.qty, updated_at = now();
```

Under `READ COMMITTED`, when two transactions conflict on the same row the
second **blocks on the row lock** the first holds, and when the first commits
the second re-reads the row at its new version before evaluating
`b.qty + EXCLUDED.qty`. So two concurrent `+5` and `+3` produce `+8`, always.

The distinction that matters: this is safe because the new value is expressed
**relative to the stored one**. The unsafe shape is

```sql
UPDATE wh_balances SET qty = $computed_in_application WHERE …
```

which loses the other transaction's write. The current code computes balances
in application memory, which is exactly that shape — it is only safe today
because the Sheet is the store and nothing writes balances at all.

No `SELECT … FOR UPDATE`, no `SERIALIZABLE`, no retry loop. Postgres's own row
lock is the serialisation, held for one statement.

**2. The ledger and the projection are the same transaction.**

An `AFTER INSERT` trigger on `wh_movements` runs the upsert. Same transaction,
so either both land or neither does. There is no window, no queue, no eventual
consistency between them.

**3. Movements are immutable, by constraint.**

```sql
CREATE FUNCTION wh_movements_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'wh_movements is append-only: % on movement % is not allowed. '
    'Post a compensating movement with reversal_of instead.',
    TG_OP, OLD.id
    USING ERRCODE = 'restrict_violation';
END $$ LANGUAGE plpgsql;

CREATE TRIGGER wh_movements_no_change
  BEFORE UPDATE OR DELETE ON wh_movements
  FOR EACH ROW EXECUTE FUNCTION wh_movements_immutable();
```

**It raises; it does not silently ignore.** `DO INSTEAD NOTHING` would report
success while discarding the write — the caller believes the correction landed,
the balance disagrees, and nothing surfaces until somebody reconciles weeks
later. A loud failure at the moment of the mistake is worth far more than a
quiet one, and the message names the right alternative.

This is what makes an `AFTER INSERT` trigger *sufficient*. If a movement could
be updated or deleted the trigger would need three branches and every one of
them would be a chance to drift. Forbidding it reduces the correctness argument
to one statement.

**Deadlocks.** A transfer inserts two movements touching two different balance
rows. Two transfers moving the same pair of places in opposite directions could
take those locks in opposite order and deadlock. The fix is cheap and must be
written down or it will be lost: **within a transaction, movements are inserted
in a deterministic order** — sorted by `(item_id, warehouse_id, location_key)`.
Consistent ordering makes the cycle impossible.

This is a rule that lives in code and can be broken by the next person to add a
multi-movement operation, so it is **enforced in one place and tested, not left
to discipline**: every operation posts through a single
`postMovements(tx, rows[])` helper that sorts before inserting. The test asserts
the insert order for a shuffled input, and a concurrency test runs opposing
transfers in parallel and asserts no deadlock. An operation that bypasses the
helper is the thing code review looks for.

**Verification, not assertion.** Drift is detectable by one query, and it runs
in the reconciliation suite and as a scheduled check afterwards:

```sql
WITH ledger AS (
  SELECT item_id, warehouse_id, location_key,
         sum(qty_in - qty_out) AS qty
    FROM wh_movements
   GROUP BY 1, 2, 3
)
SELECT coalesce(l.item_id,      b.item_id)      AS item_id,
       coalesce(l.warehouse_id, b.warehouse_id) AS warehouse_id,
       coalesce(l.location_key, b.location_key) AS location_key,
       coalesce(l.qty, 0) AS from_ledger,
       coalesce(b.qty, 0) AS projected,
       CASE WHEN l.item_id IS NULL THEN 'balance with no movements'
            WHEN b.item_id IS NULL THEN 'movements with no balance row'
            ELSE 'value mismatch' END AS problem
  FROM ledger l
  FULL JOIN wh_balances b USING (item_id, warehouse_id, location_key)
 WHERE coalesce(l.qty, 0) IS DISTINCT FROM coalesce(b.qty, 0);
```

**Both missing-row cases are caught and named.** A `FULL JOIN` of the two
aggregates, with `coalesce` on each side, so a balance row with no movements
behind it and movements with no balance row are both reported — and reported
differently, because they mean different things. The first is a projection that
was written outside the trigger; the second is a trigger that did not fire.

Zero rows, or something is wrong. If it is ever non-zero the projection is
rebuilt from the ledger by one `GROUP BY` — the ledger is the truth and the
projection is disposable, which is the whole reason for keeping both.

**Reversals, corrections and historical adjustments.**

All three are the same thing: **a new movement**. Nothing is ever edited.

| Case | What happens |
|---|---|
| A posting was wrong | insert the opposite movement with `reversal_of` set, then the correct one |
| An approved Edit | same — the Apps Script's approval flow already records before/after; here it appends |
| An approved Delete | insert the compensating movement; the original stays visible |
| A movement for a past date | `business_date` is the past date, `posted_at` is now |

The balance follows automatically in every case, because the trigger fires on
the compensating insert exactly as it did on the original. No special path, no
recomputation, no chance of a correction that moves the ledger and not the
balance.

`business_date` separate from `posted_at` is what makes backdating honest: the
movement is reported in the period it belongs to, and the audit trail still
shows when somebody actually keyed it.

### 2.12 Serial allocation — same transaction, always

You asked me to confirm a rolled-back operation does not consume a serial.
Confirmed, and here is why, per type.

**Global series** — `wh_serials`, one atomic statement:

```sql
UPDATE wh_serials AS s
   SET next_value = s.next_value + 1
 WHERE scope = $1
RETURNING s.next_value - 1 AS allocated;
```

**`next_value` is the next number to allocate.** Seeded to `MAX + 1`, never to
`MAX` — an earlier revision of this document said `MAX`, which would have made
the first allocation after migration a duplicate of the last Sheet value and
tripped the unique constraint on the first receiving of the new system. The
`- 1` recovers the claimed value because `RETURNING` sees the post-update row.

The row lock is taken by the `UPDATE` and **held until the transaction ends**.
On `ROLLBACK` the increment is undone with everything else, so the number is
not consumed. On `COMMIT` it is, and the next caller sees it.

This is precisely why **not** `nextval()`: sequences are deliberately
non-transactional, and a rolled-back receiving would burn a roll number. These
serials are read off printed paper, and a gap is a question somebody has to
answer.

**Parent-scoped series** — batch number within a job order, lot number within a
job order. Allocated by locking the parent, which the operation locks anyway:

```sql
SELECT id FROM wh_job_orders WHERE id = $1 FOR UPDATE;
SELECT coalesce(max(batch_no), 0) + 1 FROM wh_roll_batches WHERE job_order_id = $1;
```

Same transaction, same rollback behaviour. The parent lock is not extra cost —
reporting or receiving a patch holds it regardless.

| Serial | Scope | Mechanism | Unique constraint |
|---|---|---|---|
| Roll id `R000001` | global | `wh_serials` | `wh_rolls.roll_no` |
| Job order `J.O 001` | global, `J.O` pattern only | `wh_serials` | `wh_job_orders.serial` |
| Handover `W.R 001` | global | `wh_serials` | `wh_documents (serial, kind)` |
| Receiving `R.O 001` | global | `wh_serials` | `wh_movements.patch` partial |
| Quality `Q.C` / `W.Q` | per cycle | `wh_serials` (two scopes) | `wh_qc_batches.serial` |
| Patch number | per movement kind | `wh_serials` (one scope per kind) | partial unique on (kind, patch) |
| Patch-log serial | global | `wh_serials` | `wh_patches.serial` |
| Batch number | per job order | parent `FOR UPDATE` | `(job_order_id, batch_no)` |
| Lot number | per job order | parent `FOR UPDATE` | `(job_order_id, lot_no)` |

**Every one carries a unique constraint regardless of its allocator.** If an
allocator is ever bypassed — a backfill, a script, a future endpoint — the
database refuses rather than producing two `J.O 007`s.

**Two honest costs.** The row lock on a global scope is held for the rest of
the transaction, so concurrent allocations of the same series serialise for the
duration of the business operation. At warehouse volumes this is nothing, but
the rule that follows from it is: **allocate the serial as late in the
transaction as correctness allows**, after the validations that might refuse.
And a long-running transaction that holds a serial lock blocks that series — an
argument for keeping these transactions short, which they are.

**Seeding, per series.** For each scope the backfill takes the maximum numeric
part of the existing serials, sets `next_value = MAX + 1`, and sets `pad_width`
to the width the Apps Script would derive — `max(width_of_last, digits_of_next)`
— so `R000418` follows `R000417` rather than `R418`, and a series that rolls
past its padding widens instead of truncating. An empty series seeds
`next_value = 1`.

Verified per type:

| Scope | Pattern matched when seeding | `prefix` | `pad_width` | Empty → |
|---|---|---|---|---|
| `roll` | `^R(\d+)$` | `R` | 6 | `R000001` |
| `job_order` | `^J\.O\s*(\d+)$` **only** — `WS####` excluded (§2.10) | `J.O ` | 3 | `J.O 001` |
| `handover` | `^W\.R\s*(\d+)$` in `Documents Register` | `W.R ` | 3 | `W.R 001` |
| `receiving` | `^R\.O\s*(\d+)$` | `R.O ` | 3 | `R.O 001` |
| `qc:Q` | `^Q\.C\s*(\d+)$` | `Q.C ` | 3 | `Q.C 001` |
| `qc:W` | `^W\.Q\s*(\d+)$` | `W.Q ` | 3 | `W.Q 001` |
| `patch:<kind>` | numeric patch values of that movement kind | per kind | per kind | 1 |
| `patch_log` | `wh_patches.serial`, plain integer | — | 0 | 1 |

**The two parent-scoped series are not seeded at all**, and that is deliberate
rather than an omission: batch number and lot number are derived live as
`coalesce(max(...), 0) + 1` within the parent's `FOR UPDATE`. There is no
counter to drift, and a job order imported with batches 1–4 continues at 5
without anything being written to `wh_serials`.

**Checked at the end of backfill**, as part of reconciliation: for every scope,
`next_value > max(existing)`. One query, and it fails the migration if it does
not hold.

### 2.8 Idempotency

```
wh_operations (id, op_id text UNIQUE, kind, actor_id, payload jsonb,
               result jsonb, created_at)
```

Every write operation takes an `op_id` from the client. The handler inserts into
`wh_operations` first; a unique violation means this is a retry and the stored
`result` is returned. This is what `wh_sheet_events.payload->>'opId'` does today
and what `rlWrite_`/`rlSeen_` do in the Apps Script — made explicit, and
**required rather than optional**, which closes the gap I flagged in wh-fix-53.

---

## 3. How an operation works now

### Receiving a workshop patch — today

~23 Google round-trips, on the request thread. If Google is slow the user waits;
if it fails halfway the batch row and the stock disagree.

### Receiving a workshop patch — proposed

One transaction:

```
BEGIN
  INSERT wh_operations (op_id)                    -- unique violation ⇒ retry, return stored result
  SELECT … FROM wh_roll_batches WHERE … FOR UPDATE -- this patch only
  -- validations, unchanged: status is Reported, grades sum, global ≤ A,
  -- over-delivery guard, note names the job order
  INSERT 5 × wh_movements                          -- trigger updates wh_balances
  UPDATE wh_roll_batches SET status='Received', …
  UPDATE wh_job_orders SET …                       -- re-total from batches
  INSERT wh_roll_events
COMMIT
→ NOTIFY / Redis publish: warehouse:changed { rolls, balances, job: 'J.O 001' }
```

Single-digit milliseconds. Atomic — the stock and the batch row cannot disagree.
The `FOR UPDATE` is on the batch being received, which only contends with
somebody receiving *the same patch*, which should contend.

**Every validation, permission check, status transition and error message is
carried over unchanged.** This is a persistence change, not a behaviour change.

### Transfer

`INSERT` two movements (out of source, into destination) in one transaction.
Today's duplicate-by-patch check becomes a partial unique index.

### Dashboard

Today: read the whole ledger from Sheets, sum every row, cache 5 minutes.
Proposed: index scans on `wh_balances`, which is one row per item/place — a few
thousand rows. No cache needed for correctness; see §5.

---

## 4. What gets deleted

| Removed | Replaced by |
|---|---|
| `warehouse-sheet.client.ts` | — |
| `warehouse-reader.service.ts` | direct queries |
| `warehouse-queue.service.ts`, `warehouse-worker.ts` | — |
| `sheets/tabs.ts` column maps | the schema |
| `wh_sheet_events`, `wh_cache` tables | dropped after cutover |
| `parse-date.ts` sheet date read/write | `date` / `timestamptz` |
| `refreshReadingTabs`, `trackerRows` | two SQL views |
| `alreadyDone` (log scan per write) | `wh_operations` unique index |
| `resumJob` re-totalling | a view, or one UPDATE in the same tx |
| `WarehousePost.tsx` 3-second poll | realtime invalidation (§5) |
| `WarehouseDashboard` 10s / 60s polls | same |
| Google service account, Sheets scopes | — |
| Apps Script, entirely | — |

The sheet-status banner, the "pending events" UI and the sheet-write-timeout
states all go with them.

---

## 5. Supporting infrastructure — what is actually needed

Stated plainly, because the repo does not support some of the assumptions.

**Redis is not a cache anywhere in WOROOD HUB today.** `bullmq` is in
`package.json` and imported nowhere. `webhook-worker.ts` says in its own
comments that PostgreSQL is the queue, deliberately. Redis does three jobs: a
Lua token-bucket for Shopify's rate limit, pub/sub fan-out to the Socket.IO
gateway, and token caching.

So:

**Caching.** My recommendation is **no cache in phase one**, and I want to
defend that rather than have it look like laziness. `wh_balances` is a few
thousand rows behind a primary key; the dashboard aggregates are `GROUP BY` over
that. The caching that exists today buys five minutes of staleness to avoid a
multi-second Sheets read — a trade that stops making sense when the read is 2 ms.
Adding Redis now means cache invalidation on every movement, in every service,
forever, for a problem we have not measured. **Measure first.** If the dashboard
is slow after cutover, the fix is either a materialised view refreshed on a
schedule or a short-TTL Redis entry with a stampede lock — and by then we will
know which, instead of guessing.

**Realtime.** Reuse the existing pattern exactly: after commit, publish to Redis;
the gateway emits `warehouse:changed` with affected keys; the client invalidates
those TanStack keys and refetches through the normal API. Hints, never data —
the rule `realtime.tsx` already enforces. This is what removes the polling, and
it is the one piece of new infrastructure I think is clearly worth it.

**Workers.** Only for work that is genuinely not the user's: the overdue-job-order
sweep, nightly cost rollups, attachment cleanup. Run under `core_job_locks`,
which already exists. **No queue between the user and their data** — that is the
rule you set and it is the right one.

**Transactions and locking, by operation:**

| Operation | Mechanism |
|---|---|
| Any movement | plain insert; trigger increments the balance atomically |
| Receiving a patch | `FOR UPDATE` on that batch row |
| QC round confirm | `FOR UPDATE` on the round |
| Plan save | one transaction, whole list |
| Serial allocation | atomic `UPDATE … RETURNING` + unique constraint |
| Duplicate posting | partial unique index on (kind, order/patch) |
| Scheduled jobs | `core_job_locks` |

---

## 6. Migration plan

**Phase 1 — schema.** `0052_warehouse_domain.sql` and following, by the existing
checksum-verified runner. Additive; nothing existing is edited.

**Phase 2 — extract.** A one-shot command reads all twenty tabs into
`wh_import_*` staging tables, raw, with the source row number on every row.
Re-runnable. Nothing touches the live tables.

**Phase 3 — transform and validate.** Staging → domain, with a report, not a
silent best effort. What I expect to find, from what this project has already
turned up:

- rows whose status is none of the known vocabulary
- rolls whose job order does not exist
- batches whose job order does not exist
- items in the ledger that are not in the item sheet
- duplicate CTNs on open rolls
- dates in formats `parseSheetDate` does not accept
- `WS####` job orders alongside `J.O ###`

Each gets a decision from you, recorded. **No row is dropped silently.**

**Phase 3b — item name resolution.** Its own step because it is the one that
can lose data (§1.2). Every distinct `itemName` in the ledger is listed with its
row count and net balance impact, matched against the items sheet, and the
unmatched ones come to you as a decision list — match, create-retired, or
exclude. The resolution map is stored, so a re-run is deterministic and the
decisions are not made twice.

Until the Item Master is agreed, this phase runs in **report mode only**: it
produces the list, it writes no items.

**Phase 4 — reconciliation.** The gate, and it is arithmetic rather than
judgement:

1. Row counts per tab vs per table
2. **Every balance, item by item and place by place, Sheet vs `wh_balances`.**
   Zero differences, or the cutover does not happen
3. Serial continuity — no gaps, no duplicates, next values correct
4. Every open job order's expected/received figures match
5. Every QC batch's derived status matches

**Phase 5 — cutover.** Given the Apps Script also writes, a clean window is
needed:

1. Announce a freeze; Apps Script set to read-only (`MODE`/role gate)
2. Final incremental extract — only rows added since the full run
3. Reconciliation re-run, must pass clean
4. Deploy the Postgres-backed module
5. Smoke test the nine core flows against production data
6. Apps Script deployment removed, service account's sheet access revoked

An hour or two on a weekend morning. **Read-only is the key**: the warehouse can
still look things up during the window.

**Rollback.** Until step 6 the old code still works, because nothing has been
removed from the Sheet. Roll back = redeploy the previous build. After step 6 the
Sheet is a frozen snapshot and rollback means restoring it and re-enabling the
Apps Script — possible, but it is the point of no return and should be treated
as one.

**Phase 6 — cleanup.** A later release drops `wh_sheet_events`, `wh_cache` and
the Sheets code. Deliberately not in the cutover release, so rolling back does
not need a down-migration.

---

## 6a. The Test Sheet and the Real Sheet

Everything inspected so far — twenty tabs, column maps, status vocabularies,
business rules, the ledger's shape — comes from the **Test copy**. That is the
right source for all of it: the structure, the columns and the workflows are
the same as production, and they are what the schema is designed against.

**The data is not.** Any count, balance or reconciliation figure derived from
the Test Sheet is a property of test data and is explicitly **not**:

- a production record count
- a migration target
- an expected balance
- a sizing input
- a reconciliation baseline

Where earlier revisions of this document cited a ledger size, read it as *"the
ledger is large enough that summing it per request will not scale"* — which is
the only conclusion that was ever drawn from it, and which holds at any realistic
size.

**What this requires of the tooling**, written as a rule because it is easy to
violate without noticing:

1. The extractor reads **whatever the tab contains**. No row-count assumption,
   no expected-shape check beyond the header assertion that already exists, no
   fixed batch count, no `LIMIT`.
2. Reconciliation figures are **computed from the source being migrated**, both
   sides from the same Sheet. There is no hard-coded expected total anywhere.
3. The transform handles value ranges it has not seen: dates in formats the Test
   Sheet lacks, statuses it lacks, items it lacks. Unknown values are **reported
   for a decision**, never coerced and never dropped.
4. Nothing is tuned to Test Sheet volumes. If the real ledger is ten times
   larger, the extractor streams and batches rather than needing a rewrite.
5. **All available history is migrated.** Every transaction row, not current
   balances and not an opening-balance shortcut. The whole point of keeping the
   ledger is that the history is the asset.

### 6a.1 Isolation — everything before step 16 is a rehearsal

The distinction that must not blur: **steps 1–9 and 14 exercise the tooling;
step 16 performs the migration.** Everything before step 16 is development work
against test data and is isolated by construction.

| | Before step 16 (rehearsal) | Step 16 onward (production) |
|---|---|---|
| Source | Test Sheet | Real Sheet |
| Target | development database only | production |
| Domain tables | populated with test data, truncated freely | populated once, kept |
| Item-name decisions | **experimental**, in `wh_item_name_map_dev` | final, in `wh_item_name_map` |
| Reconciliation output | proves the *queries* work | proves the *data* is right |
| Counts and balances | mean nothing outside the rehearsal | the migration baseline |

Three rules that make the isolation real rather than a convention:

1. **The extractor and transform refuse to run against a production database
   unless invoked with an explicit production flag**, which is only set at step
   16. Default is development. Getting this backwards should be impossible by
   accident, not merely discouraged.
2. **Test-derived item-name decisions live in a separate table and are never
   promoted.** When the Real Sheet arrives the report is generated fresh and
   every decision is taken again against real names. A rehearsal decision is
   evidence that the workflow works, not an answer about production data — the
   names themselves will differ.
3. **No reconciliation figure from a rehearsal is ever quoted as a target.**
   Rehearsals prove the suite catches injected faults; they say nothing about
   how much drift the real ledger holds.

What the rehearsals *are* for, and it is a lot: the transform meets unexpected
statuses, malformed dates, orphan references and duplicate keys early and gets
its reporting right; the reconciliation suite is proven to catch faults
deliberately injected into test data; and the cutover is practised end to end
before it is performed once.

**The Real Sheet is requested at the backfill stage and not before.** At that
point production extraction, full historical import, reconciliation and
validation run against it, and the migration's expected counts and balances are
derived from it. Until then the Test Sheet remains the design input and nothing
touches production.

---

## 6b. Where the Item Master belongs

You asked me to inspect Core and recommend. I did, and the answer is clearer
than I expected because the codebase has an architectural rule it has actually
held.

### What exists

**Core holds no domain entities.** `core_users`, `core_roles`,
`core_permissions`, `core_role_permissions`, `core_user_roles`,
`core_departments`, `core_department_managers`, `core_settings`,
`core_audit_logs`, `core_notifications`, `core_refresh_tokens`,
`core_signup_requests`, `core_job_locks`. Identity, permission, organisation,
platform. Not one business object.

**There is no product or item master anywhere.** `sd_products` is a *mirror* —
`shopify_gid UNIQUE`, title, handle, status, vendor, inventory count. No SKU
column. No variants table at all. And Shopify SKUs live on variants, so the
SKUs you have are not modelled in this database in any form today.

`sd_order_line_items` stores `sku`, `product_gid` and `variant_gid` as **plain
text with no foreign keys**. Even inside the Shopify module, a line item does
not reference a product row.

The sales mirror is also explicitly disposable — the design document calls it
derived data that can be rebuilt by bulk backfill. **A master cannot live in a
table that is designed to be dropped and refilled.**

### The rule that decides it

I checked every foreign key in all 51 migrations:

> **Zero cross-module foreign keys.** Every module references its own prefix or
> `core_`, and nothing else.

That is the removability contract from the Module 1 design, and it has held
across seven modules. If Warehouse owns `wh_items` and the SKU work later needs
to reference it, that FK would be the first breach — and the breach would be
permanent, because you cannot remove Warehouse once Shopify points into it.

### Recommendation

**A new foundational catalogue domain, promoted to the same tier as `core_`.**

```
cat_items      (id uuid PK, …)      -- schema pending your files
cat_materials  (id uuid PK, …)      -- schema pending your files
```

Referenced by `wh_movements.item_id`, by QC lines, by costing, and later by
whatever the SKU work needs. Referencing it is then not a cross-module FK, for
the same reason referencing `core_users` is not: it is a tier everything may
depend on, by design, declared as such rather than arrived at by accident.

Why not the three alternatives:

- **`core_items`.** Core is platform, not domain. An item is a business object
  with a lifecycle, materials, costs and SKU rules. Putting it in core either
  corrupts what core means or puts domain logic in the platform layer.
- **Sales owns it.** `sd_products` is a rebuildable mirror and has no SKU or
  variant model. Warehouse would depend on a table that sync can truncate.
- **Warehouse owns it.** Works today, breaks the removability rule the moment
  anything else needs an item — which you have already said it will.

**What this does not decide.** The columns, the SKU rules, the material
relationship, the creation workflow — all of those wait for your files. The
recommendation is about *tier and ownership*, which is the part that is
expensive to change later and cheap to decide now.

**What I need when we get there** — and I will ask again at the time rather
than assume:

1. The Items file with real items and their current Shopify SKUs
2. The Create New Items business logic
3. The SKU generation rules and structure
4. The Materials logic — when an item needs one, the item↔material relationship,
   and how material identifiers are generated

Until then no table named `cat_items` or `wh_items` is created, and no column
is designed around the old coding scheme.

---

## 6c. The legacy item-name resolution report

Report-only. It creates nothing, matches nothing, and writes no domain rows.

### What it can produce now, with no files from you

Everything here comes from the ledger alone:

| Column | Source |
|---|---|
| `item_name` | the exact original string, unmodified |
| `rows` | count of ledger rows carrying it |
| `qty_in`, `qty_out`, `net` | summed over those rows |
| `places` | every warehouse/location pair it appears in, with per-place net |
| `first_seen`, `last_seen` | earliest and latest movement date |
| `kinds` | which movement kinds used it |
| `variants_normalised` | other names that differ only by case, spacing or punctuation |
| `in_items_sheet` | whether the exact string is in the current items tab |

`variants_normalised` is the one that will earn its place. If `Moon Dust Scarf`
and `Moon Dust  Scarf` are both in the ledger, that is almost certainly one item
and two strings, and it shows up without needing to know anything about SKUs.

### What needs your Items file

**Candidate matching.** A name that is not in the items sheet might correspond
to a real item under a different description. I will not guess at that. Once I
have the real file, the report gains a `candidates` column — ranked, with the
reason for each — and every candidate stays a *suggestion* until you decide.

I would rather ship the report without candidates than ship it with invented
ones.

### Determinism

The output is a decision file keyed by the exact original string:

```
wh_item_name_map (legacy_name text PRIMARY KEY,
                  decision text,        -- MATCH | CREATE_RETIRED | EXCLUDE
                  item_id uuid NULL,
                  decided_by, decided_at, note)
```

A re-run reads this table first. A name already decided keeps its decision; only
new names appear in the report. So repeated backfills are deterministic, and no
decision is ever made twice or silently revisited.

Rows whose decision is `EXCLUDE` are still imported into a quarantine table with
their full original content — excluded from balances, not destroyed.

---

## 7. Open questions

Answer these in any order — I will ask follow-ups one at a time rather than all
at once.

1. ~~**History depth.**~~ **Settled:** all available history from the Real
   Sheet, every transaction row — not current balances, not an opening-balance
   shortcut (§6a).

2. **Do you accept the catalogue tier (§6b)?** This is the only Item Master
   decision I am asking for now. Everything else about items waits for your
   files.

3. **Who else reads these tabs** — now a pre-cutover work item rather than a
   question, since it cannot be answered from code alone. Scope is Warehouse
   consumers only; independent Finance sheets are out of scope unless an actual
   reference proves otherwise. The sweep:

   - **In the spreadsheet itself:** every `IMPORTRANGE`, `QUERY`, `=Sheet!`
     cross-tab formula and named range pointing at a Warehouse tab. Findable by
     exporting formulas rather than values.
   - **Inbound:** other Worood sheets whose `IMPORTRANGE` cites this
     spreadsheet's id. Only findable by asking — Google does not expose the
     reverse index.
   - **Apps Script:** triggers, library references, and any other project bound
     to this spreadsheet.
   - **BI:** Looker Studio or similar connected to these tabs.
   - **Service accounts:** who else has the spreadsheet shared with them, and
     with what access. The sharing dialog answers this directly and is the
     fastest single check.
   - **Published links:** File → Share → Publish to web.

   Everything found gets a disposition before cutover: migrated to a Postgres
   view or report, replaced, or accepted as breaking with its owner told.

4. **Phasing, given §1.3.** Three options now that the dependency split is
   known:

   **(a) One cutover, after the Item Master.** Everything moves together.
   Simplest to reason about, and the Sheet stays alive until SKU work is done.

   **(b) Independent groups first.** Rolls, stages, documents, approvals and
   patches move to Postgres now; inventory follows. The catch is real: receiving
   a patch writes both a batch row *and* five movements, so for a period that
   one operation spans two stores and cannot be one transaction. I would rather
   not — it reintroduces exactly the split-brain we are removing.

   **(c) Schema and backfill now, cutover after.** Design and migrate
   everything, run the reconciliation repeatedly against the live Sheet, and
   cut over once when the Item Master lands. No split-brain, no idle waiting,
   and the reconciliation gets rehearsed many times instead of once.

   **I recommend (c).** It is the only one that neither blocks the work nor
   splits a transaction across two databases.

---

## 8. What I am not proposing

For the record, so these are decisions rather than omissions:

- **No event sourcing beyond the ledger.** Rolls and job orders are mutable rows
  with an audit trail, not event streams.
- **No CQRS, no separate read models** beyond `wh_balances` and two views.
- **No external webhooks.** Nothing outside HUB needs to know.
- **No BullMQ.** The repo chose Postgres queues deliberately and that reasoning
  still holds.
- **No business-logic changes.** Every rule, status, permission, validation and
  message carries over. Where the schema enforces something the code enforced,
  the code check stays too — the constraint is a backstop, not a replacement,
  because a constraint violation is a worse error message than a written one.