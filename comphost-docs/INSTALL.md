# Installing CompHost

CompHost runs in a single container (nginx + certbot + backend via s6, inheriting
nginx-proxy-manager's packaging) and manages your docker-compose stacks over the
host's Docker socket. It exposes:

- **80** — HTTP + Let's Encrypt ACME challenges
- **443** — HTTPS (proxied hosts, and the admin panel once secured)
- **81** — admin UI (initially; secure it on 443 and firewall this off)

## Option 0 — Registry deploy, no source (recommended for new machines)

CI publishes the image to the container registry, so a fresh machine needs
**only Docker + a compose file** — no repo checkout, no build.

**Scripted (guided):** on a fresh Ubuntu or Debian server, run:

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/unsortedcode/comphost/develop/scripts/install-registry.sh)"
```

It installs Docker Engine and the compose plugin, then asks for each setting —
image, first admin's email and password (Enter generates one), admin domain,
admin UI port (`127.0.0.1:81` keeps it local), stacks, data and certificate
directories, time zone, DNS wait — shows them for confirmation, writes
`/opt/comphost/.env` and `docker-compose.yml`, pulls the image, starts it and
waits until it answers. Re-run it any time to change settings: it offers the
current values as defaults and keeps a copy of the old `.env` as `.env.bak`.

If the admin domain already points at the server, say yes to "Set up HTTPS"
and the installer does what Settings → Secure admin panel would: it checks the
domain resolves to this server, requests the Let's Encrypt certificate, creates
the proxy host and confirms `https://<domain>` answers. Only then, if you chose
to, it limits port 81 to the server itself. When DNS isn't ready yet it says
so, leaves port 81 open, and you finish the step in the UI later.

Unattended, with every setting from the environment or its default:

```bash
sudo COMPHOST_YES=1 COMPHOST_ADMIN_EMAIL=you@example.com bash install-registry.sh
# private registry: add REGISTRY_USER=you REGISTRY_TOKEN=<pat-with-read:package>
```

**Manual:** three files, no clone:

```bash
mkdir -p /opt/comphost && cd /opt/comphost
docker login ghcr.io                          # only if the package is private
curl -fsSL -o docker-compose.yml \
  https://raw.githubusercontent.com/unsortedcode/comphost/develop/docker-compose.yml
curl -fsSL -o .env \
  https://raw.githubusercontent.com/unsortedcode/comphost/develop/.env.example
nano .env                                     # the admin password, and COMPHOST_SECRET_KEY
chmod 600 .env && mkdir -p /opt/stacks
docker compose pull && docker compose up -d
```

`COMPHOST_SECRET_KEY` encrypts the passwords and tokens CompHost stores:
`openssl rand -base64 32` makes one; keep a copy somewhere else. The
installers write one for you.

The admin UI is on port 81 of the server itself (`127.0.0.1:81`); reach it with
`ssh -L 81:127.0.0.1:81 you@server`. Update later:
`cd /opt/comphost && docker compose pull && docker compose up -d`.

## Option A — Build from source (Docker Compose)

Requires only Docker + the compose plugin. The image builds its own frontend, so
nothing else is needed on the host.

```bash
git clone https://github.com/unsortedcode/comphost.git && cd comphost
cp .env.example .env      # set the admin password and stacks directory
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

Then open `http://<server-ip>:81`.

⚠️ **Stacks-dir path identity**: the
`/opt/stacks:/opt/stacks` mount must be the *same absolute path* on both sides, or
relative volume mounts inside your stacks resolve to the wrong place on the host.

## Option B — Fresh Ubuntu VPS (guided one-script install)

A plain Ubuntu 22.04/24.04/26.04 server (≥2 GB RAM recommended for the in-image
frontend build). The installer installs Docker + compose, clones CompHost into
`/opt/comphost`, walks you through initial setup (admin email/password, domain,
stacks dir → written to `/opt/comphost/.env`), builds, starts, and waits until
the admin API answers:

```bash
git clone https://github.com/unsortedcode/comphost.git /opt/comphost
sudo bash /opt/comphost/scripts/install-ubuntu.sh
```

The script can also bootstrap itself — it clones the repo for you:

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/unsortedcode/comphost/develop/scripts/install-ubuntu.sh)"
```

Non-interactive installs: pre-set `COMPHOST_ADMIN_EMAIL` and
`COMPHOST_ADMIN_PASSWORD` (plus optionally `COMPHOST_DOMAIN`,
`COMPHOST_STACKS_DIR`) and no prompts are shown.

### Fast path: use the CI-built image (no local build)

CI publishes the image to the container registry on every push to `develop`. To deploy with a pull instead of a
build (faster, works on low-RAM boxes), set `COMPHOST_IMAGE` before running the
installer — it lands in `.env` and the installer pulls instead of building:

```bash
sudo COMPHOST_IMAGE=ghcr.io/unsortedcode/comphost:latest \
  bash /opt/comphost/scripts/install-ubuntu.sh
