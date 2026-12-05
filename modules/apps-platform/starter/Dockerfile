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
# one-off commands run as `npm run <script>` in this image, so npm stays. It never installs here, so its bundled tar 7.5.22
# (19 advisories, fixed only in tar 8, which npm 11 cannot load) is deleted; `npm run` does not load it.
RUN npm install -g npm@11.21.2 && npm cache clean --force && rm -rf /usr/local/lib/node_modules/npm/node_modules/tar

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
# Debian sid, not bookworm: Debian 12 has no fix for pam CVE-2025-6020 or zlib CVE-2026-85091, and Debian 13's node image
# still carries zlib CVE-2026-85091 (fixed in 13, not yet in the image: image-scan fails it). Node and npm come from the node
# stage above, as services/computer/images/browser does; this base has no `node` account, so it is re-created.
# The base layer lags sid (glibc 2.43-7 with CVE-2026-84243, openssl 3.6.5-1 with ten high CVEs): upgrading every installed
# package is what clears them, and image-scan-exceptions.yaml takes this plain `apt-get upgrade` step as the reason the base's
# package list never ships. The floors below fail the build on a stale mirror instead of shipping the lagging copies.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists
RUN for f in libc6=2.43-8 libc-bin=2.43-8 libc-gconv-modules-extra=2.43-8 libssl3t64=3.6.5-2 openssl-provider-legacy=3.6.5-2; do \
      p="${f%%=*}"; v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge "${f#*=}" \
        || { echo "$p is ${v:-not installed}, need >= ${f#*=}" >&2; exit 1; }; \
    done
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
