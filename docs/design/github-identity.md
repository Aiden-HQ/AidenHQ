# GitHub identity: the App where installed, else the owner

Every GitHub write goes out as one identity, picked by one rule: the instance's GitHub App where it is set up, installed on the
target and has accepted the permissions the write needs, else the owner's sign-in. Companion to [code-review.md](code-review.md).
The kernel picks the identity:

- **Declared once.** The github module's `github` connection declares an `app:` block (a product-only manifest key): a
  `target` pattern that finds the repository in a REST path, and the permission each route may need (a direct merge may need
  `contents` and `workflows`, since GitHub refuses an App short of `workflows` on a PR that changes `.github/workflows/`;
  other `/pulls` routes need `pull_requests`; `/issues` needs `issues`; statuses, checks, actions and contents their own).
  A request may narrow its route's list to the permissions it needs (`PlanRequest.permissions`): a merge asks
  `workflows` only when the PR's diff changes a workflow file, so an installation without it still merges every other PR
  as the App. A name the route does not declare narrows nothing. The kernel's mint is
  `githubCodeHost(...).app` (`core/src/sandbox/codehost.ts`), wired from `installApp` whether or not computers run.
- **Writes bind when filed.** When a planned write is rendered (`core/src/modhost/tools.ts` `render`), every request must
  name the same repository and a route; the App must be installed there with each permission accepted (read from the
  installation's `permissions`). Then the write's account is `app:<App id>`, stored and hashed with it, so review and the owner's
  decision see who sends it, and a replaced App never sends it. Anything else (a GraphQL step, a second repository, no installation, a permission not yet
  accepted, no App) is filed as the owner's account. An App that is set up but unusable, or a token mint GitHub refuses for another reason than a gone installation,
  refuses the write (`app_broken`).
- **No fallback.** The executor sends an `app:<id>` write only with a fresh token of that same App for the same target and permissions. An
  App removed or narrowed since filing, a mint that fails, or GitHub refusing the App (401/403, which also drops the cached
  installation) fails the write with nothing sent as the owner. No saved sign-in is ever read as `app:<id>`
  (a saved account's name can't hold the colon).
- **The merge queue is the owner's.** A queue entry is GraphQL `enqueuePullRequest`, bound to the head (no App route, so the owner's
  sign-in sends it). A PR GitHub counts part of a stack is refused there, and only its asynchronous merge API queues it, which refuses
  an App: Ship records the head and its next round (with every gate it has: the switch, the approval check, the merge rule) asks again with `pr_merge`'s `stack: merge_queue` (a `PUT .../merge-async` of `{ sha: head, merge_action: "merge_queue" }`, a route
  the manifest leaves out of the App's, so the owner's sign-in sends it), after the same merge rule, at the same head, and the manifest's
  verifier allows that route only for a `stack` ask and requires the head and `merge_queue` on it; a branch that no longer needs a queue refuses the ask instead of merging). A 202 is GitHub accepting the request; the PR's
  own state says when it is queued. If GitHub refuses that too, Ship holds the PR for a person, in GitHub's words.
