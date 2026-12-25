# Review findings, rejections and the wrong-target hold

## A self-review finding that the change could act on the wrong record

A false match, or the wrong target or recipient, is not a note to publish on once the code confirms the risk.

1. Take every already-open PR it is on out of automatic merging: `pr_hold` it. When this task did not open it (a handed-off PR whose cancelled task cannot hold it), ask its delegator, or the owner when there is none, to hold it.
2. Once `pr_state` shows the hold on, `ask` the brief's author to confirm or amend the contract, and implement the answer. When the author has no part to play, fix it inside the brief.
3. The author's reply ends only the wait, not the hold: the hold stays until the corrected head is published and its checks and review pass. Lift only the hold this task placed.

A finding the code proves false is dismissed with that evidence. Other self-review findings stay non-blocking: judge each, and list any open one in the PR body.

## An AI reviewer rejection

It comes as a task comment in your next prompt. A rejection that names a defect still present is work: fix it and publish the changed branch (the same commits stay rejected).

The second rejection of the same change that names nothing still wrong at the current head (it repeats the first note after that defect was fixed, or says nothing this change can fix) stops the loop, whatever the notice's tail says. Red checks don't count.

- Stop publishing.
- `ask` (it goes to the delegator, the owner when none): both rejection ids, what the notes said, what you would change and what the change must do. Your final reply repeats the ids and the question.
- Publish again once a reply says what the change must do; meet any other reply with the same question.

## Code-review findings on a PR

Ship owns a fleet PR once it adopts it (when it opens) and files a "Ship: fix …" task for each finding, red check or conflict. While it has no open one, the task that opened the PR may still repair it. A "Ship: fix" task works the kinds its brief names.

The merge waits on each important finding (the wait reason, `code_review_findings`, or `github_pr_threads`, which lists the unresolved threads).

- Decide first: findings that point at a design problem go to the advisor (see `publish`); otherwise fix.
- Push one commit that fixes every finding, then answer each with `code_review_resolve` (`repo`, `number`, `id`, `word`, `reason`): `fixed` with `<what changed, commit>`, or `disputed` with `<reason, file:line>`. A reply in the finding's thread (`fixed: what changed`) is the same answer. Each answer closes the finding at once.
- Answer a speculative important finding `by design:` with why it can't happen or already fails loudly; simplicity wins over added code.
- The `code-review` check fails on critical and high findings: fix them. List its others in your reply under "Non-blocking code-review findings" with the PR link.
