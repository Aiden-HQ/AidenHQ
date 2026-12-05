# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN bun run build && rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts --production

FROM docker:29.10.1-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25 AS docker

# The compose plugin docker:29.10.0-cli ships is compose v5.7.1, whose x/net v0.60.0 fixes the HTTP/2 advisories older
# tags carried (GO-2026-6612/6603/6611/6617) but still carries GO-2026-6860, and whose klauspost/compress v1.20.0 carries
# GO-2026-6865. It is built here from compose v5.7.1 with two pins above its own (go.mod, go.sum next to this file), so
# the binary carries x/net v0.62.0 and compress v1.20.2.
FROM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS compose
WORKDIR /src
COPY compose-plugin/go.mod compose-plugin/go.sum ./
RUN CGO_ENABLED=0 go mod download
RUN CGO_ENABLED=0 go build -trimpath -tags e2e \
      -ldflags "-w -X github.com/docker/compose/v5/internal.Version=v5.7.1" \
      -o /usr/local/bin/docker-compose github.com/docker/compose/v5/cmd

FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
# No npm at run time (the service runs node alone): drop the bundled npm, npx and corepack. Node's npm carries advisories in
# undici, brace-expansion and tar 7.x (fixed only in tar 8, which npm 11 cannot load), and no npm release fixes them.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
# Debian sid, not bookworm: Debian 12 has no fix for pam CVE-2025-6020 or zlib CVE-2026-85091, and Debian 13's node image
# still carries zlib CVE-2026-85091 (fixed in 13, not yet in the image: image-scan fails it). Node and npm come from the node
# stage above, as services/computer/images/browser does; this base has no `node` account, so it is re-created.
# glibc 2.43-8 (uploaded 2026-11-28) fixes CVE-2026-84243 (gettext LANGUAGE path traversal, high), which this base's
# layer carries at 2.43-7. Naming a package is what upgrades it; libc-gconv-modules-extra follows libc6's exact Depends.
# 2.43-8 is a floor, not an exact pin: once sid drops 2.43-8 from its pool the exact install fails, so a failed exact
# install falls back to upgrading both packages, and the check then still fails the build below 2.43-8 (a stale or
# partial mirror) rather than ship 2.43-7.
# apt-source: debian sid
RUN apt-get update && { apt-get install -y --no-install-recommends libc6=2.43-8 libc-bin=2.43-8 \
      || apt-get upgrade -y libc6 libc-bin; } \
 && for p in libc6 libc-bin libc-gconv-modules-extra; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-8 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-8" >&2; exit 1; }; \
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
ENV NODE_ENV=production HOME=/tmp
# The krb5 packages are named so apt upgrades them from the base image's 1.22.1-3 to sid's 1.22.3-1.
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
      libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0 \
      && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libkrb5-3)" ge 1.22.3-1 \
      && rm -rf /var/lib/apt/lists/*
# Static Go binaries: the docker CLI with its compose plugin. No tailscale CLI: apps are served by their own tailnet node
# (the apps-edge sidecar), from a config file this service writes.
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=compose /usr/local/bin/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The warehouse's sources setup (src/warehouse-sources.ts): bound to this image, so only a switched-to product runs it.
COPY sql ./sql
COPY package.json ./
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8090/healthz').then(r=>process.exit(r.status<600?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/src/main.js"]
