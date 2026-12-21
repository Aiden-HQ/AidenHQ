# Architecture Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan lane by lane. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the P0 and P1 fixes from the architecture review (plus three concrete P2 items) as nine independent
lanes that build in parallel and merge in a fixed order.

**Architecture:** Every change edits an existing seam: the work engine, the write record, the event router and
consumer, the module host's tier table and grants, module manifests and handbooks, the scheduler, the updater, sources
and the context builder. No new service, broker, scheduler or memory engine.

**Tech Stack:** Bun 1.4.5, TypeScript, PostgreSQL 18 migrations in `core/migrations/`, Bun tests, the Board (React),
GitHub Actions in `aidenhq-distro`.

**Spec:** `docs/design/architecture-review-fixes.md` (each lane's full design, files, tests and tasks).

## Global Constraints

- Meet `engineering-standards`. Run every test command as `~/.local/bin/tmo 600 <cmd>`; locally run only the test files
  you touch and let CI run the full suite. Never run repo suites on the EX44.
- Each lane builds in its own worktree from fresh `origin/main` (`git -C AidenHQ worktree add <scratchpad>/wt-<lane> -b
  <branch> origin/main`). Never branch, commit or stash in the main checkout.
- Before every push, run the local Codex review (`codex exec review --base origin/main -m gpt-6.2-sol -c
  model_reasoning_effort=medium -o <scratchpad>/review.md < /dev/null`) and fix every important finding.
- One PR per lane, against `main`, squash-merged, Conventional Commit title. Mark ready only when final; the builder
  watches the mandatory review and pushes one fix commit, then one final commit.
- The owner decisions and cross-lane decisions at the top of the spec are fixed. A lane that wants to cut or reverse one
  stops and reports instead.
- Telemetry contract (`core/src/kinds/telemetry.ts`) is not changed by this plan.
- Before building, give Aiden a heads-up (`node ~/.aidenhq-watch/aidenhq-ops.mjs msg chief-of-staff`) listing the
  areas below so the fleet holds work there; post each PR when it merges.

## Lanes

| Lane | Title | Model | PR title |
|---|---|---|---|
| L1 | Work engine: Stop, hand-over, blocker outcomes, fair slot | opus | `fix(work): keep obligations through stop, hand-over and merge` |
| L2 | Uncertain writes: backoff checks, agent settle, Needs You | opus | `fix(writes): keep checking unknown writes and route them to the agent` |
| L3 | Router hold-back and caught-up subscription skip | opus | `fix(events): hold failed routing and skip caught-up readers` |
| L4 | Third-party parity and effective-grant consent | opus | `feat(modules): give third-party modules official powers` |
| L5 | Replaceable Engineer, portable guidance, guide repair, housekeeping | sonnet | `feat(engineering): select the code agent once and keep roles portable` |
| L6 | Missed-period catch-up, capacity floor, max_parallel, stalled repairs | sonnet | `fix(scheduler): catch up by period and size capacity to the host` |
| L7 | Updater dump generations and Sigstore-signed releases (product + distro) | sonnet | `feat(updater): verify signed release metadata` / distro `feat(core): sign release manifests` |
| L8 | Feed demand from consumers, per-account MCP tool listing | sonnet | `fix(sources): let consumers declare feed demand` |
| L9 | Selected prompts before ranking, memory without a page ceiling | opus | `fix(context): select prompts before ranking; uncap stored memory` |

All nine start at once. L7's distro PR merges before its product PR; L7's first task is the
sigstore-under-`bun build --compile` spike, which must pass before the rest of L7.

## Migrations (fixed names, so lanes never collide)

| Lane | File |
|---|---|
| L1 | `core/migrations/202612220100_fact_wait_item.sql` |
| L2 | `core/migrations/202612220200_write_proof_ended.sql` (adds `writes.unknown_at`, `proof_ended_at`, `owner_needed_at`, `tool_calls.account`) |
| L3 | `core/migrations/202612220300_route_withheld.sql` (also `core.event_replays`) |
| L6 | `core/migrations/202612220400_max_parallel_unbounded.sql` |
| L8 | `core/migrations/202612220500_tool_account.sql` (nullable `core.tools.account`) |

Each migration is expand-only and safe on main alone.

## Shared files and merge order

Exclusive files are listed per lane in the spec. These files are edited by more than one lane; each lane edits only its
named hunk, and later-merging lanes rebase (`git pull --no-rebase origin main` into the lane branch, never force-push
an open PR):

| File | Lanes (owner first) | Hunks |
|---|---|---|
| `core/sdk/src/manifest.ts` | L4, L6, L8 | L4 tier checks and prompt selection; L6 routine `catch_up`, agent `max_parallel`; L8 `feeds`, `feed_repos` |
| `core/src/modhost/declarations.ts` | L4, L6 | L6 template `catch_up` only |
| `core/src/settings/kinds.ts` | L4, L6 | L6 `max_parallel` bound only |
| `core/src/runtime/index.ts` | L3, L6, L8, L2 | L3 router replay wiring; L6 `computersMaxOf`; L8 `enabled()`; L2 settle wiring |
| `core/src/loop/tools/index.ts`, `core/src/loop/core-kit.ts` | L2 | `write_settle` registration only |
| `core/src/work/fact-waits.ts` | L1, L2 | L2 one wiring line in `taskWaits()` |
| `core/prompts/rules.md`, `core/modules/chief-of-staff/{manifest.yaml,prompts/privacy.md}` | L4 | privacy move ships with the prompt rule |
| `core/launcher/kinds.ts` | L4 | per-module check cache volume |
| `core/src/kinds/index.ts` | L4 | `MarketplacePin.consent` field only |
| `core/src/runtime/settings-host.ts` | L4, L8, L5 | L8 `settings.feed_repos` host fn; L5 `code_agent` in the core read allowlist |
| `core/src/settings/core-settings.ts` | L5, L6 | L5 `code_agent` setting; L6 `computers_max` doc |
| `core/src/loop/tools/fleet.ts` | L5 | fleet catalog row |
| `core/src/sources/pass.ts` | L3, L8 | L3 disposition cleanup exemption (~762); L8 `required` call sites |
| `core/src/loop/codex-tools.ts`, `core/src/loop/dispatch.ts` | L2 | resolved `account` on `core.tool_calls` |
| `core/src/code/computers.ts` | L4, L8, L6 | L8 shared repo-pointer helper; L6 comment |
| `core/src/work/subscribe/deliver.ts` | L3, L4 | L4 lines ~504-505 only |
| `core/src/work/board.ts` | L1, L2 | L2 snooze `Ref` only |
| `core/src/board/contract.ts` | L2, L4 | L2 `delivery` NeedRow only |
| `core/src/tool-rows/core.ts` | L2, L3, L9 | L2 `write_settle` row; L3 description text; L9 memory rows |
| `core/src/loop/render.ts` | L1, L2 | L1 `unblocked` and stopped `wait.ended` framing lines; L2 `write.unresolved` WAKES line |
| `core/src/modhost/tools.ts` | L4, L8, L2 | L4 the `appNeed` caller (~166); L8 `listAll`/`listOf` and the supplying-account binding; L2 returns the resolved account |
| `core/test/flows/subscribe.test.ts` | L3, L4 | separate cases |
| `core/test/flows/context.test.ts` | L4, L9 | separate cases |
| `core/src/loop/context.ts` | L9, L1 | L9 `selectPrompts` before ranking; L1 the `ensureContext` holder fence (merges first) |
| `core/modules/{chief-of-staff,intake,apps-platform,ship}/manifest.yaml` | L4, L5, L8, L9 | L4 chief-of-staff privacy entry; L8 `feeds:` lines; L9 intake grant line |
| `core/package.json` + lockfile | L7 | one dependency (`sigstore`) |
| `core/sdk/package.json`, `MODULE_API`, `manifest.schema.json`, `core/sdk/src/host-fns.ts` | L4, L6, L8 | each lane bumps the SDK and `MODULE_API` minor once, in merge order: L4 (3.11), then L6 (3.12), then L8 (3.13); each rebases onto the merge head, takes the next minor and regenerates `manifest.schema.json`; L8 adds the `settings.feed_repos` declaration |
| `docs/conventions-*.md` and their synced copies | L2, L4, L5 | each reruns `scripts/sync-shared.ts`; L5 merges last of the three |

**Merge order:** L4 → L1 → L2 → L3 → L6 → L8 → L9 → L5 → L7 (distro PR any time before L7 product). A lane that is
green earlier waits only for the lanes ahead of it that share a file with it; lanes with no shared file merge on green.
After each merge, the next lane merges main in and reruns its touched tests.

## Integration (after all lanes merge)

- [ ] Run the review's probes against the new main and record before/after: `footprint.mjs` (idle commands: 3 with any
      number of caught-up subscriptions), `portability-probe.mjs` (Review Chaser keeps its Slack draft as third-party),
      `engineer-replacement.mjs` (third-party Engineer keeps 27 of 27), `late-fact.mjs` (no wake after Stop).
- [ ] Dev build on the EX44 (`aidenhq-updater update --build <sha>`) and a live check: Stop a task with a pending fact,
      reassign a task with owed input, a routine missing two mornings, install the Review Chaser starter as
      third-party.
- [ ] Update `docs/` and handbooks that still name "the Engineer" (fleet-steward, intake, tasks `delegate-work`) to "the
      code agent" in one follow-up commit.
- [ ] Remove the worktrees and branches.

## Review Focus (for Astra)

1. A lane design contradicts an owner decision or a cross-lane decision.
2. A behaviour that works today is lost without an equal replacement (hand-over, memory rewrite, catch-up default,
   router replay, consent, dump restore).
3. A concurrency, ordering or idempotency hole: Stop/hand-over/merge races, router hold-back ordering, write backoff and
   settle racing a late proof, slot handoff leaving a slot idle.
4. A parity change that keeps a restriction that is neither isolation nor owner identity, or opens one that is.
5. Two lanes editing the same lines, a migration that is not expand-only, or a merge order that leaves main broken.
6. Anything more complex than needed: name the simpler design.
