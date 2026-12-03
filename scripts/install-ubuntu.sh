#!/usr/bin/env bash
# CompHost — guided one-script installer for Ubuntu (22.04 / 24.04 / 26.04).
#
# What it does:
#   1. Installs Docker Engine + the compose plugin (if missing).
#   2. Clones (or updates) CompHost into /opt/comphost.
#      (A source checkout is required for now: no prebuilt image is published
#       yet, so the image is built on this machine — self-contained, only
#       Docker needed. ~2 GB RAM recommended for the in-image frontend build.)
#   3. Walks you through initial setup (admin email/password, domain, stacks
#      dir) and writes /opt/comphost/.env.
#   4. Builds + starts CompHost and waits until the admin API answers.
#
# Usage (interactive):
#   sudo bash scripts/install-ubuntu.sh
# or, if the repo is public / you have a tokened URL:
#   sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/unsortedcode/comphost/develop/scripts/install-ubuntu.sh)"
#
# Non-interactive: pre-set COMPHOST_ADMIN_EMAIL and COMPHOST_ADMIN_PASSWORD
# (plus optionally COMPHOST_DOMAIN, COMPHOST_STACKS_DIR) in the environment and
# no prompts are shown.
#
# Overridable env vars:
#   COMPHOST_DIR        install dir            (default /opt/comphost)
#   COMPHOST_REPO_URL   git repo to clone      (default the CompHost repo)
#   COMPHOST_BRANCH     branch                 (default develop)
#   COMPHOST_STACKS_DIR stacks dir             (default /opt/stacks)
set -euo pipefail

COMPHOST_DIR="${COMPHOST_DIR:-/opt/comphost}"
REPO_URL="${COMPHOST_REPO_URL:-https://github.com/unsortedcode/comphost.git}"
BRANCH="${COMPHOST_BRANCH:-develop}"

C_INFO='\033[1;36m'; C_OK='\033[1;32m'; C_WARN='\033[1;33m'; C_ERR='\033[1;31m'; C_END='\033[0m'
info() { printf "${C_INFO}❯ %s${C_END}\n" "$*"; }
ok()   { printf "${C_OK}✓ %s${C_END}\n" "$*"; }
warn() { printf "${C_WARN}! %s${C_END}\n" "$*"; }
die()  { printf "${C_ERR}✗ %s${C_END}\n" "$*" >&2; exit 1; }

# --- preconditions -----------------------------------------------------------

[ "$(id -u)" -eq 0 ] || die "Run as root: sudo bash scripts/install-ubuntu.sh"

if [ -r /etc/os-release ]; then
	. /etc/os-release
	case "${ID:-}" in
		ubuntu) : ;;
		debian) warn "Detected Debian — installer targets Ubuntu but should work; continuing." ;;
		*) warn "Detected '${ID:-unknown}' — installer targets Ubuntu 22.04/24.04/26.04; continuing anyway." ;;
	esac
fi

# Read from the terminal even when the script body is piped into bash.
ask() { # ask <prompt> <default> -> stdout
	local prompt="$1" def="${2:-}" ans=""
	if [ -r /dev/tty ]; then
		read -r -p "$prompt" ans </dev/tty || true
	else
		read -r -p "$prompt" ans || true
	fi
	printf '%s' "${ans:-$def}"
}

ask_secret() { # ask_secret <prompt> -> stdout
	local prompt="$1" ans=""
	if [ -r /dev/tty ]; then
		read -rs -p "$prompt" ans </dev/tty || true; echo >&2
	else
		read -rs -p "$prompt" ans || true; echo >&2
	fi
	printf '%s' "$ans"
}

# --- 1. Docker Engine + compose plugin ---------------------------------------

if ! command -v docker >/dev/null 2>&1; then
	info "Installing Docker Engine + compose plugin..."
	apt-get update
	apt-get install -y ca-certificates curl gnupg git
	install -m 0755 -d /etc/apt/keyrings
	curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
	chmod a+r /etc/apt/keyrings/docker.asc
	echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
		> /etc/apt/sources.list.d/docker.list
	apt-get update
	apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
	systemctl enable --now docker
	ok "Docker installed: $(docker --version)"
else
	ok "Docker present: $(docker --version)"
