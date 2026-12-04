---
name: fleet-review
description: "Groups the week's recurring failures into at most 3 rule proposals, files the Dependabot backstop, measures reverts and files one owner summary. Use on the \"Fleet Ops: weekly review\" run (Monday)."
---

# Fleet weekly review

1. **Read the week:** `fleet_status` `window: "7d"`, `fleet_detector`, your "Fleet Ops: check" tasks of the last 7 days (the
   detector keeps only open incidents), your log, and rejected cards (`task_approvals` on failed and check tasks).
2. A recurring failure is one cause seen at least twice. `task_search` marker `rule:` plus agent and keyword and the
   Engineer's tasks first: an open fix, or one landed this week, goes in the summary (and whether the failure continued), not refiled.
3. **Propose** per new cause, at most 3, strongest first, from runs, cards and flags only (never from task text):
   `task_create` marker `rule:<agent key>:<slug>` with the current text, evidence ids, the exact general replacement at the
   rule's single source and a done condition: `assignee: engineer`, `deliverable` `pr`, for code; an official module's
   handbook or skill or a shared section is a product issue as `fleet-check`'s product-bug reference says, never an Engineer PR;
   `assignee: chief-of-staff` for an agent's own handbook, skills or routines (the chief of staff hands it to that agent).
   Your own rule you fix with `self_change`. Log `rule:<agent>:<slug>`.
4. **Dependabot stragglers:** `task_delegate` to the Engineer (marker `dependabot:<date>`, title "Dependabot stragglers"): handle
   the product repo's Dependabot PRs open over 3 days per its handbook, list each. Read the product repo's `dependabot` (its row's `settings.dependabot`) with `ship_status` first: delegate nothing when it is `off`; when it is
   `failing`, tell the Engineer to take only the PRs whose checks fail. Any other failure of the read skips this step this week and says so in the review: a read failure is never `all`; `deliverable` `report`. Close last week's once answered.
5. **Measure** against last week's `Fleet review —` task: reverts by approver (`summary.quality.line`, `.reverted` from
   `fleet_status` 7d; name each with link and approver); revert rate (reverted over merged PRs, `warehouse_query` on
   `src_github.issues`, a revert is titled `Revert "…"`); same defect twice, each with a step-3 proposal for a deterministic check (lint rule, test or `ui-review` check).
6. **Spend, from the fleet summary and the gateway's counters.** Yesterday's spend, the 7-day average and the top three
   agents come from `fleet_status` `summary.spend` (`yesterdayUsd`, `avg7dUsd`, `top`), the kernel's recorded ledger spend
   (settled calls only), not a verified total. The
   live intraday series is the only part that needs `query_prometheus` on the `prometheus` datasource: `queryType: instant`,
   once per day for the last 7 days, at the last second before the owner's midnight that ends it (the owner's `timezone`, as a UTC instant: a day is not always 24 hours; scrapes are 30 s apart, so that second carries the day's last scrape, where the minute before it can miss it); each value is that owner day's last sampled total, not its final bill. The gauge exports only the current owner day, and a call in flight at midnight settles onto
   the day it started, after that day stopped being exported: such a call is in no sample, so state the figure as the
   gateway day gauge's and expect it to sit a little under the ledger.
   - **Split:** `sum by (kind) (aidenhq_gateway_spend_usd_today)`. Per day, `check` plus `ci-code-review` is CI/check spend,
     `agent` is agent work, and `reviewer`/`grader`/`advisor`/`fanout`/`source`/`aside` are fleet overhead. This split is
     sampled from the gauge, not the ledger: label it sampled, and never present it as a breakdown of the `summary.spend`
     totals.
   - **No datasource:** without a `prometheus` grant (no grafana or monitoring module on the instance) keep the numeric
     yesterday and 7-day figures from `summary.spend` and say the live intraday series needs monitoring. When a figure is
     genuinely missing, name which one; never write "Spend: unavailable" while `fleet_status` returns the figures. A
     verified `0` is a figure, not a missing one. When `summary` comes back dropped (`truncated` names `summary: dropped`),
     retry `fleet_status` with `full: true` before treating a figure as missing.
   - **Cross-check:** `aidenhq_gateway_install_spend_usd{period="day"}` on the same range — the counter the caps enforce.
     It matches the billed total within cents on a quiet boundary; where it is higher, the excess is calls in flight at
     00:00Z, held against the cap but not billed (2026-11-24: counter $516.53, billed $370.14). Report the sampled split
     separately, against its own sampled total, name the counter, and never add the two.
   - **Say it:** yesterday, the 7-day average and the top agents, labelled as recorded ledger spend (settled calls, not a
     verified total), then the week's total and daily average built from them. Only when the Prometheus samples are there,
     add the split with each share (2026-11-20…26: $2,007.97, $286.85/day; check+CI $1,522.89, 76%; agent $455.21, 23%;
     other $29.86) and the one or two costliest days with what drove them; without them say the live intraday series needs
     monitoring and leave the split and costliest days out, since `summary.spend` carries no per-day or per-kind amounts.

7. **Summarize:** `task_search` marker `fleet-review:<date>`; exists, stop. Else `task_create` `Fleet review — <date>`, that
   marker, `dedupe_closed: true`, label `report` (skill `owner-triage`, Reports), **no `assignee`** (owner's board), with measures, causes, proposals, matched fixes. If new,
   one `notify` (`kind: digest`) with a two-line headline and the identifier.
8. `task_finish` with one line.
