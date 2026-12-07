/**
 * Reading the warehouse out of the spreadsheet.
 *
 * The ledger is thirty-odd thousand rows and grows every day, so nothing here
 * reads it per request. A read happens, the result is cached, and the cache
 * is thrown away when something is written or when it gets old enough to be
 * worth doubting.
 *
 * Everything this returns is derived from the sheet. Nothing is stored as a
 * fact of its own: if the cache is wrong, deleting the row fixes it.
 */
import { Injectable, Logger } from '@nestjs/common';
import { one, query, tx } from '../../../common/db';
import { WarehouseSheetClient } from './warehouse-sheet.client';
import { counts } from './tabs';
import {
  ITEMS, ITEMS_SHAPE, ITEMS_TAB, KEYS, KEYS_TAB,
  TX, TX_SHAPE, TX_TAB, WAREHOUSES, WAREHOUSE_LOCATIONS,
} from './tabs';

import {
  Balance, CodingTables, MovementFilter, MovementRow, PriorPosting,
  WarehouseItem, WarehousePlace, WarehouseReader,
} from '../read/warehouse-reader';

/*
 * These two moved to `read/warehouse-reader.ts` when the interface was
 * extracted (Phase 5 step 2a) and are re-exported here so that the thirteen
 * files importing them from this module keep working unchanged. The types
 * describe what the Warehouse reads, not how the sheet stores it, which is
 * why they belong with the contract rather than with this implementation.
 */
export type { Balance, WarehouseItem };

/** How long a read is trusted before it is taken again. */
const TTL = {
  /** The catalogue changes when somebody creates an item, which is rare. */
  items: 30 * 60_000,
  /** Coding tables change about once a year. */
  keys: 6 * 60 * 60_000,
  /** Balances change with every movement, and a write clears this anyway. */
  balances: 5 * 60_000,
};

const BALANCES_REVISION_KEY = 'balances:revision';
const BALANCES_CACHE_LOCK = 'warehouse-balances-cache';
const BALANCES_CACHE_VERSION = 'warehouse-transfer-batch-v2';

@Injectable()
export class WarehouseReaderService extends WarehouseReader {
  private readonly log = new Logger('WarehouseReader');

  constructor(private readonly sheet: WarehouseSheetClient) { super(); }

  /* ------------------------------------------------------- the cache -- */

  private async cached<T>(key: string, ttlMs: number, read: () => Promise<T>): Promise<T> {
    if (key !== 'balances') {
      const hit = await one<any>(
        `SELECT payload FROM wh_cache WHERE key = $1 AND expires_at > now()`, [key]);
      if (hit) return hit.payload as T;

      const value = await read();
      await this.store(key, value, ttlMs);
      return value;
    }

    /*
     * A transfer may invalidate balances while a sheet read is in flight.
     * Without a revision check, that old read can finish after the invalidation
     * and put stale balances back in the cache for the full TTL.
     */
    while (true) {
      const revision = await this.balancesRevision();
      const sourceRev = `${BALANCES_CACHE_VERSION}:${revision}`;
      const hit = await one<any>(
        `SELECT payload FROM wh_cache
          WHERE key = $1 AND source_rev = $2 AND expires_at > now()`,
        [key, sourceRev]);
      if (hit) return hit.payload as T;

      const value = await read();
      const stored = await tx(async (c) => {
        await c.query(
          'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)',
          [BALANCES_CACHE_LOCK]);
        const current = await c.query(
          `SELECT payload->>'revision' AS revision FROM wh_cache WHERE key = $1`,
          [BALANCES_REVISION_KEY]);
        if (String(current.rows[0]?.revision ?? '') !== revision) return false;

        await c.query(
          `INSERT INTO wh_cache (key, payload, source_rev, rows, read_at, expires_at)
           VALUES ($1, $2, $3, $4, now(),
                   now() + ($5 || ' milliseconds')::interval)
           ON CONFLICT (key) DO UPDATE
             SET payload = EXCLUDED.payload, source_rev = EXCLUDED.source_rev,
                 rows = EXCLUDED.rows, read_at = EXCLUDED.read_at,
                 expires_at = EXCLUDED.expires_at`,
          [key, JSON.stringify(value), sourceRev,
           Array.isArray(value) ? value.length : 0, String(ttlMs)]);
        return true;
      });
      if (stored) return value;
    }
  }

