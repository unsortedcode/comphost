# Features

Everything CompHost does today, grouped by area. Upstream Nginx Proxy Manager
features (proxy hosts, redirections, 404 hosts, streams, access lists,
certificates with 80+ DNS providers, multi-user RBAC, audit log) all work
unchanged and aren't repeated here — this is what the fork adds or fixes.

---

## Domains

- **One list of everything served.** Proxy, redirection and 404 hosts, one row
  per domain, plus stream ports. Each row shows its type, where it goes (stack ▸
  service for hosts that belong to a stack), its SSL state with days left, and
  whether nginx is actually serving it. Upstream's four separate host pages are
  gone; their old URLs open the matching filtered view.
- **Filters** for type, SSL state, stack and "needs attention" (expiring or
  expired certificate, nginx rejected the config, drift, an unlinked stack
  target). They live in the URL, so the dashboard and stack pages link straight
  to a view.
- **From a row**: edit the host, open its stack, enable/disable or delete it.
  The Add menu covers every host type, plus exposing a stack service.
- **Linking existing hosts to stacks.** A host set up before its stack was
  adopted (typically targeting a container name or IP) gets a link suggestion
  when its target matches exactly one stack service. Linking records the
  association only: the host's target and nginx config stay as they are.
- **Stack pages**: each stack has a page with its status, actions, services,
  drift findings and the domains it serves.
- **Permissions**: each host type is filtered by its own permission, so a user
  sees exactly the hosts they could see before. A denied permission check now
  returns 403; it used to fall through to a 404 (an upstream bug).

---

## Stacks

**Managing compose files**
- Stacks list with live status, YAML editor, create / edit / delete.
- Compose validated on save — create and update run `compose config -q`, so a bad
  file is rejected with the parser's own message and rolled back rather than
  failing later at deploy time.
- Editing a stack shows its compose file and its `.env` on one page, as creating
  one does, and says which variables still need a value. Both are checked
  together and saved together, or neither is, so a new setting and the variable
  it reads go in at once.
- `docker run` → compose import (composerize), for pasting commands out of a
  project's README.
- Per-stack `.env` editor: the file's variables in file order (or A–Z), each
  with its comments, then the ones the compose file references (`${VAR}`,
  `${VAR:-default}`) and `.env` doesn't set, with their inline defaults. Saving
  sets only the edited values, in place: comments, order, `export`, quoting and
  line endings stay, and an unset variable left empty isn't written. The file is
  read by compose's own rules (checked against compose by
  `backend/test/env-file/run.js`), including values quoted over several lines.
  Names and values are validated server-side, so a bad entry can't corrupt the
  file. Password managers are asked to leave these fields alone, as in the other
  settings that hold a secret for another system.
  **Add Variable** adds one at the end of the file; `NAME=value` typed or pasted
  as the name fills in both.
  **Raw** shows the file as it is, to edit whole, and **Upload .env** reads one
  from your computer. Both make a draft that says which variables it adds,
  changes and removes; nothing is written until you save, and not if someone
  changed the file on the server meanwhile.
  **Generate** fills a value with a random password, a hex or base64 secret, a
  UUID, or an SSH key pair (Ed25519 or RSA, made by `ssh-keygen` on the server
  and not kept there): the private key goes in as one quoted line that compose
  expands back to the PEM, the public key into `NAME_PUB`.

**Lifecycle**
- Deploy / restart / stop / down / update, each streaming live `docker compose`
  output into a modal with a spinner and the exit status — not a blind wait.
- Logs: `compose logs -f` streamed as SSE into an xterm view.
- Console: interactive `compose exec` terminal over WebSocket (node-pty).

**Status**
- Status is parsed from per-container counts, with a **Partial** state for "some
  services up, some not" — a one-shot init container that exits 0 by design no
  longer makes a healthy stack read as Exited. The badge tooltip shows compose's
  own wording.
- Per-stack **ignore list**: exclude named services (init/migration containers)
  from the status calculation entirely.
- Adopted stacks resolve status via their compose file path, not just their name
  — compose derives the project name from the directory, which needn't match the
  name a stack was adopted under.

**Drift watch**
- Every two minutes, and a few seconds after any relevant docker event, each
  stack is checked against what CompHost set up.
