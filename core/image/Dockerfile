# The computer image: every sandbox runs it (sessions, checks, builds, the claude box). Built from the repository root by
# `bun run image` (core/image/build.ts); runs under gVisor or runc, one container per run, as the launcher's uid. No login, key or
# token is ever baked in or mounted: the box's one credential is its sandbox token. Repos arrive as kernel bundles; `gh` reads with a per-call, repo-narrowed read token the kernel hands only its own child process (bin/gh).
# Layer order: slow, stable layers first; the runner and configs last.
# Pins: every FROM by digest; every download checksummed; every package at least 7 days old (versions as of 2026-11-30).
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
RUN npm install -g npm@12.2.3 && npm --version | grep -qx 12.2.3
# syft and grype at the pins legacy's SBOM timer and scanner used: a check run's inventory (bin/aidenhq-sbom) and its CVE match.
FROM anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a AS syft
FROM anchore/grype:v0.122.1@sha256:661583704a253c0448ed63998b5ea2cd9d5a76ee71eedc4aed439b8ce3e93a1c AS grype

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
LABEL aidenhq.keep=true
# glibc >= 2.43-8 (CVE-2026-84243) is a floor: the build fails below it.
# apt-source: debian sid
RUN apt-get update && { apt-get install -y --no-install-recommends libc6=2.43-8 libc-bin=2.43-8 || apt-get upgrade -y libc6 libc-bin; } \
 && for p in libc6 libc-bin libc-gconv-modules-extra; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-8 || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-8" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
