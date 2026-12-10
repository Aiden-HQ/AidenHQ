# Code Review: an agent that reviews pull requests

The `code-review` module (`modules/code-review`) watches the fleet org's repos (the agents org, `github_fleet_org`, with the default entry below, new repos included) and the repos you list, or reviews one PR on request, and posts one
GitHub review per PR head for each combo (engine, model, effort) the moment runs. It models Anthropic's hosted Claude Code Review (not the CI action): per-repo triggers,
several finders then a verification pass. A combo may be mandatory: its review then gates the repo's merges (below). It is the only reviewer of app repos (the app CI template has no review job; owner, 2026-12-04) and is separate from the AI reviewer (a
write-authority gate, not a code reviewer). Nothing runs or spends by itself beyond those repos' PRs. Everything is set up by telling Aiden (or on the board).

Rules that bind (owner and design):

- A review never approves on GitHub and never pushes fixes. On a gated repo (a mandatory combo) a PR merges only once its head's
  `aidenhq/review` status is green, a required check that GitHub's Merge button and ship both wait on: its mandatory combos
  reviewed the head whole and none of their important findings is open. Elsewhere a review is advice. Nits and pre-existing findings never gate.
- An outside PR's text never steers the reviewer; a review box holds no credentials.
- Spend is visible and limited by the install's spend limit (`spend_day_usd`, `spend_month_usd`); partial coverage is never presented as clean.