- A service behind a host that dropped off the `comphost` network or lost its
  alias (e.g. `docker compose up` run on the box recreated it) is **re-attached
  automatically**.
- Reported, not changed: the compose file edited outside CompHost (with an
  Accept action that makes the current file the new baseline), a missing compose
  file, a service behind an enabled host that isn't running, and a host whose
  target IP the service no longer has. Aliases on `comphost` that no host uses
  are listed for information.
- Findings show on the affected Domains rows, as a badge in the Stacks list and
  on the stack page; each is written to the audit log once, each repair
  separately. Stacks without a baseline (anything from before 0.10) get one on
  the first scan, so upgrading raises no false alarms.

**Adoption**
- Discover compose projects already running on the host and adopt them *in place*
  (`compose_dir`), so an existing box migrates without moving files or disturbing
  running containers.
- Browse tab: walk the directories CompHost can see and adopt a project that is
  currently **down** — those never appear in `docker compose ls`. Directory names
  only, never file contents, gated on `stacks:create`; already-managed
  directories are marked, the stack name is suggested from the folder, and the
  compose file may live outside the stacks directory.

---

## Publishing services

- **Auto-expose** — attach a service to the shared `comphost` network with a DNS
  alias and create a proxy host targeting `alias:port`. Optionally in one step:
  request a Let's Encrypt certificate, create the Cloudflare DNS record, and put
  HTTP basic auth in front. Re-attaches automatically after redeploys.
- **Port and alias discovery** from compose `ports`/`expose`, falling back to the
  image's own exposed ports. Aliases declared in the user's compose file win over
  generated ones and are preserved.
- **TCP/UDP exposure** — publish a non-HTTP service (game server, database) as an
  nginx stream host over the same alias mechanism, with ports pre-filled from the
  container's exposed ports.
- **"Exposed As" column** — proxy domains (with a lock icon when SSL is on) and
  stream ports listed inline per stack, linking to the stack's Domains view.
- **Cascade cleanup** — deleting a stack removes the proxy hosts *and* stream
  hosts CompHost created for it. Adopted stacks keep their directory.

---

## Mail relay

- Hosted services send mail to **`smtp`, port 25 or 587**, on the `comphost`
  network, with no login and no TLS. Nothing is published on the host.
- CompHost picks one of the configured **upstream servers by sender address**:
  an exact address, then `@domain`, then `*`. A sender with no route is refused
  with a 550, so the app sees a real error.
- **Send As**: a route can replace the sender with the address the upstream
  accepts. The original sender goes into `Reply-To` (an existing one can be
  kept) and `X-Original-From`. Only the headers change; the body passes through
  byte for byte.
- **Pass-through**: a message is accepted only once the upstream accepted it,
  and the upstream's error is relayed otherwise. Nothing is queued or stored.
- Settings → Mail Relay: lists of upstream servers (with a connection test) and
  routes, each added and edited in a dialog, a test message, and the last 50
  deliveries.
