/**
 * Step 6 — set each serial counter to carry on from the last number issued.
 *
 *   npx tsx src/modules/warehouse/migration/seed-serials.ts
 *
 * `wh_serials` is seeded to 1 by 0052, which is right for an empty system and
 * wrong for a migrated one. This walks each series, finds the highest number
 * already used, and sets the counter to the one after it.
 *
 * ## Why this is a step rather than a line in the transform
 *
 * These numbers are read off printed paper. A roll is labelled `R000232`, a
 * workshop paper says `WS0125`, a handover both parties signed says `W.R 001`.
 * Getting a counter wrong does not corrupt a row — it issues a number that is
 * already on a piece of paper somewhere, and the two are then impossible to
 * tell apart afterwards. So it is done deliberately, reported, and checked.
 *
 * ## Three rules
 *
 * **Never lower a counter.** Only ever raised. Lowering one re-issues numbers
 * that have already been handed out, which is the single worst thing this file
 * could do. A series whose stored value is already ahead is left alone and
 * said so.
 *
 * **The padding width comes from the data, not from a guess.** `R000418`
 * follows `R000417`; it does not become `R418`. The width is the widest
 * already in use, never narrower than the seed.
 *
 * **`J.O` and `WS` are different series, and the workbook says which one is
 * in use.** They are never merged: on the Test Sheet WS reaches 393 while
 * J.O reaches 4, and taking the maximum over both would skip the J.O series
 * forward by four hundred and make every number it then issued look like a
 * workshop paper.
 *
 * But the Real workbook has no `J.O` serial at all. Its `Workshop` tab runs
 * `WS0125` to `WS0439` used, and `WS0440` to `WS1138` sitting pre-allocated
 * down column A. Leaving the counter on `J.O` there would start a second
 * numbering scheme for the very same piece of paper: the warehouse writes
 * `WS` on it, the application would print `J.O 001` on it, and nothing would
 * tie the two together.
 *
 * So the series follows the data. If the workbook used `J.O`, the counter
 * stays `J.O` and scans `J.O` only. If it used `WS` and nothing else, the
 * counter becomes `WS`, four digits wide, and carries on from the highest
 * `WS` in the tab.
 *
 * **The pre-allocated block counts.** `WS0440`..`WS1138` hold nothing but a
 * dragged-down serial and a row of `#N/A ()`, and the transform discards
 * them as sheet artefacts — correctly, they are not job orders. They are
 * still *numbers a person can see in the workbook*, on 699 rows that look
 * ready to fill in. Issuing `WS0440` from the application while that row is
 * still on screen is how two different job orders end up with one serial.
 * The scan therefore reads every serial the column holds, used or not, and
 * the next number is `WS1139`.
 */
import { query, one, closeDb } from '../../../common/db';
import {
  TX, TX_TAB, QC, QC_TAB, ROLLS_WORKSHOP,
} from '../sheets/tabs';

import { PRODUCTION_DB } from './production-guard';

/**
 * One way a series may have been written.
 *
 * Most series have exactly one. `job_order` has two, because the workbook
 * decides which of `J.O` and `WS` is the live series — see the header.
 */
interface Variant {
  /** The digits inside one serial. */
  pattern: RegExp;
  /** Returns every serial string written this way, as actually issued. */
  values: (runId: string) => Promise<string[]>;
  /**
   * The prefix and padding this variant implies, when it is the one in use.
   * Omitted means "leave `wh_serials` as it is" — the ordinary case, where
   * the seeded prefix is already the right one.
   */
  prefix?: string;
  padWidth?: number;
}

interface Series {
  scope: string;
  what: string;
  /**
   * In order of precedence. The first variant that matches anything is the
   * series in use; the rest are history and are not extended.
   */
  variants: Variant[];
}

/**
 * Where each series' numbers actually live.
 *
 * Some are in the domain already; the two that come off the ledger are read
 * from staging, because the ledger itself is blocked on the Item Master and
 * has not been transformed. Reading them from staging is not a shortcut --
 * the staged rows are the sheet, verbatim.
 */
