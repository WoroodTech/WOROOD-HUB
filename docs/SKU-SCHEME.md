# SKU scheme

How a WOROOD SKU is built, and what the Hub is entitled to infer from one.

Written for whoever creates items, and for whoever next changes the matching
code. The "Creating New Item" tab should follow this document; where the two
disagree, this document is the one that was reviewed.

A SKU is always:

```
<CHANNEL>-<SIX DIGITS>
WGS-210007
 │      │
 │      └── the product: what it is, in six digits
 └───────── the selling channel it is listed in
```

Two independent halves. **The digits say what the product is. The prefix says
only where it is sold.** Everything below follows from that one sentence.

---

## 1. The prefix is a selling channel

| Prefix | Channel |
|---|---|
| `WLS` | WOROOD Local Store |
| `WGS` | WOROOD Global Store |
| `WLPOS` | WOROOD Local Point of Sale |
| `WGSA` | WOROOD Global Saudi Arabia — *planned, not yet in use* |
| `SPPOS` | A retired range. All 21 rows are excluded; do not create more. |

### One product, many prefixes

The same six digits under two prefixes are **the same product**, listed in two
channels. `WGS-100053` and `WLS-100053` are both *Alaria Modal Scarf*.

A product may be listed in every channel, or in only one. Absence from a
channel is ordinary and means nothing more than "not sold there".

> **This is the rule that the catalogue most often got wrong.** Channel rows
> were created as separate items and later merged, and the names drifted while
> they were apart — `WGS-100001` is *Althea Modal Scarf* and `WLPOS-100001` is
> *Althea Modal*; `WGS-200012` is *Frappé* and `WLPOS-200012` is *Frappe*. Of
> 169 digit codes carried under more than one prefix, **162 had names that
> disagreed**. They were never different products. Do not read a naming
> difference as a product difference.

### The Hub holds one item per product

One `cat_items` row per six-digit code, carrying one stock balance, with each
channel's SKU recorded against it. A channel SKU is a way of *naming* the
product, not a separate thing to count.

Those SKUs live in `cat_item_skus`, one row per string, and the invariant is:

- the item's own `cat_items.sku` is its row marked `is_canonical`;
- every other channel's string is a row on the **same** item, not canonical;
- no row points at an item that has been merged away.

So "which channels sell this product" is `SELECT sku_prefix FROM cat_item_skus
WHERE item_id = …`, and the Creating New Item tab should write a row here for
each channel rather than creating a second item. When a merge is reversed —
the duplicate becomes the live row and the survivor becomes the duplicate —
the SKU rows do not follow on their own; migration `0093` restates the
invariant and is safe to repeat.

Stock is not separated by channel at the item level. It is separated **by
shelf** — `WH-02 / Local` and `WH-02 / Global`. A Global order draws from the
Global shelf and may not spill; a Local order prefers the Local shelf and may.
That is where channel lives in the warehouse, and the SKU prefix has no part
in it.

### An unfamiliar prefix is not an error

A SKU may arrive wearing a prefix the Hub has never seen — a channel that was
opened before anybody registered it here, `WGSA-100053` being the expected
case. **Resolve it on the digits and record that the prefix was new.** The
order is not blocked by a channel nobody has told the Hub about yet, and the
log gives somebody the chance to register it properly.

---

## 2. The digits: scarves and accessories

Six digits, read as **`M F NNNN`** — material, form, then a four-digit design
number counted up within that family.

| Position | Meaning | Values |
|---|---|---|
| 1 — `M` | Material | `1` Modal · `2` Bamboo · `3` Silk |
| 2 — `F` | Form | Modal: `0` printed, `1` plain · Bamboo: `0` set, `1` scarf, `2` inner cap · Silk: `1` silk scarf, `2` square, `3` mitzah |
| 3–6 — `NNNN` | Design or colour number | The next free number in that family. **Never reused.** |

### One design keeps its number across every form

