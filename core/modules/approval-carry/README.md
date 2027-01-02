# Approval carry-forward

A person approves a pull request once, and the pushes that follow (a merge conflict, a migration number another PR took, a red
check, a required review thread) merge without a second approval, when an independent checker rates them as the same intent.
The module posts one check, `aidenhq/approval-holds`, from its own GitHub App. It never approves first and it works on any
repository whose admins opt in. It is off by default and independent of Ship.

## What it does

- **A person approved first.** Each reviewer's latest opinionated review counts (people with write access; a later comment does
  not erase an approval). A latest `CHANGES_REQUESTED` fails the check; no approval fails it with "needs a person's approval".
- **Per approval, from its own commit `A`:** the head is `A` (covered); `A` is no longer an ancestor of the head, or the PR was
  retargeted (not covered); a protected path the PR itself changed since the approval (not covered); a clean merge of the
  current base into `A` that equals the head's tree (covered, no model); otherwise the judge rates the change since `A`.
- **Protected paths** (the whole list): `.github/workflows/`, `CODEOWNERS`, `.gitattributes`, `.gitmodules`. A change that came
  only from the base, or a PR edit reverted to the base, is not the PR's change. There are no size or file limits.
- **The judge** reads everything a reviewer would (the PR's text, review threads, the approved diff, the current diff, the
  change since `A` without the base's own updates, the code at both versions) through read-only tools in a credential-free box. It rates `trivial`,
  `same_intent` or `different` and leans toward carrying unless a reviewer would plausibly want to see the change. It judges by
  what the code does, not what the text says. The model is a per-repo setting.
- **A judge error, a timeout or a refused receipt is never a pass.** The check fails as an outage, says so, and is rated again
  by the module's retry clock: the feed's `github.pr_state` snapshot (at least every 15 minutes) marks it due, after 5 minutes
  doubling to 6 hours, with no attempt cap. A change that overflows the model's context is no outage: it needs a person, and is not rated again. The same snapshot catches a push, retarget or review whose event was missed.
- **Bound to the merge.** A verdict is bound to the PR, head, target, base, settings and the reviews it read.
  `approval_carry_verify` recomputes that binding right before a merge or an enqueue.
- **Dismissal.** `approval_carry_dismiss` (enforce only, and only while the check fails for approvals it could not carry)
  dismisses those approvals and asks their reviewers again; GitHub's own count and code-owner rules then decide what is needed.

## How work is split

The event handlers (the GitHub feed, the kernel's events and the module's own tool requests) only record, in the database: a push,
review, retarget or merge group marks its PR due, a finished judge check records its result and marks its PR due, a repo newly
enabled or switched is recorded for a listing, and a dismissal request is kept. Each owes one `approval_carry.due`. The due pass
(that event, and a minute tick for a backed-off item whose wait ended) reads GitHub, starts the judge and owes the check runs, one
item per pass: a due PR, else a repo listing (its open PRs marked due), else a merge group, else a kept dismissal.

## Prerequisite

The repository must already be covered by the install's GitHub App: the kernel lays the judge's trees with it, and a check run
needs the repository in the install's scope.

## Create the checker App

The check is posted by its own GitHub App, so a ruleset can pin the required check to it and nothing else can post a passing
result. Create an App with these permissions: checks (write), pull requests (write), contents (read) and metadata (read). Install
it on the repository, and paste its App ID and private key in the GitHub module's `checker-app` setup flow (the GitHub module's set-up page in the Board, `#/connections/setup/github`). It must be a different App from the install's own (a ruleset pins the required check to this App's identity, so the two must not share one). The App also needs the
repository's review-dismissal grant for `approval_carry_dismiss`.

The module reads and writes only through the GitHub module's App-only connection `github_checker`; it never sees the key.

## Enable observe first

In the Approval carry-forward page (or the `approval_carry` setting) enable one repository. A new repository starts in
**observe**: the check is posted as `aidenhq/approval-holds (observe)`, always `neutral` (GitHub counts neutral as passing, so it
is never required), and nothing is repaired, requested or dismissed on it. The judge rates every post-approval push and the
module stores each rating, so you can compare them with what people did next.

## The ruleset change

On the protected branch's ruleset: turn off "dismiss stale approvals" and "require approval of the most recent reviewable
push"; add the required status check `aidenhq/approval-holds` with the checker App as its source. Keep required approvals, code
owners, conversation resolution, signed commits and the merge queue. A repository that already keeps approvals on push only adds
the check.

## Switch to enforce

Set the repository's mode to `enforce`. Its open pull requests are judged at once, so none is left at "Expected". From then on
the check is required, and a green check is what lets a person's approval carry.

In a merge queue the check reports on the queue's commit: each member PR must hold a current pass at its queued head, and the
group is checked again whenever a member's verdict changes.

## Teardown order

The check is required, so if the module is down a PR waits (fail-closed). Stop requiring the check, then turn the module off,
then remove the App. A check the module left failed on an open PR's head stays red until that PR gets a new commit or its checks re-run; Ship, finding the module no longer enforcing, stops treating it as work and the code host's merge rule reports it as a failed check for a person.

## New installs

Off by default and not in the default bundle. Nothing changes for an install until a repository is enabled. A model's rating
can be wrong, and the author's text can try to steer it: the owner accepts that on repositories that opt in, with observe mode
and tuning on real data first. The GitHub event source polls, so a review dismissal or a base change on an otherwise unchanged
head can take up to 5 minutes to be judged again; new heads are read every pass. The judge's model cost is recorded as unknown
until the kernel exposes a check's cost to its module.

## Rollout

1. A sandbox repository with the real ruleset: App pinning against a same-name check; the dismiss-stale and last-push toggles
   with mixed-age approvals; review dismissal by the App; merge-group reporting; a force-push and a retarget; conflict, renumber,
   CI and thread repairs end to end.
2. Observe on the first repositories; tune the rubric on the recorded ratings.
3. The repository's leads agree, an admin changes the rules, and the repository moves to enforce.
