/**
 * Which tabs the extractor reads, and how it tells a row from a blank.
 *
 * The inventory is here rather than inside the extractor because it is the
 * part somebody will have to check against the real workbook, and it should be
 * readable without reading the extraction machinery around it.
 *
 * Two tabs are deliberately absent, and their absence is the point: `Rolls
 * Tracker` and `Rolls Receipts` are not data. Both are rebuilt from the other
 * tabs after every write, by `refreshReadingTabs`, so extracting them would
 * import a derived view as though it were a record and give the reconciliation
 * a second copy of figures to disagree with. They become database views at
 * cutover and are never written again.
 */

/**
 * Two different questions, which the first version of this file ran together
 * and got wrong against the real workbook.
 *
 *   `probe`        does this row have the value that identifies it?
 *   `substantive`  does this row carry anything anybody has to account for?
 *
 * Keeping them apart is what separates the three cases a big tab actually
 * holds. A row with its probe is data. A row with no probe but real content is
 * a decision — a movement with no date is something somebody must look at, and
 * dropping it would be exactly the silent loss this migration is built to
 * avoid. A row with neither is the pre-filled block, and there are tens of
 * thousands of those.
 *
 * The first attempt asked only "is any column a person could type in
 * non-blank", and against the Test Sheet that quarantined 26,502 of the
 * ledger's 62,023 rows — because columns H and O are not blank down there at
 * all. H evaluates to `false` and O to the last data-entry name, copied the
 * whole way down. A column being one a person *can* type in says nothing about
 * whether the sheet is also filling it in.
 *
 * So `substantive` is deliberately narrow: the columns that make a row mean
 * something, not the columns somebody might have touched. For the ledger that
 * is the item, the quantities and the place — which is what `balances()`
 * actually reads — and not references or metadata.
 *
 * Column indexes are 0-based, as `sheets/tabs.ts` holds them.
 */
export interface ExtractTab {
  /** The tab's name in the workbook. */
  tab: string;
  /** Other spellings the live file is known to use, tried in order. */
  aliases?: string[];
  /**
   * The column that says which row this is: one somebody types, never one the
   * sheet computes. The client's own PROBE_COLUMN makes the same choice for
   * the same reason — probing a formula column reports the bottom of the
   * prepared block as the end of the data.
   */
  probe?: number;
  /**
   * The columns that make this row worth accounting for.
   *
   * Only consulted when the probe is missing, to tell an abandoned row from a
   * pre-filled one. Omitted means every column counts, which is right for the
   * tabs that carry no formulas beneath their data.
   */
  substantive?: number[];
  /**
   * Whether a workbook that does not have this tab is still complete.
   *
   * The application wrote its own tabs into whichever workbook it ran
   * against, and it ran against the Test copy. The Real workbook —
   * `WoRood Warehouse 2026 - Part 2`, the one being backfilled — is the
   * manual operational book and has never had them. Marking them optional
   * is not a relaxation: a run against the Real workbook is genuinely
   * complete without them, and calling it INCOMPLETE trained the operator
   * to ignore the one word that is supposed to stop a backfill.
   *
   * They stay in the list because the Test workbook still holds them and
   * reading it is how the old application workflow is understood.
   */
  optional?: boolean;
  /** Why this tab is being taken, for the operator reading the log. */
  note: string;
}

