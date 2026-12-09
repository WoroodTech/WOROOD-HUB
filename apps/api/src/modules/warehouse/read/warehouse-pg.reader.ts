/**
 * The Warehouse read side, answered from PostgreSQL.
 *
 * Phase 5 step 2b. The second implementation of `WarehouseReader`, written so
 * that step 2c can run both side by side and count where they disagree.
 *
 * **This is not wired to anything.** No endpoint, no service and no consumer
 * resolves to it; `WarehouseReaderService` remains the only provider bound in
 * the module and the only authoritative source. It is registered nowhere on
 * purpose — step 2c is what introduces it to a request path, behind a
 * comparison that cannot affect the response.
 *
 * ---
 *
 * ## What it reads
 *
 *   items, balances          cat_items, cat_materials, cat_categories,
 *                            wh_balances, wh_warehouses, wh_locations
 *   movements, duplicates    wh_movements
 *   the next serial          wh_serials  — SELECT only; see below
 *
 * ## The four places it cannot answer equivalently
 *
 * Found by writing it, and they are the real result of this step. Each is
 * declared rather than papered over, because a reading implementation that
 * returns something plausible where it does not know the answer is worse than
 * one that says so — comparison mode would score it as agreement.
 *
 * 1. **`codingTables()` throws.** The sheet's `Keys` tab holds a colour, kind
 *    and material code which compose the nine-digit item code. The catalogue
 *    tier deliberately replaced that scheme with Material + Category + a SKU
 *    allocator, and holds no colour codes at all. Returning `colors: {}`
 *    would tell the create-item screen that every colour is new, which is a
 *    wrong answer dressed as a right one.
 *
 * 2. **`items().color` is always empty.** `cat_items` has no colour column.
 *    Colour is a sheet attribute the catalogue does not model.
 *
 * 3. **`items().code` is empty for most items.** It reads
 *    `cat_items.legacy_item_code`, which is where a printed QR's code must
 *    stay resolvable — but the rehearsal populated it for **7 of 207** live
 *    items, because the catalogue was built from the SKU files and the ledger
 *    names, and the Items tab's own computed code was never imported.
 *    Closing that gap is backfill work, and it has to happen before reads are
 *    switched or label printing loses its codes.
 *
 * 4. **`movements()` cannot return a row that moves nothing.**
 *    `wh_movements` refuses `qty_in = 0 AND qty_out = 0` by CHECK — "a
 *    movement that moves nothing is not a movement" — and the backfill skips
 *    such rows as `NO_QUANTITY`. The ledger's zero-quantity `Cancelled` rows
 *    therefore have no representation here. The Sheets implementation returns
 *    them.
 *
 * ## `nextReceivingSerial()` — reading, never allocating
 *
 * Two different operations, and this is the read:
 *
 *   read      what the next serial *will be*. Advisory. No side effect.
 *   allocate  take it, so nobody else can. A write.
 *
 * The Sheets implementation reads: it scans the ledger for the highest `R.O`
 * and adds one, touching nothing. This does the same thing against the
 * counter — a plain `SELECT` of `wh_serials.next_value`, **no `UPDATE`, no
 * `FOR UPDATE`, no row lock**. Calling it twice returns the same number and
 * leaves `next_value` exactly as it was, which the contract suite asserts.
 *
 * That it is advisory is not a defect introduced here; it is what the method
 * has always been. Two people receiving at the same moment both read the same
 * next serial today, in the Sheet. The fix belongs in the write path, where
 * §2.12 of the architecture already specifies it — *"Serial allocation — same
 * transaction, always"* — as an atomic `UPDATE … RETURNING` inside the
 * posting transaction. **This method must never become that**, or the system
 * would have two sources handing out the same series: a screen that reads a
 * serial would consume one, and every number it showed and did not use would
 * be a gap in the register.
 */
import { Injectable } from '@nestjs/common';
import { QueryRunner, poolRunner } from '../../../common/db';
import { config } from '../../../common/config';
import {
  Balance, CodingTables, MovementFilter, MovementRow, PriorPosting,
  WarehouseItem, WarehousePlace, WarehouseReader,
} from './warehouse-reader';

