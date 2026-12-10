# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# The whatsapp adapter image (a foreign-runtime module: the only client of the owner's linked device). Built from the `core/` directory
# as its context, since the adapter is a member of core's Bun workspace and depends on the SDK beside it:
#   docker buildx build --file core/modules/whatsapp/adapter/Dockerfile core
# `wa`, the whatsmeow child (wa/, Go, JSON lines over stdio): one static binary built here and copied into the Node runtime below.
# Bun builds one JavaScript file (the SDK's TypeScript source is inlined); Node 24 runs it, as `node:sqlite` needs.
FROM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS wa
WORKDIR /src
COPY modules/whatsapp/adapter/wa/go.mod modules/whatsapp/adapter/wa/go.sum ./
RUN go mod download
COPY modules/whatsapp/adapter/wa/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/wa .

FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS build
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /src
# core/ is one Bun workspace (its sdk and each adapter are members, one lockfile): only this member's manifest is copied, so only its dependencies install.
COPY package.json bun.lock bunfig.toml ./
COPY sdk/package.json sdk/package.json
COPY modules/whatsapp/adapter/package.json modules/whatsapp/adapter/package.json
RUN bun install --frozen-lockfile --ignore-scripts
COPY sdk sdk
COPY modules/whatsapp/adapter/src modules/whatsapp/adapter/src
RUN cd modules/whatsapp/adapter && bun run build && cd /src && rm -rf node_modules && bun install --frozen-lockfile --ignore-scripts --production --filter whatsapp-adapter

FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists
RUN for p in libc6 libc-bin; do v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.41-12+deb13u6 || { echo "glibc: $p is ${v:-not installed}, need >= 2.41-12+deb13u6" >&2; exit 1; }; done
# The workspace layout is kept (the member's node_modules links into the root's store by relative path).
WORKDIR /app/modules/whatsapp/adapter
COPY --from=build /src/node_modules /app/node_modules
COPY --from=build /src/modules/whatsapp/adapter/node_modules ./node_modules
COPY --from=build /src/modules/whatsapp/adapter/dist ./dist
COPY modules/whatsapp/adapter/package.json ./
RUN mkdir -p /data && chown 10001:10001 /data
# wa verifies WhatsApp's TLS with the system trust store, from the pinned Go stage.
COPY --from=wa /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=wa /out/wa /usr/local/bin/wa
ARG REVISION=unknown
LABEL org.opencontainers.image.source=https://github.com/Aiden-HQ/AidenHQ org.opencontainers.image.revision=$REVISION
RUN npm install -g npm@11.21.2 && npm cache clean --force && rm -rf /usr/local/lib/node_modules/npm/node_modules/tar
USER 10001:10001
ENV NODE_ENV=production
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:8090/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