  private async balancesRevision(): Promise<string> {
    await query(
      `INSERT INTO wh_cache (key, payload, rows, read_at, expires_at)
       VALUES ($1, '{"revision":0}'::jsonb, 0, now(), 'infinity')
       ON CONFLICT (key) DO NOTHING`,
      [BALANCES_REVISION_KEY]);
    const row = await one<{ revision: string }>(
      `SELECT payload->>'revision' AS revision FROM wh_cache WHERE key = $1`,
      [BALANCES_REVISION_KEY]);
    if (!row) throw new Error('Could not read the warehouse balance cache revision.');
    return row.revision;
  }

  private async store<T>(key: string, value: T, ttlMs: number): Promise<void> {
    /* Concurrent reads may race, but the latest cache fill remains valid. */
    await query(
      `INSERT INTO wh_cache (key, payload, rows, read_at, expires_at)
       VALUES ($1, $2, $3, now(), now() + ($4 || ' milliseconds')::interval)
       ON CONFLICT (key) DO UPDATE
         SET payload = EXCLUDED.payload, rows = EXCLUDED.rows,
             read_at = EXCLUDED.read_at, expires_at = EXCLUDED.expires_at`,
      [key, JSON.stringify(value), Array.isArray(value) ? value.length : 0, String(ttlMs)]);
  }

  /**
   * Forget what was read.
   *
   * Called after every write. A movement posted and then not visible for five
   * minutes is worse than a slightly slower page: somebody posts it twice.
   */
  async invalidate(...keys: string[]): Promise<void> {
    const invalidateAll = keys.length === 0;
    const invalidatesBalances = invalidateAll || keys.includes('balances');
    if (!invalidatesBalances) {
      await query(`DELETE FROM wh_cache WHERE key = ANY($1)`, [keys]);
      return;
    }

    await tx(async (c) => {
      await c.query(
        'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)',
        [BALANCES_CACHE_LOCK]);
      await c.query(
        `INSERT INTO wh_cache (key, payload, rows, read_at, expires_at)
         VALUES ($1, '{"revision":0}'::jsonb, 0, now(), 'infinity')
         ON CONFLICT (key) DO NOTHING`,
        [BALANCES_REVISION_KEY]);
      await c.query(
        `UPDATE wh_cache
            SET payload = jsonb_build_object(
                  'revision', COALESCE((payload->>'revision')::bigint, 0) + 1),
                read_at = now(), expires_at = 'infinity'
          WHERE key = $1`,
        [BALANCES_REVISION_KEY]);

      if (invalidateAll) {
        await c.query(`DELETE FROM wh_cache WHERE key <> $1`, [BALANCES_REVISION_KEY]);
      } else {
        await c.query(`DELETE FROM wh_cache WHERE key = ANY($1)`, [keys]);
      }
    });
  }

  /** Clear a balance snapshot if it predates a confirmed sheet write. */
  async invalidateBalancesAfter(writtenAt: Date): Promise<void> {
    const stale = await one(
      `SELECT 1 FROM wh_cache
        WHERE key = 'balances' AND read_at < $1`,
      [writtenAt]);
    if (stale) await this.invalidate('balances');
  }

  /* ------------------------------------------------------ the catalogue */

  /**
   * Every item the sheet knows.
   *
   * The code, the description and the group are formulas the sheet computes
   * from the three columns a person fills in, so they are read rather than
   * rebuilt here — a reimplementation would drift the first time somebody
   * adjusts a formula.
   *
   * Rows with no computed code are skipped: that is a half-filled row
   * somebody is still typing, not an item.
   */
  async items(): Promise<WarehouseItem[]> {
    return this.cached('items', TTL.items, async () => {
      await this.sheet.assertShape(ITEMS_TAB, ITEMS_SHAPE);

      const rows = await this.sheet.read(ITEMS_TAB);
      const from = this.sheet.headerRow(ITEMS_TAB); // skip blank row 1 + headers
      const out: WarehouseItem[] = [];

      for (let i = from; i < rows.length; i++) {
        const r = rows[i] ?? [];
        const code = String(r[ITEMS.itemCode] ?? '').trim();
        const name = String(r[ITEMS.description] ?? '').trim();
        if (!code || !name) continue;
        /* A formula that has not resolved yet comes back as an error string
           rather than a value; it is not an item either. */
        if (code.startsWith('#') || name.startsWith('#')) continue;

        out.push({
          /* The sheet has no canonical SKU column and never had one. Empty
             rather than filled with the item code, which is the field being
             retired — see ITEM_CODE_TRANSITION.md. */
          sku: '',
          code, name,
          group: String(r[ITEMS.group] ?? '').trim(),
          color: String(r[ITEMS.color] ?? '').trim(),
          kind: String(r[ITEMS.kind] ?? '').trim(),
          material: String(r[ITEMS.material] ?? '').trim(),
        });
      }

      this.log.log(`catalogue: ${out.length} items`);
      return out;
    });
  }

