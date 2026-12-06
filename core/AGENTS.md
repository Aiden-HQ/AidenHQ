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
  (`core/web/PORTED.txt` lists every file that differs from the copy; `scripts/check-web-copy.ts` checks it). It has its own
  package, lint config and tests: `cd core/web && bun run typecheck && bun run lint && bun run test`. `bun run dev:board`
  (in `core/`) serves it on fixtures at http://localhost:5173 (`--state fresh|empty|full`, `--slow <ms>`).