export const TABS_TO_EXTRACT: ExtractTab[] = [
  /* ------------------------------------------------------- the ledger -- */
  {
    tab: 'Scarves Inventory',
    /* A is the date, the column the Apps Script itself walks up with the
       comment "rows below are pre-filled formulas". */
    probe: 0,
    /*
     * Item, stock in, stock out, warehouse, location, kind.
     *
     * What makes a row a movement: the thing that moved, how much of it, and
     * where. `balances()` reads the item and the quantities; the place is what
     * a balance is per. A row holding none of these moves no stock whatever
     * else is on it.
     *
     * Not column H (`ch_po`) and not column O (`Data Entry By`): both are
     * non-blank throughout the pre-filled block in the live workbook, H as
     * `false` and O as a name copied down. Not the patch or the order numbers
     * either — a reference with nothing to reference is not a movement.
     */
    substantive: [1, 8, 9, 10, 11, 12],
    note: 'the ledger: every movement, all history',
  },

  /* ----------------------------------------------------- the catalogue -- */
  {
    tab: 'Creating New Item',
    /* B is Colour. A is `=H{row}` and is filled all the way down. */
    probe: 1,
    /* Colour, Kind and Material — the three cells that are actually typed and
       from which the sheet computes the code, the description and the group.
       An item is those three; everything else on the row is derived from
       them. */
    substantive: [1, 2, 3],
    note: 'the item catalogue — the ledger joins to it by name alone',
  },
  { tab: 'Keys', note: 'the three coding tables an item code is built from' },

  /* ------------------------------------------------- the opening position -- */
  /*
   * The agreed stock, and the reason this tab exists in this list at all.
   *
   * Opening balances are no longer reconstructed by replaying the ledger;
   * they are taken from here, because this is the figure the warehouse has
   * agreed and signed off. Replaying history and taking this tab are two
   * different numbers -- the ledger says WH-02 holds 26,739 and this tab says
   * 28,689 -- and the tab is the one the business stands behind.
   *
   * THE NAME HAS A LEADING SPACE AND IS PLURAL. It is ` Warehouses Summury`,
   * not `Warehouse Summury`. Written exactly as the workbook spells it,
   * because `tabs()` matches on the title and a tidied-up name silently
   * reads nothing. The aliases cover the spellings somebody is most likely
   * to rename it to.
   *
   * No `probe`. Every column on this tab is a formula -- column A is a
   * VLOOKUP and the 18 rows below the data evaluate to `#N/A` -- so there is
   * no column a person types that could mark a row as real. Extracting all
   * 350 rows and letting the importer discard the `#N/A` ones is the honest
   * version: they are visible in staging and counted in the report, rather
   * than dropped here where nobody would know how many there had been.
   */
  {
    tab: ' Warehouses Summury',
    aliases: ['Warehouses Summury', ' Warehouse Summury', 'Warehouse Summury'],
    note: 'the agreed opening stock, by item and warehouse location',
  },

  /* ---------------------------------------------------------- reference -- */
  {
    tab: 'Rolls Summury',
    /* The tab name is misspelled in the live workbook. The reader accepts
       either spelling and so does this. */
    aliases: ['Rolls Summary'],
    note: 'the roll catalogue — fabrics, not items',
  },
  { tab: 'Rolls Settings', optional: true, note: 'planning constants and the monthly figures' },

  /* ------------------------------------------------ the manual rolls book -- */
  /*
   * These two are the rolls domain as the warehouse actually kept it, and
   * neither was in this list before. They are not application tabs and
   * their names do not match any, which is exactly why they were missed:
   * the list was built from what the application writes rather than from
   * what the workbook holds.
   *
   * Between them they carry 1,910 substantive rows in the Real workbook
   * against 2 rows of `Workshop` in the Test copy. Leaving them out would
   * drop the whole fabric history on the floor.
   *
   * They join on the roll code: `Workshop` column B is the same code that
   * `Rolls Inventory` carries, so the job order and the metres it consumed
   * can be reconciled against each other rather than taken on trust.
   */
  {
    tab: 'Rolls Inventory',
    /* A is the date somebody typed. Columns W onwards are a side block of
       dropdown lookups, not part of the movement, so they are not
       substantive — a row carrying only those is a picker list, not a
       receipt. */
    probe: 0,
    substantive: [1, 2, 4, 5],
    note: 'the fabric ledger — metres in and out, by roll and job order',
  },
  {
    tab: 'Workshop',
    /* A is the job order serial, WS0125 and up. Typed, never computed. */
    probe: 0,
    substantive: [2, 5, 7, 8],
    note: 'one row per job order as the workshop kept it, with its grades, waste and variance',
  },

  /* -------------------------------------------------------------- rolls -- */
  { tab: 'Rolls Register', optional: true, note: 'one row per physical roll of fabric' },
  { tab: 'Rolls Workshop', optional: true, note: 'one row per job order' },
  { tab: 'Rolls Batches', optional: true, note: 'what the workshop reported, batch by batch' },
  { tab: 'Rolls Plan Log', optional: true, note: 'what changed in the plan, and what it was before' },
  { tab: 'Rolls Events', optional: true, note: 'every action in the rolls cycle, append-only' },

  /* ---------------------------------------------------- workshop stages -- */
  { tab: 'Rolls Stages', optional: true, note: 'cutting, one row per job order' },
  { tab: 'Rolls Lots', optional: true, note: 'one row per lot of metres released from cutting' },

  /* ------------------------------------------------------------ quality -- */
  {
    tab: 'QC Batches',
    optional: true,
    note: 'quality chain of custody — lines and state are JSON strings',
  },

  /* --------------------------------------------------------- operations -- */
  { tab: 'Return Issues', optional: true, note: 'a return that did not match its order' },
  { tab: 'Patch Log', optional: true, note: 'batch sheets printed and sent out' },
  { tab: 'Batch Comments', optional: true, note: 'the conversation on a patch' },
  {
    tab: 'App Approvals',
    optional: true,
    /*
     * Taken even though `wh_approvals` already exists in Postgres (0047).
     *
     * That table is the one the module writes to now; it is not where the
     * sheet's own approval history lives, and an edit approved in 2025 is a
     * record of who authorised a change to stock. §6a is explicit that all
     * available history is migrated, and an approval trail with a hole in it
     * where the old system was is not an approval trail.
     *
     * Extraction is raw, so no column map is needed and none exists — the tab
     * predates the Postgres table and `tabs.ts` never had to read it.
     */
    note: 'edit and delete approvals, as the sheet recorded them',
  },

  /* ------------------------------------------------ documents and audit -- */
  { tab: 'Documents Register', optional: true, note: 'handover papers' },
  { tab: 'Print Documents', optional: true, note: 'every printed paper, by serial' },
  { tab: 'App Audit Log', optional: true, note: 'one row per block of ledger rows written' },
  { tab: 'App Change Log', optional: true, note: 'who created, edited or deleted what, and who approved it' },
];

/**
 * Rebuilt from the tabs above on every write, so not data.
 *
 * Named rather than merely omitted, so that somebody counting tabs against the
 * workbook finds the two that are missing accounted for instead of assuming an
 * oversight.
 */
export const DERIVED_TABS = ['Rolls Tracker', 'Rolls Receipts'];