  /**
   * The colour, kind and material tables an item code is built from.
   *
   * Needed by the create-item screen so it can say whether a colour already
   * has a code or will be given a new one — the difference between adding an
   * item and extending the coding scheme, which is worth knowing before
   * pressing the button.
   */
  async codingTables(): Promise<CodingTables> {
    return this.cached('keys', TTL.keys, async () => {
      const rows = await this.sheet.read(KEYS_TAB);
      const pick = (nameCol: number, codeCol: number) => {
        const out: Record<string, string> = {};
        for (let i = 1; i < rows.length; i++) {
          const name = String(rows[i]?.[nameCol] ?? '').trim();
          const code = String(rows[i]?.[codeCol] ?? '').trim();
          if (name && code) out[name] = code;
        }
        return out;
      };
      return {
        colors: pick(KEYS.colorName, KEYS.colorCode),
        kinds: pick(KEYS.kindName, KEYS.kindCode),
        materials: pick(KEYS.materialName, KEYS.materialCode),
      };
    });
  }

  /* -------------------------------------------------------- balances -- */

  /**
   * What is where, built by walking the ledger.
   *
   * Summed here rather than read from the sheet's Balance column, which is a
   * running total per row and only means anything in the order the rows
   * happen to be in. Walking Stock In and Stock Out gives a balance per item
   * per place that does not depend on row order at all.
   *
   * A `Transfer` writes two rows — one out of the source, one into the
   * destination — so it needs no special handling here. A `Cancelled` row
   * moves nothing and contributes nothing.
   */
  async balances(): Promise<Balance[]> {
    return this.cached('balances', TTL.balances, async () => {
      await this.sheet.assertShape(TX_TAB, TX_SHAPE);

      const rows = await this.sheet.read(TX_TAB);
      const totals = new Map<string, Balance>();

      for (let i = 1; i < rows.length; i++) {
        const r = rows[i] ?? [];
        const item = String(r[TX.itemName] ?? '').trim();
        if (!item) continue;

        const warehouse = String(r[TX.warehouse] ?? '').trim();
        const location = String(r[TX.location] ?? '').trim();
        const inQty = num(r[TX.stockIn]);
        const outQty = num(r[TX.stockOut]);
        if (!inQty && !outQty) continue;

        const key = `${item}\u0000${warehouse}\u0000${location}`;
        const row = totals.get(key)
          ?? { item, warehouse, location, balance: 0 };
        row.balance += inQty - outQty;
        totals.set(key, row);
      }

      /*
       * Retired warehouses are history, not stock.
       *
       * Filtered here rather than in each caller: this is the one function
       * every screen reads balances from, and having three callers remember
       * to filter — which is what the first pass did — means the fourth one
       * does not, and the totals are 4,700 pieces out with nothing to show
       * why.
       *
       * `balancesIncludingRetired()` below is for the item card, where
       * somebody hunting a piece still needs to know it is in WH-06.
       */
      const out = [...totals.values()].filter((b) => counts(b.warehouse));
      this.log.log(
        `balances: ${out.length} counted rows from ${rows.length - 1} ledger rows`);
      return out;
    });
  }

