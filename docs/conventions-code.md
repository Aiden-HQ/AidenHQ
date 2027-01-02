# Conventions: code

How code is written in any repository. The rule set: this file, `conventions-design.md` (product design),
`conventions-safety-delivery.md` (safety, UI, delivery), `conventions-web.md` (React) and the area files
`conventions-core-{store,runtime,modules,sandbox}.md`. Read this one for every code change, with `cat`. Each rule starts
with MUST (a check enforces it where one exists) or SHOULD (weighed by author and reviewer), and names its check where one exists.

A rule is one bullet with a stable id, `[R:<area>.<slug>]`. Cite it by id (`[R:code.no-any]`) anywhere else; never copy its
text (`[R:design.rules-once]`). `bun run lint` fails on an unknown id, a duplicate definition or a rule restated elsewhere.

- **[R:code.typescript]** MUST: new code is TypeScript (`.ts`/`.tsx`), run directly by Node 24 with `.ts` import specifiers.
  Typechecking is TypeScript 7 (native, pinned in every package, strict). It has no programmatic API: code importing
  `typescript` as a library uses `@typescript/typescript6`. JavaScript stays only where something loads a fixed `.js`/`.mjs`
  name (a plugin entry point, a git credential helper, linter configs, the app starter's runtime files).
- **[R:code.lint]** MUST: lint is Oxlint (Stylelint for the board's CSS). Project rules are small JS-plugin rules in
  `lint/aidenhq-plugin.mjs` (repo-wide) and beside each `.oxlintrc.json` (`core/web`, `core/modules/apps-platform/starter`).
- **[R:code.no-any]** MUST: type every value; use `unknown` and narrow it. `any` is banned in every line outside the Board web (`core/web`: its own lint config). Enforced by: `typescript/no-explicit-any` (`.oxlintrc.json`: `core/`, `scripts/`, `ops/`, `lint/` and `.github/`).
- **[R:code.no-suppressions]** MUST: fix the type or the code. `@ts-ignore`, `@ts-expect-error` without a reason and lint-disable
  comments are banned in every line outside the Board web. Enforced by: `typescript/ban-ts-comment`, `aidenhq/no-lint-suppress`.
- **[R:code.as-at-boundaries]** MUST: `as const` and `as unknown` are fine. Any other `as` sits at a parsed boundary and carries
  `// as: <why>`; elsewhere derive the type instead of asserting it (every line outside the Board web). Enforced by: `aidenhq/no-as-assertion`.
- **[R:code.unions-exhaustive]** MUST: model variants as discriminated unions on `kind`, and end every `switch` over one with a
  `never` check so a new variant fails to compile.
- **[R:code.branded-ids]** SHOULD: give ids that can be mixed up (task, agent, user) distinct branded types.
- **[R:code.schema-at-boundary]** MUST: validate once at every boundary (HTTP, tool input, file, database row, model output)
  with a Zod schema and derive the type from it. Inside the boundary, trust the types: no defensive re-checks.
- **[R:code.module-entries]** MUST: a module is a folder with one public entry (`index.ts`). Import another module only through its
  entry; no import cycles. Enforced by: `.dependency-cruiser.mjs` (`bun run boundaries`).
- **[R:code.reader-load]** SHOULD: a new reader answers "where does X come from?" and "what can change X?" in under 30
  seconds. A file over 1,000 lines is checked for two jobs, and a PR that pushes a file past 1,000 is presumed wrong
  (a review rule, not a gate). Checked by: code review.
- **[R:code.refactor-pin]** MUST: a refactor is pinned first by a flow test that passes before and after (name it in the PR);
  where none exists, write it first. A big reshape also compares the old and new outputs on the same inputs. A change of
  medium risk or above names the one fact its safety rests on and proves it by running code. A bug found on the way is
  reported, not fixed inside the refactor. Checked by: code review.
- **[R:code.tests-through-entries]** MUST: tests import a module only through its entry, so a refactor inside it breaks nothing. Enforced by: `.dependency-cruiser.mjs`. A test is no consumer of an entry's export: an export only tests reach carries `// test seam: <why>` at the export (a real-Docker e2e that needs a custom compose project, a clock production does not inject), and `scripts/lint/dead-exports.ts` skips it.
- **[R:code.seam-tests]** SHOULD: test flows, not units: a test drives the product through its real entry (an HTTP route, a tool
  call, an inbound event, a module's tick) on a real Postgres and asserts what a user or caller sees. Almost no unit tests:
  one end-to-end proof per behaviour family, none for obvious code, test lines well under the code they cover. Each test
  fails when behaviour breaks and survives a refactor; a unit test is kept only for a pure function whose cases a flow can't
  reach cheaply (a parser, a policy table), and is deleted once a flow covers it.
  - Assert behaviour and structure, never the wording of a handbook, prompt, README, comment, shell script, unit file,
    workflow or CSS: run a script against a stub, or leave it untested.
  - Skip tests of test machinery (CI-config evaluators, file-to-suite maps), except a check that proves a gate bites.
  - A fix adds at most the test that fails without it, edited into the flow file that owns the behaviour.
  - A flaky test follows [R:code.test-determinism]; deleting tests is welcome.
  - MUST keep the cheap proofs: the only test of a security behaviour, a migration or storage format, or the module API
    contract stays, and a test that currently fails is reported as a possible bug, not deleted.
- **[R:code.test-determinism]** MUST: a test waits on a condition, never on wall time: an injected clock or fake timers, no real
  sleep. Move the clock, then kick the loops once and wait for the state (`core/test/until.ts`); a background loop's backstop
  timer never decides a test. A test that passes only on a fast machine is a flaky test.
  A test that fails intermittently is deleted unless its failure exposes a product bug, which is fixed instead; no retries or reruns. Enforced by: `scripts/lint/new-test-bans.ts` (a sleep on an added test line, unless marked `// sleep: <why>`).
- **[R:code.test-world]** SHOULD: a flow file boots one world (`core/test/shared-world.ts` `sharedWorld`) and resets the state its
  tests touch between them, instead of a world per test; a test that needs a fresh boot (restart, upgrade, migration) says so
  in its name. A reset deletes rows in one transaction (`truncateModules`), never `TRUNCATE`: a loop still finishing the
  previous test holds locks, and an exclusive lock deadlocks it.
- **[R:code.test-budget]** SHOULD: every test file finishes under about 30 s on CI and every test under the 30 s timeout; split a
  slower file or move what makes it slow (a container, an image build, a real restart) to a tier ([R:code.test-tiers]).
- **[R:code.test-tiers]** MUST: tests run in tiers, chosen by `.github/ci/select.ts` (the single selector) and run locally with
  `node scripts/ci-local.ts` before a push:
  - Every PR push: the suites and core flow tests the diff affects (Bun's import graph plus each changed module's tests and
    named flows); a change to a true root (`core/src/kinds`, `core/src/store`, `core/sdk`, migrations, lockfiles, CI itself)
    runs every flow test. Run locally with `node scripts/ci-local.ts` (`--list` shows the selection; core flows need
    `cd core && bun run db`): in an agent box or a ship fix round it runs only the narrowed set (the changed tests and the
    touched modules' own flows), including for a shared-root change, and CI runs the full import-graph set; `FULL=1` runs
    everything.
  - Main: every core flow test (`cd core && bun run test`) plus the small suites, in balanced legs.
  - Nightly, a PR or main push touching their paths (`.github/ci/areas.json` `tiers`) and every release cut, on the exact sha released:
    `cd core && bun run test:sandbox` (gVisor sandbox), `bun run test:browser` (the browser and Meet services' image),
    `bun run test:image` (the release image) and `bun run test:restart` (in
    core-pg's legs; its paths are the kernel code its worker boots);
    `bun run bench` (the wake bench) in the nightly only. Run the one your change touches before pushing it.
  - A test that needs Linux, Docker, the dev Postgres or a browser uses `core/test/gates.ts`: it runs on CI (where a missing need
    fails it) and skips locally, saying why. Enforced by: `scripts/lint/new-test-bans.ts` (a `skipIf` on an added test line).
- **[R:code.corrections-become-checks]** SHOULD: a correction made twice (by the owner or a reviewer) becomes a lint rule, type,
  test or script whose error message names the fix, and its prose is deleted in the same change. Add no allowlist or CI
  check for a rule that happens once.
- **[R:code.gate-ladder]** MUST: one gate ladder, seconds long: typecheck, lint, boundary check and the affected tests run in the
  agent's own loop (`bun run aidenhq:fast-check`), and CI runs the same checks plus what a diff needs. A slow gate is a defect.
  Static checks carry what unit tests used to: types ([R:code.no-any], [R:code.unions-exhaustive]), `bun run lint`
  (Oxlint, the project rules, dead exports `scripts/lint/dead-exports.ts`, rule ids `scripts/lint/rule-ids.ts`) and
  `bun run boundaries` (module entries, [R:core.modules-through-sdk]). Enforced by: `.githooks/pre-commit` (staged lines) and `bun run lint`.
- **[R:code.comments]** SHOULD: write a comment only for a non-obvious why, in one line: an invariant, trust boundary, API quirk or
  ordering trap. No restating, narration, history, section/issue/PR numbers, review-round notes or commented-out code. A
  "don't change this" comment is a missing test or type: write that instead. Rationale goes to the module README or
  `docs/design/`, a still-true TODO to a GitHub issue. SHOULD also strip deslop from code you touch: try/catch or guards on trusted
  internal paths, casts that only silence types, nesting that early returns flatten.
- **[R:code.security-critical-review]** MUST: code for auth, the vault, grants, policy and signing gets tests derived from its
  spec and a dedicated Codex Astra (high) security review before it merges; real findings are fixed on the PR.
