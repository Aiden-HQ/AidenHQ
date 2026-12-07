# Coding eval: which harness is the default

Task 10 of the phase 6 plan. It runs the same recorded coding tasks through each harness arm (`codex`, `claude`, `pi`), all on
`~deepseek/deepseek-flash-latest` at high effort through the real kernel, launcher, gateway and computer image, and picks
the default harness (`openRouterHarness` in `src/sandbox/session.ts`) by the rule below. It runs on a throwaway Linux VM
(Docker, 16 vCPU or more), never on the live server; the private fixture store never leaves the owner's machine except as
the one set file on that VM, which is deleted with it. Only aggregates go in a PR.

## What an item is

One recorded Engineer job: the first job of a task (it has a prompt, ran as an Engineer and finished) on `Aiden-HQ/AidenHQ`,
whose task has exactly one agent PR with a clean single-branch history (no merge from `main`, at most 30 commits, 1 to 20
files, 5 to 600 changed lines).

- **Brief:** the recorded prompt's task block (`## Task` up to `## Your reply`); the handbook is dropped.
- **Base:** the parent of the PR's first commit.
- **Reference:** the PR's final diff (merged, or the closed PR's last), shown only to the grader.
- **Sample:** 6 dev and 24 test items drawn with a fixed seed (`build-set.ts`), stratified by terciles of the reference's
  changed lines. Written to the store as `coding-eval-set.json`.

## How a session is isolated

- Each item has its own bare repo cut at its base (`local/<id>`, history up to the base and nothing after), served by the
  product's own bundle route. No default-branch head, no other ref, no `also`.
- No volume: each session starts on the image with empty caches.
- `net.sh` drops every box egress except the launcher's box listener (the product repo is public).
- A session's `code_session` call is made by a scripted parent; nothing is pushed. The candidate is the worktree of the
  session's last checkpoint (uncommitted work counts as the candidate, but only a `done` status passes).
- **Check evidence.** The session reads `.aidenhq/computer.yaml` from its repo's default-branch head — for a cut item that
  is `main` at the item's base — so an item declares a check only when its base already carries one (at least one of
  `typecheck` and `test`). A rerun uses only items whose base does: the recorded bases from before the declaration landed
  (2026-12-06) are left out and the reduced set is built and recorded, never edited into an item's history. Working egress
  installs dependencies but supplies no evidence by itself: a base without a declaration runs no check and ends
  `unverified`.

## Grading

`judge.ts` with `grader.md` on the checker model (`~openai/gpt-luna-latest`): three runs and a majority vote, per candidate,
arm labels never shown. Output `{ accomplishes, regression, reason }`.

**Pass:** the majority says `accomplishes && !regression`, **and** the session's `CodeStatus` is `done` — every declared
check ran at the final head on a clean tree. A timeout, no commits, a dirty tree, a failed harness, `unverified` (no declared
check) or a failed declared check is a fail. `unverified` never passes, and `report.ts` refuses to select a default while any
item is `unverified`, so a comparison cannot fall to the cost tie-break on the grader's word alone. (The first run's bases
predated `.aidenhq/computer.yaml`, so every item ended `unverified`: that run is not a valid pick.)

## Pre-registered rule (written before the first test-set run)

- **Pick:** the arm with more test passes. When they are within 2, the lower median cost per job wins, then the lower median
  wall time. Cost is the session's envelope spend; wall time is the box's running time.
- **The loser's adapter is deleted only when passes decide the pick** (a margin over 2). Otherwise the default is set by the
  tie-break and both adapters stay.
- Tuning (preamble, harness configuration) runs on the dev set only. The test set runs at most 3 times in total, each with a
  named configuration, and every run is reported.
- Session deadline 25 minutes. An item is submitted only when a session slot is free (12 at a time), so every item gets its
  whole budget.

## Results

Test run 1 of at most 3 (24 items per arm; image `aidenhq-computer:912ae987836d`, Codex 0.166.0, Claude Code 2.1.330, both on
`~deepseek/deepseek-flash-latest` at high effort; no configuration was tuned on the dev set):

| | Codex | Claude Code |
| --- | --- | --- |
| Passes (of 24) | 8 | 7 |
| Statuses | 22 unverified, 1 uncommitted, 1 timed out | 21 unverified, 2 stopped at the deadline, 1 no changes |
| Median cost per job | $0.0472 | $0.0403 |
| Median wall time | 375 s | 351 s |
| Total cost | $1.49 | $1.52 |

Passes by size tercile (small, mid, large): Codex 5, 3, 0; Claude Code 4, 3, 0. Item by item: both pass 5, only Codex 3, only
Claude Code 2, neither 14. Three of 144 grader votes were unusable (the model returned nothing) and count against the item.

Outcome: not a valid pick. Box egress was refused, so no session could install dependencies, and the recorded bases predate
`.aidenhq/computer.yaml`, so no check was declared and every item ended `unverified`; the grader alone decided. Codex stays
the default (`openRouterHarness`) until a rerun with working egress, a declared check at every item's base and a `done`
status for each pass applies the rule. Both adapters stay.

## Not measured here

Today's arm (the recorded jobs' own outputs and CI), the "matches today" cost gate, the frozen-kernel dependency, and the
restart trials (3 kernel kills, 2 `systemctl restart docker`) are follow-ups. Phase 6 does not close on this PR's pick alone.

## Startup timing

Every record carries `startup` (`startup.ts`): from the `code_session` call to the first model call, split into parts, plus
the time to the first tool call and to the session's end. Each part runs between two timestamps that already exist:

| Part | From | To |
| --- | --- | --- |
| admit | the call (the parent's clock) | the sandbox row's `queued_at` |
| pickup | `queued_at` | the launcher writing `session.json`, just before `docker run` (its mtime) |
| container | `session.json` | the runner's `runner started` progress line (gVisor boot and the runner's own start) |
| repo | `syncing the repo` | `repo synced` (bundle fetch and unpack) |
| prep | `repo synced` | `harness started` (skills, setup, services) |
| boot | `harness started` (spawn) | `harness ready` (the harness has the prompt) |
| precall | `harness ready` | the first model call's spend row (`core.spend.at` under the session's envelope) |

The first tool call is the runner's `first tool call` line. A relaunched session has no timing (its first start is gone).
`report.ts` prints the median and p90 per arm of every part and total before grading; `--timing` prints only that, with no
key. `runtime-timing.ts` times whole runs (to box start, harness ready, first model call, first tool call and done) on a
trivial task and a recorded Fleet Steward prompt, cold and pre-booted (derived), over at least 10 runs; its header has the
command.

## Run

```sh
bun evals/coding/build-set.ts --mirror <bare clone of the product repo, with +refs/pull/*/head fetched>

# On the VM (Docker with runsc, 16 vCPU or more), the image built (`bun run image`), Postgres on 54318 (`bun run db`):
sudo bash evals/coding/net.sh                                   # as root: the egress rule
# then as a user in the docker group (the launcher runs boxes as its own uid; production's is root, and the harness sets IS_SANDBOX):
cat <eval key file> | bun evals/coding/run.ts --set set.json --split dev --mirror aidenhq.git --image <tag> --out out-dev
cat <eval key file> | bun evals/coding/report.ts --set set.json --split dev --mirror aidenhq.git --out out-dev
```

Boxes run under gVisor (`SANDBOX_RUNTIME=runsc`, the default here; `runc` only by setting it). The recorded run below used
`runc` on a throwaway VM without gVisor, with `net.sh` as its only boundary.

The key is read from stdin and held in memory; it is never written to disk or passed to a box (boxes hold only their
sandbox token).
