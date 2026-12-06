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
- A module's `services:` are placed by the updater: the host-apply body carries official modules in `foreign_enabled` and
  local and third-party ones as `module_services` (`ModuleServiceSpec` and `placement` in `src/kinds`, derived by
  `moduleServices` in `src/modhost/services.ts`); a worker reaches only its own module's service through `services.call`.
