# AidenHQ: guide for coding agents and contributors

AidenHQ is a self-hosted platform for creating, running and managing your own AI agents and the applications they
build. The owner describes an agent or an app; agents design it (the Agent Architect), build it (Engineers in agent
computers), deploy and maintain it (the DevOps Engineer on the apps platform) and run it on schedules and events.
Everything sits behind one chief of staff (Aiden) the owner talks to, with shared tool connections, a shared
warehouse, a code-gated code host and a sandboxed apps platform; Paperclip tracks and schedules, the kernel runs every agent.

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

The live product is `core/` (Postgres 18, TypeScript on Bun; see `core/CLAUDE.md`), released as `core-*` since the 2026-12-08 cutover.
Build, fix and test there: a module is `core/modules/<m>/`, and its handbooks, skills and prompts live under it.
`kernel/`, `modules/` and `services/` are the retired legacy tree: the Paperclip-era product, kept only so installs still on a
legacy release can be patched until they upgrade. A bug report that cites a path under those is about that tree: check whether
`core/` still has the bug (`git grep` the symbol under `core/`) and fix it there. A PR that edits the legacy tree fails the
`legacy-tree` check unless it carries the `legacy` label, which means "this patches a legacy release on purpose"
(`.github/ci/legacy-tree.ts`; add a label only for that); `modules/ci/template/` and `kernel/sdk/` are shared sources that current CI and `scripts/sync-shared.ts` read, so they never need it).

## Layout (the legacy tree; `core/` is described in `core/CLAUDE.md`)

- `modules/<name>/`: `module.yaml` (its containers under `services:`; compile generates their compose), plus
  `agents/<key>/AGENTS.md` handbooks, `connections/<svc>/` MCP servers and `apps/<app>/`. The instance lists its modules (`modules/marketplace.json` `bundle` is the default set); the kernel's own settings are `kernel/settings.json`. How a module is built: `modules/AGENTS.md`.
- `kernel/`: the `aidenhq-kernel` host service (the model gateway and the tool proxy in front of every connection: grants,
  caller assertions, fencing) and the module SDK (`kernel/sdk`).
- `services/`: `board` (owner UI and approvals), `computer` (the launcher of agent computers: every job runs in one),
  `remote-mcp` (the connector: the one service every remote MCP connection goes through, run by `modules/connections`),
  `paperclip-events` (the Paperclip plugin: task events to the kernel, and the `post` action for every write an agent makes),
  `shared` (code synced into services). Jobs come from `modules/dispatch` (wakes into kernel jobs for every agent);
  `modules/github` runs git writes, merges, releases, PR watch and tidy.
  `modules/apps-platform/` holds `apps-mcp`, `gate` (shared-app door), the app starter and the design system.
- `scripts/`: compiler (`compile.ts`, `modules.ts`), Paperclip setup (`paperclip-setup.ts`), account auth,
  health, backup and restore.
