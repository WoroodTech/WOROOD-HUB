/**
 * One rule about writing to production, in one place.
 *
 * Four commands in this directory write to the database and each had its own
 * copy of the same regex and its own idea of what to do about it. Two of them
 * — `backfill-ledger.ts` and `quarantine-nameless-rows.ts` — refused a
 * production-named database outright, with no way through. That reads as
 * caution and is the opposite: both steps are *mandatory* parts of the
 * production migration, so the guard did not prevent a dangerous run, it
 * prevented the intended one, and whoever hit it on the night would have had
 * to edit the source to get past it. A guard with no deliberate path through
 * is a guard that gets deleted in a hurry.
 *
 * A third, `map-sheet-items.ts`, refused production *before* checking whether
 * it had been asked to write anything, so even its read-only report was
 * blocked.
 *
 * So the rule here is narrow and the same everywhere:
 *
 *   - **Reading is never guarded.** A report writes nothing, and being unable
 *     to look at production is not safety.
 *   - **Writing to a production-named database requires `--confirm-production`
 *     on the command line**, typed out, every time.
 *   - Everything else is allowed.
 *
 * `extract.ts` keeps its own `assertTargetIsAllowed` because it has a second
 * question to ask — whether `--source` and the database agree — but it shares
 * the pattern below so there is one definition of what production means.
 */
import { one } from '../../../common/db';

/**
 * Database names that mean production.
 *
 * Deliberately a prefix match on the real name rather than a list of exact
 * ones: a replica or a dated copy — `worood_hub_2026_11` — is production data
 * and must trip the same guard.
 *
 * The database's own name, and NOT `NODE_ENV`. That was the first version of
 * this check and it was wrong in a way worth recording, because it is the
 * failure mode the guard exists to avoid. Development machines here carry
 * `NODE_ENV=production` in their `.env`, so the guard refused every rehearsal;
 * the only way to get any work done would have been to pass
 * `--confirm-production` on a rehearsal, every time, until it became a habit
 * and then a reflex on the one run where it mattered. A guard that cries wolf
 * is worse than no guard at all, because it trains the override.
 *
 * `current_database()` cannot be wrong about which database is being written
 * to, which is the only question being asked.
 */
export const PRODUCTION_DB = /^worood_hub(_|$)/i;

/** True if `--confirm-production` appears, in either form. */
export const confirmsProduction = (argv: string[]): boolean =>
  argv.some((a) => a === '--confirm-production'
    || a.startsWith('--confirm-production='));

export interface WriteGuard {
  /** The database actually connected to, by its own account. */
  db: string;
  /** Whether that name means production. */
  looksProduction: boolean;
}

/**
 * Decide whether this command may write where it is pointed.
 *
 * Call it in every mode, writing or not: the returned name is what the
 * command should print in its header, and a command that reports which
 * database it is about to touch has prevented more accidents than any flag.
 *
 * @param writing  whether this invocation will write (`--apply` and friends).
 *                 When false this never throws.
 * @param confirmed  whether `--confirm-production` was passed.
 * @param action  what the command would do, as a verb phrase that reads after
 *                "Refusing to" — "import 33,000 movements into", "write
 *                quarantine rows into".
 */
export async function assertWriteAllowed(
  writing: boolean,
  confirmed: boolean,
  action: string,
): Promise<WriteGuard> {
  const db = (await one<any>('SELECT current_database() AS name'))!.name as string;
  const looksProduction = PRODUCTION_DB.test(db);

  if (writing && looksProduction && !confirmed) {
    throw new Error(
      `Refusing to ${action} "${db}", which looks like production.\n`
      + '  This is a step of the production migration, so there is a way '
      + 'through — but not by accident.\n'
      + '  Re-run with --confirm-production if this is genuinely the '
      + 'migration.\n'
      + '  If it is not, point DATABASE_URL at a development database '
      + 'instead.');
  }

  return { db, looksProduction };
}

/** How a command should describe its target in its own header. */
export const describeTarget = (g: WriteGuard): string =>
  `${g.db}${g.looksProduction ? '   ** PRODUCTION **' : ''}`;
