# core

The core: Postgres 18 and TypeScript on Bun. A standalone package with its own `bun.lock`.

- Layout: `src/<module>/` is a module with one public entry, `index.ts`; `migrations/YYYYMMDDHHMM_name.sql` (UTC time you create the file; never a number: the baseline is the one numbered file, ADR 0042) are forward-only;
  tests and the harness live in `test/` and import modules through their entries only.
- `bun run check` is the fast rung (typecheck). `bun run db` starts Postgres 18 (`compose.dev.yaml`, or the image's own server in an agent computer, which has no Docker: `scripts/dev-db.sh`); `bun run test` runs
  the flow tests on real Postgres through `DATABASE_URL` (default `postgres://postgres:postgres@127.0.0.1:54318/postgres`).
  `node scripts/ci-local.ts` (repo root) runs only the flow tests your diff affects; `bun run test:sandbox`, `test:image`,
  `test:restart` and `bench` are the slow tiers (nightly, their paths, every release cut). Tests are flows through real entries
  on one shared world per file (`test/shared-world.ts`), driven by the injected clock: [R:code.seam-tests],
  [R:code.test-world], [R:code.test-determinism], [R:code.test-budget], [R:code.test-tiers].
- Lint and boundaries are the repo root's: `bun run lint` (oxlint bans of `any`, `as`, suppressions) and
  `bun run boundaries` (dependency-cruiser). The pre-commit hook runs the staged `core/` checks.
- Rules: [R:code.module-entries], [R:code.tests-through-entries], [R:design.deep-modules], [R:code.refactor-pin] and `docs/conventions-core-{store,runtime,modules,sandbox}.md` (read the area you change); `docs/conventions-web.md` for `core/web`. The target shape of each area is `docs/design/simplification.md`.
- `core/web/` is the Board web, on the kernel's Board contract
  (`core/src/board/contract.ts`, its `ROUTES` table imported as types only; `core/web/src/kernel.ts`'s `api(key, …)` is the one
  fetch wrapper). It has its own
  package, lint config and tests: `cd core/web && bun run typecheck && bun run lint && bun run test`. `bun run dev:board`
  (in `core/`) serves it on a real kernel with seeded fixtures (`scripts/seed-board.ts`) at http://localhost:5173 (`--state fresh|empty|full`, `--slow <ms>`).
- The module contract is versioned ([R:design.module-api], ADR 0027). Every manifest starts `protocol: 2`, `version: <its own
  SemVer>`, `core: <range>`: the `core:` field is a semver caret range of the module API (`MODULE_API`, `core/sdk/src/manifest.ts`),
  and the core's module API version must satisfy it (`coreCovers`: some caret term has the API's major and is at or below it); a module whose range misses the running API is
  refused with a line saying so and the fix. A local module refused at load, or one the waiting release's `module_api` would
  refuse, is an incident for the fleet; a refused third-party module, or a folder using an official name, is the owner's news
  (`core/src/lifecycle/module-compat.ts`). A local module runs only the commit a reviewed write pinned (`apply`, `library_change`,
  `pin_module`; the owner's own `propose_module`), and every pin moves the one way: to the instance main's commit for the module,
  the write binding the whole change from the running pin for the reviewer (`pinChange`, `src/sandbox/propose.ts`), never only
  its own diff; when the running pin's commit is gone from the instance repository, the review is from the empty tree with a
  note saying so, while the write still checks staleness against the real pin, and a change past one review call is read
  whole in bounded parts, never a prefix. A running local module whose files on main
  moved past its running pin (a commit made straight to main, an agent's `propose_module`, which never pins) is the fleet's
  incident until `code.pin_module` pins it, reviewed (`checkPinDrift`,
  the minute pass). An event delivery is database work only, in 5 s; a module makes its calls and other host calls from its
  work pass (a subscription on its own `<module>.due`); a call from an event delivery fails it. The module API is 3.0.0: a
  manifest whose range admits only the previous major (`core: ^2.x`) loads through its mechanical translation (`fromApi2`,
  `core/sdk/src/api2.ts`) until module API 4, and what has no translation (a bad settings declaration, an owner-identity or
  isolation key in a module of a tier that may not declare it, a range older than the previous major) is refused with its fix. The module API 3 breaks (connection
  `auth` and `setup_flows` steps as unions on `kind`, `calls.tools`, the `recipe:` block, dead keys removed, `tools.named`
  implying read, `code.push` gone, `notify.send`) are listed in `docs/design/module-api-3.md`. Moving a module to the new major:
  `bun core/scripts/codemod-api3.ts <module dir | modules dir>` rewrites its manifests in place (`--check` reports only), and
  `build_kit` hands a local module down already moved. Helpers only official modules and the
  kernel use sit at `@aidenhq/core-sdk/official`, outside the module API. The published JSON Schema is `core/sdk/manifest.schema.json`. Module API 3.6 adds the agent services' keys (`docs/design/work.md`, request policies): `agents.<key>.offers` (an offer's `version`, `when`, `to`, `brief`, `gate`, `context` and the `uses` cells, none wider than `to`; one agent per manifest may offer `when: owner_addressed`), `connections.<c>.outside` (per tool: `version`, `max`, `credential`, `release`, `consequential` with `transitions`, `args`, `releases`, `result`), `sends.<tool>.visibility`, `tools.egress` and `connections.<c>.identity` (owner identity: official modules only), the source `summon.audience` and `SourceEvent.principal`. A module name is lowercase
  letters, digits and `-`; official names are reserved, and a local or third-party module using one refuses that name until
  it is renamed. A module's data lives in `mod_<name>` with each `-` written `_` (`mod_code_review`), with no `workspace_id`
  (ADR 0026).
  Module API 3.14 adds `tools.alternates` (`<primary>: [<alternate>, ...]`): read tools a vendor offers under different
  names in some sessions (Linear's snake_case, PascalCase and entity-tool sets) form one capability; one name may serve
  several families, drift is reported only when the vendor lists none of a family's names, and an explicit grant or scoped
  routine/recipe `uses` entry for a read with alternates carries them.
  Module API 3.15 adds `sources.<name>.coverage` (`settings: [<setting key>, ...]`): the module settings that say what bulk
  warehouse coverage the source copies, named by a resync refusal and the Connections page when none is set.
  Module API 3.16 adds an optional `owner_action: { connection, action: reconnect|reinstall }` to a degraded `module.health`
  report: the kernel stores it on the open health incident and exposes it beside the module's `degraded_modules` row for the
  owner-call gate.
  Module API 3.17 adds an optional `vocative` boolean to a source's `summon` (default true): whether the owner's message
  opening with the agent's name (`<Name>, …` or `Hi <Name>, …`) summons it; mail declares false so a salutation never summons.
  Module API 3.18 adds `SEND_PROVENANCE`: the fixed, non-secret value agent mail sends write in the `X-AidenHQ-Token` header.
  Module API 3.19 lets a service's `when` be a list of clauses, any of which places it, and lets `speech` be tested there.
  Module API 3.20 adds a sign-in's `access` (what it gives a chat that asks, such as `mail`: its word, the scopes that give it,
  what to say before leaving) and a paste setup step's `client_file` (the step's value and the secret named are read from a
  dropped OAuth client JSON).
  Module API 3.21 adds a teammate's `does` (the one plain line its card shows) and an optional `maintenance` boolean to a routine: upkeep AidenHQ runs to look after itself, which the
  Board's Scheduled page lists under Maintenance, after the owner's own routines.
  Module API 3.22 adds, for a module the product ships alone: `services.<svc>.credential: true` (a per-install bearer only the
  service and the kernel read; the kernel adds it to `services.call`), a service `image` left out (the release pins the one it
  builds), `opt_in: true` (the module starts off) and `unlisted: true` (not offered on the Modules page yet).
  Module API 3.23 adds `tools.owner_granted` (official only: tools that run with no review on the owner's own grant, in the owner's
  own work) and `tools.owner_only` (the owner's page actions, which no agent holds), `waits.arm`'s `resume`, `owner.ask`,
  `owner.waiting` and `owner.settle` for modules with owner-granted tools, `kernel.boot`, the `task.replied` event by name, and a
  worker's `import { z } from "zod"` (the SDK's own `z`).
  Module API 3.24 adds `connections.<name>.about` (the few words under a connection's name in a list).
  Module API 3.25 adds `turn_on_note` (only for a module the release ships: the Board asks with it before turning the module on)
  and, official only, `services.<name>.sockets` (`<id>: { path, query }`): the service's WebSocket endpoints
  the owner's Board page opens through the kernel's relay (`/api/sockets/<module>/<service>/<id>`, `src/board/sockets.ts`).
  Module API 3.26 adds, official only, `powers: [speech]` and the host function `speech.say` (`docs/design/models-and-tools.md`, speech).
  Module API 3.27 adds what a module needs to answer people live: `create_task`'s `reads` (a task that can only read,
  `docs/design/work.md`), `tasks.answer` (the newest answer of a task the module filed) and, official only, the power `answers`
  with `model.answer` (one short model answer with no tools, `docs/design/models-and-tools.md`) and the power `owner_questions`
  with `owner.question` and `owner.withdraw` (a question with one to three buttons and a deadline; its answer arrives as
  `question.outcome`, `docs/design/work.md`). A channel that can change a message it sent names `channel.settle`, and its
  handlers return the effect `answer` for a tapped button.
  Module API 3.28 makes a service's `limits.cpus` optional: without it the service has no processor limit.
  Module API 3.29 adds `timeout_ms` to a module's `http.fetch` request: a per-request bound in milliseconds, never beyond the call's own deadline.
  Module API 3.30 adds an agent's `read_only: true` (of every connection it holds the read tools alone, a default grant's or a saved one's write counting for nothing) and a
  scheduled routine's `report: chat` (each run's final message is posted in its agent's own chat with the owner).
  Module API 3.31 adds `calls.migrate_from`: the agent a module's calls ran as before it moved to `calls.as`; on the
  first publish that creates `as`, the owner's saved enablement and grant restrictions on `migrate_from` carry over and
  the calls' tools its declaration drops are retracted.
  Module API 3.32 adds `on_demand`: a service (`{connection}` or `{setting}`) or an adapter (`on_demand: true`) that runs only
  once the owner sets it up (`docs/design/updater-and-release.md`, services run when used).
  Module API 3.33 adds `tasks.find`'s `owner_open: true`: every open task the owner holds, whoever filed it.
