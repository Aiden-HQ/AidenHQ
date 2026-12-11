# The computer image: every sandbox runs it (sessions, checks, builds, the claude box). Built from the repository root by
# `bun run image` (core/image/build.ts); runs under gVisor or runc, one container per run, as the launcher's uid. No login, key or
# token is ever baked in or mounted: the box's one credential is its sandbox token. Repos arrive as kernel bundles; `gh` reads with a per-call, repo-narrowed read token the kernel hands only its own child process (bin/gh).
# Layer order: slow, stable layers first; the runner and configs last.
# Pins: every FROM by digest; every download checksummed. Debian packages take the distro's security upgrade at build time.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node
RUN npm install -g npm@12.2.3 && npm --version | grep -qx 12.2.3
# syft and grype at the pins legacy's SBOM timer and scanner used: a check run's inventory (bin/aidenhq-sbom) and its CVE match.
FROM anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a AS syft
FROM anchore/grype:v0.122.1@sha256:661583704a253c0448ed63998b5ea2cd9d5a76ee71eedc4aed439b8ce3e93a1c AS grype

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
LABEL aidenhq.keep=true
# The distro's security upgrade, at build time (no per-package pins or floors); SECURITY_REFRESH is the one value a rebuild changes to re-run it.
ARG SECURITY_REFRESH=unset
RUN apt-get update --error-on=any && apt-get upgrade -y --with-new-pkgs && rm -rf /var/lib/apt/lists
# Every system package in one layer.
# Postgres 18 server binaries (spike S2, assumed) let a repo's computer.yaml start its own database; pgvector for the same major,
# because the product's own migrations create the `vector` extension (a box that must build it by hand is minutes lost per run). bubblewrap (the module host's
# sandbox) and libnss-wrapper (a name for the launcher's uid, which has no passwd entry) come with tmux and ttyd.
RUN apt-get update --error-on=any && apt-get install -y --no-install-recommends \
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
      bubblewrap libnss-wrapper tmux ttyd \
 && bwrap --version && tmux -V && ttyd --version && /usr/lib/postgresql/18/bin/postgres --version | grep -q ' 18\.' && test -f /usr/share/postgresql/18/extension/vector.control \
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
# uv 0.13.13 (checksummed) for Python tools and venvs a session installs under its own HOME.
RUN case "$(dpkg --print-architecture)" in \
      amd64) triple=x86_64-unknown-linux-gnu sum=f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9 ;; \
      arm64) triple=aarch64-unknown-linux-gnu sum=0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e ;; \
    esac \
 && curl -fsSLo /tmp/uv.tgz "https://github.com/astral-sh/uv/releases/download/0.13.13/uv-$triple.tar.gz" \
 && echo "$sum  /tmp/uv.tgz" | sha256sum -c - \
 && tar -xzf /tmp/uv.tgz -C /usr/local/bin --strip-components=1 && rm /tmp/uv.tgz \
 && chmod 755 /usr/local/bin/uv /usr/local/bin/uvx && uv --version | grep -q '^uv 0\.13\.13'
# Mailpit v1.34.1 (MIT, licence beside it): the local mail server `ui-review login signup` reads a confirmation mail from.
RUN case "$(dpkg --print-architecture)" in \
      amd64) sum=018fb5d931f8d3725ea46839622fcb89ab2440a104186c7f410a74ada04895cc ;; \
      arm64) sum=0561a0dd94fa42836854c10eaadce02d176e8ff0cbfb556243d92ccc5dbf473b ;; \
    esac \
 && curl -fsSLo /tmp/mailpit.tgz "https://github.com/axllent/mailpit/releases/download/v1.34.1/mailpit-linux-$(dpkg --print-architecture).tar.gz" \
 && echo "$sum  /tmp/mailpit.tgz" | sha256sum -c - \
 && mkdir -p /usr/share/licenses/mailpit && tar -xzf /tmp/mailpit.tgz -C /tmp mailpit LICENSE \
 && mv /tmp/mailpit /usr/local/bin/mailpit && mv /tmp/LICENSE /usr/share/licenses/mailpit/LICENSE && rm /tmp/mailpit.tgz \
 && chmod 755 /usr/local/bin/mailpit && mailpit version | grep -q 'v1\.34\.1'
