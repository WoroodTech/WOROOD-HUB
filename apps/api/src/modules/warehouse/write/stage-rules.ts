/**
 * A lot's states, and the moves between them.
 *
 * Pulled out of `stages.service.ts` so that the PostgreSQL stages service
 * can use them without importing the Sheets one. That import was the last
 * live edge from the running application into the Google code: `stages.pg`
 * took four constants from `stages.service`, which pulls in
 * `WarehouseSheetClient`, which is the module that holds the credential.
 * Nothing was ever called through it — but "nothing calls it" is a claim
 * about today, and a file that is not loaded is a claim about the build.
 *
 * `test/warehouse-wiring.test.ts` checks `require.cache` after the container
 * is built, which is what found this.
 *
 * ---
 *
 * They are spelled the way `Stages.gs` spells them.
 *
 * These are not names we get to choose, and the portal had invented a set:
 * `Cut`, `In production`, `Counted`, `With warehouse` against a sheet that
 * writes `Production`, `Quality`, `Counted`, `Difference`, `Warehouse`. The
 * same mistake as the roll statuses, and it bites harder here because the
 * benches already filtered on the sheet's words while the guards and the
 * writes used ours:
 *
 * - `count()` asked to move a lot to `Counted` from `Quality`, which was in
 *   no map at all
 * - `handOver()` wrote `With warehouse`, so the lot vanished from every
 *   bench and the Apps Script stopped recognising it
 * - `Difference` existed nowhere, so a lot whose count disagreed with
 *   production could never be handed over — exactly the lot somebody most
 *   needs to move
 *
 * `Difference` is a sibling of `Counted`, not a step after it: quality has
 * counted either way, and the difference is what it found.
 */
export const LOT_STATUS = [
  'Production', 'Quality', 'Counted', 'Difference', 'Warehouse',
] as const;
export type LotStatus = (typeof LOT_STATUS)[number];

export const LOT_NEXT: Record<LotStatus, LotStatus[]> = {
  /* Cut, and waiting for somebody to make something from it. */
  Production: ['Quality'],
  /* A quantity has been claimed and is waiting to be counted. */
  Quality: ['Counted', 'Difference'],
  Counted: ['Warehouse'],
  Difference: ['Warehouse'],
  Warehouse: [],
};

/** The words the portal used to write, and what each one meant. */
const LOT_STATUS_ALIASES: Record<string, LotStatus> = {
  'cut': 'Production',
  'production': 'Production',
  'in production': 'Quality',
  'quality': 'Quality',
  'counted': 'Counted',
  'difference': 'Difference',
  'with warehouse': 'Warehouse',
  'warehouse': 'Warehouse',
};

/**
 * One lot status, as the portal should see it.
 *
 * `In production` maps to `Quality` rather than to `Production`, which
 * reads backwards until you see what each system meant by it: the portal
 * wrote `In production` at the point the Apps Script writes `Quality` —
 * when a quantity has been claimed and is waiting to be counted.
 */
export function normaliseLotStatus(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return LOT_STATUS_ALIASES[raw.toLowerCase()] ?? raw;
}

