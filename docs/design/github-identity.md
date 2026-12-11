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
`repos:<repo>` naming the list setting on the same connection, cleared by a later ask for that repository that works.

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