const SERIES: Series[] = [
  {
    scope: 'roll',
    what: 'roll numbers in the register',
    variants: [{
      /* Every digit in the id, which is what `receive()` does:
         `Number(String(r.rollId).replace(/\D/g, ''))`. The register holds both
         `RH0001` and `R000232` and the allocator has always counted across
         both, so this does too. */
      pattern: /(\d+)/,
      values: async () =>
        (await query<any>(`SELECT roll_no v FROM wh_rolls`)).map((r) => r.v),
    }],
  },
  {
    scope: 'job_order',
    what: 'job orders',
    variants: [
      {
        /* Anchored, so `WS0393` matches nothing here. */
        pattern: /^J\.O\s*(\d+)$/i,
        values: async () =>
          (await query<any>(`SELECT serial v FROM wh_job_orders`)).map((r) => r.v),
      },
      {
        /*
         * The workshop's own series, used when the workbook has no `J.O` at
         * all. Four digits, because that is how every one of them is
         * written, and `WS1139` must not come out as `WS139`.
         *
         * Read from the domain AND from staging. The domain has the 315 job
         * orders that transformed; staging still has the 699 pre-allocated
         * rows the transform discarded, and those numbers are visible in the
         * workbook whether or not they became job orders.
         */
        prefix: 'WS',
        padWidth: 4,
        pattern: /^WS\s*(\d+)$/i,
        values: async (runId) => [
          ...(await query<any>(`SELECT serial v FROM wh_job_orders`)).map((r) => r.v),
          ...(await query<any>(
            `SELECT cells->>${ROLLS_WORKSHOP.operationOrder} v FROM wh_import_rows
              WHERE run_id = $1 AND tab = 'Workshop' AND source_row > 1`, [runId]))
            .map((r) => r.v).filter(Boolean),
        ],
      },
    ],
  },
  {
    scope: 'handover',
    what: 'handover papers',
    variants: [{
      pattern: /^W\.R\s*(\d+)$/i,
      values: async () =>
        (await query<any>(
          `SELECT serial v FROM wh_documents WHERE document_kind ILIKE 'handover'`))
          .map((r) => r.v),
    }],
  },
  {
    scope: 'receiving',
    what: 'receiving papers in the ledger',
    variants: [{
      pattern: /^R\.O\s*(\d+)$/i,
      values: async (runId) =>
        (await query<any>(
          `SELECT cells->>${TX.patch} v FROM wh_import_rows
            WHERE run_id = $1 AND tab = $2 AND source_row > 1
              AND cells->>${TX.kind} = 'Receiving'`, [runId, TX_TAB]))
          .map((r) => r.v).filter(Boolean),
    }],
  },
  {
    scope: 'qc:Q',
    what: 'Worood Quality batches',
    variants: [{
      pattern: /^Q\.C\s*(\d+)$/i,
      values: async (runId) =>
        (await query<any>(
          `SELECT cells->>${QC.serial} v FROM wh_import_rows
            WHERE run_id = $1 AND tab = $2 AND source_row > 1`, [runId, QC_TAB]))
          .map((r) => r.v).filter(Boolean),
    }],
  },
  {
    scope: 'qc:W',
    what: 'Workshop Quality batches',
    variants: [{
      pattern: /^W\.Q\s*(\d+)$/i,
      values: async (runId) =>
        (await query<any>(
          `SELECT cells->>${QC.serial} v FROM wh_import_rows
            WHERE run_id = $1 AND tab = $2 AND source_row > 1`, [runId, QC_TAB]))
          .map((r) => r.v).filter(Boolean),
    }],
  },
  {
    scope: 'patch_log',
    what: 'patch log serials',
    variants: [{
      pattern: /^(\d+)$/,
      values: async () =>
        (await query<any>(
          `SELECT serial::text v FROM wh_patches WHERE serial IS NOT NULL`))
          .map((r) => r.v),
    }],
  },
];

export interface SeedOutcome {
  scope: string;
  what: string;
  found: number;
  highest: number | null;
  width: number;
  was: number;
  now: number;
  raised: boolean;
  /** The prefix the counter will issue with, after this run. */
  prefix: string;
  /** Set when a later variant took over, naming what the data showed. */
  switchedTo?: string;
}

/** Highest number and widest padding in one series. */
export function scan(values: string[], pattern: RegExp):
{ highest: number | null; width: number; found: number } {
  let highest: number | null = null;
  let width = 0;
  let found = 0;
  for (const raw of values) {
    const m = pattern.exec(String(raw ?? '').trim());
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    found++;
    if (highest === null || n > highest) highest = n;
    /* The width of the number as written, so a run of R000001 does not
       suddenly become R1000 at the thousandth. Widest wins. */
    if (m[1].length > width) width = m[1].length;
  }
  return { highest, width, found };
}

