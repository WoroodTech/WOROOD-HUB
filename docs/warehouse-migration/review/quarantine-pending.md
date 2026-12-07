# Quarantine — what is pending, and why

> **This is the TEST SHEET review, and it is not the production migration.**
> It is kept as the record of how the dispositions were worked out, on the
> workbook the tooling was built against. The row numbers here — `Creating
> New Item` row 3479, for one — do not exist in the Real workbook, whose
> `Creating New Item` tab has 343 rows.
>
> **The production decisions are in
> [`quarantine-decisions.real-workbook.json`](quarantine-decisions.real-workbook.json)**,
> and all 862 of the Real workbook's quarantined rows are decided with none
> outstanding. The "7 pending review" below is about this document's
> workbook, not that one, and nothing in the production backfill waits on it.

Generated from the rows themselves. **Nothing here has been applied**,
and no quarantined row has been modified or deleted.

**24 proposed** (in `quarantine-decisions.proposed.json`), **7 pending review**.

## Pending

### `Creating New Item` row 3479 — `NO_PROBE_VALUE`

Row 3479 is MIS-KEYED PRODUCT DATA, not an abandoned request. Read by named column, the values sit one column right of where they belong: Color is blank, Products Kind holds "Dusty blush", Material holds "Printed", Color Coding holds "Bamboo". It describes a real item, "Dusty blush Printed Bamboo". Whether that item already exists in the catalogue under another spelling has to be checked before it is discarded.

```
col 2 = "Dusty blush"
col 3 = "Printed"
col 4 = "Bamboo"
col 15 = "false"
```

### `Rolls Register` row 427 — `DUPLICATE_KEY`

R000197 — the only row of the 31 with a non-zero quantity (76 m, 67.6 remaining, In stock). Discarding it loses physical stock from the register; excluding it is right only if it is a mis-keyed duplicate of R000196.

```
col 0 = "R000197"
col 1 = "88AD10"
col 2 = "Vanilla Innercap Bamboo Roll"
col 3 = "76"
col 4 = "67.6"
col 5 = "2026-09-10"
col 6 = "Moataz"
col 7 = "In stock"
col 13 = "97"
col 14 = "Imported · in the warehouse at go-live"
```

### `Scarves Inventory` row 34236 — `NO_PROBE_VALUE`

Tr. Kind = Transfer and Data Entry By = Moataz, nothing else: no date, no item, no place, no quantity. Held with the three patch-526 rows it sits among, pending the same investigation.

```
col 7 = "false"
col 12 = "Transfer"
col 13 = "0"
col 14 = "Moataz"
col 15 = "#N/A (Did not find value '' in VLOOKUP evaluation.)"
col 17 = "0"
col 18 = "0"
col 19 = "12"
col 20 = "52"
```

### `Scarves Inventory` row 34248 — `NO_ITEM_NAME`

Carries Warehouse = WH-08, Tr. Kind = Transfer and a person, unlike the 24 trailing rows. An abandoned transfer with a real date. Needs somebody who was there.

```
col 0 = "02 Nov 2026"
col 7 = "false"
col 10 = "WH-08"
col 12 = "Transfer"
col 13 = "0"
col 14 = "Moataz"
col 15 = "#N/A (Did not find value '' in VLOOKUP evaluation.)"
col 17 = "0"
col 18 = "0"
col 19 = "11"
col 20 = "45"
```

### `Scarves Inventory` row 34339 — `NO_PROBE_VALUE`

Patch Nu. = 526, Tr. Kind = Transfer, no date, no item, no place, no quantity. One of three rows carrying the same patch number. Held until the relationship to patch 526 is investigated -- three transfer lines begun for one patch may correspond to a transfer recorded elsewhere.

```
col 6 = "526"
col 7 = "false"
col 12 = "Transfer"
col 13 = "0"
col 15 = "#N/A (Did not find value '' in VLOOKUP evaluation.)"
col 17 = "0"
col 18 = "0"
col 19 = "12"
col 20 = "52"
```

### `Scarves Inventory` row 34348 — `NO_PROBE_VALUE`

Patch Nu. = 526, Tr. Kind = Transfer, no date, no item, no place, no quantity. One of three rows carrying the same patch number. Held until the relationship to patch 526 is investigated -- three transfer lines begun for one patch may correspond to a transfer recorded elsewhere.

```
col 6 = "526"
col 7 = "false"
col 12 = "Transfer"
col 13 = "0"
col 15 = "#N/A (Did not find value '' in VLOOKUP evaluation.)"
col 17 = "0"
col 18 = "0"
col 19 = "12"
col 20 = "52"
```

### `Scarves Inventory` row 34354 — `NO_PROBE_VALUE`

Patch Nu. = 526, Tr. Kind = Transfer, no date, no item, no place, no quantity. One of three rows carrying the same patch number. Held until the relationship to patch 526 is investigated -- three transfer lines begun for one patch may correspond to a transfer recorded elsewhere.

```
col 6 = "526"
col 7 = "false"
col 12 = "Transfer"
col 13 = "0"
col 15 = "#N/A (Did not find value '' in VLOOKUP evaluation.)"
col 17 = "0"
col 18 = "0"
col 19 = "12"
col 20 = "52"
```
