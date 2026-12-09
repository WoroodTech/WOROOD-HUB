/**
 * Where everything is in the warehouse spreadsheet.
 *
 * Read out of the file itself rather than from the Apps Script's comments:
 * the two had already drifted apart in places. Each map is checked against
 * the tab's real header row before the first write of a process, so a column
 * somebody inserts is caught rather than silently shifting every value one to
 * the right.
 *
 * Indexes are 0-based, as the API returns them.
 */

/* ======================================== the ledger ======================= */

export const TX_TAB = 'Scarves Inventory';

/**
 * `Scarves Inventory`.
 *
 * Columns past O are formulas the sheet maintains — Group, TOTAL IN/OUT,
 * Month, Week — and are never written from here. `Balance` (N) is a formula
 * too: writing a number into it would replace the formula for that row and
 * break every row below that refers to it.
 *
 * **`NOTES` (Q) is the exception, and was wrongly listed among them.** It is
 * free text somebody types: the live tab holds `Warehouse Badr`,
 * `photo shoot استلام`, `staff-outlet`, `Duplicate` and `PENDIND MARIPOZA` —
 * the last two being the warehouse's own flag on rows it doubts, and the
 * misspelling being the proof no formula produced it. It is read here and
 * imported, because losing it loses the only place staff annotate a movement.
 * It is still never *written* back to the sheet by this code.
 */
export const TX = {
  date: 0,            // A
  itemName: 1,        // B
  chPoint: 2,         // C  — local checkpoint
  nationalOrder: 3,   // D
  chPointGlobal: 4,   // E
  globalOrder: 5,     // F
  patch: 6,           // G
  chPo: 7,            // H
  stockIn: 8,         // I
  stockOut: 9,        // J
  warehouse: 10,      // K
  location: 11,       // L
  kind: 12,           // M  — Tr. Kind
  // N is the Balance formula. Deliberately absent: see above.
  enteredBy: 14,      // O
  // P is the Group formula.
  notes: 16,          // Q  — free text, typed. See the note above.
} as const;

/** The headers `assertShape` checks before writing a ledger row. */
export const TX_SHAPE: Record<string, number> = {
  'Date': TX.date,
  'Item Name': TX.itemName,
  'Ch. Point_': TX.chPoint,
  'National Order #': TX.nationalOrder,
  'Ch. Point Global': TX.chPointGlobal,
  'Global Order #': TX.globalOrder,
  'NOTES': TX.notes,
  'Patch Nu.': TX.patch,
  'Stock In': TX.stockIn,
  'Stock Out': TX.stockOut,
  'Warehouse': TX.warehouse,
  'Location': TX.location,
  'Tr. Kind': TX.kind,
  'Data Entry By': TX.enteredBy,
};

/* ======================================== the catalogue =================== */

export const ITEMS_TAB = 'Creating New Item';

/**
 * `Creating New Item`.
 *
 * Its header row is row 2, not row 1 — row 1 is blank. Reading from row 1
 * gives a row of empty strings and a catalogue that comes back with no
 * columns at all, which looks like an empty sheet rather than a wrong read.
 *
 * Only three columns are ever written: Color, Products Kind, Material. The
 * codings, the Item Code, the Description, the Group and the QR formula are
 * all computed by the sheet from those three. Writing any of them from here
 * would replace a formula with a value and stop the next row working.
 */
export const ITEMS = {
  itemCodeMirror: 0,  // A — =H{row}
  color: 1,           // B  ← written
  kind: 2,            // C  ← written
  material: 3,        // D  ← written
  colorCode: 4,       // E — VLOOKUP into Keys
  kindCode: 5,        // F — VLOOKUP into Keys
  materialCode: 6,    // G — VLOOKUP into Keys
  itemCode: 7,        // H — =E&F&G
  description: 8,     // I — =B&" "&C&" "&D   (this is the item's name in the ledger)
  group: 9,           // J — =C&" "&D
  qr: 10,             // K — an IMAGE() formula
  location: 11,       // L
} as const;

