# Releasing migration 0091 — stopping the worker first

**Written for: whoever runs the `0091` release on the production host.**

**Not executed. This file is the sequence, not a script to pipe into a shell.**
It applies to the one release that carries migration `0091`. Ordinary releases
do not need it, and it should not become a habit.

## Why this release is different

`release.sh` restarts the API, and the API unit runs the migrations in its
`ExecStartPre`. `systemctl restart` stops the old API first, so the old API
never sees the new schema. The worker is the exception:

- `worood-hub-worker.service` has **no `ExecStartPre`** — by design, so that
  migrations run exactly once per deploy rather than racing in two units.
- `release.sh` restarts it at line 190, **after** the API at line 176.

For ordinary migrations that gap does not matter. `0091` is the one where it
does, because the moment it commits, `ON CONFLICT (shopify_gid)` stops matching
any constraint, and Postgres raises rather than guessing. The worker runs the
BullMQ consumers and the schedulers, which is exactly the code holding those
upserts. So for a few seconds a worker running the *old* build would be writing
against the *new* schema.

The damage is bounded — a failed sync pass, and the reconciler retries from the
watermark rather than losing the window; a webhook job fails and BullMQ retries
it. Nothing is written wrongly, because the statement does not execute at all.
But it produces a burst of errors during a release that is otherwise clean, and
an error during a schema change is the worst possible moment to have to decide
whether it matters.

Stopping the worker first removes the window entirely.

## The sequence

Run on the host, as root, from the deploy directory. `$REF` is the release ref.

```bash
# 1. Confirm what is running now, so the final state can be compared to it.
systemctl is-active worood-hub-worker.service
systemctl is-enabled worood-hub-worker.service

# 2. Stop the worker. Jobs in flight finish or are returned to the queue by
#    BullMQ; nothing is lost by stopping, which is why this is safe to do
#    before rather than after.
systemctl stop worood-hub-worker.service

# 3. Release as usual. This swaps the symlink, restarts the API, and the
#    API's ExecStartPre applies 0090, 0091 and 0092. The worker is down
#    throughout, so no old-build job can touch the new schema.
./release.sh "$REF"

# 4. release.sh will have tried to restart the worker itself at its line 190.
#    If the worker was stopped-but-enabled it restarts it on the new build,
#    which is the wanted end state. Confirm rather than assume:
systemctl is-active worood-hub-worker.service

# 5. If it is NOT active, start it. This is the only step that can be
#    forgotten and the only one with lasting consequence: a worker left down
#    means no scheduled sync, no reconcile and no webhook draining, and the
#    API health gate will not notice.
systemctl start worood-hub-worker.service
systemctl is-active worood-hub-worker.service
```

## Checks before declaring it done

```bash
# The migrations that were supposed to run, did.
journalctl -u worood-hub-api.service -n 60 --no-pager | grep -i 'applying 009'

# The worker is on the new build and not merely alive.
systemctl show worood-hub-worker.service -p ExecMainStartTimestamp

# No conflict-target errors in either unit since the release.
journalctl -u worood-hub-api.service --since '10 min ago' --no-pager \
  | grep -i 'no unique or exclusion constraint' || echo 'clean'
journalctl -u worood-hub-worker.service --since '10 min ago' --no-pager \
  | grep -i 'no unique or exclusion constraint' || echo 'clean'
```

That last grep is the specific sentence Postgres uses when an `ON CONFLICT`
target matches nothing. Finding it means the schema and the build disagree —
most likely the worker is on an older release than the API. Finding none means
the thing this sequence exists to prevent did not happen.

## If it has to be rolled back

`release.sh` has its own rollback path and swaps the symlink back. **The
migrations do not roll back with it.** `0091` has no down-migration, and
writing one is not the answer: reverting to a single-column unique on
`shopify_gid` would fail outright the moment two stores hold the same id, and
would succeed silently while only one store exists — which is the state that
hides the problem rather than the one that reveals it.

So the supported recovery is forward: the old build cannot run against the new
schema, and must not be left doing so. If the new build has to come out, the
code change and the migration come out together, as a new release, on a
database that has no second store in it yet. While Global is unactivated that
is always true, which is the reason this phase lands before any Global shop
record exists rather than after.
