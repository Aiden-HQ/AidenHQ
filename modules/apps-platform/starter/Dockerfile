# Build the React app with the locked dev tooling on the node base, then run only server.mjs, the modules it imports, the
# migrations and dist/ on Debian sid, with the production dependencies alone (pg, for src/server/db.ts). Node and npm reach that stage
# from the node base's /usr/local, as in services/computer/images/browser.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build && rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts --production

FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
# Node 24.22.3 ships npm 11.19.1, whose bundled undici 6.28.0 and brace-expansion 5.0.9 carry published
# advisories; npm 11.21.2 bundles undici 6.29.1 and brace-expansion 5.0.12 at the paths the scanner reads. The app's
# one-off commands run as `npm run <script>` in this image, so npm stays.
RUN npm install -g npm@11.21.2 && npm cache clean --force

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
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json /app/server.mjs /app/aidenhq-identity.mjs ./
# src/server/*.ts run as they are (node strips the types); a server.mjs that imports one finds it here.
COPY --from=build /app/src/server/db.ts /app/src/server/sources.ts /app/src/server/tools.ts ./src/server/
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
