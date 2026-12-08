/**
 * The quarantine, and the decisions about it.
 *
 *   # what is outstanding, and a CSV to argue with
 *   npx tsx src/modules/warehouse/migration/quarantine-decisions.ts
 *
 *   # record the decisions
 *   npx tsx src/modules/warehouse/migration/quarantine-decisions.ts \
 *     --apply=docs/warehouse-migration/review/quarantine-decisions.json
 *
 * Quarantine is where a row goes when it cannot be imported and must not be
 * dropped. The reconciliation gate counts what is in it, which left one
 * uncomfortable property: the only way to a green run was to delete the
 * evidence. 0065 added a decision record, and this is how one is made.
 *
 * **Nothing here deletes a quarantined row, ever.** A decision is written
 * beside the row; the cells stay exactly as they were read from the sheet.
 *
 * Read-only unless `--apply` is given, and `--apply` writes only to
 * `wh_quarantine_decisions`.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { query, one, tx, closeDb } from '../../../common/db';

const args = process.argv.slice(2);
const arg = (name: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const esc = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * What a decisions file holds.
 *
 * `sourceRow` is optional, and leaving it out is the difference between a
 * decision about a row and a decision about a kind of row. See `expand`.
 */
interface Decision {
  tab: string;
  sourceRow?: number;
  /**
   * What the row must still contain for this decision to apply to it.
   *
   * Column index -> the exact text expected in that cell. An empty string
   * asserts the cell is empty, which is usually the more important half:
   * a structural row is defined by the item, date and quantity columns
   * being blank, and a row that has since acquired an item is no longer
   * the row the decision was made about.
   *
   * **Required whenever `sourceRow` is given, and that is the point.** A row
   * number is a position in a live spreadsheet, not an identity. Insert one
   * row above row 56381 and every row below it shifts down by one: the
   * decision written for a blank separator would land on whatever movement
   * now occupies that position, and it would land silently, because the row
   * number still matches something. The content check is what turns "row
   * 56381" into "row 56381, and only if it is still the record I looked at".
   *
   * Rule-form decisions -- no `sourceRow` -- do not need it: they already
   * match on content, by way of the reason the extractor assigned. They may
   * carry it anyway, in which case every row the rule expands to is checked.
   */
  expect?: Record<string, string>;
  reason: string;
  disposition: string;
  rationale: string;
  decidedBy: string;
  payload?: unknown;
}

/** Cells as the quarantine kept them, compared as trimmed text. */
const cellText = (cells: unknown, i: number): string =>
  Array.isArray(cells) ? String(cells[i] ?? '').trim() : '';

/**
 * Check a decision against the record it claims to be about.
 *
 * Returns the mismatches as readable lines, empty when the row still is what
 * the decision says it is. Deliberately reports every mismatching column
 * rather than the first: when a sheet has shifted, seeing that the item,
 * date and quantity columns all moved at once is what tells you it is a
 * shift and not an edit.
 */
function identityMismatches(
  d: Decision, cells: unknown,
): string[] {
  const out: string[] = [];
  for (const [key, want] of Object.entries(d.expect ?? {})) {
    const i = Number(key);
    if (!Number.isInteger(i) || i < 0) {
      out.push(`expect key "${key}" is not a column index`);
      continue;
    }
    const got = cellText(cells, i);
    if (got !== String(want).trim()) {
      const show = (v: string) => (v === '' ? '(empty)' : esc(v));
      out.push(`column ${i}: expected ${show(String(want).trim())}, `
        + `found ${show(got)}`);
    }
  }
  return out;
}

/**
 * The run whose quarantine is being reviewed.
 *
 * The same rule `reconcile.ts` uses, and for the same reason: picking the
 * newest run outright picks up a read-only investigation that staged one tab,
 * and reports its quarantine as though it were the migration's.
 */
async function pickRun(): Promise<{ id: string; started_at: Date } | null> {
  const explicit = arg('run');
  if (explicit) {
    return (await one<any>(
      `SELECT id, started_at FROM wh_import_runs WHERE id = $1`, [explicit])) ?? null;
  }
  return (await one<any>(
    `SELECT r.id, r.started_at
       FROM wh_import_runs r
      WHERE EXISTS (SELECT 1 FROM wh_import_rows x
                     WHERE x.run_id = r.id AND x.tab = 'Scarves Inventory')
      ORDER BY r.started_at DESC
      LIMIT 1`)) ?? null;
}

/* ============================================================ report === */

