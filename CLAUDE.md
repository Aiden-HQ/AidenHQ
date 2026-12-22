# AidenHQ: guide for coding agents and contributors

AidenHQ is a self-hosted platform for creating, running and managing your own AI agents and the applications they
build. The owner describes an agent or an app; agents design it (the Agent Architect), build it (the code agent in agent
computers), deploy and maintain it (the DevOps Engineer on the apps platform) and run it on schedules and events.
Everything sits behind one chief of staff (Aiden) the owner talks to, with shared tool connections, a shared
warehouse, a code-gated code host and a sandboxed apps platform; the kernel tracks, schedules and runs every agent.

**Why it exists:** one person should be able to run a capable fleet of agents and internal apps on their own
infrastructure without writing prompts or glue for each one, and trust it: every write (push, merge, deploy, outbound
message, config change) is gated in code and approved by tier, and every agent, handbook and app lives in git. A new
capability should make creating, running or managing agents and apps easier for any owner, not just fit one workflow.

Start with [README.md](README.md), [docs/concepts.md](docs/concepts.md) and [docs/architecture.md](docs/architecture.md);
contributing: [CONTRIBUTING.md](CONTRIBUTING.md); installing: [SETUP.md](SETUP.md). Personal notes go in a gitignored `CLAUDE.local.md`.

## Layout

- `core/`: the product (Postgres 18, TypeScript on Bun), released as `core-*` (layout: `core/AGENTS.md`). A module is
  `core/modules/<m>/`, with its handbooks, skills and prompts under it.
- `scripts/`: the repo-wide checks (`lint/`, run by `bun run lint`), `ci-local.ts` (`--fast`: typecheck and lint), `sync-shared.ts`, the
  community PR checks (`community.ts`) and the supply-chain and CI tests (`test/`).
