# Engineer computer: base plus toolchains. Runs as the runner's uid, not root, so toolchains live outside /root and caches go under the job's HOME.
ARG BASE=aidenhq/computer-agent-base
FROM ${BASE}
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config libssl-dev python3-pip python3-dev golang-go make gnupg openssh-client \
    && rm -rf /var/lib/apt/lists/*
# krb5 1.22.3-1 security fix: browser/agent-base layers keep 1.22.1-3 (their tags don't change); the assertions fail the build if sid stops carrying it.
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0 \
    && rm -rf /var/lib/apt/lists/* \
    && for p in libgssapi-krb5-2 libk5crypto3 libkrb5-3 libkrb5support0; do \
         dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$p")" ge 1.22.3-1 \
           || { echo "$p is $(dpkg-query -W -f='${Version}' "$p"), below 1.22.3-1" >&2; exit 1; }; \
       done
# rustup-init checksummed per arch; toolchain in /opt/rust, CARGO_HOME unset so cargo caches go under the user's HOME.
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
# gitleaks built from source (release binaries carry vulnerable deps incl. a KEV brotli); go.mod lifts them, GOTOOLCHAIN=local fails the build on an old Go.
# Smoke test: non-zero on a finding, zero on a clean tree (kernel/src/checkjobs.ts relies on it).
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
RUN npm i -g pnpm@10.34.9 typescript@7.0.2 && npm cache clean --force
# Code review tools (catalog.json, recipe/tools.ts): pinned and checksummed or resolved as of 2026-11-14 (7-day rule); nothing downloads at review time except govulncheck's vuln database.
RUN UV_CACHE_DIR=/tmp/uv-cache uv venv --python /usr/bin/python3 /opt/review-py \
    && UV_CACHE_DIR=/tmp/uv-cache uv pip install --python=/opt/review-py/bin/python --exclude-newer=2026-11-14T23:59:59Z vulture==2.16 ruff==0.17.5 \
    && ln -s /opt/review-py/bin/vulture /opt/review-py/bin/ruff /usr/local/bin/ \
    && rm -rf /tmp/uv-cache && chmod -R a+rX /opt/review-py \
    && vulture --version | grep -qx 'vulture 2.16' && ruff --version | grep -qx 'ruff 0.17.5'
RUN GOTOOLCHAIN=local CGO_ENABLED=0 GOBIN=/usr/local/bin GOPATH=/tmp/gopath GOCACHE=/tmp/gocache go install golang.org/x/vuln/cmd/govulncheck@v1.9.0 \
    && chmod -R u+w /tmp/gopath && rm -rf /tmp/gopath /tmp/gocache && govulncheck -version | grep -q v1.9.0
# scc built from source (release binaries carry vulnerable x/net, x/crypto, x/text); go.mod lifts them, GOTOOLCHAIN=local fails the build on an old Go.
# Smoke test keeps the JSON shape the scc adapter reads.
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
RUN case "$(dpkg --print-architecture)" in \
      amd64) a=a61661808119a82515565503111099b070c869f73698f61cb1785de5d0c8b11a file=squawk-linux-x64 ;; \
      arm64) a=bcb529c1344512de5ce70695d89e7b1ae58738f73c05187a5f56cbf079417cf2 file=squawk-linux-arm64 ;; \
    esac \
    && curl -fsSLo /usr/local/bin/squawk "https://github.com/sbdchd/squawk/releases/download/v2.72.0/$file" && echo "$a  /usr/local/bin/squawk" | sha256sum -c - \
    && chmod 0755 /usr/local/bin/squawk && squawk --version | grep -q 2.72.0
# Review skills and plugins pinned to commits published on or before 2026-11-14; a bump moves the pin and the catalog version together. A review links only the selected one into its own throwaway home.
# deepsec's nested zod copies (@vercel/sandbox, @vercel/cli-config) are below the GHSA-mrhx-c7xc-m3w5 fix and can't be bumped via deepsec, so each is replaced with zod 4.6.7 from deepsec-zod/ and asserted.
COPY deepsec-zod /opt/deepsec-zod
RUN npm i -g --ignore-scripts deepsec@2.3.12 && npm cache clean --force \
    && (cd /opt/deepsec-zod && bun install --frozen-lockfile --ignore-scripts) \
    && for p in @vercel/sandbox @vercel/cli-config; do \
         d="$(npm root -g)/deepsec/node_modules/$p/node_modules" && rm -rf "$d/zod" && cp -a /opt/deepsec-zod/node_modules/zod "$d/zod" \
           && node -p "JSON.parse(require('fs').readFileSync('$d/zod/package.json','utf8')).version" | grep -qx 4.6.7 \
           || { echo "zod: $p is not 4.6.7" >&2; exit 1; }; \
       done \
    && rm -rf /opt/deepsec-zod/node_modules && deepsec --version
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
    # Left out: gemini-cli-extensions/code-review (no gemini CLI) and openai/codex-plugin-cc (calls a local codex outside our gateway).
    chmod -R a+rX /opt/review; \
    test -f /opt/review/skills/cloudflare__security-audit-skill/skills/security-audit/SKILL.md; \
    test -f /opt/review/plugins/pr-review-toolkit/.claude-plugin/plugin.json; \
    test -f /opt/review/plugins/compound-engineering/.claude-plugin/plugin.json; \
    test -f /opt/review/plugins/insecure-defaults/commands/audit.md; \
    test -f /opt/review/skills/mattpocock__skills/skills/engineering/codebase-design/SKILL.md
# The files that change often come last, so a change to one re-runs nothing above (the toolchains and review tools).
# Job wrappers first on its PATH (/opt/aidenhq/bin, beside agent-base's gh and `aidenhq`): a capped sleep and aidenhq-browse.
COPY --chmod=755 bin/sleep bin/aidenhq-browse /opt/aidenhq/bin/
# The self-review engine and brief (synced from modules/code-review/recipe by scripts/sync-shared.ts), run before a publish.
COPY code-review/ /opt/aidenhq/code-review/
# The shell tools this image offers (the label agent-base sets, replaced; see there): checked the same way.
ARG AIDENHQ_TOOLS="`gh` (GitHub CLI, signed in per call for the repos the code host reaches, reads and writes: `gh -R org/repo pr view 12 --comments`), \
`aidenhq` (your kernel commands: clone, publish, ship and more; alone it lists them), `aidenhq-browse` (screenshots of the app you build), \
scanners `gitleaks`, `govulncheck`, `ruff`, `vulture`, `squawk`, `scc`, `deepsec`, and `git`, `jq`, `yq`, `rg`, `fdfind`, `psql`, `sqlite3`, \
`curl`, `convert`, `shellcheck`, `xxd`, `chromium`, `node`, `bun`, `pnpm`, `python3` (with yaml and PIL), `uv`, `go`, `cargo`, `make`. Install a package's dependencies before running its tests or scripts (`bun install --frozen-lockfile --ignore-scripts` in that package, `npm ci` with a package-lock). Install what else you need under your home folder (on PATH): \
`npm i -g`, `pnpm add -g`, `bun add -g`, `uv tool install` or a venv, `go install`; npm, pnpm, bun, uv and pip take only versions \
published 7+ days ago (Go modules: the checksum database). No root, apt, sudo or Docker: server and container state comes from the server_manager and fleet_steward tools, where granted."
LABEL aidenhq.tools="${AIDENHQ_TOOLS}"
RUN export PATH="/opt/aidenhq/bin:$PATH" && for c in $(printf '%s' "$AIDENHQ_TOOLS" | grep -o '`[^`]*`' | tr -d '`' | awk '{print $1}'); do \
      command -v "$c" >/dev/null || { echo "aidenhq.tools names $c, which isn't installed" >&2; exit 1; }; \
    done
