# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The GitHub process (spec 2026-11-20-github-owner-identity §1): github-mcp (built here) and the code host (service/, Node's own
# modules, git and @aidenhq/sdk from npm) in one image and one Node process, on the owner's one sign-in. The tree mirrors the module's, so the code host
# imports github-mcp's built entry by its relative path.
FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
# The code host's own dependency (@aidenhq/sdk, from npm at an exact pin) installs at the module root, where service/src resolves it.
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts --production
WORKDIR /app/connections/github-mcp
COPY connections/github-mcp/package.json connections/github-mcp/bun.lock connections/github-mcp/bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY connections/github-mcp/tsconfig.json connections/github-mcp/tsconfig.build.json ./
COPY connections/github-mcp/src ./src
RUN bun run build && rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts --production

FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS node
# Node 24.22.3 ships npm 11.19.1, whose bundled undici 6.28.0 and brace-expansion 5.0.9 carry published
# advisories; npm 11.21.2 bundles undici 6.29.1 and brace-expansion 5.0.12 at the paths the scanner reads.
RUN npm install -g npm@11.21.2 && npm cache clean --force

FROM debian:sid-slim@sha256:07a3205e8583fdff12d2b05bd030f50437e9fd340ee616df0c05dc77af75767b
# Debian sid, not bookworm: Debian 12 has no fix for pam CVE-2025-6020 or zlib CVE-2026-85091, and Debian 13's node image
# still carries zlib CVE-2026-85091 (fixed in 13, not yet in the image: image-scan fails it). Node and npm come from the node
# stage above, as services/computer/images/browser does; this base has no `node` account, so it is re-created.
# glibc 2.43-8 (uploaded 2026-11-28) fixes CVE-2026-84243 (gettext LANGUAGE path traversal, high), which this base's
# layer carries at 2.43-7. Naming a package is what upgrades it; libc-gconv-modules-extra follows libc6's exact Depends.
# 2.43-8 is a floor, not an exact pin: once sid drops 2.43-8 from its pool the exact install fails, so a failed exact
# install falls back to upgrading both packages, and the check then still fails the build below 2.43-8 (a stale or
# partial mirror) rather than ship 2.43-7.
RUN apt-get update && { apt-get install -y --no-install-recommends libc6=2.43-8 libc-bin=2.43-8 \
      || apt-get upgrade -y libc6 libc-bin; } \
 && for p in libc6 libc-bin libc-gconv-modules-extra; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-8 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-8" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local /usr/local
RUN groupadd --gid 1000 node && useradd --uid 1000 --gid node --create-home --shell /bin/bash node
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
      libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0 \
      && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libkrb5-3)" ge 1.22.3-1 \
      && for p in libgssapi-krb5-2 libk5crypto3 libkrb5support0; do \
           dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$p")" ge 1.22.3-1 \
             || { echo "$p is $(dpkg-query -W -f='${Version}' "$p"), below 1.22.3-1" >&2; exit 1; }; \
         done \
      && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/connections/github-mcp/node_modules ./connections/github-mcp/node_modules
COPY --from=build /app/connections/github-mcp/dist ./connections/github-mcp/dist
COPY connections/github-mcp/package.json ./connections/github-mcp/
COPY service/src ./service/src
# The sign-in's token lives in the vault dir mounted at /state (official.ts); the cache clones and held writes in /cache.
USER 1000:1000
EXPOSE 8086 8087 8100
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8100/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "service/src/main.ts"]