- **Per stack**: CompHost tells which stack is sending by the container's
  address on the `comphost` network. A stack sends only once an admin allows it
  (the stack's Mail card), optionally only as listed addresses or `@domains`,
  checked against both the envelope sender and the `From:` line. Containers
  outside managed stacks need "may send too" in Settings → Mail Relay. On
  upgrade, stacks that existed while the relay was on keep access, and so do
  other containers; new stacks start without.
- Only the `comphost` subnet is admitted. New installs get the `smtp` alias from
  `docker-compose.yml`; running installs get it at startup, unless another
  container already answers to `smtp`. Stream hosts on 25/587 and the relay
  refuse each other.

---

## DNS and certificates

- **Cloudflare integration** — accepts an API Token *or* a legacy Global API Key
  and works out which was pasted, instead of making the user declare it.
  Validated on save with the actual error surfaced.
- **DNS records on host creation** — proxy, 404 and redirection hosts can create
  their Cloudflare A record when saved. Existing records are never repointed; the
  form warns before saving if the name already resolves elsewhere, or isn't in a
  zone the token can see.
- **DNS before the certificate** — the certificate form (Let's Encrypt),
  Settings → Secure Admin Panel and a stack's Expose can point the domain at
  this server through Cloudflare first: the record is created, unproxied for
  an HTTP challenge, and CompHost waits until the zone's nameservers answer
  before asking Let's Encrypt, so the challenge on port 80 reaches this server.
  A record that already points here is left alone; one that points elsewhere is
  repointed only for an admin, anyone else is told where it points. Wildcard
  names get no record. Expose checks the domains and permissions before
  touching DNS.
- **Grey-clouded during issuance** — a proxied record makes Cloudflare answer the
  ACME challenge instead of us, so the record is created unproxied while a
  certificate is being issued.
- **Propagation wait** — after creating a record, CompHost polls the zone's
  authoritative nameservers (bypassing local negative caching) before requesting
  a certificate. If the CA's first lookup misses, that NXDOMAIN is cached on
  *their* side and the retry fails too, so this is done up front.
- **DNS-01 with the saved token** — a Cloudflare DNS-challenge certificate
  uses the token from Settings → Cloudflare unless it is given credentials of
  its own. Nothing is copied into the certificate: the credentials file is
  rebuilt before every issue and renewal, so rotating the token in Settings
  covers every such certificate. Auto-expose can request its certificate this
  way too, so a service can get HTTPS on a box whose port 80 isn't reachable.
- **DNS pre-flight** — refuses to spend a Let's Encrypt attempt on a name that
  doesn't resolve at all, with a message that names the fix. Skipped for DNS-01
  and wildcards.
- **Real certbot errors** — certbot fails with a non-public `CommandError`, so
  the API used to replace the reason with "Internal Error". The actual cause
  (challenge blocked by a CDN, NXDOMAIN, rate limit, bad account email) is now
  extracted from both stdout and stderr and returned.

---

## Compose policy

A compose file can mount `/`, the Docker socket or run privileged, which makes
whoever writes one root on the server. Admins, and users an admin marks
**trusted with the host** (Users → Permissions), write compose files freely.
For everyone else, every compose file and `.env` they save, and every deploy,
update or restore they start, is checked first:

- **How:** on what compose itself resolves (`docker compose config` with every
  profile on), run in a throwaway container that sees only the stack's folder,
  with no network and a clean environment. Includes, `extends` and env files
  outside the folder don't exist there, and `${VAR}` can't read CompHost's
  environment. Paths are then checked with symlinks resolved.
- **Refused** (each with its rule id, listed in the error and the audit log):
  privileged containers and hooks; capabilities beyond the usual few;
  loosened `security_opt`; devices and GPUs; host or another container's
  network, PID, IPC, UTS, user or cgroup namespace; other runtimes and cgroup
  parents; kernel sysctls; bind mounts, config and secret files outside the
  stack folder (and symlinks leading out); the Docker or another runtime's
  socket; volume drivers and `driver_opts` that bind host paths; other stacks'
  volumes; `volumes_from` other containers; secrets read from CompHost's
  environment; another project `name`; `COMPOSE_*` and `DOCKER_HOST` in `.env`;
  networks other than `comphost`; non-bridge network drivers; reserved or taken
  names on `comphost`; `comphost.*` labels.
- **Ports, builds, registries, limits:** published host ports only inside the
  range an admin grants (none by default: publish through Expose); `build:`
  only when granted, from inside the stack folder; images only from the
  registries listed, if any; optional caps on memory, CPUs and containers across
  the user's stacks (services then need limits).
- **Existing stacks** keep running: on upgrade their files count as accepted. A
  restricted user may redeploy files a trusted user accepted, unchanged; any
  change is checked.
- **Exempt** (admins, on the stack page): for a stack that needs more, such as a
  monitoring agent with the socket. Restricted users may run it but not change
  its compose file or `.env`.
- Compose runs without CompHost's secret-looking environment variables
  (passwords, tokens, keys), whoever's stack it is.
- Fixtures: `node test/compose-policy/run.js` in the container runs 55 compose
  files, each refused by its rule and accepted once fixed. CI runs them on
  every image before it's pushed.

## Hardening notes

- **Custom nginx configuration** ("Advanced" on hosts and locations) can only be
  set or changed by an admin — it can reach the whole server. Other users can
  still edit a host an admin configured, leaving that part as it is. Host
  fields that end up in nginx config (domains, forward hosts, paths) are checked
  for nginx syntax whoever saves them.
- **New users** start view-only, without console or publishing rights; an admin
  grants more.
- **Sessions:** the API doesn't allow credentialed cross-origin requests, a
  browser session never receives its token, and no token lives longer than a
  week. Behind the admin domain's HTTPS host the session cookie is `Secure` and
  the domain sends HSTS. Admin domains secured before 0.21 get HSTS on the
  first start of 0.28, if https is forced with a Let's Encrypt certificate
  (with a self-signed one a browser couldn't click through a warning any more);
  an admin who turns it off again afterwards is left alone. **Sign Out Everywhere** (user menu) ends every session
  of your account; an admin resetting someone's password ends theirs.
- **Second sign-in step:** an authenticator app (TOTP, with backup codes) or
  passkeys (user menu → Passkeys: a phone, security key or password manager).
  A passkey works on the domain it was added on, which must be an https domain
  (or localhost). **Admins must have one:** until they do, they see only the
  setup page, and the API answers them 403 for everything else; their last
  factor can't be removed. Calls from inside the container (the installers'
  setup) aren't held to this. `COMPHOST_ADMIN_2FA=optional` in `.env` drops the
  requirement; `COMPHOST_DISABLE_2FA=true` turns the second step off for
  everyone — the way back in after losing phone and backup codes.
- **Single Sign-On** (Settings → Single Sign-On) — sign in through an OpenID
  Connect provider (Authentik, Authelia, Keycloak, Pocket ID, Zitadel, …) with
  the authorization code flow and PKCE; the ID token's signature is checked
  against the provider's published keys. Only people who already have an
  account here sign in this way, matched by the email address the provider
  marks as verified: signing in never creates an account, and a disabled
  account stays out. The provider's two-factor rules apply to these sessions,
  so CompHost asks for no code of its own after it, admins included. Signing
  in with a password keeps working, and the sign-in page offers both. The
  settings tab shows the redirect URI to register at the provider and a logo
  for its app tile (`/logo.svg`). The client secret is stored encrypted and
  never shown again.
- **Resetting someone else's sign-in:** an admin can give a user a new
  password (Users → ⋮ → Set Password, with Generate) or remove their second
  step (Users → ⋮ → Reset Two-Factor: their authenticator app and passkeys go).
  Either ends that user's sessions and is in the audit log. After a reset the
  user signs in with the password alone; an admin is then asked to set up a
  new second step. Nobody resets their own this way, and a user another server
  keeps in sync is reset there.
- **Signing in:** after 5 wrong passwords, 2FA codes or passkey answers from one address, that
  address waits 15 minutes for that account; after 30 from anywhere, everyone
  but addresses that signed in to it before waits. A 2FA challenge allows 5
  wrong codes. nginx rate-limits every `/api/tokens` call that submits
  credentials.
- **Network:** the backend listens on 127.0.0.1 only (nginx in the same
  container talks to it). nginx takes the client address from `X-Real-IP` only
  when the request comes from this server itself, not from private networks,
  so a container can't pose as another address to get past access lists. Behind
  another reverse proxy, add its address with `set_real_ip_from` in
  `/data/nginx/custom/http_top.conf`.
- **Docker socket:** the backend gets the socket's group as a supplementary
  group, and nginx runs in a group of its own. With `PUID`/`PGID` unset both run
  as root, though, and nginx could open the socket too. So hosts and streams
  can't forward to a unix socket (`unix:/…`), whoever sets them up, and one made
  before 1.1.2 that leads to the Docker socket is disabled at start, with a line
  in the log and the audit log. Only admins can write custom nginx config. CompHost
  no longer changes the host socket's group (which handed Docker to every host
  account in that group); a socket an older version changed is reported at
  start, with how to give it back.
- **Supply chain:** the Docker CLI, compose plugin, restic and s6-overlay are
  checked against pinned SHA256 sums when the image is built; the base and
  builder images are pinned by digest; CI's actions are pinned to commits;
  CompHost's own dependencies are scanned (Trivy) before every build, and a
  critical vulnerability with a fix stops the release; the finished image is
  scanned and reported before it's pushed; npm dependencies are audited too.
- **Uploads** (custom certificates) are read only for signed-in users, up to
  1 MB a file; the admin site accepts bodies up to 64 MB.
- **Secrets at rest:** passwords, tokens and keys CompHost stores (backup
  targets, paired servers' keys and repository passwords, mail servers,
  registry logins, the Cloudflare token, 2FA secrets, access-list passwords,
  custom certificate keys, DNS provider credentials) are encrypted in the
  database with AES-256-GCM. The key is `COMPHOST_SECRET_KEY` from `.env`; the
  installers write one (re-runs keep it). Without it, CompHost makes
  `/data/secret.key` on first start; Settings → General shows that key (after
  your password) to move into `.env`, then removes the file once
  `COMPHOST_SECRET_KEY` holds the same key. Values stored before 0.25 are
  encrypted on the first start. If the key no longer fits what's stored,
  CompHost says so on start and in Settings instead of overwriting anything.
  The config backup download doesn't include the key: keep a copy of it.
- **Files with secrets:** `/data` and the stacks folder are closed to other
  accounts on the host, the database and signing keys are readable by
  CompHost only, and new `.env` files are created private. The image no longer
  trusts upstream's test certificate authority.
- **Stacks:** adopting existing compose projects is for admins; viewers see a
  stack's status but not its compose file; owners who aren't admins give access
  by typing the person's email instead of picking from every user; a restore as
  a new stack is limited to stacks you can edit on this server.
- **Restores** only write to volumes and folders the compose file in place
  mounts, find the stack folder by its own snapshot path, and never replace a
  stack in place with a run another server made. A restore as a new stack is
  refused while a volume has a fixed `name:` the original also uses.
- **SFTP backups** learn the backup server's SSH host key on the first
  connection and refuse a different one afterwards. If you replaced that server
  on purpose, Test the target and choose "Trust the New Host Key".
- **Paired servers:** calls to another server have a hard deadline and a size
  limit on answers; a server can only report a failover for a stack that keeps
  its standby there; names and stack names it sends are checked before they
  reach mail or logs. Backups other servers store here stop while less than
  2 GB is free; `COMPHOST_PEER_REPO_MAX_GB` caps each one.
- **Keep in sync** never takes over what a follower already has under the same
  name (a user account with the same email stays as it is), and a follower can
  **Stop Following** from its own Paired Instances page.
- **Installers** remove the first admin's password from `.env` and the
  container once the admin exists.

## Backups

- **Per-stack snapshots on restic** — each stack you opt in is backed up as a
  whole: its folder (compose file, `.env`, config files), every named volume
  and bind mount, consistent database dumps, and a manifest of how it was
  published. Backups are encrypted and deduplicated, so after the first one only
  changes are uploaded, and nothing is staged on the server's disk.
- **Consistent data** — Postgres, MySQL/MariaDB and MongoDB are dumped with
  their own tools while they run (their raw data files are then left out);
  SQLite databases inside volumes are copied with SQLite's online backup; Redis
  saves first. Any service can instead be stopped for the copy, copied while
  running (the default for everything else), or left out — per service in the
  stack's policy, or by a `comphost.backup.mode` label in the compose file.
  `comphost.backup.pre` / `.post` labels run hooks in the container.
- **Policies per stack** — target, cron schedule, retention (keep last / daily /
  weekly / monthly), per-service modes and per-mount choices, set on the stack's
  page, where you can also back up now with live progress, see the history and
  what's saved in each target.
- **Restore** — from any saved run on the stack's page: replace the stack
  (everything, or just some volumes, folders or databases — a backup of how it is
  now is taken first), or restore it beside the original as a new stack with its
  own volumes. Databases are restored into a fresh container and their dump
  loaded once they're up.
- **Restore from Backup** (Stacks page) — pick a target and any stack saved
  there, including ones from another server, and bring it up here under a name
  you choose; its domains and ports can be published again where they're free,
  and pointed here through Cloudflare. Fixed container names, ports in use and
  host folders that already hold data stop it with the reason, before anything
  starts.
- **Test restores** — optionally after each scheduled backup: the run is
  unpacked to a scratch folder, its compose file read and its dumps checked,
  without starting anything; a failure is reported like a failed backup.
- **Failures are visible** — on the stack page, as a badge in the Stacks list
  and on the dashboard, and by email to the stack's owner through the mail relay
  when a sender for CompHost's own notices is set.
- **Targets** — a list of S3 and SSH (SFTP) targets, added and edited in a
  dialog, with generated ed25519 keypairs and a Test
  button that opens (or creates) the backup repository. Each target has a
  **recovery kit** to download: the repository address, credentials and the
  encryption password — without it the backups can't be read. Repositories are
  pruned and sample-checked weekly; **Check** does it now.
- **Config backup** — one-click zip of CompHost's own database, keys, nginx
  configs and each stack's compose file and `.env`.
- **Upgrading from 0.10** — every target that ran on a schedule becomes a policy
  for each stack with that schedule, per-mount exclusions carry over, and
  earlier tar/rsync backups stay on the target untouched.

---

## Paired instances

- **Pairing** (Settings → Paired Instances) — one instance makes a pairing code
  (valid ten minutes, once), the other pastes it. Both servers must be reached
  on their `https://` admin address (not plain http, not localhost). Each side
  then holds a key for calling the other, stored hashed where it's checked.
  Certificates must be publicly trusted, unless you confirm they aren't — then
  each side pins the certificate the other presents while pairing, and every
  later call must present it. Unpairing on either side removes the pairing on
  both. Pairings made over plain http before 0.20 stop working until re-paired.
- **What each may do** — every pairing has permissions on each side, chosen by
  that side's admin for the other server: see it in the Fleet view; run, stop
  and update its stacks and read their logs; change its stacks' compose files
  and `.env`; sign in to it; move and copy stacks
  to it (and keep their backups there); keep standby copies there; read its
  settings (secrets included); write settings to it; keep its settings in sync
  as its master; manage its group membership. Both pairing forms ask what the
  other may do; a new pairing allows only the Fleet view, and pairings from
  before 0.24 keep everything they could do. The permissions come in four
  areas (Fleet, Stacks, Settings, Group). Each paired server shows both
  directions in a short table by area ("bravo → alpha", "alpha → bravo") and
  says who decides each; **Change** opens both directions side by side, one
  line per permission, with this server's side to tick. A refusal names the
  permission that's missing.
- **Changing files is its own permission**, off by default, also for pairings
  that already allow running stacks: whoever can write a compose file can take
  over that server, and the compose policy doesn't hold a paired server's admin
  back. A group's master can't hand it out; each server's admin grants it.
- **Groups** — a server can act as master for others that allowed it the group
  permission: "Connect Members" pairs every member with every other one
  directly (the master vouches for their pinned certificates) with the
  permissions it sets for members, and updates those permissions later on the
  pairings it made. Members keep seeing and running each other while the master
  is down. Taking back the group permission ends the master's say; pairings stay.
- **Copy Settings** — in either direction: Cloudflare, registry logins, backup
  targets (with their repository passwords, so backups made by one instance can
  be restored on the other), the mail relay (settings, servers, routes), access
  lists, custom certificates, the default site, and users with their
  permissions. A preview shows each item as new, different or already the same;
  you choose per item to create, replace, keep this side's, or keep both. Users
  are created with a random password, shown once; passwords and two-factor
  setups aren't copied, and nobody loses admin rights through an import.
- **Fleet** (shown once this server is paired) — every paired server on one
  page, under the name its admin gave it there (else its address): disk, memory and load, Docker and CompHost versions, its stacks with
  status, update, drift and backup badges, and what needs a look (unreachable,
  failed backups, stacks down, certificates expiring within 14 days). Deploy,
  restart, update, stop, take down, check for updates and read logs on any
  server's stacks from here; the server running them records it in its audit
  log, with who asked. **By Server** shows a card per server, **By Stack** one
  list of every stack with the server it's on, to search, sort and filter.
  Where a server allows it, a stack's compose file and `.env` open in the same
  editors as here: the other server checks the file before keeping it, refuses
  one that changed there meanwhile, and both audit logs record it. **Open** signs you in on another server's admin page
  with a one-time link (valid 60 seconds), as the admin there with your email,
  else the admin who made the pairing. Each server's card offers only what
  that server lets this one do: without permission to run its stacks the
  actions and logs are hidden, without sign-in there's no Open, and a server
  that doesn't share its status says so. **By Stack** keeps every action in the
  same column and disables what a server doesn't allow. After an action the row
  says it's refreshing until it shows the new state; an update also checks for
  updates again, so the badge goes away. Paired servers keep their own settings
  unless you set up syncing.
- **Keep in Sync** (Paired Instances → Keep in Sync…) — make this server the
  master of another for chosen kinds of settings (the same ones Copy Settings
  knows). The other server gets them now and every five minutes after (or on
  **Sync Now**), and removes them when they're removed on the master. On that
  server they're read-only and marked "managed by <master>"; its own settings
  stay its own and are never touched. Users sync with their password hashes
  and two-factor setup, so one login works on both; admins there keep admin and
  its last admin is never removed. One master per kind of setting; a failing
  sync is mailed to the admins. Stopping leaves everything as it is, editable
  again.
- **Warm standby** (stack page → Standby → Add Standby) — keep a copy of a
  stack on a paired server, refreshed every few minutes (only changes travel; images are pulled
  there ahead of time). That server watches this one: when the stack isn't
  running here, or this server can't be reached, for five minutes, its admins
  get an email (again every six hours while it lasts, and once it's back), and
  a stale copy is reported too. **Fail Over** there (Fleet page, confirmed by
  typing the stack's name) starts the latest copy, publishes its domains and
  ports and repoints them through Cloudflare if chosen, and tells this server
  to stop its own copy — or this server stops it as soon as it's back.
  Failover is never automatic, so a broken link between the servers can't
  start a second live copy; what changed since the last refresh isn't in the
  copy. Move the stack back to fail back. A stack has at most one standby; it
  is listed with its last refresh, and refreshed, changed or removed from its
  row. To keep it on another server, remove it and add a new one.
- **Move or copy a stack** (stack page) — with its files, volumes and
  databases, to a paired instance, under the same or another name. The other
  side first says whether it fits (name, container names, ports, domains). A
  move copies once while the stack keeps running, then stops everything but the
  databases, takes a final copy with the databases dumped, and starts the stack
  there — publishing its domains and ports again, and pointing them there
  through Cloudflare if you ask. The original stays here, stopped and marked as
  moved, until you delete it; **Start Here Again** undoes the move and stops
  the copy on the other side. A copy leaves the original running. The data
  travels in a deduplicated, encrypted restic repository the receiving instance
  keeps for each pairing, so moving the same stack again sends only changes.

---

## Operations

- **Volumes** (Stacks → Volumes) — every Docker volume and every folder a
  stack mounts, with its size, the stack and containers using it (and where),
  whether it's backed up, and totals for volumes, stack folders, unused
  volumes, images and free disk. Unused volumes can be deleted. Each stack's
  page shows how much it keeps on disk. Users who see only some stacks see only
  their rows.
- **Image update checking** — compares local image digests against the registry
  and badges stacks that have updates. The count is cached on the row so the list
  doesn't make a per-stack registry round trip; a modal shows per-service local
  vs registry digests with a re-check button, and **Update Now** (after a
  confirmation naming the services) pulls the new images and recreates them,
  with the live output as for the Update action.
- **Stack page toolbar** — the stack's actions as icons, grouped (look, run,
  configure, publish or move); each names itself on hover. **Pause** freezes a
  stack's containers in place (`docker compose pause`; the list shows it as
  Paused) and **Resume** carries on where they were.
- **API Keys** (Settings → API Keys) — for scripts and dashboards, on
  `/api/v1` with `Authorization: Bearer <key>` or `X-API-Key: <key>`. Each key
  either reads or also operates, all stacks or the ones chosen for it, and
  can expire (30, 90 or 365 days, or never). A key is shown once when it is
  made; CompHost keeps only its SHA-256 and the first characters to tell keys
  apart, with when and from where each was last used. Revoking one takes
  effect at once. A key belongs to the admin who made it: it stops working
  while they are disabled, and for good once they are deleted.
  - Any key lists stacks with their status, updates, drift, backup, domains,
    storage, and CPU and memory per container, and reads this server's health.
  - Keys that may operate also start, stop, upgrade, restart, pause, resume and
    take down stacks, check for updates and read logs. Actions are in the audit
    log with the key's name.
  - Endpoints, fields and examples: [API.md](API.md).
- **Webhooks** (Settings → Webhooks) — a signed JSON message to a URL of yours
  when something happens: failed and successful sign-ins, little disk space and
  expiring certificates on the server; new images, services that went down or
  came back, actions, drift and backups for all stacks or chosen ones. What
  isn't answered is sent again over about ten hours, and the last messages are
  listed with how they went. Can be managed through the API by keys with that
  right. A webhook stops with the admin, or the API key, that made it. Events,
  message format and checking the signature: [WEBHOOKS.md](WEBHOOKS.md).
- **Observability** (Settings → Observability) — pushes metrics and logs to
  Prometheus, Loki, Grafana Cloud, an OpenTelemetry Collector and the like over
  OTLP. Every minute: the server's processor, load, memory and disks, and
  processor time, memory, network, disk use and storage of each stack. Within
  seconds: every line the stacks' containers write, with stack, service,
  container and server as labels. Sign-in with user and password, a token or
  extra headers. All stacks take part; an admin can set one to metrics only or
  leave it out, and the stack that receives the logs doesn't send its own.
  Destinations can be kept in sync to other servers; Fleet shows a server that
  can't deliver. After an outage, metrics of up to 30 minutes and logs of up to
  a day are sent later. Setup, metrics, logs and queries:
  [OBSERVABILITY.md](OBSERVABILITY.md).
- **Private registry logins** — validated via `docker login` and persisted to a
  shared `DOCKER_CONFIG`, so stack pulls and update checks authenticate.
- **Audit log** — stack lifecycle, expose, backup, shell and log-view events with
  proper labels and icons, plus filters by object type, event, stack and domain.
  Filter dropdowns are populated from values actually present in the log.
- **Missing nginx configs rebuilt at boot** — host configs are written on save,
  not derived from the database, so an instance started against an existing
  database without its `/data/nginx` directory used to list every host in the UI
  while serving none of them. Only missing files are written; existing ones are
  never overwritten.

---

## Deployment and security

- **Production image** — self-building (the frontend is compiled in-image), with
  the Docker CLI, compose, rclone, rsync and ssh included.
- **CI** — builds and publishes to the container registry on every push to
  `develop` (`:latest` + `:<sha>`) and on version tags (`:vX.Y.Z`). Before the
  push, the image runs the compose policy fixtures and is started for an API
  smoke test (`test/api/smoke.mjs`: the first admin is held to a second step,
  uploads and the API need a token, no credentialed cross-origin access, a
  restricted user's privileged compose file is refused, an admin resets a
  user's second step); a failure stops the release.
- **Registry deploy** — a build-free compose file plus `install-registry.sh`,
  which installs Docker on Ubuntu or Debian, asks for every setting (current
  values offered when re-run), writes `.env`, pulls and starts CompHost.
  `COMPHOST_ADMIN_PORT=127.0.0.1:81` keeps the admin UI off the network.
- **Guided Ubuntu installer** — installs Docker, prompts for the admin account,
  domain and stacks directory, writes `.env`, builds or pulls, waits for
  readiness, and optionally configures ufw.
- **Secure Admin Panel** — request a certificate for the admin UI itself and
  serve it over HTTPS.
- **docker-socket-proxy overlay** — optional hardening so the raw Docker socket
  isn't mounted.
- **RBAC** — a `stacks` permission section wired into upstream's existing model.
- **Per-stack access** — a stack's owner can give other users a role on it:
  viewer (status, logs), operator (also deploy, restart, stop, update), editor
  (also compose file, `.env`, settings) or owner (also publish, delete, manage
  access). Users → Permissions sets how many stacks a user may own, and whether
  they may open a console or publish stacks at all. Users only see stacks they
  own or were given; every grant and removal is in the audit log. Editors and
  owners who aren't trusted with the host are held to the compose policy in
  every compose file and `.env` they save.
- **Cookie sessions** — the admin UI's token lives in an `HttpOnly` cookie rather
  than `localStorage`, so script on the origin can't read it. Cookie-authenticated
  writes carry a double-submit CSRF token. `Authorization: Bearer` is unchanged
  for API clients.
- **Hardened admin surface** — CSP and security headers on the admin interface
  only, login rate limiting, single-use tickets for the terminal WebSocket
  instead of a token in the URL, and TOTP QR codes generated in the browser.
  A failed sign-in gives the same answer whether or not the account exists, and
  a session that was signed out can't be renewed.
