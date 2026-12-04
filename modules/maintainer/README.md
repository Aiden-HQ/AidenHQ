# maintainer

## What it does

Looks after the GitHub repos you list in `maintainer_repos`. It validates each issue labelled for a fix (default
`agent-fix`), hands the fix to an engineer and sees it through to a merged PR that closes the issue. Every issue whose change would alter a design choice, default or policy (even one filed as a bug) waits under `needs-decision` on any repo with `fixes` on, as do new-feature requests where `features` is on (off: a comment saying where they belong); it carries out a trusted collaborator's answer: the `agent-build` label, or a comment (build it, a variant, a setting toggle, close it as by design, or a question back). Issues only: pull requests
(Dependabot updates, quiet contributor PRs) are Ship's, set per repo on the Ship page. `maintainer_repos` is the Maintainer's own list: adding or removing a repo here never touches Ship's or code
review's. While the module is on, its repos are also listed repos (compile's `listed_repos`), where the fleet's work may merge and
close.

## Connect

Needs the `github` module with the owner signed in to GitHub, and the owner's account able to reach each listed repo. The Fleet page (Maintainer) shows each repo as a card with a one-line summary of what the Maintainer does there, and its settings in plain sections: Issues (fix labelled issues, triage, decisions), When triage finds (a duplicate, not a bug or request, already fixed: comment, label or close), Cleanup (no reply, inactive issues) and Advanced (fix label, trusted roles, never-close labels). Add repo (by the page title) lists a new `owner/name` with the Maintainer's defaults (fixes labelled issues, triages new ones) and opens its card to adjust; it creates no Ship entry, so Ship stays off it until its own Add repo or table turns it on. Remove (in an opened card) takes a repo off the Maintainer; a repo that also has a Ship entry is removed from the Ship page instead, which clears the Maintainer, code review and ship entries together. Edits and adds go into one draft saved from the board's bar. It is a module view the `maintainer` connection serves (`maintainer_config` and `maintainer_configure`, the owner's own calls; Security Watch also reads `maintainer_config`, to see whether a repo takes security fix PRs).

## What agents get

The `maintainer` agent holds the roles `maintainer` and `product-issues` and uses `github` tools to read, label, comment
and set state on issues, list PRs and read repo files. A watcher service reads the github change feed's issue events from the kernel's log and files a task for each newly
labelled issue within about a minute of its label, and for each trusted collaborator's comment on a `needs-decision` issue (one trust read per comment by a member; the reporter's and the fleet's own comments cost nothing).

Every setting is per repo, a field of its `maintainer_repos` entry (`fixes`, `security_prs`, `triage`, `features`, `actions` { duplicate, invalid, fixed }, `no_reply_days`, `inactive_issue_days`, `triage_cap_per_author_day`, `fix_label`, `trusted`, `protected_labels`; the github module's manifest documents each, and `kernel/sdk/src/maintained-repos.ts` defaults them); the agent reads each repo's through `github_issue_list`. `security_prs` (default off) says whether the security agent's verified fixes for that repo are built and opened as PRs; off, the finding goes to the owner privately, and the kernel refuses any push, PR or git token for security work there (`kernel/src/security-prs.ts`; a repo not listed here is off unless it is in the fleet's own org). New-issue triage runs are capped at `triage_cap_per_author_day` (default 5) rejected issues a day per outside author (an issue closed as not planned or a duplicate, or labelled `invalid` or `duplicate`; a verdict left as a comment alone isn't seen, and a pending or valid issue doesn't count; a rejection that is reversed stops counting). A second ceiling of 20 a day stops a verdict-less burst such as spam (which takes no GitHub action) from spending without limit; an accepted report settles on its fix label or needs-decision, so a productive author never reaches it. Members and collaborators have no limit.

## New installs

Not in the default bundle. Once added, its heartbeat runs every 4 hours, and its two routines, the daily triage and the
Monday improvement pass, wait for GitHub (`needs`). With no repos listed it watches nothing.
