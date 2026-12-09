/**
 * The original warehouse workbook, read-only, for the migration scripts.
 *
 * PostgreSQL has been the Warehouse's only source of truth since the cutover
 * on 9 December 2026. Nothing in the running application constructs this: it
 * is in no `providers` list, no controller and no service, and the one-off
 * commands under `migration/` that read the old workbook are its only
 * callers.
 *
 * **It cannot write.** `append`, `appendRows`, `write`, `safe` and the room
 * management behind them are deleted, along with the queue and the worker
 * that drove them, and the only scope it asks Google for is
 * `spreadsheets.readonly`. A read-only client used to be a constructor
 * flag; it is now the only kind there is.
 *
 * Its own connection and its own service account, separate from Finance:
 * they are different documents owned by different teams, and Finance's
 * `SHEETS_*` integration is untouched by any of this.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { google, sheets_v4 } from 'googleapis';
import { ITEMS_TAB } from './tabs';

/*
 * Read here rather than from `common/config`.
 *
 * The Warehouse Sheets block is gone from the application's configuration,
 * because configuration is what the application is wired by and the
 * application is not wired to a spreadsheet any more. These two values are
 * for a command somebody runs by hand, so they are read where that command
 * runs and nowhere else.
 */
const SPREADSHEET_ID = () => (process.env.WAREHOUSE_SPREADSHEET_ID ?? '').trim();
const SERVICE_ACCOUNT_KEY = () => (process.env.WAREHOUSE_SA_KEY_B64 ?? '').trim();

/** Raised when the connection is switched off deliberately. */
export class WarehouseSheetOffError extends Error {
  readonly sheetOff = true;
}

/** Raised when a tab's columns are not where they were. */
export class WarehouseSheetShapeError extends Error {
  readonly shapeMismatch = true;
}

@Injectable()
export class WarehouseSheetClient {
  private readonly log = new Logger('WarehouseSheet');
  private api: sheets_v4.Sheets | null = null;

  /**
   * The header row is not always row 1.
   *
   * `Creating New Item` puts its headers on row 2 and leaves row 1 blank, and
   * reading from row 1 there gives a row of empty strings and an item
   * catalogue that silently comes back with no columns.
   */
  private static readonly HEADER_ROW: Record<string, number> = {
    'Creating New Item': 2,
  };

  /**
   * Which column says whether a row holds real data.
   *
   * It has to be one a person fills in, never one the sheet computes: both
   * these tabs carry formulas copied thousands of rows past their last
   * entry, and probing one of those would report the bottom of the prepared
   * block as the end of the data.
   *
   * The ledger's A is its date — the same column the Apps Script walks up,
   * with the comment "rows below are pre-filled formulas". The catalogue's B
   * is Colour: A there is `=H{row}` and is filled all the way down.
   */
  private static readonly PROBE_COLUMN: Record<string, string> = {
    'Scarves Inventory': 'A',
    'Creating New Item': 'B',
  };

  get configured(): boolean {
    /* The id may come from the override, so it is `this.id` that has to be
       present — not the configured one. A migration run pointed at the Real
       Sheet needs no `WAREHOUSE_SPREADSHEET_ID` set at all. */
    return !!(this.id && SERVICE_ACCOUNT_KEY());
  }