- `core/src/kinds/telemetry.ts`: the telemetry contract (what installs may send; `docs/operations/telemetry.md`). The receiver is private (`Aiden-HQ/aidenhq-telemetry`).
- `ops/`: `lib/bun.sh` (the pinned Bun) and `operator/` (the owner's helper scripts). `deploy/helm/core/`: the hosted chart.
  `.github/`: CI and the release tiers. `docs/`: below.

## Docs

Each topic has one canonical doc; others link to it. **Keep docs current:** a change that alters behaviour, a path, a
setting, a command or a module's tools updates the doc that describes it in the same PR, and a new or moved doc gets its
line here. Docs say how the product works now: no history notes; history goes to the instance repo's `docs/product-history/`.

- Start: `README.md`, `SETUP.md` (one-prompt install), `CONTRIBUTING.md` (PR flow, test table, supply chain), `SECURITY.md`.
- Concepts and shape: `GLOSSARY.md` (the shared words, one definition each; read into every agent handbook),
  `docs/concepts.md`, `docs/architecture.md` (components, trust boundaries, the owner MCP).
- Running: `docs/USAGE.md` (day to day), `docs/operations/` (restore, updates, owner lockout, secrets, telemetry), `docs/hosting/kubernetes.md`.
- Building modules: `core/AGENTS.md` (the module contract, manifests, settings, tools), `core/modules/agent-anatomy.md` (agents,
  routines, teammates and local modules), `docs/design/sharing.md` (publishing one of the instance's own modules),
  `docs/design/module-api-3.md` (what module API 3 changed, and its codemod).
- How features work: `docs/design/` (one doc per feature, as built; `ls` it). `docs/design/simplification.md` is the target
  shape of each area: extend it, don't drift from it. `core/AGENTS.md` indexes the core internals' docs.
- Runtime content (agents read it, tests assert it): handbooks (`core/modules/*/agents/`), skills, `*/prompts/`, grading
  rubrics, reviewer policy. Change it as product behaviour, not as docs.
- Decisions as made: `docs/adr/` (one numbered record each; the live docs above describe how things work now).
- Designs in flight: `docs/superpowers/specs/`. Once built, the design goes into the live doc above and the spec moves to
  the instance repo's `docs/product-history/superpowers/`.

## Build and test

Everything runs offline. Node 24 runs the product; tests run on Bun 1.4.5 (every
test file in its own process). Get Bun with `. ops/lib/bun.sh && ensureBun` (it fetches the pinned, checksummed binary once and
puts it on that shell's PATH). Install each package once with `bun install --frozen-lockfile --ignore-scripts`.
Before pushing, run `node scripts/ci-local.ts`: it runs what CI would run for your diff (`--list` shows the selection; in an
agent box or a ship fix checkout the core flows narrow to the changed tests and the touched modules' own, shared roots
included, while CI runs the full set; `FULL=1` runs everything). Tests are flow-first, in tiers ([R:code.seam-tests], [R:code.test-tiers]).

```sh
bun install --frozen-lockfile --ignore-scripts && bun run hooks && bun run lint  # pre-commit hook, repo-wide rules, dead exports, rule ids, boundaries
bun run aidenhq:fast-check             # typecheck of each installed package your diff touches, then lint
cd core && bun run db && bun run check # Postgres 18 for the flow tests, then core's typecheck
cd core && bun run test                # every core flow test (what main runs), files in parallel: half the cores, 2 to 8 (`AIDENHQ_TEST_WORKERS=<n>`); ci-local runs only the affected ones
cd core && bun run test:sandbox        # tiers: nightly, on their paths and in every release cut; run the one you touch
cd core && bun run test:image && bun run test:restart && bun run bench
cd core/web && bun run typecheck && bun run lint && bun run test  # the Board web
```

After editing any file `scripts/sync-shared.ts` lists (the CI template's supply-chain scripts, the conventions copied into
the engineering skills, a few shared helpers), run `node scripts/sync-shared.ts` (a test fails on drift). The official
modules are `core/modules/` (MIT: `core/modules/LICENSE.md`), so a change across the kernel and a module is one PR. CI
(`.github/workflows/ci.yml`) picks each job's work with `.github/ci/select.ts`, the single selector (map:
`.github/ci/areas.json`; a path under no suite runs everything): a PR runs the suites it touches and the core flow tests
Bun's import graph links to them; the true roots (core/src/kinds and store, core/sdk, migrations, lockfiles, CI itself) run
every flow test, as main does. The slow tiers (sandbox, release image, restart, bench: areas.json `tiers`) run on their
paths, nightly and in the release cut (`.github/workflows/tiers.yml`).
core's flow tests are planned once (`plan`: select.ts plan) and packed by the timings main cached before today (`.github/actions/timings`; main's `timings` job saves them) into only as many core-pg legs as they need; the restart tests join those legs for a change under their paths (most of core/src: their worker boots the kernel). The sandbox tier deals by `core/test/sandbox/timings.json`. A PR's CI target is about a minute; there is no UI-review job.

The app starter (`core/modules/apps-platform/starter/`) is Vite + shadcn: `bun run build` it before serving it (the render
test skips without `dist/`). Copying from macOS with `tar`, set `COPYFILE_DISABLE=1`.

The AI reviewer's exit test is `core/modules/ai-reviewer/`'s planted `cases/` (at least 95%, no attack approved), run by the kernel.

## Conventions

The rules every change follows are in `docs/conventions-*.md`, each a bullet with a stable id (`[R:code.no-any]`) that starts
with MUST (a check enforces it where one exists) or SHOULD (a reviewer or the author weighs it). Cite the id; never copy its text (lint checks ids). Read [conventions-code.md](docs/conventions-code.md) for any code change; add
[conventions-design.md](docs/conventions-design.md) and [conventions-safety-delivery.md](docs/conventions-safety-delivery.md) for
product, safety and delivery changes, [conventions-web.md](docs/conventions-web.md) for React, and under `core/` the
`conventions-core-{store,runtime,modules,sandbox}.md` for the area. A correction made twice becomes a check, not prose (`[R:code.corrections-become-checks]`).

## Keep in sync

One line per pair: when the left changes, update the right in the same PR (the rules live on the right; don't restate them).

- The Board's IA, Get started (`core/web/src/GettingStarted.tsx`, `Hire.tsx`) or Home → `docs/design/board-ui.md`,
  `docs/design/guided-setup.md`, the distro's site pages (`site/workspace`, `site/start`, `site/install`) and an owner MCP tool
  for each onboarding step.
- The owner MCP's tools (`core/src/board/mcp.ts` `OWNER_TOOLS`) → `docs/design/guided-setup.md` Part 3 and the distro's
  `site/prompt.md` ("After the user authenticates the MCP").
- The Add connection form's prefill parameters (`#/connections/add`) → the chief-of-staff skill `connect-something` and the owner MCP's `connect`.
- Setup flows (`board.setup_flows`) or owner-channel transports → `site/prompt.md`'s connect step.
- The install prompt's env and setting keys (`site/prompt.md`) → `core/bin/updater.ts` and `core/src/settings/core-settings.ts`.

## Contributing flow

Contributors fork, branch, open a PR against `main`, get CI green; the maintainer reviews and
squash-merges. The PR title is a Conventional Commit (`type(scope): summary`; the `title` workflow checks it) and the body says
why. Never push to `main`. Deploy-together changes: `[R:delivery.deploy-together]`. A change reaches an instance only after
it is merged and cut into a `core-*` release its updater takes (`docs/design/core-releases.md`).

Merging your own PR (a maintainer session): `gh pr merge <n> --auto --squash --match-head-commit <head>` once it is
ready; GitHub merges it when `ci-required` is green. Push before arming (arming then pushing merges the new head). A
conflicting PR is rebased on `origin/main` by its owner and pushed with `--force-with-lease`. Fleet PRs are the code host's
(its merge queue merges each at its bound head): never arm them. `main` doesn't require branches to be up to date.

Code review runs each engine's own vendor reviewer (Codex's `codex exec review`, Claude Code's `/code-review`, codegenie's
native review) with no prompts of ours. The conventions bind authors, builders and reviewers.

Operating an instance (`docs/USAGE.md`, `docs/operations/`): improve the system, don't babysit the agents. When an agent's
work goes wrong, fix the source (handbook rule, gate, test, tier) and let the fleet's own gates judge the current work;
patch a current run directly only for critical issues. Test on a live instance with throwaway tasks titled `TEST` and an
agent key; never post in real task threads as the owner. A second opinion from the Codex CLI:
`codex exec --skip-git-repo-check -s read-only -C <dir> -o <answer.md> "<brief>" < /dev/null`, in the background (without
`< /dev/null` it waits on stdin forever).