  /**
   * Every place an item sits, retired warehouses included.
   *
   * The item card uses this: a piece in WH-06 is not counted as stock, but
   * somebody looking for it still needs to be told where it is.
   */
  async balancesIncludingRetired(): Promise<Balance[]> {
    const counted = await this.balances();
    const raw = await this.cached('balances-raw', TTL.balances, async () => {
      const rows = await this.sheet.read(TX_TAB);
      const totals = new Map<string, Balance>();
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i] ?? [];
        const item = String(r[TX.itemName] ?? '').trim();
        if (!item) continue;
        const warehouse = String(r[TX.warehouse] ?? '').trim();
        if (counts(warehouse)) continue; // already in `counted`
        const location = String(r[TX.location] ?? '').trim();
        const inQty = num(r[TX.stockIn]);
        const outQty = num(r[TX.stockOut]);
        if (!inQty && !outQty) continue;
        const key = `${item}\u0000${warehouse}\u0000${location}`;
        const row = totals.get(key) ?? { item, warehouse, location, balance: 0 };
        row.balance += inQty - outQty;
        totals.set(key, row);
      }
      return [...totals.values()];
    });
    return [...counted, ...raw];
  }

  /** What is on hand for one item, everywhere it sits. */
  async itemBalances(itemName: string): Promise<Balance[]> {
    const all = await this.balancesIncludingRetired();
    const want = loose(itemName);
    return all.filter((b) => loose(b.item) === want);
  }

  /**
   * The balance in one exact place.
   *
   * Used by the negative-stock guard, which is why it answers 0 rather than
   * null for a place that has no rows: never having held an item and holding
   * none of it are the same thing to somebody trying to take one out.
   */
  async balanceAt(itemName: string, warehouse: string, location: string): Promise<number> {
    const all = await this.balances();
    const want = loose(itemName);
    const row = all.find((b) =>
      loose(b.item) === want
      && b.warehouse === warehouse
      && (b.location ?? '') === (location ?? ''));
    return row?.balance ?? 0;
  }

  /* ------------------------------------------------------ warehouses -- */

  /**
   * The warehouses and what is inside each.
   *
   * Taken from the places the ledger actually uses, with the known layout as
   * the floor — so a location somebody adds in the sheet appears here without
   * a code change, and a location that exists but has never been used does
   * not disappear from the dropdown.
   */
  async warehouses(): Promise<WarehousePlace[]> {
    const used = await this.balances();
    const locations: Record<string, Set<string>> = {};

    for (const w of WAREHOUSES) {
      locations[w] = new Set(WAREHOUSE_LOCATIONS[w] ?? []);
    }
    for (const b of used) {
      if (!b.warehouse) continue;
      locations[b.warehouse] ??= new Set();
      if (b.location) locations[b.warehouse].add(b.location);
    }

    return Object.entries(locations).map(([code, locs]) => ({
      code,
      locations: [...locs].sort(),
    })).sort((a, b) => a.code.localeCompare(b.code));
  }

  /* -------------------------------------------------------- movements -- */

  /**
   * Recent ledger rows, newest first.
   *
   * Not cached: this is what somebody looks at straight after posting, and a
   * five-minute-old answer there is the one thing it must never give.
   */
  async movements(filter: MovementFilter = {}): Promise<MovementRow[]> {
    const rows = await this.sheet.read(TX_TAB);
    const limit = Math.min(filter.limit ?? 200, 2000);
    const out: MovementRow[] = [];

    for (let i = rows.length - 1; i >= 1 && out.length < limit; i--) {
      const r = rows[i] ?? [];
      const item = String(r[TX.itemName] ?? '').trim();
      if (!item) continue;

      const row = {
        rowNumber: i + 1,
        /* Left as it came: a serial number for a real date, a string for a
           hand-typed one. Whoever reads it decides, because turning it into
           text here would lose the only reliable form. */
        date: r[TX.date] ?? '',
        item,
        nationalOrder: String(r[TX.nationalOrder] ?? '').trim(),
        globalOrder: String(r[TX.globalOrder] ?? '').trim(),
        patch: String(r[TX.patch] ?? '').trim(),
        stockIn: num(r[TX.stockIn]),
        stockOut: num(r[TX.stockOut]),
        warehouse: String(r[TX.warehouse] ?? '').trim(),
        location: String(r[TX.location] ?? '').trim(),
        kind: String(r[TX.kind] ?? '').trim(),
        enteredBy: String(r[TX.enteredBy] ?? '').trim(),
      };

      if (filter.item && loose(row.item) !== loose(filter.item)) continue;
      if (filter.warehouse && row.warehouse !== filter.warehouse) continue;
      if (filter.kind && row.kind !== filter.kind) continue;
      /*
       * Matched without the hash on either side.
       *
       * The ledger holds `#10168`, as Shopify names orders, and somebody
       * looking for it types `10168` — so an exact comparison found
       * nothing and the movement looked as though it had never been
       * logged.
       */
      if (filter.order) {
        const want = filter.order.trim().replace(/^#/, '').toLowerCase();
        const a = String(row.nationalOrder ?? '').trim().replace(/^#/, '').toLowerCase();
        const b = String(row.globalOrder ?? '').trim().replace(/^#/, '').toLowerCase();
        if (a !== want && b !== want) continue;
      }
      if (filter.patch && row.patch !== filter.patch) continue;

      out.push(row);
    }

    return out;
  }

  /**
   * The next Receiving serial.
   *
   * `R.O 001`, `R.O 002`, … taken from the highest already in the Patch
   * column of a Receiving row, plus one. Handed out here rather than typed on
   * the screen, because two people receiving at the same moment would
   * otherwise both pick the same number — and the duplicate check would then
   * refuse the second one for a reason neither of them caused.
   *
   * Read from the sheet every time, never cached: a cached serial is a
   * serial two postings can share.
   */
  async nextReceivingSerial(): Promise<string> {
    const rows = await this.sheet.read(TX_TAB);
    let highest = 0;
    let width = 3;

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      if (String(r[TX.kind] ?? '').trim() !== 'Receiving') continue;

      const patch = String(r[TX.patch] ?? '').trim();
      const m = patch.match(/^R\.O\s*(\d+)$/i);
      if (!m) continue;

      const n = Number(m[1]);
      if (Number.isFinite(n) && n > highest) {
        highest = n;
        /* Keep whatever padding the sheet already uses, so a run of R.O 001
           does not suddenly become R.O 1000 at the thousandth. */
        width = Math.max(width, m[1].length);
      }
    }

    return `R.O ${String(highest + 1).padStart(width, '0')}`;
  }

  /**
   * The next patch number for a kind — the ledger's own `nextPatch_`.
   *
   * Moved here from `WarehouseOrdersService`, which read the Transactions
   * tab directly to work it out. That was a sheet read inside a write
   * service: with writes switched to PostgreSQL the orders screen would have
   * gone on asking the sheet for its patch number while posting the rows
   * somewhere else, and the two sequences would have drifted apart
   * immediately. It is a read, so it belongs behind the reader and follows
   * the read switch like everything else.
   */
  async nextPatch(kind: string): Promise<string> {
    const rows = await this.sheet.read(TX_TAB);
    const want = String(kind ?? '').trim().toLowerCase();
    let highest = 0;
    let width = 0;

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] ?? [];
      /* Plain numbers only: `R.O 007` is a receiving serial and belongs to
         a different sequence. */
      const m = String(r[TX.patch] ?? '').trim().match(/^(\d+)$/);
      if (!m) continue;
      if (String(r[TX.kind] ?? '').trim().toLowerCase() !== want) continue;

      const n = Number(m[1]);
      if (Number.isFinite(n) && n > highest) {
        highest = n;
        width = Math.max(width, m[1].length);
      }
    }

    const next = String(highest + 1);
    /* Keep the existing padding, if the sheet uses any. */
    return width > next.length ? next.padStart(width, '0') : next;
  }

  /**
   * Whether this reference has already been posted.
   *
   * The ledger is the only place that can answer this: HUB's queue knows what
   * HUB sent, and somebody typing a row straight into the sheet is both
   * allowed and common.
   *
   * Scoped to the kind, because the same order number legitimately appears as
   * a `NEW ORDER` and later as a `Return`.
   */
  async alreadyPosted(
    dupBy: 'order' | 'patch', reference: string, kind: string,
  ): Promise<PriorPosting | null> {
    const ref = reference.trim();
    if (!ref) return null;

    const columns = dupBy === 'patch'
      ? [TX.date, TX.itemName, TX.patch, TX.kind, TX.enteredBy]
      : [TX.date, TX.itemName, TX.nationalOrder, TX.globalOrder, TX.kind, TX.enteredBy];
    const values = await this.sheet.readColumns(
      TX_TAB, columns.map((column) => String.fromCharCode(65 + column)));
    const [dates, items, ...referencesAndDetails] = values;
    const patch = dupBy === 'patch' ? referencesAndDetails[0] : null;
    const nationalOrder = dupBy === 'order' ? referencesAndDetails[0] : null;
    const globalOrder = dupBy === 'order' ? referencesAndDetails[1] : null;
    const kindValues = dupBy === 'patch'
      ? referencesAndDetails[1]
      : referencesAndDetails[2];
    const enteredBy = dupBy === 'patch'
      ? referencesAndDetails[2]
      : referencesAndDetails[3];
    const length = Math.max(...values.map((column) => column?.length ?? 0));

    for (let i = length - 1; i >= 1; i--) {
      if (String(kindValues?.[i] ?? '').trim() !== kind) continue;

      const hit = dupBy === 'patch'
        ? String(patch?.[i] ?? '').trim() === ref
        : String(nationalOrder?.[i] ?? '').trim() === ref
          || String(globalOrder?.[i] ?? '').trim() === ref;

      if (hit) {
        return {
          rowNumber: i + 1,
          date: String(dates?.[i] ?? ''),
          item: String(items?.[i] ?? '').trim(),
          enteredBy: String(enteredBy?.[i] ?? '').trim(),
        };
      }
    }
    return null;
  }
}

/**
 * An item name with its spacing normalised, for matching only.
 *
 * The catalogue's Description is a formula joining three cells, and a
 * trailing space in any of them produces a double space in the name. 216
 * items have one. Matching on the raw string would make an item fail to find
 * its own balances.
 */
function loose(name: string): string {
  return String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** A sheet cell that should be a number. Blank and junk both mean zero. */
function num(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}