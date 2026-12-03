# CompHost production image — SELF-BUILDING (only Docker needed on the host).
# = nginx-proxy-manager production build + the Docker CLI (so the backend can drive
# `docker compose` over a mounted docker.sock) + an in-image frontend build stage
# (so a bare Ubuntu VPS with just Docker can `docker compose up -d --build`).
#
# Build from the repo root:
#   docker build -f docker/comphost.Dockerfile -t comphost:latest .
# Pinned by digest: the `certbot-node` tag moves, and on 2026-11-15 it moved to
# Node 26, where @homebridge/node-pty-prebuilt-multiarch has no prebuilt binary
# and fails to compile (Node 26 headers need C++20). This is the Node 22.23.4
# build (tag github-pr-43-certbot-node, 2026-11-03; amd64 + arm64).
ARG BASE_IMAGE=nginxproxymanager/nginx-full@sha256:a07f30219fa3ed8b6427becd1828e4b1f6c810143ec3606c485be48e7239e562

# --- Frontend build stage: compile locales + build the React SPA ---------------
# lang/*.json are gitignored (compiled output), so locale-compile must run first.
# Pinned by digest (node:22-bookworm-slim on 2026-12-03).
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS frontend-builder
WORKDIR /build
COPY frontend/package.json frontend/yarn.lock ./
RUN yarn install --frozen-lockfile
COPY frontend/ ./
RUN yarn locale-compile && yarn build

FROM $BASE_IMAGE

ARG TARGETPLATFORM
ARG BUILD_VERSION
ARG BUILD_COMMIT
ARG BUILD_DATE
ARG DOCKER_VERSION=27.3.1
ARG COMPOSE_VERSION=v2.30.3

ENV SUPPRESS_NO_CONFIG_WARNING=1 \
	S6_BEHAVIOUR_IF_STAGE2_FAILS=1 \
	S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
	S6_FIX_ATTRS_HIDDEN=1 \
	S6_KILL_FINISH_MAXTIME=10000 \
	S6_VERBOSITY=1 \
	NODE_ENV=production \
	NPM_BUILD_VERSION="${BUILD_VERSION}" \
	NPM_BUILD_COMMIT="${BUILD_COMMIT}" \
	NPM_BUILD_DATE="${BUILD_DATE}" \
	NODE_OPTIONS="--openssl-legacy-provider" \
	UV_USE_IO_URING=0 \
	DOCKER_CONFIG=/data/.docker

RUN echo "fs.file-max = 65535" > /etc/sysctl.conf \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends jq logrotate curl ca-certificates \
		rsync openssh-client unzip sqlite3 bzip2 \
	&& apt-get clean \
	&& rm -rf /var/lib/apt/lists/*

# restic: encrypted, deduplicated stack snapshots. Pinned, and checked against
# the release's published SHA256 for each architecture.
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

# Docker CLI + compose plugin (static binaries — no apt repo/codename guesswork),
# each checked against a pinned SHA256: compose's are its release's published
# ones; Docker publishes none for the static archives, so those are the
# archives as downloaded when the versions were pinned. Bumping a version
# means updating its sums.
RUN set -eux; \
	ARCH="$(uname -m)"; \
	case "${ARCH}" in \
		x86_64) DSUM=9b4f6fe406e50f9085ee474c451e2bb5adb119a03591f467922d3b4e2ddf31d3; \
			CSUM=fbb4853d3f2148b0f2f0916f8971c9e500784e4e4949324934fc0b7dc2ed5016 ;; \
		aarch64) DSUM=4da6a6c7502b7ab561675a5ff5ac192d9b49d76d0b8847cf17ade246122279f4; \
			CSUM=8fed7b79b8bd1cb0624142f7d723c3cc67ba747c77ed69abbdefdc77a6d416d1 ;; \
		*) echo "no Docker build pinned for ${ARCH}"; exit 1 ;; \
	esac; \
	test "${DOCKER_VERSION}" = "27.3.1" && test "${COMPOSE_VERSION}" = "v2.30.3" \
		|| { echo "DOCKER_VERSION/COMPOSE_VERSION changed: update their SHA256 sums too"; exit 1; }; \
	curl -fsSL "https://download.docker.com/linux/static/stable/${ARCH}/docker-${DOCKER_VERSION}.tgz" -o /tmp/docker.tgz; \
	echo "${DSUM}  /tmp/docker.tgz" | sha256sum -c -; \
	tar -xzf /tmp/docker.tgz -C /tmp; \
	install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
	mkdir -p /usr/local/lib/docker/cli-plugins; \
	curl -fsSL "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-${ARCH}" \
		-o /tmp/docker-compose; \
	echo "${CSUM}  /tmp/docker-compose" | sha256sum -c -; \
	install -m 0755 /tmp/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose; \
	rm -rf /tmp/docker.tgz /tmp/docker /tmp/docker-compose; \
	docker --version; docker compose version

# s6 overlay
COPY docker/scripts/install-s6 /tmp/install-s6
RUN /tmp/install-s6 "${TARGETPLATFORM}" && rm -f /tmp/install-s6

EXPOSE 80 81 443

COPY backend /app
COPY --from=frontend-builder /build/dist /app/frontend
COPY docker/rootfs /

# (Upstream's image trusts its test CA, nginxproxymanager/testca, system-wide
# for its CI. CompHost's image doesn't: anyone holding that CA's key could
# impersonate any site to this server.)

WORKDIR /app
RUN yarn install && yarn cache clean

# Remove the dev-only frontend service + dev nginx config.
RUN rm -rf /etc/s6-overlay/s6-rc.d/user/contents.d/frontend /etc/nginx/conf.d/dev.conf \
	&& chmod 644 /etc/logrotate.d/nginx-proxy-manager

VOLUME [ "/data" ]
ENTRYPOINT [ "/init" ]

LABEL org.label-schema.schema-version="1.0" \
	org.label-schema.license="MIT" \
	org.label-schema.name="comphost" \
	org.label-schema.description="UI-driven reverse proxy manager with docker-compose stack hosting"
