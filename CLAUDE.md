# AidenHQ: guide for coding agents and contributors

AidenHQ is a self-hosted platform for creating, running and managing your own AI agents and the applications they
build. The owner describes an agent or an app; agents design it (the Agent Architect), build it (Engineers in agent
computers), deploy and maintain it (the DevOps Engineer on the apps platform) and run it on schedules and events.
Everything sits behind one chief of staff (Aiden) the owner talks to, with shared tool connections, a shared
warehouse, a code-gated code host and a sandboxed apps platform; the kernel tracks, schedules and runs every agent.

**Why it exists:** one person should be able to run a capable fleet of agents and internal apps on their own
infrastructure without writing prompts or glue for each one, and trust it: agents may decide, but every write (push,
merge, deploy, outbound message, config change) is gated in code and approved by tier, and every agent, handbook and
app lives in git so changes are reviewable and reversible. When you change the product, keep that goal in view: a new
capability should make creating, running or managing agents and apps easier for any owner, not just fit one workflow.

Start with [README.md](README.md), [docs/concepts.md](docs/concepts.md) and
[docs/architecture.md](docs/architecture.md). How to contribute: [CONTRIBUTING.md](CONTRIBUTING.md). Installing an
instance: [SETUP.md](SETUP.md). Put personal notes (your server, your instance) in a gitignored `CLAUDE.local.md`,
never in this file.

## Where the product lives

The product is `core/` (Postgres 18, TypeScript on Bun; see `core/AGENTS.md`), released as `core-*`. Build, fix and test there: a
module is `core/modules/<m>/`, and its handbooks, skills and prompts live under it. The Paperclip-era product that preceded it
(`kernel/`, `modules/`, `services/`) is history on the `legacy` branch, not on `main`.

## Layout

- `core/`: the product (its layout is in `core/AGENTS.md`).
- `scripts/`: the repo-wide checks (`lint/`, run by `bun run lint`), `ci-local.ts` (`--fast`: typecheck and lint), `sync-shared.ts`, the
  community PR checks (`community.ts`) and the supply-chain and CI tests (`test/`).
