# On-server code host (`codehost-local`)

A fresh install with no GitHub builds, reviews, merges and deploys agent-made apps, with every repository kept on the
server. Module: `core/modules/codehost-local/`.

The kernel keeps the bare repos of the org `local` (`powers: [local_repos]` gives the module the host functions
`codehost.local_{create,open,read,merge}`, run by `core/src/sandbox/local-changes.ts`). The module's tools are `repo_create`,
`change_open` (opens or moves the branch's change and starts its `change` check on that head, through `checks.run`),
`change_state`, `change_close` and `change_merge` (destructive, AI-reviewed). A merge names the head it means: the kernel re-reads
the change under the repo's lock, verifies the receipt of the `change` check started for that head against the module's recipe
as installed now, then lands it by compare-and-swap.

## Change requests: refs, no database

A change request is the local counterpart of a PR. Its state is git refs in the bare repo, written only by the kernel, which is
the only thing that runs git there (hooks, fsmonitor and the `ext::` transport are off).

| Ref | Holds |
|---|---|
| `refs/changes/<n>/head` | the change's current head |
| `refs/changes/<n>/base` | the default branch's tip when the head last moved |
| `refs/changes/<n>/opened` | the default branch's tip when it was opened, never moved by a push |
| `refs/changes/<n>/meta` | blob `{ title, body, branch, base, task, opened_at, draft }` |
| `refs/changes/<n>/merged` | the squash commit, once merged |
| `refs/changes/<n>/closed` | written when the change is closed |

`n` is the highest existing number plus one, taken under a per-repo lock. State is `merged` when the `merged` ref exists,
`closed` when `closed` exists, else `open`. A new repo starts with a first commit on `main`.

## Checks and merge

**Checks run as the `change` check job**, in a credential-free box on the change's snapshot (never on the host):
`checks/tests.sh` runs the secret scan (gitleaks with the base's config), the supply-chain checks (the product's
`core/modules/ci/template/.github/supply-chain`, at `/opt/aidenhq/supply-chain` in the box) before anything is installed, then
`bun install --frozen-lockfile --ignore-scripts`, the repo's lint, tests and build. The scripts are the recipe's own copies, never
the change's, so a change cannot loosen its checks. The receipt is signed by the kernel and keyed to the exact head and base. A
missing or partial receipt counts as not passed.

**The merge** lands only the head whose `change` check passed. It is a squash: `merge-tree` of the change against the current
default branch, then one new commit (committed as `AidenHQ`) with the base as its parent, written by compare-and-swap on the
base ref, so a base that moved during the merge is refused rather than overwritten (its checks rerun on the new base). Afterwards
it writes the `merged` ref and deletes the task branch.

**Not carried over locally:** merge trains and Actions re-runs, Dependabot (GitHub services). The only required check is the
`change` job.
