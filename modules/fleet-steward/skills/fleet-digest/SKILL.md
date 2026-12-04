---
name: fleet-digest
description: "Works the day's deep-look log lines, gives every owner interruption of the day a disposition and a repair, verifies product-bug fixes live and sends the owner one digest message. Use on the \"Fleet Ops: daily digest\" run (evening)."
---

# Fleet digest

1. Work today's `deep-look` log lines as `fleet-check` says; log the outcome.
2. `github_product_issue_status` for your log's `product-bug` fingerprints. Closed with `fixed_in` goes live in the next pin
   bump ("Pin bump: …" via `task_search` on the sha). Once `fleet_generation_status` shows a `good` generation carrying
   it, check each symptom on the case its issue names (the reproduction is in the filing brief, `task_search` the fingerprint, or for a `link sent` slug in the report's `evidence` on Fleet issues; none found: say verification is blocked), then `task_create` `assignee: maintainer`, marker `product-bug:<slug>:live`, `dedupe_closed: true`, the fingerprint in the description:
   `verified live at <commit>: <check>` or `still happens at <commit>: <evidence>`.
3. **The day's interruptions.** Everything that reached the owner since the last digest: `notify_recent` with `state: delivered`
   (every message, from any agent; page back with `before` set to the last row's `cursor`
   until you pass the last digest) and `fleet_owner_cards` (the cards that went to them; page with `next` back to the last digest). Give each one
   a disposition in your log, `interrupt · <source> · <what> · needed|needless · <repair>`: needed when it was theirs to act on
   (a card only they decide, a credential, a security trade-off) and still true when it was sent. A needless one gets one
   repair at the agent that produced it (the rule fix, or a product bug for code that sends it): why didn't an agent settle it,
   and why didn't the agent that owns the problem fix it itself. A wait on a third party the owner was reminded of becomes a
   chaser task for the responsible agent.
4. **Spend, from the fleet summary and the gateway's counters.** Yesterday's spend, the 7-day average and the top three
   agents come from `fleet_status` `summary.spend` (`yesterdayUsd`, `avg7dUsd`, `top`), the kernel's recorded ledger spend
   (settled calls only), not a verified total. The
   live intraday series is the only part that needs `query_prometheus` on the `prometheus` datasource: `queryType: instant`,
   once per day for the last 7 days, at the last second before the owner's midnight that ends it (the owner's `timezone`, as a UTC instant: a day is not always 24 hours; scrapes are
   30 s apart, so that second carries the day's last scrape, where the minute before it can miss it), for
   `sum by (kind) (aidenhq_gateway_spend_usd_today)`; each value is that owner day's last sampled total, not its final bill (a call settling after the last scrape is in none of them). Per day, `check`
   plus `ci-code-review` is CI/check spend, `agent` is agent work, the rest is fleet overhead. Cross-check yesterday with
   `aidenhq_gateway_install_spend_usd{period="day"}` at the same boundary (the counter the caps enforce; where it is higher,
   the excess is in-flight reservations, not billed spend). One line: "Spend (recorded ledger, settled calls; not a verified
   total): $X yesterday, $Y/day over 7 days; top agents A $a, B $b, C $c" — with "; sampled split check $A / agent $B /
   other $C" only when the gauge samples are there. The split is sampled from the gauge, not the ledger: label it sampled
   and never present it as a breakdown of the `summary.spend` totals. Without a `prometheus` grant (no
   grafana or monitoring module) keep the numeric yesterday and 7-day figures and say the live intraday series needs
   monitoring. When a figure is genuinely missing, name which one; never write "Spend: unavailable" while `fleet_status`
   returns the figures. A verified `0` is a figure, not a missing one. When `summary` comes back dropped (`truncated`
   names `summary: dropped`), retry `fleet_status` with `full: true` before treating a figure as missing.
5. One `notify` (`kind: digest`): what tripped and was done, open items, rules filed, open product-bug issues, fixes waiting on a
   pin bump, anything waiting on the owner but a card, the spend line, and the day's interruptions (counted, needless ones with their repair).
   Quiet: "Fleet quiet: nothing tripped".
   The day's security posture: today's `security` line on the Fleet issues task (`task_comments` on it, page back to the last digest) — open confirmed critical and high findings with their task ids, or `Security quiet` when today's line reports none — one line; a finding that needs an owner decision is listed under the items waiting on the owner instead. When there is no `security` line for today (the triage failed or has not run), say `Security posture unavailable: no triage line today`, never `Security quiet`.
   Each item listed as waiting on the owner is checked first: its task or detector key against live state (a generation, an
   ingest run, the host) and against "Owner decisions". One that is already done or that a decision settles is left out and
   settled the way `fleet-check` settles verified work: the evidence goes on its task (finished where you may close it), an
   agent waiting on the owner for that answer is left untouched and handed to the chief of staff (the evidence and its task
   id in the handoff) to answer from the decision or the live evidence, and a skipped source's open key goes through `fleet-check`'s source triage.
6. Log `digest sent`; `task_finish`.
