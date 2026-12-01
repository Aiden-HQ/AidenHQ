# An agent's computer: the base every computer image builds FROM. Runs under gVisor, one container per run, started
# by the host launcher (services/computer/launcher.ts). No logins, keys or tokens are ever baked in or mounted.
# BASE is the browser image's tag (ops/computer-images.sh): Node, agent-browser and its pinned Chrome (services/computer/images/browser).
# node: Paperclip's sandbox runner needs sh, node, nohup. Codex pinned to the paperclip image's (0.166.0).
ARG BASE=aidenhq/computer-browser
FROM ${BASE}
# Bun 1.4.5, the one package manager (bun install, bun run, bunx): the image's own installs below and an agent's in its box.
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx && bunx --version | grep -qx 1.4.5
# file, binutils (strings, readelf) and sqlite3: the commands Engineer jobs reached for most and didn't find (job logs,
# 2026-11-16: file 42 times, strings 11, sqlite3 4). yq, psql (postgresql-client), fdfind, tree, zip and xz: the rest of the
# common shell set, since a box installs no system package at run time (no root).
# glibc >= 2.43-8 (CVE-2026-84243) is a floor, not an exact pin: if sid drops the exact version, upgrade instead;
# the check still fails below it. The browser base carries it, but this tag shipped 2.43-7 after a rebuild, so
# naming it here (as with krb5 below) is what upgrades the copy the image actually has.
# krb5 1.22.3-1 fixes seven high GSS-API/RPC CVEs (CVE-2026-107778, -112314, -112320, -112321, -112322, -112323, -119079).
# The browser base already carries 1.22.1-3, and naming an installed package is what upgrades it, so all four the image
# carries are named: libkrb5-3 asks for libk5crypto3 >= 1.20, not 1.22.3, so it does not come up through the others. The
# build then fails rather than ship a stale mirror's copy.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git jq ripgrep ffmpeg python3 python3-venv procps less file binutils sqlite3 \
      yq postgresql-client fd-find tree zip xz-utils \
      python3-yaml python3-pil xxd shellcheck imagemagick \
      libkrb5-3 libgssapi-krb5-2 libkrb5support0 libk5crypto3 \
    && { apt-get install -y --no-install-recommends libc6=2.43-8 libc-bin=2.43-8 \
         || apt-get install -y --no-install-recommends --only-upgrade libc6 libc-bin; } \
    && for p in libkrb5-3 libgssapi-krb5-2 libkrb5support0 libk5crypto3; do \
         v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 1.22.3-1 \
           || { echo "krb5: $p is ${v:-not installed}, need >= 1.22.3-1" >&2; exit 1; }; \
       done \
    && fv="$(dpkg-query -W -f='${Version}' ffmpeg)" \
    && dpkg --compare-versions "${fv:-0}" ge 7:9.1 \
      || { echo "ffmpeg: ${fv:-not installed}, need >= 7:9.1" >&2; exit 1; } \
    && for p in libc6 libc-bin libc-gconv-modules-extra; do v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-8 || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-8" >&2; exit 1; }; done \
    && rm -rf /var/lib/apt/lists/*
