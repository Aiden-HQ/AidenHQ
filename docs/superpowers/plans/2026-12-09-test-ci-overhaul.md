# Test and CI overhaul (2026-12-09)

Owner direction: almost no unit tests, end-to-end flow tests instead; CI runs only what a change affects; a pull request's
CI finishes in under 1 minute and a push to main in under 2 minutes. Slow, environment-heavy tests go to a local and
nightly tier.

## Where we start (measured 2026-12-09)

**CI, last 60 main pushes and 41 PR runs (GitHub-hosted, 4 CPUs)**

| | median wall | p90 | red runs |
|---|---|---|---|
| main push | 638 s | 722 s | 16 of 60, mostly flaky core-pg tests |
| pull request | 160 s | 195 s | |

Per job (median):

| job | main | PR | notes |
|---|---|---|---|
| core-sandbox | 618 s | path-only | test step 588 s; on every main push |
| core-pg all-k/3 (main) / fast-k/4 (PR) | 296 s | 106 s | PR leg: about 30 s setup, 50-70 s tests |
| core-pg restart | 110 s | | |
| core-image | 99 s | | build 27 s, test 48 s |
| core-pg bench | 62 s | | |
| policy | 48 s | 36 s | age and pin checks 21 s |
| packages (N), modules (N), board | 34-46 s | 31-44 s | mostly legacy suites |
| checks (the plan every test job waits for) | 10 s | 11 s | plus about 3 s queue: serial before any test |

Before any test runs, a PR spends about 55 s: queueing, the `checks` hop, the leg's setup, then `ci-required`.

**Tests**

| tree | files | tests | in CI |
|---|---|---|---|
| core: flow or integration (a real Postgres world) | 279 | 2,684 | yes |
| core: module-level with real I/O (processes, HTTP, temp dirs) | 64 | 444 | yes |
| core: unit or pure function | 142 | 870 | yes (36 files are the board UI's) |
| legacy (kernel/, modules/, services/, scripts/) | about 650 | about 4,900 | yes, though retired |

core's measured test time is about 6,800 s across 318 files; 179 files over 3 s hold 6,750 s of it. Some 94 fast-tier
files are missing from `core/test/timings.json`, so the PR tier runs files it believes are fast but that take 20 s or more.

**Where the time goes**

- **World boot per test:** most module and flow tests boot a fresh world. On an idle runner, `world()` takes 0.11 s and
  `hostWorld()` 0.4 s plus 0.18 s to close; `githubWorld()` takes 1.0 s. A github code-host test body runs 0.1-0.6 s on top
  of that. With four files running side by side, this doubles: 333 of 768 tests in one main leg take 1-3 s each.
- **Background loops wake on backstop timers.** The engine, scheduler and consumer wake every 1 s; notify, search and
  sandbox every 5 s. A test that moves the clock waits for the next backstop.
  - Kicking every loop on every poll made the source port suites 2-3x faster.
  - It also made module-worker tests 45% slower, so loops are kicked once per clock move instead.
- **Wall-clock waits in product code.** For example, server-manager's reboot waits 5 s: its API test takes 406 s for 24
  tests.

**Flaky on main** (each failed at least once, then passed on a re-run)

- Fixed in #3690:
  - the ship tick close;
  - refused-module subscriptions;
  - the rate-limit hold;
  - a saved sign-in's backoff;
  - a stop in a thread.
- Fixed in #3697: the sandbox "oom" and "untrusted plan session" tests.
- Open, in the flake lane: "task_handoff ... waits for the owner's reply" (failed 3 times) and "expired window shows
  resync, not silence". About 1 in 200 sandbox runs, a box misses its first latch.

## The plan

1. **Flakes first.** Fix each race at its cause: wait on state, never retry or lengthen a timeout.
2. **Legacy out of CI.** Remove the retired tree's suites. Keep what current CI reads from it: the supply-chain checks
   and the published SDK.
3. **The job graph.**
   - **No planning hop:** each job selects its own work in its first seconds, and a job with nothing to run passes at once.
   - **One selector:** `.github/ci/select.ts`. It takes the union of `bun test --changed=<base>` and its own rules for
     edges the import graph can't see: a module's manifest, handbooks and named flow tests; migrations; fixtures; the SDK
     workspace package.
     - A shared root runs the full fast set: core/src, core/sdk, a lockfile or the CI config.
     - A diff that can't be computed runs everything.
   - **Fixed core legs**, balanced by `--timings`.
   - **Postgres** starts first, beside checkout and install.
   - **Small suites** fold into one job.
   - **Sandbox, image, restart and bench** run nightly, and on a push only when their own paths change.
4. **Tests.**
   - One world per file or per journey, not per test.
   - Journeys drive the real core through its seams (MCP tools, events in, effects out).
   - Delete unit tests a flow covers.
   - Make time injectable where product code sleeps, and kick loops once when a test moves the clock.
   - Property-based tests only where a pure function has a real input space.
   - Lanes split by directory: github, dev modules, server-manager, sources, two flow batches, the rest of the flows, and
     the remaining unit tests.
5. **Static checks instead of tests where they fit.**
   - These exist already: dead exports (`scripts/lint/dead-exports.ts`), import boundaries (`.dependency-cruiser.mjs`)
     and duplicates (jscpd).
   - Add a rule that module code reaches the kernel only through the SDK, and tighten types where a test only guards a
     shape.
6. **Guidelines.** The test tiers with the exact local commands, flow-first, and the static checks to rely on, in
   `docs/conventions-code.md`, the `engineering-standards` skill and the engineers' handbooks.
7. **Mutation spot check** on two or three critical modules, if cheap.

Targets: a typical PR under 60 s end to end; main under 120 s; no flaky test left on main. Each phase's PR records its
numbers against these.
