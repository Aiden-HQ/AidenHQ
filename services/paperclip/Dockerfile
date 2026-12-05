# syntax=docker/dockerfile:1.28@sha256:bb22d9815c728170f72750f4e5b0d672e06176142e1d602c7e66c050100b7e5b
# Paperclip (2026.1117.0, commit c0f13289) without what AidenHQ never runs: upstream's global agent CLIs (claude-code, codex,
# opencode, gemini-cli, kimi) and its remote provider pack (/opt/paperclip-runner, read only for remote sandbox sessions).
# Every AidenHQ agent is a `process` adapter and agent computers carry their own CLIs, so the server's /app is all that is used.
# Base, apt set, node user and the ENV/ENTRYPOINT/CMD below are upstream's own (its Dockerfile `base` and `production` stages).
FROM ghcr.io/paperclipai/paperclip:2026.1117.0@sha256:bdf38d10544dc6c831e16dc027f23ad586353ef3be1a1b2c6979e63b956aceb1 AS upstream

FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
# apt-source: debian trixie
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates=20250419+deb13u1 gosu=1.17-3+b4 curl=8.14.1-2+deb13u7 gh=2.46.0-3 \
     git=1:2.47.3-0+deb13u1 wget=1.25.0-2 ripgrep=14.1.1-1+b4 python3=3.13.5-1 tini=0.19.0-3+b8 \
     openssh-client=1:10.0p1-7+deb13u4 jq=1.7.1-6+deb13u4 \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && usermod -d /paperclip node \
  && mkdir -p /paperclip \
  && chown node:node /paperclip
WORKDIR /app
COPY --from=upstream /usr/local/bin/docker-entrypoint.sh /usr/local/bin/
# Upstream's /app is its whole build tree. Not shipped: the musl builds of its native packages (this base is glibc, so Node never
# loads them: about 470 MB) and the repository's docs, tests and screenshots. Everything else stays, the build tools included: the
# plugin loader can rebuild a bundled plugin (pnpm, tsc) at run time.
COPY --from=upstream --chown=node:node --exclude=node_modules/.pnpm/*musl* --exclude=docs --exclude=doc --exclude=tests --exclude=screenshots /app /app
ENV NODE_ENV=production \
  HOME=/paperclip \
  HOST=0.0.0.0 \
  PORT=3100 \
  SERVE_UI=true \
  PAPERCLIP_HOME=/paperclip \
  PAPERCLIP_INSTANCE_ID=default \
  PAPERCLIP_BUILD_VERSION=v2026.1117.0-0-gc0f132898 \
  PAPERCLIP_BUILD_COMMIT=c0f132898d2a2677312d8c72096187b27a3d9a38 \
  USER_UID=1000 \
  USER_GID=1000 \
  PAPERCLIP_CONFIG=/paperclip/instances/default/config.json \
  PAPERCLIP_DEPLOYMENT_MODE=authenticated \
  PAPERCLIP_DEPLOYMENT_EXPOSURE=private
EXPOSE 3100
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "docker-entrypoint.sh"]
CMD ["node", "server/dist-runtime/index.mjs"]
