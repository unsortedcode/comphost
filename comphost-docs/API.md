# API

For scripts, dashboards and automation: list stacks with their status, and
start, stop or upgrade them. It lives at `/api/v1` on the address of your admin
page and takes an API key.

To be told when something happens instead of asking, use
[webhooks](WEBHOOKS.md).

- [Make a key](#make-a-key)
- [Send it](#send-it)
- [Endpoints](#endpoints)
- [Actions](#actions)
- [Fields of a stack](#fields-of-a-stack)
- [Errors](#errors)
- [Examples](#examples)

---

## Make a key

**Settings → API Keys → Add API Key.** Choose:

| | |
|---|---|
| **Can** | **Read** lists stacks and their status. **Operate** also runs actions and reads logs. |
| **Stacks** | **All Stacks** covers every stack, including ones you add later. **Chosen Stacks** covers one or several, and nothing else. |
| **Webhooks** | **Manage Webhooks** lets it make [webhooks](WEBHOOKS.md#manage-them-through-the-api) and change those it made. Off unless you tick it. |
| **Expires** | In 30, 90 or 365 days, or never. |

The key starts with `chk_` and is shown **once**. CompHost stores only a hash of
it, so a lost key can't be read back: revoke it and make a new one.

- A key belongs to the admin who made it. It stops working while that admin is
  disabled, and for good once they are deleted or no longer an admin.
- Revoking a key takes effect at once.
- The list shows when and from which address each key was last used.
- A key can't make or change other keys, stacks, users or settings.
- Webhooks a key made stop when it is revoked or expires.

Give each script its own key with only the stacks it needs, so you can revoke
one without breaking the others.

---

## Send it

In either header:

```
Authorization: Bearer chk_…
X-API-Key: chk_…
```

Never put it in the URL, where it would end up in logs.

---

## Endpoints

| | Key | |
|---|---|---|
| `GET /api/v1` | any | This server's name, version and health, and what the key may do |
| `GET /api/v1/stacks` | any | Every stack the key covers, as `{"stacks": […]}` |
| `GET /api/v1/stacks/<id>` | any | One stack |
| `POST /api/v1/stacks/<id>/<action>` | operate | Run an [action](#actions) |
| `GET /api/v1/stacks/<id>/logs?tail=200` | operate | The last log lines of all its services, 10 to 2000, as `{"logs": "…"}` |
| `/api/v1/webhooks` | Manage Webhooks | See [WEBHOOKS.md](WEBHOOKS.md#manage-them-through-the-api) |

Stacks are addressed by `id`, which stays the same for as long as the stack
exists. Find it in `GET /api/v1/stacks`, or in the address of the stack's page.

---

## Actions

| To | Action | Runs |
|---|---|---|
| **Start** | `deploy` | `docker compose up -d`; also applies a changed compose file or `.env` |
| **Stop** | `stop` | `docker compose stop`; keeps the containers |
| **Upgrade** | `update` | `docker compose pull`, then `up -d` |
| Restart | `restart` | `docker compose restart` |
| Take down | `down` | `docker compose down`; removes the containers, keeps volumes and files |
| Pause, resume | `pause`, `resume` | Freezes the containers in place, and carries on |
| Look for new images | `check-updates` | Asks the registries; pulls nothing |

The call answers when the action has finished, so an upgrade with large images
takes a while. Give your client a long timeout: the admin page allows 15 minutes.

```json
{
  "ok": true,
  "exit_code": 0,
  "output": "Container shop-web-1  Started",
  "stack": { "id": 12, "name": "shop", "status": "running" }
}
```

- **Check `ok`, not only the HTTP status.** When Docker Compose itself fails, for
  example because an image doesn't exist, the answer is still a 200, with
  `"ok": false`, the exit code and the reason in `output`.
- `output` holds the last 200 lines. `stack` is the whole stack as it is
  afterwards, shortened above.
- **After `update`, check `pulled` too.** If the images can't be downloaded but
  older ones are there, the stack starts with those: `ok` is `true` and `pulled`
  is `false`. Stacks with images you build yourself always answer
  `"pulled": false`, because those can't be downloaded.
- `exit_code` is `null` for `check-updates`.
- Send one action at a time to a stack. Two at once aren't queued: both run.
- Every action is in the audit log with the key's name.

---

## Fields of a stack

| Field | |
|---|---|
| `id`, `name` | |
| `status` | `running`, `partial` (some services), `paused`, `exited`, `created_stack` (made, not started), `draft` (never deployed) or `unknown` (no containers, for example after `down`) |
| `status_text` | Docker's own wording, such as `running(2)` |
| `updates` | `available`, `count` and `checked_on`, from the last check. `count` is `null` if there never was one |
| `drift` | Number of open problems, such as a compose file changed outside CompHost |
| `backup` | Result of the last scheduled backup, `null` without one |
| `domains`, `ports` | What the stack publishes |
| `storage` | `bytes`, `measured_on` and `items` per volume and folder; `null` until measured |
| `services` | Per container: `service`, `container`, `state`, `cpu_percent`, `memory_bytes` |
| `moved_to` | Where it went, if it was moved to a paired server |

`updates` is as fresh as its `checked_on`. Run `check-updates` first if you need
the answer for right now. CompHost checks by itself, twice a day, only the stacks
that a webhook for **Update Available** covers.

---

## Errors

```json
{ "error": { "code": 403, "message": "Permission Denied" } }
```

| Status | Meaning |
|---|---|
| 400 | Unknown action, not a stack id, or the stack can't do that now; `message` says which |
| 401 | No key, or one that is wrong, expired, revoked, or whose admin is no longer active |
| 403 | The key lacks the right: a read key asked for an action or logs, or a key without **Manage Webhooks** asked for webhooks |
| 404 | No such stack, or not one this key covers |

---

## Examples

Replace the address and the key with yours.

**List stacks and their status**

```bash
export COMPHOST=https://comphost.example.com/api/v1
export KEY=chk_…

curl -fsS -H "Authorization: Bearer $KEY" "$COMPHOST/stacks" \
  | jq -r '.stacks[] | "\(.id)\t\(.name)\t\(.status)\t\(.updates.count // 0) update(s)"'
```

**Start, stop and upgrade a stack**

```bash
curl -fsS -X POST -H "Authorization: Bearer $KEY" "$COMPHOST/stacks/12/deploy"
curl -fsS -X POST -H "Authorization: Bearer $KEY" "$COMPHOST/stacks/12/stop"
curl -fsS -X POST -H "Authorization: Bearer $KEY" --max-time 900 "$COMPHOST/stacks/12/update"
```

**Upgrade a stack from CI, and fail the job if it didn't work**

```bash
curl -fsS -X POST -H "Authorization: Bearer $KEY" --max-time 900 \
  "$COMPHOST/stacks/12/update" | jq -e '.ok and .pulled'
```

**Upgrade every stack the key covers that has updates**

```bash
for id in $(curl -fsS -H "Authorization: Bearer $KEY" "$COMPHOST/stacks" | jq -r '.stacks[].id'); do
  curl -fsS -X POST -H "Authorization: Bearer $KEY" "$COMPHOST/stacks/$id/check-updates" \
    | jq -e '.stack.updates.available' >/dev/null || continue
  curl -fsS -X POST -H "Authorization: Bearer $KEY" --max-time 900 "$COMPHOST/stacks/$id/update" \
    | jq '{stack: .stack.name, ok, pulled}'
done
```

**PowerShell**

```powershell
$h = @{ Authorization = "Bearer chk_…" }
$api = "https://comphost.example.com/api/v1"

(Invoke-RestMethod "$api/stacks" -Headers $h).stacks | Select-Object id, name, status
Invoke-RestMethod "$api/stacks/12/update" -Method Post -Headers $h -TimeoutSec 900 | Select-Object ok, pulled, output
```