**New core (phase 3b):** `core/modules/code-review/` has no state service. Its subscriber queues each owed run and starts it as
the module's `code-review` check through the kernel's `checks.run` (the PR's merge base laid at `/aidenhq-out/base`, a model token
for that check alone). On `check.finished` the module reads the check from the kernel, verifies its receipt against its recipe (the recipe the check was launched with, as the kernel recorded it: an update landing while it ran invalidates nothing),
the head and the result's bytes, then records the review and returns one `github_pr_review` call effect (`src/post.ts`: the run's own stored findings rendered
in code, important ones as line comments on changed lines, the rest in the body; no agent run and no AI review). The kernel
answers with a `call.outcome` receipt (the effect's `ref` is the run), and only that receipt settles the run `posted` or
`refused` with why. The PR's title and description go to the
reviewer as `intent` (data); a review that left part of the change unread passes the head as "code review passed, with partial
coverage" (legacy). Incremental reviews and check inputs other than deepsec's records are not ported yet, so an audit refuses
the engines that need them, except deepsec.

**deepsec's records** (`src/deepsec.ts`, `src/deepsec-store.ts`, table `deepsec_records`). Legacy's store, ported: a deepsec run is handed the repository's
earlier records as the check input `deepsec_data` (`checks.input`), and the records the run changed come back as its kept file (`checks.kept`) and are laid over
the held ones when the check ends with a receipt, a failed run's too. Both files are base64 text of the gzip, because the kernel's inputs and kept files are
UTF-8 text; an input is at most 2 MiB (legacy's was 64 MiB), so a repository whose records are larger starts afresh each run. The merge runs under a
per-repository lock: a record is taken unless the held one is strictly newer, a removal drops a record only while it is still the snapshot the run was handed,
and a deletion leaves a tombstone, so a run of an older commit that finishes last never undoes a newer one.

**deepsec's setup PR** (`src/setup.ts`). A deepsec audit that set the repository up returns its set-up files as the result's `setup`. A settled
run files them once as the github module's gated `pr_setup` call (code review's own `calls`, no agent and no review): one commit adding the allowlisted
`.deepsec/` files the default branch lacks (never overwriting one), off the default head the check read (checked again right before sending), on a new
`aidenhq/setup-<12 hex>` branch, with a PR into the default branch; an earlier setup PR of the repository is closed with its branch. Nothing merges. An open
setup PR (`setup_pending`) blocks a second request, and while it is unmerged its small files (config, matchers, repository summary) ride the next deepsec run's
`setup_files` so it scans instead of setting up again. A refused or lost request is kept in `setups` and asked again after a day; a delivered one at once.
## Components

| Part | What it does |
|---|---|
| State service (`service/`, port 8098) | Watches the listed repos' PRs and comments through github-mcp's internal read (as this module, never `/mcp`), decides which head gets which combos, runs each review as a check job, files posts, records flow facts |
| Check job `code-review` (`recipe/`) | The review run itself: credential-free box, read-only repo tools, a model token (`check_jobs:` in `module.yaml`, 45 min timeout) |
| Poster (new core: `core/modules/code-review/src/post.ts`; legacy: `modules/github/connections/github-mcp/src/review-render.ts`) | Turns findings into GitHub text; code, never the model |
| Reviewer Manager agent (`agents/reviewer-manager/`) | Conversation only: sets up and edits config when the owner asks Aiden, starts one-off reviews, answers `aiden` questions on reviews. Holds no code tools and no delegation |
| Reviews page (`service/src/page.html`, a module view: `board.pages` in `module.yaml`, docs/design/board-ui.md "Modules") | Repos first (tabs Repos, Pull requests, Whole-repo checks; needs you only when something waits; a sheet per repo for reviewers, sorting rules and options); reads and acts through the module's own `code_review_*` tools on the owner's calls |

## Config (`settings.code_review`, schema in `module.yaml`, validated in `service/src/config.ts`)

```yaml
code_review:
  repos:
    - repo: acme/payments
      preset: standard           # light | standard | thorough: what each risk tier runs (config.ts PRESETS)
      repo_class: standard       # critical | standard | sandbox: an input to the rules
      # rules: [...]             # omitted: the default rules (kernel/sdk/src/tiers.ts DEFAULT_RULES); given whole
      by_tier:                   # per tier, its own fields over the preset's
        sensitive:
          on_open:               # a list of combos (at most 4), each its own run and post; [] runs none
            - { engine: codex-native, model: "~openai/gpt-terra-latest", effort: medium, mandatory: true }   # mandatory gates merges
          on_push:               # only the new changes since the last reviewed head
            - { engine: codex-native, model: "~openai/gpt-terra-latest", effort: low, mandatory: true }
          push_rounds: 2         # pushes per PR in the tier that get an on_push review; null: every push
      drafts: false
      forks: manual              # manual: only when someone with write access asks; auto: like any PR
      ignore: ["**/generated/**"]
      max_nits: 5            # nits a run keeps on the board; none are posted to GitHub
```

Each PR head's tier (Risk tiers, below) picks the combos it runs.

A combo is an engine, a model (an OpenRouter id), an effort the engine accepts (codex and codex-native minimal to xhigh;
claude-code and codegenie low to max), and `mandatory` (default false; written only when on; every preset combo is on), stored whole. A tier with a mandatory combo has one in `on_open`, else it is refused (the service and the compile say so); a mandatory `on_push` combo is optional: without one, the PR's opening review stands for every later head (no push is reviewed for the gate), open gating findings still hold the merge; a repo-level `mandatory` is refused. The engine catalog (`ENGINES` in `config.ts`, returned by `code_review_overview`) offers a
short model list per engine (the board picker's "Recommended" group) and what the engine can run (`accepts`: one provider's
models, or models that call tools), which filters the picker's full list: every text model of OpenRouter's catalog, read from the
kernel gateway's own hourly list (`GET /v1/models/catalog`). Only a listed id is pickable; the gateway refuses one OpenRouter doesn't price. A deeper review is asked for (Review again, `aiden review`), never a moment of its own. A repo that does not validate is
dropped loudly (listed in the config tool's errors and the board's banner), never half-used; a repo listed twice is refused
whole. The old shapes (named `reviewers`, a string trigger, `on_risk`, a repo-level `on_open`, `on_push` or `push_rounds`) are refused: the owner re-saves the repo on the board.

Engines are box recipes behind one contract (`recipe/engines.ts`: a prompt and the brief in, the checkout and the diff's base,
the final message out; fan-out, verification, dedupe and the schema are `review.ts`'s):

| Engine | Finder step | Verify / recheck | Repo access |
|---|---|---|---|
| `codex` | our finder prompt; 2 finders and a verifier past low effort, 1 and none at minimal/low | our prompts | the repo tools (MCP) and the shell; empty cwd |
| `claude-code` | Claude Code's own `/code-review <effort>` over the change, then our finder prompt in the same session restates its findings as our JSON | our prompts | `claude -p` through the gateway's Anthropic route; built-in tools off but Agent and Bash, the repo tools (MCP); empty cwd, user settings only, CLAUDE.md off |
| `codegenie` | `codegenie review --format json` (Polygon's harness, its own planning and verification), mapped to our findings | recheck by codex on the same model | a worktree of the trusted base (its `codegenie.toml` and `.codegenie/skills` are the base's), the head as review data; its OpenRouter calls rewritten to the gateway (`gateway-fetch.ts`) |
| `codex-native` | `codex exec review --base <base>` (OpenAI's built-in reviewer and its own prompt; the brief as its developer instructions), its findings mapped to ours (P0-P2 important, P3 nit) | recheck by codex on the same model | the box's checkout (base and head commits) as its cwd and the shell; it reads git itself, so which parts it read isn't tracked: a note (`coverage_note`), never partial coverage; a failed or cut-off run still is |
| `skill:<option>` | an installed upstream skill or plugin (the computer image's pinned `/opt/review`) run in its harness (`claude-code` or `codex`, the catalog's `run.harness`) over the range (`base..HEAD`), or in a whole-repo review each skill's `tree` contract from the catalog (its arguments for the
whole repo, or `false` to leave out a skill that only reviews a change, like Trail of Bits' differential review), told to run the skill's whole workflow, its sub-agents included (`skillRun`), its own turns sharing three turn allowances (120 minutes at the default 40), then our restate-as-JSON step in the same session, which says per skill whether it reviewed the code and all of it: a skill that reviewed only part, or was stopped at the time limit, keeps its findings and the review is incomplete; none that reviewed anything fails the run | the harness's, our prompts | the harness's own (above); only the selected skill or plugin is linked into the run's throwaway home, never the repo's; reads the code its own way, so coverage is a note, not tracked |
| `deepsec` | Vercel's scanner on its pi backend through the gateway (pi's provider `openrouter`, key `$OPENROUTER_API_KEY`): `init` when nothing is under `.deepsec/` (the allowlisted files but the lockfile come back as `setup`; on a tree it runs on through `process` under deepsec's own cap, `--max-cost-usd` = the catalog's `run.max_cost_usd`, then `revalidate`), else `scan`, `process` and `revalidate` (a tree, bounded by the gateway alone: 2.3.12 has no cap flag there) or `process --diff <base>` (a change); a failed step's reason is deepsec's own last error, quoted as data; CRITICAL/HIGH/HIGH_BUG important, the rest nits | recheck by codex on the same model | its own read-only agent on the box's checkout, run from a scratch workspace with our config (the repo's deepsec config and matchers are never loaded as code; only its INFO.md, as text); state in the run's scratch (`DEEPSEC_DATA_ROOT`), the run's token only in `OPENROUTER_API_KEY`, install scripts off |

**Threat model** (owner, 2026-11-23: "we trust our agents, so malicious PRs from our agents are not an attack vector, and we don't
run it by default on external PRs"). The review computer is the only boundary: the computer image under gVisor, with no credential
but the run's capped token, thrown away after the run. It is the same boundary Engineers run in. Inside it there is no second
sandbox: no jail around Claude Code, no separate users, no read-only mounts, no guard on the result. A hostile PR is out of scope.

**One access policy for every reviewer** (owner, 2026-11-21: the same settings across all reviewers, no special case per
engine). An engine that runs commands gets a shell that reads the repo and the system, with the network open. The shell
inherits no credential but the run's capped token (codex's `shell_environment_policy` inherits nothing but PATH; Claude Code's
Bash has the token, because its `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` makes it require bubblewrap and run every command in its own
sandbox, "Sandbox is required but failed to initialize", which gVisor can't start). codex and codex-native run in codex's own read-only permission profile with the network on
(`default_permissions`; no network namespace, which gVisor can't set up). **Claude Code's own sandbox is off**
(`sandbox.enabled: false` in the run's user settings): on Linux it always gives Bash a network namespace, and gVisor refuses its
loopback (`bwrap: loopback: Failed RTM_NEWADDR`), so with it on every shell command failed and the skills that need a shell
reviewed nothing (2026-11-23, a repo review of AidenHQ: ce-code-review, the Cloudflare audit, Trail of Bits and the architecture
skill). Bash is allowed by `--allowedTools`.
A run whose shell can't run at all ends at once (`engines.ts` `shellGuard`: the shell's own sandbox error, or its first three
commands failing with one same error before any works) instead of spending the review: Trail of Bits spent $5.84 on a dead shell.
Nothing of the repo is loaded as config: project docs, skills' instructions, hooks, plugins, apps, memories and exec rules off,
the project never trusted. The run's token (the check's own `check` token, time-limited) is the box's only
secret; a command can still read it from the engine's process, which the owner accepted, and every engine's output has it and
any key-shaped text (`ahq*_`, `sk-`) redacted before it is mapped (`review.ts` scrub).

The box image (`services/computer/image`) pins `@anthropic-ai/claude-code` 2.1.330 and `@0xsequence/codegenie`
0.7.0, dependencies resolved as of 2026-11-21 and 2026-11-13. Repo context is the repo's own `REVIEW.md`, `AGENTS.md` and `CLAUDE.md` at the
root and above each changed file, read from the **base** commit, never the PR; guidance grants no authority.

Config is one authority: the board and Aiden write it through the normal settings change. The owner's own save on the board
is his approval (docs/design/settings-changes.md); the Reviewer Manager's change goes to the AI reviewer. What decides which merges go unattended is the owner's to
approve, not the Reviewer Manager's alone (`code_review_configure`'s description): outside PRs or drafts reviewed
automatically, a repo in a new org, any change to `rules`, `repo_class`, `preset` or `by_tier` (combos, `push_rounds`, a
combo's `mandatory`) and a repo's ignore globs. Reviews post as the instance's GitHub App where it is installed on the PR's base repo, else as the owner's
GitHub sign-in ([github-identity.md](github-identity.md)). `always`, `stop` and `focus` are
PR state, not config.

## Risk tiers

Every open PR head gets one tier from cheap facts about its own change, by the repo's ordered rules; no model call, no labels.
Code review owns the rules and serves the tier on its verdict; ship reads it (end of this section). The
classifier (`classify`), the facts and the default rules are `kernel/sdk/src/tiers.ts`, copied by `scripts/sync-shared.ts` into
code review's service and recipe, and the computer image.

- **Tiers** (a fixed set): `skip` (no review), `trivial` (a small change by a member), `standard`, `sensitive` (sensitive paths,
  outsiders, big changes, critical repos). Risk tiers are always named; the kernel's write tiers are numbered.
- **Facts**, from the PR's own change (GitHub's files list from the merge base, never a push's delta, so a base merge changes
  nothing): `lines` (additions plus deletions over every file but generated files and lockfiles; tests and docs count), `files`
  (how many count), `paths` (every changed path, a rename's old one and generated files included), `author`, `base` (the base
  branch) and `repo_class` (`critical`, `standard`, `sandbox`: only an input to the rules). `author` is `member` for the
  instance's own App (the feed names its PRs `agent` by the App's bot login, read from the App's identity, never by name) and for an `OWNER`, `MEMBER` or `COLLABORATOR` association (github-mcp raises a private-org member whose
  association reads lower when write access shows it), `bot` for Dependabot and Renovate (never from a fork), else `outsider`.
