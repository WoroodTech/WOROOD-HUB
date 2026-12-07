# The seven quarantined rows — for your decision

**Nothing here has been applied.** All 31 quarantined rows are intact with
every cell as it was read. 24 have a proposed disposition in
`quarantine-decisions.proposed.json`; these 7 are the ones held back.

Three of them were held pending an investigation that has now been done, and
the evidence settles them. The other four still need somebody who was there.

---

## 1. `Scarves Inventory` rows 34236, 34339, 34348, 34354 — `NO_PROBE_VALUE`

### What the rows hold

| row | typed cells | computed cells |
|---|---|---|
| 34236 | `Tr. Kind = Transfer`, `Data Entry By = Moataz` | `Balance 0`, `Group #N/A`, `TOTAL IN/OUT 0`, `Month 12`, `Week 52` |
| 34339 | `Patch Nu. = 526`, `Tr. Kind = Transfer` | same |
| 34348 | `Patch Nu. = 526`, `Tr. Kind = Transfer` | same |
| 34354 | `Patch Nu. = 526`, `Tr. Kind = Transfer` | same |

No date, no item, no place, no quantity. `Month = 12` / `Week = 52` are what
those formulas return for a **blank** date, not December.

### The investigation: patch 526 is complete

**26 rows carry `Patch Nu. = 526`, and all 26 imported successfully.** They
are a single transfer on **02 Nov 2026** moving eight Silk items out of WH-02
into WH-05 and partly back again:

```
34331–34338   WH-02 out   Rouge Nuit, Moonlit Isles, Divine Noire,
                          Lumen Passage, Jour Dore, Nile Cascade,
                          Rosee Pastel, Elysian        (2+5+2+3+2+5+2+2 = 23)
34340–34347   WH-05 in    the same eight, the same quantities
34349–34353   WH-05 out   five of them, partial
34355–34359   WH-02 in    the same five
```

Out of WH-02 and into WH-05 balance exactly. The three quarantined rows that
carry `526` sit **interleaved** in that block — 34339 between 34338 and
34340, 34348 between 34347 and 34349, 34354 between 34353 and 34355 — at
precisely the points where one leg of the transfer ends and the next begins.

They are **blank separator lines inside a completed block**. Nothing is
missing from patch 526: every item that left WH-02 arrived in WH-05, and the
ledger already holds all 26 movements.

Row 34236 carries no patch at all and sits well above the block; it is a
transfer line somebody began and left.

### Dispositions and consequences

| | |
|---|---|
| `DISCARD_SHEET_ARTEFACT` | Nothing imported. The cells stay in quarantine as evidence. **No balance effect** — all four have zero quantity and no item. |
| `EXCLUDE` | The same effect, with a different reason on the record: "a real row, deliberately not stock". |
| `DEFER` | The gate stays red. |

### Recommendation

**`DISCARD_SHEET_ARTEFACT` for all four.** Patch 526 is accounted for in
full; these rows hold no item, no quantity and no place, and discarding them
changes no balance. The rationale to record: *"blank separator lines inside a
completed transfer block — patch 526's 26 movements are all imported and
balance exactly."*

---

## 2. `Scarves Inventory` row 34248 — `NO_ITEM_NAME`

```
Date          02 Nov 2026
Warehouse     WH-08
Tr. Kind      Transfer
Data Entry By Moataz
Balance 0 · Group #N/A · TOTAL IN/OUT 0 · Month 11 · Week 45
```

Unlike the 24 trailing rows, it has a **real date**, a place and a person —
and WH-08 is a retired warehouse, so whatever this was, it was moving stock
out of somewhere no longer counted.

### What evidence is missing

What was being moved, and whether it happened. Nothing else in the staged
data carries this combination, and the row names no item to search on.

### Dispositions and consequences

| | |
|---|---|
| `DISCARD_SHEET_ARTEFACT` | Treats it as a formula artefact. **It is not one** — it has typed values in three columns. |
| `EXCLUDE` | "A real row, deliberately not stock." Honest: it records that a transfer was started and not completed. |
| `IMPORT_AS` | Needs the item and the quantity, which nobody has. |
| `DEFER` | Keeps the gate red until somebody remembers. |

**No balance effect whichever is chosen** — the quantity is zero.

### Recommendation

**`EXCLUDE`**, with the rationale *"an abandoned transfer line out of the
retired WH-08; dated and attributed, but naming nothing moved."* It is not a
spreadsheet artefact and should not be filed as one.

If Moataz can be asked about 2 November, `DEFER` until then costs nothing but
the gate.

---

## 3. `Creating New Item` row 3479 — `NO_PROBE_VALUE`

