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

## What release.sh does on its own, and why it is not enough

Read before trusting the steps below. `release.sh` restarts the worker **at
line 190, before the health gate at line 218**. Its own order is:

1. swap the symlink
2. `systemctl restart worood-hub-api` — `ExecStartPre` runs the migrations
3. `systemctl restart worood-hub-worker`, **if the unit is enabled**
4. `systemctl reload nginx`
5. poll the API health URL
6. if healthy, check the worker came back

So simply stopping the worker and running `release.sh` does **not** give the
required order. The worker returns at step 3, before anything has verified
that the migrations succeeded or that the API is healthy. Stopping it first
closes the old-build-meets-new-schema window, which is what it was for, but it
does not hold the worker back until the release is known to be good.

There is a second problem, and it is worse. On a failed health check
`release.sh` swaps the symlink back and restarts **both** the API and the
worker on the previous release (lines 246-256). **The migrations do not roll
back with it.** For `0091` that leaves the old build — the one with
`ON CONFLICT (shopify_gid)` — running against the new composite schema, not
for a few seconds but as the steady state, until somebody intervenes. Every
sync and webhook upsert fails from that moment.

## The sequence

Run on the host, as root, from the deploy directory. `$REF` is the release
ref. Step 5 reads `$API_PORT` and `$HEALTH_PATH`, so source the settings
first: `set -a; . ./deploy.env; set +a` — they default to `3000` and
`/api/v1/health`.

The worker is **disabled**, not merely stopped. That is the whole trick:
`release.sh` restarts it only `if systemctl is-enabled`, so disabling it makes
the release skip the worker entirely, leaves `WORKER_RESTARTED=0`, runs the
health gate on the API alone, and — if the release fails — does not drag the
worker back up on an old build that can no longer talk to the database.

```bash
# 1. Record the state, so the end can be compared with the start.
systemctl is-active  worood-hub-worker.service
systemctl is-enabled worood-hub-worker.service     # expect: enabled

# 2. Take the worker out of the release's path. BOTH commands.
#    stop  -> no old-build process meets the new schema
#    disable -> release.sh will not bring it back before the gate
systemctl stop    worood-hub-worker.service
systemctl disable worood-hub-worker.service

# 3. Release. Symlink swap, API restart, and the API unit's ExecStartPre
#    applies 0090, 0091 and 0092. The worker is absent throughout.
./release.sh "$REF"
```

**Stop here if `release.sh` exited non-zero.** Do not start the worker. Go to
*If it has to be rolled back* below — the database is ahead of the code and
starting the worker makes that worse, not better.

```bash
# 4. Verify the migrations actually applied, before anything else runs.
journalctl -u worood-hub-api.service -n 80 --no-pager | grep -i 'applying 009'
#    expect three lines: 0090, 0091, 0092, each ending "ok"

# 5. Verify the API is healthy on its own. release.sh has already gated on
#    this; checking again costs nothing and is the gate for step 6.
systemctl is-active worood-hub-api.service
curl -fsS --max-time 3 "http://127.0.0.1:${API_PORT}${HEALTH_PATH}" && echo OK

# 6. Only now, bring the worker back — and re-enable it, or it stays down
#    across the next reboot.
systemctl enable worood-hub-worker.service
systemctl start  worood-hub-worker.service

# 7. Verify it. The worker has no HTTP endpoint, so "is it still up a few
#    seconds later" is the whole check — the thing that kills it is a bad
#    migration or a missing variable, and both show up immediately.
sleep 5
systemctl is-active  worood-hub-worker.service     # expect: active
systemctl is-enabled worood-hub-worker.service     # expect: enabled
```

Step 6 is the one that can be forgotten and the only one with lasting
consequence: a worker left stopped *and disabled* means no scheduled sync, no
reconcile and no webhook draining, across reboots, and the API health gate
will never notice.

## Checks before declaring it done

```bash
# The worker is on the new build, not merely alive.
systemctl show worood-hub-worker.service -p ExecMainStartTimestamp

# No conflict-target errors in either unit since the release.
journalctl -u worood-hub-api.service --since '10 min ago' --no-pager   | grep -i 'no unique or exclusion constraint' || echo 'clean'
journalctl -u worood-hub-worker.service --since '10 min ago' --no-pager   | grep -i 'no unique or exclusion constraint' || echo 'clean'
```

That last grep is the specific sentence Postgres uses when an `ON CONFLICT`
target matches nothing. Finding it means the schema and the build disagree.
Finding none means the thing this sequence exists to prevent did not happen.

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
