# A session's computer: the engineer image plus opencode, tmux and ttyd. ONE standing container of it holds many sessions
# (services/computer/standing.ts): each lease runs its own opencode server in its own process group, and a terminal (ttyd on
# tmux) the board proxies. BASE is the engineer tag (ops/computer-images.sh).
ARG BASE=aidenhq/computer-engineer
FROM ${BASE}
# opencode 1.19.6 (npm opencode-ai, published 2026-11-17). Exact, so the box never moves under a running session; nothing
# self-updates (autoupdate false in the config the engine writes) and nothing is fetched at run time.
RUN npm i -g opencode-ai@1.19.6 && npm cache clean --force && opencode --version | grep -qx 1.19.6
# tmux 3.8-1 (Debian sid, 2026-10-09) and ttyd 1.7.7-8 (sid, 2026-10-04): the session's terminal. Exact: a sid that has moved on
# fails this build loudly (bump both here), it never installs another version.
RUN apt-get update && apt-get install -y --no-install-recommends tmux=3.8-1 ttyd=1.7.7-8 \
    && rm -rf /var/lib/apt/lists/* && tmux -V | grep -q 3.8 && ttyd --version | grep -q 1.7.7
# opencode with no network (checked on 1.19.6 under `docker run --network none`): the server starts and answers
# GET /session/status in under a second, and a session runs a model call against an OpenAI-compatible provider named by
# OPENCODE_CONFIG without fetching anything: @ai-sdk/openai-compatible and @ai-sdk/openai are bundled, so no provider package is installed here.
# What holds, for engine-opencode: OPENCODE_CONFIG is the config file, XDG_DATA_HOME holds the session database, and
# OPENCODE_CONFIG_DIR is the folder of agents and skills. Not fetched at run time: the model list (OPENCODE_DISABLE_MODELS_FETCH)
# and updates (OPENCODE_DISABLE_AUTOUPDATE).
ENV OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1
# Plugins: exactly plugins.json, with their whole dependency tree pinned by bun.lock (every version at least 7 days old).
# All four are the engine-opencode module's, copied here by scripts/sync-shared.ts. `bun install` installs the lock once into
# /opt/opencode, with no install scripts, readable by every uid; plugins.json stays there for the engine's config builder.
COPY package.json bun.lock bunfig.toml plugins.json /opt/opencode/
RUN cd /opt/opencode && bun install --frozen-lockfile --ignore-scripts && chmod -R a+rX /opt/opencode && bun pm cache rm
# `session-stop <lease>`: how the launcher ends one session in the shared box (see the script).
COPY --chmod=755 session-stop /opt/aidenhq/bin/session-stop
