# The release image (plan p7 Task 1): the kernel, the bundled module worker's code, the Board web and the sandbox launcher entry, in one
# image run by compose beside Postgres, Caddy and (cloudflare mode) cloudflared. Built from the repository root by release-core.yml
# (`docker buildx build --file core/Dockerfile .`) for linux/amd64 and linux/arm64; ENTRYPOINT is `aidenhq` (core/bin/aidenhq.ts).
# Pins: the base by its multi-arch index digest (Bun 1.4.5 on Debian 13). Debian packages take the distro's security upgrade at build time,
# except the bounded no-DSA curl exception in the final stage.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS base

# The Board web, built once.
FROM base AS web
WORKDIR /src/core/web
COPY core/web/package.json core/web/bun.lock core/web/bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY core/web ./
# The repository-address parser and the setting checks the web imports (core/sdk/src, no imports of their own).
COPY core/sdk/src/repo-name.ts core/sdk/src/setting-checks.ts /src/core/sdk/src/
RUN bun run build

# The kernel's production dependencies (the SDK is a workspace package).
FROM base AS deps
WORKDIR /opt/aidenhq/core
COPY core/package.json core/bun.lock core/bunfig.toml ./
COPY core/sdk/package.json sdk/package.json
RUN bun install --frozen-lockfile --ignore-scripts --production

# docker:29-cli's buildx v0.39.1 pins github.com/moby/go-archive v0.2.0 (GHSA-hfg8-hc9c-6c3h) and no newer buildx
# release exists: build the plugin from the v0.39.1 tag with go-archive raised to v0.3.0 (core/buildx/go.mod, go.sum).
FROM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS buildx
WORKDIR /src
COPY core/buildx/go.mod core/buildx/go.sum ./
RUN go mod download
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-w -s -X github.com/docker/buildx/version.Version=v0.39.1" -o /out/docker-buildx github.com/docker/buildx/cmd/buildx

FROM base
# bubblewrap is the sandbox of every module worker (`official` included); util-linux's prlimit (already in the base) sets its limits.
# git is the module host's fetch of marketplaces and pinned modules (the Library): the kernel runs it, never a module. poppler-utils' pdftotext gives `task_file_read` a PDF's text.
# Packages take the distro's upgrade at build time (every installed package, its security fixes included; no per-package
# pins or floors); SECURITY_REFRESH is the one value a rebuild changes to re-run it.
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && apt-get install -y --no-install-recommends bubblewrap git poppler-utils \
 && rm -rf /var/lib/apt/lists/* \
 && bwrap --version && git --version && test -x /usr/bin/prlimit && test -x /usr/bin/pdftotext
# The one bounded no-pins exception ([R:safety.supply-chain]): trixie marks CVE-2026-92391 and the other curl rows no-DSA,
# so trixie-security never ships them and only trixie-backports 8.23.0 carries the fix. libcurl3t64-gnutls is transitional
# there and pulls libcurl4-gnutls, which needs the newer nghttp3/ngtcp2 runtime builds; all six are pinned.
# apt-source: debian trixie-backports
# apt-expires: 2027-02-28
# apt-pins: libcurl3t64-gnutls libcurl4-gnutls libnghttp3-9 libngtcp2-16 libngtcp2-crypto-gnutls8
RUN printf 'deb http://deb.debian.org/debian trixie-backports main\n' > /etc/apt/sources.list.d/trixie-backports.list \
 && apt-get update --error-on=any && apt-get install -y --no-install-recommends \
      libcurl3t64-gnutls=8.23.0-2~bpo13+1 libcurl4-gnutls=8.23.0-2~bpo13+1 \
      libnghttp3-9=1.15.0-1~bpo13+1 libngtcp2-16=1.22.1-1~bpo13+1 libngtcp2-crypto-gnutls8=1.22.1-1~bpo13+1 \
 && rm -f /etc/apt/sources.list.d/trixie-backports.list \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/aidenhq/core
# The launcher runs `docker` against the mounted socket: the client only, pinned by digest (Docker 29.10).
COPY --from=docker:29-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25 /usr/local/bin/docker /usr/local/bin/docker
# Its buildx plugin, built above: app images build on the host daemon's BuildKit (core/launcher/appbuild.ts).
COPY --from=buildx /out/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=deps /opt/aidenhq/core/node_modules node_modules
COPY core/package.json core/bun.lock core/bunfig.toml core/tsconfig.json ./
COPY core/bin bin
COPY core/src src
COPY core/migrations migrations
COPY core/prompts prompts
COPY core/sdk sdk
# The workspace SDK's own dependencies (installed beside it, not hoisted).
COPY --from=deps /opt/aidenhq/core/sdk/node_modules sdk/node_modules
COPY core/modules modules
COPY core/launcher launcher
COPY --from=web /src/core/web/dist web/dist
# `aidenhq` execs bun, so a SIGTERM from `docker stop` reaches `aidenhq kernel` (its watchdog passes it to the kernel, which drains).
RUN printf '#!/bin/sh\nexec /usr/local/bin/bun /opt/aidenhq/core/bin/aidenhq.ts "$@"\n' > /usr/local/bin/aidenhq && chmod 755 /usr/local/bin/aidenhq \
 && mkdir -p /var/lib/aidenhq /run/aidenhq && chown 10001:10001 /var/lib/aidenhq /run/aidenhq
ARG REVISION=unknown
# The legacy product sha a cutover candidate imports (release-core's `legacy_sha`; core/src/cutover/map.ts LEGACY_RELEASE).
ARG LEGACY_SHA=
ENV AIDENHQ_LEGACY_SHA=$LEGACY_SHA
LABEL org.opencontainers.image.source=https://github.com/Aiden-HQ/AidenHQ org.opencontainers.image.revision=$REVISION
ENV NODE_ENV=production
USER 10001:10001
ENTRYPOINT ["aidenhq"]