async function report(runId: string, outDir: string) {
  const rows = await query<any>(
    `SELECT tab, source_row, reason, disposition, settled, rationale,
            decided_by, cells
       FROM wh_quarantine_status
      WHERE run_id = $1
      ORDER BY tab, source_row`, [runId]);

  const summary = await query<any>(
    `SELECT tab, reason,
            COUNT(*)::int                                            total,
            COUNT(*) FILTER (WHERE disposition IS NULL)::int          undecided,
            COUNT(*) FILTER (WHERE disposition IS NOT NULL
                               AND NOT settled)::int                  deferred,
            COUNT(*) FILTER (WHERE settled)::int                      settled
       FROM wh_quarantine_status
      WHERE run_id = $1
      GROUP BY tab, reason
      ORDER BY tab, reason`, [runId]);

  console.log('\n  tab                      reason            total  undecided  deferred  settled');
  console.log('  ' + '-'.repeat(78));
  for (const s of summary) {
    console.log('  '
      + String(s.tab).padEnd(25)
      + String(s.reason).padEnd(18)
      + String(s.total).padStart(5)
      + String(s.undecided).padStart(11)
      + String(s.deferred).padStart(10)
      + String(s.settled).padStart(9));
  }

  const open = rows.filter((r) => !r.settled).length;
  console.log(`\n  ${rows.length} quarantined rows, ${rows.length - open} settled, `
    + `${open} outstanding.`);

  /*
   * The CSV carries every cell, because a decision about a row cannot be made
   * from a count of it. The widest row in the quarantine sets the number of
   * cell columns -- reading the width off the data rather than off a constant
   * is the same rule the extractor follows.
   */
  const width = rows.reduce(
    (w, r) => Math.max(w, Array.isArray(r.cells) ? r.cells.length : 0), 0);
  const header = ['tab', 'source_row', 'reason', 'disposition', 'settled',
    'decided_by', 'rationale',
    ...Array.from({ length: width }, (_, i) => `cell_${i}`)];
  const body = rows.map((r) => [
    r.tab, r.source_row, r.reason, r.disposition ?? '', r.settled ? 'yes' : 'no',
    r.decided_by ?? '', r.rationale ?? '',
    ...Array.from({ length: width }, (_, i) => (r.cells ?? [])[i] ?? ''),
  ]);

  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, 'quarantine.csv');
  writeFileSync(file,
    [header.join(','), ...body.map((b) => b.map(esc).join(','))].join('\n'),
    'utf8');
  console.log(`  Written: ${file}`);

  const vocab = await query<any>(
    `SELECT code, closes_gate, description FROM wh_quarantine_dispositions
      ORDER BY closes_gate DESC, code`);
  console.log('\n  dispositions available:');
  for (const v of vocab) {
    console.log(`    ${v.code.padEnd(24)} ${v.closes_gate ? 'settles  ' : 'stays open'} `
      + `${String(v.description).split('. ')[0]}.`);
  }

  if (open) {
    console.log('\n  To record decisions, write a JSON array of');
    console.log('    { tab, sourceRow, reason, disposition, rationale, decidedBy }');
    console.log('  and run this command again with --apply=<that file>.');
    console.log('  Leave sourceRow out to decide every row of that tab and');
    console.log('  reason from one stated rule.');
  }

  return open;
}

/* ============================================================= apply === */