export const ITEMS_SHAPE: Record<string, number> = {
  'Color': ITEMS.color,
  'Products Kind': ITEMS.kind,
  'Material': ITEMS.material,
  'Item Code': ITEMS.itemCode,
  'Description': ITEMS.description,
  'Group': ITEMS.group,
};

/** The three coding tables an item's code is built from. */
export const KEYS_TAB = 'Keys';
export const KEYS = {
  colorName: 0, colorCode: 1,       // A, B
  kindName: 3, kindCode: 4,         // D, E
  materialName: 6, materialCode: 7, // G, H
} as const;

/* ======================================== rolls =========================== */

export const ROLLS_REGISTER_TAB = 'Rolls Register';
export const ROLLS_REGISTER = {
  rollId: 0, rollCode: 1, rollName: 2, ctn: 3, meters: 4,
  received: 5, receivedBy: 6, status: 7,
  planPriority: 8, plannedDate: 9, planNote: 10,
  operationOrder: 11, issued: 12, expectedUnits: 13, note: 14, poNumber: 15,
} as const;

/**
 * `Rolls Register` — one row per physical roll of fabric.
 *
 * A roll moves Received → Planned → Issued → Reported → Delivered → Closed,
 * and the status column is the only thing that says where it is. Columns past
 * P are the sheet's own and are not written from here.
 */
export const ROLLS_REGISTER_SHAPE: Record<string, number> = {
  'Roll ID': 0, 'Roll Code': 1, 'CTN': 3, 'Meters': 4,
  'Status': 7, 'Operation Order': 11,
};

export const ROLLS_LEDGER_TAB = 'Rolls Inventory';

/**
 * `Rolls Inventory`, headers on row 2, data from row 3.
 *
 * Two things about this tab mislead on sight and are worth stating once.
 *
 * **Column G is headed `Warehouse` and holds a fabric group** -- `Modal
 * Cotton`, `Bamboo`, `RTW`, 896 rows between the three of them. There is no
 * WH-04 anywhere in it. It is which fabric store the roll sits in, not a
 * warehouse in the `wh_warehouses` sense, and reading it as one would invent
 * three warehouses that do not exist.
 *
 * **Columns W onward are a dropdown lookup block, not part of the row.** Row
 * 3 carries `Rosalie Blush Roll` in column B and `Emerald Queen Roll` in
 * column X; they have nothing to do with each other. W/X and Y/Z are the
 * code-to-name lists the data-validation dropdowns read, and AB is the list
 * of transaction kinds -- which is how we know `Return` and `Open Balance`
 * are allowed words even though no row has yet used either.
 */
export const ROLLS_LEDGER = {
  date: 0,          // A
  rollName: 1,      // B  -- matches `Rolls Summury` column C
  ctn: 2,           // C  -- the carton number painted on the roll
  jobOrder: 3,      // D  -- WS0125, matching `Workshop` column A
  metresIn: 4,      // E
  metresOut: 5,     // F
  group: 6,         // G  -- headed Warehouse; see above
  location: 7,      // H  -- empty on all 896 rows
  kind: 8,          // I  -- Receiving | New Job Order
  // J is the Balance formula, N/O are TOTAL IN/OUT, P/Q are Month/Week.
  enteredBy: 10,    // K
  voucher: 11,      // L  -- Rolls Issuance Voucher No.; empty on all 896 rows
  notes: 12,        // M
} as const;

export const ROLLS_LEDGER_SHAPE: Record<string, number> = {
  'Date': ROLLS_LEDGER.date,
  'Item Name': ROLLS_LEDGER.rollName,
  'CTN Num.': ROLLS_LEDGER.ctn,
  'Job Order Num': ROLLS_LEDGER.jobOrder,
  'Warehouse': ROLLS_LEDGER.group,
  'Tr. Kind': ROLLS_LEDGER.kind,
  'Data Entry By': ROLLS_LEDGER.enteredBy,
  'NOTES': ROLLS_LEDGER.notes,
};