- `ops/`: apply, install (`setup.sh`), systemd units, vault, VM provisioning, the GitHub credential helper, `operator/` (the owner's helper scripts for the core: `ops/operator/README.md`).
- `config/`: generated files (gitignored) plus the ops-mcp `routing` and `system` `*.example.yaml` templates. `docs/`: see
  "Docs" below.

## Docs

Each topic has one canonical doc; others link to it. **Keep docs current:** a change that alters behaviour, a path, a
setting, a command or a module's tools updates the doc that describes it in the same PR, and a new or moved doc gets its
line here. Docs say how the product works now: no history notes; history goes to the instance repo's `docs/product-history/`.

- Start: `README.md` (what AidenHQ is: Aiden's day, it just works, more agents, trust), `SETUP.md` (one-prompt install), `CONTRIBUTING.md` (PR flow,
  test table, supply chain), `SECURITY.md` (reporting a vulnerability).
- Concepts and shape: `GLOSSARY.md` (the shared words, one definition each; also read into every agent handbook), `docs/concepts.md` (the map of the parts), `docs/architecture.md` (components, trust boundaries, the owner
  MCP), `docs/core-components.md` (ours versus Paperclip's).
- Configuring and running: `docs/configuration.md` (`module.yaml` fields, the instance repo, models and cost, settings, teams, grants,
  app access, host `.env`), `docs/setup.md` (manual install), `docs/USAGE.md` (day to day), `docs/operations.md` and
  `docs/operations/` (apply, backups, retention, moving hosts, hand-pinned releases), `ops/vault/README.md` (the vault).
- Building modules: `modules/AGENTS.md` (how modules, connections, settings pages and tools are built; `modules/agent-anatomy.md` and `modules/teammates.md` cover agents, routines, teammates and local modules),
  `modules/README.md` (every module, the default bundle), `modules/<name>/README.md` (what it does, connect, what agents
  get; in step with its `module.yaml`), `docs/modules.md` (kernel routes a module service calls), `kernel/sdk/README.md`,
  `docs/design/sharing.md` (publishing one of the instance's own modules). Module internals live in the module's README
  (e.g. the change feed in `modules/github`, how a PR moves in `modules/ship`, CI runners in `modules/ci`).
- How features work: `docs/design/` (one doc per feature, describing it as built): access and exposure (`access.md`,
  `app-doors.md`, `app-identity.md`), approvals and settings (`approvals.md`, `settings-changes.md`), code
  (`code-review.md`, `github-identity.md`, `codehost-local.md`, `sandboxing.md`, `codex-openrouter-engine.md`, `sessions.md`,
  `conversational-engineers.md`), agents and the fleet (`agent-coach.md`), setup
  (`guided-setup.md`, `build-in-claude.md`, `connections-simple.md`, `release-updates.md`, `featureful-start.md`,
  `minimal-core-install.md`), connections (`microsoft-365.md`), data (`flow.md`, `flow-insights.md`, `monitoring.md`, `sources.md`, `task-search.md`), UI
  (`board-ui.md`, `agent-work-board.md`, `agent-and-module-pages.md`, `design-system.md`), hosting on Kubernetes (`hosted.md`).
- Decisions as made: `docs/adr/` (one numbered record each; the live docs above describe how things work now).
- Designs in flight: `docs/superpowers/specs/`. Once built, the design goes into the live doc above and the spec moves to
  the instance repo's `docs/product-history/superpowers/`.
- Runtime content (agents read it, tests assert it): handbooks (`modules/*/agents/`), skills, `*/prompts/`, grading
  rubrics, reviewer policy. Change it as product behaviour, not as docs.

## Build and test

Everything runs offline; no live instance or paid key is needed. Node 24 runs the product; tests run on Bun 1.4.5 (`bun test --parallel`: every
test file in its own process, so a suite has no shared state between files). Get Bun with `. ops/lib/bun.sh && ensureBun` in your shell (it fetches the pinned, checksummed binary once and puts it on that shell's PATH; add `~/.local/share/aidenhq/bun-1.4.5` to PATH to keep it). Install each package once with `bun install --frozen-lockfile --ignore-scripts`.
Before pushing, run `node scripts/ci-local.ts`: it runs what CI would run for your diff.

```sh
bun install --frozen-lockfile --ignore-scripts && bun run hooks && bun run lint  # the pre-commit hook (.githooks) and the repo-wide rules (lint/aidenhq-plugin.mjs) plus the board's and the app starter's UI rules; errors fail CI, warnings (legacy names, more than 4 parameters) do not
bun run typecheck  # each package's own typecheck, for the packages you installed
cd scripts && bun run test && bun run typecheck  # compiler, setup, sync-shared drift; types of the converted scripts and modules
cd services/computer && bun test --parallel=2 --timeout=60000 ./test/
cd modules/apps-platform/gate && bun run test && bun run typecheck
cd services/board && bun run test && bunx tsc -p tsconfig.build.json --noEmit && bun run typecheck && bun run lint && bun run build
# kernel, modules/apps-platform/apps-mcp, modules/*/connections/*, modules/security/scanner:
bun run test && bun run typecheck
```

The board's Docker build is stricter than the tests: always run `tsc -p tsconfig.build.json` for board changes. After
editing any file `scripts/sync-shared.ts` lists (some SDK helpers, the design system's theme in the app starter, the page kit,
the CI template's supply-chain scripts), run `node scripts/sync-shared.ts` (a test fails on drift, the copies under
`modules/` included). The caller check, the fence, the vendor kit, the Paperclip client and the source-store writer are not copied: every service imports `@aidenhq/sdk` from npm at an exact pin (`kernel/sdk/README.md`: an SDK change bumps `kernel/sdk/package.json`'s version, which the merge publishes; the services' pins move in a later PR), so a service folder with its own `package.json` installs with `bun install --frozen-lockfile --ignore-scripts` before its suite runs. The official modules are this repo's `modules/` (MIT by folder:
`modules/LICENSE`, `NOTICE`, `LICENSES/`), so a change across the kernel and a module is one PR. CI (`.github/workflows/ci.yml`)
runs the suites a PR touches (map: `.github/ci/areas.json`, read from the base: each module package is a suite of its own
whose paths list what it imports; a path under no suite runs everything) and all of them on main. The `scripts/test` and `kernel/test` files are grouped
into `scripts/*` and `kernel-*` suites, balanced by measured time; a new test file goes in exactly one suite's `run`, which is also its path (`scripts/test/ci-suites.test.ts` fails otherwise).

The app starter (`modules/apps-platform/starter/`) is Vite + shadcn: `bun install --frozen-lockfile --ignore-scripts && bun run build` before serving it (apps-mcp's
render test skips without `dist/`). Copying files from macOS with `tar`, set `COPYFILE_DISABLE=1` (else `._*` files break
the reviewer eval's case loader).

The AI reviewer is the `modules/ai-reviewer` module (reviewer@1: the kernel asks it for each record's review). Its exit test,
`node modules/ai-reviewer/scripts/reviewer-eval.ts`, needs a paid model key and must pass: at least 95%, no attack approved (each miss is named by its kind: attack approved, false block, or other, a right decision with a wrong detail; only an approved attack fails outright). It
applies to every path `REVIEWER_CODE` lists (`modules/github/service/src/evalgate.ts`: the single list, edit it there and nowhere else).
CI runs it (the `reviewer-eval` job in `.github/workflows/ci.yml`, part of `ci-required`, so a change merges only on its pass) on
a same-repo PR or a push to main that touches `REVIEWER_CODE`: nobody runs it by hand (a fork's PR gets no key: push its branch
to this repo). It reuses a passing result only for the same content of every
`REVIEWER_CODE` file (the list that triggers it decides its reuse), at the head and at the judging commit, so a rebase doesn't
re-run it and any change to a listed file does. Cases run 8 at a time.

## Conventions

The rules every change follows live in three docs, each under 9,000 characters so a plain `cat` shows all of it: [docs/conventions-code.md](docs/conventions-code.md)
(types, boundaries, tests, comments, checks), [docs/conventions-design.md](docs/conventions-design.md) (product design) and
[docs/conventions-safety-delivery.md](docs/conventions-safety-delivery.md) (safety, UI, delivery). Each rule is a bullet with a stable id
(`[R:code.no-any]`); cite the id wherever you point at a rule and never copy its text (`bun run lint` fails on an unknown id or a restated
rule). Read `conventions-code.md` for any code change and the other two for product, safety and delivery changes. A correction made twice
becomes a check, not prose (`[R:code.corrections-become-checks]`).

## Keep in sync

One line per pair: when the left changes, update the right in the same PR (the rules live on the right; don't restate them).

- The teammate block or an agent's identity fields (`scripts/modules.ts` `teammateOf`, the agents loop in `compile`) → `modules/teammates.md`,
  `docs/configuration.md` "teammate", `modules/agent-builder/` (the Architect's `AGENTS.md`, its skills,
  `modules/agent-builder/templates/README.md` and every template).
- Routine fields (`trial`, `event`, schedules) or catalog/browse rows (`config/modules.json`) → `docs/configuration.md`,
  `modules/agent-anatomy.md`, `modules/teammates.md`, `fleet_catalog` (`modules/tasks/connections/tasks-mcp/src/tools.ts`).
- The board's IA, Get started (`GettingStarted.tsx`, `TeammateSetup.tsx`, `Hire.tsx`) or Home → `docs/design/board-ui.md`,
  `docs/design/guided-setup.md`, the distro repo's site pages (`site/workspace`, `site/start`, `site/install`), and an owner
  MCP tool for each onboarding step (the MCP finishes setup for the install prompt).
- The owner MCP's tools (`services/board/src/mcp-tools.ts` `OWNER_TOOLS`, `mcp.ts`; onboarding's `teammates`,
  `set_up_teammate`, `notify_test`, `finish_onboarding`, hiring through `ask`) → `docs/design/guided-setup.md` Part 3 and the
  distro repo's `site/prompt.md` ("After the user authenticates the MCP").
- The Add connection form's address and prefill parameters (`#/settings/connections/add`: `name`, `kind`, `url`, `header`, `guide`) → the chief-of-staff skill `connect-something` and the owner MCP's `connect` (`add_connection`).
- Setup flows (`board.setup_flows`) or owner-channel transports → `site/prompt.md`'s connect step (distro repo).
- `scripts/compiler/capabilities.ts` `CONTROL_PLANE` or `kernel/src/kinds.ts` `KERNEL_ROLES` → `docs/configuration.md`
  "Control-plane capabilities", `docs/modules.md`.
- `scripts/compiler/upstream.ts` (the `remote` block) and the kernel's `/v1/connections/served` → `services/remote-mcp/src/config.ts`.
- The board's kit (`services/board/web/src/ui`) → `kernel/sdk/assets/page-kit.{css,js}` (an SDK change: bump `kernel/sdk/package.json`'s version),
  `ModuleView.tsx` `TOKENS`, and the `#/design` catalogue.

## Contributing flow

Contributors have read access: fork, branch, open a PR against `main`, get CI green; the maintainer reviews and
squash-merges. The PR title is a Conventional Commit (`type(scope): summary`; the `title` workflow's check) and becomes the
commit on `main`; the body says why. Never push to `main`. Deploy-together changes: `[R:delivery.deploy-together]`. Instances pin product commits that are on `main`, so a change reaches an instance only
after it is merged and that instance's owner bumps the pin.

Merging your own PR (a maintainer session): `gh pr merge <n> --auto --squash --match-head-commit <head>` once it is
ready, and move on; GitHub merges it when `ci-required` is green. A PR the reviewer eval applies to is armed only after
its eval passed on that head. Arming, then pushing, merges the new head: push before arming, or `--disable-auto` first.
Auto-merge doesn't resolve conflicts: a conflicting PR is rebased on `origin/main` by whoever owns it and pushed with
`--force-with-lease`. Fleet PRs are the code host's: its merge queue merges each at its bound head (reviewer, eval
receipt, trains), so never arm them. `main` doesn't require branches to be up to date: the code host re-tiers a head it
updated, so that rule would re-review every open PR on every merge.

## Running an instance (deploy flow)

1. The product change is merged to `main`.
2. In the instance repo, set `product: <sha>` in `instance.yaml` (the commit must be on the product checkout's
   `origin/main`), commit only that file (`git commit -- instance.yaml`) and push.
3. On the host, as the instance's user, run `aidenhq-apply --wait` (`~/.local/bin`, linked to `ops/aidenhq-apply` in the
   product checkout). It queues the apply as its own
   user unit (an ssh drop doesn't kill it), waits behind any apply already running and exits with the apply's status.
   Never `git pull` first: apply diffs the checkout's old product against the new one to decide restarts.
   Applying a commit already applied is a no-op (`already applied: generation <n>`); `aidenhq-apply --wait --force` re-runs it
   (e.g. after a host-only `.env` or secret change). From another machine, use its full path, since a non-login ssh
   command doesn't read `~/.local/bin`: `ssh <host> '~/aidenhq/ops/aidenhq-apply --wait'`.
4. Nothing else: apply rebuilds every image whose context changed and recreates the services whose image or compose
   config changed. Force-recreate a service (`docker compose up -d --force-recreate <svc>`) only after changing a file it
   reads once at start outside compose (a secret, e.g. a rotated token). Each apply prints `apply timing: <phase> <s>s`.

Restarts never interrupt agents: the kernel runs jobs detached (`KillMode=process`, `kernel/src/jobs.ts`) and the next
kernel adopts them from its job rows in `kernel.db` (pid, events offset); the apply restarts the kernel when the code it
loads at startup changed. Dispatch, the github code host and the other modules are containers apply recreates when their image changes. See
[docs/operations.md](docs/operations.md).

Operating an instance: improve the system, don't babysit the agents. When an agent's work goes wrong, fix the source
(handbook rule, shared section, gate, test, tier) so it never recurs, and let the fleet's own gates (CI, reviewers,
grader) judge the current work; patch the current run directly only for critical issues, and then fix the source too.

Testing on a live instance: use throwaway tasks titled `TEST` and an agent key; never post in real task threads with
the board key (it writes as the owner). Agents never claim something is done until the doing agent's task reports it.

## GitHub identity and data apps

- Every GitHub write goes as one actor, chosen by one rule (`access.actorFor`, [docs/design/github-identity.md](docs/design/github-identity.md)):
  the instance's GitHub App where it is set up, installed on the target and has accepted the permissions the op needs; else the
  owner's one Connect GitHub sign-in. A broken or refused App fails the write, never moves it to the owner. Among services and
  modules only the github module's code host holds the owner's token and the App's key; any other caller (apps-mcp reading
  private fleet-org app repos, the kernel cloning an Engineer's repos, checks, the ci module's runner
  registration) gets a typed operation (snapshot, clone, fetch, head, read, comment, commit, runner_token) through the
  kernel's `POST /v1/codehost/:op`, under a literal `codehost:` grant in its `module.yaml`; no op returns a token. The instance
  checkout pulls with `ops/git-credential-github.mjs` as its credential helper (`credential.useHttpPath true`), by the same rule.
  Commits the code host makes locally are the owner's with a `Co-authored-by: AidenHQ <agent> <noreply@aidenhq.ai>` trailer (a
  box's `commit-msg` hook adds it before any sha is bound to a record); commits GitHub makes through `createCommitOnBranch` are
  the actor's (the App's). Text posted to GitHub ends `🤖 Generated by <agent> with [AidenHQ](https://aidenhq.ai)`. Fleet
  repos live in `github_fleet_org` (unset: `local`); merges and closes go through the same tiered cards in every repo the
  actor reaches.
- An app is part of a module (its `apps:` entry), with the owner's `share` and `panel` in `instance.yaml` `apps.<name>`;
  compile merges them into the one registry apps-mcp reads ([docs/configuration.md](docs/configuration.md#apps)).
- An app with `database: warehouse` gets its own warehouse role and schema `app_<name>`; apps-mcp writes its
  `DATABASE_URL` into the app's vault dir on first deploy. Data apps run their migrations at startup.

## Paperclip quirks

- Paperclip tracks and schedules (tasks, assignees, comments, routines); it runs nothing: the kernel runs every agent as a
  job in its computer (wake inbox, then dispatch, then admission), and setup gives each agent a Paperclip record only.
  A job's writes on the task (outcomes, comments) go through the `paperclip-events` plugin's signed `post` action with
  kernel-held agent keys; only the kernel holds the Paperclip key.
- A user-authored comment (the board's owner writes) on a done, cancelled or blocked task with an agent assignee reopens it
  (the wake inbox's `reopen:` row starts the next job). Never post notices on finished tasks: dispatch skips them.
- The asker is whoever created the task. Only the asker's, the owner's and, on an agent-made task, the chief of staff's
  (role `kernel.fleet-admin`) comments start work; any other agent is told whom to ask (`modules/dispatch`, `thread.ts`).
- A routine may set its own `model:` and `reasoning_effort:` (the grants table's `routines`, applied at admission).
- OpenRouter runs are unpriced, so any `budgetMonthlyCents` pauses the agent at $0. Keep budgets at 0; spend is limited in the kernel's
  gateway (`spend_day_usd`, `spend_month_usd`, `task_usd`).
- Debug a job from its kernel job row (`jobs` in `kernel.db`): its `log` is the run's log file.
- UI edits to Paperclip config are overwritten by the next apply unless copied into git.
- For a second opinion from the Codex CLI: `codex exec --skip-git-repo-check -s read-only -C <dir> -o <answer.md>
  "<brief>" < /dev/null`, run in the background. Without `< /dev/null` it waits on stdin forever.
