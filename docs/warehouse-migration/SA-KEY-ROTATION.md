# Rotating the Warehouse service-account key

An operational runbook. It outlives the migration: the same procedure applies
to any later rotation, scheduled or forced.

Written 2026-12-08, because the key in use has to be treated as exposed.

---

## Why this is being done now

On 2026-12-08, while verifying which Warehouse switches were set on
production, a diagnostic printed **every** `WAREHOUSE_*` variable in the
running process rather than only the three switch names. `WAREHOUSE_SA_KEY_B64`
is one of those variables, so the whole service-account key — including its
private key — was written into a Claude Code session transcript.

That transcript is stored locally and was sent to a model API. Nobody outside
has been shown it, and there is no evidence of misuse. None of that makes the
key secret again. **A private key that has been written anywhere it was not
meant to go is a key to replace, not a key to reason about.**

| | |
|---|---|
| Service account | `worood-hub-warehouse@worood-hub-integrations.iam.gserviceaccount.com` |
| Project | `worood-hub-integrations` |
| Exposed key id | `b52109907ada24497faae89eea6b9e345a65359a` |
| Exposed on | 2026-12-08, in a terminal session on the operator's machine |
| Stored as | `WAREHOUSE_SA_KEY_B64` in `/etc/worood-hub/api.env` (`root:worood 0640`) and in the developer `.env` |

A key id is not a secret. It is printed here so the right key is the one
deleted.

## What the key can do, stated honestly

It is a Google service-account key. It authenticates as that service account
and nothing else — it carries no Google Workspace user's access, and it can
reach only the spreadsheets that have been **shared with that account**.

| | |
|---|---|
| Real workbook `1887QJM7…` | should be **Viewer**. Confirm it — step 0 |
| Test workbook `1JmOjN6x…` | **Editor**: the application has been writing to it |
| Anything else shared with the account | whatever it was shared as |

So the realistic worst case is: read the two Warehouse workbooks, and write to
the Test one. Not the AWS account, not the database, not HUB itself.

`warehouse-sheet.client.ts` asks Google for `spreadsheets.readonly` when the
client is built read-only and `spreadsheets` otherwise, so the migration's own
reads of the Real workbook are minted read-only at Google. That protects the
Real book from *our* code. It does not constrain anybody holding the key.

---

## 0. Before rotating — confirm the blast radius

**Where:** Google Drive, as an owner of each workbook.

1. Open the **Real** workbook's sharing dialog. The service account should be
   **Viewer**. If it is Editor or Content manager, lower it now — the
   migration has never needed more, and the standing instruction is that the
   Real workbook is never written to.
2. Open the **Test** workbook's sharing dialog and note what it has.
3. In Google Cloud console → IAM & Admin → Service Accounts → this account →
   **Keys**, confirm `b52109907ada…` is listed and note any key you do not
   recognise.
4. Check usage since the exposure. Cloud Logging, project
   `worood-hub-integrations`:

   ```
   protoPayload.authenticationInfo.principalEmail="worood-hub-warehouse@worood-hub-integrations.iam.gserviceaccount.com"
   timestamp >= "2026-12-08T00:00:00Z"
   ```

   **Expect** only calls from the server's address and from the operator's
   machine during this migration. Anything else is an incident, not a
   rotation — stop and treat it as one.

---

## 1. Create the replacement key

**Where:** Google Cloud console, or `gcloud` on a trusted machine.
**Changes production:** no.

A service account may hold up to 10 keys at once. Creating the new one does
**not** disturb the old one, which is what makes this a zero-downtime change:
both are valid until the old one is deleted.

```bash
gcloud iam service-accounts keys create /tmp/wh-sa-new.json \
  --iam-account=worood-hub-warehouse@worood-hub-integrations.iam.gserviceaccount.com \
  --project=worood-hub-integrations
```

Or console → Service Accounts → the account → Keys → **Add key** → Create new
key → **JSON**.

