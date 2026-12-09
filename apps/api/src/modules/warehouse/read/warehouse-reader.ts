/**
 * What the Warehouse reads, stated independently of where it reads it from.
 *
 * Phase 5 step 2a. `WarehouseReaderService` has been the single place every
 * Warehouse service reads through since the module was written — it was
 * already this interface in all but name, with one implementation and no way
 * to have a second. This file is the name.
 *
 * **Nothing here changes behaviour.** Every signature is the signature the
 * Sheets implementation already had, every return shape is the shape it
 * already returned, and the Sheets implementation remains the only provider
 * and the authoritative one. What changes is that a second implementation is
 * now expressible.
 *
 * Why that matters more than tidiness: §2.3 of the roadmap. Two
 * implementations behind one interface is what makes comparison mode
 * possible — answering from the Sheet, asking PostgreSQL the same question,
 * and logging every disagreement without affecting the response. Given how
 * much of this domain lives in spreadsheet formulas rather than in code, that
 * is the only honest way to find out what the module really does before
 * trusting a rewrite.
 *
 * An **abstract class**, not a TypeScript `interface`, because Nest resolves
 * a dependency by its runtime type and an interface has none. The abstract
 * class is both the contract and the injection token, and
 * `{ provide: WarehouseReader, useExisting: WarehouseReaderService }` is what
 * keeps today's single implementation answering every call.
 */

/* ===================================================== the catalogue === */

/**
 * An item as the catalogue holds it.
 *
 * `code`, `name` and `group` are computed — formulas in the sheet today, the
 * SKU allocator after migration. A reading implementation returns what the
 * source holds; it does not recompute them, because a reimplementation drifts
 * the first time somebody adjusts the source.
 */
export interface WarehouseItem {
  /**
   * **The canonical identifier.** `WGS-100053`, `WLPOS-210022`,
   * `SPPOS-400001` — exactly as stored, prefix and all, never regenerated.
   *
   * This is what a QR label encodes, what product search matches, and what
   * every new operation identifies an item by. It comes from
   * `cat_items.sku` and from nowhere else.
   *
   * **Empty on the Sheets implementation**, which has no canonical SKU to
   * give: the Items tab never held one. Until reads are switched, a consumer
   * falls back to `code` — which is why the frontend reads
   * `sku || code` for this one release and not afterwards.
   */
  sku: string;

  /**
   * @deprecated The Google Sheets Item Code, retired by design.
   *
   * Kept for one transition release as a compatibility alias, and on the
   * PostgreSQL side it carries `cat_items.legacy_item_code` — the code on
   * labels already printed, so an old scan still resolves. It is never the
   * identifier for anything new. See `ITEM_CODE_TRANSITION.md`.
   */
  code: string;

  /** The computed description, which is what the ledger calls the item. */
  name: string;
  group: string;
  color: string;
  kind: string;
  material: string;
}

/**
 * The coding tables, name → code.
 *
 * Three independent maps. They change about once a year, which is why the
 * Sheets implementation trusts them for six hours.
 */
export interface CodingTables {
  colors: Record<string, string>;
  kinds: Record<string, string>;
  materials: Record<string, string>;
}

/* ======================================================== balances ===== */

/** What is where. One row per item per place. */
export interface Balance {
  item: string;
  warehouse: string;
  location: string;
  /**
   * Stock in minus stock out.
   *
   * **May be negative, and that is not an error.** A negative balance is a
   * real statement about a real discrepancy, and no implementation of this
   * interface may clamp it, refuse it, or treat it as zero.
   */
  balance: number;
}

/** A warehouse and the locations known to be in it. */
export interface WarehousePlace {
  code: string;
  /** Sorted. The configured locations, plus any a balance actually uses. */
  locations: string[];
}

/* ======================================================= movements ===== */

/** Which ledger rows to return. Every field narrows; none widens. */
export interface MovementFilter {
  item?: string;
  warehouse?: string;
  kind?: string;
  /** Matched with the leading `#` ignored on both sides. */
  order?: string;
  patch?: string;
  /** Capped at 2000 by the implementation; 200 if not given. */
  limit?: number;
}

/** One ledger row, as a screen reads it. */
export interface MovementRow {
  /**
   * Where the row is in the source.
   *
   * A sheet row number today. It stays in the shape because the duplicate
   * refusal quotes it to the user, and §2 of the roadmap holds response
   * shapes stable across the migration.
   */
  rowNumber: number;
  /**
   * Left exactly as it came: a serial number for a real date, a string for a
   * hand-typed one. Whoever reads it decides, because turning it into text
   * here would lose the only reliable form.
   */
  date: unknown;
  item: string;
  nationalOrder: string;
  globalOrder: string;
  patch: string;
  stockIn: number;
  stockOut: number;
  warehouse: string;
  location: string;
  kind: string;
  enteredBy: string;
  /**
   * Free text written against **this row**, where there is any.
   *
   * Per movement, not per posting: a receiving of four items can carry four
   * different notes, and the screen shows each against its own item. Empty
   * string where the row has none, which is most of them.
   */
  notes: string;
}