- **Snapshot.** github-mcp's `snapshot` reads the PR (head, base, author, `changed_files`), every page of its files, then the PR
  again; a moved head or base, or pages that don't hold `changed_files` files, drop it and the next poll tries again. Until a head
  has one it is pending: nothing runs or passes on it. Over 3,000 files (GitHub's list limit) the head is `sensitive`, "too many
  files to read", without running the rules.
- **Rules** (`rules`, whole or omitted for the defaults): the first whose `when` holds names the tier; the last has no `when`.
  A `when` is an AND of `lines_min`/`lines_max`, `files_min`/`files_max`, `paths` (any changed path matches any glob),
  `only_paths` (every changed path does), `author`, `base` (globs) and `repo_class`; a glob list is the only OR, and there is no NOT.
  Globs are case-sensitive `posix.matchesGlob` on repo-relative paths, dot-names matching like any other. `parseRules` refuses an
  invalid list and with it the repo's entry.
- **Default rules**, in order: a critical repo is `sensitive`; a bot's PR touching only manifests and lockfiles is `skip`; a
  change to an agent's rules (`AGENTS.md`, `REVIEW.md`, and the rule files a folder's `AGENTS.md` links to, as
  `modules/agent-anatomy.md` and `modules/teammates.md`) is `sensitive`; a member's PR of only docs-folder prose and developer
  guidance (`CLAUDE.md`, `docs/conventions-*.md`) is `standard`; any `SENSITIVE` path is `sensitive` (`.github/`, Dockerfiles, `package.json`, lockfiles, lint, test and tsconfig
  config, `CODEOWNERS`, migrations, `*.tf`, `infra/`, `.env*`, `config/`, compose files, `.codex/`, and names holding
  auth, secur, token, session or permission); an outsider's PR is `sensitive`; a sandbox repo's is `trivial`; a PR with no
  substantive line (only generated files, lockfiles, binaries or renames) is `sensitive`; 600 or more lines is `sensitive`; any other change to developer guidance is `standard`; a
  member's change of at most 10 lines in at most 20 files is `trivial`; everything else is `standard`.
- **Presets** (`PRESETS` in `config.ts`; `standard` by default, with `light` and `thorough`): what each tier runs. `by_tier`
  merges over it per field, and every preset combo is `mandatory`. The `standard` preset:

  | Tier | `on_open` | `on_push` | `push_rounds` |
  |---|---|---|---|
  | `skip` | none | none | 0 |
  | `trivial` | codex, deepseek flash, medium | none | 0 |
  | `standard` | codex, deepseek flash, medium | codex-native, Terra, low | 1 |
  | `sensitive` | codex-native Terra medium | codex-native, Terra, low | 2 |

- **Classification.** The service classifies a head when any input changed since the last classification (head, base branch,
  author kind, the repo's class and rules), then triggers, so a head's first review already uses its tier. The tier is the
  current head's, never a ratchet: findings from earlier mandatory runs still gate. It is stored on the PR's row (`tier`, `rule`,
  `why`, `facts`, the inputs) and on each run, and served on `GET /v1/verdict` as `tier`: `classified` (with `tier`, `rule`,
  `why`), `pending` (no snapshot yet, or the stored inputs are stale: another rules hash, another base branch than the caller's
  live read, or an author who lost member access), or `unwatched`. A head's `policy` (the response's `policy`) is a hash of its
  tier's mandatory combos, the base branch and the `ignore` globs, never the tier's name, so tiers with the same mandatory
  reviewers share one.