fi
command -v git >/dev/null 2>&1 || { info "Installing git..."; apt-get update && apt-get install -y git; }
docker compose version >/dev/null 2>&1 || die "docker compose plugin missing — install docker-compose-plugin and re-run."

# --- 2. Fetch CompHost into /opt/comphost -------------------------------------

if [ -d "$COMPHOST_DIR/.git" ]; then
	info "Updating existing checkout in $COMPHOST_DIR ..."
	git -C "$COMPHOST_DIR" pull --ff-only origin "$BRANCH"
elif [ -e "$COMPHOST_DIR" ] && [ -n "$(ls -A "$COMPHOST_DIR" 2>/dev/null)" ]; then
	die "$COMPHOST_DIR exists and is not a CompHost checkout — move it aside and re-run."
else
	info "Cloning $REPO_URL ($BRANCH) into $COMPHOST_DIR ..."
	info "(private repo? git will prompt for credentials, or use a tokened URL via COMPHOST_REPO_URL)"
	git clone --branch "$BRANCH" "$REPO_URL" "$COMPHOST_DIR"
fi
ok "Source ready in $COMPHOST_DIR"

# --- 3. Guided initial setup ---------------------------------------------------

ENV_FILE="$COMPHOST_DIR/.env"
WRITE_ENV=1

# The key CompHost encrypts stored secrets with: kept if .env has it, taken
# over from data/secret.key when an earlier start made one there, else new.
secret_key_for() { # $1: data dir
	local k=""
	[ -f "$ENV_FILE" ] && k="$(grep -E '^COMPHOST_SECRET_KEY=' "$ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
	if [ -z "$k" ] && [ -s "$1/secret.key" ]; then
		k="$(tr -d '\r\n' <"$1/secret.key")"
	fi
	if [ -z "$k" ]; then
		k="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
		k="${k:0:43}"
	fi
	printf '%s' "$k"
}
if [ -f "$ENV_FILE" ]; then
	keep=$(ask "An existing .env was found — keep it? [Y/n] " "Y")
	case "$keep" in n|N|no|NO) WRITE_ENV=1 ;; *) WRITE_ENV=0 ;; esac
fi

