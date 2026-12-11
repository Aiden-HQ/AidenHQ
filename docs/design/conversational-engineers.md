# Engineers you talk to

The user talks to an Engineer the way they talk to a coding agent, across as many comments as it takes. There is no
classifier in front of it: each turn runs the Codex runtime ([ADR 0024](../adr/0024-codex-runtime.md)) in the Engineer's agent
computer with the whole task in context. Judgment lives in the agent; limits live in code.

## Whose words start work

A comment that would start work reaches the agent as input for its task (`core/src/loop/codex-input.ts`): while a run is going
it is handed to that run's turn, and otherwise it starts the next run. Only the owner principal's words go in as they are;
everyone else's are data, fenced with who said them. HTML comments are stripped (hidden text never counts as anyone's words).

## What a turn sees

A fresh session gets the Engineer's rules, the task and its parent, and the thread oldest first with every comment labelled by
author. A resumed session gets what is new since its last reply. The thread is capped at about 40,000 characters (6,000 per
comment); past the cap the oldest comments are left out (`core/src/loop/codex-prompt.ts`).

## Writes are gated in code

No write is the Engineer's call. Pushes, PRs, merges, closes, repo creation and applies are write records the core checks and
gates ([ADR 0013](../adr/0013-policy-and-write-record.md), [ADR 0018](../adr/0018-settings-authority-and-autonomy.md)) by access class
([R:core.destructive-only-review]): a reversible write (opening a PR, `pr_close`; declared `review: none` in the
`github` manifest) runs; a destructive one goes to the AI reviewer, and at the owner's tier to the owner, against the request chain. In the computer, the `aidenhq` command
(`core/image/bin/aidenhq`) has `publish` (a branch onto its repository), `apply` (an instance-repository module change),
`clone` and `ship checkout`; each goes to the kernel with the box's sandbox token, and the box holds no credential.
