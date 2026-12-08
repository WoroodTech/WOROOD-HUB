# What makes two ledger rows the same movement

*Written for: whoever runs or reviews the warehouse import.*

This document exists because the import got this wrong, in a way that lost
data and said nothing. It is worth reading before running `backfill-ledger.ts`
against anything that matters.

## The failure

Every movement used to be identified by where it sat: a unique index over
`(source_spreadsheet_id, source_tab, source_row)`. Re-running the import
skipped any row whose number was already present, which made re-runs safe —
as long as row numbers meant something.

They do not. A Google Sheet is not a table. Delete one line near the top of
`Scarves Inventory` and every line below it moves up by one. Row 41,003 now
holds what row 41,004 held yesterday. Asked whether row 41,003 had been
imported, the index said yes. The movement that had moved into that position
was **never written** — no error, no count, nothing in the report.

Comparing the two December extracts of the Real workbook measured it:

| | rows |
|---|---|
| at a row number they did not have before | 529 |
| same number, same content | 3,485 |
| **same number, different content** | **995** |
| …of which a movement was already posted under that number | **902** |

902 genuine movements would have been silently dropped.

## The fix

Identity is now the **content** of the row, computed by
`wh_scarves_content_key(cells)` — one SQL function, defined in migration
`0083_movement_content_identity.sql`, called by the migration that backfilled
the existing movements and by the importer that writes new ones. There is
deliberately no TypeScript twin: a second implementation of a fingerprint is
a second answer to "is this the same row", and the two would disagree on
exactly the rows that matter.

The row number survives as `source_row` and is still indexed, but the index
is no longer unique. It is a locator — where to look in the sheet — and
nothing more.

## Which columns are in the fingerprint

Twelve columns, all of them typed by a person. Column letters are the
workbook's; indexes are 0-based, as the staged `cells` array holds them.

| idx | column | why it identifies the row |
|-----|--------|---------------------------|
| 0 | `Date` | **as typed**, not as parsed — two extracts of an untouched row hold the same characters |
| 1 | `Item Name` | what moved |
| 3 | `National Order #` | which order |
| 5 | `Global Order #` | which global order |
| 6 | `Patch Nu.` | which batch sheet |
| 8 | `Stock In` | how much, in |
| 9 | `Stock Out` | how much, out |
| 10 | `Warehouse` | where |
| 11 | `Location` | where, precisely |
| 12 | `Tr. Kind` | what kind of movement |
| 14 | `Data Entry By` | who typed it |
| 16 | `NOTES` | what they said about it |

Each value is `btrim`med and joined with `U&'\0001'`, a character no
spreadsheet cell can contain — so two different rows cannot fingerprint the
same by joining differently.

The date is kept **as the sheet wrote it** rather than parsed. Parsing would
make `12/3/2026` and `03/12/2026` identical, and an edit that changed one
into the other would then be invisible.

## Which columns are deliberately excluded, and why

These five are not in the fingerprint. All five are **computed by the sheet**,
which means they change under rows nobody has touched — and a fingerprint
that includes a value the sheet rewrites by itself reports every row below an
edit as a new movement.

| idx | column | why it is excluded |
|-----|--------|--------------------|
| 2 | `Ch. Point_` | a running counter, recomputed from the rows above |
| 4 | `Ch. Point Global` | the same, for global orders |
| 7 | `Ch. Po` | derived from the two above |
| **13** | **`Balance`** | **a running total: it changes whenever anything above it changes** |
| 15 | `Group` | a lookup on `Item Name`, so it adds nothing the name does not already say |

### `Balance` and `Ch. Point_` in particular

Both were measured rather than assumed. A wider key including columns 2, 4, 7
and 15 matched 4,343 rows and called 666 new. The narrow key matched 4,385
and called 624 new. The only column responsible for the difference was
`Ch. Point_`, and its values **double** between the two extracts — 1→2, 2→4,
3→6, 4→8. That is not an edit; that is a counter being recomputed over a
sheet that has grown. Including it would have posted 42 movements twice.

`Balance` behaves the same way and is worse, because it is a `SUMIF` over the
whole ledger: inserting a single row at the top changes it on every row
beneath. Including `Balance` would make essentially the entire ledger look
new on every re-import.

## Telling a copy from a duplicate

Two rows of identical content are **not** necessarily one movement. The
ledger genuinely repeats a line when the same thing goes out twice on the
same day — 15 such pairs exist in the December window alone — and collapsing
them would destroy stock just as silently as skipping them.

So the fingerprint is paired with an occurrence number,
`source_content_seq`, and the unique index is over
`(source_spreadsheet_id, source_tab, source_content_key, source_content_seq)`.
It is **partial**, on `source_content_key IS NOT NULL`, which means any
`ON CONFLICT` against it must repeat that predicate:

```sql
ON CONFLICT (source_spreadsheet_id, source_tab,
             source_content_key, source_content_seq)
  WHERE source_content_key IS NOT NULL
DO NOTHING
```

Without the `WHERE`, PostgreSQL answers `42P10 — no unique or exclusion
constraint matching the ON CONFLICT specification`.

### How the occurrence number is assigned

By counting, not by matching. The sheet holds K rows of a given fingerprint;
the database holds M movements with it; **K − M are written**, numbered from
the highest occurrence already present.

No attempt is made to decide *which* physical row each existing movement came
from, because the question has no answer — the rows are identical in every
column that identifies them, which is what made them one fingerprint.

That is what makes the hard case work. Type a third copy of a line **above**
two that are already posted, and insert three unrelated rows above
everything, so that every row number in the sheet changes:

* K goes 2 → 3, M stays 2, so exactly one movement is written;
* the two that exist keep their ids and their occurrence numbers;
* running it again writes nothing;
* the row numbers underneath have all changed and none of it matters.

`test/warehouse-december-import.test.ts` section C is that case, run through
the real importer.

## What this does not fix

An edited row is imported **again**, under its new fingerprint. The movement
the row posted before is not withdrawn, because the ledger is append-only. So
an edit in the source leaves two movements — both true as records of what the
sheet said at the time — and the earlier one needs a reversal if it was
wrong. The importer prints this under RISKS on every run.

A fingerprint that is posted in the database but no longer appears in the
extract is reported too. Nothing is removed: a movement is a fact. But a row
deleted from the source looks exactly like that, so it is counted rather than
left for somebody to notice.