- **A PR keeps its reviews.** A settings edit, a retarget or a tier change never starts reviews over: `push_rounds`
  count over the PR's whole life, and runs and coverage count whatever setting they ran under. What does change at once
  is which reviewer holds the unchanged head, because the verdict reads the tier the repo names now: a mandatory
  reviewer that is dropped stops holding the head even mid-run (`modules/code-review/test/engine.test.ts`, "a mandatory
  reviewer dropped while it is still running holds nothing"), and one added that the head never had is queued alone,
  over the whole PR, once per head, with the verdict waiting on it (`not_started`). With push rounds used up (or no
  mandatory `on_push`), the gate stands on the latest opening run of each mandatory `on_open` combo the tier names now.
- **Verdict.** The verdict adds `requires_review`: true for a tier with a mandatory combo; false for a tier with none (`skip`,
  advice-only), which passes unless an earlier mandatory finding is open; true and `wait` ("classifying") while pending. A repo
  code review doesn't watch has no tier and `requires_review: false`. The product repo's Tier 0 merge (`productMergeEligible`)
  needs a pass backed by a review, so a head no mandatory review covered never skips the AI reviewer.
- **Gated list.** The compile derives `GITHUB_REVIEW_GATED` from the same parser (`config.ts`, imported by
  `scripts/modules.ts`): every watched repo with a mandatory combo in some tier (`gatesAny`), the repos whose merges need the
  `aidenhq/review` status. An advice-only repo gets no status and merges as before. An entry in an old shape (`on_open`, `on_push` or `push_rounds` at the top level) fails the compile.
- **Readers.** Ship reads `tier`, `requires_review` and `policy`: its per-tier `by_tier.<tier>.approve` and `merge` (and
  `unwatched.merge`), waiting on `pending` and binding its approval to the policy (`modules/ship/README.md`). 

## Triggers

When a repo is first watched, only its newest open PR (the highest number, the last opened) and every PR opened after it are reviewed; the other PRs open at that look are backlog: no automatic review and no tier comment until `aiden review` or a request asks for one (`cutoffs` holds their numbers, the exact set, so one closed and reopened later is reviewed; a repo taken off the list and added again starts over), and a backlog PR's commit status fails, saying to comment `aiden review`. The service learns the open PRs from the github module's change feed and reads no PR list from GitHub: one reconcile loop compares the feed's snapshot of each watched repo's open PRs (`openPrs`: number, head, base, draft, author; served by github-mcp's `prs` route from the feed's cache, an error when the feed hasn't read the repo in two minutes) with its rows, at start, every minute (every open PR's triggers run again) and every tick for a minute after a feed event names the repo (only a new, moved, retargeted, draft-changed or reclassifiable PR). An event only wakes the loop: our own push is announced about a second after the write, before the feed's next pass has the head in its snapshot, so the loop keeps looking rather than trusting one read (#2382 lost a push that way). A PR the snapshot drops is closed, merged or not from its close event, else from one read of it. A comment is checked for a command (stored in `due` before the log's cursor, which the kernel keeps across restarts, moves past it, and retried from there until handled), and a review reply reads that PR's threads. Command comments come only from the log: one in a retention gap (the log keeps 3 days; the kernel records the gap for the Fleet Steward) is not read again (review replies are, by the whole read's answers). A repo is read whole (the reconcile and its answers) at the service's start, after a gap in the log, on the feed's resync and when an event's handling failed. The feed is read on its own 2-second timer, one pass at a time, so a slow reconcile or whole read delays reviews but never the acknowledgement; until its first pass lands a tick does only what doesn't depend on the feed. Every 2 seconds the tick also moves finished checks, filed posts, due runs and the status mirror (only the kernel is asked), so a review posts within seconds of its check ending. A new PR (or one leaving draft) runs each `on_open`
combo; a push runs each `on_push` combo incrementally (pushes the feed's snapshot never saw are one batch, of the last head; a
push the loop sees replaces a batch still queued). Only the first `push_rounds` pushes of a PR (default 1; null: every push) get one: a round is a pushed head
whose push review completed (a superseded one doesn't count); later heads are skipped ("push review cap reached") and gated
as a repo with no mandatory `on_push` (the findings still open decide); `aiden review` and `aiden review always` still run. One trigger is a batch: one run per combo, each posting its own review; its first mandatory run (else its first)
rechecks the PR's still-open findings (whichever combo found them). A new head is a push once any review of the PR (but a one-off)
completed, whole or partial, whatever became of its post; a PR pushed to before that gets its first review (`on_open`)
at the newest head. A skipped or superseded run never counts, so the opening batch never runs twice for one PR. At a head, each mandatory
combo is judged by its newest attempt there, whichever moment it ran: a later clean post passes it, a newer failed or skipped
attempt keeps its failure, and a newer queued, running or not-posted attempt waits. A failed run
retries by itself a minute later (a mandatory one up to three times, any other once); a check that
failed before it got a computer spent nothing. A run's model calls count against the install's spend limit like any call (the
gateway's 402 past it: the run waits 30 minutes, its attempt not counted, and a mandatory run waiting on it shows "install spend
limit reached" in the verdict); a run whose PR moved on or closed while it ran is
superseded and never posts (one that merged while it ran still posts; one closed unmerged does not). A running review whose open PR has a newer head is stopped on the next tick (`POST /v1/checks/:check/stop` kills its box) rather than paid for to its end; it ends as the superseded skip, charged what it spent. The exception is the PR's automatic opening review (owner, 2026-12-02): when the newer head's tier opens with the same mandatory
combo and has push rounds left, it runs to its end and stands as the PR's opening review, posted at its own head (its comments
anchor to that commit; threads are resolved only at the current head), and the newest head waits for that post, then gets the
ordinary push review (incremental from the reviewed head, rechecking its findings, one push round). Otherwise it is stopped and
the newer head gets the opening review whole; so does a head whose earlier opening review's post GitHub refused for good. A skip is a run too, acknowledged once per PR and reason, never
silent: draft, fork, closed, stopped, superseded.

Commands in a PR comment (`service/src/commands.ts`): a comment whose first word is `aiden` (an `@` before it is accepted, never
written by us: it would ping a GitHub user). Only the first line counts, and only as a whole command from the table (prose
that starts "aiden review is ..." is no command), never a later line, a quote, a code block or our own post; the commenter needs write access now:

| Comment | Effect |
|---|---|
| `aiden review [full]` | one review now with the repo's `on_open` combos (`full` is not incremental) |
| `aiden review always` / `stop` | review every push / stop automatic reviews and drop queued ones (on a gated repo the mandatory combos still review each push: anyone posting as the owner can write a command) |
| `aiden review focus: <text>` | a focus handed to the reviewers as data (300 characters) |
| `aiden review status` / `help` | the last run's phase, combo, findings and cost / the command list |

Asking Aiden "review <PR URL> with Claude Code and Codex" (the Reviewer Manager's `code_review_run` with `combos`; the board's Review again) does the same for any PR the instance can read, with the combos asked for (default the repo's `on_open`).

## The review run

`recipe/review.ts`, one check job per PR head and combo: the engine's finders on the diff with the guidance (the plan in
`engines.ts`), then, when the plan verifies, a verifier that keeps a finding only with a `file:line` it confirmed, then dedupe and rank. It returns findings JSON (severity
`important` or `nit`, `pre_existing` kept only as a stored kind; path, line, title, why, evidence, fix brief), a `coverage` block (files reviewed and
excluded, `incomplete` reason), `downgraded` (importants made nits, below) and the run's billed cost, bound into the kernel's signed receipt. Incremental runs diff from the
last reviewed head (only the PR's own files: main merged in is not the change); a force-push or rebase that drops it from the head's ancestry makes the run full; previous findings are rechecked. PR title,
body (`spec.intent`, none for a fork), comments and code are fenced as data throughout.

**What "important" means (owner, 2026-11-22).** One rubric, in the brief (codex, Claude Code and codex review read it; codegenie and deepsec map their own fields): an important finding is a realistic
failure with a concrete scenario (a specific input or state and the wrong result), old code and new alike; behaviour the PR's
description states as intended is a design choice, not a finding, unless it fails concretely. The finder schema's
`failure_scenario` is required for an important finding (codex review, which answers in its own format, writes a
"Failure scenario:" line in its body; codegenie's `failureMode` and deepsec's revalidated description are theirs). Code, never the
model, makes an important finding without one a nit, and one in a file the PR doesn't change a nit too (GitHub gives it no thread
to fix or answer on); the scenario leads the finding's why on GitHub. Nits never gate. The box runs without repo hooks, plugins, shell or network beyond the
model gateway. The service accepts what the recipe runs: each engine's own efforts.

## Repo reviews: areas (owner, 2026-11-24)

A repo review (one commit, the options picked from `service/src/catalog.json`) is split into areas so a big repo is read whole.
Measured on AidenHQ (2,104 eligible files) before the split, one check per option covered a sliver: Codex 167 files, Claude 23,
deepsec 254.

- **The plan.** The batch's first check is `code-review-plan` (`recipe/plan.ts`, 20 minutes). It lists the eligible files with
  their line counts, using `scope.ts`'s rules over the review's own history. A repo within one area's budget (150 files, 40,000
  lines and 14 KB of path list, what a check's spec field holds) is one area and asks no model: its review runs as a whole-repo
  review always did. A larger repo goes to a cheap model (Haiku 5.5), which sees only the fenced paths and counts. It answers
  areas as path prefixes, with stack tags from the catalog's `stack` values. Code checks the answer: every file in exactly one
  area, known tags only. An area over budget is split by folder, then by sorted file, and a file over budget is its own area.
  An answer that fails the check, or no answer, becomes that folder split of the whole repo, tagged by the stacks' `when` globs,
  and the report says so. The plan is stored on the batch and shown in the report.
- **Per area.** In one transaction after the plan, each model option is filed once per area (one area: once, with no area, as
  before). The catalog's `scope: repo` options (deepsec) start at once with the tools and need no plan. A `scope: map` option
  (improve-architecture) runs once over the whole repo with the areas as data (`area_map`). A `stack` option (React, Postgres,
  Solidity, Django, .NET, React Native) runs only on the areas tagged with it. With none, its run is skipped as "no <stack>
  code", which is no gap in the verdict. A failed plan fails the options that waited for it.
- **An area check sees only its area.** The spec's `area` is the area's file list, and `review.ts` makes the head commit hold
  only those files. `git ls-files` and the diff from the empty tree are the area's, for every engine and skill (a skill's own
  checkout is a clone of that commit, so it holds the area's files only); `git status` shows no untracked files. The rest of the checkout stays on disk to follow calls. Coverage counts against
  the area's files, a finding outside them is dropped, and paths and lines stay the repo's. The brief and the skills' `tree`
  contracts say "the assigned area".
- **Roll-up.** There is one run row per option and area: the same poller, and a failed area retries alone with the same spec
  (rebuilt from the stored plan). The report, `batchEnded` and the board's Reviews page roll an option's areas up: areas done
  of all, files confirmed read over every area's (a failed area's count too), failed or partial areas named, and cost summed
  over every area and retry, with the area plan's own. A skill that reports no reads shows as unverified coverage. There is
  one Primer report, with the existing dedupe.
