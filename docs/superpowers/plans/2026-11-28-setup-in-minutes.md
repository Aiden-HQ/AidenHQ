# Setup in minutes Implementation Plan

> **For agentic workers:** lanes run in parallel, each in its own worktree and branch off `origin/main`; the lead merges
> AidenHQ lanes into `feat/setup-in-minutes` (one PR) and distro lanes into their two PRs. No per-lane review ceremony:
> one integration pass and one local Codex review per PR at the end (product `CLAUDE.md`).

**Goal:** a person with a cloud account gets a first answer from Aiden without SSH, and connects Google and Slack in
about five minutes each.

**Architecture:** one shell script run by the provider on first boot calls the existing `install.sh` in a new
`--one-click` mode with a browser-made token hash; setup presets that hash as the first-run token. Google and Slack keep
their existing `board.setup_flows`, with fewer decisions, real error mapping and checks. Install bugs fixed at source.

**Tech Stack:** POSIX sh / bash (installer, setup), TypeScript on Bun (kernel, board, modules), React (board web), static
site (distro `site/`).

**Spec:** `docs/superpowers/specs/2026-11-28-setup-in-minutes-design.md`

## Global Constraints

- One way, no fallbacks, no dual paths; variation lives in modules (product `CLAUDE.md` Conventions: read them).
- Never touch the model step: `modules/models-openrouter/**`, model parts of `kernel/src/admin.ts`, `kernel/src/gateway/**`,
  `kernel/src/sandbox.ts`, `modules/engine-*`, `services/computer/{launcher,lib}.ts`. Copy says "set up a model", never
  "OpenRouter first".
- Stay out of `modules/marketplace.json`, Modules/Marketplaces board pages, `site/library/`, `site/_partials/header.html`.
- The setup token never goes to the provider, aidenhq.ai, or plain http; user data carries only its SHA-256 hex.
- Token: 32 random bytes, base64url; hash: lowercase SHA-256 hex (64 chars), as `kernel/src/accounts.ts` `sha()`.
- Ports for a public install: 22, 443, 8446; 8447 only while a module door exists.
- Installer thresholds stay in `install.sh` (`MIN_CORES=2 MIN_RAM_MB=5800 MIN_DISK_GB=60`, warn `4 / 7400 / 90`).
- Minimal tests: a few that prove behaviour end to end; no unit tests for obvious code.
- Tests under a hard timeout (`perl -e 'alarm shift; exec @ARGV' 600 …`), then `pkill -f "${WT:?}/"`; never leave
  vite/mock servers running; never `git stash`; never `git add -A`; report a blocker after ~20 min without progress.
- Commits: Conventional Commits; end with the session's Co-Authored-By / Claude-Session lines.

## Review Focus

1. A one-click install where the cloud image already has a UID-1000 user (`ubuntu`): must pick it or refuse before
   touching the machine (Lane E test).
2. A preset hash on a machine whose kernel came up on loopback (the URL didn't reach it): setup must fail and name the
   stale service, never print success (Lane A test).
3. Removing the last module door: 8447 must close in the firewall, Caddy and tailscale (Lane B test).
4. A pasted Slack bot token and app token from different apps or workspaces: a precise error, not silence (Lane D test).
5. A Google client of type Web pasted into the Desktop flow: the `redirect_uri_mismatch` maps to the step to redo
   (Lane C test).

---

### Lane A: preset first-run token, live-origin check (#1749) — AidenHQ

**Files:** `kernel/src/accounts.ts` (`mintSetup` neighbour), `kernel/src/auth-api.ts` (`setup_token` op),
`ops/setup.sh` (`setup_link`, env intake, usage header), `scripts/front-door.ts` (`wait`), a test in the kernel's existing
accounts/auth-api test file and `ops/test/` if a setup test harness exists there.

**Interfaces — produces:**
- `setup.sh --unattended` reads `AIDENHQ_SETUP_TOKEN_HASH` (refuses unless `^[0-9a-f]{64}$`).
- `setup_token` op with body `{ "hash": "<hex>" }` → `200 { "preset": true, "admin": "<live admin origin>" }`; without a
  body unchanged (`{ url }`). `409` when an admin exists.
- `accounts.presetSetup(hash: string): { admin: string }` stores the row with the same TTL as `mintSetup`.
- setup's last output line in preset mode: `AIDENHQ_SETUP_PRESET=ok` (instead of `AIDENHQ_SETUP_URL=`), after the
  vault recovery-key transfer it does today.

- [ ] Test: preset a hash, then `setupOpen(token)` is true for the matching token, false for another; a second preset
  replaces the first; preset after an admin exists is 409.
- [ ] Implement `presetSetup` and the op's `hash` branch.
- [ ] `setup_link()`: in preset mode call the op with the hash, and in `public` exposure require the returned origin to
  equal `https://<AIDENHQ_PUBLIC_IP or detected ipv4>:8446`; otherwise fail with which value the live kernel has and
  that the kernel (or the named container) didn't get `.env` (#1749's check). Apply the same origin check to the
  existing minted-URL path.