/**
 * The item-name normalisation, in SQL.
 *
 * The same rule the Sheets implementation applies in TypeScript: collapse
 * runs of whitespace, trim, lower-case. It exists because the catalogue's
 * description is a join of three cells and a trailing space in any of them
 * produces a double space — 216 items have one — so matching the raw string
 * makes an item fail to find its own balances.
 */
const LOOSE = `lower(btrim(regexp_replace($COL$, '\\s+', ' ', 'g')))`;
const looseOf = (column: string) => LOOSE.replace('$COL$', column);

/** The same normalisation for the value being matched against. */
function loose(name: string): string {
  return String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Raised where PostgreSQL genuinely cannot answer.
 *
 * A distinct type so that comparison mode can tell "the two disagree" from
 * "one of them declined to guess", which are different findings and need
 * different work.
 */
export class WarehouseReadNotModelled extends Error {
  constructor(what: string, detail: string) {
    super(`${what} is not modelled in PostgreSQL. ${detail}`);
    this.name = 'WarehouseReadNotModelled';
  }
}

@Injectable()
export class WarehousePgReader extends WarehouseReader {
  /**
   * Where its queries go.
   *
   * The shared pool by default, which is what any normal use wants. The read
   * comparison hands it a scoped runner instead — one inside a `READ ONLY`
   * transaction with a statement timeout — so that a comparison running
   * beside a user's request is incapable of writing and cannot run long. The
   * reader does not need to know which it has, and that is the point: the
   * safety is in the runner, not spread through twelve methods.
   */
  constructor(private readonly run: QueryRunner = poolRunner) { super(); }

  private q<T = any>(text: string, params: any[] = []): Promise<T[]> {
    return this.run.query<T>(text, params);
  }

  private async first<T = any>(text: string, params: any[] = []): Promise<T | null> {
    return (await this.q<T>(text, params))[0] ?? null;
  }

  /* ---------------------------------------------------- the catalogue */

  /**
   * Every item the catalogue knows.
   *
   * Merged and excluded items are left out: a merged item is another item's
   * former name and an excluded one was never stock, and neither is something
   * a screen should offer. Retired items stay in — the Sheets implementation
   * returns them too, and `balances()` is where retirement is applied.
   *
   * `group` is composed the way the sheet's formula composes it — kind, a
   * space, material — so that the derivation rule survives even though the
   * values feeding it come from the catalogue rather than from three typed
   * cells.
   */
  async items(): Promise<WarehouseItem[]> {
    const rows = await this.q<any>(
      `SELECT COALESCE(i.sku, '')              AS sku,
              COALESCE(i.legacy_item_code, '') AS code,
              i.name,
              COALESCE(m.name, '')             AS material,
              /*
               * What the person typed on "Creating New Item", kept by 0071.
               *
               * The fallback is the category, which is where these answers
               * came from before the columns existed. It applies only to an
               * item created after cutover, which never had a Sheet row to
               * be read from — not to an imported one, where the cell is
               * always present (203 of 203 at the rehearsal).
               */
              COALESCE(NULLIF(btrim(i.sheet_kind),  ''), c.name, '') AS kind,
              COALESCE(NULLIF(btrim(i.sheet_group), ''), c.name, '') AS grp,
              COALESCE(i.sheet_color, '')                            AS color
         FROM cat_items i
         JOIN cat_materials  m ON m.id = i.material_id
         JOIN cat_categories c ON c.id = i.category_id
        WHERE i.merged_into IS NULL
          AND i.excluded_at IS NULL
        ORDER BY i.name`);

    return rows.map((r) => ({
      /* The canonical identifier, exactly as stored. */
      sku: r.sku,
      /* Retired by design; kept so a label printed last year still
         resolves. The backfill fills it for every item that had one. */
      code: r.code,
      name: r.name,
      material: r.material,
      /*
       * The sheet's kind word — `Square` — not the category name
       * `Square Silk Scarf`. They are related, not equal, and the screens
       * and labels were built against the former.
       */
      kind: r.kind,
      /*
       * The Group cell as the sheet computed it, not recomposed here.
       *
       * Composing it from the category produced `Square Silk Scarf Silk`,
       * because the category already names the material. Reading the stored
       * cell avoids both that and the risk of overwriting a hand-edited one.
       */
      group: r.grp,
      color: r.color,
    }));
  }

  /**
   * The three maps an item code is built from, from `cat_coding_keys`.
   *
   * This method used to refuse. The reason was sound — the catalogue tier
   * holds no colour codes, and an empty colour map does not read as "unknown"
   * to the create-item screen, it reads as "every colour is new", which is
   * the one thing the screen exists to tell apart. 0071 gave the Keys tab
   * somewhere to live, so there is now a real answer and the refusal is no
   * longer the honest one.
   *
   * **It still refuses when the table is empty**, and that is deliberate.
   * An unpopulated table is the original failure in a new place: the same
   * empty maps, the same wrong conclusion on the screen, but now without the
   * error that would have told anybody. The check costs one row count and
   * turns a silent wrong answer into a loud missing step.
   */
  async codingTables(): Promise<CodingTables> {
    const rows = await this.q<{ coding_table: string; name: string; code: string }>(
      `SELECT coding_table, name, code FROM cat_coding_keys`);

    if (!rows.length) {
      throw new WarehouseReadNotModelled(
        'The colour/kind/material coding scheme',
        'cat_coding_keys is empty, so there is nothing to answer with. The '
        + 'table is filled from the sheet\'s Keys tab by `map-sheet-items`, '
        + 'which runs as part of the backfill. Answering with empty maps '
        + 'would tell the create-item screen that every colour is new, so '
        + 'this refuses instead. Run the catalogue mapping step.');
    }

    const out: CodingTables = { colors: {}, kinds: {}, materials: {} };
    const into = { color: out.colors, kind: out.kinds, material: out.materials };

    for (const r of rows) {
      const map = into[r.coding_table as keyof typeof into];
      /* A table the sheet does not have is not an error worth throwing for;
         the CHECK on the column already confines this to three values. */
      if (map) map[r.name] = r.code;
    }

    return out;
  }

  /* -------------------------------------------------------- balances */

  /**
   * What is where, for warehouses that still count.
   *
   * Retirement is read from `wh_warehouses.retired_at` rather than from a
   * list in the code. Same seven places, one source of truth.
   *
   * **A negative quantity is returned as it stands.** `wh_balances.qty` is a
   * signed integer by design and nothing here clamps it.
   */
  async balances(): Promise<Balance[]> {
    return this.readBalances('w.retired_at IS NULL');
  }

  /** The same, with the retired places included — the item card's view. */
  async balancesIncludingRetired(): Promise<Balance[]> {
    /*
     * Counted first, then the retired ones, which is the order the Sheets
     * implementation produces by concatenating its two reads. Nothing
     * documented depends on it; matching it costs nothing and removes a
     * difference comparison mode would otherwise have to explain.
     */
    return [
      ...await this.readBalances('w.retired_at IS NULL'),
      ...await this.readBalances('w.retired_at IS NOT NULL'),
    ];
  }

  private async readBalances(where: string): Promise<Balance[]> {
    const rows = await this.q<any>(
      `SELECT i.name                  AS item,
              w.code                  AS warehouse,
              COALESCE(l.name, '')    AS location,
              b.qty::int              AS balance
         FROM wh_balances b
         JOIN cat_items     i ON i.id = b.item_id
         JOIN wh_warehouses w ON w.id = b.warehouse_id
         LEFT JOIN wh_locations l ON l.id = b.location_id
        WHERE ${where}
        ORDER BY i.name, w.code, COALESCE(l.name, '')`);
    return rows.map((r) => ({
      item: r.item, warehouse: r.warehouse,
      location: r.location, balance: Number(r.balance),
    }));
  }

  /** Every place this item sits, retired included. */
  async itemBalances(itemName: string): Promise<Balance[]> {
    const want = loose(itemName);
    const rows = await this.q<any>(
      `SELECT i.name                  AS item,
              w.code                  AS warehouse,
              COALESCE(l.name, '')    AS location,
              b.qty::int              AS balance,
              (w.retired_at IS NULL)  AS counted
         FROM wh_balances b
         JOIN cat_items     i ON i.id = b.item_id
         JOIN wh_warehouses w ON w.id = b.warehouse_id
         LEFT JOIN wh_locations l ON l.id = b.location_id
        WHERE ${looseOf('i.name')} = $1
        ORDER BY (w.retired_at IS NULL) DESC, i.name, w.code,
                 COALESCE(l.name, '')`,
      [want]);
    return rows.map((r) => ({
      item: r.item, warehouse: r.warehouse,
      location: r.location, balance: Number(r.balance),
    }));
  }

  /**
   * What is at one exact place.
   *
   * Zero where there is no row, which is the same answer as a balance of
   * zero and deliberately so: "nothing here" and "a row that nets to nothing"
   * are the same fact to every caller.
   */
  async balanceAt(
    itemName: string, warehouse: string, location: string,
  ): Promise<number> {
    const row = await this.first<any>(
      `SELECT b.qty::int AS qty
         FROM wh_balances b
         JOIN cat_items     i ON i.id = b.item_id
         JOIN wh_warehouses w ON w.id = b.warehouse_id
         LEFT JOIN wh_locations l ON l.id = b.location_id
        WHERE ${looseOf('i.name')} = $1
          AND w.code = $2
          AND COALESCE(l.name, '') = $3
          AND w.retired_at IS NULL`,
      [loose(itemName), warehouse, String(location ?? '')]);
    return row ? Number(row.qty) : 0;
  }

  /**
   * The warehouses and their locations.
   *
   * Configured locations, plus any a balance actually uses — the same union
   * the Sheets implementation builds, because a location that has stock in it
   * must be offered whether or not anybody remembered to configure it.
   */
  async warehouses(): Promise<WarehousePlace[]> {
    const rows = await this.q<any>(
      `WITH place AS (
         SELECT w.code, l.name AS location
           FROM wh_warehouses w
           LEFT JOIN wh_locations l
                  ON l.warehouse_id = w.id AND l.retired_at IS NULL
          WHERE w.retired_at IS NULL
         UNION
         SELECT w.code, l.name
           FROM wh_balances b
           JOIN wh_warehouses w ON w.id = b.warehouse_id
           LEFT JOIN wh_locations l ON l.id = b.location_id
          WHERE w.retired_at IS NULL
       )
       SELECT code,
              COALESCE(
                array_agg(location ORDER BY location)
                  FILTER (WHERE location IS NOT NULL AND location <> ''),
                '{}') AS locations
         FROM place
        GROUP BY code
        ORDER BY code`);
    return rows.map((r) => ({ code: r.code, locations: r.locations ?? [] }));
  }

  /* ------------------------------------------------------- movements */

  /**
   * Recent movements, newest first.
   *
   * Ordered by the business date and then by the source row, which is the
   * order the sheet is read in: the row number is the tie-break for several
   * movements on one day, and it is the only thing that orders them at all,
   * since the sheet has no time of day.
   *
   * Never cached — same clause as the Sheets implementation, and here it is
   * free.
   */
  async movements(filter: MovementFilter = {}): Promise<MovementRow[]> {
    const limit = Math.min(filter.limit ?? 200, 2000);
    const where: string[] = [];
    const args: any[] = [];
    /* One parameter per filter, substituted everywhere `$n` appears — the
       order clause names it twice, once per order column. */
    const add = (sql: string, value: any) => {
      args.push(value);
      where.push(sql.replaceAll('$n', `$${args.length}`));
    };

    /*
     * The operational floor, and only here.
     *
     * Movements before the opening balance was struck are kept -- patch
     * numbering and duplicate detection read the whole ledger and would
     * otherwise reissue numbers already in use -- but they no longer describe
     * the stock, because their effect is inside the opening figure. Showing
     * them on this screen would invite somebody to total the column and get a
     * number that disagrees with the balance.
     *
     * `nextPatch()` and `alreadyPosted()` deliberately do not apply it. This
     * is a display floor, not a filter on the ledger.
     */
    if (config.warehouseLedger.from) {
      add('m.business_date >= $n::date', config.warehouseLedger.from);
    }

    if (filter.item) add(`${looseOf('i.name')} = $n`, loose(filter.item));
    if (filter.warehouse) add('w.code = $n', filter.warehouse);
    if (filter.kind) add(`COALESCE(m.kind, '') = $n`, filter.kind);
    if (filter.patch) add(`COALESCE(m.patch, '') = $n`, filter.patch);

    /* The hash is ignored on both sides: the ledger holds `#10168`, as
       Shopify names orders, and somebody looking for it types `10168`. */
    if (filter.order) {
      add(`(lower(btrim(regexp_replace(COALESCE(m.national_order, ''), '^#', '')))
             = lower(btrim(regexp_replace($n::text, '^#', '')))
         OR lower(btrim(regexp_replace(COALESCE(m.global_order, ''), '^#', '')))
             = lower(btrim(regexp_replace($n::text, '^#', ''))))`,
        filter.order);
    }

    args.push(limit);
    const rows = await this.q<any>(
      `SELECT COALESCE(m.source_row, 0)            AS row_number,
              m.business_date                      AS date,
              m.source_date_raw                    AS date_raw,
              i.name                               AS item,
              COALESCE(m.national_order, '')       AS national_order,
              COALESCE(m.global_order, '')         AS global_order,
              COALESCE(m.patch, '')                AS patch,
              m.qty_in::int                        AS stock_in,
              m.qty_out::int                       AS stock_out,
              w.code                               AS warehouse,
              COALESCE(l.name, '')                 AS location,
              COALESCE(m.kind, '')                 AS kind,
              COALESCE(m.entered_by_name, '')      AS entered_by,
              -- The note the operation carries, and the row's own only
              -- where there is no operation note. A note typed when
              -- posting is stored once on wh_operations (0086) and
              -- reached from here through operation_id, so every movement
              -- one Receiving produced shows the same words and a
              -- correction is one UPDATE. m.notes is the per-row
              -- annotation imported from ledger column Q on 35,520 rows;
              -- it is the fallback, so history reads as it always did.
              COALESCE(NULLIF(o.note, ''), m.notes, '') AS notes
         FROM wh_movements m
         JOIN cat_items     i ON i.id = m.item_id
         JOIN wh_warehouses w ON w.id = m.warehouse_id
         LEFT JOIN wh_locations l ON l.id = m.location_id
         LEFT JOIN wh_operations o ON o.id = m.operation_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY m.business_date DESC NULLS LAST,
                 m.source_row DESC NULLS LAST,
                 m.posted_at DESC
        LIMIT $${args.length}`, args);

    return rows.map((r) => ({
      rowNumber: Number(r.row_number),
      /*
       * The parsed date where the cell parsed, the cell itself where it did
       * not.
       *
       * The contract types this `unknown` precisely because the sheet
       * returns two shapes: a serial number where somebody picked a date, a
       * string where somebody typed `Jan 2023`. A real date is the more
       * useful of the two and is what every query here uses — but where the
       * cell never became one, `business_date` is null, and answering null
       * would drop the only record of what the row said. 0071 keeps the
       * cell so this can fall back to it instead of to nothing.
       */
      date: r.date ?? r.date_raw ?? null,
      item: r.item,
      nationalOrder: r.national_order,
      globalOrder: r.global_order,
      patch: r.patch,
      stockIn: Number(r.stock_in),
      stockOut: Number(r.stock_out),
      warehouse: r.warehouse,
      location: r.location,
      kind: r.kind,
      enteredBy: r.entered_by,
      notes: r.notes,
    }));
  }

  /**
   * What the next Receiving serial will be. **Reads. Never allocates.**
   *
   * A plain `SELECT` of the counter: no `UPDATE`, no `FOR UPDATE`, no lock.
   * See the header for why this must stay that way.
   *
   * The padding is widened rather than truncated when a series outgrows it,
   * which is `wh_serials`' own rule: `R.O 999` is followed by `R.O 1000`.
   */
  nextReceivingSerial(): Promise<string> { return this.nextSerial('receiving'); }

  async nextSerial(scope: 'receiving' | 'transfer'): Promise<string> {
    const row = await this.first<any>(
      `SELECT prefix, pad_width, next_value
         FROM wh_serials WHERE scope = $1`, [scope]);
    if (!row) {
      throw new Error(
        `The ${scope} serial counter is missing from wh_serials. `
        + 'Receiving is seeded by 0052 and transfer by 0087; a database '
        + 'without the row cannot say what the next number is.');
    }
    const n = String(row.next_value);
    return `${row.prefix}${n.padStart(Number(row.pad_width), '0')}`;
  }

  /**
   * The next patch number for a kind — the highest plain number plus one.
   *
   * Not a counter in `wh_serials`, deliberately: this has to agree with the
   * Sheets reader row for row while both are live, and the Sheet has no
   * counter to agree with. It reads the same ledger and asks the same
   * question — what is the highest plain-numbered patch this kind has used.
   *
   * `~ '^[0-9]+$'` is the `^(\d+)$` the Sheets reader applies, in SQL: a
   * patch like `R.O 007` or `J.O 014` belongs to another sequence and is
   * not a patch number.
   */
  async nextPatch(kind: string): Promise<string> {
    const row = await this.first<any>(
      `SELECT max(btrim(m.patch)::bigint)   AS highest,
              max(length(btrim(m.patch)))   AS width
         FROM wh_movements m
        -- Case-insensitively, because the Sheets reader is: it lowercases
        -- both sides before comparing, and a ledger holding "transfer"
        -- against a caller asking for "Transfer" must not restart the
        -- numbering at 1 on one path and continue it on the other.
        WHERE lower(btrim(COALESCE(m.kind, ''))) = lower(btrim($1))
          AND btrim(COALESCE(m.patch, '')) ~ '^[0-9]+$'`,
      [String(kind ?? '').trim()]);

    const next = String(Number(row?.highest ?? 0) + 1);
    const width = Number(row?.width ?? 0);
    /* Keep whatever padding the ledger already uses. */
    return width > next.length ? next.padStart(width, '0') : next;
  }

  /**
   * Has this reference already been posted under this kind?
   *
   * The most recent match wins, as it does in the Sheet, which walks the
   * ledger upwards from the bottom.
   *
   * A blank reference is never a match. Returning a hit for one would refuse
   * every posting that happens not to carry an order number.
   */
  async alreadyPosted(
    dupBy: 'order' | 'patch', reference: string, kind: string,
  ): Promise<PriorPosting | null> {
    const ref = String(reference ?? '').trim();
    if (!ref) return null;

    const match = dupBy === 'patch'
      ? `btrim(COALESCE(m.patch, '')) = $1`
      : `(btrim(COALESCE(m.national_order, '')) = $1
       OR btrim(COALESCE(m.global_order, '')) = $1)`;

    const row = await this.first<any>(
      `SELECT COALESCE(m.source_row, 0)       AS row_number,
              m.business_date                 AS date,
              i.name                          AS item,
              COALESCE(m.entered_by_name, '') AS entered_by
         FROM wh_movements m
         JOIN cat_items i ON i.id = m.item_id
        WHERE ${match}
          AND COALESCE(m.kind, '') = $2
        ORDER BY m.business_date DESC NULLS LAST,
                 m.source_row DESC NULLS LAST,
                 m.posted_at DESC
        LIMIT 1`, [ref, kind]);

    if (!row) return null;
    return {
      rowNumber: Number(row.row_number),
      date: row.date ? String(row.date instanceof Date
        ? row.date.toISOString().slice(0, 10) : row.date) : '',
      item: row.item,
      enteredBy: row.entered_by,
    };
  }

  /* ----------------------------------------------- cache maintenance */

  /**
   * Nothing to forget.
   *
   * Part of the contract rather than quietly dropped, because every write
   * path in the module calls it after writing. A no-op here is the seam where
   * `wh_cache` and its TTLs fall away: the answer comes from the table, so
   * there is no snapshot that can be stale.
   */
  async invalidate(): Promise<void> { /* no cache */ }

  /** Likewise. */
  async invalidateBalancesAfter(): Promise<void> { /* no cache */ }
}