  private client(): sheets_v4.Sheets {
    if (this.api) return this.api;
    if (!this.configured) {
      throw new WarehouseSheetOffError(
        'The warehouse spreadsheet is not configured on this server.');
    }

    /* The whole service-account JSON, base64-encoded. A PEM key is
       multi-line, and in an env file its newlines arrive as the two
       characters \ and n — the signature then fails with an error about the
       key format that sends people looking at sharing permissions instead. */
    let creds: any;
    const decoded =
      Buffer.from(SERVICE_ACCOUNT_KEY(), 'base64').toString('utf8');
    try {
      creds = JSON.parse(decoded);
    } catch {
      /* Says which of the two things is wrong, because the bare parse error
         names a character position in a value nobody can see. The usual cause
         is a key copied into `.env` that stopped at the first newline, which
         decodes to a prefix of the JSON and fails exactly here. */
      throw new WarehouseSheetOffError(
        'WAREHOUSE_SA_KEY_B64 does not decode to the service-account JSON '
        + `(${decoded.length} bytes decoded). It must be the whole key file, `
        + 'base64-encoded in one line.');
    }
    if (!creds?.client_email || !creds?.private_key) {
      throw new WarehouseSheetOffError(
        'WAREHOUSE_SA_KEY_B64 decoded to JSON with no client_email or '
        + 'private_key in it. It must be the service-account key file itself.');
    }

    const auth = new google.auth.JWT({
      email: creds.client_email,
      key: creds.private_key,
      /*
       * A read-only client asks Google for a read-only token.
       *
       * The guards on `appendRows` and `write` below are the ones that
       * produce a sensible error, but they are guards in our own code and
       * a future call site could be added below them. This is the one that
       * holds whatever the code does: a token minted for
       * `spreadsheets.readonly` cannot write, and Google refuses it at the
       * API rather than trusting us to. There is no other scope to ask for
       * now. The migration reads the Real workbook and must never write to
       * it; this is the second of the two things that make that true
       * rather than intended, the first being that no method on this class
       * can send anything.
       */
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    });

    return (this.api = google.sheets({ version: 'v4', auth }));
  }

  /**
   * Which workbook this client reads.
   *
   * Normally the configured one. The migration commands can point a client at
   * a different workbook for one run — which is how the Real Sheet is read at
   * backfill time without changing the deployment's configuration, and
   * without the running application ever reading anything but its own.
   *
   * Set once at construction and never afterwards: a client that could be
   * re-pointed mid-run is one that could read half of each workbook.
   */
  private readonly overrideId: string | null;

  /**
   * `@Optional()` because Nest cannot resolve a `string`.
   *
   * The parameter exists for the migration commands, which construct a
   * client by hand and point it at another workbook for one run. Nest
   * constructs this one too, from the module's providers, and with
   * `emitDecoratorMetadata` on it sees a parameter of type `String` and
   * looks for a provider called `String`. There is none, so the whole
   * module fails to start — *"Nest can't resolve dependencies of the
   * WarehouseSheetClient (?)"* — and the server never comes up.
   *
   * Nothing caught that, because every suite runs under `tsx`, which does
   * not emit the metadata at all. `warehouse-wiring.test.ts` compiles first
   * for exactly this reason.
   */
  /*
   * The second constructor parameter was `readOnly`, and it is gone,
   * because there is nothing left for it to switch off. Still accepted and
   * ignored so the migration commands that pass `true` keep working
   * unchanged — they were asking for what this class now always is.
   */
  constructor(@Optional() spreadsheetId?: string, @Optional() _readOnly?: boolean) {
    this.overrideId = spreadsheetId?.trim() || null;
  }

  /** The workbook id in use, for a run to record alongside what it read. */
  get spreadsheetId(): string { return this.id; }

  private get id(): string {
    return this.overrideId ?? SPREADSHEET_ID();
  }

  /** Where a tab's headers live. */
  headerRow(tab: string): number {
    return WarehouseSheetClient.HEADER_ROW[tab] ?? 1;
  }

  /**
   * Which tabs this spreadsheet actually has, and how tall each grid is.
   *
   * For the migration extractor, which reads the workbook rather than one
   * known tab: it has to discover what is there rather than assume the
   * twenty names this code happens to know. That matters in both directions
   * — a tab somebody renamed is reported instead of read as empty, and the
   * roll catalogue's two spellings (`Rolls Summury` is the live one) are
   * resolved against the file rather than guessed.
   *
   * `rowCount` is the grid's height, not the count of rows carrying data. It
   * is the extractor's upper bound for windowed reads; where the data stops
   * is decided per row, because both big tabs carry formulas pre-filled
   * thousands of rows below their last entry.
   */
  async tabs(): Promise<Array<{ title: string; rowCount: number }>> {
    const meta = await this.client().spreadsheets.get({
      spreadsheetId: this.id,
      fields: 'sheets(properties(title,gridProperties/rowCount))',
    });
    return (meta.data.sheets ?? []).map((s) => ({
      title: String(s.properties?.title ?? ''),
      rowCount: Number(s.properties?.gridProperties?.rowCount ?? 0),
    })).filter((s) => !!s.title);
  }

