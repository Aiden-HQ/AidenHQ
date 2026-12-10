# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The apps gate image (an official foreign-runtime service: the visitor door :3130 for Caddy, the app door :3131 for apps).
# Built from the `core/` directory as its context, since the gate is a member of core's Bun workspace:
#   docker buildx build --file core/modules/apps-platform/gate/Dockerfile core
# Bun builds one JavaScript file with its dependencies inlined; Node 24 runs it.
FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /src
COPY package.json bun.lock bunfig.toml ./
COPY sdk/package.json sdk/package.json
COPY modules/apps-platform/gate/package.json modules/apps-platform/gate/package.json
RUN bun install --frozen-lockfile --ignore-scripts
COPY modules/apps-platform/gate/src modules/apps-platform/gate/src
RUN cd modules/apps-platform/gate && bun run build

FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists
RUN for p in libc6 libc-bin; do v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.41-12+deb13u6 || { echo "glibc: $p is ${v:-not installed}, need >= 2.41-12+deb13u6" >&2; exit 1; }; done
WORKDIR /app
COPY --from=build /src/modules/apps-platform/gate/dist ./dist
ARG REVISION=unknown
LABEL org.opencontainers.image.source=https://github.com/Aiden-HQ/AidenHQ org.opencontainers.image.revision=$REVISION
RUN npm install -g npm@11.21.2 && npm cache clean --force && rm -rf /usr/local/lib/node_modules/npm/node_modules/tar
# The kernel's user: the vault files the gate mounts (its secret and signing key, mode 600) are the kernel's.
USER 10001:10001
ENV NODE_ENV=production
EXPOSE 3130 3131
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3130/.aidenhq/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
