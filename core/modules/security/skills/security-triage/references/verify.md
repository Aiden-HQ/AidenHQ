# Verify, then finish inside the run

4. **Verify** each one in this order and write down the evidence (links):
   - **Fix available?** `fixed_version` / `fix_state`, the advisory page (`url`, or NVD/GHSA).
   - **Exploited in the wild?** The row's `kev` and `epss`, Zero Wire, vendor or researcher reports.
   - **Reachable in our usage?** What the target is and how the package is used: a dev-only or build-only dependency, a CLI
     that never sees untrusted input, a vulnerable function our use doesn't touch, a kernel module we don't load, an image
     whose service has no inbound traffic. For an app, `app_status` gives its repo, sha and handbook; you can't read app
     code. Say "unknown" when you can't tell; unknown is not "not affected".
   - **Already fixed in the release we run?** Packages inside an upstream image often carry an internal workspace version
     (e.g. `@scope/server` 0.3.1) that the scanner compares with the advisory's release version. Compare the
     advisory's fixed release with the image tag we run (`2026.1117.0` is newer than `2026.416.0`); if the running release
     contains the fix, the verdict is `not-affected` (scanner version mismatch).
   - **Verdict:** `confirmed` (worth fixing: reachable or unknown, not trivially mitigated), `not-affected` (with the
     reason), or `owner` (you can't judge it). Record `confirmed` and `not-affected` once over every row you verified
     together: one `finding_verdict` call names the group (the same package, version and vuln_id under several image
     targets is one verdict naming the targets), with reason = the evidence, with links. Pass each row's `finding_seq` as
     `seq` (the view always carries it) — one value when every row was read at the same version, or a map from `finding_id` to `seq` when they differ — and, for each row, the highest `zerowire_seq` among the briefings matching that row you read, as a map from `finding_id` to `zerowire_seq` (0 when you read none; one value only when the call names one finding), so
     the verdict is bound to the evidence you reviewed, Zero Wire briefings included. For multi-finding verdicts, prefer batches of 25–50 findings per call when practical: this is guidance only, calls with up to 200 findings remain supported, and smaller batches make it easier to keep the same `finding_id` values in `finding_ids` and keys in the `seq` and `zerowire_seq` maps. `src_security.findings` and
     `src_security.zerowire` mirror the store on a ~5-minute refresh, so right after another run records a verdict or a
     briefing is ingested the view can still show the old `finding_seq`, `verdict` and `zerowire_seq`. If a scan changed any
     of those rows or a matching briefing was ingested first, the call refuses the whole group, writes nothing, and says to
     re-read, naming each stale finding's stored `seq` and stored `verdict` and why it does not already count. On that
     refusal, compare the stored seq/verdict and reason in the error with the verdict you attempted: if the error shows
     every finding in the call already recorded with the verdict you attempted and no changed evidence, later briefing or
     other unwritten row, stop — it is recorded; otherwise wait for the mirror refresh (~5 minutes), re-read
     `src_security.findings` (and `src_security.zerowire`) and judge again rather than retrying tightly. Name the targets you verified
     (`targets`) whenever that package, version and vuln_id also exists on a target you did not, so the scope never sweeps
     in an unverified row; use explicit `finding_ids` when the verified set isn't one clean target list. Neither verdict is
     recorded for a row you did not verify. A `not-affected` finding drops out of `source_new` until it changes (severity, fix, presence)
     or 30 days pass. `owner` gets no verdict.

**Finish inside the run.** Judge exploited and critical groups first; when most of the run's steps are used, stop recording
verdicts, post the day's posture line (step 6) and close with counts and the rows left. Unjudged rows stay new for the next
pass; closing the run never claims the backlog is clear. File the fix tasks and send the alerts for every group you already
judged before you close, so a confirmed finding never ends a run without its handoff. Reserve that handoff before the
verdict, per distinct target: do step 5's before-filing checks, file a target's fix task and send the alert its group
needs (step 6) **before** the verdict that covers it, so a run cut short still hands off every row it confirmed — a
verdict without its task or alert drops the row from the exploited sweep, and the open-task recheck only comments on a
task, it doesn't recover a missed alert. Step 5's ten-new-task budget bounds one run, not one group: a group spanning more new tasks than this
run's remaining budget is split by target — record `confirmed` scoped to the targets whose tasks fit (the call's
`targets`), file those tasks, and leave the rest unjudged and new for the next pass, so an over-budget group is judged
over several runs instead of never.
