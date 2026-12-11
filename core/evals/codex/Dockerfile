# The Codex replay eval's box (evals/codex.ts): the real runner and Codex 0.166.0 (legacy's pin, as core/image/Dockerfile), with
# Codex's shell answered from the legacy recordings. Built from the repository root:
#   docker build -f core/evals/codex/Dockerfile -t aidenhq-codex-eval:dev .
# A command line runs in the box; the commands that read outside it (gh, curl, wget, git on a remote or a commit) are shims the
# replay answers from the recordings (shell-tape.ts). The box's read tools a Codex line uses (rg, jq, ps) are here as in the
# product's image.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && apt-get install -y --no-install-recommends git libnss-wrapper ripgrep jq procps && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local /usr/local
RUN npm i -g @openai/codex@0.166.0 && npm cache clean --force && codex --version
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
# Codex's shell is the first `bash` on its PATH (the box's uid has no passwd entry for its static binary to read), or `sh` or
# `zsh` when the model names one: each is the tape shim, which asks the replay before the real shell runs a line. `gh`, `curl`
# and `wget` exist only as shims; `git` is the real one outside a Codex line (the runner's own git) and in a checkout.
COPY core/evals/codex/tape-shell.ts evals/tape-shell.ts
RUN for s in bash sh zsh; do real=/bin/bash; [ "$s" = sh ] && real=/bin/sh; \
      printf '#!/bin/sh\nexec /usr/local/bin/bun /opt/aidenhq/evals/tape-shell.ts line %s "$@"\n' "$real" > "/usr/local/bin/$s" && chmod 755 "/usr/local/bin/$s"; done \
 && for t in gh curl wget git; do real=-; [ "$t" = git ] && real=/usr/bin/git; \
      printf '#!/bin/sh\n[ -n "$AIDENHQ_EVAL_LINE" ] || [ "%s" = - ] || exec %s "$@"\nexec /usr/local/bin/bun /opt/aidenhq/evals/tape-shell.ts read %s %s "$@"\n' "$real" "$real" "$t" "$real" > "/usr/local/bin/$t" && chmod 755 "/usr/local/bin/$t"; done
RUN mkdir -p /workspace && chmod 1777 /workspace
WORKDIR /workspace
ENTRYPOINT ["bun", "/opt/aidenhq/image/runner/main.ts"]
