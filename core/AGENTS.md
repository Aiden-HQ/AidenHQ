# core

The rebuilt core: Postgres 18 and TypeScript on Bun. A standalone package with its own `bun.lock`, like `kernel/`.

- Layout: `src/<module>/` is a module with one public entry, `index.ts`; `migrations/NNNN_name.sql` are forward-only;
  tests and the harness live in `test/` and import modules through their entries only.
- `bun run check` is the fast rung (typecheck). `bun run db` starts Postgres 18 (`compose.dev.yaml`); `bun run test` runs
  the flow tests on real Postgres through `DATABASE_URL` (default `postgres://postgres:postgres@127.0.0.1:54318/postgres`).
- Lint and boundaries are the repo root's: `bun run lint` (oxlint bans of `any`, `as`, suppressions) and
  `bun run boundaries` (dependency-cruiser). The pre-commit hook runs the staged `core/` checks.
- Rules: [R:code.module-entries], [R:code.tests-through-entries] and `docs/conventions-core.md`; the conventions and the core design hold the rest.
- `core/web/` is the Board web, copied once from `services/board/web` and ported in place onto the kernel's Board contract
  (`core/src/board/contract.ts`, imported as types only; `core/web/src/kernel.ts` is its one fetch wrapper). It has its own
  package, lint config and tests: `cd core/web && bun run typecheck && bun run lint && bun run test`. `bun run dev:board`
  (in `core/`) serves it on a real kernel with seeded fixtures (`scripts/seed-board.ts`) at http://localhost:5173 (`--state fresh|empty|full`, `--slow <ms>`).
- `core/modules/<m>/manifest.yaml` is a protocol 2 module, side by side with the legacy `modules/<m>/module.yaml`. Port one with
  `bun core/scripts/port-module.ts <module>` (`--all`, `--check`, `--force`): it writes only under `core/modules/<m>/`, keeps a
  manifest you have edited, and prints every unmapped key, step left for a person (a `TODO(port):` value the loader refuses) and
  retired key with the file, line and fix. `bun run test:modules` runs it and the completeness gate
  (`test/gate/modules-complete.test.ts`: every legacy module has a row, ported, owned or retired; `core/modules/defaults.json`
  is the default bundle).
- `core/modules/<m>/adapter/` is a foreign-runtime adapter: its own package, a member of core's Bun workspace beside `sdk` (one
  `bun.lock`; `bun run test` and `bun run typecheck` in its folder) and its own image, built by the distro's `release-core.yml` from this `core/` directory as the context
  (`docker buildx build --file core/modules/<m>/adapter/Dockerfile core`). The release places it from `release-pins.json`'s `foreign.<m>` (the image key `<m>-adapter`, the transport's service name, the pasted `secrets` mounted
  from where the board's paste writes them, `secrets/<m>/<name>` in the vault, the `generated` ones flat, and `legacy`: where the legacy install kept the session). The telegram image loads
  libtdjson in its build (`smoke.cjs`), so a release never ships an adapter that cannot open a session. A cutover carries the legacy session: `src/updater/adapters-plan.ts` is the one plan
  (dry run and carry): each `legacy.copy` folder into the adapter's `aidenhq_<m>-data` volume, owned by its user, and each `generated` key (TDLib's) into the vault, after legacy's adapter stopped
  (one client per session); the module's `adapter_env` (`NAME: ${settings.<key>}`, e.g. the chat exclusion lists) reaches the container through the host-apply body's `foreign_env` and the release's `adapter.env` allow-list, and the kernel pushes the current host state to the updater once at start so an enabled adapter is placed with no setting change; the approved chats keep the account the owner's own stored messages name (`adapterAccount`), and a sign-in made at another address saves that address as the connection's setting (`carryAddress`). It depends on `core/sdk` as a workspace package, every write
  goes through `adapterGuard` ([R:core.adapter-signed-sends]), and it holds only its vendor session: secrets arrive as files under
  `SECRETS_DIR`. Telegram (TDLib) is the first; its tests run against a scripted TDLib, never the network.
- `core/modules/apps-platform/gate/` is the apps gate: its own package and image (like an adapter: `bun run test` and
  `bun run typecheck` in its folder; `docker buildx build --file core/modules/apps-platform/gate/Dockerfile core`), the compose
  service `gate`. Its visitor door (:3130) is Caddy's target for app hosts (and for a front door: setting `app_front`
  publishes `<tailnet IP>:<port>` in every exposure mode through its own host-network Caddy, the compose service `front`); its app door (:3131) is the only way an app reaches
  the kernel (`/apps/v1/*`, with the gate secret). It holds no state: the route table, who a visitor is, handoffs and app
  sessions are the kernel's (`src/modhost/gate.ts`, every route behind the vault's `gate/secret`).
