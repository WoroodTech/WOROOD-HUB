# The twelve declared read differences

> **RESOLVED 2026-12-06. Eleven of the twelve are closed.**
>
> The decision was to **preserve, not accept**. Every recommendation below
> that proposed dropping a field, emptying a list or deleting an endpoint was
> declined: the instruction is that the existing response contracts hold and
> that nothing a person typed is discarded on the way across.
>
> What made that possible is that the information was never missing — it was
> staged and had nowhere to go. Migration `0071` gave it somewhere:
>
> | | was | now |
> |---|---|---|
> | `items().color` | always `''` | `cat_items.sheet_color` — **187 of 207** items |
> | `items().kind` | the category name | `cat_items.sheet_kind` — the sheet's word |
> | `items().group` | `Square Silk Scarf Silk` | `cat_items.sheet_group`, stored verbatim |
> | `items().code` | **7 of 207** | **187 of 207**, from the Items tab |
> | `codingTables()` | refused | `cat_coding_keys` — 158 colours, 13 kinds, 12 materials |
> | zero-quantity rows | refused by CHECK | imported; **164 rows** recovered, 121 `Cancelled` |
>
> `GET /warehouse/coding` still works. The create-item colour dropdown is not
> empty. `items.service.options()` and `preview()` now return **identical
> JSON** from either reader, proven by running the real service against both
> in `test/warehouse-create-item-contract.test.ts`.
>
> **The one that remains is #8**, the date representation, and it is kept
> deliberately rather than left undone — see the note on it below. The
> original cell is preserved in `wh_movements.source_date_raw`, the reader
> returns it whenever the parse produced nothing, and comparison mode
> classifies the field by calendar day, so a genuinely wrong date is a
> MISMATCH rather than an exemption.
>
> Two colours on the real Keys tab carry two different codes each — `Emerald
> Queen` (34 and 41) and `Moon Dust` (36 and 39). The Sheets reader resolves
> that silently, last-row-wins. PostgreSQL now does the same, and the
> importer prints both collisions so somebody can go and look.
>
> The rest of this document is the analysis as it stood before the decision.
> It is kept because the reasoning is still the reasoning, and because the
> recommendations it makes are the ones that were turned down — which is
> worth being able to read.

---


Every clause in `warehouse-reader-contract.test.ts` that one implementation
satisfies and the other does not. **Twelve clauses, seven causes.** The suite
fails if a declared difference quietly starts passing, so this list cannot go
stale without somebody noticing.

The default classification is `MISMATCH` — *nobody has explained this*. A
difference only appears below because a reason was written down, and every
one still carries both values in the comparison log so the classification can
be checked rather than trusted.

**None of these is a data fault.** Every one is a modelling decision taken
deliberately, and the column that matters is the last one.

---

## 1. `items().sku` — the Sheet has none ⟶ **no action**

| | |
|---|---|
| **Method** | `items()` |
| **Sheets** | `''`. The Items tab has no SKU column and never had one. |
| **PostgreSQL** | `cat_items.sku` — `WGS-100053`, `WLPOS-210022`, exactly as stored. |
| **Intentional** | Yes. Decided 2026-12-03. |
| **Needs** | **No action.** It resolves itself when reads switch. |

Consumers read `sku \|\| code` for this one transition release. Filling the
Sheets `sku` with the retired item code would be the exact substitution the
transition exists to stop.

**Recommendation: leave it.** The alias comes out in the cleanup release once
no consumer reads `code`.

---

## 2. `items().code` — retired by design ⟶ **no action**

| | |
|---|---|
| **Sheets** | the nine-digit computed Item Code, `100200300`. |
| **PostgreSQL** | `cat_items.legacy_item_code` — populated for **7 of 207** live items. |
| **Intentional** | Yes. |
| **Needs** | **No action** for the read path. |

The thin coverage is not a gap in a field anybody will key on; it is a field
being retired. It stays populated only so a label printed last year resolves.

**Recommendation: leave it.** If you want old labels to resolve for more than
7 items, importing the Items tab's code column is a backfill task — worth
doing, not blocking.

---

## 3. `items().color` — not modelled ⟶ **needs a decision**

| | |
|---|---|
| **Sheets** | `Dusty Blush` — a typed column on the Items tab. |
| **PostgreSQL** | `''`. `cat_items` has no colour column. |
| **Intentional** | Yes — the catalogue tier models Material + Category, not colour. |
| **Needs** | **A decision, then possibly a small code change.** |

**What breaks:** `items.service.options()` builds the create-item colour
dropdown from `i.color`. After cutover that list is empty.

It matters less than it sounds, because the create form is changing anyway —
it asks for Material + Category now, not colour/kind/material. The colour
dropdown has no place on the new form.

