# Extends the NPM dev image (comphost-dev:core) with the Docker CLI + compose
# plugin so the backend can drive `docker compose` over the mounted docker.sock.
# Uses the official static binaries (no apt repo / Debian-codename guesswork).
#
# Build order (see docker/comphost-dev.yml which automates it):
#   1) docker build -f docker/dev/Dockerfile -t comphost-dev:core docker/
#   2) this file  ->  comphost-dev:full
FROM comphost-dev:core

ARG DOCKER_VERSION=27.3.1
ARG COMPOSE_VERSION=v2.30.3

# Backup tooling — mirrors the production image so volume backups work in dev too.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends rsync openssh-client sqlite3 bzip2 \
	&& apt-get clean && rm -rf /var/lib/apt/lists/*

# restic — same pinned, checksum-verified build as the production image.
ARG RESTIC_VERSION=0.19.1
RUN set -eux; \
	case "$(uname -m)" in \
		x86_64) RARCH=amd64; RSUM=f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c ;; \
		aarch64) RARCH=arm64; RSUM=a5f64aaab53d51e311fa3829124c5b703f2d14cf187d8640b6be3b2b49376465 ;; \
		*) echo "no restic build pinned for $(uname -m)"; exit 1 ;; \
	esac; \
	curl -fsSL "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_${RARCH}.bz2" -o /tmp/restic.bz2; \
	echo "${RSUM}  /tmp/restic.bz2" | sha256sum -c -; \
	bunzip2 /tmp/restic.bz2; \
	install -m 0755 /tmp/restic /usr/local/bin/restic; \
	rm -f /tmp/restic; \
	restic version

RUN set -eux; \
	ARCH="$(uname -m)"; \
	curl -fsSL "https://download.docker.com/linux/static/stable/${ARCH}/docker-${DOCKER_VERSION}.tgz" -o /tmp/docker.tgz; \
	tar -xzf /tmp/docker.tgz -C /tmp; \
	install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
	mkdir -p /usr/local/lib/docker/cli-plugins; \
	curl -fsSL "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-${ARCH}" \
		-o /usr/local/lib/docker/cli-plugins/docker-compose; \
	chmod +x /usr/local/lib/docker/cli-plugins/docker-compose; \
	rm -rf /tmp/docker.tgz /tmp/docker; \
	docker --version; \
	docker compose version