async function apply(file: string) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error('The decisions file must be a JSON array.');
  }
  let decisions = parsed as Decision[];

  /*
   * Who is deciding.
   *
   * A proposal can be written by anybody -- this project writes them -- but a
   * decision is somebody's. `--decided-by=` is how a person puts their name
   * to a file of proposals, and it is the act that turns one into the other.
   * A file that carries no `decidedBy` and is applied without the flag is
   * refused rather than attributed to nobody, which is also what the
   * non-blank CHECK on the column would do, less helpfully.
   */
  const decidedBy = arg('decided-by')?.trim();
  const nameless = decisions.filter((d) => !decidedBy && !String(d.decidedBy ?? '').trim());
  if (nameless.length) {
    throw new Error(
      `${nameless.length} decisions name nobody. Pass --decided-by="Your Name", `
      + 'or put `decidedBy` on each one. A disposition attributed to nobody is '
      + 'not a decision.');
  }
  if (decidedBy) for (const d of decisions) d.decidedBy = decidedBy;

  /*
   * A row number is a position, not an identity.
   *
   * Refused before the transaction opens, because this is a property of the
   * file rather than of the database and saying so needs no connection.
   *
   * Row numbers in a live spreadsheet move. Insert one row above row 56381
   * and everything below shifts down by one; the decision written for a
   * blank separator would then land on whatever movement occupies 56381
   * now, and it would land without complaint, because a row numbered 56381
   * still exists and still carries the same quarantine reason. The failure
   * is silent, and it writes a disposition onto a real movement.
   *
   * So a decision that names a row must also say what that row contains.
   * Rule-form decisions -- no `sourceRow` -- are exempt because they are
   * already content-matched: they apply to whatever rows the extractor gave
   * that reason, whatever their numbers.
   */
  const unidentified = decisions.filter(
    (d) => d.sourceRow !== undefined && d.sourceRow !== null
      && Object.keys(d.expect ?? {}).length === 0);
  if (unidentified.length) {
    const lines = unidentified.map((d) => `  ${d.tab} row ${d.sourceRow} (${d.reason})`);
    throw new Error(
      `${unidentified.length} decision(s) name a row but not its contents:\n`
      + `${lines.join('\n')}\n\n`
      + 'A row number is a position in a live sheet, not an identity. Add an '
      + '`expect` object -- column index to exact cell text, "" for a cell '
      + 'that must be empty -- naming enough of the row to tell it apart from '
      + 'whatever could shift into its place. Or drop `sourceRow` and decide '
      + 'the kind of row instead, which matches on content already.');
  }

  /*
   * Everything in one transaction. The catalogue importer taught this the
   * expensive way: three statements outside a transaction left 382 items
   * written and their SKUs not, and the only way back was to rebuild the
   * database. A half-applied set of decisions is the same shape of problem.
   */
  const { recorded, unmatched, rules } = await tx(async (c) => {
    const unmatched: string[] = [];
    const mismatched: string[] = [];
    const rules: string[] = [];
    let recorded = 0;

    /*
     * A decision about a kind of row, not about a row.
     *
     * `Workshop` rows 317 to 1015 are 699 pre-allocated serials with every
     * other column `#N/A ()`. They are one fact about the sheet, and the
     * honest way to decide them is to state the rule once -- a Workshop row
     * carrying a serial and nothing else is a serial the office reserved and
     * never used -- and have it apply to every row the rule describes.
     *
     * Writing 699 near-identical entries by hand instead would be worse in
     * both directions: nobody reads the 699th rationale, and a row arriving
     * in a later extract that matches the same rule would silently have no
     * decision at all.
     *
     * So an entry with no `sourceRow` expands here, inside the same
     * transaction, to one decision per quarantined row matching its tab and
     * reason -- across every run, because a decision outlives the run it was
     * made against, which is also why the key is (tab, source_row, reason)
     * and not the quarantine row's id.
     *
     * A rule that describes nothing is an error rather than a no-op: it is
     * either a typo or a belief about the sheet that has stopped being true.
     */
    const expanded: Decision[] = [];
    for (const d of decisions) {
      if (d.sourceRow !== undefined && d.sourceRow !== null) {
        expanded.push(d);
        continue;
      }
      const hits = await c.query(
        `SELECT DISTINCT source_row FROM wh_import_quarantine
          WHERE tab = $1 AND reason = $2 ORDER BY source_row`,
        [d.tab, d.reason]);
      if (!hits.rows.length) {
        unmatched.push(`${d.tab} / ${d.reason} (rule matched no row)`);
        continue;
      }
      rules.push(`${d.tab} / ${d.reason} -> ${hits.rows.length} rows `
        + `(${hits.rows[0].source_row}..${hits.rows[hits.rows.length - 1].source_row})`);
      for (const h of hits.rows) expanded.push({ ...d, sourceRow: h.source_row });
    }
    decisions = expanded;

    for (const d of decisions) {
      /*
       * Refuse a decision about a row that is not in quarantine.
       *
       * Without this a typo in a row number writes a decision that settles
       * nothing and belongs to nothing, and the gate stays red with no
       * indication of why. Matched across every run, not just the current
       * one, because a decision outlives the run it was made against.
       */
      const hit = await c.query(
        `SELECT cells FROM wh_import_quarantine
          WHERE tab = $1 AND source_row = $2 AND reason = $3 LIMIT 1`,
        [d.tab, d.sourceRow, d.reason]);
      if (!hit.rows.length) {
        unmatched.push(`${d.tab} row ${d.sourceRow} (${d.reason})`);
        continue;
      }

      /*
       * The row is there. Is it the same row?
       *
       * Collected rather than thrown on, so that one run reports every
       * decision whose record has moved instead of one per attempt. The
       * throw below aborts the transaction, so a mismatch records nothing
       * at all -- not this decision and not the ones that would have
       * followed it. Failing safely here means failing completely.
       */
      const drift = identityMismatches(d, hit.rows[0].cells);
      if (drift.length) {
        mismatched.push(
          `${d.tab} row ${d.sourceRow} (${d.reason}) is not the record this `
          + `decision was made about:\n${drift.map((m) => `      ${m}`).join('\n')}`);
        continue;
      }

      /*
       * `IMPORT_AS` carries its identity check into the payload.
       *
       * The `expect` above is checked here, once, when the decision is
       * recorded. The importer that acts on the payload runs later and
       * against whatever is staged then, so it has to check again — and the
       * only thing it can read is the row in this table. Copying `expect`
       * into the payload keeps one statement of what the row must contain,
       * written once in the decisions file, instead of two that can drift
       * apart. An `expect` already inside the payload is left alone.
       */
      const payload = d.disposition === 'IMPORT_AS'
          && d.payload && typeof d.payload === 'object'
          && Object.keys(d.expect ?? {}).length
        ? { expect: d.expect, ...(d.payload as Record<string, unknown>) }
        : d.payload;

      await c.query(
        `INSERT INTO wh_quarantine_decisions
           (tab, source_row, reason, disposition, rationale, decided_by, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tab, source_row, reason) DO UPDATE
           SET disposition = EXCLUDED.disposition,
               rationale   = EXCLUDED.rationale,
               decided_by  = EXCLUDED.decided_by,
               payload     = EXCLUDED.payload,
               decided_at  = now()`,
        [d.tab, d.sourceRow, d.reason, d.disposition, d.rationale, d.decidedBy,
          payload === undefined ? null : JSON.stringify(payload)]);
      recorded++;
    }

    /*
     * Drift first. Both are refusals, but they mean different things and the
     * wrong one leads the reader somewhere wrong: "not in quarantine" reads
     * like a typo in a row number, while a content mismatch means the sheet
     * moved under a decision that was correct when it was made.
     */
    if (mismatched.length) {
      throw Object.assign(
        new Error('decisions no longer match the rows they were made about'),
        { unmatched: mismatched, label: 'CONTENT CHANGED' });
    }
    if (unmatched.length) {
      throw Object.assign(
        new Error('decisions name rows that are not in quarantine'),
        { unmatched, label: 'not in quarantine' });
    }
    return { recorded, unmatched, rules };
  });

  for (const r of rules) console.log(`  rule: ${r}`);
  console.log(`  Recorded ${recorded} decisions.`);
  return unmatched;
}