**Recommendation: accept the difference and drop the colour dropdown** when
the create form moves to the allocator (step 2f's remaining work). No schema
change. If you want colour kept as an item attribute for reporting, say so
and it is one nullable column — but nothing currently reads it except that
dropdown.

---

## 4. `items().kind` — the category, not the sheet's word ⟶ **needs a decision**

| | |
|---|---|
| **Sheets** | `Square` — one word from the Products Kind column. |
| **PostgreSQL** | `Square Silk Scarf` — the **category** name. |
| **Intentional** | Yes. Related, not equal. |
| **Needs** | **A decision about what the screen shows.** |

The category is the richer and more accurate description; the sheet's kind is
a fragment of it. Nothing computes with either — both are display.

**Recommendation: accept it.** The category name is better. The only visible
change is that the item card and the labels read `Square Silk Scarf` where
they read `Square`, which is an improvement rather than a regression.

---

## 5. `items().group` — composed from the category ⟶ **follows 4**

| | |
|---|---|
| **Sheets** | `Square Silk` — kind + space + material. |
| **PostgreSQL** | `Square Silk Scarf Silk` — the same rule over the category name. |
| **Intentional** | Yes, but the result reads badly. |
| **Needs** | **A small code change**, decided with 4. |

Applying the sheet's formula to a category that already contains the material
repeats it.

**Recommendation: when 4 is accepted, make `group` the category name alone**
(`Square Silk Scarf`) rather than category + material. One line in
`warehouse-pg.reader.ts`. I have not changed it, because it only makes sense
once 4 is settled.

---

## 6. `codingTables()` — refuses ⟶ **needs a decision**

Six clauses, one cause. `codingTables()` throws `WarehouseReadNotModelled`
rather than answering.

| | |
|---|---|
| **Sheets** | three maps, name → three-digit code, from the `Keys` tab. |
| **PostgreSQL** | refuses. The catalogue holds Material codes (1–9) and Category codes (three digits) and **no colour codes at all**. |
| **Intentional** | Yes. Returning `colors: {}` would tell the create-item screen every colour is new. |
| **Needs** | **A decision**, settled with 3 and 4. |

**What it is for:** the create-item screen predicts the nine-digit code
before the button is pressed. That whole mechanism is being retired — the
SKU comes from the allocator and `preview()` already returns `sku` and
`blocked` instead.

**Recommendation: delete the endpoint** (`GET /warehouse/coding`) in the
item-creation cutover release, along with the colour dropdown. Until then the
refusal is correct: it is better than an answer the screen would act on.

---

## 7. `movements()` — rows that move nothing ⟶ **needs a data decision**

| | |
|---|---|
| **Sheets** | returns a `Cancelled` row with `stockIn = 0, stockOut = 0`. |
| **PostgreSQL** | has no such row. `wh_movements` refuses `qty_in = 0 AND qty_out = 0` by CHECK, and the backfill skips them as `NO_QUANTITY`. |
| **Intentional** | Yes — *"a movement that moves nothing is not a movement."* |
| **Needs** | **A data decision: do these rows have to be visible?** |

**No balance effect, ever** — they move nothing by definition. What is lost
is the *record* that an order was raised and cancelled, in the movement
history an item's card shows.

The write path already answers this: a `Cancelled` posting is recorded as a
`wh_operations` row with its lines, so nothing new is lost going forward. The
question is only about **history**.

Five `Cancelled` rows carried a real quantity and imported normally. The
zero-quantity ones are the ones affected.

**Recommendation: accept it, and add the count to the Pre-Backfill Report.**
If the number is small, nothing is worth doing. If it is large and the
history matters, the backfill can write them to `wh_operations` the same way
the write path does — but that is a backfill change, not a reader change, and
the number should decide it.

---

## 8. `movements().date` — a date, not a cell ⟶ **no action**

| | |
|---|---|
| **Sheets** | the raw cell: a serial number for a real date, a string for a hand-typed one. |
| **PostgreSQL** | a `date`. |
| **Intentional** | Yes. |
| **Needs** | **No action** — but it is the one comparison mode must classify, not count. |

Every movement differs on this field. Unclassified it would be forty thousand
mismatches hiding everything else; classified it is one line.

**Recommendation: leave it.** The frontend already renders whatever it gets.
Worth one check during comparison: that the **day** agrees, which is the only
part that means anything. Said plainly: the classifier currently accepts any
difference on this field, so a genuinely wrong date would be absorbed. If
that matters to you, I can make the rule "same calendar day, any
representation" instead of "this field is exempt" — a tighter rule and a
better one.

---

## Summary

| # | cause | intentional | needs |
|---|---|---|---|
| 1 | `items().sku` — Sheet has none | yes | nothing; resolves at cutover |
| 2 | `items().code` — retired | yes | nothing; backfill could widen it |
| 3 | `items().color` — not modelled | yes | **decision**: drop the dropdown, or add a column |
| 4 | `items().kind` — the category | yes | **decision**: accept the better name |
| 5 | `items().group` — repeats the material | side effect | **code change** once 4 is settled |
| 6 | `codingTables()` refuses | yes | **decision**: delete the endpoint at cutover |
| 7 | zero-quantity `Cancelled` rows absent | yes | **data decision**, informed by the count |
| 8 | `movements().date` type | yes | nothing; optionally a tighter rule |

**Four need a decision from you (3, 4, 6, 7); one is a code change that
follows (5); three need nothing.**

None blocks comparison mode from running. Three of the four — colour, kind,
coding tables — are the same question in different clothes: *what does the
Items screen look like once the catalogue tier replaces the sheet's three
typed columns?*
