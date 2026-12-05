# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# github-mcp (built here) and the code host (service/) share one image and Node process; the tree mirrors the module's so the code host imports github-mcp's built entry by relative path.
ARG BASE=aidenhq/service-base

FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts --production
WORKDIR /app/connections/github-mcp
COPY connections/github-mcp/package.json connections/github-mcp/bun.lock connections/github-mcp/bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY connections/github-mcp/tsconfig.json connections/github-mcp/tsconfig.build.json ./
COPY connections/github-mcp/src ./src
RUN bun run build && rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts --production

FROM ${BASE}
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
USER 1000:1000
EXPOSE 8086 8087 8100
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8100/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "service/src/main.ts"]
