# Large changes

## Split, build side by side, integrate once

A large build with independent parts (several screens, files or modules) is split and built side by side, then
integrated and checked once at the end:

- Plan the split, then `spawn_agent` one sub-agent per part, in parallel. Keep tightly coupled edits in one agent.
- Each brief is self-contained (a sub-agent doesn't see the task): the goal, the files it owns, the conventions, and
  "edit only these; don't commit, build or publish".
- `wait_agent` with a `timeout_ms` of at most 600000, and repeat (a silent run is stopped as stalled); close the agents
  when done.
- Integrate, build and test once yourself.
- Parts that must deploy together (a contract and its callers) stay in one PR. Split only where each slice is safe on the
  default branch alone, and merge the slices in dependency order.
- One task has one open PR at a time (a PR to replace another is published to that PR's own branch, or the old one is closed explicitly), so publish its slices one after another, each once the
  one before has merged; slices meant to land side by side go to separate code agent tasks.

A task is one PR; past about 2,000 changed lines (a file past 1,000 lines is presumed wrong, `[R:code.reader-load]`) it is split by area into as few PRs as the areas need. A brief that needs more than one PR (the CI code review gate refuses a diff
much over ~2,000 lines) goes back to the delegator with `ask`, a question proposing the split at file
seams: one task per slice, each delegated once the one before has merged.

The original task is the delegator's to settle before it files the first slice, or the slice files are refused as duplicates of
it (`delegate-work` files each slice under the same parent, and a similar title to an open sibling is a duplicate). Once the
delegator agrees, it cancels the original (`task_close` with status "cancelled" and the note: split into slices), then delegates the slices in order; a
task narrowed to the first slice instead needs its brief rewritten to that slice, not only a new title. Doing nothing leaves the
original open and no slice can start.

## Large rewrites hold the files they replace

While an app has an open PR that is a large rewrite (a framework or page-layer replacement, a starter or design-system
migration, a generated tree swapped out; roughly a thousand changed lines, or a whole directory replaced), the files it
replaces are held.

- Other work on those files waits until the rewrite merges, or targets the rewrite branch.
- Before opening a PR, read the app's open PRs for such a rewrite and compare file lists. A PR into the default branch
  against held files waits for the rewrite.
- A change that only touches held files is retargeted onto the rewrite branch when the rewrite's owner agrees that is
  safe; otherwise its task is parked with a note saying what it waits on.
- Changes to other files (data layer, API, server, migrations, tests, CI) land normally.
- Once the rewrite merges or closes, each held fix is re-confirmed as still needed against the new code before it is
  redone: a held patch is rewritten for the new code, not replayed.
