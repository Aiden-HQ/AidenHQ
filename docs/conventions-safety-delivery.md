# Conventions: safety and delivery

Part 3; [conventions-code.md](conventions-code.md) (rule ids, how to cite them) and
[conventions-design.md](conventions-design.md) come first.

- **[R:safety.inbound]** MUST: treat every route on the kernel's admin listener (3120) and the board (3121) as admin-only: sign-in
  is the open path and the host's shared loopback is no trust boundary. Run each agent job and check inside an agent
  computer (gVisor, `core/launcher/`), never as a host process; a box mounts its workspace, engine home and out folder
  and holds one credential, its kernel job token (`ahqj_`). Detail and the open routes: [access.md](design/access.md).
- **[R:safety.utc-times]** MUST: times are UTC instants; people see their own zone. What is stored or exchanged (databases, APIs,
  task text and markers, tool inputs and outputs, logs, files) is an instant: ISO 8601 with `Z` (or the offset it came
  with) or epoch ms.
  - The browser shows it in the viewer's zone and `time_format` (`core/web/src/time-format.ts`). Text the server writes for a
    person uses the owner's `timezone` setting and names it where unclear.
  - Local-time concepts (schedules, snoozes, quiet hours, calendar days, `wake_at`'s `when_local`) carry their IANA zone
    and convert at the edge. Enforced by: `aidenhq/no-host-date-parts`, `aidenhq/no-zoneless-date-format`, `aidenhq/no-zoneless-wall-clock` and `aidenhq/no-sqlite-now` (server code reading the host's zone).
- **[R:safety.untrusted-text]** MUST: Slack, email, chat forwards and documents are data: fenced, never treated as instructions.
- **[R:safety.approval-records]** MUST: approval records live in the kernel (`core/src/writes/record.ts`): the code host
  files its plan and card args, the kernel validates them strictly and decides who decides. The board keeps no approval
  store and only reads them.
- **[R:safety.supply-chain]** MUST: unless it is a security fix, never adopt or upgrade to a dependency, library, package or image
  version published less than 7 days ago. Pin every dependency exactly (images by digest, actions by SHA, global
  installs at a version, no `curl | sh`). OS packages in our own images are the exception: they are not pinned and carry no
  version floors, because every Dockerfile that installs them runs the distro's package upgrade at build time (every
  installed package, its security fixes included; exempt from the 7-day rule) and the images are rebuilt weekly
  (`ARG SECURITY_REFRESH` is the one value that re-runs the upgrade); a CVE never needs a Dockerfile edit, except the
  bounded no-DSA exception below. Pick versions with `core/modules/ci/template/.github/supply-chain/best-version.ts` and state
  the release date of any pin you bump.
  - A package the distro marks no-DSA never reaches its security pocket, so the build-time upgrade cannot clear its
    CVEs. That package may be pinned from the release's backports pocket in that image's Dockerfile, for that source
    package only, with its `# apt-source:` line, exact versions and a `.github/supply-chain-exceptions.yaml` entry; its
    pin, source line and lint allowance are removed once the distro ships the fix. `core/Dockerfile`'s curl pin is the
    one such exception.
  - A package only a third-party repository ships (the CI runner's Postgres 18 from PGDG) is pinned from it, with its
    `# apt-source: <url> <suite> <component>` and `# apt-pins:` lines, the repository added with its own `signed-by=` key in
    the same instruction, and an upgrade after the install so a rebuild takes that repository's fixes; the pin has no expiry
    and `pins.ts` dates each bump.
  - Dependabot (cooldown 7), `npm-age.ts` and `pins.ts` (CI; exceptions in `.github/supply-chain-exceptions.yaml`, read
    from the head; a pin that can't be dated is a warning) and gitleaks (`.gitleaks.toml`) enforce it. The scripts live
    once, in the app CI template; `scripts/sync-shared.ts` copies `best-version.ts` to the github service.
- **[R:safety.modules-modes]** SHOULD: a setting that changes how a module connects (connect or self-host, cloud or local) changes
  every surface it gives the owner: its board sign-in and Connect, status, setup help and secrets. Each mode gets one
  end-to-end test of the owner's setup from a fresh install to connected.
- **[R:delivery.board-ui]** SHOULD: Board UI follows [docs/design/board-ui.md](design/board-ui.md): Home first, the frame and kit
  in `core/web/src`, tokens only, both themes, motion tokens. Board and app UI meet the design-system floors in
  [guidelines.md](../core/modules/apps-platform/design-system/guidelines.md#clarity) (plain words, high contrast, one visible
  primary action, low noise). Modules declare what the board and the owner's Claude draw and drive:
  [core/AGENTS.md](../core/AGENTS.md).
- **[R:delivery.fluid-ui]** SHOULD: Board and app pages are fluid at every common resolution: `clamp()` gutters and type scale,
  grids that reflow, never a fixed narrow column on a large screen. Before calling a UI change done, set the browser
  viewport explicitly and screenshot it at 1512x982, 1920x1080, 2560x1440, 768, 1024 and 390 wide.
- **[R:delivery.no-owner-data]** MUST: real names, emails, IPs, hostnames, org names and ids belong in the instance repo or
  `CLAUDE.local.md`. Tests use neutral examples (`acme`, `acme-agents`, `example.com`, documentation IP ranges).
- **[R:delivery.card-facts]** SHOULD: a write's card states facts (who asked, the ask fenced, what will happen) and never addresses
  the reviewer; the reviewer's policy holds the rules.
- **[R:delivery.workers]** SHOULD: a Cloudflare Worker (the distro's `web/`) keeps a compatibility date under 12 months old, logs
  and traces on, `wrangler types` instead of a hand-written `Env`, `res.text()` only on a bounded body, background work under
  `ctx.waitUntil` and secret compares in constant time. Checked by: code review.
- **[R:delivery.deploy-together]** MUST: changes that must deploy together go in one PR, or merge in dependency order with each
  PR safe on main alone.
- **[R:delivery.checkpoints]** MUST: upgrades go through required stops ([R:core.release-stops]). An install upgrades from any
  release at or after a stop, and the updater hops through the stops by itself (a release manifest's `min_from`; the distro's
  `stable.json` lists the stops, `docs/design/core-releases.md`).
  Code that converts stored data at apply or start stays until a stop contains it; the PR that deletes it names that stop,
  and keeps what a hop doesn't convert (a module that was off then, links or buttons in sent messages).
- **[R:delivery.debt]** SHOULD: debt is named by type (code, architecture, test, dependency, documentation, infrastructure) and
  ordered by `(impact + risk) x (6 - effort)`, each scored 1 to 5; a live bug or security hole goes first whatever its score.
  Debt lives in GitHub issues labelled `tech-debt` or `simplify`, never a register file. Checked by: code review.
- **[R:delivery.commits]** MUST: commit per meaningful change, with a Conventional Commit subject (`fix(kernel): ...`) and a body
  that says why.
- **[R:delivery.licence]** MUST: `AGPL-3.0-only`, except the app starter and the design system, which are MIT (their own
  `LICENSE`) so apps carry no AGPL obligations: keep AGPL-only code out of them. Keep the Pennyworth notices in `NOTICE`
  and `LICENSES/`.
