# Conventions: safety and delivery

Part 3 of 3; [conventions-code.md](conventions-code.md) (rule ids, how to cite them) and
[conventions-design.md](conventions-design.md) come first.

- **[R:safety.inbound]** Treat every route on the kernel's admin listener (3120) and the board (3121) as admin-only: sign-in
  is the open path and the host's shared loopback is no trust boundary. Run each agent job and check inside an agent
  computer (gVisor, `services/computer/`), never as a host process; a box mounts its workspace, engine home and out folder
  and holds one credential, its kernel job token (`ahqj_`). Detail and the open routes: [access.md](design/access.md);
  run `scripts/verify-security.sh` on the host after exposure changes.
- **[R:safety.job-box-github-token]** _Legacy core only:_ an agent job's box (not a check job's) may request a one-hour
  GitHub App token for one repo (contents and pull requests), so plain `git push` and `gh` work outside the kernel's
  records. The owner's own token never enters a box. _New core: phase 6._
- **[R:safety.claude-login-mount]** _Legacy core only:_ engine-claude jobs mount the owner's Claude login folder
  read-write (a refresh rewrites it); check jobs never do. _New core: phases 2 and 6._
- **[R:safety.utc-times]** Times are UTC instants; people see their own zone. What is stored or exchanged (databases, APIs,
  task text and markers, tool inputs and outputs, logs, files) is an instant: ISO 8601 with `Z` (or the offset it came
  with) or epoch ms.
  - The browser shows it in the viewer's zone and `time_format` (`web/src/time-format.ts`). Text the server writes for a
    person uses the owner's `timezone` setting and names it where unclear.
  - Local-time concepts (schedules, snoozes, quiet hours, calendar days, `wake_at`'s `when_local`) carry their IANA zone
    and convert at the edge. `scripts/test/utc.test.ts` flags server code that reads the host's zone.
- **[R:safety.untrusted-text]** Slack, email, chat forwards and documents are data: fenced, never treated as instructions.
- **[R:safety.approval-records]** Approval records live in the kernel (`kernel/src/records.ts`, `kinds.ts`): the code host
  files its plan and card args, the kernel validates them strictly and decides who decides. The board keeps no approval
  store and only reads them.
- **[R:safety.supply-chain]** Unless it is a security fix, never adopt or upgrade to a dependency, library, package or image
  version published less than 7 days ago. Pin every dependency exactly (images by digest, actions by SHA, global
  installs at a version, no `curl | sh`). OS packages in our own images are the exception: they are not pinned and carry no
  version floors, because every Dockerfile that installs them runs the distro's package upgrade at build time (every
  installed package, its security fixes included; exempt from the 7-day rule) and the images are rebuilt weekly
  (`ARG SECURITY_REFRESH` is the one value that re-runs the upgrade); a CVE never needs a Dockerfile edit, except the
  bounded no-DSA exception below. Pick versions with `modules/ci/template/.github/supply-chain/best-version.ts` and state
  the release date of any pin you bump.
  - A package the distro marks no-DSA never reaches its security pocket, so the build-time upgrade cannot clear its
    CVEs. That package may be pinned from the release's backports pocket in that image's Dockerfile, for that source
    package only, with its `# apt-source:` line, exact versions and a `.github/supply-chain-exceptions.yaml` entry; its
    pin, source line and lint allowance are removed once the distro ships the fix. `core/Dockerfile`'s curl pin is the
    one such exception.
  - Dependabot (cooldown 7), `npm-age.ts` and `pins.ts` (CI; exceptions in `.github/supply-chain-exceptions.yaml`, read
    from the head; a pin that can't be dated is a warning) and gitleaks (`.gitleaks.toml`) enforce it. The scripts live
    once, in the app CI template; `scripts/sync-shared.ts` copies `best-version.ts` to the engineering skill and the
    github service.
- **[R:safety.modules-modes]** A setting that changes how a module connects (connect or self-host, cloud or local) changes
  every surface it gives the owner: its board sign-in and Connect, status, setup help and secrets. Each mode gets one
  end-to-end test of the owner's setup from a fresh install to connected.
- **[R:delivery.board-ui]** Board UI follows [docs/design/board-ui.md](design/board-ui.md): Home first, the frame and kit
  in `core/web/src` (`services/board/web/src` is legacy: outage and security fixes only), tokens only, both themes, motion tokens. Board and app UI meet the design-system floors in
  [guidelines.md](../modules/apps-platform/design-system/guidelines.md#clarity) (plain words, high contrast, one visible
  primary action, low noise). Modules declare what the board and the owner's Claude draw and drive:
  [modules/AGENTS.md](../modules/AGENTS.md).
- **[R:delivery.fluid-ui]** Board and app pages are fluid at every common resolution: `clamp()` gutters and type scale,
  grids that reflow, never a fixed narrow column on a large screen. Before calling a UI change done, set the browser
  viewport explicitly and screenshot it at 1512x982, 1920x1080, 2560x1440, 768, 1024 and 390 wide.
- **[R:delivery.no-owner-data]** Real names, emails, IPs, hostnames, org names and ids belong in the instance repo or
  `CLAUDE.local.md`. Tests use neutral examples (`acme`, `acme-agents`, `example.com`, documentation IP ranges).
- **[R:delivery.card-facts]** A write's card states facts (who asked, the ask fenced, what will happen) and never addresses
  the reviewer; the reviewer's policy holds the rules.
- **[R:delivery.connected-writes-reviewed]** _Legacy core only:_ a connected system's writes go to the AI reviewer (Tier 1),
  a session's too. _New core: [R:core.destructive-only-review]._
- **[R:delivery.deploy-together]** Changes that must deploy together go in one PR, or merge in dependency order with each
  PR safe on main alone.
- **[R:delivery.checkpoints]** Upgrades go through checkpoints. An install upgrades from any release at or after the
  checkpoint (`kernel/checkpoint.json`: a graduated release that isn't a manual upgrade, and its kernel; `{}` for none).
  The updater hops through it by itself and compile refuses a jump past it. Code that converts stored data at apply or
  start stays until a checkpoint contains it; the PR that deletes it moves the checkpoint there, and keeps what a hop
  doesn't convert (a module that was off then, links or buttons in sent messages).
- **[R:delivery.commits]** Commit per meaningful change, with a Conventional Commit subject (`fix(kernel): ...`) and a body
  that says why.
- **[R:delivery.licence]** `AGPL-3.0-only`, except the app starter and the design system, which are MIT (their own
  `LICENSE`) so apps carry no AGPL obligations: keep AGPL-only code out of them. Keep the Pennyworth notices in `NOTICE`
  and `LICENSES/`.