/** The two kinds the 896 rows actually use. */
export const ROLLS_LEDGER_RECEIVING = 'Receiving';
export const ROLLS_LEDGER_ISSUE = 'New Job Order';

export const WORKSHOP_TAB = 'Workshop';

/**
 * `Workshop`, one row per job order. Headers on row 1 -- mostly.
 *
 * Columns C to U carry bilingual headers. **Columns A and B do not**: row 1
 * holds `WS0317` and `WS0313`, two serials somebody parked in the corner of
 * the sheet. So the header row cannot be checked by shape the way every
 * other tab's can, and the transform reads from row 2 regardless.
 *
 * ## 315 job orders, not 1,014
 *
 * Rows 2 to 316 are real. Rows 317 to 1,015 are **pre-allocated empty
 * serials** -- `WS0440` through `WS1138`, every other cell either blank, the
 * letter `M`, or `#N/A ()` where a lookup has nothing to look up. They are
 * the next seven hundred numbers waiting to be used, and importing them would
 * put seven hundred phantom job orders on the Workshop screen.
 *
 * They are told apart by having no status, which is the one column every real
 * row fills.
 */
export const WORKSHOP = {
  serial: 0,            // A  -- WS0125
  rollCode: 1,          // B  -- 74AB01, a `Rolls Summury` SKU Code
  productName: 2,       // C
  group: 3,             // D  -- Printed Cotton | Plain Bamboo | Innercap Bamboo
  description: 4,       // E  -- Arabic, the colourway and piece count
  fabricDate: 5,        // F
  status: 6,            // G  -- Arabic; see WORKSHOP_STATUS_ALIASES
  rollCount: 7,         // H
  rollLength: 8,        // I  -- "200M"; the unit is in the cell
  expectedUnits: 9,     // J
  gradeA: 10,           // K
  gradeB: 11,           // L
  fabricationWaste: 12, // M
  materialWaste: 13,    // N
  dryClean: 14,         // O
  variance: 15,         // P
  // Q, R, S are percentage formulas over the columns above.
  deliveredOn: 19,      // T
  notes: 20,            // U
} as const;

/**
 * `Rolls Summury` — the roll catalogue, read only.
 *
 * Column A is the code and **column C** the name, and the Apps Script refuses
 * a receiving line whose code is not in it (`Unknown roll code`). The portal
 * offered a free-text box backed by whatever names were already in the
 * register instead, so a typo became a new roll and the code never got
 * written at all. The tab name is misspelled in the live sheet; the reader
 * accepts either spelling.
 *
 * Column B is `SKU Group` and names the family, not the roll: four values —
 * "Printed Cotton", "Plain Bamboo", "Innercap Bamboo", "RTW" — across the
 * whole catalogue. Reading it as the name is what `catalogue()` used to do,
 * and it is recorded here rather than only in the service because the headers
 * are the evidence: `SKU Code`, `SKU Group`, `Roll SKU`.
 */
export const ROLLS_CATALOGUE_TABS = ['Rolls Summury', 'Rolls Summary'];

/**
 * Where the catalogue's two useful columns are, by header and by position.
 *
 * Both, because they answer different failures. The header is how a reader
 * finds the column after somebody inserts one; the position is all that is
 * left when somebody renames the header instead.
 */
export const ROLLS_CATALOGUE = {
  code: 0,
  group: 1,
  name: 2,
  codeHeader: 'sku code',
  nameHeader: 'roll sku',
} as const;

export const SETTINGS_TAB = 'Rolls Settings';