```

If the registry is private, `docker login ghcr.io` first (a token with
`read:package` works as the password). Updating later:

```bash
cd /opt/comphost && git pull && docker compose pull comphost && docker compose up -d --no-build
```

### Why not a fully Docker-less install?

CompHost inherits nginx-proxy-manager's runtime, which is tightly coupled to its
container: hardcoded `/data` paths, a purpose-built `nginx-full` (OpenResty)
image, an s6 process supervisor, and a certbot virtualenv at `/opt/certbot`.
Reproducing all of that directly on a host is fragile and unsupported upstream, so
v1 standardises on "Docker on the VPS." A native systemd/nginx/certbot port is a
possible future item, tracked in the roadmap.

## First sign-in

Sign in with the admin email and password from `.env` (the installers remove
the password from `.env` once the admin exists). Admins must set up a second sign-in step
before anything else: an authenticator app (with backup codes), or a passkey —
a passkey works only on an `https://` domain or `localhost`, and only on the
domain it was added on, so add another once the admin panel has its domain.

Lost the phone and the backup codes? Another admin can reset it (Users → ⋮ →
Reset two-factor). The only admin: set `COMPHOST_DISABLE_2FA=true` in `.env`,
`docker compose up -d`, sign in, set up a new one, and remove the line again.
`COMPHOST_ADMIN_2FA=optional` makes the second step optional for admins.

## Securing the admin panel with Let's Encrypt

Once a domain points at the server and port 80 is reachable:

1. **Settings → Secure admin panel** → enter the domain → **Request certificate & secure**.
   This requests an LE cert (HTTP-01) and creates a proxy host forwarding the
   domain to `127.0.0.1:81` with SSL forced and HSTS on. With Cloudflare set up
   (Settings → Cloudflare), leave "Point the domain at this server in
   Cloudflare first" ticked: CompHost creates the DNS record (repointing one that points
   elsewhere), waits until it answers, and only then asks Let's Encrypt.
2. Verify `https://your-domain` serves the admin UI.
3. Keep port **81** to the server itself: `COMPHOST_ADMIN_PORT=127.0.0.1:81` in
   `.env` (the default), then `docker compose up -d`. A firewall rule such as
   `ufw deny 81` does **not** do this — Docker publishes ports past ufw.

The same works for wildcard/DNS-01 certs: create the certificate via
**Certificates** (86 DNS providers supported, incl. Cloudflare) and pick it in the
Secure Admin flow or on the proxy host.

## Databases

Defaults to SQLite at `/data/database.sqlite`. For MySQL/Postgres set the
`DB_MYSQL_*` / `DB_POSTGRES_*` environment variables (see `backend/lib/config.js`).

## Updating

Pulling the published image (normal path):

```bash
cd /opt/comphost && docker compose pull && docker compose up -d
```

Building from source instead:

```bash
git pull
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

Migrations run automatically on boot.

## Upgrading from before 0.28

Versions 0.20 to 0.28 tightened a number of defaults. Most need nothing from
you; these are the ones you'll notice:

- **Admins need a second sign-in step** (0.26). After the upgrade an admin
  without an authenticator app or passkey sees only the page that sets one up.
  `COMPHOST_ADMIN_2FA=optional` in `.env` turns that off. Users who aren't
  admins can still add one, and aren't required to.
- **Stored secrets are encrypted** (0.25). Without `COMPHOST_SECRET_KEY` in
  `.env`, CompHost makes `/data/secret.key` and encrypts what's already stored
  on the first start. Settings → General shows that key (after your password)
  so you can move it into `.env`; then the file can go. Keep a copy: without it
  the stored passwords and tokens can't be read back.
- **Compose policy** (0.23). Users who aren't admins can no longer write
  compose files that take over the host. Their existing stacks keep running
  and redeploy unchanged; any change is checked. Mark a user *trusted with the
  host* (Users → Permissions) to keep things as they were for them, or exempt
  one stack (stack page, admins).
- **Paired servers** (0.20, 0.24). Pairings must use `https://` addresses;
  pairings made over plain http stop working until you pair again. Pairings
  from before 0.24 keep everything they could do; new ones allow only the Fleet
  view until an admin allows more (Settings → Paired instances).
- **The admin UI listens on `127.0.0.1:81`** (0.19, 0.20) when `.env` doesn't
  set `COMPHOST_ADMIN_PORT`. Use an SSH tunnel or the admin domain, or set
  `COMPHOST_ADMIN_PORT=81` to open it to the network again.
- **Client addresses behind another proxy** (0.21). nginx takes the client
  address from `X-Real-IP` only from this server itself. If CompHost sits behind
  another reverse proxy or load balancer, add its address with
  `set_real_ip_from` in `/data/nginx/custom/http_top.conf`, or access lists and
  the sign-in lockout see that proxy's address for everyone.
- **Docker socket** (0.27). CompHost no longer changes the host socket's group.
  If an older version did, the start log says so: restart the Docker daemon, or
  run `chgrp docker /var/run/docker.sock` on the host.
- **HSTS for the admin domain** (0.28). An admin domain secured with a Let's
  Encrypt certificate before 0.21 gets HSTS on the first start, once.
