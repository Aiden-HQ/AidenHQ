# Session computer: engineer image plus opencode, tmux and ttyd. One standing container holds many sessions (services/computer/standing.ts).
ARG BASE=aidenhq/computer-engineer
FROM ${BASE}
# opencode pinned exact: nothing self-updates or is fetched at run time.
RUN npm i -g opencode-ai@1.19.6 && npm cache clean --force && opencode --version | grep -qx 1.19.6
# tmux and ttyd pinned exact: a moved-on sid fails the build loudly (bump both).
# apt-source: debian sid
RUN apt-get update && apt-get install -y --no-install-recommends tmux=3.8-1 ttyd=1.7.7-8 \
    && rm -rf /var/lib/apt/lists/* && tmux -V | grep -q 3.8 && ttyd --version | grep -q 1.7.7
# opencode works offline (provider packages are bundled); engine-opencode sets OPENCODE_CONFIG, XDG_DATA_HOME and OPENCODE_CONFIG_DIR.
ENV OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1
# Plugins: exactly plugins.json, deps pinned by bun.lock, copied from engine-opencode by scripts/sync-shared.ts; plugins.json stays for the engine's config builder.
COPY package.json bun.lock bunfig.toml plugins.json /opt/opencode/
RUN cd /opt/opencode && bun install --frozen-lockfile --ignore-scripts && chmod -R a+rX /opt/opencode && bun pm cache rm
COPY --chmod=755 session-stop /opt/aidenhq/bin/session-stop