export const ROLLS_WORKSHOP_TAB = 'Rolls Workshop';
/**
 * `Rolls Workshop` — one row per job order, 26 columns wide.
 *
 * The map stopped at R, which is where the Apps Script's `RL_HEAD.WS` only
 * gets going: S through Z hold what the workshop reported against what the
 * warehouse received, and grade C has a column at each end. Reconciliation
 * was adding A + B and calling it "good pieces", so every job order with C
 * in it looked short by exactly the number of C pieces in it.
 */
export const ROLLS_WORKSHOP = {
  operationOrder: 0, issued: 1, issuedBy: 2, rolls: 3, meters: 4,
  expectedUnits: 5, gradeA: 6, gradeB: 7,
  fabricationWaste: 8, materialWaste: 9, dryClean: 10,
  delivered: 11, deliveredBy: 12, variance: 13, status: 14,
  note: 15, rollIds: 16, flag: 17,
  /* What the workshop itself reported, before the warehouse counted it. */
  workshopTotal: 18, workshopA: 19, workshopB: 20,
  workshopBy: 21, workshopAt: 22, workshopNote: 23, workshopC: 24,
  /* Received grade C, the pair of `gradeA` and `gradeB` above. */
  gradeC: 25,
} as const;

/* ======================================== quality ========================= */

/**
 * `Rolls Batches` — what the workshop reported, batch by batch.
 *
 * One job order can be reported several times as production finishes, which
 * is why this is a tab of its own rather than more columns on the workshop
 * row. The warehouse then receives each batch, and what it counts can differ
 * from what the workshop said — both numbers are kept, side by side, because
 * the difference is the thing anybody looking at this wants to see.
 */
export const ROLLS_BATCHES_TAB = 'Rolls Batches';
export const ROLLS_BATCHES = {
  operationOrder: 0, batch: 1, reportedAt: 2, reportedBy: 3,
  workshopTotal: 4, workshopA: 5, workshopB: 6, workshopC: 7, workshopNote: 8,
  status: 9,
  receivedOn: 10, receivedBy: 11,
  receivedA: 12, receivedB: 13, receivedC: 14, receivingNote: 15,
  flag: 16, workshopGlobal: 17, receivedGlobal: 18, fullyDelivered: 19,
} as const;

export const ROLLS_BATCHES_SHAPE: Record<string, number> = {
  'Operation Order': ROLLS_BATCHES.operationOrder,
  'Batch': ROLLS_BATCHES.batch,
  'Workshop Total': ROLLS_BATCHES.workshopTotal,
  'Status': ROLLS_BATCHES.status,
};

export const QC_TAB = 'QC Batches';
export const QC = {
  serial: 0, created: 1, createdBy: 2, txId: 3,
  status: 4, lines: 5, state: 6, updated: 7,
} as const;

/* ======================================== history ========================= */

export const AUDIT_TAB = 'App Audit Log';

/**
 * `App Audit Log` — one row per block of transaction rows written.
 *
 * The Apps Script writes it on every save and reads it back when something
 * has to be rebuilt: it is the only record of what a transfer contained
 * once the batch that tracked it has gone. Eleven columns, in this order.
 */
export const AUDIT = {
  at: 0, byEmail: 1, by: 2, txId: 3, firstRow: 4,
  kind: 5, reference: 6, items: 7, rows: 8, note: 9, type: 10,
} as const;
export const CHANGE_TAB = 'App Change Log';

/**
 * `App Change Log` — append-only: who created, edited or deleted what, who
 * asked for it, who approved it, and when.
 *
 * The tab was named here and read by nothing, so the two logs the Apps
 * Script shows beside Approvals — what was edited, what was deleted — had no
 * source in the portal at all. An approval that leaves no record of what it
 * changed is not much of a control.
 */
export const CHANGE = {
  at: 0, action: 1, byEmail: 2, enteredBy: 3,
  kind: 4, reference: 5,
  before: 6, after: 7,
  txId: 8,
  createdAt: 9, createdBy: 10,
  requestedBy: 11, approvedBy: 12, approvedAt: 13,
  requestId: 14,
} as const;