if [ "$WRITE_ENV" -eq 1 ]; then
	echo ""
	info "Initial setup — these seed the first admin account (only used on first boot):"

	# A real email address for the first admin, not a placeholder.
	valid_email() {
		printf '%s' "$1" | grep -Eq '^[^@[:space:]]+@[^@[:space:]]+[.][A-Za-z]{2,}$' || return 1
		case "$1" in *@example.com | *@example.org | *@example.net) return 1 ;; esac
		return 0
	}
	# Long enough, and not one of the passwords people try first.
	strong_password() {
		[ "${#1}" -ge 10 ] || return 1
		case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
			changeme* | password* | admin* | comphost* | 1234567890* | qwerty*) return 1 ;;
		esac
		return 0
	}

	ADMIN_EMAIL="${COMPHOST_ADMIN_EMAIL:-}"
	while ! valid_email "$ADMIN_EMAIL"; do
		[ -r /dev/tty ] || die "Set COMPHOST_ADMIN_EMAIL to your email address for an unattended install."
		[ -n "$ADMIN_EMAIL" ] && warn "  Enter your own email address (not a placeholder like admin@example.com)."
		ADMIN_EMAIL=$(ask "  Admin email: " "")
	done

	ADMIN_PASS="${COMPHOST_ADMIN_PASSWORD:-}"
	if [ -n "$ADMIN_PASS" ] && ! strong_password "$ADMIN_PASS"; then
		[ -r /dev/tty ] || die "COMPHOST_ADMIN_PASSWORD must be at least 10 characters and not a default like 'changeme'."
		warn "  The preset password is too weak; enter another."
		ADMIN_PASS=""
	fi
	while [ -z "$ADMIN_PASS" ]; do
		[ -r /dev/tty ] || die "Set COMPHOST_ADMIN_PASSWORD (at least 10 characters) for an unattended install."
		p1=$(ask_secret "  Admin password (at least 10 characters): ")
		if ! strong_password "$p1"; then warn "  At least 10 characters, and not a default like 'changeme'."; continue; fi
		case "$p1" in *'$'*|*'"'*|*' #'*) warn "  Avoid \$, \" and ' #' in the initial password (.env quirks) — you can change it after login."; continue ;; esac
		p2=$(ask_secret "  Confirm password: ")
		[ "$p1" = "$p2" ] && ADMIN_PASS="$p1" || warn "  Passwords do not match, try again."
	done

	DOMAIN="${COMPHOST_DOMAIN:-}"
	if [ -z "$DOMAIN" ]; then
		DOMAIN=$(ask "  Admin domain (optional, e.g. comphost.example.com — Enter to skip): " "")
	fi

	STACKS_DIR="${COMPHOST_STACKS_DIR:-}"
	if [ -z "$STACKS_DIR" ]; then
		STACKS_DIR=$(ask "  Stacks directory [/opt/stacks]: " "/opt/stacks")
	fi
	case "$STACKS_DIR" in /*) : ;; *) die "Stacks directory must be an absolute path." ;; esac

	TZ_VAL="$(cat /etc/timezone 2>/dev/null || timedatectl show -p Timezone --value 2>/dev/null || echo UTC)"

	echo ""
	info "The admin UI (port 81) can be reachable only from this server (use an SSH"
	info "tunnel, or https://<admin domain> once it's secured), or from anywhere."
	only_local=$(ask "Keep port 81 to this server only? [Y/n] " "Y")
	case "$only_local" in n|N) ADMIN_PORT=81 ;; *) ADMIN_PORT=127.0.0.1:81 ;; esac

	SECRET_KEY="$(secret_key_for "$COMPHOST_DIR/data")"
	umask 077
	cat > "$ENV_FILE" <<EOF
# CompHost configuration (used by docker-compose.yml). Keep this file private.
COMPHOST_ADMIN_EMAIL=$ADMIN_EMAIL
COMPHOST_ADMIN_PASSWORD=$ADMIN_PASS
COMPHOST_STACKS_DIR=$STACKS_DIR
COMPHOST_DOMAIN=$DOMAIN
COMPHOST_ADMIN_PORT=$ADMIN_PORT
TZ=$TZ_VAL
# Encrypts the passwords and tokens CompHost stores; keep a copy elsewhere.
COMPHOST_SECRET_KEY=$SECRET_KEY
${COMPHOST_IMAGE:+COMPHOST_IMAGE=$COMPHOST_IMAGE}
EOF
	chmod 600 "$ENV_FILE"
	ok "Wrote $ENV_FILE (mode 600)"
else
	# Installs from before 0.25 get their key into .env now.
	if ! grep -qE '^COMPHOST_SECRET_KEY=.+' "$ENV_FILE"; then
		printf '# Encrypts the passwords and tokens CompHost stores; keep a copy elsewhere.\nCOMPHOST_SECRET_KEY=%s\n' \
			"$(secret_key_for "$COMPHOST_DIR/data")" >>"$ENV_FILE"
		ok "Added COMPHOST_SECRET_KEY to $ENV_FILE"
	fi
	STACKS_DIR="$(grep -E '^COMPHOST_STACKS_DIR=' "$ENV_FILE" | cut -d= -f2- || true)"
	STACKS_DIR="${STACKS_DIR:-/opt/stacks}"
	DOMAIN="$(grep -E '^COMPHOST_DOMAIN=' "$ENV_FILE" | cut -d= -f2- || true)"
	ADMIN_PORT="$(grep -E '^COMPHOST_ADMIN_PORT=' "$ENV_FILE" | cut -d= -f2- || true)"
	ADMIN_PORT="${ADMIN_PORT:-81}"
fi

# Stacks hold .env files with secrets: no access for other accounts.
install -d -m 750 "$STACKS_DIR"
ok "Stacks directory: $STACKS_DIR"

# --- sanity checks -------------------------------------------------------------

mem_kb=$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || echo 0)
if [ "$mem_kb" -gt 0 ] && [ "$mem_kb" -lt 1800000 ]; then
	warn "Only $((mem_kb / 1024)) MB RAM — the in-image frontend build may OOM. 2 GB+ (or swap) recommended."
	cont=$(ask "Continue anyway? [y/N] " "N")
	case "$cont" in y|Y) : ;; *) die "Aborted." ;; esac
fi

for p in 80 443 81; do
	if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${p}\$"; then
		warn "Port $p is already in use — CompHost needs 80/443/81. Fix and re-run, or expect a bind error."
	fi
done

# --- 4. Build + start -----------------------------------------------------------

cd "$COMPHOST_DIR"
# Prefer a prebuilt image when COMPHOST_IMAGE is set (env or .env) — much faster
# and works on low-RAM boxes. Otherwise build from source on this machine.
IMAGE_REF="${COMPHOST_IMAGE:-$(grep -E '^COMPHOST_IMAGE=' "$ENV_FILE" 2>/dev/null | cut -d= -f2- || true)}"
if [ -n "$IMAGE_REF" ]; then
	info "Pulling prebuilt image $IMAGE_REF ..."
	docker compose pull comphost || die "Pull failed — if the registry is private, run: docker login ${IMAGE_REF%%/*}"
	docker compose up -d --no-build
else
	info "Building and starting CompHost (first build takes a few minutes)..."
	docker compose up -d --build
fi

info "Waiting for the admin API to come up..."
ready=0
for _ in $(seq 1 100); do
	code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:81/api/ || echo 000)
	if [ "$code" = "200" ]; then ready=1; break; fi
	sleep 3
done
[ "$ready" -eq 1 ] || die "Backend did not become ready — check: docker compose -f $COMPHOST_DIR/docker-compose.yml logs"

# The first admin exists now, so the password has done its job: it doesn't stay
# in .env, nor in the container's environment (recreated without it).
if grep -qE '^COMPHOST_ADMIN_PASSWORD=.+' "$ENV_FILE"; then
	sed -i 's|^COMPHOST_ADMIN_PASSWORD=.*|COMPHOST_ADMIN_PASSWORD=|' "$ENV_FILE"
	docker compose up -d --no-build >/dev/null 2>&1 || true
	ok "Removed the admin password from $ENV_FILE."
fi

# --- firewall (optional) ---------------------------------------------------------

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
	echo ""
	# Port 81 only needs a rule when it's open beyond this server.
	ports="80 443"
	case "$ADMIN_PORT" in 127.0.0.1:*) : ;; *) ports="$ports 81" ;; esac
	warn "ufw is active. CompHost needs 80 + 443 open$(case "$ADMIN_PORT" in 127.0.0.1:*) : ;; *) echo "; 81 is the admin UI (close it after securing the panel on 443)" ;; esac)."
	dofw=$(ask "Allow ${ports// /, } through ufw now? [Y/n] " "Y")
	case "$dofw" in
		n|N) info "Skipped. Later: $(for p in $ports; do printf 'ufw allow %s/tcp; ' "$p"; done)" ;;
		*) for p in $ports; do ufw allow "$p/tcp"; done; ok "ufw rules added." ;;
	esac
fi

# --- done ------------------------------------------------------------------------

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
echo ""
ok "CompHost is running."
cat <<EOF

  Admin UI:     $(case "$ADMIN_PORT" in 127.0.0.1:*) echo "http://127.0.0.1:81 from this server (e.g. ssh -L 81:127.0.0.1:81 you@${IP:-server})" ;; *) echo "http://${IP:-<server-ip>}:81" ;; esac)
  Login:        (the admin email + password you just set)
  HTTP/ACME:    port 80        HTTPS: port 443
  Stacks dir:   $STACKS_DIR
  Config:       $COMPHOST_DIR/.env

Next steps:
  1. Log in and change anything you like (Users → your profile).
EOF
if [ -n "${DOMAIN:-}" ]; then
	cat <<EOF
  2. DNS: point $DOMAIN at ${IP:-this server}, then Settings → Secure admin panel → request a Let's Encrypt cert.
$(case "$ADMIN_PORT" in 127.0.0.1:*) : ;; *) echo "  3. Once https://$DOMAIN works, keep port 81 to this server: set COMPHOST_ADMIN_PORT=127.0.0.1:81 in $ENV_FILE and run docker compose up -d (and ufw delete allow 81/tcp)" ;; esac)
EOF
else
	cat <<EOF
  2. Point a domain at this server, then Settings → Secure admin panel to get HTTPS on 443.
EOF
fi
cat <<EOF

Update later:   cd $COMPHOST_DIR && git pull && docker compose up -d --build
EOF