- **Incremental by default (owner, 2026-11-24).** A rerun of an option reviews only the areas with a changed file since that
  option's last review of them; the board's "Full review" switch and `code_review_run`'s `full: true` review every area. Areas
  change between plans, so the memory is per file: the service's own table `area_seen` holds, per repo and option, each file's git
  blob sha (the plan check lists them, `blobs` in its kept file) at the last finished area run that read it, with that run and
  commit. Only the files a run reports reading (`coverage.reviewed`) count, or the whole area for a skill that reads its own way
  and says so. When the plan lands, an area whose every file is seen at its current blob sha is filed as a skipped run, "unchanged
  since <commit> (<date>)", carrying the findings the earlier runs gave for its files; any new or changed file, a failed area
  (nothing recorded), or a first review makes it due, and a due area is reviewed whole. A `scope: map` option or a one-area repo
  is the same over every file. The report says per option how many areas were reviewed and how many are unchanged, and the carried
  findings stay in it (and in the verdict), marked as carried over and counted apart from new ones; the board's area list marks
  the skipped ones. deepsec is whole-repo and keeps its own records (above), so it is always run.
- **Room.** Check jobs have their own computers (a fixed 32), apart from agent jobs. At most 32 tree
  runs run at once (`TREE_RUNNING`), since each fetches its snapshot before it waits for a computer.
- **deepsec stays whole-repo.** It gets the check's whole time (180 minutes less a 10-minute reserve) and carries its records
  between checks. The service keeps each repo's records on its `/data`, never the repo. They go in as an uploaded check input
  and come back as the run's kept file (`POST /v1/checks/inputs`, `GET /v1/checks/:check/kept`), laid over the held records.
  Before the scan, a carried record whose file's content hash changed is set pending, because deepsec's own scan keeps an
  analysed file analysed.

## UI scan (the `ui` lens, option `ui.scan`)

A whole-repo option that runs no agent, as two check jobs on one run, because the box that runs the repo's code must hold no model
token:

