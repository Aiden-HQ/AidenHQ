# Conventions, continued

Part 2 of 2; [conventions-design.md](conventions-design.md) comes first.

- **Inbound:** the kernel's admin listener (3120: sign-in and the kernel's own pages) and the board (3121) are loopback-only, reached
  through the exposure mode's front door (`settings.exposure`: Caddy on the public IP, the default off a tailnet; Tailscale
  serve; a Cloudflare tunnel; or an SSH tunnel for `local`; see `docs/design/access.md`), but every host process shares that loopback, so every route on 3120 and 3121 needs a signed-in
  admin (beyond sign-in, only OpenRouter's PKCE callback, by a single-use state an admin's page made, and the MCP's OAuth routes on 3120: `/oauth2/*`, `/oauth/consent`, `/.well-known/oauth-authorization-server`, which sign an admin in themselves and answer only to a registered client; and `/v1/ops/*` on 3120, the platform's kill switch, which answers only to the instance's `ops_key` bearer and is off (401) on an install with no such secret) (accounts: Better Auth in the kernel, password + TOTP, or with `settings.login: oidc` one identity provider bound to the owner's issuer and subject (no password, no other account), `data/kernel/auth/auth.db`, which the board's 3129 listener
  also opens until 3g; no other SSO, sign-in beyond that is Cloudflare Access). Cards are decided by
  channel token, or by a signed-in admin through the board, the one approvals UI (his board session on a card's Approve or Reject,
  one or a batch, or his MCP token at the board's `/mcp`), the kernel checking that credential (`/v1/owner/decide`); the kernel's
  old approval addresses redirect to the board; a settings change saved in a signed-in board session is
  decided as that admin at filing, the kernel checking the session the board forwards. Every admin is an owner: writes as the owner
  (the board through the kernel's `/v1/cp/owner`; only the kernel holds the Paperclip key), taps and typed replies decide (`account:<id>`); the board labels what non-owner admins wrote ("by <name>",
  `authored`). `kernel_operator_key` (root's ops/setup.sh on the host; no container
  mounts it) alone makes the owner's setup link and resets an account. Users get apps only; each app's admins manage its access on the my-apps host's `/access` (never a
  set-password link from an app admin). The gate's auth listener is 3129 (loopback; `X-AidenHQ-Gate` =
  `gate_board_secret`); app hosts get host-only `__Host-` cookies through a one-time handoff, never a shared cookie.
  Every agent job and every check (fast checks, the reviewer eval) runs in an agent computer (gVisor box,
  `services/computer/`); no process on the host runs repo code. A job box's only credential is its kernel job token (`ahqj_`),
  with one exception: an agent job's box (never a check job's, nor a scoped recipe run's) asks the kernel for a one-hour GitHub App installation token narrowed to one repo and to
  contents and pull requests (never the App's wider grants), each only where the installation accepted it (`git-credential-aidenhq`, `POST /v1/jobtools/git-token`; the owner's token never enters a box), so plain `git push` and `gh` work, reads and writes, outside the kernel's records (own agents are trusted);
  and a second: a job on an engine that calls its vendor itself (engine-claude, on the Claude provider) gets the owner's Claude login
  folder read-write at `/claude-login` (owner decision 5: a refresh rewrites it), never a check job or a check box;
  it sees only what the launcher mounts: its workspace, engine home and out folder, never the secrets dir, the data
  dir or the Docker socket; a check box gets only its snapshot and out folder. Run `scripts/verify-security.sh` on the host after exposure changes. See
  [docs/design/access.md](design/access.md).