/**
 * A posting already on the record for this reference and kind.
 *
 * What the duplicate refusal quotes back: *"…was already posted on {date} by
 * {enteredBy} (sheet row {rowNumber})"*. `null` means nothing was found,
 * which is the only answer that lets a posting through.
 */
export interface PriorPosting {
  rowNumber: number;
  date: string;
  item: string;
  enteredBy: string;
}

/* ====================================================== the contract === */

/**
 * The read side of the Warehouse.
 *
 * Twelve methods. Ten answer questions; the last two manage a cache, and
 * they are part of the contract rather than an implementation detail because
 * every write path in the module calls them after writing. A PostgreSQL
 * implementation answers from the table itself and has nothing to forget, so
 * it implements both as no-ops — that is the seam where `wh_cache` and its
 * TTLs fall away, and it is why they belong here rather than being quietly
 * dropped.
 */
export abstract class WarehouseReader {
  /* ---------------------------------------------------- the catalogue */

  /** Every item the catalogue knows. */
  abstract items(): Promise<WarehouseItem[]>;

  /** Colour, kind and material names to their codes. */
  abstract codingTables(): Promise<CodingTables>;

  /* -------------------------------------------------------- balances */

  /**
   * What is where, for items that are still live.
   *
   * Built by walking the ledger, not read from a running total: a per-row
   * running total only means anything in the order the rows happen to be in.
   */
  abstract balances(): Promise<Balance[]>;

  /**
   * The same, including items that have been retired.
   *
   * Separate because the two have different audiences: a picking screen must
   * not offer a retired item, and an item card must still show what is left
   * of one.
   */
  abstract balancesIncludingRetired(): Promise<Balance[]>;

  /**
   * Every place that holds this item, retired included.
   *
   * Matched on the item name with spacing normalised — the catalogue's
   * description is a join of three cells and a trailing space in any of them
   * produces a double space, which 216 items have. Matching raw would make an
   * item fail to find its own balances.
   */
  abstract itemBalances(itemName: string): Promise<Balance[]>;

  /** What is at one exact place. Zero when there is no row for it. */
  abstract balanceAt(
    itemName: string, warehouse: string, location: string): Promise<number>;

  /** The warehouses, each with its locations. */
  abstract warehouses(): Promise<WarehousePlace[]>;

  /* ------------------------------------------------------- movements */

  /**
   * Recent ledger rows, **newest first**.
   *
   * Never cached by any implementation. This is what somebody looks at
   * straight after posting, and a five-minute-old answer is the one thing it
   * must never give.
   */
  abstract movements(filter?: MovementFilter): Promise<MovementRow[]>;

  /**
   * The next Receiving serial — `R.O 001`, `R.O 002`, …
   *
   * Handed out by the server, never typed on the screen, because two people
   * receiving at the same moment would otherwise both pick the same number
   * and the duplicate check would refuse the second for a reason neither of
   * them caused.
   *
   * **Never cached.** A cached serial is a serial two postings can share.
   */
  abstract nextReceivingSerial(): Promise<string>;

  /**
   * What the next number in a series will be. **Reads. Never allocates.**
   *
   * `receiving` gives `R.O 418`, `transfer` gives `TRA-00006`. The same
   * advisory read as above and with the same rule: the screen shows it, the
   * posting transaction takes it, and a number shown but not used must not
   * become a gap in the register.
   */
  abstract nextSerial(scope: 'receiving' | 'transfer'): Promise<string>;

  /**
   * The next patch number for a kind of transaction — `1`, `2`, `3`, …
   *
   * The highest already used by that kind, plus one. Here beside
   * `nextReceivingSerial` because it is the same problem: a number the
   * server hands out, which two people must never be given at once.
   *
   * **A sequence per kind.** The Apps Script's `nextPatch_(c, kind)` takes
   * the highest number whose patch has been used *by that kind*. Taking the
   * highest in the whole ledger instead hands a New Order the number a
   * Transfer just used, so two unrelated movements share a patch and
   * neither can be traced from it.
   *
   * Only plain numbers count: `R.O 007` and `Q.C 003` are serials in their
   * own sequences and are not patches.
   *
   * **Never cached**, for the same reason as the serial.
   */
  abstract nextPatch(kind: string): Promise<string>;

  /**
   * Has this reference already been posted under this kind?
   *
   * `null` if not. Anything else refuses the posting, so an implementation
   * that cannot answer must throw rather than return `null`: a false `null`
   * here is a double posting.
   */
  abstract alreadyPosted(
    dupBy: 'order' | 'patch', reference: string, kind: string,
  ): Promise<PriorPosting | null>;

  /* ----------------------------------------------- cache maintenance */

  /**
   * Forget what was read. No arguments means forget everything.
   *
   * Called after every write. A movement posted and then not visible for five
   * minutes is worse than a slightly slower page: somebody posts it twice.
   */
  abstract invalidate(...keys: string[]): Promise<void>;

  /** Clear a balance snapshot if it predates a confirmed write. */
  abstract invalidateBalancesAfter(writtenAt: Date): Promise<void>;
}
