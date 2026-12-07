# The one agent computer image: every box runs it (crew, Engineer and check jobs, the standing session box, the claude box) and
# apps-mcp renders views in it. Runs under gVisor, one container per run, started by the host launcher
# (services/computer/launcher.ts). No logins, keys or tokens are ever baked in or mounted. A box's type is runtime config (the
# job's profile, env and command), never another image.
# Layer order: slow, stable layers first (system packages, toolchains, pinned downloads, lockfile installs); the files that change
# often (ui-review's sources, the starter, the design system, the code review recipe, the wrappers and configs) come last, so a
# change to one re-runs and ships only the layers below it.
# Usable by any uid: a job's box runs as the launcher's uid, not root, so every toolchain lives outside /root and each tool's
# caches go under the job's writable HOME.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
# npm 12.2.3: the npm bundled with Node 24.22.3 carries undici/brace-expansion with published advisories. 12.2.3 is the
# newest npm (2026-11-18, the `latest` tag) and still ships node_modules/tar 7.5.22: no npm release bundles tar 8.x (swapping
# it makes `npm pack`/`npm install` fail with `source.once is not a function`), so npm's own tar stays, tracked by WOR-19766.
# 12 runs a dependency's install scripts only when allowed (`--allow-scripts`); the box's npmrc (below) allows all so a repo's `npm ci`
# builds its native deps as it did under 11.21.2, and each global install below that needs one names it.
RUN npm install -g npm@12.2.3
# The version, and that 12.2.3 still bundles tar 7.5.22 (left in place: WOR-19766).
RUN npm --version | grep -qx 12.2.3 \
    && node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version' "$(npm root -g)/npm/node_modules/tar/package.json" | grep -qx 7.5.22

