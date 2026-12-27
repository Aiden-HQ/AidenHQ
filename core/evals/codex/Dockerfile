# The Codex replay eval's box (evals/codex.ts): the real runner and Codex 0.174.0 (as core/image/Dockerfile). Built from the
# repository root:
#   docker build -f core/evals/codex/Dockerfile -t aidenhq-codex-eval:dev .
# Codex's shell runs in the box itself. No recording holds a shell line, so the commands that read outside the box (gh, curl,
# wget) are not here; the box's read tools a Codex line uses (rg, jq, ps) and git are, as in the product's image.
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && apt-get install -y --no-install-recommends git libnss-wrapper ripgrep jq procps && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local /usr/local
RUN npm i -g @openai/codex@0.174.0 && npm cache clean --force && codex --version
WORKDIR /opt/aidenhq
COPY core/image/runtime/package.json core/image/runtime/bun.lock core/image/runtime/bunfig.toml ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY core/launcher/protocol.ts launcher/protocol.ts
COPY core/image/runner image/runner
COPY core/image/codex-model-catalog.json codex-model-catalog.json
COPY core/image/preamble.md image/preamble.md
COPY core/image/gitconfig /etc/gitconfig
COPY --chmod=755 core/image/hooks hooks
# Above the runner's `-c` flags (Codex's managed config): no hosted web search, which no tape serves, and no shell snapshot,
# which would run a capture script through the shell.
COPY core/evals/codex/managed_config.toml /etc/codex/managed_config.toml
RUN mkdir -p /workspace && chmod 1777 /workspace
WORKDIR /workspace
ENTRYPOINT ["bun", "/opt/aidenhq/image/runner/main.ts"]
