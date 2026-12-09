/**
 * The parts of the documents domain both implementations need to agree on.
 *
 * `posting-rules.ts` is the pattern: a rule that two implementations both
 * have to apply is written once and imported twice, rather than written
 * twice and hoped about. This is the smaller sibling of that file and
 * exists for one reason — the label response was being built independently
 * on each side and they had stopped matching.
 */

/** One label, as the print screen renders it. */
export interface Label {
  name: string;
  /** The canonical identifier. Empty while the Sheet is authoritative. */
  sku: string;
  /** @deprecated the Sheet's computed Item Code. Use `sku`. */
  code: string;
  group: string;
  /** What the QR encodes: one identifier, never a URL. */
  qr: string;
  copies: number;
}

/**
 * What `labels()` answers with — from either implementation.
 *
 * It was `{ labels, total, papers }` on the Sheets side and a bare `Label[]`
 * on the PostgreSQL side. A screen written against the first gets `undefined`
 * from `response.labels` against the second, renders nothing, and reports no
 * error. The shared type is what makes that a build failure.
 */
export interface LabelSheet {
  labels: Label[];
  /** Copies across every line, which is what the printer is asked for. */
  total: number;
  papers: typeof LABEL_PAPERS;
}

/**
 * The two papers the warehouse prints on.
 *
 * Here rather than in either implementation so the screen and the stylesheet
 * cannot drift apart on the dimensions — and so the two implementations
 * cannot drift apart on the list.
 */
export const LABEL_PAPERS = [
  { key: 'label', label: 'Label printer — 50 × 30 mm', width: 50, height: 30 },
  { key: 'a4', label: 'A4 sheet (many labels)', width: 210, height: 297 },
] as const;

/** `{ labels, total, papers }` from the lines alone, so neither side composes it. */
export const labelSheet = (labels: Label[]): LabelSheet => ({
  labels,
  total: labels.reduce((n, l) => n + l.copies, 0),
  papers: LABEL_PAPERS,
});

/* ======================================= the paper for one operation ===== */

/**
 * A transfer or a receiving, as a piece of paper.
 *
 * Both were posted and then had no document. A transfer moved stock between
 * two warehouses with nothing to carry with it and nothing for the receiving
 * side to sign; a receiving brought goods in against a delivery note and left
 * no paper of its own. People printed the screen, which prints whatever is in
 * the form at that moment — including a line somebody had already typed for
 * the next posting.
 *
 * So the paper is composed from what was **saved**: the operation row, its
 * note, and the movements it wrote. Nothing on it can come from a form.
 *
 * Here rather than in the service for the same reason the label composer is:
 * which shelf a line came off, how a split withdrawal reads as one line, and
 * what the header says when a transfer touched two shelves are decisions, and
 * decisions are worth testing without a database.
 */

/** One movement, as the paper needs it. */
export interface PaperMovement {
  item: string;
  /** The canonical SKU, or empty. The retired item code is never used. */
  sku: string;
  qtyIn: number;
  qtyOut: number;
  warehouse: string;
  location: string;
  businessDate: string;
  postedAt: string;
  patch: string;
  nationalOrder: string;
  globalOrder: string;
  enteredBy: string;
}

/** One item on the paper, with a box to tick as it is counted. */
export interface PaperLine {
  item: string;
  sku: string;
  quantity: number;
  /** Where it came off. Empty on a receiving: it came from outside. */
  from: string;
  /** Where it went. */
  to: string;
}

export interface OperationPaper {
  found: boolean;
  /** 'Transfer' or 'Receiving', as the ledger spells it. */
  kind: string;
  /** The number on the paper: `TRA-00012`, a receiving serial, a patch. */
  reference: string;
  /** The day it was posted for, not the day it was printed. */
  date: string;
  postedAt: string;
  enteredBy: string;
  /** The one place everything came off, when there is only one. */
  from: string;
  /** The one place everything went, when there is only one. */
  to: string;
  /** The operation note — one per operation, written once. */
  note: string;
  /** The order numbers the movements carry, if any. */
  orders: string[];
  lines: PaperLine[];
  /** Distinct items, and pieces across all of them. */
  items: number;
  total: number;
}

/** `WH-02 / Local`, or just `WH-02` where there are no shelves. */
export const placeName = (warehouse: string, location: string): string =>
  (location ? `${warehouse} / ${location}` : warehouse);

/** The one value they all have, or empty when they differ. */
function onlyOne(values: string[]): string {
  const set = [...new Set(values.filter(Boolean))];
  return set.length === 1 ? set[0] : '';
}

/**
 * The paper, from the operation's own movements.
 *
 * A transfer writes two legs for each item — out of one place, into another —
 * and a withdrawal that had to reach into two shelves writes one leg per
 * shelf. Both read as one line of so many pieces, because that is what was
 * moved; where it came off is named on the line, which is the part somebody
 * counting the shelves actually needs.
 */
export function composeOperationPaper(
  kind: string, note: string | null, rows: PaperMovement[],
): OperationPaper {
  const blank: OperationPaper = {
    found: false, kind, reference: '', date: '', postedAt: '', enteredBy: '',
    from: '', to: '', note: String(note ?? ''), orders: [],
    lines: [], items: 0, total: 0,
  };
  if (!rows.length) return blank;

  const ins = rows.filter((r) => r.qtyIn > 0);
  const outs = rows.filter((r) => r.qtyOut > 0);

  /* The in-legs are what the paper is a list of: a transfer's arriving side,
     a receiving's only side. Nothing is counted twice. */
  const counted = ins.length ? ins : outs;

  const sources = new Map<string, Set<string>>();
  for (const r of outs) {
    const key = r.item.toLowerCase();
    if (!sources.has(key)) sources.set(key, new Set());
    sources.get(key)!.add(placeName(r.warehouse, r.location));
  }

  const byItem = new Map<string, PaperLine>();
  for (const r of counted) {
    const key = r.item.toLowerCase();
    const line = byItem.get(key) ?? {
      item: r.item, sku: r.sku, quantity: 0,
      from: [...(sources.get(key) ?? [])].sort().join(' + '),
      to: '',
    };
    line.quantity += (r.qtyIn || r.qtyOut);
    const to = placeName(r.warehouse, r.location);
    line.to = line.to && line.to !== to ? `${line.to} + ${to}` : to;
    byItem.set(key, line);
  }

  const lines = [...byItem.values()]
    .sort((a, b) => a.item.localeCompare(b.item));

  const orders = [...new Set(rows
    .flatMap((r) => [r.nationalOrder, r.globalOrder])
    .filter(Boolean))].sort();

  return {
    found: true,
    kind,
    reference: rows.map((r) => r.patch).find(Boolean) ?? '',
    /* The earliest, which for one operation is the only one: every movement
       it wrote carries the same business date and was posted together. */
    date: rows.map((r) => r.businessDate).filter(Boolean).sort()[0] ?? '',
    postedAt: rows.map((r) => r.postedAt).filter(Boolean).sort()[0] ?? '',
    enteredBy: rows.map((r) => r.enteredBy).find(Boolean) ?? '',
    from: onlyOne(outs.map((r) => placeName(r.warehouse, r.location))),
    to: onlyOne(ins.map((r) => placeName(r.warehouse, r.location))),
    note: String(note ?? ''),
    orders,
    lines,
    items: lines.length,
    total: lines.reduce((n, l) => n + l.quantity, 0),
  };
}