- `core/modules/<m>/manifest.yaml` is a protocol 2 module; `core/modules/defaults.json` is the default bundle.

## Where each area is documented

Paths in these docs are relative to `core/` unless they start with `core/`, `docs/` or `scripts/`.

- Apps platform: [apps-platform](../docs/design/apps-platform.md) (gate, health tick, Board pages, data tools, PR previews) and [app-deploys](../docs/design/app-deploys.md) (post-deploy checks, images from source, compose apps).
- Models and tools: [models-and-tools](../docs/design/models-and-tools.md) (tool search, provider outcomes, `ModelErrorKind`, core task tools).
- Work: [work](../docs/design/work.md) (fact waits, unarmed tasks, loop guards, phone approvals, teams, dispatch, incidents), [events-and-delivery](../docs/design/events-and-delivery.md) (module delivery, ticks, source passes, task search) and [fleet-settler](../docs/design/fleet-settler.md) (the settler and owner calls).
- Sandbox: [sandbox-and-checks](../docs/design/sandbox-and-checks.md) (foreign-runtime adapters, check runs, the model canary); see also [sandboxing](../docs/design/sandboxing.md).
- Modules: [code-review-module](../docs/design/code-review-module.md), [code-and-ship-modules](../docs/design/code-and-ship-modules.md) (repo sharing, Ship repair, flow churn, approval carry-forward), [sign-in-and-build-handover](../docs/design/sign-in-and-build-handover.md) (`build_kit`, `propose_module`, vendor sign-in callbacks), [calls](../docs/design/calls.md) (the assistant in the owner's video calls) and [calls-service](../docs/design/calls-service.md) (the container that sits in one).
- Updater and release: [updater-and-release](../docs/design/updater-and-release.md) (release image, module services, upgrade problems, diagnosis).
- Vault: [vault](../docs/design/vault.md).
