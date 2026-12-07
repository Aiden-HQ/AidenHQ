# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The telegram adapter image (a foreign-runtime module: the only TDLib client of the owner's account). Built from the `core/` directory
# as its context, since the adapter is a member of core's Bun workspace and depends on the SDK beside it:
#   docker buildx build --file core/modules/telegram/adapter/Dockerfile core
# Bun builds one JavaScript file (the SDK's TypeScript source is inlined); Node 24 runs it, as `node:sqlite` and tdl need.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /src
# core/ is one Bun workspace (its sdk and each adapter are members, one lockfile): only this member's manifest is copied, so only its dependencies install.
COPY package.json bun.lock bunfig.toml ./
COPY sdk/package.json sdk/package.json
COPY modules/telegram/adapter/package.json modules/telegram/adapter/package.json
RUN bun install --frozen-lockfile --ignore-scripts
COPY sdk sdk
COPY modules/telegram/adapter/src modules/telegram/adapter/src
RUN cd modules/telegram/adapter && bun run build && cd /src && rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts --production --filter telegram-adapter

FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
# The workspace layout is kept (the member's node_modules links into the root's store by relative path).
WORKDIR /app/modules/telegram/adapter
COPY --from=build /src/node_modules /app/node_modules
COPY --from=build /src/modules/telegram/adapter/node_modules ./node_modules
COPY --from=build /src/modules/telegram/adapter/dist ./dist
COPY modules/telegram/adapter/package.json ./
RUN mkdir -p /data && chown 10001:10001 /data
ARG REVISION=unknown
LABEL org.opencontainers.image.source=https://github.com/Aiden-HQ/AidenHQ org.opencontainers.image.revision=$REVISION
USER 10001:10001
ENV NODE_ENV=production
# The build fails here when libtdjson does not load in this image (as the user that runs it), not in an owner's first session.
RUN --mount=type=bind,source=modules/telegram/adapter/smoke.cjs,target=/tmp/smoke.cjs NODE_PATH=/app/modules/telegram/adapter/node_modules node /tmp/smoke.cjs
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8090/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