```
Color            (blank)      ← the probe column, which is why it quarantined
Products Kind    Dusty blush
Material         Printed
Color Coding     Bamboo
```

The values sit **one column to the right** of where they belong. Compare a
good row: `Nude beige · Plain · Cotton · 03 · AC · 01`. Read as intended it
describes a colour **Dusty blush**, a kind **Printed**, a material
**Bamboo** — a new-item request for *"Dusty blush Printed Bamboo"*.

### The investigation: that item does not exist

| | |
|---|---|
| Items matching "dusty" or "blush" | **4** — `Dusty Blush Modal Scarf` (`WGS-110007`), `Dusty blush Cotton modal- THE LUCKY FIND` (merged into it), `Rosalie Blush Modal Scarf`, `Rosalie Blush Modal` (merged) |
| Items matching "printed bamboo" | **0** |

So the only Dusty Blush item in the catalogue is a **Modal** scarf. Nothing
in Bamboo, printed or otherwise, carries that colour. The request was never
fulfilled.

### Dispositions and consequences

| | |
|---|---|
| `DISCARD_SHEET_ARTEFACT` | Wrong word for it: the row is mis-keyed data, not a formula fill. |
| `EXCLUDE` | "A real row, deliberately not stock." A new-item request is not stock and never was — correct whatever is decided about the item itself. |
| `IMPORT_AS` | Would create `Dusty blush Printed Bamboo` in the catalogue. **This is an item-creation decision, not a quarantine one**, and it belongs in the SKU allocator with a Material + Category chosen deliberately. |
| `DEFER` | Reasonable if you want to decide whether the item should exist. |

**No ledger effect whichever is chosen** — the Creating New Item tab is a
request queue, not the ledger.

### Recommendation

**`EXCLUDE`**, rationale *"a mis-keyed new-item request, one column out; it
is a request and not stock."*

Separately, and not as a quarantine disposition: **decide whether
`Dusty blush Printed Bamboo` should exist as an item.** If it should, create
it through the allocator so it gets a proper `WLS-` SKU. If somebody typed
the row and then entered the item correctly elsewhere, the catalogue says
they did not.

---

## 4. `Rolls Register` row 427 — `DUPLICATE_KEY`

### The two rows, side by side

| | `R000196` (row 426) | `R000197` (row 427) |
|---|---|---|
| Roll code | `88AD10` | `88AD10` |
| Name | Vanilla Innercap Bamboo Roll | Vanilla Innercap Bamboo Roll |
| **CTN** | **`76`** | **`76`** |
| Metres remaining | `67.8` | **`67.6`** |
| Received | 2026-09-10 | 2026-09-10 |
| Status | In stock | In stock |
| Note | *Imported · in the warehouse at go-live* | *Imported · in the warehouse at go-live* |

`R000196` imported into `wh_rolls`; `R000197` quarantined.

### What the evidence shows

**The CTN is the same.** A carton number identifies the physical carton the
fabric arrived in, and the receiving path refuses *"the same carton of the
same fabric"* for exactly this reason. Two physical rolls would have two
CTNs.

Same fabric, same carton, same day, same note — differing only by **0.2 m**
of remaining length. That is the signature of the same roll measured twice,
not of a second roll.

### Dispositions and consequences

| | |
|---|---|
| `EXCLUDE` | `R000197` is not a separate roll. The register keeps `R000196` at 67.8 m. **If wrong, 67.6 m of fabric disappears from the register** and will be found physically with no row to match. |
| `IMPORT_AS` with a fresh roll number | Keeps both. **If wrong, the register claims 135.4 m of a fabric where 67.8 m exists**, and every yield figure built on it is overstated. |
| `DEFER` | Costs nothing but the gate, and somebody can walk to the shelf. |

### Recommendation

**`EXCLUDE`**, rationale *"the same carton (`76`) of the same fabric on the
same day, differing only by 0.2 m — a re-measurement of `R000196`, not a
second roll."*

**But this is the one of the seven worth physically checking.** It is the
only row of the 31 with a non-zero quantity, and both failure modes are real.
One look at the shelf — one carton `88AD10 / 76` or two — settles it beyond
argument. If you would rather hold it until somebody looks, `DEFER`.

---

## Applying them

Nothing above is applied. When you have decided:

```
npx tsx src/modules/warehouse/migration/quarantine-decisions.ts \
  --apply=docs/warehouse-migration/review/quarantine-decisions.proposed.json \
  --decided-by="Your Name"
```

Add the seven to that file first, or apply them in a second file. The
rationale and the decider are both required and both go on the record.
Applying a disposition never modifies or deletes a quarantine row.