export const CHANGE_SHAPE: Record<string, number> = {
  'Time (GMT)': CHANGE.at,
  'Action': CHANGE.action,
  'Done By (email)': CHANGE.byEmail,
  'Tr. Kind': CHANGE.kind,
  'Order # / Patch': CHANGE.reference,
};
/**
 * `Return Issues` — a return that did not match its order.
 *
 * Logged by whoever opened the parcel, with a photo, and closed by the
 * Operations Manager with a comment. The three counts are the point: what
 * was shipped, what came back, and what came back that should not have.
 */
export const RETURN_ISSUES_TAB = 'Return Issues';
export const RETURN_ISSUES = {
  loggedAt: 0, issueId: 1, order: 2, orderType: 3,
  shippedPatch: 4, shippedItems: 5, returnedItems: 6, unexpectedItems: 7,
  warehouse: 8, location: 9,
  enteredBy: 10, enteredByEmail: 11, attachment: 12,
  status: 13, comment: 14, handledBy: 15, handledAt: 16,
  firstRow: 17, rows: 18,
} as const;

export const RETURN_ISSUES_SHAPE: Record<string, number> = {
  'Issue ID': RETURN_ISSUES.issueId,
  'Order #': RETURN_ISSUES.order,
  'Shipped Items': RETURN_ISSUES.shippedItems,
  'Returned Items': RETURN_ISSUES.returnedItems,
  'Status': RETURN_ISSUES.status,
};

/**
 * `Patch Log` — batch sheets printed and sent out.
 *
 * One row per patch, counting how many times it has been sent. A patch sent
 * twice is usually a reprint, and occasionally a mistake worth seeing.
 */
export const PATCH_LOG_TAB = 'Patch Log';
export const PATCH_LOG = {
  patch: 0, firstSent: 1, lastSent: 2,
  sentByEmail: 3, sentBy: 4, timesSent: 5,
  orders: 6, units: 7,
  status: 8, closedBy: 9, closedAt: 10, comments: 11, serial: 12,
} as const;

export const PATCH_LOG_SHAPE: Record<string, number> = {
  'Patch': PATCH_LOG.patch,
  'Times Sent': PATCH_LOG.timesSent,
  'Status': PATCH_LOG.status,
};

/**
 * `Print Documents` — every printed paper, by serial.
 *
 * A serial is handed out before the paper is printed, and the count of
 * reprints is kept on the row. Which matters: a quality note printed four
 * times is four pieces of paper that all look official, and knowing there
 * are four is the difference between a reprint and a forgery.
 */
export const PRINT_DOCS_TAB = 'Print Documents';
export const PRINT_DOCS = {
  serial: 0, type: 1, transaction: 2, ref: 3, units: 4, items: 5,
  created: 6, createdBy: 7,
  timesPrinted: 8, lastPrinted: 9, lastPrintedBy: 10,
} as const;

/** `Documents Register` — handover papers for a job order. */
export const DOCS_REGISTER_TAB = 'Documents Register';
export const DOCS_REGISTER = {
  serial: 0, document: 1, operation: 2, patch: 3, units: 4,
  firstPrintedBy: 5, firstPrintedAt: 6,
  timesPrinted: 7, lastPrintedBy: 8, lastPrintedAt: 9,
} as const;

/** `Batch Comments` — the conversation on a patch, oldest first. */
export const BATCH_COMMENTS_TAB = 'Batch Comments';
export const BATCH_COMMENTS = {
  patch: 0, at: 1, byEmail: 2, by: 3, comment: 4,
} as const;

/* ======================================== warehouses ====================== */

/**
 * `Rolls Events` — every action in the rolls cycle, append-only.
 *
 * `rlLog_` writes one of these on every single write the Apps Script makes.
 * The portal wrote none: it kept its own audit rows in Postgres, which is a
 * real trail but an invisible one to anybody reading the sheet — and the two
 * systems writing the same register with only one of them logging is how a
 * row ends up with no explanation at all.
 */