- Check runs (`src/runtime/checks.ts`): a module that declares `checks:` (a strict schema in `sdk/src/manifest.ts`) gets the host functions `checks.run` (only a recipe's name: its command, folder and hash come from the caller's installed manifest and files, the repo must be in the install's scope), `checks.result` (its own checks only), `checks.verify` (the hash must be its recipe's as installed now) and `checks.kept` (the file a finished `keep: true` recipe left at `/aidenhq-out/keep`, its own checks only, never while the box runs). A recipe's typed `spec:` lands at `$AIDENHQ_SPEC` with each named commit's tree once, under `/aidenhq-out/<field>/` of the first field naming it (a `merge_base` field is resolved against the head; a link or submodule is a file holding its target or commit; `repo` and `head` are the run's own), its folder at `/aidenhq-judge`, and `model: true` gives the box a token that opens only the model routes, billed to the check's own envelope. `check.finished` (id and verdict only) reaches a module subscriber on `core`. `local_repos: true` (product-only) adds `codehost.local_{create,open,read,merge}` over the bare repos of org `local` (`src/sandbox/local-changes.ts`): a merge lands only the head whose named check's receipt the kernel verifies, under the repo's lock (`core/modules/codehost-local/`).
- Ship's conflict repair (`core/modules/ship/src/repair.ts`, `repairConflict`): its `ship-repair` check (no model, no credential) merges the base's live tip into the PR's head and regenerates generated paths and conflicted lockfiles; what it kept becomes the code host's gated `github.pr_apply_repair` (`core/modules/github/src/repair.ts`): the kernel makes git's merge in its cache and lays the kept files over it only on generated paths and conflicted lockfiles (`codehost.repair_merge`, `src/sandbox/repair.ts`), and GitHub gets that exact tree as one commit on the head and the base's tip, with a fast-forward of the PR's branch (checked again right before sending), never on a fork. Only an official module makes a gated write with no review (`runtime/routing.ts`). Leftover conflicts and a stopped generator go to the Engineer; a repair not landed five minutes after it began holds the PR.
- The apps platform's Board pages are React, in `core/web/src/modules/apps-platform/` (`pages: apps`, drawn by the Board itself in
  place of a frame: `NATIVE_PAGES`). They read and run apps through the module's page tools (`app_list`, `app_status`, `app_logs`,
  `app_deploy`, `app_restart`, `app_rollback`; a Board-owner call acts as `OWNER_CALL`, never as an agent) and write who may open an
  app through the Board's own `/api/apps/:app/access` and `/roles` routes (`src/board/app-access.ts`: the gate's rows, owner session
  only). `apps` and `build_guide` are owner tools (`src/board/apps-tools.ts`); the guide is assembled from the product's files. The
  app starter and design system are kits copied from `modules/apps-platform/` (`starter/` has its own package, tests and CI area,
  outside core's `bun test`).
- The apps platform's data tools (`core/modules/apps-platform/src/data.ts`): `app_query` and `app_api` (the kernel checks the caller and
  paths against the app's `api`, `src/runtime/app-api.ts`, signs the identity token and sends; `AppsHost.transport` is the seam),
  `warehouse_query`, `source_new` and `source_ack` (the kernel's `warehouse.read` runs one statement as the `agents_open` reader login,
  `warehouseReader` in `src/sources/schema.ts`; cursors are the module's own table), in-app requests (the gate's `/.aidenhq/ask` and `/.aidenhq/requests` forward each, with the visitor it verified, to
  `/v1/gate/app-request/{new,one,mine}`, `src/runtime/app-requests.ts`: one child task per viewer under the app's durable task),
  people roles (`core.app_roles`), `app_run_request` (`AppPort.run`, the launcher's `/runs/<id>/exec`), build records and the people
  tables. The apps connection opens no tool to apps (`tools.app: []`): an app reads sources through its own login only.
- Code review (`core/modules/code-review/`) keeps each watched PR's tier, review runs and findings in `mod_code-review`; each review run is its own `code-review` check, started through `checks.run` and recorded only from the check's verified result (`src/runs.ts`); the module posts each recorded review itself as one `github_pr_review` call effect rendered in code from the run's stored findings (`src/post.ts`; no agent run, no AI review: the tool's review is `none`), and settles the run `posted` or `refused` from the kernel's `call.outcome` receipt (a call effect's optional `ref` comes back in it, to this module alone: `src/work/subscribe.ts`). Its pure merge rubric (`src/rubric.ts`) answers the op `review:gate` (`{ repo, number, head }` to pass or wait with reasons) for the module that `provides: [review_gate]`; the merge rule reads it through the code host. It also sets each head's `aidenhq/review` commit status (`src/status.ts`: a state change announces the head, the module's own subscriber turns the verdict into a `github_commit_status` call). Its `recipe/` is the legacy review box program, carried with its legacy lint level (`scripts/lint/new-code-bans.ts` `legacyBox`). Its board page (`src/page.html`, `pages: code-review`) shows each watched repo's open PRs with the gate's verdict and open findings and proposes watch changes through `code_review_configure`; the option catalog (`catalog.json`, `src/catalog.ts`) feeds `code_review_catalog`, `code_review_available` and `code_review_audit`'s `options`. The AI reviewer module (`core/modules/ai-reviewer/`) is only the exit-test check over core's reviewer prompt; `evals/review.ts` is the code review eval's pass rule.
- Guards the loop keeps from the legacy system: a run that makes no progress (no write for 35 minutes, or the same read 20 times with no write between) fails with its reason (`src/loop/progress.ts`); an agent sends at most 5 notices about one task since the owner last wrote there, a decision excepted (`src/notify/brake.ts`, applied to the `notify` core tool and a module's `notify`); the github connection's review, reply and comment posts have the instance's hosts, home paths and addresses taken out before signing and refuse any left (`core/sdk/src/instance-details.ts`, used by `core/modules/github/src/writes.ts`: a module that posts to a public thread calls the same helpers); an agent's Activity leaves out the runs of a routine that found nothing (`QUIET_RUN_EVENT` in `src/board/reads/agents.ts`).
- Phone approvals: every decision the core opens is announced as a `decision` notice (`announce` in `src/writes/record.ts`) holding only who asks for what; only the core's own notice names its decision (`AgentNotice` can't). The notice queue hands a channel the request too (`decisionText` in `src/notify`: the reviewer's reason, the arguments, the account and what each vendor request does, or a pointer to the Board when it won't fit) and the card's write, plus the decision's id and digest while it is pending, whole and covered by `push_decide` (`phoneDecides`). The Board's worker draws its own Approve and Reject. Turning notifications on (`POST /api/push`) pairs the browser as a device: the worker keeps the key in IndexedDB and sends a tap to `POST /api/decisions/:id` in the `x-aidenhq-device` header with the digest and the text it showed, which must be the kernel's own `decisionText` for that decision. Removing or re-keying a push device revokes its old key in SQL (migration 0091's triggers); a key recovery (`rekey`) never re-enrolls a removed device.
- The fleet's settler: the one agent of the module declaring `provides: [fleet_ops]` (the Fleet Steward, `core/modules/fleet-steward/`)
  gets `core.agents.settler`. A question or failure nobody nearer answers (its delegator gone, or a schedule's or the system's
  task) goes to it (`src/work/requester.ts`), a subscriber's `create_task` with `prefer: fleet_ops` files for it (monitoring's
  alerts; the named agent while none is on), and it is offered `core.fleet_status` (`src/work/fleet.ts`; its `agent` review is the
  settler's alone) and may `task_assign` any open task. Every agent reads the owner's decisions with `core.owner_profile`.
- Core task tools (`src/loop/tools.ts`, `src/loop/task-tools.ts`): every run has the task basics plus `task_update`, `task_schedule`,
  the files (`task_files`, `task_file_read`: text, a PDF as its text (poppler's pdftotext, run in the module workers' bwrap sandbox: no network, no vault, no kernel env), or a PNG/JPEG/GIF/WebP up to 5 MB the model sees as an `input_image` part after the call batch; `task_file_upload`), `task_block` (first-class blockers, `core.task_blockers`: the
  blocked task's agent runs again when the last one closes), `task_handoff`, `task_join` and `task_approvals`. The rest are granted
  per agent like any connection's tools (`core: [<tool>]`, rows written at start; `src/loop/core-sets.ts`): the chief of staff's
  fleet reads and `fleet_control`, `chat_open`, `app_request_from_owner` (files the owner's words as an in-app access request in the apps platform, `apps.request_owner`; the app builder answers it by id), `task_stale`, and the Researcher's `task_recurring`,
  `task_merge` and `task_pass_on`. A tool that carries the owner's words (`task_pass_on`, `chat_open`, `app_request_from_owner`,
  `fleet_control`'s quote) takes the id of the owner's own comment and copies it as theirs, never text from the agent.
  `self_change` (every crew agent, a default grant of the tasks module) writes the caller's own rules (a module agent's instance rules, a hand-made agent's handbook) as a plain settings revision with Undo; skills, skill lists and routines are `code.library_change` (a reviewed commit on the local `library` module, then pinned: `src/sandbox/library.ts`; the module's `agent_skills` reach other modules' agents). `record_decision` is reviewer-tiered, as legacy's profile write was.
  `test/flows/module-tool-names.test.ts` fails when a handbook, skill or routine names a tool its agent isn't offered.
- Agent teams (the core setting `teams`): each member is an agent copied from its team's template (`core.agents.template`,
  written by `syncTeams` in `src/modhost/declarations.ts` when the template's module publishes and when the setting saves).
  A task created for or assigned to the template goes to one member (`routeTo` in `src/work/teams.ts`: repo, then
  continuity on the parent or the repo, then load), with the decision as a notice on it; its own chat and standing routine
  tasks stay its own. With no enabled member the task stays on the address, quiet, with a "Blocked: no member of team X can take this task"
  notice, and the requester is told (`tellRequester`); a router-placed task (`core.team_routes`) that never ran and waits on a busy member
  moves to a free member that scores strictly higher (`rebalance` in `src/work/rebalance.ts`, from the scheduler's due pass). The cutover saves instance.yaml `teams` before the agents, so members keep their open tasks.
- Dispatch rules the loop keeps from the legacy dispatcher (`src/work/decide.ts`, `src/work/tasks.ts`): an agent's comment starts work only for the
  task's own asker or a fleet overseer (the settler, or the lead nobody manages that others report to; `mayStartWork`), any other agent is told once
  whom to ask (a notice), and a task handed to its agent with no description and nothing said on it starts nothing: the owner's gets one "what would
  you like me to do" notice, an agent's tells its asker (`greetEmpty`). Chats, held inputs and explicit inputs are exempt. A core service stopped for
  5 minutes (the updater's health loop, `composeServices`) reaches the kernel as the `host.alert` event, which the monitoring module files for the
  fleet's operator like any alert (a core service also tells the owner once).
- A module's `services:` are placed by the updater: the host-apply body carries official modules in `foreign_enabled` (with the
  values of the settings their services read, `foreign_settings`: their own, `when` keys, and the owner's name and email) and
  local and third-party ones as `module_services` (`ModuleServiceSpec` and `placement` in `src/kinds`, derived by
  `moduleServices` in `src/modhost/services.ts`); a worker reaches only its own module's service through `services.call`, and an
  MCP connection may name one of its own module's services at the kernel's address for it (`ownServiceUrl`: the one plain-http,
  private address allowed). An official module's services are the release's `foreign.<module>.services` in `release-pins.json`
  (`src/updater/module-services.ts`: images, vault files, read-only host mounts, loopback ports, volume owners, and what a cutover
  carries from legacy, `src/updater/services-carry.ts`); `test/updater/module-services.test.ts` keeps them in step with the manifests.
- The release image and the kernel's lifecycle (phase 7): `Dockerfile` (build context: the repository root; `bun run build:image`) holds the
  kernel, the module host, the Board web and the launcher entry behind `ENTRYPOINT aidenhq` (`bin/aidenhq.ts`: `kernel`, `migrate`,
  `schema --packaged`, `prepared`, `open --release <r>`, `ready`, `sandbox-args`, `launcher`). `src/lifecycle/` is the reopen gate (a kernel
  starts held and opens only when `core_meta.reopened` has a row for its release), the SIGTERM drain and the update review.
  `release-pins.json` pins the upstream and official-module images a release names (`release-core.yml` adds the aidenhq image and the
  ones it builds: the adapters, the gate, the computer, monitoring's Prometheus and Alertmanager). `src/updater/` also renders the
  compose file (`compose.ts`) and runs the host (`host.ts`: dump, restore, pull, up, prune; the kernel's AppArmor and seccomp profiles are
  in `src/updater/profiles/`). `bun run test:image` builds the image and proves the worker boundary (Linux, AppArmor; CI job `core-image`).