- [ ] Reproduce #1749 on the Lima walk (Lane G) or by reading: find why a service saw loopback URLs (candidates: kernel
  started before `.env` was written and not restarted; containers created with compose env before the URL was set and
  not recreated). Fix the cause in `setup.sh`.
- [ ] `AIDENHQ_NO_FALLBACK=1` (set by the installer in one-click mode): when public HTTPS fails, setup exits non-zero with the reason instead of falling back to local.
- [ ] `front-door.ts wait`: count only a real answer from the admin listener (its `/healthz` JSON), not any status.
- [ ] Commit `feat(setup): preset first-run token and live-origin check`.

### Lane B: 8447 only with a module door (#1754), diagnostics docs (#1753) — AidenHQ

**Files:** `scripts/edge.ts` (`doorConfig`), `scripts/front-door.ts` (Caddyfile), `scripts/host-serve.ts` (`door`,
`prune`), `ops/vm/public-fw.sh`, `ops/units/aidenhq-public-fw.service` + a new `ops/units/aidenhq-public-fw.path`,
`ops/setup.sh` (install the path unit), `docs/setup.md`, module READMEs with in-container checks.

**Interfaces — produces:** compile writes one door flag file (e.g. `config/exposure/door` present/absent, builder names
it) from gate.json's `door: true` hosts; Caddy, the firewall and tailscale all read that one predicate.

- [ ] Test (script-level, existing scripts test suite): with a `share` module, the compiled Caddyfile has the 8447 site
  and the flag exists; without, neither.