This is what makes a set expandable. Cool Mint is `0007` in Bamboo:

```
200007   Bamboo · set          ─┐
210007   Bamboo · scarf         ├─ the same colour, three forms
220007   Bamboo · inner cap    ─┘
```

Elysian is `0007` in Silk: `310007` (silk scarf) and `320007` (square).

**Five silk designs break the rule and are left alone**, because they already
sell:

| Design | Silk scarf | Square |
|---|---|---|
| Powder | `310012` | `320011` |
| Rosée Pastel | `310014` | `320012` |
| Rouge Nuit | `310015` | `320013` |
| Silken Flora | `310016` | `320014` |
| Silver | `310017` | `320015` |

Every **new** design follows the rule.

### Examples

```
Fuchsia Fusion printed modal   WLS-100014  /  WGS-100014
Black plain modal              WLS-110001  /  WGS-110001
Nile Cascade Silk Mitzah       WLS-330001  /  WGS-330001
```

---

## 3. The digits: clothing

Six digits, read as **`8 T S CC Z`**. Every size and colour of a design is
readable from the number. Clothing always starts with `8`.

| Position | Meaning | Values |
|---|---|---|
| 1 | Clothing | Always `8` |
| 2 — `T` | Type | `1` Jacket · `2` Pants · `3` Set · `4` Top |
| 3 — `S` | Style within the type | Jackets 1–7 · Pants 1–5 · Sets 1–2 · Tops 1–6 — at most 9 per type |
| 4–5 — `CC` | Colour | `01` Black · `02` Off-White · `03` Beige · `04` Brown · `05` Navy · `06` Burgundy · `07` Café · `08` Ochre · `09` Sage · `10` Light Blue · `11` Dark Blue · `12` Gray & Black · `13` Café × Brown · `14` Brown × Navy · `15` White × Brown · `16` White × Light Beige |
| 6 — `Z` | Size | `1` S · `2` M · `3` L · `4` XL · `5` S/M · `6` M/L · `7` L/XL — denim waist only: `1` = 36 … `6` = 46 |

The live Code Key is **`WOROOD Clothing SKU Template WLS-8.xlsx`**. Add a new
style or colour there *before* creating the code.

### Example

```
Defined Waist Top, Navy, XL
  8 · 4 · 6 · 05 · 4   →   WLS-846054  /  WGS-846054
```

### When a type runs out of styles

At nine styles, **open a new type digit** — `5` to `9` are free. Do not
reshuffle existing codes; a design number is never reused, and renumbering
would break every label already printed.

---

## 4. What the code may infer

Rules a reader of the Hub's source can rely on.

**Compare digits, never whole SKUs, when asking "is this the same product?"**
`WGS-210007` and `WLS-210007` are one product. Code that compares the full
string will treat them as two.

**A Bamboo set expands by its design number, across channels.** `20NNNN`
expands into `21NNNN` and `22NNNN` — whichever prefixes those happen to wear.
Requiring the components to share the set's prefix is wrong, and it is how
seven colours became unbookable: the set existed as `WGS-2000NN` while the
only live scarf and inner cap were `WLPOS-21/220NN`.

**Never infer a set from the word "Set".** `Hijab Magnet Set` is a Shopify
product with no components. The digits decide.

**An out-of-range value is data to report, not to guess at.** A first digit
that is not 1, 2, 3 or 8, a Form that its Material does not define, a clothing
Type above 4 — surface it. Do not round it to the nearest valid code.

---

## 5. For the Creating New Item tab

1. Pick the **digits** first, from §2 or §3. They describe the product.
2. If the design already exists in another form, reuse its `NNNN`.
3. Otherwise take the next free number in that family. Never reuse a retired
   one.
4. Choose the **channels** it will be sold in and record a SKU for each,
   against the same item.
5. For clothing, add the style or colour to the Code Key spreadsheet first.

Do not create a second item because a channel spells the name differently.
That is the mistake this document exists to prevent.
