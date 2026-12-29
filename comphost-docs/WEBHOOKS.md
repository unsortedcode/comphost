# Webhooks

CompHost can tell another system when something happens: a new image is
available, a service went down, the disk is filling up, a sign-in failed. It
sends a `POST` with JSON to a URL of yours.

- [Add one](#add-one)
- [Events](#events)
- [The message](#the-message)
- [Answer it](#answer-it)
- [Check the signature](#check-the-signature)
- [Manage them through the API](#manage-them-through-the-api)

---

## Add one

**Settings → Webhooks → Add Webhook.** Enter a name and the URL, tick the events,
and for events about stacks choose **All Stacks** (also the ones you add later)
or **Chosen Stacks**.

- After saving, the **signing secret** is shown once. You need it only if your
  receiver checks signatures.
- **Send Test Message** in the list sends one right away and says how it went.
- **Messages Sent** shows the last 50 with the answer they got. **Send Again**
  repeats one.
- The URL can be `https://` or `http://`, on the internet or in your own network.
  Only CompHost's own container (`localhost`) and link-local addresses are
  refused.
- A webhook belongs to the admin who made it. It stops while that admin is
  disabled, and once they are deleted or no longer an admin. Another admin can
  take it over by opening and saving it.

---

## Events

**About the server**

| Event | When | `data` |
|---|---|---|
| `login.failed` | Wrong password, code or passkey, or refused single sign-on | `account`, `ip`, `method` (`password`, `code`, `passkey`, `sso`), `locked_out`, `count` |
| `login.succeeded` | Someone signed in | `account`, `ip`, `method` (also `fleet`) |
| `storage.low` | Less than the chosen share of the disk is free, 10% unless you change it | `path`, `total_bytes`, `free_bytes`, `free_percent`, `threshold_percent` |
| `certificate.expiring` | 14 days and 3 days before, and when it has expired | `id`, `name`, `domains`, `provider`, `expires_on`, `days_left` |

**About stacks**

| Event | When | `data` |
|---|---|---|
| `stack.update-available` | A newer image is in the registry | `count`, `images` (`service`, `image`, `digest`) |
| `stack.down` | A service that should run doesn't, and it wasn't stopped in CompHost | `services` (`service`, `state`, `exit_code`), `still_running` |
| `stack.recovered` | All services that were down are back | `services` |
| `stack.action` | Someone or something ran an action | `action` (as in [API.md](API.md#actions)), `ok`, `exit_code`, for `update` also `pulled` |
| `stack.drift` | The stack no longer matches what was set up | `code`, `service` |
| `stack.backup-failed` | A backup, or the check that it restores, failed | `target`, `error` |
| `stack.backup-succeeded` | A backup finished | `target` |

How they work:

- **Updates:** a webhook with `stack.update-available` makes CompHost check its
  stacks twice a day. Each new image is reported once.
- **Down and recovered:** looked at once a minute and reported after two looks in
  a row, so a quick restart isn't an alarm. A container without a restart policy
  that ended with exit code 0 counts as a finished job. Services you ignore under
  Status Settings are left out.
- **Storage:** measured where `/data` and the stacks' folder are. Reported once,
  and again only after there was enough space in between.
- **Failed sign-ins:** the first 20 in ten minutes come one by one. The rest come
  as one message with their number in `count`, and `null` for the other fields.
  `account` is also `null` when what was typed isn't an email address, because
  it may be a password.

---

## The message

```json
{
  "id": "msg_9f1c2f0e-7a51-4a37-9b0c-2f7b1c5d8e11",
  "event": "stack.update-available",
  "created_on": "2026-12-29T21:58:22.365Z",
  "server": { "name": "alpha", "version": "1.3.0" },
  "message": "shop: a new image for web",
  "stack": { "id": 12, "name": "shop" },
  "data": {
    "count": 1,
    "images": [{ "service": "web", "image": "nginx:1.27-alpine", "digest": "sha256:…" }]
  }
}
```

- `message` is a sentence you can show as it is.
- `stack` is only there for events about stacks.
- More fields may be added later, so ignore those you don't know.
- **Send Test Message** sends the event `webhook.test`.

Chat services such as Slack or Discord expect their own format, so they need
something in between that translates, such as an automation tool.

---

## Answer it

Answer with any `2xx` status within 10 seconds, and do longer work afterwards.

Anything else counts as failed, redirects included. CompHost then tries again
after 1 minute, 5 minutes, 30 minutes, 2 hours and 8 hours.

- The same message can arrive twice, for example when your answer got lost. Its
  `id` stays the same, so remember the ones you've handled.
- Messages can arrive out of order. Go by `created_on`.

---

## Check the signature

Anyone who knows the URL can send to it. The signature proves that a message
comes from your CompHost. It follows
[Standard Webhooks](https://www.standardwebhooks.com), which has ready-made
libraries for many languages.

| Header | |
|---|---|
| `webhook-id` | The message's `id` |
| `webhook-timestamp` | When this try was sent, in seconds since 1970 |
| `webhook-signature` | `v1,` and the signature |

The signature is the Base64 of an HMAC-SHA256 over
`<webhook-id>.<webhook-timestamp>.<body>`. The key is the part of the secret
after `whsec_`, decoded from Base64. Use the body exactly as it arrived, before
parsing it.

**Node.js**

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function isFromCompHost(secret, headers, body) {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false; // too old
  const key = Buffer.from(secret.replace("whsec_", ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();
  const given = Buffer.from(String(headers["webhook-signature"]).replace("v1,", ""), "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

**Python**

```python
import base64, hashlib, hmac, time

def is_from_comphost(secret: str, headers, body: bytes) -> bool:
    msg_id, timestamp = headers["webhook-id"], headers["webhook-timestamp"]
    if abs(time.time() - int(timestamp)) > 300:  # too old
        return False
    key = base64.b64decode(secret.removeprefix("whsec_"))
    signed = f"{msg_id}.{timestamp}.".encode() + body
    expected = "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
    return hmac.compare_digest(expected, headers["webhook-signature"])
```

**Make New Secret** in the webhook's dialog replaces the secret at once.

---

## Manage them through the API

This needs an [API key](API.md#make-a-key) with **Manage Webhooks** ticked. A key
sees and changes only the webhooks it made. One that covers chosen stacks can
make webhooks for those stacks only, and not for events about the server.

| | |
|---|---|
| `GET /api/v1/webhooks` | The webhooks this key made, as `{"webhooks": […]}` |
| `POST /api/v1/webhooks` | Make one; the answer has its `secret`, this one time |
| `GET /api/v1/webhooks/<id>` | One webhook |
| `PATCH /api/v1/webhooks/<id>` | Change the fields you send; the rest stays |
| `DELETE /api/v1/webhooks/<id>` | Delete it with its messages |
| `POST /api/v1/webhooks/<id>/test` | Send a test message now and say how it went |
| `POST /api/v1/webhooks/<id>/secret` | Make a new signing secret |
| `GET /api/v1/webhooks/<id>/deliveries` | The last 50 messages, newest first |
| `POST /api/v1/webhooks/<id>/deliveries/<delivery id>/resend` | Send one again |
| `GET /api/v1/webhooks/events` | The names of all events |

| Field | |
|---|---|
| `name`, `url` | Required |
| `events` | Required: a list of names from [above](#events) |
| `stacks` | A list of stack ids, or `null` for all the key covers. Default `null` |
| `storage_percent` | For `storage.low`: 1 to 50. Default 10 |
| `enabled` | Default `true` |

Answers also have `id`, `owner` and `api_key` (who made it), `last_delivery`, and
`problem`: why it's off although enabled (`deleted`, `disabled`, `not-admin`,
`key-revoked` or `key-expired`), else `null`.

```bash
export COMPHOST=https://comphost.example.com/api/v1
export KEY=chk_…

curl -fsS -X POST "$COMPHOST/webhooks" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "Alerts",
    "url": "https://example.com/hook",
    "events": ["stack.update-available", "stack.down", "storage.low", "login.failed"]
  }'
```

Webhooks a key made stop when the key is revoked or expires. An admin can keep
one by opening and saving it in Settings → Webhooks.