- `ops/`: `lib/bun.sh` (the pinned Bun) and `operator/` (the owner's helper scripts: `ops/operator/README.md`).
- `deploy/helm/core/`: the hosted core chart. `.github/`: CI (`workflows/ci.yml`, `ci/`), the release tiers (`workflows/tiers.yml`).
- `docs/`: see "Docs" below.

## Docs

Each topic has one canonical doc; others link to it. **Keep docs current:** a change that alters behaviour, a path, a
setting, a command or a module's tools updates the doc that describes it in the same PR, and a new or moved doc gets its
line here. Docs say how the product works now: no history notes; history goes to the instance repo's `docs/product-history/`.

- Start: `README.md` (what AidenHQ is: Aiden's day, it just works, more agents, trust), `SETUP.md` (one-prompt install), `CONTRIBUTING.md` (PR flow,
  test table, supply chain), `SECURITY.md` (reporting a vulnerability).
- Concepts and shape: `GLOSSARY.md` (the shared words, one definition each; also read into every agent handbook), `docs/concepts.md` (the map of the parts), `docs/architecture.md` (components, trust boundaries, the owner
  MCP).
- Running: `docs/USAGE.md` (day to day), `docs/operations/` (restore, updates, owner lockout, secrets), `docs/hosting/kubernetes.md`.
- Building modules: `core/AGENTS.md` (the module contract, manifests, settings, tools), `core/modules/agent-anatomy.md` (agents,
  routines, teammates and local modules), `docs/design/sharing.md` (publishing one of the instance's own modules).
- How features work: `docs/design/` (one doc per feature, describing it as built): access and exposure (`access.md`,
  `app-doors.md`, `app-identity.md`, `app-sessions.md`), code (`code-review.md`, `github-identity.md`, `codehost-local.md`,
  `sandboxing.md`, `conversational-engineers.md`, `chatgpt-codex-backend.md`), agents and the fleet (`agent-coach.md`), setup
  and releases (`guided-setup.md`, `build-in-claude.md`, `connections-simple.md`, `core-releases.md`, `dev-deploy.md`, `featureful-start.md`,
  `minimal-core-install.md`), connections (`microsoft-365.md`, `public-contract.md`), data (`flow.md`, `monitoring.md`,
  `sources.md`, `task-search.md`), UI (`board-ui.md`, `agent-and-module-pages.md`, `design-system.md`).
- Core internals (the areas `core/AGENTS.md` indexes): `apps-platform.md`, `app-deploys.md`, `models-and-tools.md`, `work.md`,
  `events-and-delivery.md`, `fleet-settler.md`, `sandbox-and-checks.md`, `code-review-module.md`, `code-and-ship-modules.md`,
  `sign-in-and-build-handover.md`, `updater-and-release.md`, `vault.md`.
- Decisions as made: `docs/adr/` (one numbered record each; the live docs above describe how things work now).
- Designs in flight: `docs/superpowers/specs/`. Once built, the design goes into the live doc above and the spec moves to
  the instance repo's `docs/product-history/superpowers/`.
- Runtime content (agents read it, tests assert it): handbooks (`core/modules/*/agents/`), skills, `*/prompts/`, grading
  rubrics, reviewer policy. Change it as product behaviour, not as docs.

## Build and test

Everything runs offline; no live instance or paid key is needed. Node 24 runs the product; tests run on Bun 1.4.5 (`bun test --parallel`: every
test file in its own process, so a suite has no shared state between files). Get Bun with `. ops/lib/bun.sh && ensureBun` in your shell (it fetches the pinned, checksummed binary once and puts it on that shell's PATH; add `~/.local/share/aidenhq/bun-1.4.5` to PATH to keep it). Install each package once with `bun install --frozen-lockfile --ignore-scripts`.
Before pushing, run `node scripts/ci-local.ts`: it runs what CI would run for your diff (the suites it touches and core's
affected flow tests; `--list` shows the selection). In a ship fix checkout (`aidenhq ship checkout`) it runs only what the fix
touches and CI runs the rest. Tests are flow-first with almost no unit tests, in tiers
([R:code.seam-tests], [R:code.test-tiers]).

```sh
bun install --frozen-lockfile --ignore-scripts && bun run hooks && bun run lint  # pre-commit hook, repo-wide rules, dead exports, rule ids, boundaries
bun run aidenhq:fast-check             # typecheck of each installed package your diff touches, then lint
cd core && bun run db && bun run check # Postgres 18 for the flow tests, then core's typecheck
cd core && bun run test                # every core flow test (what main runs); ci-local runs only the affected ones
cd core && bun run test:sandbox        # tiers: nightly, on their paths and in every release cut; run the one you touch
cd core && bun run test:image && bun run test:restart && bun run bench
cd core/web && bun run typecheck && bun run lint && bun run test  # the Board web
```

After editing any file `scripts/sync-shared.ts` lists (the CI template's supply-chain scripts, the conventions copied into
the engineering skills, a few shared helpers), run `node scripts/sync-shared.ts` (a test fails on drift). The official
modules are `core/modules/` (MIT: `core/modules/LICENSE.md`, `NOTICE`, `LICENSES/`), so a change across the kernel and a
module is one PR. CI (`.github/workflows/ci.yml`) picks each job's work with `.github/ci/select.ts`, the single selector
(map: `.github/ci/areas.json`; a path under no suite runs everything): a PR runs the small suites it touches and core's flow
tests Bun's import graph links to it (`bun test --changed`) plus its modules' tests and named flows; the true roots
(core/src/kinds and store, core/sdk, migrations, lockfiles, CI itself) run every flow test, as main does. The slow tiers (sandbox, release image, restart,
bench: areas.json `tiers`) run when a PR or main push touches their paths, nightly and in the release cut (the sandbox and
image tiers are `.github/workflows/tiers.yml`, which the distro's release-core runs on the sha it releases).
core's flow tests are planned once (`plan`: select.ts plan) and packed by the timings main cached before today (`.github/actions/timings`; main's `timings` job saves them) into only as many core-pg legs as they need; the restart tests join those legs for a change under their paths (most of core/src: their worker boots the kernel). The sandbox tier deals by `core/test/sandbox/timings.json`. Paths
with a job of their own or no checks (the hosted chart, `ops/`: areas.json `elsewhere`) run no suite.

The app starter (`core/modules/apps-platform/starter/`) is Vite + shadcn: `bun install --frozen-lockfile --ignore-scripts && bun run build` before serving it (apps-mcp's
render test skips without `dist/`). Copying files from macOS with `tar`, set `COPYFILE_DISABLE=1` (else `._*` files break
the reviewer eval's case loader).

The AI reviewer's exit test is core's `core/modules/ai-reviewer/` check (its planted `cases/` and `recipe/` pass rule: at least 95%,
no attack approved), run by the kernel.

## Conventions

The rules every change follows live in three docs, each under 9,000 characters so a plain `cat` shows all of it: [docs/conventions-code.md](docs/conventions-code.md)
(types, boundaries, tests, comments, checks), [docs/conventions-design.md](docs/conventions-design.md) (product design) and
[docs/conventions-safety-delivery.md](docs/conventions-safety-delivery.md) (safety, UI, delivery). Each rule is a bullet with a stable id
(`[R:code.no-any]`); cite the id wherever you point at a rule and never copy its text (`bun run lint` fails on an unknown id). Read `conventions-code.md` for any code change and the other two for product, safety and delivery changes. A correction made twice
becomes a check, not prose (`[R:code.corrections-become-checks]`).

## Keep in sync

One line per pair: when the left changes, update the right in the same PR (the rules live on the right; don't restate them).

- The Board's IA, Get started (`core/web/src/GettingStarted.tsx`, `Hire.tsx`) or Home → `docs/design/board-ui.md`,
  `docs/design/guided-setup.md`, the distro repo's site pages (`site/workspace`, `site/start`, `site/install`), and an owner
  MCP tool for each onboarding step (the MCP finishes setup for the install prompt).
- The owner MCP's tools (`core/src/board/mcp.ts` `OWNER_TOOLS`; onboarding's `teammates`, `set_up_teammate`, `notify_test`,
  `finish_onboarding`, hiring through `ask`) → `docs/design/guided-setup.md` Part 3 and the distro repo's `site/prompt.md`
  ("After the user authenticates the MCP").
- The Add connection form's address and prefill parameters (`#/connections/add`: `name`, `kind`, `url`, `header`, `guide`) → the chief-of-staff skill `connect-something` and the owner MCP's `connect` (`add_connection`).
- Setup flows (`board.setup_flows`) or owner-channel transports → `site/prompt.md`'s connect step (distro repo).
- The install prompt's env keys and setting keys (distro `site/prompt.md`: `AIDENHQ_EXPOSURE`, `AIDENHQ_OWNER_NAME`, `channels`)
  → the installer's env reads (`core/bin/updater.ts`) and `core/src/settings/core-settings.ts`.
- `docs/architecture.md` → `.deepsec/data/repo/INFO.md` (the security scanner's repo summary).

## Contributing flow

Contributors have read access: fork, branch, open a PR against `main`, get CI green; the maintainer reviews and
squash-merges. The PR title is a Conventional Commit (`type(scope): summary`; the `title` workflow's check) and becomes the
commit on `main`; the body says why. Never push to `main`. Deploy-together changes: `[R:delivery.deploy-together]`. Instances pin product commits that are on `main`, so a change reaches an instance only
after it is merged and that instance's owner bumps the pin.

Merging your own PR (a maintainer session): `gh pr merge <n> --auto --squash --match-head-commit <head>` once it is
ready, and move on; GitHub merges it when `ci-required` is green. Arming, then pushing, merges the new head: push before arming, or `--disable-auto` first.
Auto-merge doesn't resolve conflicts: a conflicting PR is rebased on `origin/main` by whoever owns it and pushed with
`--force-with-lease`. Fleet PRs are the code host's: its merge queue merges each at its bound head (reviewer, eval
receipt, trains), so never arm them. `main` doesn't require branches to be up to date: the code host re-tiers a head it
updated, so that rule would re-review every open PR on every merge.

## Running an instance

An install runs the `core-*` release its updater takes from the distro's stable channel (`docs/design/core-releases.md`); a product
change reaches an instance only after it is merged to `main` and cut into a release. Operating it: `docs/USAGE.md` and `docs/operations/`.

Operating an instance: improve the system, don't babysit the agents. When an agent's work goes wrong, fix the source
(handbook rule, shared section, gate, test, tier) so it never recurs, and let the fleet's own gates (CI, reviewers,
grader) judge the current work; patch the current run directly only for critical issues, and then fix the source too.

Testing on a live instance: use throwaway tasks titled `TEST` and an agent key; never post in real task threads as the
owner. Agents never claim something is done until the doing agent's task reports it.

For a second opinion from the Codex CLI: `codex exec --skip-git-repo-check -s read-only -C <dir> -o <answer.md>
"<brief>" < /dev/null`, run in the background. Without `< /dev/null` it waits on stdin forever.
