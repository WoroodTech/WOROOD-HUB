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
