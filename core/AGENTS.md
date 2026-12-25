# core

The product: Postgres 18 and TypeScript on Bun, a standalone package with its own `bun.lock`. Commands and how a change
lands are in the root [AGENTS.md](../AGENTS.md).

## Code

- `src/<module>/` has one public entry, `index.ts`; other code and tests import through it ([R:code.module-entries],
  [R:code.tests-through-entries], [R:design.deep-modules]).
- `migrations/YYYYMMDDHHMM_name.sql` are forward-only, named by the UTC time you create the file, never a number (the
  numbered baseline is the one exception, ADR 0042).
- Tests are flows through real entries on real Postgres (`DATABASE_URL`, default
  `postgres://postgres:postgres@127.0.0.1:54318/postgres`), one shared world per file (`test/shared-world.ts`), driven by
  the injected clock ([R:code.test-world], [R:code.test-determinism], [R:code.test-budget]).
- Read the `docs/conventions-core-{store,runtime,modules,sandbox}.md` for the area you change, and
  `docs/conventions-web.md` for `web/`. [docs/design/simplification.md](../docs/design/simplification.md) is the target
  shape of each area.
- `web/` is the Board, its own package: `cd core/web && bun run typecheck && bun run lint && bun run test`. It talks to
  the kernel through `src/board/contract.ts` (`ROUTES`, imported as types only) and one fetch wrapper (`web/src/kernel.ts`'s
  `api`). `bun run dev:board` serves it on a real kernel with seeded fixtures at http://localhost:5173
  (`--state fresh|empty|full`, `--slow <ms>`).

## Modules

- `modules/<m>/manifest.yaml` is a protocol 2 module; `modules/defaults.json` is the default bundle.
- The module API is SemVer and every user's own modules depend on it: add, don't change. A change to it also updates the
  [module contract](../docs/design/module-contract.md), which covers versions, loading, local module pins and what each
  minor added.
- An event delivery is database work only, in 5 s; a module makes its calls from its work pass.
- A local module runs only the commit a reviewed write pinned.
- Agents, skills and routines: [modules/agent-anatomy.md](modules/agent-anatomy.md).

## Where each area is documented

Paths in these docs are relative to `core/` unless they start with `core/`, `docs/` or `scripts/`.

- Apps platform: [apps-platform](../docs/design/apps-platform.md) (gate, health tick, Board pages, data tools, PR previews) and [app-deploys](../docs/design/app-deploys.md) (post-deploy checks, images from source, compose apps).
- Models and tools: [models-and-tools](../docs/design/models-and-tools.md) (tool search, provider outcomes, `ModelErrorKind`, core task tools).
- Work: [work](../docs/design/work.md) (fact waits, unarmed tasks, loop guards, phone approvals, teams, dispatch, incidents), [events-and-delivery](../docs/design/events-and-delivery.md) (module delivery, ticks, source passes, task search) and [fleet-settler](../docs/design/fleet-settler.md) (the settler and owner calls).
- Sandbox: [sandbox-and-checks](../docs/design/sandbox-and-checks.md) (foreign-runtime adapters, check runs, the model canary); see also [sandboxing](../docs/design/sandboxing.md).
- Modules: [code-review-module](../docs/design/code-review-module.md), [code-and-ship-modules](../docs/design/code-and-ship-modules.md) (repo sharing, Ship repair, flow churn, approval carry-forward), [sign-in-and-build-handover](../docs/design/sign-in-and-build-handover.md) (`build_kit`, `propose_module`, vendor sign-in callbacks), [calls](../docs/design/calls.md) (the assistant in the owner's video calls) and [calls-service](../docs/design/calls-service.md) (the container that sits in one).
- Updater and release: [updater-and-release](../docs/design/updater-and-release.md) (release image, module services, upgrade problems, diagnosis).
- Vault: [vault](../docs/design/vault.md).