FROM debian:sid-slim@sha256:221cb1673dc474811ff69c5d40750ad1c7043b45df553072709a58328b6a156e
# Image prunes skip the keep label: pruning this image leaves every job "Queued" until an apply rebuilds it
# (ops/prune-computer-images.sh removes the superseded ones).
LABEL aidenhq.keep=true
# glibc >= 2.43-8 (CVE-2026-84243) is a floor, not an exact pin: if sid drops the exact version, upgrade instead; the check still fails below it.
# apt-source: debian sid
RUN apt-get update && { apt-get install -y --no-install-recommends libc6=2.43-8 libc-bin=2.43-8 \
      || apt-get upgrade -y libc6 libc-bin; } \
 && for p in libc6 libc-bin libc-gconv-modules-extra; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 2.43-8 \
        || { echo "glibc: $p is ${v:-not installed}, need >= 2.43-8" >&2; exit 1; }; \
    done \
 && rm -rf /var/lib/apt/lists/*
# Every system package, in one layer. Floors the build checks rather than ship a stale mirror's copy (naming an installed package
# is what upgrades it): openssl 3.6.5-2 (ten high CVEs in 3.6.5-1), krb5 1.22.3-1 (seven high GSS-API/RPC CVEs) and ffmpeg 7:9.1.
# Chrome's runtime libraries and fonts; the common shell set a box can't install itself (no root): file, binutils and sqlite3
# were what Engineer jobs reached for most and didn't find (job logs, 2026-11-16); the build toolchains (C, Go, Python headers);
# tmux and ttyd for sessions, pinned exact: a moved-on sid fails the build loudly (bump both).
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
      yq postgresql-client fd-find tree zip xz-utils \
      python3-yaml python3-pil xxd shellcheck imagemagick \
      build-essential pkg-config libssl-dev python3-pip python3-dev golang-go make gnupg openssh-client \
      tmux=3.8-1 ttyd=1.7.7-8 \
 && for p in libssl3t64 openssl openssl-provider-legacy; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 3.6.5-2 \
        || { echo "openssl: $p is ${v:-not installed}, need >= 3.6.5-2" >&2; exit 1; }; \
    done \
 && for p in libkrb5-3 libgssapi-krb5-2 libkrb5support0 libk5crypto3; do \
      v="$(dpkg-query -W -f='${Version}' "$p")" && dpkg --compare-versions "${v:-0}" ge 1.22.3-1 \
        || { echo "krb5: $p is ${v:-not installed}, need >= 1.22.3-1" >&2; exit 1; }; \
    done \
 && fv="$(dpkg-query -W -f='${Version}' ffmpeg)" \
 && { dpkg --compare-versions "${fv:-0}" ge 7:9.1 || { echo "ffmpeg: ${fv:-not installed}, need >= 7:9.1" >&2; exit 1; }; } \
 && tmux -V | grep -q 3.8 && ttyd --version | grep -q 1.7.7 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local /usr/local
# Bun 1.4.5, the one package manager (bun install, bun run, bunx): the image's own installs below and an agent's in its box.
COPY --from=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx && bunx --version | grep -qx 1.4.5
# Chrome for Testing (critical CVE fix), checksummed.
RUN case "$(dpkg --print-architecture)" in \
      amd64) cft=linux64 sum=6cd5523dce2a8fe69e1578f36602afcee2ddda3d89ca8030abe25d60929353f7 ;; \
      arm64) cft=linux-arm64 sum=18368baabebfa6cef247752a0c2778f431ed03c3940f64befea8b8fe2cee6d10 ;; \
    esac \
    && curl -fsSLo /tmp/chrome.zip "https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.107/$cft/chrome-$cft.zip" \
    && echo "$sum  /tmp/chrome.zip" | sha256sum -c - \
    && unzip -q /tmp/chrome.zip -d /tmp && mv "/tmp/chrome-$cft" /opt/chrome && rm /tmp/chrome.zip \
    && chmod -R a+rX /opt/chrome && /opt/chrome/chrome --version
ENV AGENT_BROWSER_EXECUTABLE_PATH=/opt/chrome/chrome
# Also for login shells: Codex runs `bash -lc` without the image env, and agent-browser would then download its own Chrome.
RUN echo 'export AGENT_BROWSER_EXECUTABLE_PATH=/opt/chrome/chrome' > /etc/profile.d/agent-browser.sh
# gh exactly as on the host: the real gh (/usr/bin/gh: 2.105.0, the checksummed release .deb ops/vm/setup.sh installs), and ahead
# of it on PATH (/opt/aidenhq/bin) the wrapper that hands it the job's one-hour, repo-narrowed App token per call, through git's
# credential helper, which the system gitconfig names for https github.com remotes.
RUN case "$(dpkg --print-architecture)" in \
      amd64) sum=1dac939af3e84fb3861927c984b357531341be9403b889e4aa86e8822145a09d ;; \
      arm64) sum=d17e9b089ce0356679c9fa1898f3a7d38dccf943d529acaa94c24e8a4584e0ae ;; \
    esac \
    && curl -fsSLo /tmp/gh.deb "https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_$(dpkg --print-architecture).deb" \
    && echo "$sum  /tmp/gh.deb" | sha256sum -c - \
    && apt-get install -y --no-install-recommends /tmp/gh.deb && rm -f /tmp/gh.deb && rm -rf /var/lib/apt/lists/* \
    && /usr/bin/gh --version | grep -q 2.105.0
# uv 0.13.8 (checksummed) for Python tools and venvs a job installs under its own HOME.
RUN case "$(dpkg --print-architecture)" in \
      amd64) triple=x86_64-unknown-linux-gnu sum=5acfd9177cfecf0bf87578f059728215ccc884388988f55f7a65041b57387d91 ;; \
      arm64) triple=aarch64-unknown-linux-gnu sum=74f2f5c6024d397481db228db8fc25eed420db192243f88438c118e7e013e585 ;; \
    esac \
    && curl -fsSLo /tmp/uv.tgz "https://github.com/astral-sh/uv/releases/download/0.13.8/uv-$triple.tar.gz" \
    && echo "$sum  /tmp/uv.tgz" | sha256sum -c - \
    && tar -xzf /tmp/uv.tgz -C /usr/local/bin --strip-components=1 && rm /tmp/uv.tgz \
    && chmod 755 /usr/local/bin/uv /usr/local/bin/uvx && uv --version | grep -q '^uv 0\.13\.8'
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
# rustup-init 1.29.3 (archived 2026-11-03; per-arch sha256 from the .sha256 files beside each binary), checksummed; it installs the
# pinned toolchain into /opt/rust (readable by all). At run time RUSTUP_HOME stays there; CARGO_HOME is unset, so cargo's registry
# and builds go under the user's own HOME.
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
# ---- Code review tools (modules/code-review/service/src/catalog.json: every `tool` option's binary; recipe/tools.ts runs them) ----
# Each is pinned (versions published on or before 2026-11-14, so 7+ days old) and checksummed (release downloads: sha256 per
# architecture from the GitHub release's own digests), or resolved as of that date (npm --before, uv --exclude-newer, the Go
# module proxy with its checksum database). Nothing is downloaded when a review runs, except the vulnerability database
# govulncheck reads (data, not code).
# gitleaks 8.30.1 (released 2026-03-21, the version the product's CI runs): a check job's secret scan (kernel/src/checkjobs.ts).
# Built from the module at that tag with the image's Go, not from its release binary: those are cut with go1.24.11 and carry
# brotli 1.1.2-pre (CVE-2026-111497, in CISA's KEV catalogue), x/crypto 0.35.0, x/text 0.22.0 and klauspost/compress 1.17.11,
# and there is no newer release. gitleaks/go.mod beside this file lifts those four (and the lower-severity rardecode, xz and
# x/sys) to their fixed versions. GOTOOLCHAIN=local and the module's `go 1.26.11` floor make a base whose Go is older fail the
# build instead of fetching another toolchain. The smoke test keeps the behaviour the check jobs rely on: non-zero on a finding,
# zero on a clean tree.
COPY gitleaks/go.mod gitleaks/go.sum /opt/gitleaks/
RUN cd /opt/gitleaks \
    && GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPATH=/opt/gitleaks/cache GOCACHE=/opt/gitleaks/cache/build go mod download all \
    && GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPATH=/opt/gitleaks/cache GOCACHE=/opt/gitleaks/cache/build go build -trimpath \
         -ldflags "-s -w -X=github.com/zricethezav/gitleaks/v8/version.Version=8.30.1" \
         -o /usr/local/bin/gitleaks github.com/zricethezav/gitleaks/v8 \
    && chmod -R u+w /opt/gitleaks/cache && rm -rf /opt/gitleaks/cache && chmod 0755 /usr/local/bin/gitleaks \
    && go version -m /usr/local/bin/gitleaks | grep -Eq '^\s+dep\s+github\.com/andybalholm/brotli\s+v1\.(2\.7|[3-9])' \
    && go version -m /usr/local/bin/gitleaks | grep -Eq '^\s+dep\s+github\.com/klauspost/compress\s+v1\.20\.[2-9]' \
    && go version -m /usr/local/bin/gitleaks | grep -Eq '^\s+dep\s+golang\.org/x/crypto\s+v0\.(5[6-9]|[6-9][0-9])' \
    && go version -m /usr/local/bin/gitleaks | grep -Eq '^\s+dep\s+golang\.org/x/text\s+v0\.(4[1-9]|[5-9][0-9])' \
    && gitleaks version | grep -qx 8.30.1 \
    && mkdir -p /tmp/gl-smoke/leak /tmp/gl-smoke/clean \
    && printf 'aws_access_key_id = AKIA3%s\n' EXAMPLE7K2Q4WNZ > /tmp/gl-smoke/leak/credentials \
    && printf 'a note, no secrets\n' > /tmp/gl-smoke/clean/notes.txt \
    && ! gitleaks dir /tmp/gl-smoke/leak --no-banner --redact --exit-code 1 >/dev/null 2>&1 \
    && gitleaks dir /tmp/gl-smoke/clean --no-banner --redact --exit-code 1 \
    && rm -rf /tmp/gl-smoke
# govulncheck v1.9.0 (2026-10-11), built with the image's Go from the module proxy (go.sum and the checksum database verify it).
RUN GOTOOLCHAIN=local CGO_ENABLED=0 GOBIN=/usr/local/bin GOPATH=/tmp/gopath GOCACHE=/tmp/gocache go install golang.org/x/vuln/cmd/govulncheck@v1.9.0 \
    && chmod -R u+w /tmp/gopath && rm -rf /tmp/gopath /tmp/gocache && govulncheck -version | grep -q v1.9.0
# scc 4.1.0 (2026-09-07; modules/code-review/service/src/catalog.json maint.scc): a review's complexity pass. Built from the module at
# that tag with the image's Go, not from its release binary: those are cut with go1.27.0 and carry x/net 0.56.0 (critical
# GO-2026-6612, highs GO-2026-6603/6610/6611/6617/6860), x/crypto 0.53.0 and x/text 0.39.0, and there is no newer release.
# scc/go.mod beside this file lifts them to x/net 0.62.0, x/crypto 0.58.0 and x/text 0.43.0 (the floors x/net 0.62.0
# requires), and its `go 1.27.4` floor with GOTOOLCHAIN=local makes a base whose Go is older fail the build instead of
# fetching another toolchain. The smoke test keeps the JSON shape the review's scc adapter reads.
COPY scc/go.mod scc/go.sum /opt/scc/
RUN cd /opt/scc \
    && GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPATH=/opt/scc/cache GOCACHE=/opt/scc/cache/build go mod download all \
    && GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPATH=/opt/scc/cache GOCACHE=/opt/scc/cache/build go build -trimpath \
         -ldflags "-s -w" -o /usr/local/bin/scc github.com/boyter/scc/v4 \
    && chmod -R u+w /opt/scc/cache && rm -rf /opt/scc/cache && chmod 0755 /usr/local/bin/scc \
    && go version /usr/local/bin/scc | grep -Eq 'go1\.(27\.([4-9]|[1-9][0-9])|[2-9][0-9]\.)' \
    && go version -m /usr/local/bin/scc | grep -Eq '^\s+dep\s+golang\.org/x/net\s+v0\.(6[2-9]|[7-9][0-9])' \
    && go version -m /usr/local/bin/scc | grep -Eq '^\s+dep\s+golang\.org/x/crypto\s+v0\.(5[6-9]|[6-9][0-9])' \
    && go version -m /usr/local/bin/scc | grep -Eq '^\s+dep\s+golang\.org/x/text\s+v0\.(4[1-9]|[5-9][0-9])' \
    && scc --version | grep -qx 'scc version 4.1.0' \
    && mkdir -p /tmp/scc-smoke && printf 'package main\n\nfunc main() {}\n' > /tmp/scc-smoke/main.go \
    && scc --by-file -f json --no-cocomo /tmp/scc-smoke | python3 -c 'import json, sys; d = json.load(sys.stdin); assert isinstance(d, list) and d and d[0]["Files"]' \
    && rm -rf /tmp/scc-smoke
# squawk 2.72.0: a release binary.
RUN case "$(dpkg --print-architecture)" in \
      amd64) a=a61661808119a82515565503111099b070c869f73698f61cb1785de5d0c8b11a file=squawk-linux-x64 ;; \
      arm64) a=bcb529c1344512de5ce70695d89e7b1ae58738f73c05187a5f56cbf079417cf2 file=squawk-linux-arm64 ;; \
    esac \
    && curl -fsSLo /usr/local/bin/squawk "https://github.com/sbdchd/squawk/releases/download/v2.72.0/$file" && echo "$a  /usr/local/bin/squawk" | sha256sum -c - \
    && chmod 0755 /usr/local/bin/squawk && squawk --version | grep -q 2.72.0
# uv builds the Python review tools' venv (the explicit --exclude-newer wins over /etc/uv/uv.toml, copied later).
RUN UV_CACHE_DIR=/tmp/uv-cache uv venv --python /usr/bin/python3 /opt/review-py \
    && UV_CACHE_DIR=/tmp/uv-cache uv pip install --python=/opt/review-py/bin/python --exclude-newer=2026-11-14T23:59:59Z vulture==2.16 ruff==0.17.5 \
    && ln -s /opt/review-py/bin/vulture /opt/review-py/bin/ruff /usr/local/bin/ \
    && rm -rf /tmp/uv-cache && chmod -R a+rX /opt/review-py \
    && vulture --version | grep -qx 'vulture 2.16' && ruff --version | grep -qx 'ruff 0.17.5'
# Code review options that run an upstream skill, plugin or scanner as shipped (modules/code-review, recipe/engines.ts
# `skill:<option>` and recipe/deepsec.ts). Everything here is pinned to a commit published on or before 2026-11-14; a bump moves
# the pin and the catalog's version together. Nothing is loaded by default: a review run links only the selected skill or plugin
# into its own throwaway home (resolveSkill).
#   /opt/review/skills/<owner>__<repo>/  the repo at its pin (skill folders inside)
#   /opt/review/plugins/<name>/          a Claude Code plugin folder at its pin
RUN set -eu; mkdir -p /opt/review/skills /opt/review/plugins; \
    pin() { d=$1; repo=$2; sha=$3; git init -q "$d" && git -C "$d" fetch -q --depth 1 "https://github.com/$repo" "$sha" && git -C "$d" checkout -q FETCH_HEAD && rm -rf "$d/.git"; }; \
    skills() { pin "/opt/review/skills/$(echo "$1" | sed 's#/#__#')" "$1" "$2"; }; \
    # Skill repos (each passes through to run.skills as <owner>/<repo>:<skill>).
    skills cloudflare/security-audit-skill c1c8a8c1471069fb0e188eeaff69b8e8db6564a8; \
    skills trailofbits/skills 149d7b21f4067765b82e67029730b42d228ef4b4; \
    skills mattpocock/skills 5863806dd4e15c63174bee4e7515a4256792ecfa; \
    skills supabase/agent-skills c9be0e931b7930f7d02126d04774d904c381e7d7; \
    skills vercel-labs/agent-skills 53b6e3ddf96b3fa83af97b1783ed805b582ad3a7; \
    skills getsentry/skills a582c51ee29d0f35e6ac321340796f77d43da733; \
    skills callstackincubator/agent-skills 59e9d17446a248b21d86f078fcd0bd2d36db1ca4; \
    skills dotnet/skills 2877c712edc20643b72f64e2983b168e6661d607; \
    skills pashov/skills eacfc09b365d2697b83355909d0300607e596ffc; \
    # Claude Code plugins: anthropics/claude-plugins-official's three, and EveryInc's (the repo root is the plugin).
    pin /tmp/cpo anthropics/claude-plugins-official b5b01ac4f889fec0c4c6bb89f27ca7c8574473f6; \
    for p in pr-review-toolkit code-modernization security-guidance; do cp -r "/tmp/cpo/plugins/$p" "/opt/review/plugins/$p"; done; rm -rf /tmp/cpo; \
    # Trail of Bits plugins (their commands, agents and skills as a plugin), from the pinned skills checkout above.
    for p in audit-context-building insecure-defaults sharp-edges fp-check differential-review variant-analysis; do cp -r "/opt/review/skills/trailofbits__skills/plugins/$p" "/opt/review/plugins/$p"; done; \
    pin /opt/review/plugins/compound-engineering EveryInc/compound-engineering-plugin ee46dde75a40e297bd8eac4055a410a771d3ac1d; \
    # Left out: gemini-cli-extensions/code-review (no gemini CLI in the image) and openai/codex-plugin-cc (inactive since 2026-07,
    # and it calls a local codex outside our gateway).
    chmod -R a+rX /opt/review; \
    test -f /opt/review/skills/cloudflare__security-audit-skill/skills/security-audit/SKILL.md; \
    test -f /opt/review/plugins/pr-review-toolkit/.claude-plugin/plugin.json; \
    test -f /opt/review/plugins/compound-engineering/.claude-plugin/plugin.json; \
    test -f /opt/review/plugins/insecure-defaults/commands/audit.md; \
    test -f /opt/review/skills/mattpocock__skills/skills/engineering/codebase-design/SKILL.md
# agent-browser's `dogfood` skill (Apache-2.0, licence beside it) for the clicking pass, from the commit of the agent-browser
# release pinned below (v0.41.2, 2026-11-03): fetched by commit hash, so the content is what that commit holds.
RUN mkdir /tmp/ab && cd /tmp/ab && git init -q && git fetch -q --depth 1 https://github.com/vercel-labs/agent-browser d52a5e90c372ec4710c69adc3837ac14bbd852aa \
    && git checkout -q FETCH_HEAD && test "$(git rev-parse HEAD)" = d52a5e90c372ec4710c69adc3837ac14bbd852aa \
    && mkdir -p /opt/aidenhq/skills && cp -r skill-data/dogfood /opt/aidenhq/skills/dogfood && cp LICENSE /opt/aidenhq/skills/dogfood/LICENSE \
    && cd / && rm -rf /tmp/ab && test -f /opt/aidenhq/skills/dogfood/SKILL.md
# ---- Global npm installs (in /usr/local, the node image's prefix, readable by all) ----
# agent-browser's postinstall downloads its platform binary and repoints the global bin at it.
RUN npm i -g --allow-scripts=agent-browser agent-browser@0.41.2 && npm cache clean --force
# pnpm 12.25.0 (2026-11-29, the `latest` tag; 12.26.0 on 2026-12-02 still vendors tar 7.5.24 and 12.27.0 is the next-12
# channel): its vendored tree carries tar 8.0.2 (past GHSA-7c32-79xj-j3jp and the other node-tar highs) and no cross-spawn.
# typescript 7.1.0-beta (2026-10-20): its platform package's tsc embeds go1.27.2 and golang.org/x/text v0.42.0, clearing the
# Go stdlib and x/text highs 7.0.2 carried (go1.26.4, x/text v0.38.0); the assertions fail the build if npm resolves anything else.
RUN npm i -g --allow-scripts=pnpm pnpm@12.25.0 typescript@7.1.0-beta \
    && pnpm --version | grep -qx 12.25.0 \
    && jq -r .version "$(npm root -g)/pnpm/dist/node_modules/tar/package.json" | grep -qx 8.0.2 \
    && tsc --version | grep -qx 'Version 7.1.0-beta' \
    && npm cache clean --force
# Code review's codegenie 0.7.0 (2026-09-25), with every dependency resolved as of 2026-11-13 (--before). It pins zod 4.6.5, whose
# `$ZodArray` keeps one issue per failing element with no cap (GHSA-mrhx-c7xc-m3w5); zod 4.6.7 (the 4.6.x the 7-day rule picks)
# replaces codegenie's own copy, from a checked-in lockfile (codegenie-zod/) installed with `bun install`: an install in
# codegenie's own directory resolves it as a root project and fails on its dev tree.
COPY codegenie-zod /opt/codegenie-zod
RUN npm i -g --before=2026-11-13 @0xsequence/codegenie@0.7.0 && npm cache clean --force \
    && codegenie --version | grep -q '^codegenie v0\.7\.0 ' \
    && (cd /opt/codegenie-zod && bun install --frozen-lockfile --ignore-scripts \
        && cd "$(npm root -g)/@0xsequence/codegenie/node_modules" && rm -rf zod \
        && mv /opt/codegenie-zod/node_modules/zod zod \
        && node -p 'JSON.parse(require("fs").readFileSync("zod/package.json","utf8")).version' | grep -qx 4.6.7)
# deepsec 2.3.16 (2026-11-19, the `latest` tag): npm's tarball, install scripts off. It pins pi-coding-agent 1.5.0, which pins
# cross-spawn 7.0.6 (critical GHSA-ghv9-86vm-4v8m, highs GHSA-m6qr-m48x-3xhh/GHSA-w3gc-668g-rf8f) and minimatch 11.0.3 (high
# GHSA-cf2h-pxjq-68xw), so checked-in lockfiles replace those copies: deepsec-deps/ (cross-spawn 7.1.1, minimatch 11.0.9
# with its locked brace-expansion 5.1.0 and dependencies), copied over the installed ones and asserted. It also brings two nested zod copies below the fix for GHSA-mrhx-c7xc-m3w5:
# @vercel/sandbox 1.10.2 pins zod 3.24.4 and @vercel/cli-config 0.3.1 pins 4.1.11, and deepsec accepts no @vercel/sandbox that
# pins a fixed zod. zod 4.6.7 replaces both copies from a checked-in lockfile (deepsec-zod/); each copy is replaced and asserted.
# deepsec's own node_modules/tar stays 7.5.24: no deepsec release postdates tar 8.0.2 and its cli.mjs inlines tar (no installed
# JS requires the package), so the installed copy is unreferenced but still recorded (WOR-19008).
COPY deepsec-zod /opt/deepsec-zod
COPY deepsec-deps /opt/deepsec-deps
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
# engine-codex drives `codex app-server`, an experimental protocol that changes between releases: a bump regenerates its schema
# (`codex app-server generate-json-schema`) and checks modules/engine-codex/src against it.
# apply_patch as a command: Codex takes `apply_patch <<EOF` as its patch tool only when it is the whole command, so an edit
# chained with a build failed with "command not found". The pinned Codex binary runs the same patch tool when called by that
# name (arg0), so this adds no dependency; the build checks it applies a patch.
RUN npm i -g @openai/codex@0.166.0 && npm cache clean --force \
    && ln -s "$(find "$(npm root -g)/@openai/codex" -path '*/vendor/*/bin/codex' -type f | head -n1)" /usr/local/bin/apply_patch \
    && cd /tmp && printf 'a\n' > p.txt && printf '*** Begin Patch\n*** Update File: p.txt\n@@\n-a\n+b\n*** End Patch\n' | apply_patch >/dev/null \
    && grep -qx b p.txt && rm p.txt
# Claude Code 2.1.330 (published 2026-11-20; every dependency resolved as of 2026-11-21): code review's Claude Code engine
# (modules/code-review/recipe/engines.ts), engine-claude's jobs and the claude box (modules/models-claude), where it runs signed
# in with the owner's own Claude plan. Its postinstall copies its native binary into place; it is run explicitly (npm may skip
# install scripts). Auto-update and non-essential traffic are off, so the pinned binary is the one that runs.
ENV DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
RUN npm i -g --before=2026-11-21 @anthropic-ai/claude-code@2.1.330 && npm cache clean --force \
    && (cd "$(npm root -g)/@anthropic-ai/claude-code" && node install.cjs) \
    && claude --version | grep -q '^2\.1\.330 '
# opencode pinned exact: nothing self-updates or is fetched at run time. It works offline (provider packages are bundled);
# engine-opencode sets OPENCODE_CONFIG, XDG_DATA_HOME and OPENCODE_CONFIG_DIR.
ENV OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1
# Its postinstall copies the platform binary into place (`opencode --version` fails without it).
RUN npm i -g --allow-scripts=opencode-ai opencode-ai@1.19.6 && npm cache clean --force && opencode --version | grep -qx 1.19.6
# The box's own commands, on PATH ahead of the system's (/opt/aidenhq/bin; the files are copied last): `aidenhq` linked for
# shells that don't carry it. `chromium` and `google-chrome` run the pinned Chrome with the box's launch flags, headless among
# them: a box has no display server, so without `--headless` Chrome exits before it opens a debugging port. Chrome's own sandbox
# stays on (a box runs as the non-root launcher user under gVisor); only `--disable-dev-shm-usage` (the box's /dev/shm may be
# read-only) and the headless flag are the box's, and a caller keeps its other flags. `ui-review` runs the UI review engine.
RUN mkdir -p /opt/aidenhq/bin && ln -s /opt/aidenhq/bin/aidenhq /usr/local/bin/aidenhq \
    && for c in chromium google-chrome; do printf '#!/bin/sh\nexec /opt/chrome/chrome --headless=new --disable-dev-shm-usage --disable-gpu "$@"\n' > /opt/aidenhq/bin/$c && chmod 755 /opt/aidenhq/bin/$c; done \
    && printf '#!/bin/sh\nexec node /opt/aidenhq/ui-review/main.ts "$@"\n' > /usr/local/bin/ui-review && chmod 755 /usr/local/bin/ui-review
# Codex runs each command in a login shell, and /etc/profile resets PATH, dropping the job's /opt/aidenhq/bin (`gh`, `aidenhq`,
# `aidenhq-browse`), cargo and the bin folders of the job's own installs under HOME (npm, pnpm, uv: ~/.local/bin; bun: ~/.bun/bin;
# go: ~/go/bin; services/computer/lib.ts jobEnvFile puts the same on the job's PATH): put them back for login shells.
RUN { echo 'case ":$PATH:" in *:/opt/aidenhq/bin:*) ;; *) PATH="/opt/aidenhq/bin:/opt/rust/cargo/bin:$PATH" ;; esac'; \
      echo 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin:$HOME/go/bin" ;; esac'; } > /etc/profile.d/aidenhq-path.sh
WORKDIR /workspace
# ---- Lockfile installs (exact pins, nothing new): only each manifest, lockfile and bunfig, so a source change re-runs none ----
# ui-review: the UI review engine (a TypeScript package on playwright-core driving the image's Chrome).
COPY ui-review/package.json ui-review/bun.lock ui-review/bunfig.toml /opt/aidenhq/ui-review/
RUN cd /opt/aidenhq/ui-review && bun install --frozen-lockfile --ignore-scripts && bun pm cache rm
# The app starter's dependencies (the build context app-starter: modules/apps-platform/starter, shadcn/ui on Vite + React), so a
# mockup or a review's `cp -r /opt/aidenhq/app-starter …` carries node_modules and builds at once. Its Playwright Test
# (`bun run screens`) drives the image's pinned Chrome: no browser download, ever.
COPY --from=app-starter /package.json /bun.lock /bunfig.toml /opt/aidenhq/app-starter/
RUN cd /opt/aidenhq/app-starter && bun install --frozen-lockfile --ignore-scripts && bun pm cache rm
# opencode's plugins: exactly plugins.json, deps pinned by bun.lock, copied from engine-opencode by scripts/sync-shared.ts;
# plugins.json stays for the engine's config builder.
COPY opencode/package.json opencode/bun.lock opencode/bunfig.toml opencode/plugins.json /opt/opencode/
RUN cd /opt/opencode && bun install --frozen-lockfile --ignore-scripts && chmod -R a+rX /opt/opencode && bun pm cache rm
# ---- The files that change often: each a small layer at the end ----
COPY ui-review /opt/aidenhq/ui-review
# The design system (modules/apps-platform/design-system) as the review reference, and the app starter's sources to scaffold new
# apps and mockups from and to serve /catalog.
COPY --from=design-system / /opt/aidenhq/design-system
COPY --from=app-starter / /opt/aidenhq/app-starter
# The UI review's regression set (modules/design/eval): `node /opt/aidenhq/design-eval/run.ts <suite>`, on request only.
COPY --from=design-eval / /opt/aidenhq/design-eval
# An Engineer's review of its own change before it publishes: the code-review check's engine and brief, run as
# `node /opt/aidenhq/code-review/self-review.ts <base-branch> <branch>` (skill publish).
COPY --from=code-review-recipe . /opt/aidenhq/code-review/
# The wrappers, first on a job's PATH: gh and its credential helper, the `aidenhq` commands of a kernel job (calls to the kernel
# with the job's own token, each refused unless the job's grants allow it), aidenhq-pod (a hosted job's entry), a capped sleep,
# aidenhq-browse (screenshots of the app a job builds) and session-stop (a session ends its own process group). The CLI imports
# the box's one MCP client beside its folder (../lib/tools.ts), which code mode's tool files import too.
COPY --chmod=755 bin/ /opt/aidenhq/bin/
COPY lib/tools.ts /opt/aidenhq/lib/tools.ts
# Installs a job makes itself land under its own HOME, with no root; the package-age defaults as config files, so npm, pnpm, bun,
# uv and pip take only versions published 7+ days ago (Go modules have no age gate: the checksum database verifies them). uv and
# pip read theirs from /etc; npm, pnpm and bun read theirs from HOME, which is the job's, so the image keeps them in
# /etc/aidenhq/home and the box copies each one missing into HOME before its engine starts (services/computer/lib.ts BOX_EXEC_WRAP).
COPY gitconfig /etc/gitconfig
COPY uv.toml /etc/uv/uv.toml
COPY pip.conf /etc/pip.conf
COPY home/npmrc /etc/aidenhq/home/.npmrc
COPY home/bunfig.toml /etc/aidenhq/home/.bunfig.toml
# The box's npmrc keeps npm's 7-day floor and global prefix, and lets npm 12 run dependency install scripts as 11.21.2 did (a repo's
# `npm ci` builds its native deps). Checked under a throwaway HOME the way a box copies the file in.
RUN h="$(mktemp -d)" && cp /etc/aidenhq/home/.npmrc "$h/.npmrc" \
    && [ "$(HOME="$h" npm config get min-release-age)" = 7 ] \
    && [ "$(HOME="$h" npm config get dangerously-allow-all-scripts)" = true ] \
    && rm -rf "$h" \
    || { echo "npm: the box's npmrc does not report min-release-age 7 and dangerously-allow-all-scripts true" >&2; exit 1; }
# pnpm 12 reads its global settings from ~/.config/pnpm/config.yaml (YAML, camelCase), not from the old rc; pnpm 10 and
# earlier read the rc, so both are kept and a box's own installs keep their 7-day floor and global bin directory whichever
# pnpm a repo pins (corepack can run an older one). Checked under a throwaway HOME the way a box copies them in, for both.
COPY home/pnpm-config.yaml /etc/aidenhq/home/.config/pnpm/config.yaml
COPY home/pnpm-rc /etc/aidenhq/home/.config/pnpm/rc
RUN chmod -R a+rX /etc/aidenhq /etc/uv /etc/pip.conf
RUN h="$(mktemp -d)" && mkdir -p "$h/.config/pnpm" && cp -R /etc/aidenhq/home/.config/pnpm/. "$h/.config/pnpm/" \
    && [ "$(HOME="$h" pnpm config get minimumReleaseAge)" = 10080 ] \
    && [ "$(HOME="$h" pnpm config get globalBinDir)" = "$h/.local/bin" ] \
    && grep -qx 'minimum-release-age=10080' /etc/aidenhq/home/.config/pnpm/rc \
    && grep -qxF 'global-bin-dir=${HOME}/.local/bin' /etc/aidenhq/home/.config/pnpm/rc \
    && rm -rf "$h" \
    || { echo "pnpm: the box's config.yaml (12) or rc (10 and earlier) does not report minimumReleaseAge 10080 and globalBinDir \$HOME/.local/bin" >&2; exit 1; }
# The shell tools this image offers, as an OCI label the launcher reads with the image (services/computer/lib.ts builtImage) and
# the kernel puts at the head of each job's prompt (kernel/src/boxes.ts): what is here and how to install the rest.
ARG AIDENHQ_TOOLS="`gh` (GitHub CLI, signed in per call for the repos the code host reaches, reads and writes: `gh -R org/repo pr view 12 --comments`), \
`aidenhq` (your kernel commands; alone it lists them), `aidenhq-browse` (screenshots of the app you build), \
`agent-browser`, `chromium`, `ui-review`, scanners `gitleaks`, `govulncheck`, `ruff`, `vulture`, `squawk`, `scc`, `deepsec`, \
and `git`, `jq`, `yq`, `rg`, `fdfind`, `psql`, `sqlite3`, `curl`, `ffmpeg`, `convert`, `shellcheck`, `xxd`, `node`, `bun`, `pnpm`, \
`python3` (with yaml and PIL), `uv`, `go`, `cargo`, `make`. \
Install a package's dependencies before running its tests or scripts (`bun install --frozen-lockfile --ignore-scripts` in that package, `npm ci` with a package-lock). \
Install what else you need under your home folder (on PATH): `npm i -g`, `pnpm add -g`, `bun add -g`, `uv tool install` or a venv, `go install`; \
npm, pnpm, bun, uv and pip take only versions published 7+ days ago (Go modules: the checksum database). \
No root, apt, sudo or Docker: server and container state comes from the server_manager and fleet_steward tools, where granted."
LABEL aidenhq.tools="${AIDENHQ_TOOLS}"
# The checks, writing nothing: every command the label names exists; Chrome launches through ui-review's playwright-core and the
# starter's Playwright Test; the CLI runs; uv parses its config and a fresh venv's pip (26.1+) takes uploaded-prior-to.
RUN export PATH="/opt/aidenhq/bin:$PATH" && for c in $(printf '%s' "$AIDENHQ_TOOLS" | grep -o '`[^`]*`' | tr -d '`' | awk '{print $1}'); do \
      command -v "$c" >/dev/null || { echo "aidenhq.tools names $c, which isn't installed" >&2; exit 1; }; \
    done \
    && node -e 'require("/opt/aidenhq/ui-review/node_modules/playwright-core").chromium.launch({ executablePath: process.env.AGENT_BROWSER_EXECUTABLE_PATH }).then((b) => b.close())' \
    && (cd /opt/aidenhq/app-starter && node -e 'require("@playwright/test").chromium.launch({ executablePath: process.env.AGENT_BROWSER_EXECUTABLE_PATH }).then((b) => b.close())') \
    && ui-review --help >/dev/null \
    && UV_CACHE_DIR=/tmp/uv-cache uv pip list --python /usr/bin/python3 >/dev/null && rm -rf /tmp/uv-cache \
    && python3 -m venv /tmp/pv && v="$(/tmp/pv/bin/pip --version | cut -d' ' -f2)" \
    && { dpkg --compare-versions "$v" ge 26.1 || { echo "a fresh venv's pip is $v: uploaded-prior-to needs 26.1+" >&2; exit 1; }; } \
    && /tmp/pv/bin/pip config list | grep -qx "install.uploaded-prior-to='P7D'" && rm -rf /tmp/pv \
    && rm -rf /tmp/* /root/.cache
