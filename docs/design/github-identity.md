# GitHub identity: the App where installed, else the owner

Every GitHub write goes out as one identity, picked by one rule. Companion to [code-review.md](code-review.md) and
[approvals.md](approvals.md); the modules' own READMEs ([github](../../modules/github/README.md),
[ship](../../modules/ship/README.md)) say what they write.

## In the new core

The rebuilt core (`core/`) keeps the rule, with the kernel choosing instead of a GitHub client:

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
- **Reads follow legacy.** A credentialed REST `GET` of one repository goes as the App where it covers that route's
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

The sections below describe the legacy core's github-mcp, live until the cutover.

## The rule

`access.actorFor(target, op)` (github-mcp's `client.ts`) answers with the instance's **GitHub App** iff

1. the App is set up (its id and key are in the github module's vault dir),
2. it is installed on the target repository (or organization), and
3. that installation has accepted every permission the op needs;

otherwise with the **owner's sign-in** (the one Connect GitHub sign-in). Nothing else switches the identity: no fallback on
an error, a rate limit or a refusal. A write with no actor is refused, and a GraphQL mutation must be one of the named
`MUTATIONS` (create commit, update refs, dequeue, add project item, set project field, resolve thread).

**One actor per write attempt.** The reads that decide a write (a PR's head, a thread's author) go as the same actor as the
write, so an attempt never mixes identities.

## Ops

Each write names an op, and each op the permissions an App installation must hold for the App to be its actor:

| op | App permissions (write unless noted) | used for |
|---|---|---|
| `push` | contents, workflows | branch pushes, ref updates, commits |
| `merge` | contents | merges and merge-queue entries |
| `branch_sweep` | contents (write), pull_requests (read) | Ship's daily branch sweep: the open-PR reads and the branch delete |
| `update_branch` | pull_requests, contents | updating a PR branch |
| `pr` | pull_requests | PRs, reviews, review comments, replies, resolves, approvals |
| (core) opening a PR | pull_requests, contents | GitHub refuses a token that cannot read the repo's refs (422 "not all refs are readable"), so the open's route asks contents too |
| (core) a comment write | issues, pull_requests | a PR's conversation is the issue-comments API, and GitHub refuses an issues-only token on a PR (403 "Resource not accessible by integration"); the path can't tell a PR from an issue, so POST, PATCH and DELETE of a comment ask both |
| (core) an issue label write | issues, pull_requests | a PR's labels are the issue-labels API, refused the same way for an issues-only token; the path can't tell a PR from an issue, so POST, PUT and DELETE of a label ask both on either |
| `dequeue` | pull_requests | leaving the merge queue |
| `issue` | issues | issues, labels, conversation comments, notices |
| `status` | statuses | commit statuses |
| `actions` | actions | re-running jobs |
| `actions_read` | actions (read) | reading runs and job logs |
| `contents` | contents | file writes through the contents API |
| `project` | organization_projects | Projects boards |
| `create_repo`, `runner_token` | never the App | always the owner |

`push` always needs `workflows`, so who pushes depends on the repo's installation, never on the diff.

## Reads

A REST read of a repository goes as the App where its installation holds the permission the path needs (`readerFor`), else
as the owner. GraphQL reads, organization and user listings and searches stay the owner's. There is no retry as the owner
after a refusal. Every GET goes through one ETag cache per identity, so a 304 costs nothing.

## A broken or refusing App

- **`app_broken`**: the App is set up but unusable (unreadable files, a bad key, a suspension, a failed installation lookup,
  GitHub down). The write throws; it never goes as the owner. The board's card shows the reason with Replace.
- **`app_refused`**: GitHub refused the App ("not accessible by integration"). The cached installation is evicted so the next
  attempt reads it again; the write is never retried as the owner.

## The App's identity

Who the App is (slug, bot login `<slug>[bot]`, bot user id) is read from GitHub (`GET /app`, `GET /users/<slug>[bot]`) and
cached 10 minutes; no slug is stored. The vault holds only `github-app/{app_id,key.pem}`. Installation lookups (installed or
not, accepted permissions) are cached 10 minutes, installation tokens until shortly before they expire. The kernel asks the
code host for the App's login (`GET /aidenhq/v1/app`) for the CI tier payload `tiers.self`.

## Threads, comments and statuses

Review threads are ours by marker and an author that is the owner or the App's live bot login. Comments, notices and
statuses made by another identity are never edited across a switch: the current actor posts its own (a comment edit goes
through only for a comment the actor itself made). Flow trusts the App's bot as an agent and a member; the Maintainer trusts a
label event made via the App, except the `agent-build` label, which is the owner's own word.

## Approvals

Ship's approve write is App-only and skipped on a PR the App opened (`ship-no-app`: approval needs a person). The review id
of each approval that write makes is recorded (`service/src/approvals.ts`), and only those approvals count toward a merge
(`approvedAt` in the merge gate): a session box's App token can post a review as the same bot, and that is not ship's word.
`github_pr_review` (an agent's tool) stays COMMENT-only.

## Merges and the merge queue

Ship merges and enqueues as the chosen actor (the App where installed with contents write). A queue entry is made with the
GraphQL `enqueuePullRequest` mutation, bound to the head: GitHub refuses an App the asynchronous merge REST API for the
queue, and a stacked PR's refusal (only that API queues a stack) is reported as GitHub's own, for a person to act on. A direct merge's asynchronous
merge requests store the actor key that made them and are read back as that identity, so a request that outlives one
execution is never read as another.

## Commits

Commits the code host makes locally (clones in its cache) are the owner's, with the `Co-authored-by: AidenHQ` trailer. The
registry commit op is a `createCommitOnBranch` bound to the parent (`expectedHeadOid`) with no custom author, so GitHub makes
the commit as whoever the actor is: the App's, signed by GitHub. A push that merges the base is one merge commit made through REST git data
(`git/trees` on the head's tree, `git/commits` with parents head and base tip, no author or committer), then the branch moved bound to
the head exactly (`updateRefs` with `beforeOid`). GitHub signs that commit for the App; when the actor is the owner's OAuth token the
commit is unsigned, so it is accepted only where the branch requires no signatures, and a signature-required branch still refuses
it. Both forms of that requirement are read: repository rulesets with a `required_signatures` rule, and a classic branch protection's
`required_signatures` setting (read with the owner token, since an App without administration cannot see it). A protection endpoint
that answers neither way is treated as a requirement: the unsigned merge is refused rather than risked.

## Session boxes and the host

- **Agent job boxes** (sessions included; never a check job's or a scoped recipe run's) get App-only tokens, never the owner's:
  one installation token narrowed to the repo and to contents and pull_requests write, each only if the installation accepted it
  (contents is required), asked per call by git's credential helper and the `gh` wrapper (`services/computer/image`).
  Never the App's wider grants: a box can't touch workflows, issues or their labels. No App, no git credential in the box: only
  that `git` or `gh` call fails, with the setup hint. These writes skip the kernel's records: own agents are trusted.
- **The host's instance checkout** (`ops/git-credential-github.mjs`) answers with an App installation token where the App is
  installed on the instance repo with contents and workflows write (git's `get` can't tell a fetch from a push, so it always
  asks for the push permissions), else the owner token. A broken App answers nothing.

## Rate limits and pacing

Each identity has its own limits and queue: the owner, and each App installation (`app:<installation id>`). github-mcp keeps
one pacer per identity (rate buckets, serial write queue, secondary-limit backoff, `Retry-After`); an App answer never touches
the owner's state. Content-creating writes go one at a time per identity, at least a second apart, within the write's budget
(the writes of one tool invocation share one 240 s budget; a write that can't start in what is left fails at once). A call from a tool fails
at once with a typed `rate_limited` need; a background call waits.

## The board card

The GitHub card has one **GitHub App** row (`@bot` with Install, or "isn't working" with Replace, or "not set up" with a Create
suggestion, which Dismiss removes) and one row per installation ("App on `<account>`", all or selected repositories). An
installation that hasn't accepted a permission the ops need shows a warning listing them with a Review link.

## Permissions and accepting them

The App is made from the board (GitHub's manifest flow; public, so any org installs it on all or some of its repos). It asks for contents, workflows, pull_requests, issues, statuses and actions (write), organization_projects
(write) and checks and metadata (read). It does not ask for administration or self-hosted runners.

An installation keeps the permissions it was made with until its owner accepts a raise on GitHub. Until then the ops that need
the new permission go as the owner on that repo or org, without error, and the card shows what is pending.

## New installs

No App, no change: the owner's sign-in writes everything and a session box gets no git credential. Setting up the App later
moves each op to it, repo by repo, as installations accept the permissions.

## A refused App write is remembered (core)

When GitHub answers an App-sent write's first request 403 "Resource not accessible by integration", the write fails naming the App, the
permissions asked and the repository, and the kernel remembers it for 15 minutes by App id, repository, operation (the request's method
and path) and permission set, so a refusal on one operation never changes the actor of another that declares the same permissions. The next
such write on a connection with a sign-in (the `github` connection) is filed as the owner instead: it is sent with the owner's token,
so a missing sign-in or GitHub's own refusal of that token is what it reports, never `app_lacks` alone. Only an App-only connection
(the checker's `github_checker`) refuses it when filed (`app_lacks`), sending nothing. Ship's status note that did not post waits out its
10-minute note window before it is asked again.