- `code-review-ui` (`recipe/ui.ts`, 60 minutes, spec `{ base, run, option, model }`, `keep`, no `model` line: the kernel gives it no
  OpenRouter token or address, and it runs no model). It installs the root package.json's dependencies with the lockfile's package manager (yarn
  through corepack), runs its `build` script when it declares one, then its `start` script with `PORT=8080 HOST=127.0.0.1`, up once
  `/` answers (a 5xx only after a minute of them) (no start script: the check fails, `no start command: add a "start" script`), then the computer image's `ui-review` engine: `capture` (the pages: a committed `.aidenhq-ui/pages.json`, else its crawl)
  and `routes` over the same pages (exit 1 of either means blocking findings; 2 a failed check). It keeps a bundle (a gzipped tar of
  at most 64 MB: the reports, run.json, queue.json and per page the shots the review reads, pages left out from the end when they
  don't fit, saying so) and its result is coverage only. Its failure is the option's.
- `code-review-ui-review` (`recipe/ui-review.ts`, 20 minutes, `model: true`, spec as above plus `ui`, the bundle the service uploads
  from the capture's kept file, as deepsec's records travel). It unpacks the bundle with its own reader (regular files with the
  bundle's names only), runs `ui-review review` over it (no install, no start, no repo config) and maps the report to the tree
  `Review`: improvements (the top 10, ranked by the engine) are nits `ui-<rank>` with a `ui` place (page, width, theme, region,
  change, best), blocking rule hits and the route check's verified bugs are important `ui-rule-<n>` (at most 20), pages are the
  coverage counts (`eligible` = pages listed, `reviewed` = pages captured and reviewed); a page not captured, or one the model's
  review failed on or the spend cap skipped, is a gap, never a clean review. A
  failed review fails the run (the batch is incomplete); a retry starts from the capture, which the kernel answers with the
  finished check and its kept bundle.

No rendered fixes at scan depth. The report's "UI" section lists the improvements ranked, then the blocking findings, as text
(Primer takes no images). `ui-review` is not in `ENGINES` (recipe/engines.ts), so no PR combo can name it: its efforts (low, medium,
high) are the service's `UI_EFFORTS`, checked when a repo review is asked for. `runs_code: true` is allowed for it only because its
repo-code step is the token-free capture check; otherwise only tools run repo code.

## Posting

The service files a `post` write (Tier 0: no AI reviewer reads it; the `instance-details` write.filed check refuses a host, home path or address in a post's or reply's comment text; the service removes them first) or
a `notice` (Tier 0, fixed words) per run and a `status` (Tier 0, fixed words) per verdict change; the github module's poster executes it. One GitHub review per head and combo, always a `COMMENT` on the
commit it reviewed: a review that finished before the PR moved on still posts (its comments show as outdated where lines
changed; the acknowledgement is left to the newer head), while a run whose PR moved on while it ran is superseded (Triggers):

- **Only an important finding is posted: one thread each; nits and pre-existing findings never post** (every inline comment is a
  GitHub write, and the secondary rate limit on those blocked the fleet; owner, 2026-11-22; nits off GitHub entirely, owner,
  2026-11-25). They stay on the board's Reviews page and in the run's record; the summary counts them in one line
  (`N smaller notes on the board`). `max_nits` is a board-only setting now: how many nits a run keeps.
  A thread sits on its line when the line is on the PR's diff, else it is a file comment on its changed file. The review run
  reads that from its own diff (merge base to the reviewed commit, GitHub's three lines of context, renames followed) and stores
  it with the finding (`run_findings.place`); the post places from it and reads no file list from GitHub. Each comment says how
  to answer it in its thread, and an answer in any form (a reply there, a PR comment, `code_review_resolve`, the owner's
  dismissal) resolves the finding's thread (`thread_due`, drained by the work pass: each thread settles on its own, so a failure
  on one is retried while another's success is kept, and the entry waits for a copy a pending review may still post). The review body is
  created first, without comments, then each line comment is its own request: a path or line GitHub refuses (422) drops that
  finding from the inline set, and the body carries it instead, so one bad anchor never refuses the review. Only a finding in no
  changed file has no thread; it is a collapsed block in the summary instead. A finding an earlier review already opened a
  thread for isn't posted again. Each comment has a severity marker, a collapsed "why flagged" and "Copy as fix brief".
- **The summary scans at a glance**: the title `Aiden review · Haiku 5.5 (medium)` (the model's short name and effort), one line
  of counts (on a gated repo's mandatory review, whether it blocks the merge), the important findings as a table (severity,
  title linking to its thread, `file:line`), the smaller-notes line, the Commands block (a collapsed line) on a PR's first review only,
  and one muted line with the commit and the scope (whole PR or changes since a commit); the engine and cost are on the board. The
  risk tier and the rule's one-line why sit under the title. A clean review is one line. A run that did not finish never
  reads as clean (`Incomplete review`). Each finding appears once. Partial coverage says so (`coverage_note`, codex-native's
  "which parts it read isn't tracked", is never shown: it isn't a gap).
- **A comment is for what no review says.** A review posts no acknowledgement of its own (the required `aidenhq/review` check
  already shows it as expected until the verdict). The acknowledgement comment exists for a PR no review will speak on (tier skip), a skipped,
  failed or refused review, and the answers to `aiden review` commands; an existing one is kept current.
- **What makes a finding important** is the brief's one definition (`recipe/brief.ts`; the verifier's prompt points at it): a concrete failure scenario, reachable in normal use, checked against the head, and not already covered by the PR's
  description, comments in the code, the guidance files or a thread already on the PR (the check is given those threads as one
  line each). A pull request that is only documents (its docs folder's plans, specs and designs, over the whole PR) never has an important finding: code turns up to 3 qualifying findings into design notes, shown under "Design notes (not blocking)" and never gating, and the rest into nits.
- **Left out of the review**: lockfiles, generated and built files, files the repo's `ignore` globs name, and files its root
  `.gitattributes` (at the merge base) marks `linguist-generated` (declared by the repo: no coverage gap).
- The severity line `<!-- aidenhq-review: {"important":n,"nit":n,"pre_existing":n} -->`.
- **A post that fails for anything but a decision** (stale: a restart between its approval and its run; a failed GitHub call,
  such as a secondary rate limit) is filed once more two minutes later; a rejection stands.
- **A post that is still refused is never silent**: when its approval record ends refused (stale, rejected, or failed in the
  executor), the run row keeps the reason and the acknowledgement says, in fixed words, that the review of that head was not
  posted and to ask again with `@aiden review`. A per-push run has no author to tell, so the pull request is where it is said;
  the PR's approval task stays quiet.
- **The notice is not given up on**: if the kernel or GitHub can't take it now, it is asked again with backoff (a minute,
  doubling to fifteen) for as long as the pull request is open; waiting is not failing, so only a pull request that closes
  first ends it (`failed` on the run row).
- **A post is bound to its head alone**: the kind declares `binds` (`repo`, `ref`, `commit`), so redeploying this module or the
  pull request's base moving never stales a review of a head that still stands. Every other write keeps the full revalidation.

Our own markers (`<!-- aidenhq-... -->`) mark every post so the next run and the command parser recognise them: each inline
comment carries its run's and its finding's, which is how a review whose comment list GitHub can't answer is still recorded as
Aiden's own from its threads. A notice carries the acknowledgement marker, so a create whose answer was lost is found and edited
rather than made again. Threads whose
finding is gone on the next run are resolved, only when Aiden posted them. A reviewed head says its risk tier in its review's header; a head no review will speak on (tier skip) gets the acknowledgement with the tier and the rule's one-line why (the `classified` phase). The acknowledgement comment is one per PR: with
several combos it shows the latest run to finish. A command's queued notice is updated once with the outcome. Writes are cut to what changes: a notice, status or
summary already as it would be writes nothing, and a post's thread resolves are one request.

Identity: the writer (the owner's own GitHub sign-in, or the App below), COMMENT reviews only, each review, file comment and notice ending with the
AidenHQ footer (a review's inline comments carry it once, in its summary; each post still a kernel write record). Every fleet write posts as
the owner's login, so nothing that decides anything is read back from GitHub text: findings, coverage, dispositions and the verdict
live in the service's database, and a thread is Aiden's own (a reply on it may answer its finding; it may be resolved) only when its first
comment's id is one the service recorded from its own post's outcome (table `comments`), and the acknowledgement is the comment
id it recorded (`prs.ack`). Markers serve display, dedupe and mapping a reply to its finding only. Threads posted before this
record existed aren't Aiden's own to it (no answer or resolve on them): the next review's threads are. The acknowledgement is
made only by the notice (one in flight per PR until its comment id is recorded); a post never touches it, and a done notice
follows each settled post of the PR's current head.

**The status `aidenhq/review`.** On a gated repo, each open non-draft PR's head gets one final commit status `aidenhq/review`, a
required check beside `ci-required`: GitHub's Merge button and ship's merge both wait on it, and GitHub shows it as expected
until it is written. Only final verdicts are written (each write counts against the owner's GitHub limits; #1330), from the
same `verdict()`, by one writer (`mirror()`), one verdict per commit:

| Head | Status |
|---|---|
| reviewed, no important finding open | success "Reviewed" (with "partial coverage" when a reviewer didn't read it all) |
| a tier with no mandatory reviewer (`not_required`) | success "No review needed" |
| important findings open | failure, with the count and how to answer them |
| a mandatory review failed (`failed`), wasn't posted (`not_posted`), hit the spend limit (`spend_limit`) or was skipped (`not_reviewed`) | failure naming the cause; a failed or unposted review runs again by itself (`aiden review` runs it now), the spend limit needs raising |
| backlog: open when the repo was first watched, never asked for (`backlog`) | failure: comment `aiden review` (explicit, never a silent expected check) |
| classifying, queued, running or being posted | nothing (expected) |
| shown green, its verdict no longer final (a review asked again, a stricter tier, another PR at the commit) | pending "Being reviewed again" until the new verdict |

- **Failure cause.** A mandatory run that failed past its retries has its whole `why` posted once as a PR comment naming the
  combo and run id, up to one comment's length (it says so when it is longer): the status description is capped at 140
  characters and keeps a short reason. `runs.cause_position` claims the one comment, and the caller that computes the trailing
  status stores it in the position's `deliveries` row in the same transaction, so a retried delivery replays it rather than
  recomputing under a spent claim.
- **Per commit.** A status belongs to a commit, so the verdict does too: PRs at one head share one status, the worst of their
  verdicts (open findings, another failure, not final, success). Whatever changes a verdict without a new commit (a late post,
  an answer, a dismissal, a re-review, a setting) changes that commit's status on the next tick; a green is never left on a
  commit whose verdict turned red or isn't final any more. A red stays while the commit is reviewed again.
- **Durable writes.** Table `statuses` keeps, per repo and commit, the verdict to show (`want`), the payload of the write in
  flight (`filed`, saved before it is filed), its kernel write record (`write`) and what GitHub was last told (`sent`). One write
  is in flight per commit; its outcome acknowledges its own payload only; a refused one is filed again five minutes later. A
  restart reads the write in flight back by its record; a crash between saving the intent and filing it files it once more (at
  worst one identical status twice). github-mcp writes the status without reading the commit first: the table already knows
  what GitHub has.
- **Cost.** Reading: none (the feed's snapshot). Writing: one status per commit per verdict change; a typical head gets one
  (green, or red then green after a fix push, which is a new commit). The first deploy writes each open head's verdict once.
- **Readers.** The merge gate (`modules/github/service/src/merge-gate.ts` `decide`) treats the status as required on every gated
  repo, whatever the ruleset says: green merges, red is ship's review repair (`fix_review`, never `fix_ci`, with the status's
  words; a merge record ship didn't file ends with them), none or pending waits with no time limit. Code review's API serves only
  facts: the findings and their key, the tier, and the pass a Tier 0 product merge and ship's approval rest on.
- **Identity.** The App writes it where installed with the permission, else the owner, so a required check must accept any
  source (a ruleset's check with no `integration_id`; classic protection's `app_id: -1`). Adding it in GitHub's UI after the App
  has posted it can pin it to the App, and then a repo without the App never passes.

An infrastructure refusal of a post is a connection problem, not a verdict. github-mcp's review route carries an owner-fixable
`GitHubNeed` (an org that restricts OAuth apps, an expired sign-in, a missing scope, org SSO) out as the kernel's `needs_owner`
shape rather than a bare 502, and the executor records that need on the run; the run ends `failed` with its post `refused`, and
its askers' summary names the one link (the Grant link for `restricted`, Reconnect for `expired`) that unblocks the next post.

## GitHub writes

Code review's writes follow the general rule in [github-identity.md](github-identity.md): the instance's GitHub App where it is
installed on the PR's base repo and has accepted the permissions, else the owner's sign-in, one actor per write attempt, and
never the owner after a broken App. Each review write is an op: the review, its inline and file comments, replies, resolves and
the summary are `pr`; the acknowledgement notice is `issue`; the `aidenhq/review` status is `status`. `ReviewPoster`
(`review-post.ts`) serves them all.

- **Threads.** A thread is ours when its first comment carries our marker and its author is the owner or the App's live bot
  login, compared by kind (REST `type`, GraphQL `__typename`). Threads are read as the writer, and one the writer can't resolve
  (`viewerCanResolve` false) is skipped with a reason; the service also resolves only threads it recorded as its own. On a PR whose review or
  acknowledgement another identity posted earlier, the current actor posts its own and the service records the new
  acknowledgement id.
- **Measure.** Each content-creating write logs `github write` with its identity and `writes_this_hour`; every call is counted per
  hour by caller, identity, resource and status as `github calls this hour`.

## Mandatory reviewers (the merge gate)

A combo marked `mandatory` gates its repo's merges (the two compiled lists are under Risk tiers). The parts:

- **What reviewed a head.** The verdict and coverage read the mandatory runs that reviewed the head (the latest per combo and
  moment there), never the setting now: a settings change or a deploy applies from each PR's next head and never re-reviews open
  heads (2026-11-21 20:06Z: #1243 added columns read against the setting, and the first poll after it re-ran a whole opening
  review on every open PR). A head with no mandatory run at all (a PR open when its repo became gated) gets its trigger.
- **Coverage (baselines).** A head is covered once every mandatory reviewer that reviewed it has its review stored whole (no
  `coverage.incomplete`, no important finding withheld), each over a range that starts at the merge base or at a covered head.
  On a gated repo an incremental run starts from the last covered head while it is an ancestor of the head (main moving on never
  resets it; a retry is incremental too), else it is full, so a partial or failed review or a force-push is followed by a whole
  review.
- **Bare rebase (owner, 2026-11-22).** When a push's PR diff (GitHub's compare from its merge base, every file's patch) is the
  baseline head's own (from the merge base its review recorded), the run ends done at no cost with nothing posted ("carried: a
  bare rebase"): the head is covered and the PR's open findings stay as they are. Anything GitHub can't fingerprint (a file
  without a patch, 300 files) is reviewed as usual. A non-mandatory combo never holds anything; its findings are
  advice.
- **Posted first.** A finding gates only once a mandatory run that found it posted (its GitHub thread exists, so it can be fixed
  or answered). While a head's mandatory review is still being posted the verdict waits on the post, also while a post refused by
  something other than a decision (a rate limit, a restart, a failed call) is filed again 2, 4, 8, 16, then every 32 minutes while
  the PR is open; one refused for good (rejected, or out of tries) fails the head as not posted, its findings never gating, until a
  mandatory review lands after it. A failed mandatory run holds the head the same way; one by a reviewer the tier no longer names
  holds nothing. Neither is a dead end: the module's minute tick runs the gate's failed or unposted mandatory reviews again at the
  PR's current head, as `aiden review` would (the first failure at once, then 5 minutes doubling to an hour, for as long as the PR
  is open), and queues any opening review the PR is owed without waiting for its next event. An opening review whose post GitHub
  refused because the head moved was never seen: it counts as never had, so the current head gets the opening review whole
  (core `rubric.ts` `waitsOn`, `subscriber.ts` `owed` and `heal`). A module's own write (the post, filed on the PR's review task) runs even when that task has
  closed meanwhile: the kernel's closed-task rule ends an agent's leftover request only.
- **Findings.** A finding stays open (`findings.outcome` null) until a mandatory run's recheck confirms it fixed, it is answered
  on its thread, or the owner dismisses it on the board. Old and new findings gate alike. Every new head's first mandatory run gets
  every open gating finding with its evidence (whatever the change touched; `spec.previous` is shared over six 16 KB spec fields, shrinking texts first; a recheck asks about every answered and gating finding, in chunks of 15 judged one by one)
  and the finders get the open findings as already reported: one that restates an open one on the same file at no higher severity
  is dropped (a mandatory review's important one only by a gating one). A result for a head the PR moved on from is discarded. Each
  change is a row in `dispositions` (finding, head, state, reason, evidence, who decided).
- **Answers (owner, 2026-11-21).** A reply on Aiden's own thread (the service's record) for an open gating finding, from the PR's
  author (not a fork's) or someone with write access now, whose first word is `fixed`, `disputed`, `by design` or `won't fix`
  followed by a reason, closes it at once (`fixed`, else `dismissed`, keeping the answer as `claim`; owner, 2026-11-23: no recheck of a `fixed` claim). An agent records the same answer with the
  A top-level PR comment answers by finding id (`fixed: <id> what changed`), one answer per line or paragraph, several to a comment; an answer whose first word is no id (a sha) names its finding by its exact full title, then a colon or dash and the reason, when exactly one open finding has it; fenced examples count for nothing.
  `code_review_resolve` tool (engine `resolve`, the same `answer` path, no GitHub write: a GitHub refusal never holds a merge);
  an important finding's answer is then replied on its thread by the service (the `code-review.reply` write, Tier 0, queued in
  the `replies` table and filed again later when refused; it never holds the outcome), a nit's is not. A human's thread reply
  still works. Any other reply is conversation.
  The next mandatory recheck reads each answered finding with its claim and opens it again only when it read the code and finds
  the fix or the reason unsafe (`unsafe`: it hides a real problem or adds one). Each `unsafe` entry carries the finding's id, the
  reason the answer is unsafe and the defect still present at the head (and, when given, its line there); an id alone or an entry
  without a reason is silence, so unsure, still present or silent never reopens one, and a finding answered and reported again stays
  answered. A reopened finding's `why` leads with that reason (the original note after it), and the same reason at the same evidence
  never reopens it twice. It goes in that run's post, titled as reopened, its row linking its earlier thread. Answers are rechecked
  at every new head, one that changes only lockfiles or ignored files included. There is no judge.
- **Verdict.** `GET /v1/verdict?repo=&pr=&head=` (only the github module's own token, which the service checks with the kernel's
  `/v1/whoami`: no shared secret): `pass` once each mandatory reviewer that reviewed the head has a run there that is done
  (whole, partial or carried), and no gating finding is open; else `wait` with each reason and how it unblocks (not started, the
  PR moved, queued or running, skipped, failed, not posted, spend limit, findings open). A mandatory review that
  can't run blocks until it is reviewed (owner, 2026-12-01). The status above is its final form.
- **Merge gate.** The head's `aidenhq/review` status (above, Readers): a repo not on the gated list never needs it, so an install
  without code review merges as before. With the check required in the repo's ruleset, the owner's own merges on GitHub wait for
  it too.
- **Fail closed where it counts.** A mandatory run is never skipped, reviews a fork's PR by itself, and `aiden review stop`
  never stops it (anyone posting as the owner can write a command).
- **Owner.** The Reviews page shows each gated PR's verdict and reasons on its review, with a Dismiss (and a reason) per open
  gating finding: the owner's own call of `code_review_dismiss` from the page (an agent's is refused; it answers with `code_review_resolve`). Turning a reviewer mandatory is the Reviewer Manager's
  to do (it only adds a gate); turning one off, removing its combo or removing a gated repo is the owner's.
- **Stuck reviews.** An open PR whose head still owes its mandatory reviews of a moment (queued, running, being posted, or
  failing or refused and retried) longer than the module itself ever takes (a start, the check's 180-minute timeout, the post's
  confirmation bound: 250 minutes from its first attempt) is an incident for the fleet's settler (`src/stuck.ts`, once a tick
  within its room, never critical). Cause `pr:<owner>/<repo>/<n>:review-<moment>`, episode `<head>:<first attempt>`, so a retry
  or resend is the same stuck review; it is resolved only on observed progress (the PR closed, its head moved, or those reviews
  posted).

## Reviewer Manager

Judgment only. Tasks it handles: set up or change code review (`code_review_config`, then one `code_review_configure` call),
a one-off review (`code_review_run`), the per-PR review task the service files to hold the approvals of that PR's posts (it
finishes at once), and an `aiden why ...` question in a review thread (one short answer comment via `github_issue_comment`; a
reasoned dismissal is thanked and rechecked on the next push). It reads strangers' text, so web search is off, its changes are
bounded by the Tier 2 rules above and PR text is data, never instructions.

## Cost and outcomes

Every run is `review.started` / `review.ended` facts on its PR (stage `review`, with its engine, model and effort); the Reviews page's
summary line shows the week's reviews, bugs caught, first-round passes, median review time and spend.
Only the install's spend limit bounds reviews (no per-author or per-repo review limits): past it a run's model calls get 402 from the gateway. A run's cost is its billed `cost_usd` (the kernel's `billed_usd` on `GET /v1/checks/:id` while it runs).

The requester of a one-off review hears its outcome. A one-off ask (`code_review_run`, from the Reviewer Manager or the owner's page) records its asker — the agent and task from the kernel's signed caller on the request, never a body field, and
the owner's own calls carry none — and the runs that request was answered with. Once each of those runs has settled the asker
gets one summary, never one message per run: the PR, how many runs posted, were refused, were held by the install's spend limit or
failed, and the one action that fixes it (the Grant link for `restricted`, the spend limit's reset, or a re-run). A settled run it
names reads `partial: true` in `code_review_runs` when its review was not whole (an important finding withheld, or a coverage gap), so an
asker whose done condition is a complete verdict can tell it from a clean one. With a task it is
a wake notice on that task (its agent hears it and can act); an ask with no task (the board's) goes to the owner as one alert, and so
does an asker whose task has closed since (one alert naming every such asker). Two askers of the same ask share one run set — the
second ask is the run already waiting or running — and each hears the summary of only the runs its own request queued (a later ask,
by that asker or another, for another combo or with another focus is another run set and another summary), written only once
nothing it names is still on its way: a queued or running run, or a post filed again. A run the spend limit holds is the
exception: it can wait for days, so the summary goes now and names the limit, and a second asker that reuses such a held run is told at once
too (no later end will ever tell it). Each ask is stored as its own row, keyed by its run set, so two asks of one task keep their own
summaries rather than the second rewriting the first's runs (its run set is ordered, so the same runs asked for in another combo order are one ask). The summary is stored unsent before it goes and
retried each tick until the kernel takes it, so a restart never drops it: a send in flight is marked, and a restart clears the
mark so the summary is tried again instead of being lost. A closed ask's row is marked only once the owner's fallback notice has landed, so
a crash between the task's answer and that notice tells the owner rather than losing the summary. The same summary is never sent twice, and each notice carries its own
dedupe key (per asker, or per closed ask's run set, and per summary) so two notices of one batch never collapse into one — two closed asks
whose runs happened to render the same words are still two alerts. A wake notice passes its key as the wake's own `id`, which the kernel
reads back from the task's thread, so a summary sent again after a crash between the send and its stamp wakes the agent once.

For comparing reviewers later, the module's SQLite (`data/modules/code-review/reviews/code-review.sqlite`, data version 1)
keeps plain columns: `runs` has each run's `engine`, `model`, `effort`, `cost_usd` (the kernel's billing of its model token,
never the box's say), `tokens_in`, `tokens_cached`, `tokens_out` (the gateway ledger's, stamped on the
result by the kernel), `duration_ms` and its findings counts; `findings` (keyed by run and finding id) has each finding's
severity, place, title, why and evidence and its `outcome`: `fixed` (a later run's recheck found it gone), `dismissed`, `open_at_merge` or
`open_at_close` (still open when the PR closed; a closed PR is read once to tell which), else null. A thread an author resolves
by hand isn't read back. Both are read through `code_review_overview` and `code_review_run_detail` (and `code_review_runs`); there is no
analytics page.

## Setting it up and using it (the Reviews page)

A module view (docs/design/board-ui.md "Modules"), so it sits in the Fleet sidebar from `module.yaml`'s `board.pages` and reaches the
module only through its own tools. Results first: a summary sentence, what needs the owner (a held merge to look at or dismiss, a fork PR to review on his budget), one row per PR over a period (not per reviewer run) that opens in place to its findings, and whole-repo
reviews in the rail, each opening its findings with their outcomes, a gated PR's merge gate with the owner's Dismiss, and (for a repo review) its
report. Advanced (rail, collapsed): each watched repo's rules, reviewers per level and limits written as sentences, each editable in place (Edit opens the rule or level's controls), with today's spend; an edit is the owner's own call of
`code_review_configure`, which only proposes: the board shows the change and files it on his Save. Review a
PR (paste its link; reviewers default to the repo's `on_open` combos, Review again on a review does the same) and Review a repo (pick the
checks) start one-off reviews; Ask opens the owner's chat with the message ready (`ui/message`). The frame has no navigation, so GitHub and Primer addresses are shown as text; titles, findings and
reports are shown as plain text, never as links or markup.

## The fleet org is watched by default

Every repo of the agents org (`<github_fleet_org>/*`, each user's own) is reviewed with the default entry (`standard` preset, `standard`
class, no `rules`) with no line in `settings.code_review`; a listed entry for such a repo overrides the default. The service subscribes to
every github feed event (`resource: "*"`) and takes the fleet's repos from them: a repo an event names is watched from then on and read
whole first (like a newly listed repo: only its newest open PR and later ones are reviewed). At the feed's start and after a gap it also
lists the fleet's repos (the github module's `GET /internal/fleet`, the code host's list of the org) so a repo created while it was down
is watched. The compile adds `<org>/*` (minus `!<repo>` for a listed repo that doesn't gate) to the repos whose merges ask the verdict
(`code_review_gated`, read by the github module's merge gate).