export const ROLLS_EVENTS_TAB = 'Rolls Events';
export const ROLLS_EVENTS_HEAD = [
  'At (GMT)', 'Action', 'By (email)', 'By (name)', 'Reference', 'Detail', 'TxID',
];
export const ROLLS_EVENTS = {
  at: 0, action: 1, byEmail: 2, byName: 3, reference: 4, detail: 5, txId: 6,
} as const;

/**
 * `Rolls Plan Log` — what changed in the plan, and what it was before.
 *
 * Added / Priority / Planned date / Note / Removed, each with its before and
 * after. The History screen has a "Plan changes" toggle that had no source.
 */
export const ROLLS_PLAN_LOG_TAB = 'Rolls Plan Log';
export const ROLLS_PLAN_LOG_HEAD = [
  'At (GMT)', 'By (email)', 'By (name)', 'Roll ID', 'Change', 'Before', 'After', 'TxID',
];

/**
 * The two tabs a person reads instead of opening the app.
 *
 * Rebuilt from the register after every write — nothing is ever typed in
 * them. `Rolls Tracker` follows one roll from the supplier to the end;
 * `Rolls Receipts` is one row per patch received. Both were going stale the
 * moment anybody used the portal instead of the Apps Script.
 */
export const ROLLS_TRACKER_TAB = 'Rolls Tracker';
export const ROLLS_TRACKER_HEAD = [
  'Roll ID', 'Roll (Top) Name', 'Roll Code', 'Supplier CTN', 'P.O (Q.D)',
  'Meters', 'Received On', 'Received By', 'Stage', 'Operation Order (J.O)',
  'Sent to Workshop On', 'Expected Units', 'Workshop Reported (Units)',
  'Received Back (Units)', 'Receipts', 'Last Receipt On', 'Still Out (Units)',
  'Completed On', 'Note',
];

export const ROLLS_RECEIPTS_TAB = 'Rolls Receipts';
export const ROLLS_RECEIPTS_HEAD = [
  'Received On', 'Operation Order (J.O)', 'Roll (Top) Name', 'Supplier CTN',
  'Batch #', 'Workshop Reported (Units)', 'Received A (A+ & A)', 'Received B',
  'Received C', 'Received Total', 'Difference vs Reported',
  'Running Total Received', 'Expected Units', 'Still Out (Units)',
  'Received By', 'Status', 'Note',
];

/* ============================= the workshop's two stage tabs ============ */

/*
 * These sat in `stages.service.ts` until that service was deleted with the
 * rest of the Sheets runtime. They are tab names and column positions, so
 * this is where they belong; `migration/transform.ts` is what still reads
 * them. The lot statuses that sat beside them were never sheet shapes and
 * are in `write/stage-rules.ts`.
 */

export const STAGES_TAB = 'Rolls Stages';
export const LOTS_TAB = 'Rolls Lots';

/** One row per job order: when cutting started, how many metres, when it ended. */
export const STAGES = {
  operationOrder: 0, cutStartAt: 1, cutStartBy: 2, cutMeters: 3, cutEndAt: 4,
} as const;

/** One row per lot of metres released from cutting. */
export const LOTS = {
  lot: 0, operationOrder: 1, meters: 2,
  cutAt: 3, cutBy: 4,
  productionQty: 5, sentAt: 6, sentBy: 7,
  qualityCount: 8, qualityAt: 9, qualityBy: 10,
  difference: 11, status: 12,
  toWarehouseAt: 13, toWarehouseBy: 14, note: 15,
} as const;

/*
 * The business vocabulary moved out.
 *
 * `TX_TYPES`, the warehouse list, the order-number helper and the status
 * tables now live in `../domain`, where nothing has to import a module
 * named after a spreadsheet to reach them. Re-exported here so the
 * migration scripts -- the only readers this file has left -- go on
 * importing what they always did.
 */
export * from '../domain';
