# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The server-manager SSH service: Node runs its TypeScript directly and it has no npm dependency. The release builds this image from
# core/modules/server-manager/service (release-core.yml `server-manager-ssh`) on the same runtime as before.
# The runtime legacy's services/service-base gave this image (Debian sid with the glibc and openssl fixes, Node without npm), inlined: the release
# builds this Dockerfile alone, and that base is no image any registry serves.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
# No npm at run time (a service runs node alone): drop the bundled npm, npx and corepack. Node's npm carries advisories in
# undici, brace-expansion and tar 7.x (fixed only in tar 8, which npm 11 cannot load), and no npm release fixes them.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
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
# openssh-client and ssh-keygen are the transport: ssh to the machines, ssh-keygen to read a pinned host key's fingerprint.
# apt-source: debian sid
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
USER 1000:1000
EXPOSE 8103
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8103/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