- [ ] Firewall: `public-fw.sh` opens 8447 only when the flag exists; the path unit restarts the firewall unit on change
  (`RemainAfterExit=yes` means start alone won't rerun it).
- [ ] Tailscale: `host-serve.ts door` also turns `serve --https=8447` off when the flag is gone; `prune` stops keeping
  the gate upstream once no door exists.
- [ ] #1753: every documented in-container check uses `node -e "fetch('http://127.0.0.1:<port>/healthz').then(r=>r.text()).then(console.log)"`
  (or the existing HEALTHCHECK form); host-side checks may keep curl. Document that slack-live's and telegram's `/pair`
  is a POST minted by the board.
- [ ] Commit `fix(exposure): open 8447 only while a module door exists` and `docs: in-container checks without curl`.

### Lane C: guided Google — AidenHQ

**Files:** `modules/google/module.yaml` (steps, ways), `modules/google/connections/google-workspace-mcp/src/`
(`google-errors.ts`, connection check, `google.ts` SCOPES), `services/board/web/src/SetupFlow.tsx` (step link buttons,
way suggestion, pre-consent note), `services/board/src/setup-flows.ts` if the flow schema needs a field,
`modules/board/schemas/setup_flows.json` if so.

- [ ] Steps use the one enable link
  `https://console.cloud.google.com/flows/enableapi?apiid=calendar-json.googleapis.com,drive.googleapis.com,gmail.googleapis.com,docs.googleapis.com`;
  steps get stable ids (e.g. `{#enable}`) that errors link to.
- [ ] Step links render as buttons, generically for all flows. No checkboxes.
- [ ] Way suggested from the owner's email: gmail.com/googlemail.com → personal; a domain in `organisations` →
  organisation; else create; "I already have a client" opens colleague.
- [ ] Before Connect: the unverified-app warning and the failed `127.0.0.1` page explained; paste field visible.
- [ ] Errors → step id + deep link: `access_denied` (test user / publish), `org_internal`, `redirect_uri_mismatch`
  (Web client: make a Desktop one), `invalid_client` (secret), API not enabled (enable link with `?project=<number>` from
  the client ID's leading digits).
- [ ] Connection check reads Calendar, Gmail and Drive and reports each.
- [ ] Test: a check that `console_scopes` equals `SCOPES` (fails on drift); error mapping table test (one case each, incl.
  `redirect_uri_mismatch`).
- [ ] Commit `feat(google): guided setup with one enable link and errors mapped to steps`.

### Lane D: Slack bot flow and Welcome's first answer — AidenHQ

**Files:** `modules/slack/module.yaml` (advanced flow), `modules/slack/connections/slack-live/src/` (`pair.ts`, setup
endpoint, `/healthz` already honest), `services/board/web/src/SetupPaths.tsx`, the kernel/board `reach.ts` checks
(`auth.test`, `bots.info`), `services/board/web/src/Welcome.tsx`, `services/board/src/welcome.ts`.

- [ ] On paste: both tokens belong to the app the flow created, same workspace (`auth.test` team/app, `bots.info`);
  mismatch says which token is from which app/workspace.
- [ ] Pairing step: "Open the DM with @<handle>" link (`https://app.slack.com/client/<team>/<dm channel>` from
  `conversations.open` as the bot).
- [ ] Choosing "DM Aiden in Slack" goes straight to the bot flow; read-as-you consent offered after pairing.
- [ ] Observed state (token valid, socket connected, events since the code was shown: none / others / you) and likely
  causes, shown only after ~60 s without pairing.
- [ ] One listener per token: confirm slack-live closes its socket on SIGTERM before exit and compose never runs two;
  fix if not.
- [ ] Welcome: once `model_ready`, lead with **Ask Aiden** (existing board conversation) and one sendable starter
  "What can you help me with before I connect anything?"; Google, Slack, teammates after the first reply. Before
  `model_ready`, unchanged link to the model step.
- [ ] Test: token-mismatch case returns the precise error.
- [ ] Commit `feat(slack): bot setup checks tokens against the app and opens the DM` and
  `feat(board): Welcome leads with Ask Aiden`.

### Lane E: installer one-click mode — aidenhq-distro (PR 1)

**Files:** `install.sh`, `installer/test.sh`, `INSTALL.md`.

- [ ] `--one-click` (env `AIDENHQ_ONE_CLICK=1`) and `--setup-token-hash <hex>` (env `AIDENHQ_SETUP_TOKEN_HASH`);
  `--one-click` requires the hash and `--exposure public`, implies `--non-interactive`.
- [ ] Passes the hash to `ops/setup.sh` as `AIDENHQ_SETUP_TOKEN_HASH`; success = `AIDENHQ_SETUP_PRESET=ok`; refuses a
  release whose `setup.sh` doesn't mention `AIDENHQ_SETUP_TOKEN_HASH` ("this release predates one-click setup").
- [ ] In one-click mode a failed public HTTPS is a failure (exit non-zero, reason in the log), never local fallback
  (pass setup a flag or env for that, e.g. `AIDENHQ_NO_FALLBACK=1`, coordinated with Lane A's `setup.sh`).
- [ ] Service user preflight (all root installs): if UID 1000 exists and is a normal login user (shell not nologin,
  home under /home), use it; else if UID 1000 is free, create `aidenhq` with UID 1000; else refuse before any machine
  change, naming the account.
- [ ] Test (`installer/test.sh` dry-run style): both preflight cases; `--one-click` without hash refused.
- [ ] Commit `feat(installer): one-click mode and service-user choice`.

### Lane F: the cloud script and guide page — aidenhq-distro (PR 2, draft until graduation)

**Files:** `installer/cloud/aidenhq-cloud.sh`, `site/install/cloud/index.md` (+ built html per the site's build),
`site/install/index.md` (link to it), a small page script for token/hash/IP, `web/_headers` only if the page needs it.

- [ ] Script: `#!/bin/sh`, two placeholders (email, hash), runs
  `curl -fsSL https://get.aidenhq.ai | AIDENHQ_OWNER_EMAIL=… sh -s -- --one-click --exposure public --setup-token-hash …`.
- [ ] Page: needs list (cloud account, email, authenticator app, ~15 min); email → token + hash (WebCrypto) in
  `sessionStorage`; script with the hash filled; provider inserts (Hetzner, DigitalOcean, Hostinger) each: one plan with
  its checkout price, Ubuntu 24.04, public IPv4, nearest region, where to paste, firewall line (22/443/8446). Hostinger:
  verify hPanel paste path from Hostinger's docs; else an **API setup** insert with the three calls.
- [ ] IPv4 field → **Open setup** (new tab) and **Copy private setup link**, with wait/retry/certificate-warning/24 h text
  and the "never loads" and "lost link" help.
- [ ] Test: open the page locally in a browser, generate, check the hash equals `printf %s <token> | shasum -a 256`.
- [ ] Commit `feat(site): one-click server guide for Hetzner, DigitalOcean and Hostinger`.

### Lane G: the local walk (lead, after A and E land on their branches)

- [ ] Lima Ubuntu 24.04 VM (4 CPU, 8 GB, 100 GB), run the cloud script as root with a local-exposure variant of the
  flags against the branch builds (installer from the Lane E branch; product from `feat/setup-in-minutes` via
  `--release`/checkout override as `installer/test.sh` does).
- [ ] Second VM with a pre-created UID-1000 `ubuntu` user.
- [ ] One run in true one-click mode with no public IP: must fail cleanly with the reason.
- [ ] Walk the first-run page, account, authenticator (TOTP via `oathtool` or a script), recovery key, Welcome.
- [ ] Walk Google and Slack flows up to the external consent/paste screens; exercise error mapping with real Google
  endpoints where no account is needed (e.g. an invalid client against the token endpoint).
- [ ] Door add/remove: enable/disable a `share` module, check `nft list ruleset` and listeners.
- [ ] Every rough edge → fix in the owning lane's files, on the integration branch.
- [ ] Delete the VMs.

### Integration

- [ ] Merge lanes A–D into `feat/setup-in-minutes`; run the suites CI runs for touched areas; board
  `npx tsc -p tsconfig.build.json --noEmit`.
- [ ] Local Codex review per PR (`codex exec review --base origin/main -m gpt-6.2-sol -c model_reasoning_effort=medium`),
  fix important findings.
- [ ] Open AidenHQ PR (ready, `ship` label once final), distro PR 1 (ready, `ship` after AidenHQ merges), distro PR 2
  (draft: waits for the Hetzner round and graduation).