/* ============================================================== main === */

async function main() {
  console.log('\nQuarantine decisions\n');

  const run = await pickRun();
  if (!run) {
    console.log('  No import run has staged the ledger. Run the extractor first.');
    await closeDb();
    process.exit(1);
  }
  console.log(`  Run ${run.id}  (${String(run.started_at).slice(0, 24)})`);

  const applyFile = arg('apply');
  if (applyFile) {
    try {
      await apply(applyFile);
    } catch (e: any) {
      console.log('\n  Nothing was recorded. The whole file is one transaction.');
      /*
       * The heading comes from the failure, not from this line.
       *
       * It used to read "not in quarantine" whatever had gone wrong, so a
       * row whose contents had changed underneath a decision was reported
       * as a row that did not exist -- which sends the reader looking for a
       * typo in a row number instead of at a sheet that has shifted. They
       * are different problems and they need different words.
       */
      if (e.unmatched?.length) console.log(`    ${e.message}:`);
      for (const u of (e.unmatched ?? [])) {
        console.log(`    ${e.label ?? 'refused'}: ${u}`);
      }
      if (!e.unmatched) console.log(`    ${e.message}`);
      await closeDb();
      process.exit(1);
    }
  }

  const open = await report(run.id, arg('out') ?? 'docs/warehouse-migration/review');

  await closeDb();
  /* Exit code is the state of the gate, so a script can read it. */
  process.exit(open ? 1 : 0);
}

/*
 * Only when run as the command.
 *
 * Without the guard this runs on import -- and "the backfill must never be
 * part of a release" is a property of the code, not of the deploy script.
 * Nothing imports this file today; the guard is what keeps that from
 * mattering if something ever does.
 */
if (require.main === module) {
  main().catch(async (e) => { console.error(e); await closeDb(); process.exit(1); });
}