**Write down the new key id** that the command or the console reports. Step 5
needs to know which one to keep.

**Do not open the file, `cat` it, echo it, paste it into a chat, or commit
it.** Everything below moves it by redirection only.

## 2. Encode it, without displaying it

**Where:** the machine that downloaded the key.

The variable is the whole JSON file, base64-encoded on one line. A PEM key is
multi-line, and in an env file its newlines arrive as the two characters `\`
and `n`; the signature then fails with an error about key format that sends
people looking at sharing permissions instead. Base64 avoids all of it.

```bash
base64 -w0 /tmp/wh-sa-new.json > /tmp/wh-sa-new.b64
wc -c < /tmp/wh-sa-new.b64        # sanity only: expect ~3,200 bytes
```

On macOS, `base64 -i /tmp/wh-sa-new.json | tr -d '\n' > /tmp/wh-sa-new.b64`.

Sanity-check it decodes to what you think, **without printing the key**:

```bash
base64 -d < /tmp/wh-sa-new.b64 | python3 -c \
  "import json,sys; d=json.load(sys.stdin); print(d['client_email'], d['private_key_id'])"
```

**Expect** the service-account email and the new key id. Those two are not
secrets.

## 3. Install it on the server

**Where:** on the server, as a user with sudo.
**Changes production:** yes — the credential the Warehouse reads Sheets with.

Keep a copy of the current line first. It is the rollback.

```bash
sudo cp -a /etc/worood-hub/api.env /etc/worood-hub/api.env.bak-$(date -u +%Y%m%dT%H%MZ)
sudo ls -l /etc/worood-hub/api.env.bak-*
```

Copy the base64 file to the server by whatever channel you already trust for
this host — `scp` to a path only root can read, or paste into
`sudo tee` on an interactive session. Then replace the line in place, without
the value ever appearing in a shell history or on screen:

```bash
# on the server, with /tmp/wh-sa-new.b64 present and root-owned
sudo python3 - <<'PY'
import io, pathlib
val = pathlib.Path('/tmp/wh-sa-new.b64').read_text().strip()
p = pathlib.Path('/etc/worood-hub/api.env')
lines = p.read_text().splitlines()
out, seen = [], False
for ln in lines:
    if ln.startswith('WAREHOUSE_SA_KEY_B64='):
        out.append('WAREHOUSE_SA_KEY_B64=' + val); seen = True
    else:
        out.append(ln)
if not seen:
    out.append('WAREHOUSE_SA_KEY_B64=' + val)
p.write_text('\n'.join(out) + '\n')
print('replaced' if seen else 'appended')
PY

# ownership and mode must survive the rewrite
sudo chown root:worood /etc/worood-hub/api.env
sudo chmod 0640        /etc/worood-hub/api.env
sudo ls -l /etc/worood-hub/api.env

# the file still has exactly one of each variable, and no stray newline
sudo grep -c '^WAREHOUSE_SA_KEY_B64=' /etc/worood-hub/api.env   # expect 1
```

Then destroy the copies:

```bash
sudo shred -u /tmp/wh-sa-new.b64
```

and on the machine that created it:

```bash
shred -u /tmp/wh-sa-new.json /tmp/wh-sa-new.b64
```

## 4. Restart and verify

**Where:** on the server.

```bash
sudo systemctl restart worood-hub-api worood-hub-worker
sleep 5
systemctl is-active worood-hub-api worood-hub-worker
curl -fsS --max-time 5 http://127.0.0.1:3000/api/v1/health
curl -fsS --max-time 8 https://hub.worood.co/api/v1/health
```

**Expect** both active and both health checks 200.

Health alone does not prove the key works — the Sheets client is built lazily
and a bad key fails on the first read, not at boot. Prove it reads:

```bash
# a Warehouse read that goes to the spreadsheet
curl -fsS --max-time 20 -H "Authorization: Bearer $TOKEN" \
  http://127.0.0.1:3000/api/v1/warehouse/warehouses | head -c 200
