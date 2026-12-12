# Simplification: the target shape of each area

The shape the code is held to, so later work extends it instead of drifting. Each area names its one owner of state, the
seams that stay and the rule that holds them. Detail lives in the area docs; rules in `docs/conventions-*.md`
([R:design.deep-modules], [R:design.one-owner-state], [R:design.locality], [R:design.one-way]). Nothing here is a size or
ratio budget: a change is judged by whether it keeps one path per concern and a small interface over much behaviour.

## How a change is judged

- A special case, a second path, a shallow wrapper (one caller, no hidden complexity) or a file past 1,000 lines is a review
  finding ([R:design.generic-core], [R:design.one-way], [R:code.reader-load]) for any reviewer who applies the conventions. The
  native code-review engines run no prompt of ours and load no repo guidance (a PR's text is untrusted), so the conventions
  bind authors and builder agents, and a check enforces whatever can be checked.
- A refactor is pinned by a flow test that passes before and after ([R:code.refactor-pin]); a repeated correction becomes a
  check ([R:code.corrections-become-checks]); tests are flows on a real Postgres ([R:code.seam-tests]).
- Debt is named by type and ordered by `(impact + risk) x (6 - effort)` ([R:delivery.debt]), in GitHub issues.
- `scripts/audit/evidence.sh` reruns the audit's counts (files, tests, hotspots, co-change, clones, special cases) on demand or
  quarterly. It is a cheap check, not a gate.

## Areas

- **Module host and SDK** ([models-and-tools](models-and-tools.md), `core/AGENTS.md`). A module is a manifest plus code that
  reaches the kernel only through the SDK ([R:core.modules-through-sdk]); one admission path loads, refuses or starts every
  module, and the SDK helpers (backoff, delivery, repo refs, feed sources) are the toolbox official, local and third-party
  modules share. The module API is SemVer ([R:design.module-api]); a breaking major translates old shapes at load where
  mechanical and otherwise refuses with the named fix.
- **Sources and events** ([sources](sources.md), [events-and-delivery](events-and-delivery.md)). One writer per source, one
  transaction per page ([R:core.page-transaction]); readers subscribe to the event log, never a second poller
  ([R:design.event-log]). A connected live feed makes polling a backstop. Subscriber effects are keyed by position, so a
  handler that is a pure function of its event keeps no record table.
- **Runtime and work** ([work](work.md), [models-and-tools](models-and-tools.md)). The agent loop is the attempt body with
  every effect in a durable step ([R:core.loop-steps], [R:core.step-contract]); every tool call passes `policy.authorize`
  ([R:core.policy-one-check]); lifecycles are pure reducers over a transition table ([R:core.functional-core],
  [R:core.transitions]).
- **Updater and release** ([updater-and-release](updater-and-release.md), [core-releases](core-releases.md)). One engine
  (`runUpgrade`, `resume`, `repair` over a `Host`) upgrades every server; required stops are the only conversion points
  ([R:core.release-stops], [R:delivery.checkpoints]). Supported hosts are Ubuntu 24.04, Ubuntu 26.04 and Debian 13; releases
  graduate on one distro, the others get at most a weekly non-blocking fresh install. The image scan blocks a cut only on a
  known-exploited finding.
- **Apps** ([apps-platform](apps-platform.md), [app-deploys](app-deploys.md), [app-doors](app-doors.md)). One door for
  non-browser callers (the gate's pass door, holding the apps-only signing key), one rollout path, one image path (digest-pinned
  images, or built from the repo on the host's BuildKit).
- **Board** ([board-ui](board-ui.md)). Every JSON route is a row of `ROUTES` ([R:core.board-contract]); one live stream per
  tab ([R:core.live-updates]); the web calls the kernel through one fetch wrapper. UI follows the design-system floors
  ([R:delivery.board-ui]) and the React rules ([conventions-web](../conventions-web.md)).
- **Sandbox and code** ([sandbox-and-checks](sandbox-and-checks.md), [sandboxing](sandboxing.md)). A sandbox's state is one
  row ([R:core.sandbox-one-record]); an agent run, a check and a coding session share one box path; no vendor credential
  enters a box ([R:core.box-no-credentials]).
- **Code review and Ship** ([code-review-module](code-review-module.md), [code-and-ship-modules](code-and-ship-modules.md)).
  Three engines, each running its vendor's native reviewer (Codex `exec review`, Claude Code `/code-review`, codegenie's own
  mode). Ship merges once the base branch's required checks (or, where none can be read, every check that reported) and the
  AI review are green.
- **Vault** ([vault](vault.md), [master-key](master-key.md)). Secrets are encrypted once under one data key; the server key
  and the owner's password (or a recovery code) each wrap that key, so a password change re-wraps only the key.

## New installs

A fresh install runs the default bundle with every connection waiting for its sign-in; nothing in the shape above assumes the
owner's own instance.