# Every system package in one layer. Floors (naming an installed package upgrades it): openssl 3.6.5-2, krb5 1.22.3-1, ffmpeg 7:9.1.
# Postgres 18 server binaries (spike S2, assumed) let a repo's computer.yaml start its own database; pgvector for the same major,
# because the product's own migrations create the `vector` extension (a box that must build it by hand is minutes lost per run). bubblewrap (the module host's
# sandbox) and libnss-wrapper (a name for the launcher's uid, which has no passwd entry) are exact, with tmux and ttyd.
# apt-source: debian sid
RUN apt-get update && apt-get install -y --no-install-recommends \
      libssl3t64 openssl openssl-provider-legacy libkrb5-3 libgssapi-krb5-2 libkrb5support0 libk5crypto3 \
      ca-certificates curl unzip \
      libxcb-shm0 libx11-xcb1 libx11-6 libxcb1 libxext6 libxrandr2 libxcomposite1 libxcursor1 libxdamage1 libxfixes3 libxi6 \
      libgtk-3-0t64 libpangocairo-1.0-0 libpango-1.0-0 libatk1.0-0t64 libcairo-gobject2 libcairo2 libgdk-pixbuf-2.0-0 \
      libxrender1 libasound2t64 libfreetype6 libfontconfig1 libdbus-1-3 libnss3 libnss3-tools libnspr4 libatk-bridge2.0-0t64 \
      libdrm2 libxkbcommon0 libatspi2.0-0t64 libcups2t64 libxshmfence1 libgbm1 fonts-liberation fonts-noto-color-emoji \
      fonts-noto-cjk fonts-freefont-ttf \
      git jq ripgrep ffmpeg python3 python3-venv procps less file binutils sqlite3 \
      yq postgresql-client postgresql-18 postgresql-18-pgvector fd-find tree zip xz-utils \
      python3-yaml python3-pil xxd shellcheck imagemagick \
      build-essential pkg-config libssl-dev python3-pip python3-dev golang-go make gnupg openssh-client \
      bubblewrap=0.13.1-1 libnss-wrapper=1.1.16-5+b2 tmux=3.8-1 ttyd=1.7.7-8 \
 && for p in libssl3t64 openssl openssl-provider-legacy; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 3.6.5-2 || { echo "openssl: $p is ${v:-not installed}, need >= 3.6.5-2" >&2; exit 1; }; \
    done \
 && for p in libkrb5-3 libgssapi-krb5-2 libkrb5support0 libk5crypto3; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 1.22.3-1 || { echo "krb5: $p is ${v:-not installed}, need >= 1.22.3-1" >&2; exit 1; }; \
    done \
 && fv="$(dpkg-query -W -f='${Version}' ffmpeg)" && { dpkg --compare-versions "${fv:-0}" ge 7:9.1 || { echo "ffmpeg: ${fv:-not installed}, need >= 7:9.1" >&2; exit 1; }; } \
 && bwrap --version | grep -q 0.13.1 && tmux -V | grep -q 3.8 && ttyd --version | grep -q 1.7.7 && /usr/lib/postgresql/18/bin/postgres --version | grep -q ' 18\.' && test -f /usr/share/postgresql/18/extension/vector.control \
 && pv="$(dpkg-query -W -f='${Version}' postgresql-18-pgvector)" && { dpkg --compare-versions "$pv" ge 0.8.7-1 || { echo "pgvector: $pv, need >= 0.8.7-1" >&2; exit 1; }; } \
 && rm -rf /var/lib/apt/lists/*
ENV PATH=/usr/lib/postgresql/18/bin:$PATH
COPY --from=node /usr/local /usr/local
# Bun 1.4.5: the one package manager, and the runtime of the in-box runner.
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx && bunx --version | grep -qx 1.4.5
# Chrome for Testing, checksummed: ui-review's and the runner's screenshot evidence.
RUN case "$(dpkg --print-architecture)" in \
      amd64) cft=linux64 sum=6cd5523dce2a8fe69e1578f36602afcee2ddda3d89ca8030abe25d60929353f7 ;; \
      arm64) cft=linux-arm64 sum=18368baabebfa6cef247752a0c2778f431ed03c3940f64befea8b8fe2cee6d10 ;; \
    esac \
 && curl -fsSLo /tmp/chrome.zip "https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/$cft/chrome-$cft.zip" \
 && echo "$sum  /tmp/chrome.zip" | sha256sum -c - \
 && unzip -q /tmp/chrome.zip -d /tmp && mv "/tmp/chrome-$cft" /opt/chrome && rm /tmp/chrome.zip \
 && chmod -R a+rX /opt/chrome && /opt/chrome/chrome --version
ENV AGENT_BROWSER_EXECUTABLE_PATH=/opt/chrome/chrome
RUN echo 'export AGENT_BROWSER_EXECUTABLE_PATH=/opt/chrome/chrome' > /etc/profile.d/agent-browser.sh
# uv 0.13.8 (checksummed) for Python tools and venvs a session installs under its own HOME.
RUN case "$(dpkg --print-architecture)" in \
      amd64) triple=x86_64-unknown-linux-gnu sum=5acfd9177cfecf0bf87578f059728215ccc884388988f55f7a65041b57387d91 ;; \
      arm64) triple=aarch64-unknown-linux-gnu sum=74f2f5c6024d397481db228db8fc25eed420db192243f88438c118e7e013e585 ;; \
    esac \
 && curl -fsSLo /tmp/uv.tgz "https://github.com/astral-sh/uv/releases/download/0.13.8/uv-$triple.tar.gz" \
 && echo "$sum  /tmp/uv.tgz" | sha256sum -c - \
 && tar -xzf /tmp/uv.tgz -C /usr/local/bin --strip-components=1 && rm /tmp/uv.tgz \
 && chmod 755 /usr/local/bin/uv /usr/local/bin/uvx && uv --version | grep -q '^uv 0\.13\.8'
# Mailpit v1.34.0 (MIT, licence beside it): the local mail server `ui-review login signup` reads a confirmation mail from.
RUN case "$(dpkg --print-architecture)" in \
      amd64) sum=af236b42f171b1c74f0ac5ff444f44d36f2f2ecc0134f5a2f1d4e307e56a0d2c ;; \
      arm64) sum=179f3fe9642edb3a123edc613003e45641869c5b2728c2076c7bef1c3e09dd01 ;; \
    esac \
 && curl -fsSLo /tmp/mailpit.tgz "https://github.com/axllent/mailpit/releases/download/v1.34.0/mailpit-linux-$(dpkg --print-architecture).tar.gz" \
 && echo "$sum  /tmp/mailpit.tgz" | sha256sum -c - \
 && mkdir -p /usr/share/licenses/mailpit && tar -xzf /tmp/mailpit.tgz -C /tmp mailpit LICENSE \
 && mv /tmp/mailpit /usr/local/bin/mailpit && mv /tmp/LICENSE /usr/share/licenses/mailpit/LICENSE && rm /tmp/mailpit.tgz \
 && chmod 755 /usr/local/bin/mailpit && mailpit version | grep -q 'v1\.34\.0'
# gh 2.105.0 (the checksummed release .deb), for reading: bin/gh (/usr/local/bin/gh) hands it a read token per call (/usr/local/bin/gh comes before /usr/bin/gh on every PATH). No login, config or token is stored.
RUN case "$(dpkg --print-architecture)" in \
      amd64) sum=1dac939af3e84fb3861927c984b357531341be9403b889e4aa86e8822145a09d ;; \
      arm64) sum=d17e9b089ce0356679c9fa1898f3a7d38dccf943d529acaa94c24e8a4584e0ae ;; \
    esac \
 && curl -fsSLo /tmp/gh.deb "https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_$(dpkg --print-architecture).deb" \
 && echo "$sum  /tmp/gh.deb" | sha256sum -c - \
 && apt-get update && apt-get install -y --no-install-recommends /tmp/gh.deb && rm -f /tmp/gh.deb && rm -rf /var/lib/apt/lists/* \
 && /usr/bin/gh --version | grep -q 2.105.0
# rustup-init 1.29.3 (checksummed) installs the pinned toolchain into /opt/rust; CARGO_HOME stays under the user's HOME.
ENV RUSTUP_HOME=/opt/rust/rustup
RUN case "$(dpkg --print-architecture)" in \
      amd64) triple=x86_64-unknown-linux-gnu sum=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;; \
      arm64) triple=aarch64-unknown-linux-gnu sum=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282 ;; \
    esac \
 && curl -fsSLo /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/1.29.3/$triple/rustup-init" \
 && echo "$sum  /tmp/rustup-init" | sha256sum -c - \
 && chmod +x /tmp/rustup-init && CARGO_HOME=/opt/rust/cargo /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain 1.91.0 && rm /tmp/rustup-init \
 && chmod -R a+rX /opt/rust && /opt/rust/cargo/bin/rustc --version
ENV PATH=/opt/rust/cargo/bin:$PATH
COPY --from=syft /syft /usr/local/bin/syft
COPY --from=grype /grype /usr/local/bin/grype
# gitleaks 8.30.1, built with the image's Go from the module with its vulnerable dependencies lifted (core/image/gitleaks/go.mod); a check run's secret scan. Non-zero on a finding, zero on a clean tree.
COPY core/image/gitleaks/go.mod core/image/gitleaks/go.sum /opt/gitleaks/
RUN cd /opt/gitleaks \
 && GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPATH=/opt/gitleaks/cache GOCACHE=/opt/gitleaks/cache/build go mod download all \
 && GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPATH=/opt/gitleaks/cache GOCACHE=/opt/gitleaks/cache/build go build -trimpath \
      -ldflags "-s -w -X=github.com/zricethezav/gitleaks/v8/version.Version=8.30.1" -o /usr/local/bin/gitleaks github.com/zricethezav/gitleaks/v8 \
 && chmod -R u+w /opt/gitleaks/cache && rm -rf /opt/gitleaks/cache && chmod 0755 /usr/local/bin/gitleaks \
 && gitleaks version | grep -qx 8.30.1 \
 && mkdir -p /tmp/gl/leak /tmp/gl/clean && printf 'aws_access_key_id = AKIA3%s\n' EXAMPLE7K2Q4WNZ > /tmp/gl/leak/credentials && printf 'a note, no secrets\n' > /tmp/gl/clean/notes.txt \
 && ! gitleaks dir /tmp/gl/leak --no-banner --redact --exit-code 1 >/dev/null 2>&1 && gitleaks dir /tmp/gl/clean --no-banner --redact --exit-code 1 && rm -rf /tmp/gl
# Review skills and Claude Code plugins at pinned commits (published on or before 2026-11-14). Nothing loads by default: a review
# run links only what it selects into its own throwaway home.
RUN set -eu; mkdir -p /opt/review/skills /opt/review/plugins; \
    pin() { d=$1; repo=$2; sha=$3; git init -q "$d" && git -C "$d" fetch -q --depth 1 "https://github.com/$repo" "$sha" && git -C "$d" checkout -q FETCH_HEAD && rm -rf "$d/.git"; }; \
    skills() { pin "/opt/review/skills/$(echo "$1" | sed 's#/#__#')" "$1" "$2"; }; \
    skills cloudflare/security-audit-skill c1c8a8c1471069fb0e188eeaff69b8e8db6564a8; \
    skills trailofbits/skills 149d7b21f4067765b82e67029730b42d228ef4b4; \
    skills mattpocock/skills 5863806dd4e15c63174bee4e7515a4256792ecfa; \
    skills supabase/agent-skills c9be0e931b7930f7d02126d04774d904c381e7d7; \
    skills vercel-labs/agent-skills 53b6e3ddf96b3fa83af97b1783ed805b582ad3a7; \
    skills getsentry/skills a582c51ee29d0f35e6ac321340796f77d43da733; \
    skills callstackincubator/agent-skills 59e9d17446a248b21d86f078fcd0bd2d36db1ca4; \
    skills dotnet/skills 2877c712edc20643b72f64e2983b168e6661d607; \
    skills pashov/skills eacfc09b365d2697b83355909d0300607e596ffc; \
    pin /tmp/cpo anthropics/claude-plugins-official b5b01ac4f889fec0c4c6bb89f27ca7c8574473f6; \
    for p in pr-review-toolkit code-modernization security-guidance; do cp -r "/tmp/cpo/plugins/$p" "/opt/review/plugins/$p"; done; rm -rf /tmp/cpo; \
    for p in audit-context-building insecure-defaults sharp-edges fp-check differential-review variant-analysis; do cp -r "/opt/review/skills/trailofbits__skills/plugins/$p" "/opt/review/plugins/$p"; done; \
    pin /opt/review/plugins/compound-engineering EveryInc/compound-engineering-plugin ee46dde75a40e297bd8eac4055a410a771d3ac1d; \
    chmod -R a+rX /opt/review; \
    test -f /opt/review/plugins/pr-review-toolkit/.claude-plugin/plugin.json && test -f /opt/review/plugins/compound-engineering/.claude-plugin/plugin.json
# ---- Global npm installs (in /usr/local, readable by all) ----
RUN npm i -g --allow-scripts=agent-browser agent-browser@0.41.2 && npm cache clean --force
# pnpm 12.25.0 (its vendored tar is 8.0.2) and typescript 7.1.0-beta (its tsc embeds go1.27.2): the assertions fail the build on anything else.
RUN npm i -g --allow-scripts=pnpm pnpm@12.25.0 typescript@7.1.0-beta \
 && pnpm --version | grep -qx 12.25.0 && jq -r .version "$(npm root -g)/pnpm/dist/node_modules/tar/package.json" | grep -qx 8.0.2 \
 && tsc --version | grep -qx 'Version 7.1.0-beta' && npm cache clean --force
# Codex 0.166.0: `codex app-server` is an experimental protocol that changes between releases; a bump regenerates its schema
# (`codex app-server generate-json-schema`) and checks core/image/runner/harness-codex.ts against it. `apply_patch` is the same
# binary by arg0: Codex takes `apply_patch <<EOF` as its patch tool only when it is the whole command.
RUN npm i -g @openai/codex@0.166.0 && npm cache clean --force \
 && ln -s "$(find "$(npm root -g)/@openai/codex" -path '*/vendor/*/bin/codex' -type f | head -n1)" /usr/local/bin/apply_patch \
 && cd /tmp && printf 'a\n' > p.txt && printf '*** Begin Patch\n*** Update File: p.txt\n@@\n-a\n+b\n*** End Patch\n' | apply_patch >/dev/null && grep -qx b p.txt && rm p.txt
# deepsec 2.3.16 (2026-11-19, the `latest` tag; the code review module's deepsec engine, core/modules/code-review/recipe/deepsec.ts): npm's tarball, install scripts off. It pins pi-coding-agent 1.5.0, which pins
# cross-spawn 7.0.6 (critical GHSA-ghv9-86vm-4v8m, highs GHSA-m6qr-m48x-3xhh/GHSA-w3gc-668g-rf8f) and minimatch 11.0.3 (high
# GHSA-cf2h-pxjq-68xw), so checked-in lockfiles replace those copies: deepsec-deps/ (cross-spawn 7.1.1, minimatch 11.0.9
# with its locked brace-expansion 5.1.0 and dependencies), copied over the installed ones and asserted. It also brings two nested zod copies below the fix for GHSA-mrhx-c7xc-m3w5:
# @vercel/sandbox 1.10.2 pins zod 3.24.4 and @vercel/cli-config 0.3.1 pins 4.1.11, and deepsec accepts no @vercel/sandbox that
# pins a fixed zod. zod 4.6.7 replaces both copies from a checked-in lockfile (deepsec-zod/); each copy is replaced and asserted.
# deepsec's own node_modules/tar stays 7.5.24: no deepsec release postdates tar 8.0.2 and its cli.mjs inlines tar (no installed
# JS requires the package), so the installed copy is unreferenced but still recorded.
COPY core/image/deepsec-zod /opt/deepsec-zod
COPY core/image/deepsec-deps /opt/deepsec-deps
RUN npm i -g --ignore-scripts deepsec@2.3.16 && npm cache clean --force \
    && (cd /opt/deepsec-zod && bun install --frozen-lockfile --ignore-scripts) \
    && for p in @vercel/sandbox @vercel/cli-config; do \
         d="$(npm root -g)/deepsec/node_modules/$p/node_modules" && rm -rf "$d/zod" && cp -a /opt/deepsec-zod/node_modules/zod "$d/zod" \
           && node -p "JSON.parse(require('fs').readFileSync('$d/zod/package.json','utf8')).version" | grep -qx 4.6.7 \
           || { echo "zod: $p is not 4.6.7" >&2; exit 1; }; \
       done \
    && (cd /opt/deepsec-deps && bun install --frozen-lockfile --ignore-scripts) \
    && R="$(npm root -g)/deepsec/node_modules" && M="$R/@earendil-works/pi-coding-agent/node_modules/minimatch" \
    && rm -rf "$R/cross-spawn" && cp -a /opt/deepsec-deps/node_modules/cross-spawn "$R/cross-spawn" \
    && rm -rf "$M" && cp -a /opt/deepsec-deps/node_modules/minimatch "$M" \
    && for d in brace-expansion balanced-match @isaacs/nonrecursive-glob-match; do \
         mkdir -p "$M/node_modules/$(dirname "$d")" && cp -a "/opt/deepsec-deps/node_modules/$d" "$M/node_modules/$d"; \
       done \
    && jq -r .version "$R/cross-spawn/package.json" | grep -qx 7.1.1 \
    && jq -r .version "$M/package.json" | grep -qx 11.0.9 \
    && jq -r .version "$M/node_modules/brace-expansion/package.json" | grep -qx 5.1.0 \
    && jq -r .version "$M/node_modules/balanced-match/package.json" | grep -qx 4.0.4 \
    && jq -r .version "$M/node_modules/@isaacs/nonrecursive-glob-match/package.json" | grep -qx 1.1.0 \
    && jq -r .version "$R/tar/package.json" | grep -qx 7.5.24 \
    && rm -rf /opt/deepsec-zod/node_modules /opt/deepsec-deps/node_modules && deepsec --version
# Claude Code 2.1.330 (published 2026-11-20, dependencies as of 2026-11-21): the Claude harness and the claude box, where it runs
# signed in with the owner's plan. The claude box needs no entry of its own: the launcher runs `claude` from this image.
ENV DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
RUN npm i -g --before=2026-11-21 @anthropic-ai/claude-code@2.1.330 && npm cache clean --force \
 && (cd "$(npm root -g)/@anthropic-ai/claude-code" && node install.cjs) && claude --version | grep -q '^2\.1\.330 '
# The flags that keep an @path's file out of a model call still work on this version (claude-check.ts).
COPY core/image/claude-check.ts /tmp/claude-check.ts
RUN bun /tmp/claude-check.ts && rm /tmp/claude-check.ts
# Login shells (Codex runs `bash -lc`) reset PATH: put the box's own folders back.
RUN { echo 'case ":$PATH:" in *:/opt/aidenhq/bin:*) ;; *) PATH="/opt/aidenhq/bin:/opt/rust/cargo/bin:/usr/lib/postgresql/18/bin:$PATH" ;; esac'; \
      echo 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin:$HOME/go/bin" ;; esac'; } > /etc/profile.d/aidenhq-path.sh
RUN mkdir -p /opt/aidenhq/bin && for c in chromium google-chrome; do printf '#!/bin/sh\nexec /opt/chrome/chrome --headless=new --disable-dev-shm-usage --disable-gpu "$@"\n' > /opt/aidenhq/bin/$c && chmod 755 /opt/aidenhq/bin/$c; done \
 && printf '#!/bin/sh\nexec node /opt/aidenhq/ui-review/main.ts "$@"\n' > /usr/local/bin/ui-review && chmod 755 /usr/local/bin/ui-review
# Writable by any uid, and inherited by a fresh named volume: the box runs as the launcher's uid.
# The shared package cache's mount point (launcher kinds.ts PKG_CACHE_VOLUME), the same.
RUN mkdir -p /workspace /aidenhq-cache && chmod 1777 /workspace /aidenhq-cache
WORKDIR /workspace
# ---- Lockfile installs (only each manifest, lockfile and bunfig, so a source change re-runs none) ----
# ui-review: the UI review engine (core/image/ui-review; its job tools are the design module's box ops).
COPY core/image/ui-review/package.json core/image/ui-review/bun.lock core/image/ui-review/bunfig.toml /opt/aidenhq/ui-review/
RUN cd /opt/aidenhq/ui-review && bun install --frozen-lockfile --ignore-scripts && bun pm cache rm
# The app starter's dependencies (core/modules/apps-platform/starter, shadcn/ui on Vite + React), so a mockup or a review's
# `cp -r /opt/aidenhq/app-starter ...` carries node_modules and builds at once. Its Playwright Test drives the image's pinned Chrome.
COPY core/modules/apps-platform/starter/package.json core/modules/apps-platform/starter/bun.lock core/modules/apps-platform/starter/bunfig.toml /opt/aidenhq/app-starter/
RUN cd /opt/aidenhq/app-starter && bun install --frozen-lockfile --ignore-scripts && bun pm cache rm
# The runner's one dependency, zod: /opt/aidenhq mirrors core/ (image/runner, launcher/protocol.ts), so the runner's imports resolve unchanged.
COPY core/image/runtime/package.json core/image/runtime/bun.lock core/image/runtime/bunfig.toml /opt/aidenhq/
RUN cd /opt/aidenhq && bun install --frozen-lockfile --ignore-scripts && bun pm cache rm
# ---- The files that change often ----
COPY core/image/ui-review /opt/aidenhq/ui-review
# The design system as the review reference, and the app starter's sources to scaffold apps and mockups from and to serve /catalog.
COPY core/modules/apps-platform/design-system /opt/aidenhq/design-system
COPY core/modules/apps-platform/starter /opt/aidenhq/app-starter
COPY --chmod=755 core/image/bin/sleep core/image/bin/aidenhq-browse /opt/aidenhq/bin/
COPY --chmod=755 core/image/bin/gh /usr/local/bin/gh
# An agent run publishes a branch with it (bin/aidenhq: the bundle to the kernel, then its code.publish).
COPY --chmod=755 core/image/bin/aidenhq /usr/local/bin/aidenhq
# An Engineer's review of its own change before it publishes: the code-review check's engine and brief, run as
# `node /opt/aidenhq/code-review/self-review.ts <base-branch> <branch>` (skill publish); `aidenhq publish` takes only a head it reviewed.
COPY core/modules/code-review/recipe /opt/aidenhq/code-review
# On the image's own PATH: a check's entrypoint resolves there, not through a login shell.
COPY --chmod=755 core/image/bin/aidenhq-sbom /usr/local/bin/aidenhq-sbom
# The product's supply-chain checks (the template's whole folder, as legacy mounted it into a check box), run by a local change's check (codehost-local `checks/tests.sh`) from copies the change can't edit. The rest of the template (the workflow) reaches an Engineer as files of the product repo it reads.
COPY core/modules/ci/template/.github/supply-chain /opt/aidenhq/supply-chain
COPY core/launcher/protocol.ts /opt/aidenhq/launcher/protocol.ts
COPY core/image/runner /opt/aidenhq/image/runner
COPY core/image/preamble.md /opt/aidenhq/image/preamble.md
COPY --chmod=755 core/image/hooks /opt/aidenhq/hooks
RUN printf '#!/bin/sh\nexec bun /opt/aidenhq/image/runner/main.ts "$@"\n' > /usr/local/bin/aidenhq-session && chmod 755 /usr/local/bin/aidenhq-session
# Installs a session makes itself land under its own HOME, with no root; package managers take only versions 7+ days old.
# npm, pnpm and bun read their config from HOME (the session's own), so the image keeps them in /etc/aidenhq/home and the launcher's
# box copies each missing one into HOME; uv and pip read theirs from /etc.
COPY core/image/gitconfig /etc/gitconfig
COPY core/image/uv.toml /etc/uv/uv.toml
COPY core/image/pip.conf /etc/pip.conf
COPY core/image/home/npmrc /etc/aidenhq/home/.npmrc
COPY core/image/home/bunfig.toml /etc/aidenhq/home/.bunfig.toml
COPY core/image/home/pnpm-config.yaml /etc/aidenhq/home/.config/pnpm/config.yaml
COPY core/image/home/pnpm-rc /etc/aidenhq/home/.config/pnpm/rc
RUN chmod -R a+rX /etc/aidenhq /etc/uv /etc/pip.conf /opt/aidenhq
# The checks, writing nothing: the tools exist and Chrome launches.
RUN export PATH="/opt/aidenhq/bin:$PATH" && for c in git jq yq rg fdfind psql sqlite3 curl ffmpeg convert shellcheck xxd node bun pnpm python3 uv go cargo make tmux ttyd gitleaks syft grype aidenhq-sbom codex claude deepsec gh agent-browser chromium ui-review initdb aidenhq-session; do \
      command -v "$c" >/dev/null || { echo "$c isn't installed" >&2; exit 1; }; \
    done \
 && node -e 'require("/opt/aidenhq/ui-review/node_modules/playwright-core").chromium.launch({ executablePath: process.env.AGENT_BROWSER_EXECUTABLE_PATH }).then((b) => b.close())' \
 && ui-review --help >/dev/null \
 && test -f /opt/aidenhq/design-system/guidelines.md && test -f /opt/aidenhq/app-starter/README.md && test -d /opt/aidenhq/app-starter/node_modules
RUN rm -rf /tmp/* /root/.cache
# The launcher passes no command: the runner is the default.
CMD ["aidenhq-session"]
