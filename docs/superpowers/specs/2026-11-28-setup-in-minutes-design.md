# Setup in minutes (launch Group 3)

Status: design, 2026-11-28. Owner brief: launch prep for the public announcement; most launch users are technical early
adopters, non-technical users are the end goal.

## Why

A beta tester spent about two hours connecting Slack (#1735). Competitors win on a one-line install plus one-click hosting
(Hermes is a one-click install at Hostinger; OpenClaw has VPS guides). We already have a one-line install
(`curl -fsSL https://get.aidenhq.ai | sh`), but it ends by printing a one-time link in a terminal, there is no "rent a
server and it's ready" path, and the connect flows fail silently when a step goes wrong.

Success: a person with a cloud account and an email address gets a first answer from Aiden without SSH, and connects
Google and Slack in about five minutes each (timed with a first-time user before the claim is published), with every
failure telling them which step to redo.

## Goals

1. **One-click server.** Templates (cloud-init / user-data) and short guides for Hetzner, DigitalOcean and Hostinger that
   end at the board's first screen (the kernel's first-run page, `/setup`).
2. **Guided connect.** Google: still bring-your-own OAuth client, as a step-by-step ~5-minute flow with checks. Slack: the
   advanced app (own bot) in minutes.
3. **Install bugs** #1749, #1753, #1754.
4. **A fresh install walked end to end**, every rough edge fixed.
5. **A separate note** on what Google verification for a shared sign-in (#1573) would need.

## Non-goals

- Marketplace listings (Hostinger/DO/Hetzner apps): a later follow-up; the templates are what a listing would run.
- A shared Google sign-in (#1573): Gmail's restricted scopes need verification plus a security assessment (weeks).
- The model step of setup (owned by the plan sign-in session: `modules/models-openrouter/**`, the model card in
  `kernel/src/admin.ts`, `kernel/src/gateway/**`, engines). Nothing here says or assumes OpenRouter comes first.
- WhatsApp, the phone web app, the recipe and module library (other sessions).
- A domain name for the board. Public exposure stays the bare IP with its Let's Encrypt IP certificate.

## Anti-goals

- A second install path. Templates call the same `install.sh`; providers differ only in how the script is handed over.
- A secret that lives anywhere a third party can read. The setup token is never sent to the provider or to aidenhq.ai,
  and never crosses plain http.
- Silent failure. Every step that can fail shows what failed and what to do, in the browser, not only in a log.

## Constraints

- One way, no fallbacks (product `CLAUDE.md` Conventions). Variation lives in modules.
- `install.sh` installs a pinned release by digest: a template works only once a release containing the kernel changes
  has graduated. The distro PR merges after that release is latest.
- Every exposure mode keeps working (public, tailscale, local). Templates use `public`.
- Installer minimums (`install.sh`): 2 cores, ~6 GB RAM, 60 GB free disk (warns under 4 cores / 7.4 GB / 90 GB). Guides
  recommend plans at or above the warn line; the builder reads current plan names and prices from each provider's site.

## Approaches considered

**How a one-click user reaches the first screen** (the installer's link is printed in a terminal nobody sees):

- **A. Link made in the browser (picked by the owner).** The guide page on aidenhq.ai builds the user-data in the
  browser with a random setup token, and shows the final link once the user pastes the server's IP. Works for
  non-technical users; one small kernel change.
- B. SSH in and print the link. Simplest; a dead end for non-technical users.
- C. Provider serial console. Differs per provider; Hostinger barely exposes it.

**Templates:** one shell script all three providers run as root (picked) vs. per-provider cloud-config or installers
(three copies to maintain).

**Readiness:** the guide shows the link at once with honest wait-and-retry text (picked after two Codex reviews) vs. a
browser probe of the admin listener (cut: the site's CSP blocks it and `no-cors` can't tell a 502 from ready) vs. a plain-http status page on port 80 that redirects with the token (cut: the token would cross plain http,
and the first-run page pre-fills the owner's email, so knowing it is no second factor).

**Google:** extend the existing setup flow with deep links, checks and error mapping (picked) vs. a Cloud Shell script
that creates the project (saves two of ~15 clicks and adds a second path; the OAuth client still needs the console).

## Design

### 1. One-click server

**One script for all three providers.** `installer/cloud/aidenhq-cloud.sh` (aidenhq-distro), a plain shell script that
each provider runs as root on first boot: Hetzner Cloud and DigitalOcean take a `#!/bin/sh` script directly as user data;
Hostinger takes it as a post-install script (documented through its API, root, 48 KB limit; the builder confirms whether
hPanel offers a paste field, and documents the API attachment if not). The guide page fills two values into it and the
user pastes the result. It runs `install.sh` from `get.aidenhq.ai` with `--non-interactive --exposure public
--one-click --setup-token-hash <hex>` and the owner's email. The installer already waits on apt locks and logs to
`/var/log/aidenhq-install.log`.

`--one-click` is a required installer flag: an older installer rejects it as unknown, so a template never runs silently
on an installer that predates it. In one-click mode the installer:

- refuses to fall back to local exposure: if public HTTPS doesn't come up it fails, with the reason in the log;
- passes the hash to setup and treats setup's acknowledgement (below) as success.

**The guide pages.** One page layout, `aidenhq.ai/install/cloud/` with three short provider inserts (Hetzner,
DigitalOcean, Hostinger; tabs or `?provider=`), reached from the existing install page. No screenshot tours, no price
tables: provider UIs change too often. The page:

1. says up front what the user will need: a cloud account, an email address, an authenticator app on their phone, and
   about 15 minutes;
2. asks for the owner's email; generates the token in the browser (`crypto.getRandomValues`, 32 bytes, base64url) and
   its SHA-256 hex, kept in `sessionStorage` so a reload keeps it; nothing is sent to aidenhq.ai;
3. shows the script to copy, carrying **only the hash** (user data is stored by the provider and readable from the
   metadata service on the box);
4. the provider insert, a few lines: **one** recommended plan with the monthly charge shown at checkout, Ubuntu 24.04,
   public IPv4, nearest region, where to paste the script, and "if a cloud firewall is attached / a ruleset is active,
   allow TCP 22, 443 and 8446". Sizing comes from the installer's thresholds (free disk after Ubuntu, not the plan's
   nominal disk) and the ports from the product's exposure config, so neither is restated by hand where it can be
   generated or linked;
5. asks for the server's IPv4, then shows **Open setup** (new tab) and **Copy private setup link**
   (`https://<ip>:8446/setup?token=<token>`), with: it takes about 10 minutes after the server is created; if the page
   doesn't load yet, wait a minute and retry; a certificate warning means stop (it never shows on a working install); the
   link works once and for 24 hours. No browser polling: the site's `connect-src` blocks requests to the server, and a
   `no-cors` probe can't tell a 502 from ready. The real readiness check stays in the installer.
6. If it never loads: the provider's firewall, the provider console's log view, and
   `ssh root@<ip> tail -50 /var/log/aidenhq-install.log`. A lost link: the documented `--link` command over SSH.

Hostinger: its documented post-install route is the API (an API token, register the script, attach it by ID). The
builder checks whether hPanel offers a paste path; if not, Hostinger's insert is labelled **API setup** and gives the
three API calls.

**Kernel: a preset setup token.** `setup.sh --unattended` accepts `AIDENHQ_SETUP_TOKEN_HASH` (64 hex chars, else refused).
Its last step calls the existing `setup_token` op with that hash; the op stores it (`accounts.ts` already stores only
`sha256(token)`) with the public link TTL (24 h) and returns an acknowledgement plus the live admin origin instead of a
URL. `setup_link()` validates that origin against the expected `https://<public ipv4>:8446` (this is also #1749's check,
below), keeps the vault recovery-key transfer it does today, and prints `AIDENHQ_SETUP_PRESET=ok` so `install.sh` can
report success. `setup.sh --link` keeps minting a fresh token. `front-door.ts wait` stops accepting any HTTP status:
only a real answer from the admin listener (not a proxy 502) counts as up.

**The service user on cloud images.** As root, `install.sh` creates `aidenhq` by default, but `setup.sh` needs the
service user at UID 1000 (Paperclip). Images that already have a UID-1000 user (some providers' default `ubuntu` user)
break this after machine setup has run. Fix in preflight: pick the existing UID-1000 user when it is a normal login
user, else create `aidenhq` when UID 1000 is free, else refuse before touching the machine. Both cases tested in Lima.

**Release order.** `get.aidenhq.ai` serves the latest graduated release's `install.sh`, and the guide pages call it. So:
merge the AidenHQ PR → cut a candidate release containing it and the distro installer changes → run the Hetzner walk
with that exact candidate installer (pinned by `--release`) → graduate it → publish the guide pages (distro PR merged).

### 2. Guided Google

The flow already exists (`modules/google/module.yaml` `board.setup_flows`: organisation / colleague / create / personal),
the module already validates the two fields' shapes, and `google-errors.ts` already explains most failures. Changes:

- **One link enables every API the product uses**, including Docs (`readDoc()` needs it for multi-tab docs):
  `https://console.cloud.google.com/flows/enableapi?apiid=calendar-json.googleapis.com,drive.googleapis.com,gmail.googleapis.com,docs.googleapis.com`
  (builder verifies it with a freshly created project selected). Steps shrink accordingly.
- **Deep-link buttons.** Each numbered step's console link renders as a button, generic in `SetupFlow.tsx` for every
  flow's steps. No manual checkboxes.
- **Real errors, mapped to the step to redo.** Map the token exchange's real errors and the first reads' errors
  (`access_denied` for a non-test user or unpublished app, `org_internal`, `redirect_uri_mismatch` from a Web client,
  `invalid_client` from a mistyped secret, an API not enabled) to the chosen way's step number and deep link. The project
  number at the start of the client ID points the enable link at the right project. Failures that show only in Google's
  own tab get help text beside Connect ("if Google shows X, redo step N").
- **Check what we promise.** The connection check reads Calendar only today; after Connect it also reads Gmail and Drive
  and reports each.
- **Fewer decisions.** The flow suggests the way from the owner's email (Gmail → personal; a domain listed in
  `organisations` → organisation; else create), with "I already have a client" (colleague) behind it.
- **Before consent, say what will happen**: the personal-app warning and how to pass it, and that the browser will then
  fail to open `127.0.0.1`, with the paste field already visible. Errors link to named steps (ids, not numbers), so
  renumbering never breaks help. Scopes stay in one place (`console_scopes`, equal to the connection's `SCOPES`; a check
  keeps them equal).
- **Connect from a public IP.** The paste-back of the redirected loopback address exists; the walk checks what the user
  sees when the browser shows "can't connect to 127.0.0.1" and that where to paste is obvious, and fixes what it finds.

### 3. Slack with Aiden's bot

#1738 already fixed the inbound-event log and an honest `/healthz`; `SetupPaths.tsx` already creates or updates the
advanced manifest from an App Configuration Token and links the app's own pages. The remaining failure in #1735 is a DM
that never reaches the right app. Changes:

- **Match the tokens to the app.** On paste, reuse the `auth.test` and `bots.info` checks in `reach.ts`: both tokens must
  belong to the app the flow created, in one workspace. A mismatch says which token is from where.
- **Open the bot DM for them.** The pairing step gives a workspace-specific "Open the DM with @<handle>" link
  (`slack://` / `https://app.slack.com/client/<team>/<dm>` from `conversations.open` as the bot, or the app's redirect).
- **One choice, not two.** Someone who picks "DM Aiden in Slack" gets the bot flow directly; read-as-you consent is
  offered after pairing, not before, and pairing works without it.
- **Report what we observe, separately from what to check**, and only when pairing stalls (no event within ~60 s of
  showing the code). The pairing UI shows observed state (token valid, socket
  connected, events received since pairing started: none / some from others / some from you) and, apart from it, the
  likely causes to check (Messages Tab, `message.im` subscription, admin approval). A missing event can't name its cause,
  so the UI doesn't pretend to.
- **One listener per token.** Two Socket Mode consumers on one token split events. The walk checks that an apply or
  restart never leaves two slack-live sockets connected; if it can, the drain closes the old socket first.
- The #1735 root cause is reproduced on the walk; anything left beyond #1738 is fixed at its source.

### 3b. The first answer

The launch acceptance test is "Aiden answered me", not "the first screen loaded". After account, authenticator and
recovery key, Welcome leads with **Ask Aiden** in the existing board conversation once a model is set up (the model step
itself belongs to the plan sign-in session: Welcome links to it, unchanged), with one sendable starter ("What can you
help me with before I connect anything?"). Google, Slack and teammates are offered after the first reply. Changes stay in
`Welcome.tsx`; nothing in the model card.

### 4. Install bugs

- **#1749.** The kernel reads `.env` itself (`kernel/src/env.ts`, also at the reported pin), so the systemd unit is not
  the cause. Likely cause: containers take `BOARD_LAN_URL`/`AIDENHQ_ADMIN_URL` from compose at creation
  (`compose.yaml`, module `env:`), and a URL change in setup doesn't recreate them; or the kernel had started before setup
  wrote the URL. The builder reproduces it, fixes the cause, and adds the check the issue asks for: in public mode, setup
  refuses to report success when the admin origin the live kernel returns isn't `https://<public ipv4>:8446` (a loopback
  host means the live service didn't get the config), and says which service is stale.
- **#1753.** Docs give `node -e "fetch(…)"` equivalents for every in-container check (`docs/setup.md`, module READMEs),
  matching the images' own HEALTHCHECKs. No curl added to images.
- **#1754.** One compiled door predicate (gate.json has a `door: true` host, from `share` declarations; no module named
  in the kernel) drives all three front doors: Caddy's 8447 site, the public firewall's 8447 rule, and tailscale's
  `serve --https=8447`. Today `host-serve.ts door` turns tailscale's on but never off when the last door goes, and
  `prune` keeps the gate upstream: fix both. The root-owned firewall unit (`RemainAfterExit=yes`, so a plain start doesn't
  rerun it) is restarted by a path unit when the predicate's file changes. Adding and removing the last door is tested in
  Lima, including the listener and the nftables rules.

### 5. The walk

- **Now (no cloud spend, owner 2026-11-28):** local Ubuntu 24.04 VMs on the Mac (Lima), run as root with the one-click
  script (minus public HTTPS: exposure local for the walk, and one run in one-click mode to see it fail cleanly with no
  public IP). It proves: the script, install, the service-user choice (with and without an existing UID-1000 user), the
  preset token, the first-run page, the guide page's link and retry text, door add/remove (#1754's rules), Google and
  Slack connect, #1753.
- **Can't prove locally:** public HTTPS, the IP certificate, #1749 in public mode, #1754, the browser-made link against a
  real IP. These wait for the Hetzner round.
- **Final round (owner's Hetzner token, later):** a Hetzner Cloud server from the real template and guide, with the
  candidate release's installer, end to end; deleted after.
- Connect walks need a throwaway Slack workspace and a Google account (asked with the Hetzner token).

### 6. The Google verification note

A separate note (not in the product repo): what verifying a shared OAuth client for Gmail's restricted scopes takes, so the
owner can decide when to start #1573. Covers: brand verification and domain ownership, the scope justification and demo
video, the CASA security assessment (tier, assessor, cost range, annual renewal), the data handling requirements (Limited
Use), timeline, and what in the product would change (a broker that exchanges and refreshes codes; tokens stay on each
instance). Sources: Google's current docs, cited.

## Delivery

1. **AidenHQ PR** (`feat(setup): one-click setup token, guided Google and Slack, install fixes`): preset setup token and
   its acknowledgement, the front-door wait fix, Google and Slack flow changes, #1749, #1753, #1754, walk fixes, this
   spec. Gets the `ship` label once the local walk passes and it's final: everything in it is safe on main alone (no
   template calls it yet).
2. **aidenhq-distro PR, installer half** (`feat(installer): one-click mode and service-user choice`): `--one-click`,
   `--setup-token-hash`, the UID-1000 preflight, no local fallback in one-click. Merges after (1) so a candidate release
   can carry both.
3. **Candidate release → Hetzner walk → graduation.**
4. **aidenhq-distro PR, guides** (`feat(site): one-click server guides for Hetzner, DigitalOcean and Hostinger`): the
   script, the one guide page with three provider inserts. Opened as a draft; `ship` label after graduation, so a live guide never calls an
   installer without `--one-click`.
5. The Google verification note, as a separate doc for the owner.

## Left to the builder

- Op naming for the preset token; how `install.sh` detects support.
- Exact provider plan names, prices and screenshots, from the providers' current pages.
- Copy, within the product's UI rules (`CLAUDE.md` Conventions, `docs/design/` look).