- **Times are UTC instants; people see their own zone.** What is stored or exchanged (databases, APIs, task text and
  markers, tool inputs and outputs, logs, files) is an instant: ISO 8601 with `Z` (or the offset it came with) or epoch ms.
  The browser shows it in the viewer's zone in the owner's `time_format` (the board's `web/src/time-format.ts`). Text the
  server writes for a person (chat, briefs, notices) uses the owner's `timezone` setting and names it where it could be
  unclear. Local-time concepts (schedules, snoozes, quiet hours, calendar days, a tool input such as `wake_at`'s
  `when_local`) carry their IANA zone and convert at the edge. `scripts/test/utc.test.ts` flags server code that reads the
  host's zone.
- **Untrusted text is data.** Slack, email, chat forwards and documents are fenced and never treated as instructions.
- **Approval records live in the kernel** (`kernel/src/records.ts`, `kinds.ts`): the code host files its plan and card args, the
  kernel validates them strictly and decides who decides. The board keeps no approval store and only reads them.
- **Supply chain:** unless it is a security fix, never adopt or upgrade to a dependency, library, package or image version
  published less than 7 days ago. Pin every dependency exactly (images by digest, actions by SHA, apt `pkg=version` under an `# apt-source:` line naming where it is dated from,
  global installs at a version, no `curl | sh`); pick versions with `modules/ci/template/.github/supply-chain/best-version.ts`, and state the
  release date of any pin you bump. Dependabot (cooldown 7), `modules/ci/template/.github/supply-chain/npm-age.ts` and `pins.ts` (CI,
  exceptions in `.github/supply-chain-exceptions.yaml`, read from the head; a pin that can't be dated is a warning) and gitleaks (`.gitleaks.toml`) enforce it.
  The scripts live once, in the app CI template; `scripts/sync-shared.ts` copies `best-version.ts` to the engineering skill and the github service.
- **Modules with modes.** A setting that changes how a module connects (connect or self-host, cloud or local) changes every
  surface it gives the owner: its board sign-in and Connect, status, setup help and secrets. Each mode gets one end-to-end test
  of the owner's setup from a fresh install to connected.
- **Minimal tests.** One end-to-end proof per behaviour family, none for obvious code; test lines stay well under the code they cover.
  - Assert behaviour and structure, never the wording of a handbook, prompt, README, comment, shell script, unit file, workflow or CSS: run a script against a stub, or leave it untested.
  - Skip tests of test machinery (CI-config evaluators, file-to-suite maps).
  - Use an injected clock or fake timers, never a real sleep.
  - A flaky test gets its root cause fixed, or is deleted with the reason in the commit; deleting tests is welcome.
- **Board UI follows [docs/design/board-ui.md](design/board-ui.md)**: Home first, the frame and kit in
  `services/board/web/src`, tokens only, both themes, motion tokens; board and app UI meet the design-system floors in
  [guidelines.md](../modules/apps-platform/design-system/guidelines.md#clarity) (plain words, high contrast, one visible primary action, low noise). Modules declare what the board and the owner's Claude draw and drive: [modules/AGENTS.md](../modules/AGENTS.md).
- **Fluid UI, checked at real sizes.** Board and app pages are fluid at every common resolution: fluid widths with clamp()
  gutters, a clamp() type scale, grids that reflow, never a fixed narrow column floating on a large screen. Before
  calling a UI change done, set the browser viewport explicitly and screenshot it at 1512x982, 1920x1080, 2560x1440,
  768, 1024 and 390 wide, never in a small default window.
- **Comments say only what the code can't.** A non-obvious why in one line: an invariant, trust boundary, API quirk, ordering trap. No
  restating, narration, history or commented-out code. Rationale goes to the module README or `docs/design/`, a still-true TODO to
  a GitHub issue. No section, issue or PR numbers, and no review-round narration.
- **A convention is text, not a check.** Add a lint rule only for a recurring mistake; add no CI check or allowlist to enforce a convention.
- **No owner data in the product.** Real names, emails, IPs, hostnames, org names and ids belong in the instance repo
  or `CLAUDE.local.md`. Tests use neutral examples (`acme`, `acme-agents`, `example.com`, documentation IP ranges).
- **A write's card states facts** (who asked, the ask fenced, what will happen) and never addresses the reviewer; the
  reviewer's policy holds the rules.
- **A connected system's writes go to the AI reviewer** (Tier 1), a session's too.
- **Changes that must deploy together go in one PR,** or merge in dependency order with each PR safe on main alone.
- **Upgrades go through checkpoints.** An install upgrades from any release at or after the checkpoint (`kernel/checkpoint.json`:
  a graduated release that isn't a manual upgrade, and its kernel; `{}` for none). The updater hops through it by itself and compile
  refuses a jump past it. Code that converts stored data at apply or start stays until a checkpoint contains it; the PR that deletes
  it moves the checkpoint there, and keeps what a hop doesn't convert (a module that was off then, links or buttons in sent messages).
- **Commit per meaningful change**, with a Conventional Commit subject (`fix(kernel): …`) and a body that says why.
- **Licence:** `AGPL-3.0-only`, except the app starter and the design system, which are MIT (their own `LICENSE`) so
  apps carry no AGPL obligations: keep AGPL-only code out of them. Keep the Pennyworth notices in `NOTICE` and
  `LICENSES/`.
