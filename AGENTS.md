# AidenHQ

A self-hosted platform on which one owner runs a fleet of AI agents and the apps they build. It is built for every user
who installs it: design for any owner, never only the instance you test on.

## Where things are

- `core/`: the product, released as `core-*`; read [core/AGENTS.md](core/AGENTS.md) before changing it. Official modules
  are `core/modules/<m>/` (MIT), so a change across the kernel and a module is one PR.
- A task or issue naming a path under `kernel/`, `modules/` or `services/` means the retired product (the `legacy`
  branch). Find that code under `core/` and fix it there; with none there, the bug is moot.
- `scripts/` (repo-wide checks, CI selection's local run), `ops/` (the pinned Bun, operator helpers), `deploy/` (the
  hosted chart), `.github/` (CI and release tiers).
- `docs/`: one doc per topic. `design/` says how each feature works as built, `adr/` records decisions, `operations/`
  runs an instance. [README.md](README.md), [docs/concepts.md](docs/concepts.md) and
  [docs/architecture.md](docs/architecture.md) start; [GLOSSARY.md](GLOSSARY.md) has the shared words and is read into every agent handbook.

## Build and test

Node 24 runs the product; tests run on Bun 1.4.5. Everything runs offline.

```sh
. ops/lib/bun.sh && ensureBun                        # the pinned Bun, on this shell's PATH
bun install --frozen-lockfile --ignore-scripts       # once in each package
bun run hooks                                        # once: the pre-commit hook
bun run aidenhq:fast-check                           # typecheck what your diff touches, then lint
node scripts/ci-local.ts                             # before pushing: what CI would run for your diff (--list shows it)
cd core && bun run db                                # once: Postgres 18 for the flow tests
cd core && bun run test                              # every core flow test; CI runs the full set, so locally prefer ci-local
cd core && bun run test:sandbox                      # slow tiers (also test:browser, test:image, test:restart, bench): run the one you touch
```

- After editing a file that `scripts/sync-shared.ts` lists, run `node scripts/sync-shared.ts` (a test fails on drift).
- Build the app starter (`core/modules/apps-platform/starter/`) before serving it; its render test skips without `dist/`.
- The `image-scan` check is advisory here: it fails only when the scan couldn't run. Never install or run grype in an
  agent computer (its database is about 3.6 GB); prove a scanner change with the PR's check.

## How we write

- The rules are in `docs/conventions-*.md`, each with an id (`[R:code.no-any]`) and MUST or SHOULD. Cite the id, never
  copy the text. Read [code](docs/conventions-code.md) for any code change, then
  [design](docs/conventions-design.md), [safety and delivery](docs/conventions-safety-delivery.md),
  [web](docs/conventions-web.md) or `conventions-core-*.md` for what you touch.
- A correction made twice becomes a check, not prose.
- Dependencies, images, actions and tools are pinned and at least 7 days old; a security fix is the recorded exception:
  [docs/operations/supply-chain.md](docs/operations/supply-chain.md).
- A change to behaviour, a path, a setting, a command or a module's tools updates its doc in the same PR. Docs say how
  the product works now, with no history.
- A design in flight is a spec in `docs/superpowers/specs/`; once built it goes into the live doc.
- Handbooks, skills, prompts and rubrics under `core/modules/` are product behaviour, read by agents at runtime
  ([agent-anatomy](core/modules/agent-anatomy.md)).
- Tests, docs and commits are public: neutral examples only (`acme`, `example.com`), never anyone's real data.

## How a change lands

- Branch, open a PR against `main`, get `ci-required` green; it is squash-merged. Never push to `main`. The PR title is a
  Conventional Commit and the body says why ([CONTRIBUTING.md](CONTRIBUTING.md)).
- `main` stays deployable after every merge: what must deploy together goes in one PR ([R:delivery.deploy-together]).
- A maintainer session merges its own ready PR with `gh pr merge <n> --auto --squash --match-head-commit <head>`, pushing
  before arming. Never arm a fleet PR: the code host's merge queue owns it.
- An instance gets a change once it is cut into a `core-*` release ([core-releases](docs/design/core-releases.md)).
- On a live instance, fix an agent's mistake at its source (a gate, a test, a handbook) and leave the current run to the
  fleet's gates. Test with throwaway tasks titled `TEST`; never post in real task threads as the owner.

## Keep in sync

When the left changes, update the right in the same PR.

- The Board's IA, Get started (`core/web/src/GettingStarted.tsx`) or Home: `docs/design/board-ui.md`,
  `docs/design/guided-setup.md`, the distro's site pages (`site/product`, `site/install`), and an owner MCP tool for each
  onboarding step.
- The owner MCP's tools (`OWNER_TOOLS` in `core/src/board/mcp.ts`): `docs/design/guided-setup.md` Part 3 and the distro's
  `site/prompt.md` ("After the user authenticates the MCP").
- The Add connection form's prefill parameters (`#/connections/add`): the `connect-something` skill and the owner MCP's
  `connect`.
- Setup flows (`board.setup_flows`) or owner-channel transports: the connect step of `site/prompt.md`.
- The env and setting keys in `site/prompt.md`: `core/bin/updater.ts` and `core/src/settings/core-settings.ts`.
- The module API: [docs/design/module-contract.md](docs/design/module-contract.md).
- A skill file or heading the Board's build guide reads: its source list in `core/src/board/apps-tools.ts`.
- The telemetry contract (`core/src/kinds/telemetry.ts`, [telemetry](docs/operations/telemetry.md)): the private
  receiver `Aiden-HQ/aidenhq-telemetry`.
- The Bun version (`ops/lib/bun.sh`): the distro's `.github/core/install-bun.sh`.