```

**Expect** the warehouse list, not an error. Then confirm nothing is
complaining:

```bash
sudo journalctl -u worood-hub-api -n 200 --no-pager | grep -iE \
  'WAREHOUSE_SA_KEY_B64|invalid_grant|unauthorized|WarehouseSheetOff' || echo "clean"
```

**Expect** `clean`. `invalid_grant` means the key was not installed
correctly — roll back (below) rather than deleting the old key.

Do the same for the worker, which shares the credential and drains the sheet
outbox:

```bash
sudo journalctl -u worood-hub-worker -n 100 --no-pager | grep -iE \
  'invalid_grant|unauthorized|WarehouseSheetOff' || echo "clean"
sudo -u postgres psql -At -d worood_hub -c \
  "SELECT COUNT(*) FROM wh_sheet_events WHERE status IN ('PENDING','SENDING','FAILED')"
```

**Expect** `clean` and `0`. A write queued and failing is the symptom of a key
that can read but no longer has Editor on the Test workbook.

## 5. Delete the exposed key — only after step 4 is clean

**Where:** Google Cloud console or `gcloud`.
**Reversible:** **no.** A deleted key cannot be restored; a replacement would
have to be issued and installed again.

```bash
gcloud iam service-accounts keys delete b52109907ada24497faae89eea6b9e345a65359a \
  --iam-account=worood-hub-warehouse@worood-hub-integrations.iam.gserviceaccount.com \
  --project=worood-hub-integrations
```

Then list what remains and confirm only the new key and Google's own
managed keys are there:

```bash
gcloud iam service-accounts keys list \
  --iam-account=worood-hub-warehouse@worood-hub-integrations.iam.gserviceaccount.com \
  --project=worood-hub-integrations
```

Give it a few minutes and re-check the service logs for `invalid_grant`.
Deleting the wrong key shows up here and nowhere earlier.

## 6. The developer copy

The same key is in the developer `.env` at the repository root, which is how
the read comparison was run against the Real workbook. It is covered by
`.gitignore` and has never been committed — confirm rather than assume:

```bash
git log --all --oneline -- .env          # expect no output
git check-ignore -v .env                 # expect a .gitignore line
```

Replace the value there with the new key, or better, **issue that machine its
own key** so a developer laptop and the production server are not one
credential. Either way the old value must go, because deleting the key in
step 5 makes it useless anyway and a dead credential in a file teaches people
to ignore the file.

---

## Rollback

Until step 5, rollback is complete and costs a restart:

```bash
sudo cp -a /etc/worood-hub/api.env.bak-<stamp> /etc/worood-hub/api.env
sudo chown root:worood /etc/worood-hub/api.env && sudo chmod 0640 /etc/worood-hub/api.env
sudo systemctl restart worood-hub-api worood-hub-worker
curl -fsS --max-time 5 http://127.0.0.1:3000/api/v1/health
```

After step 5 the old key no longer authenticates and the only way forward is
to issue another key and repeat from step 1.

Remove the backups once the new key has run for a day — they contain the
exposed value:

```bash
sudo shred -u /etc/worood-hub/api.env.bak-*
```

---

## When the Warehouse cutover completes, this credential can go entirely

Worth saying because it changes what rotation is for.

After `WAREHOUSE_READS=postgres` the spreadsheet is no longer read, and after
`WAREHOUSE_WRITES=postgres` it is no longer written. At that point nothing in
the running application needs Google Sheets access at all, and
`WAREHOUSE_SA_KEY_B64` can be removed from `api.env` and the service account's
access to both workbooks revoked.

Do that as its own change, **after** the cutover has been stable long enough
that nobody is considering the rollback described in
`PRODUCTION_CUTOVER.md` §13 — that rollback replays writes into the Sheet and
needs this credential to exist.

Until then: rotate, and keep it.
