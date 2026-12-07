# Coding eval: which harness is the default

Task 10 of the phase 6 plan. It runs the same recorded coding tasks through each harness arm (`codex`, `claude`), both on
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
  session's last checkpoint (uncommitted work counts as the candidate, but only `done` or `unverified` statuses pass).

## Grading

`judge.ts` with `grader.md` on the checker model (`~openai/gpt-luna-latest`): three runs and a majority vote, per candidate,
arm labels never shown. Output `{ accomplishes, regression, reason }`.

**Pass:** the majority says `accomplishes && !regression`, **and** the session's `CodeStatus` is `done` or `unverified`.
A timeout, no commits, a dirty tree, a failed harness or a failed declared check is a fail. (The recorded bases predate
`.aidenhq/computer.yaml`, so no checks are declared: items end `unverified` and the grader alone decides.)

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

Outcome of the rule: the passes are within 2, so the lower median cost decides: **Claude Code**, now the default
(`openRouterHarness`). Passes did not decide, so both adapters stay. The difference between the arms is within the noise of
24 items; the cost and time edge is what the rule rewards.

## Not measured here

Today's arm (the recorded jobs' own outputs and CI), the "matches today" cost gate, the frozen-kernel dependency, and the
restart trials (3 kernel kills, 2 `systemctl restart docker`) are follow-ups. Phase 6 does not close on this PR's pick alone.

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
