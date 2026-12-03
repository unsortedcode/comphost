#!/command/with-contenv bash
# shellcheck shell=bash
# CompHost: ensure the docker-compose stacks directory exists and is owned by the
# app user (PUID:PGID), so the backend (which runs setuidgid) can create stacks.
# Runs as root during prepare, before services start.

set -e

STACKS_DIR="${COMPHOST_STACKS_DIR:-/opt/stacks}"

log_info "Preparing stacks directory: ${STACKS_DIR} ..."

mkdir -p "$STACKS_DIR"

have="$(stat -c '%u:%g' "$STACKS_DIR")"
if [ "$have" != "$PUID:$PGID" ]; then
	# Only chown the directory itself (not -R): stack subdirs may contain large
	# bind-mounted volume data we must not recursively re-own.
	chown "$PUID:$PGID" "$STACKS_DIR"
fi

# Keep secrets to the app user. The database, signing keys and stack .env files
# used to be readable by every account on the host when /data or the stacks
# folder is a bind mount. Folders lose "other" access (not recursive: data
# folders inside stacks keep their modes, and containers reach their bind
# mounts regardless); the key and database files become owner-only.
chmod o-rwx /data "$STACKS_DIR" 2>/dev/null || true
for f in /data/keys.json /data/database.sqlite /data/database.sqlite-wal /data/database.sqlite-shm; do
	if [ -f "$f" ]; then
		chmod 600 "$f" 2>/dev/null || true
	fi
done
for d in "$STACKS_DIR"/*/; do
	if [ -d "$d" ]; then
		chmod o-rwx "$d" 2>/dev/null || true
	fi
done

# The Docker socket (socket access ~= host root) is for the backend only: the
# backend run script adds the socket's group as a supplementary group of the
# backend process. The socket itself is left as the host has it — changing its
# group would hand Docker to every account in that group on the host — and
# nginx runs with a group of its own (below), so it can't reach the socket.
DOCKER_SOCK="${DOCKER_SOCK:-/var/run/docker.sock}"
if [ -S "$DOCKER_SOCK" ]; then
	sock_grp="$(stat -c '%g' "$DOCKER_SOCK")"
	if [ "$sock_grp" = "$PGID" ]; then
		log_info "${DOCKER_SOCK} belongs to group $PGID, which an older CompHost set on the host. To give it back to"
		log_info "  the host's docker group: restart the Docker daemon, or run 'chgrp docker ${DOCKER_SOCK}' on the host."
	fi
else
	log_info "No Docker socket at ${DOCKER_SOCK}; stack management will be unavailable until mounted."
fi

# nginx's own group: nginx runs as the app user (owner of /data) but not in
# the app group or the socket's group. Any free id that isn't one of those.
if ! getent group npmweb >/dev/null 2>&1; then
	gid=10001
	while getent group "$gid" >/dev/null 2>&1 || [ "$gid" = "$PGID" ] || [ "$gid" = "${sock_grp:-}" ]; do
		gid=$((gid + 1))
	done
	groupadd -g "$gid" npmweb
fi
