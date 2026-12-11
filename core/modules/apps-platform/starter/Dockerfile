# Build the React app with the locked dev tooling on the node base, then run only server.mjs, the modules it imports, the
# migrations and dist/ on Debian sid, with the production dependencies alone (pg, for src/server/db.ts). Node and npm reach that stage
# from the node base's /usr/local, as in services/computer/image.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build && rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts --production

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node
# Node 24.22.3 ships npm 11.19.1, whose bundled undici 6.28.0 and brace-expansion 5.0.9 carry published
# advisories; npm 11.21.2 bundles undici 6.29.1 and brace-expansion 5.0.12 at the paths the scanner reads. The app's
# one-off commands run as `npm run <script>` in this image, so npm stays. It never installs here, so its bundled tar 7.5.22
# (19 advisories, fixed only in tar 8, which npm 11 cannot load) is deleted; `npm run` does not load it.
RUN npm install -g npm@11.21.2 && npm cache clean --force && rm -rf /usr/local/lib/node_modules/npm/node_modules/tar

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
# Debian sid, not bookworm: Debian 12 has no fix for pam CVE-2025-6020 or zlib CVE-2026-85091, and Debian 13's node image
# still carries zlib CVE-2026-85091 (fixed in 13, not yet in the image: image-scan fails it). Node and npm come from the node
# stage above, as services/computer/image does; this base has no `node` account, so it is re-created.
# The base layer lags sid: the distro's security upgrade at build time (no per-package pins or floors) clears it, and image-scan-exceptions.yaml takes
# this plain `apt-get upgrade` step as the reason the base's package list never ships.
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && rm -rf /var/lib/apt/lists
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