RUN npm i -g @openai/codex@0.166.0 && npm cache clean --force
# gh in every box, exactly as in a session: the real gh (/usr/bin/gh: 2.105.0, the checksummed release .deb ops/vm/setup.sh
# installs on the host), and ahead of it on PATH (/opt/aidenhq/bin) the wrapper that hands it the job's one-hour, repo-narrowed
# App token per call, through git's credential helper, which the system gitconfig names for https github.com remotes.
RUN case "$(dpkg --print-architecture)" in \
      amd64) sum=1dac939af3e84fb3861927c984b357531341be9403b889e4aa86e8822145a09d ;; \
      arm64) sum=d17e9b089ce0356679c9fa1898f3a7d38dccf943d529acaa94c24e8a4584e0ae ;; \
    esac \
    && curl -fsSLo /tmp/gh.deb "https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_$(dpkg --print-architecture).deb" \
    && echo "$sum  /tmp/gh.deb" | sha256sum -c - \
    && apt-get install -y --no-install-recommends /tmp/gh.deb && rm -f /tmp/gh.deb && rm -rf /var/lib/apt/lists/* \
    && /usr/bin/gh --version | grep -q 2.105.0
# Layer order: slow, stable layers first (installs, downloads, lockfile installs); the files that change often (the wrappers, configs,
# ui-review's sources, the starter, the design system) come last. A change then re-runs only the layers below it, and the engineer
# and session images, built FROM this one, still rebuild whole when this one changes, so keep this tail small.
# The `aidenhq` commands of a kernel job (bin/aidenhq: calls to the kernel with the job's own token; each is refused by the kernel
# unless the job's grants allow it, and alone it lists them): job logs, 2026-11: `aidenhq` missing in 49 runs. The CLI imports the box's one MCP
# client beside its folder (../lib/tools.ts), which code mode's tool files import too; on PATH through the link (Node resolves it
# to /opt/aidenhq/bin/aidenhq, so the import finds /opt/aidenhq/lib). `chromium` and `google-chrome` run the browser's pinned Chrome with the box's launch flags
# (missing in 8 and 8 runs), headless among them: a box has no display server, so without `--headless` Chrome exits before it opens a
# debugging port an agent would attach a CDP client to. `--headless=new` is the engine's own headless mode (ui-review and
# design-eval pass it too). Chrome's own sandbox stays on: a box runs as the non-root launcher user under gVisor, where Chrome
# starts with its sandbox and gives each renderer its pid and user namespace and a seccomp filter (ui-review launches Chrome in
# the box the same way, with no `--no-sandbox`); only `--disable-dev-shm-usage` (the box's /dev/shm may be read-only) and the
# headless flag are the box's, and a caller keeps its other flags.
RUN mkdir -p /opt/aidenhq/bin && ln -s /opt/aidenhq/bin/aidenhq /usr/local/bin/aidenhq \
    && for c in chromium google-chrome; do printf '#!/bin/sh\nexec /opt/chrome/chrome --headless=new --disable-dev-shm-usage --disable-gpu "$@"\n' > /opt/aidenhq/bin/$c && chmod 755 /opt/aidenhq/bin/$c; done
# Installs a job makes itself land under its own HOME, with no root: uv 0.13.8 (checksummed) for Python tools and venvs, and the
# package-age defaults as config files, so npm, pnpm, bun, uv and pip take only versions published 7+ days ago (Go modules
# have no age gate: the checksum database verifies them). uv and pip read theirs from /etc; npm, pnpm and bun read theirs from
# HOME, which is the job's (in its workspace), so the image keeps them in /etc/aidenhq/home and the box copies each one missing
# into HOME before its engine starts (services/computer/lib.ts BOX_EXEC_WRAP). The build checks uv parses its config and a fresh
# venv's pip (26.1+) takes uploaded-prior-to.
RUN case "$(dpkg --print-architecture)" in \
      amd64) triple=x86_64-unknown-linux-gnu sum=5acfd9177cfecf0bf87578f059728215ccc884388988f55f7a65041b57387d91 ;; \
      arm64) triple=aarch64-unknown-linux-gnu sum=74f2f5c6024d397481db228db8fc25eed420db192243f88438c118e7e013e585 ;; \
    esac \
    && curl -fsSLo /tmp/uv.tgz "https://github.com/astral-sh/uv/releases/download/0.13.8/uv-$triple.tar.gz" \
    && echo "$sum  /tmp/uv.tgz" | sha256sum -c - \
    && tar -xzf /tmp/uv.tgz -C /usr/local/bin --strip-components=1 && rm /tmp/uv.tgz \
    && chmod 755 /usr/local/bin/uv /usr/local/bin/uvx && uv --version | grep -q '^uv 0\.13\.8'
# Claude Code 2.1.330 (published 2026-11-20, at least 7 days old; every dependency resolved as of 2026-11-21): code review's
# Claude Code engine (modules/code-review/recipe/engines.ts), engine-claude's jobs and the claude box (modules/models-claude),
# where it runs signed in with the owner's own Claude plan. Its postinstall copies its native binary into place; it is run
# explicitly (npm may skip install scripts). Auto-update and non-essential traffic (telemetry, error reports) are off in
# every box built on this image, so the pinned binary is the one that runs.
ENV DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
RUN npm i -g --before=2026-11-21 @anthropic-ai/claude-code@2.1.330 && npm cache clean --force \
    && (cd "$(npm root -g)/@anthropic-ai/claude-code" && node install.cjs) \
    && claude --version | grep -q '^2\.1\.330 '
# Code review's codegenie 0.7.0 (2026-09-25), at least 7 days old, with every dependency resolved as of 2026-11-13 (--before),
# so none is newer either.
# codegenie 0.7.0 pins zod 4.6.5, whose `$ZodArray` keeps one issue per failing element with no cap, so a large unconstrained
# array in a request body exhausts memory (GHSA-mrhx-c7xc-m3w5). The newer codegenie that moves the pin is under 7 days old,
# and the fix is in zod 4.6.6, so zod 4.6.7 (the 4.6.x the 7-day rule picks) replaces codegenie's own copy. It comes from a
# checked-in lockfile (codegenie-zod/) that ships into both computer images and is installed with `bun install`, because an
# install in codegenie's own directory resolves it as a root project and fails on its dev tree, so installing in place won't do.
COPY codegenie-zod /opt/codegenie-zod
RUN npm i -g --before=2026-11-13 @0xsequence/codegenie@0.7.0 && npm cache clean --force \
    && codegenie --version | grep -q '^codegenie v0\.7\.0 ' \
    && (cd /opt/codegenie-zod && bun install --frozen-lockfile --ignore-scripts \
        && cd "$(npm root -g)/@0xsequence/codegenie/node_modules" && rm -rf zod \
        && mv /opt/codegenie-zod/node_modules/zod zod \
        && node -p 'JSON.parse(require("fs").readFileSync("zod/package.json","utf8")).version' | grep -qx 4.6.7)
# apply_patch as a command: Codex takes `apply_patch <<EOF` as its patch tool only when it is the whole command, so an edit
# chained with a build (`… EOF` then `&& npm test`) failed with "command not found". The pinned Codex binary runs the same
# patch tool when called by that name (arg0), so this adds no dependency; the build checks it applies a patch.
RUN ln -s "$(find "$(npm root -g)/@openai/codex" -path '*/vendor/*/bin/codex' -type f | head -n1)" /usr/local/bin/apply_patch \
    && cd /tmp && printf 'a\n' > p.txt && printf '*** Begin Patch\n*** Update File: p.txt\n@@\n-a\n+b\n*** End Patch\n' | apply_patch >/dev/null \
    && grep -qx b p.txt && rm p.txt
# Codex runs each command in a login shell, and /etc/profile resets PATH, dropping the job's /opt/aidenhq/bin (`gh`, `aidenhq`,
# `aidenhq-browse`), cargo and the bin folders of the job's own installs under HOME (npm, pnpm, uv: ~/.local/bin; bun: ~/.bun/bin;
# go: ~/go/bin; services/computer/lib.ts jobEnvFile puts the same on the job's PATH): put them back for login shells.
RUN { echo 'case ":$PATH:" in *:/opt/aidenhq/bin:*) ;; *) PATH="/opt/aidenhq/bin:/opt/rust/cargo/bin:$PATH" ;; esac'; \
      echo 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin:$HOME/go/bin" ;; esac'; } > /etc/profile.d/aidenhq-path.sh
WORKDIR /workspace
# repo-checkout is not in the image: the launcher mounts it (lib.ts jobMounts) only into a job box whose agent holds the role.
# ui-review: the UI review engine (a TypeScript package on playwright-core driving the image's Chrome): capture, coverage queue,
# measurements, axe, web vitals and layout checks for a running app; the design system
# (the build context design-system: modules/apps-platform/design-system) as the review reference; the app starter (the build context
# app-starter: modules/apps-platform/starter, shadcn/ui on Vite + React) to scaffold new apps and mockups from, and to serve /catalog.
# Its dependencies come from the checked-in lockfile (exact pins, nothing new); the build checks Chrome launches through playwright-core.
COPY ui-review/package.json ui-review/bun.lock ui-review/bunfig.toml /opt/aidenhq/ui-review/
RUN cd /opt/aidenhq/ui-review && bun install --frozen-lockfile --ignore-scripts && bun pm cache rm
# Mailpit v1.34.0 (released 2026-11-17; MIT, its licence beside it): the local mail server `ui-review login signup` reads a
# sign-up's confirmation mail from (SMTP 127.0.0.1:1025, API :8025), started only by that rung. Checksummed per architecture.
RUN case "$(dpkg --print-architecture)" in \
      amd64) sum=af236b42f171b1c74f0ac5ff444f44d36f2f2ecc0134f5a2f1d4e307e56a0d2c ;; \
      arm64) sum=179f3fe9642edb3a123edc613003e45641869c5b2728c2076c7bef1c3e09dd01 ;; \
    esac \
    && curl -fsSLo /tmp/mailpit.tgz "https://github.com/axllent/mailpit/releases/download/v1.34.0/mailpit-linux-$(dpkg --print-architecture).tar.gz" \
    && echo "$sum  /tmp/mailpit.tgz" | sha256sum -c - \
    && mkdir -p /usr/share/licenses/mailpit && tar -xzf /tmp/mailpit.tgz -C /tmp mailpit LICENSE \
    && mv /tmp/mailpit /usr/local/bin/mailpit && mv /tmp/LICENSE /usr/share/licenses/mailpit/LICENSE && rm /tmp/mailpit.tgz \
    && chmod 755 /usr/local/bin/mailpit && mailpit version | grep -q 'v1\.34\.0'
# agent-browser's `dogfood` skill (Apache-2.0, licence beside it) for the clicking pass, from the commit of the agent-browser
# release the browser image pins (v0.41.2, 2026-11-03): fetched by commit hash, so the content is what that commit holds.
RUN mkdir /tmp/ab && cd /tmp/ab && git init -q && git fetch -q --depth 1 https://github.com/vercel-labs/agent-browser d52a5e90c372ec4710c69adc3837ac14bbd852aa \
    && git checkout -q FETCH_HEAD && test "$(git rev-parse HEAD)" = d52a5e90c372ec4710c69adc3837ac14bbd852aa \
    && mkdir -p /opt/aidenhq/skills && cp -r skill-data/dogfood /opt/aidenhq/skills/dogfood && cp LICENSE /opt/aidenhq/skills/dogfood/LICENSE \
    && cd / && rm -rf /tmp/ab && test -f /opt/aidenhq/skills/dogfood/SKILL.md
# The starter's dependencies, installed once from its lockfile (exact pins, nothing new), so a mockup or a review's
# `cp -r /opt/aidenhq/app-starter …` carries node_modules and can build at once, with no download. Only its manifest, lockfile and
# bunfig are copied first, so a source change does not re-run the install.
# Its Playwright Test (`bun run screens`) drives the image's pinned Chrome (AGENT_BROWSER_EXECUTABLE_PATH): no browser
# download, ever. The build checks that it launches.
COPY --from=app-starter /package.json /bun.lock /bunfig.toml /opt/aidenhq/app-starter/
RUN cd /opt/aidenhq/app-starter && bun install --frozen-lockfile --ignore-scripts && bun pm cache rm \
    && node -e 'require("@playwright/test").chromium.launch({ executablePath: process.env.AGENT_BROWSER_EXECUTABLE_PATH }).then((b) => b.close())'
# ui-review's sources (its dependencies are installed above), then the checks: Chrome launches through playwright-core and the CLI runs.
COPY ui-review /opt/aidenhq/ui-review
RUN printf '#!/bin/sh\nexec node /opt/aidenhq/ui-review/main.ts "$@"\n' > /usr/local/bin/ui-review && chmod 755 /usr/local/bin/ui-review \
    && node -e 'require("/opt/aidenhq/ui-review/node_modules/playwright-core").chromium.launch({ executablePath: process.env.AGENT_BROWSER_EXECUTABLE_PATH }).then((b) => b.close())' \
    && ui-review --help >/dev/null
COPY --from=design-system / /opt/aidenhq/design-system
COPY --from=app-starter / /opt/aidenhq/app-starter
# The UI review's regression set (modules/design/eval): `node /opt/aidenhq/design-eval/run.ts <suite>`, on request only. It needs no install.
COPY --from=design-eval / /opt/aidenhq/design-eval
# The wrappers, config and defaults (see the notes above): small and changing, so they come last.
COPY --chmod=755 git-credential-aidenhq gh /opt/aidenhq/bin/
COPY lib/tools.ts /opt/aidenhq/lib/tools.ts
COPY --chmod=755 bin/aidenhq /opt/aidenhq/bin/aidenhq
COPY gitconfig /etc/gitconfig
COPY uv.toml /etc/uv/uv.toml
COPY pip.conf /etc/pip.conf
COPY home/npmrc /etc/aidenhq/home/.npmrc
COPY home/bunfig.toml /etc/aidenhq/home/.bunfig.toml
COPY home/pnpm-rc /etc/aidenhq/home/.config/pnpm/rc
RUN chmod -R a+rX /etc/aidenhq /etc/uv /etc/pip.conf \
    && UV_CACHE_DIR=/tmp/uv-cache uv pip list --python /usr/bin/python3 >/dev/null && rm -rf /tmp/uv-cache \
    && python3 -m venv /tmp/pv && v="$(/tmp/pv/bin/pip --version | cut -d' ' -f2)" \
    && { dpkg --compare-versions "$v" ge 26.1 || { echo "a fresh venv's pip is $v: uploaded-prior-to needs 26.1+" >&2; exit 1; }; } \
    && /tmp/pv/bin/pip config list | grep -qx "install.uploaded-prior-to='P7D'" && rm -rf /tmp/pv
# The shell tools this image offers, as an OCI label the launcher reads with the image (services/computer/lib.ts builtImage) and the
# kernel puts at the head of each job's prompt (kernel/src/boxes.ts): what is here and how to install the rest. Each command in
# backticks (its first word) must exist, or the build fails. engineer, built FROM this, sets its own.
ARG AIDENHQ_TOOLS="`gh` (GitHub CLI, signed in per call for the repos the code host reaches, reads and writes: `gh -R org/repo pr view 12 --comments`), \
`aidenhq` (your kernel commands; alone it lists them), `git`, `jq`, `yq`, `rg`, `fdfind`, `psql`, `sqlite3`, `curl`, `ffmpeg`, `convert`, `shellcheck`, `xxd`, \
`agent-browser`, `chromium`, `ui-review`, `node`, `bun`, `python3` (with yaml and PIL), `uv`. \
Install a package's dependencies before running its tests or scripts (`bun install --frozen-lockfile --ignore-scripts` in that package, `npm ci` with a package-lock). \
Install what else you need under your home folder (on PATH): `npm i -g`, `bun add -g`, `uv tool install` or a venv; \
installs take only versions published 7+ days ago. No root, apt, sudo or Docker: server and container state comes from the server_manager and fleet_steward tools, where granted."
LABEL aidenhq.tools="${AIDENHQ_TOOLS}"
RUN export PATH="/opt/aidenhq/bin:$PATH" && for c in $(printf '%s' "$AIDENHQ_TOOLS" | grep -o '`[^`]*`' | tr -d '`' | awk '{print $1}'); do \
      command -v "$c" >/dev/null || { echo "aidenhq.tools names $c, which isn't installed" >&2; exit 1; }; \
    done