# gh 2.106.1 (the checksummed release .deb), for reading: bin/gh (/usr/local/bin/gh) hands it a read token per call (/usr/local/bin/gh comes before /usr/bin/gh on every PATH). No login, config or token is stored.
RUN case "$(dpkg --print-architecture)" in \
      amd64) sum=a59bff59fb9652db1047e4574d0cdfb8be907fbc46921edea60555b3a43abcf8 ;; \
      arm64) sum=082b4873a77da76115128a6e5ee1682bfdf18514068ab9023fd45cd1452e839a ;; \
    esac \
 && curl -fsSLo /tmp/gh.deb "https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_linux_$(dpkg --print-architecture).deb" \
 && echo "$sum  /tmp/gh.deb" | sha256sum -c - \
 && apt-get update --error-on=any && apt-get install -y --no-install-recommends /tmp/gh.deb && rm -f /tmp/gh.deb && rm -rf /var/lib/apt/lists/* \
 && /usr/bin/gh --version | grep -q 2.106.1
# rustup-init 1.29.3 (checksummed) installs the toolchain into /opt/rust, always the latest stable minus one (1.99.0 while 1.100 is stable: a crate's newest MSRV is rarely the newest release); CARGO_HOME stays under the user's HOME.
ENV RUSTUP_HOME=/opt/rust/rustup
RUN case "$(dpkg --print-architecture)" in \
      amd64) triple=x86_64-unknown-linux-gnu sum=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;; \
      arm64) triple=aarch64-unknown-linux-gnu sum=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282 ;; \
    esac \
 && curl -fsSLo /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/1.29.3/$triple/rustup-init" \
 && echo "$sum  /tmp/rustup-init" | sha256sum -c - \
 && chmod +x /tmp/rustup-init && CARGO_HOME=/opt/rust/cargo /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain 1.99.0 && rm /tmp/rustup-init \
 && chmod -R a+rX /opt/rust && /opt/rust/cargo/bin/rustc --version | grep -q '^rustc 1\.99\.0 '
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
RUN npm i -g --allow-scripts=agent-browser agent-browser@0.45.0 && npm cache clean --force
# pnpm 12.27.0 (its vendored tar is 8.1.0) and typescript 7.1.0-beta (its tsc embeds go1.27.2): the assertions fail the build on anything else.
RUN npm i -g --allow-scripts=pnpm pnpm@12.27.0 typescript@7.1.0-beta \
 && pnpm --version | grep -qx 12.27.0 && jq -r .version "$(npm root -g)/pnpm/dist/node_modules/tar/package.json" | grep -qx 8.1.0 \
 && tsc --version | grep -qx 'Version 7.1.0-beta' && npm cache clean --force
# Codex 0.174.0: `codex app-server` is an experimental protocol that changes between releases; a bump regenerates its schema
# (`codex app-server generate-json-schema`) and checks core/image/runner/harness-codex.ts against it. `apply_patch` is the same
# binary by arg0: Codex takes `apply_patch <<EOF` as its patch tool only when it is the whole command.
RUN npm i -g @openai/codex@0.174.0 && npm cache clean --force \
 && ln -s "$(find "$(npm root -g)/@openai/codex" -path '*/vendor/*/bin/codex' -type f | head -n1)" /usr/local/bin/apply_patch \
 && cd /tmp && printf 'a\n' > p.txt && printf '*** Begin Patch\n*** Update File: p.txt\n@@\n-a\n+b\n*** End Patch\n' | apply_patch >/dev/null && grep -qx b p.txt && rm p.txt
# The OpenRouter default alias's metadata, so Codex does not fall back for it; the same binary parses it at build time.
COPY core/image/codex-model-catalog.json /opt/aidenhq/codex-model-catalog.json
RUN codex debug models -c 'model_catalog_json="/opt/aidenhq/codex-model-catalog.json"' >/tmp/catalog.json \
 && jq -e --arg slug '~deepseek/deepseek-flash-latest' '.models[] | select(.slug == $slug)' /tmp/catalog.json >/dev/null
# Claude Code 2.1.337 (published 2026-12-04, dependencies as of 2026-12-05): the Claude harness and the claude box, where it runs
# signed in with the owner's plan. The claude box needs no entry of its own: the launcher runs `claude` from this image.
ENV DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
RUN npm i -g --before=2026-12-05 @anthropic-ai/claude-code@2.1.337 && npm cache clean --force \
 && (cd "$(npm root -g)/@anthropic-ai/claude-code" && node install.cjs) && claude --version | grep -q '^2\.1\.337 '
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
# deepsec (the code review module's deepsec engine, core/modules/code-review/recipe/deepsec.ts), installed from .deepsec's lockfile: its overrides
# hold the fixed cross-spawn, minimatch, tar and the two nested zod copies, so the installed tree is the one CI scans. The version is
# .deepsec/package.json's; install scripts stay off.
COPY .deepsec/package.json .deepsec/bun.lock .deepsec/bunfig.toml /opt/aidenhq/deepsec/
RUN cd /opt/aidenhq/deepsec && bun install --frozen-lockfile --ignore-scripts --production && bun pm cache rm \
 && ln -s /opt/aidenhq/deepsec/node_modules/.bin/deepsec /usr/local/bin/deepsec && deepsec --version
# ---- The files that change often ----
COPY core/image/ui-review /opt/aidenhq/ui-review
# The design system as the review reference, and the app starter's sources to scaffold apps and mockups from and to serve /catalog.
COPY core/modules/apps-platform/design-system /opt/aidenhq/design-system
COPY core/modules/apps-platform/starter /opt/aidenhq/app-starter
COPY --chmod=755 core/image/bin/sleep core/image/bin/aidenhq-browse /opt/aidenhq/bin/
COPY --chmod=755 core/image/bin/gh /usr/local/bin/gh
# The one repository-address parser (core/sdk/src/repo-name.ts, no imports): `aidenhq` runs it on the repository a person or agent typed.
COPY core/sdk/src/repo-name.ts /opt/aidenhq/repo-name.ts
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
