# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The self-hosted Primer (primer_mode: self-host): Primer's own image recipe (apps/api/Dockerfile) built from its source at a
# pinned commit, plus start.ts, which turns AidenHQ's gate key and vault files into Primer's proxy sign-in settings. The release
# builds this image from core/modules/primer/server (release-core.yml `primer-server`) into the public ghcr.io/aiden-hq/primer-server.
# PRIMER_SHA: the commit of github.com/maxsam4/primer (the collaboration stack, 0xPolygon/primer#162-#184, plus proxy sign-in) this
# product runs. Bump it here; the Primer source enforces its own dependency age (14 days) and frozen lockfile.
ARG PRIMER_SHA=9d1f369f3f668e7ac57e344d3b6f0366af123506

FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
ARG PRIMER_SHA
ADD --keep-git-dir=false https://github.com/maxsam4/primer.git#${PRIMER_SHA} /src
WORKDIR /src
RUN corepack enable
# Force the two vulnerable transitive deps of the @primer/api deploy to their fixed releases. The upstream lockfile is
# frozen, so the versions are pinned in the workspace before it resolves; minimumReleaseAgeExclude lifts the 14-day gate
# for these two security fixes (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f, GHSA-hrxw-jjj6-2g2j).
RUN sed -i \
      -e "s|^overrides:\$|overrides:\n  cross-spawn: '7.1.1'\n  dompurify: '3.5.0'|" \
      -e "s|^minimumReleaseAgeExclude: \[\]\$|minimumReleaseAgeExclude:\n  - cross-spawn\n  - dompurify|" \
      pnpm-workspace.yaml
RUN pnpm install --lockfile-only --ignore-scripts
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @polygonlabs/primer-api-types --filter @primer/web --filter @primer/api run build
RUN pnpm --filter @primer/api deploy --prod --legacy /out/api \
 && rm -rf /out/api/src /out/api/scripts /out/api/container-tests /out/api/*.test.* /out/api/vitest*.ts \
 && mkdir -p /out/web && cp -r apps/web/dist /out/web/dist

# The runtime legacy's services/service-base gave this image (Debian sid with the glibc and openssl fixes, Node without npm), inlined: the release
# builds this Dockerfile alone, and that base is no image any registry serves.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
# No npm at run time (a service runs node alone): drop the bundled npm, npx and corepack. Node's npm carries advisories in
# undici, brace-expansion and tar 7.x (fixed only in tar 8, which npm 11 cannot load), and no npm release fixes them.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e AS runtime
# Debian sid, not bookworm: Debian 12 lacks fixes for pam CVE-2025-6020 and zlib CVE-2026-85091, and Debian 13's node image still carries the zlib one. Node and npm come from the node stage; this base has no `node` account, so it is re-created.
# glibc >= 2.43-9 fixes CVE-2026-136270 (OUTPUT_CHARSET, high) and keeps CVE-2026-84243 fixed (libc-gconv-modules-extra follows libc6's Depends): installed exactly, upgraded if sid dropped it from the pool, and the build fails below the floor.
# apt-source: debian sid
RUN apt-get update && { apt-get install -y --no-install-recommends libc6=2.43-9 libc-bin=2.43-9 \
      || apt-get upgrade -y libc6 libc-bin; } \
 && for p in libc6 libc-bin libc-gconv-modules-extra; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-9 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-9" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
# openssl 3.6.5-2 (uploaded 2026-12-02) fixes the ten high CVEs the base layer's 3.6.5-1 carries (CVE-2026-107493, -107494,
# -107496, -120667, -121482, -124709, -84786, -88823, -95691, -95692). Naming the installed packages is what upgrades them; the
# check fails the build below 3.6.5-2 rather than ship a stale mirror's copy.
RUN apt-get update && apt-get install -y --no-install-recommends libssl3t64 openssl openssl-provider-legacy \
 && for p in libssl3t64 openssl openssl-provider-legacy; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 3.6.5-2 \
        || { echo "openssl: $p is ${v:-not installed}, need >= 3.6.5-2" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local /usr/local
RUN groupadd --gid 1000 node && useradd --uid 1000 --gid node --create-home --shell /bin/bash node
ENV NODE_ENV=production
ENV NODE_ENV=production SERVE_STATIC=1 STATIC_ROOT=/app/web/dist PORT=3000 STORAGE_BACKEND=filesystem STORAGE_ROOT=/data/blobs
WORKDIR /app
COPY --from=build --chown=root:root /out/api /app/api
COPY --from=build --chown=root:root /out/web /app/web
COPY start.ts /app/start.ts
USER 1000:1000
EXPOSE 3000
WORKDIR /app/api
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "/app/start.ts"]
