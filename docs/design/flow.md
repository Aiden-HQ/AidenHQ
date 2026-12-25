# Flow: where the fleet's time goes

The Flow page shows, for each piece of work, how long each step took and where it sat idle. The purpose is to decide what to fix next
in the system (a gate, a handbook rule, a tier, capacity), not to grade agents or people (owner). Slices by actor exist to find system
causes, never to rank.

Rules that bind (owner):

- A gap with no recorded cause shows as `unknown`; a reason is never guessed.
- Flow uses no model and schedules nothing of its own.

## Churn

How much of each merged PR's code is rewritten soon after it landed (`core/modules/github/src/churn.ts`, the pass in
`core/modules/github/src/churn-pass.ts`). The code host's merge events only queue the PR; the module's work pass reads the merge
commit's files, keeps them for the 30-day window, and recounts the whole window in merge order, so a merge delivered out of order, or
a count a failure cut short, is put right by the next one. A recount snapshots the window and replays one PR per transaction,
committing its cursor, replay state and staged counts; it publishes `churn_counts` and drops the queue row only when the snapshot
completes, and a pass that runs out of its call's room continues from the same place on `github.due`. Each added line is tracked by
identity across later merged diffs, following renames, and counts as rewritten when a later PR deletes or replaces it within 30 days. A hunk removed in one place and added unchanged in another is a move
and counts as neither. Generated and vendored paths are excluded by a list (`DEFAULT_CHURN_EXCLUDE`). A PR's diff is bounded by bytes, by lines
(100,000) and by the tracked cells of the files it touches (500,000); an over-limit PR is skipped once and keeps no churn.

The board shows the 30-day rewrite share only for PRs older than 30 days, plus the count of lines rewritten by three or more different
later PRs. It is "rewritten", not "defect": rewrites include planned refactors.
