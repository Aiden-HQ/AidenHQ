# The release image (plan p7 Task 1): the kernel, the bundled module worker's code, the Board web and the sandbox launcher entry, in one
# image run by compose beside Postgres, Caddy and (cloudflare mode) cloudflared. Built from the repository root by release-core.yml
# (`docker buildx build --file core/Dockerfile .`) for linux/amd64 and linux/arm64; ENTRYPOINT is `aidenhq` (core/bin/aidenhq.ts).
# Pins: the base by its multi-arch index digest (Bun 1.4.5 on Debian 13), bubblewrap, zlib1g, glibc, openssl and curl by exact version.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS base

# The Board web, built once.
FROM base AS web
WORKDIR /src/core/web
COPY core/web/package.json core/web/bun.lock core/web/bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY core/web ./
RUN bun run build

# The kernel's production dependencies (the SDK is a workspace package).
FROM base AS deps
WORKDIR /opt/aidenhq/core
COPY core/package.json core/bun.lock core/bunfig.toml ./
COPY core/sdk/package.json sdk/package.json
RUN bun install --frozen-lockfile --ignore-scripts --production

FROM base
# apt-source: debian trixie
# apt-source: debian trixie-backports
# bubblewrap is the sandbox of every module worker (`official` included); util-linux's prlimit (already in the base) sets its limits.
# git is the module host's fetch of marketplaces and pinned modules (the Library): the kernel runs it, never a module. poppler-utils' pdftotext gives `task_file_read` a PDF's text.
# zlib1g is pinned to trixie-security's DSA-6613-1 build (CVE-2026-85091, CVE-2026-27171); the check below fails the build on a stale mirror.
# libc6 and libc-bin are pinned to trixie-security's DSA-6693-1 build (2.41-12+deb13u6: CVE-2026-136270, -84243 and six more, plus the earlier -19499/-5435 high fixes); the checks below fail the build on a stale mirror.
# openssl, libssl3t64 and openssl-provider-legacy are pinned to trixie-security's DSA-6682-1 build (13 CVEs, 9 high, CVE-2026-124709 among them); the checks below fail the build on a stale mirror.
# Curl's trixie rows are no-DSA, so trixie-security never ships the fix; trixie-backports' 8.23.0-2~bpo13+1 does (CVE-2026-92391, -86414 and the older high fixes). The backports source is added for this install only, and libcurl3t64-gnutls is transitional there and pulls libcurl4-gnutls; both are pinned and asserted. Backports has apt priority 100, so apt would solve curl's newer runtime deps (libnghttp3-9, libngtcp2-16, libngtcp2-crypto-gnutls8) to trixie's older builds; those are pinned and asserted too, and each is months old, so none needs a supply-chain exception.
RUN printf 'deb http://deb.debian.org/debian trixie-backports main\n' > /etc/apt/sources.list.d/trixie-backports.list \
 && apt-get update && apt-get install -y --no-install-recommends bubblewrap=0.12.0-1~deb13u1 git=1:2.47.3-0+deb13u1 poppler-utils=25.03.0-5+deb13u4 zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 libc6=2.41-12+deb13u6 libc-bin=2.41-12+deb13u6 openssl=3.5.10-1~deb13u1 libssl3t64=3.5.10-1~deb13u1 openssl-provider-legacy=3.5.10-1~deb13u1 libcurl3t64-gnutls=8.23.0-2~bpo13+1 libcurl4-gnutls=8.23.0-2~bpo13+1 libnghttp3-9=1.15.0-1~bpo13+1 libngtcp2-16=1.22.1-1~bpo13+1 libngtcp2-crypto-gnutls8=1.22.1-1~bpo13+1 \
 && rm -f /etc/apt/sources.list.d/trixie-backports.list \
 && rm -rf /var/lib/apt/lists/* \
 && bwrap --version | grep -q 0.12.0 && git --version | grep -q 2.47.3 && test -x /usr/bin/prlimit && test -x /usr/bin/pdftotext \
 && zv="$(dpkg-query -W -f='${Version}' zlib1g)" \
 && { dpkg --compare-versions "${zv:-0}" ge 1:1.3.dfsg+really1.3.1-1+deb13u1 || { echo "zlib1g: ${zv:-not installed}, need >= 1:1.3.dfsg+really1.3.1-1+deb13u1" >&2; exit 1; }; } \
 && for p in libc6 libc-bin; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" \
        && dpkg --compare-versions "${v:-0}" ge 2.41-12+deb13u6 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.41-12+deb13u6" >&2; exit 1; }; \
    done \
 && for p in openssl libssl3t64 openssl-provider-legacy; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" \
        && dpkg --compare-versions "${v:-0}" ge 3.5.10-1~deb13u1 \
        || { echo "openssl: $p is ${v:-not installed}, need >= 3.5.10-1~deb13u1" >&2; exit 1; }; \
    done \
 && for p in libcurl3t64-gnutls libcurl4-gnutls; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" \
        && dpkg --compare-versions "${v:-0}" ge 8.23.0-2~bpo13+1 \
        || { echo "curl: $p is ${v:-not installed}, need >= 8.23.0-2~bpo13+1" >&2; exit 1; }; \
    done \
 && for p in libnghttp3-9=1.15.0-1~bpo13+1 libngtcp2-16=1.22.1-1~bpo13+1 libngtcp2-crypto-gnutls8=1.22.1-1~bpo13+1; do \
      n="${p%%=*}" && w="${p#*=}" \
        && v="$(dpkg-query -W -f='${Version}' "$n")" \
        && dpkg --compare-versions "${v:-0}" ge "$w" \
        || { echo "curl: $n is ${v:-not installed}, need >= $w" >&2; exit 1; }; \
    done
WORKDIR /opt/aidenhq/core
# The launcher runs `docker` against the mounted socket: the client only, pinned by digest (Docker 29.10).
COPY --from=docker:29-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25 /usr/local/bin/docker /usr/local/bin/docker
# Its buildx plugin, from the same image: app images build on the host daemon's BuildKit (core/launcher/appbuild.ts).
COPY --from=docker:29-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25 /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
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