  /**
   * Every value in a tab, as rows of strings, headers included.
   *
   * `UNFORMATTED_VALUE` so a quantity comes back as a number rather than as
   * whatever the cell's display format made of it, and `FORMULA` is not used
   * — most of the catalogue's columns are formulas, and what matters is what
   * they currently evaluate to.
   */
  async read(tab: string, range?: string): Promise<any[][]> {
    const res = await this.client().spreadsheets.values.get({
      spreadsheetId: this.id,
      range: range ? `${tab}!${range}` : tab,
      valueRenderOption: 'UNFORMATTED_VALUE',
      dateTimeRenderOption: 'FORMATTED_STRING',
    });
    return (res.data.values ?? []) as any[][];
  }

  /** Read a small set of whole columns in one Sheets request. */
  async readColumns(tab: string, columns: string[]): Promise<any[][]> {
    const res = await this.client().spreadsheets.values.batchGet({
      spreadsheetId: this.id,
      ranges: columns.map((column) => `${tab}!${column}:${column}`),
      valueRenderOption: 'UNFORMATTED_VALUE',
      dateTimeRenderOption: 'FORMATTED_STRING',
    });
    return (res.data.valueRanges ?? []).map((range) =>
      (range.values ?? []).map((row) => row[0] ?? ''));
  }

  /** A tab's header row, trimmed. */
  async readHeader(tab: string): Promise<string[]> {
    const row = this.headerRow(tab);
    const values = await this.read(tab, `${row}:${row}`);
    return (values[0] ?? []).map((h) => String(h ?? '').trim());
  }

  /**
   * Check a tab's columns are where this code expects them.
   *
   * Called before the first write to a tab in each process. If somebody has
   * inserted a column, a quantity would otherwise land in the warehouse
   * column and a warehouse name in the quantity column — and the sheet would
   * accept both without complaint.
   *
   * Refusing to write is the right answer: the movement stays queued, and
   * somebody looks at the sheet.
   */
  async assertShape(tab: string, expected: Record<string, number>): Promise<void> {
    const header = await this.readHeader(tab);
    const wrong: string[] = [];

    for (const [name, index] of Object.entries(expected)) {
      const found = String(header[index] ?? '').trim().toLowerCase();
      if (found !== name.trim().toLowerCase()) {
        wrong.push(`column ${colName(index)} should be "${name}" but is "${header[index] ?? ''}"`);
      }
    }

    if (wrong.length) {
      throw new WarehouseSheetShapeError(
        `The "${tab}" tab does not have the columns this expects — `
        + `${wrong.join('; ')}. Nothing was written.`);
    }
  }

  /*
   * There is no `append`, no `appendRows`, no `write` and no `safe`.
   *
   * They were deleted with the rest of the Warehouse Sheets runtime, along
   * with `ensureRoom` and `lastDataRow`, which existed to find the place a
   * write should go. The guarantee that this client cannot touch the Real
   * workbook is now structural rather than a flag somebody has to
   * remember to pass: there is no method here that sends anything to
   * Google, so no caller can be handed one by mistake.
   */
}

/** 0 -> A, 25 -> Z, 26 -> AA. For telling somebody which column moved. */
function colName(index: number): string {
  let n = index, out = '';
  do { out = String.fromCharCode(65 + (n % 26)) + out; n = Math.floor(n / 26) - 1; }
  while (n >= 0);
  return out;
}