export async function seedSerials(runId: string): Promise<SeedOutcome[]> {
  const out: SeedOutcome[] = [];

  for (const s of SERIES) {
    const row = await one<any>(
      `SELECT next_value, pad_width, prefix FROM wh_serials WHERE scope = $1`,
      [s.scope]);
    if (!row) continue;

    /*
     * The first variant that matched anything is the series in use. A later
     * one is only reached when every earlier one found nothing at all, so a
     * workbook that used `J.O` never has its counter moved onto `WS`.
     */
    let live = { ...s.variants[0], scan: scan(await s.variants[0].values(runId),
      s.variants[0].pattern) };
    let switchedTo: string | undefined;
    for (const v of s.variants.slice(1)) {
      if (live.scan.found > 0) break;
      const hit = scan(await v.values(runId), v.pattern);
      if (hit.found === 0) continue;
      live = { ...v, scan: hit };
      switchedTo = v.prefix ?? '';
    }

    const { highest, width, found } = live.scan;
    const was = Number(row.next_value);
    const wanted = highest === null ? was : highest + 1;

    /* Only ever forward. A stored counter already ahead of the data means
       numbers have been issued that this scan cannot see, and winding it back
       would hand them out a second time. */
    const now = Math.max(was, wanted);

    /*
     * The width is the widest in use, never narrower than the seed — except
     * where the live variant states its own, which is the case where the
     * seeded width belongs to the series that is NOT in use. `J.O ` pads to
     * 3; `WS` pads to 4; keeping the maximum of the two would be right by
     * accident here and wrong the moment a series padded narrower won.
     */
    const padWidth = live.padWidth
      ?? Math.max(Number(row.pad_width), width);
    const prefix = live.prefix ?? String(row.prefix);

    await query(
      `UPDATE wh_serials SET next_value = $2, pad_width = $3, prefix = $4
        WHERE scope = $1`,
      [s.scope, now, padWidth, prefix]);

    out.push({ scope: s.scope, what: s.what, found, highest, width: padWidth,
      was, now, raised: now > was, prefix, switchedTo });
  }

  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (n: string) => {
    const hit = argv.find((a) => a === `--${n}` || a.startsWith(`--${n}=`));
    return hit === undefined ? undefined : (hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : '');
  };

  const db = (await one<any>('SELECT current_database() AS name'))!.name as string;
  if (PRODUCTION_DB.test(db) && get('confirm-production') === undefined) {
    throw new Error(
      `Refusing to move serial counters in "${db}", which looks like production.`);
  }

  const run = get('run')
    ? await one<any>(`SELECT id, source FROM wh_import_runs WHERE id = $1`, [get('run')])
    : await one<any>(`SELECT id, source FROM wh_import_runs ORDER BY started_at DESC LIMIT 1`);
  if (!run) throw new Error('No extract run. Run the extractor and transform first.');

  console.log(`\nSerial counters`);
  console.log(`  database     ${db}`);
  console.log(`  import run   ${run.id}`);
  console.log(`  source       ${run.source}\n`);

  const outcomes = await seedSerials(run.id);

  console.log(`  ${'series'.padEnd(12)} ${'found'.padStart(6)} ${'highest'.padStart(8)}`
    + ` ${'pad'.padStart(4)} ${'next'.padStart(8)}`);
  for (const o of outcomes) {
    console.log(`  ${o.scope.padEnd(12)} ${String(o.found).padStart(6)}`
      + ` ${String(o.highest ?? '—').padStart(8)} ${String(o.width).padStart(4)}`
      + ` ${String(o.now).padStart(8)}`
      + (o.raised ? '' : '   (unchanged)')
      + (o.switchedTo === undefined ? ''
        : `   <- series is "${o.prefix}", not the seeded one`));
  }

  const sample = await query<any>(
    `SELECT scope, prefix || lpad(next_value::text, pad_width, '0') AS next
       FROM wh_serials ORDER BY scope`);
  console.log(`\n  The next number each series will issue:`);
  for (const s of sample) console.log(`    ${s.scope.padEnd(12)} ${s.next}`);

  console.log();
  await closeDb();
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`\n${e?.message ?? e}\n`);
    await closeDb();
    process.exit(1);
  });
}