- **Reads.** A credentialed REST `GET` of one repository goes as the App where it covers that route's
  permission (read), else as the owner; GraphQL, searches and organization reads stay the owner's. A broken App fails the
  read. A call bound to `app` (a write's recheck, status or delivered hook) reads as the owner where the App can't. A refused App token is dropped. An
  answer the App got says so (`app: <id>` on `http.fetch`), so module code never takes it as news about the owner's
  sign-in.

### Making the App, and what a box needs from it

The owner makes the install's App on the board: the github module's **GitHub App for agents** setup (Create, then Install on selected
repositories, then Test; **Stop using the GitHub App** forgets it). Create is a `redirect` setup step, a generic kind any module can
declare: the kernel mints a state bound to the owner, single use and good for 10 minutes; the module's op answers where the browser goes
(GitHub's App manifest form, posted from a kernel page whose CSP allows only that form); GitHub sends the browser back to the board
address the owner pressed on, which hops once on that site to get the owner's session, and the module's `finish` op hands GitHub's code
to the kernel (`codehost.app_create`, `core/src/code/github-app.ts`), which converts it and writes `github-app/app_id` and
`github-app/key.pem`. The key never reaches the module. Without an App, sessions still read and publish where the owner's sign-in
reaches (scope is the owner's listing plus `reachable`); only a box's `gh` needs the App. A refused `gh` token says in one line what is
missing (no App, not installed on that repository, a permission not accepted, an App GitHub refuses) and raises a line on the github
connection (`app` or `app:<repo>`) through `reportNeed`, cleared by a later mint for that repository or by the setup's Test.
The Connections door raises that `app` line as soon as the github row reads connected with no id or key in the vault, so the tile
names the missing App before a box has to fail for it. A box's token ask refused for a repository outside the agents' listing raises
`repos:<repo>` naming the list setting on the same connection, cleared by a later ask for that repository that works. An unauthenticated GitHub lookup classifies the repository: a 200 is public, raises no line and clears one an earlier private or failed lookup left; a 404 is private or missing and raises the need; any other answer or a failed lookup is unresolved and leaves any existing line and notice untouched.

### The checker App

A second App backs the github module's `github_checker` connection (the approval-carry module's identity). Its manifest `app:` block says `identity: checker` and `only: true`: the kernel mints from the checker App's own id and key (`installApps` in `core/src/code/computers.ts`, the pasted secrets `github_checker_app_id` and `github_checker_app_key` of the `checker-app` setup flow), and a read or write the checker App can't send (not installed on the repository, not set up, a GraphQL request, a second repository) is refused (`app_required`), never sent as the owner or as the install's App. A write filed through it is bound to `app:<checker id>` like any App write. Nothing else may read its key.

### Organizations that refuse the owner's sign-in

An organization whose SAML single sign-on the owner's sign-in hasn't authorized (GitHub's 403 with `X-GitHub-SSO:
required; url=…`, or a search's 422 naming the org), or that restricts OAuth Apps, is a need on the connection, not a
`problem`: every other organization still works. The github module reads these from its own answers and from the answers to its writes
(the executor's `hook:answered`, told after the plan), and raises a warning line per organization through the host function
`connection.need` (the kernel's `reportNeed`, under the row lock, through `reportStatus`). The owner is told when a line
appears, at most once a day per need. The next 2xx answer the owner's sign-in gets from that organization's
`/repos/<org>/…` or `/orgs/<org>/…` clears it; a search or a `partial-results` answer never does. A public repository's
answer can clear what a private one raised, which is why the notice is daily rather than per raise.

## Repos where agent work goes out as the owner

The github module's `github_human_repos` setting (**Repos where agent work goes out as you**, the owner's alone to change) lists
repositories whose agent work goes out as the owner's own GitHub sign-in, never the App: for a repository whose rules require
commits signed by a person, or where the owner doesn't want to show which tools he uses. The kernel reads it by name
(`OWNER_REPOS_SETTING`, `core/src/kinds`); a repository is matched case-insensitively. The App still serves the box's clone
and reads there.

- **Publish.** `code.publish` on a listed repository sends no git push: it is one commit GitHub makes and signs as the owner
  (`createCommitOnBranch` with his token, `ownerCommit` in `core/src/sandbox/codehost.ts`), so GitHub shows it Verified and
  authored by him. It carries the uploaded head's content on the branch's tip (a new branch is first made at the merge base
  with the default branch), so the commits of one publish land as one. Its message is the head commit's without AI
  attribution (`Co-authored-by:` trailers, "Generated with/by" lines, lines linking aidenhq.ai). GitHub writes regular files:
  a new executable, a link, a submodule or a mode change is refused before anything is sent. The branch's tip is then
  GitHub's commit, not the upload: the next publish lands on a tip whose tree some commit of the upload's history holds, and
  delivery is proved by the tip being one commit on the commit it landed on, holding the uploaded head's tree. The write's arguments record `owner: true`; a setting
  changed between prepare and send fails the push.
- **Writes.** A write whose requests all target a listed repository is filed as the owner's account even where the App is
  installed, and its text goes out as written: `render` (`core/src/modhost/tools.ts`) says so, and the write is rendered
  again from the unsigned words and recorded as signed with an empty signature, which the executor accepts only for an
  account that is not an App's. Pull requests, comments, labels and reviews there all go this way; any request of a plan on
  a listed repository counts (an issue with its project's GraphQL steps). A write with several texts (a review's line
  comments) is refused there, since no receipt matches each one. The pull request's open mark and the merge commit's mark
  are neutral (`Open-Mark:`, `Merge-Mark:`), naming no product.
- **No sign-in.** A publish to a listed repository with no GitHub sign-in connected is refused when prepared
  (`owner_signin_needed`, naming the setting), before anything is uploaded to GitHub; a write is refused when filed.
- **Refused publish.** A push or owner commit GitHub refuses on a repository rule (a ruleset's GH013, a protected branch's
  GH006, or a signed-commits requirement) keeps the actionable part of GitHub's words, not only a ruleset heading, and
  never ends with the branch-move retry words: where the repository requires signed commits, the error says an unsigned
  agent push to that branch cannot land, and that a person must push a signed commit or, for a git push, the repository be
  listed in `github_human_repos` so the push goes out as the owner's GitHub sign-in. The kernel records a repository-rule
  refusal (`code.publish_refused`: the task, the refused commit, the code
  and GitHub's reason) for the module that filed the task. Ship records it on the fix and, at a
  repository-rule refusal, holds the PR for a person at that head whatever the fix kind, filing no further fix until a new
  head (or a hand-off) clears it; a moved branch or another refusal keeps the fix retry.
- **Authorship stays provable.** The write record still names the agent and task. The change feed treats the sign-in's
  unsigned text as the agent's when a write receipt (`writes.echo`) matches it at that node, so an agent's PR there never
  carries the owner's authority.

## New installs

No App, no change: the owner's sign-in writes everything and a session box gets no git credential. Setting up the App later
moves each op to it, repo by repo, as installations accept the permissions.

## A refused App write is remembered

When GitHub answers an App-sent write's first request 403 "Resource not accessible by integration", the write fails naming the App, the
permissions asked and the repository, and the kernel remembers it for 15 minutes by App id, repository, operation (the request's method
and path) and permission set, so a refusal on one operation never changes the actor of another that declares the same permissions. The next
such write on a connection with a sign-in (the `github` connection) is filed as the owner instead: it is sent with the owner's token,
so a missing sign-in or GitHub's own refusal of that token is what it reports, never `app_lacks` alone. Only an App-only connection
(the checker's `github_checker`) refuses it when filed (`app_lacks`), sending nothing. Ship's status note that did not post waits out its
10-minute note window before it is asked again.
