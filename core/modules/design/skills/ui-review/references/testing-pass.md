# A UI testing pass

Detail of "A UI testing pass" in SKILL.md: it replaces "Report" for a pass.

## A UI testing pass

A pass's task ("UI review pass: <app> (<depth>)") names everything it runs at: the design run (`r-…`, already started for
you), the target, the live-app mode, the model, the spend mode (how many fixes and clicking passes), per-role models,
whether recording is on, where coverage resumes, how to sign in and the app's known issues. Run the app, capture, review,
show the fixes and work the clicking pass as above, at that depth; the steps below take the place of "Report":

1. **Resume.** Every capture of a pass names what it captures: `--commit <the checked-out sha>` for a repo app,
   `--commit live` for an app reviewed at its url. When the task says "resume from <previous run>", the session restores
   `queue.json` and `run.json` of that run into `review/` with its `design_image` tool (session.md "Files to the run"). When
   that fails (the run was swept or kept no queue), or `review/run.json`'s `base` is not this pass's address, or its `commit` is
   not this pass's, the app changed since: delete `review/`, start a new cycle (no `--resume`) and say so in the notes.
   Otherwise `ui-review capture … --resume` takes the pages the earlier passes left; when it still refuses (it names the
   commit), do the same: a clean `review/` and a new cycle.
2. **Keep the resume point.** Right after every `capture` returns, put `review/queue.json` and `review/run.json` on this run
   (step 5), so the run shows how far the pass got.
3. **Spend.** The task's `Spend:` line is the budget: its fixes count and its clicking passes (an explicit depth overrides the
   spend mode's, so `signed-in` has none and `tester` has at least one: follow the line, not the mode's name). The modes:
   `scan` captures and reviews only; `standard` fixes the top 3 improvements and clicks once; `thorough` fixes the top 5 and
   clicks twice. Models the task names per role don't apply in a session: every step uses
   the session's own model (SKILL.md "Your computer").
4. **Recording on:** start each clicking pass's browser with `--record review/recordings` (both passes of a thorough run use
   the same folder: each adds its own clips). The clicking agent marks each flow's start (flows.md says how). Stop the
   browser with `kill <its pid>` when the clicking pass ends, then wait for it to exit
   (`while kill -0 <its pid> 2>/dev/null; do sleep 1; done`): it writes `recordings.json` as it stops.
5. **Evidence:** the session puts the report's cited captures, each fix's before|after pair under its own names, its diff,
   `report.json` and, with recording on, `review/recordings/*.webm review/recordings/recordings.json` on the run, with the job
   tool `evidence-put` (at most 8 MB per call, a recording alone; names are letters, digits, `. _ -` ending .png .jpg .webp
   .json .md .diff or .webm):
   ```sh
   jq -n --arg run <run> --arg name home.png --rawfile data <(base64 -w0 review/home.png) '{run: $run, files: [{name: $name, data: $data}]}' \
     | curl -sf -X POST "$AIDENHQ_GATEWAY_URL/v1/jobtools/module/design/evidence-put" -H "authorization: Bearer $AIDENHQ_SANDBOX_TOKEN" \
         -H 'content-type: application/json' --data-binary @-
   ```
   It answers `{ stored }`; it puts only onto a running run you started.
6. **Issues**, before you finish the run (a finished run takes no more writes). The session runs `ui-review issue-body review
   --app <app> --run <run>` (add `--run-url <the board's UI testing page>` when you know the board's address) into
   `issues.json` and puts it on the run; read it with `design_image`: the design issue and one issue per verified bug, each with
   its `marker`, `title` and `body`. For each, in the app's repo:
   - The task lists a number for the marker: `github_issue_update` it with the `body` and `state: open` (the tool refuses an issue that doesn't hold the marker line: then treat it as no number).
   - No number: search once, `github_search_issues` with `repo:<repo> is:issue "<marker>"` (open or closed), and
     `github_issue_read` each hit; adopt the issue whose body holds the exact line `<!-- <marker> -->` and update it as
     above. None: `github_issue_create` with the title and body, with `labels: ["ui-design"]` (a bug: `ui-bug`) only when
     an issue there carries that label (`github_search_issues` with `repo:<repo> label:ui-design`); otherwise no label, and
     say so in the notes.
   - Once GitHub confirms the issue (the answer names its number and URL), `design_issue_note { app, marker, repo, number }`
     at once, before the next issue. An answer that says it was filed for approval hasn't happened yet: its outcome lands on
     your task and wakes you. File the rest and list the pending approval ids in your memory of the task, then end this turn
     with the run and the task still open. On each wake read their state (`task_approvals`, and the outcomes in
     `task_comments`) and note the number of each issue created or adopted; go on to step 7 once every pending write has
     ended (done, failed, refused, or cancelled when its approval expired: a write that didn't happen is listed in the notes).
   No repo in the task, GitHub not connected, or a write refused: the run's page is the report. Record the outcome in
   `report.json` as `issues: { design: <url>, bugs: [<urls>] }`, or `issues: { unavailable: "<reason>" }`, and go on; one
   try is enough.
7. **Finish:** `design_run_finish { run, report }`, then one comment on the task with the headline improvements, the bugs,
   the issue links (or the reason there are none) and the run id, then `task_finish`.
