# A UI testing pass

The task "UI review pass: <app> (<depth>)" names its run (already started), target, live-app mode, models, `Spend:` (how
many fixes and clicking passes: follow that line), recording, resume point, sign-in and known issues. Review as in the
skill, at that depth, using the session's model for every step. These replace "Report".

1. **Resume.** Capture with `--commit <checked-out sha>` for a repo app, `--commit live` for a URL. On "resume from <run>",
   `ui-review get --run <run> --out review queue.json run.json`, then capture with `--resume`. If that fails, or the address
   or commit differs, delete `review/`, start a new cycle and say so.
2. **Keep the resume point:** after every `capture`, put `review/queue.json` and `review/run.json` on the run.
3. **Recording on:** start each clicking browser with `--record review/recordings`. When the pass ends, `kill` it and wait
   for it to exit: it writes `recordings.json` as it stops.
4. **Evidence:** `ui-review put` the cited captures, fix pairs and diffs, `report.json`, and
   `review/recordings/*.webm review/recordings/recordings.json`. A run takes files only while running.
5. **Issues**, before finishing. `ui-review issue-body review --app <app> --run <run>` (plus `--run-url` when you know it)
   writes `issues.json`: the design issue and one per bug, each with a `marker`, `title` and `body`; put it on the run.
   - A number the task lists for the marker: `github_issue_update` with the body and `state: open`.
   - Otherwise search `repo:<repo> is:issue "<marker>"` and adopt the one whose body has the line `<!-- <marker> -->`; else
     create it, labelled `ui-design` (a bug: `ui-bug`) when the repo already uses that label.
   - Once GitHub confirms one, `design_issue_note { app, marker, repo, number }` at once. A write filed for approval is not
     done yet: note the pending ids, end the turn with run and task open, and finish when each has an outcome.
   Record `issues: { design, bugs }` in `report.json`, or `{ unavailable: "<reason>" }` after one try (no repo, no GitHub,
   write refused).
6. **Finish:** `design_run_finish { run, report }`, `ui-review attach` the before|after pairs, one task comment (headline
   improvements, bugs, issue links or why none, run id), `task_close`.
