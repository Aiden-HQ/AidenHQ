# Changing settings from the board

The owner changes instance settings (a connection's URL, a kill switch, an agent's model, effort or heartbeat, and the other
typed changes below) from the board's Settings pages instead of editing `.env` or `instance.yaml` by hand. The change lands as
an instance-repo commit through a `kernel.apply` record. Saved in the owner's signed-in board session, his Save is his approval
(owner, 2026-11-20: "Owner saves skip AI review"), like tapping Approve on a card: the kernel checks that session and decides the
record as his account. An agent's settings change is the AI reviewer's (Tier 1), except what only the owner grants (below).

## Where a value lives

- **A fixed connection URL is a module setting** (`hubspot_mcp_url`, `atlassian_mcp_url`, `grafana_mcp_url` and the like; the owner's own address is a sign-in secret asked for on Connect: `glean_mcp_url`, `grafana_url`, `jira_url`, `lightdash_mcp_url`, `primer_mcp_url`), declared in each module's
  `module.yaml` and passed to compose as `${settings.<key>}`. They live in `instance.yaml` in the instance repo: in git,
  reviewable, reverted by a revert. Not a board-written file (nothing would apply it, and apply-config refuses a dirty checkout).
- A setting declares `type: url` (optionally `host: "*.glean.com"`): the board shows a URL input and both the board and the
  compiler check the value. None is `required`, so a module compiles before it is set up.
- Secrets never go here. A URL that carries a credential is refused; credentials belong in the vault, and connections sign in
  with OAuth.

## The URL check (`kernel/sdk/src/url-setting.ts`, one rule for the board and the compiler, in `@aidenhq/sdk`)

`https:` only; no user or password; no `$` (the value lands in compose); no whitespace or control characters; at most 500
characters; a public-looking host (a dotted name, not an IP literal or a local name), and the declared host pattern when there
is one; no fragment; no query parameter whose name looks like a credential (`token`, `key`, `secret`, `sig`, `password`,
`auth`, `code`, `session`, `credential`). Other query parameters stay allowed. The board's check is the owner's feedback; the
compiler's is the last gate.

## The number check (`kernel/sdk/src/number-setting.ts`, one rule for the board, the kernel and the compiler, in `@aidenhq/sdk`)

A number setting may declare `min` and `max` (inclusive), `exclusiveMin` (strictly above `min`: the spend limits, above 0) and
`whole` (no fraction: `computers_max`). The board's card checks a value before Save, the kernel's change check refuses it, and
compile refuses it as the last gate, all through this one function: a value the card lets through never fails the apply. A
number setting that declares none is any finite number (and, as before, not below 0).

## The path

1. The owner (a signed-in admin) presses Save or Change. `POST /api/settings/change` takes a typed change: `setting`
   (`{ key, value }`), `agent` (`model`, `reasoning_effort`, `heartbeat`, `max_parallel`), `module` (on or off),
   `routine`, `rules`, `handbook`, `unfork`, `pin`, `marketplace` or `grants`. (An agent's `connection_tools` is the one kind
   that is not the owner's Save: it is filed from `change_settings` and writes the kernel's listed-connection row, below.) The
   board checks it against the compiled config
   and module catalog (the setting exists, a value is one of its `values`, a URL passes the check, the agent exists, the
   heartbeat is one of the compiler's hours, and an Engineer or team member has no heartbeat of its own;
   `services/board/src/settings-change.ts`). On a team (docs/configuration.md, Teams) the kernel writes the same typed change
   where it lives: the team record's fields to `teams.<t>.defaults`, a member's to `teams.<t>.members.<key>`.
2. The board files it as the owner's own task (label `settings-change`, held by the owner, so no agent wakes; the board's
   columns leave it out, the Settings and Code review pages show it), keeps the typed change in its own store by task id (for
   the page) and hands it to the kernel: `POST /v1/settings/change` with the board's key, `{ task, changes, credential }`, where
   `credential` is the owner's sign-in it was made in: `{ board: <session token> }` of the signed-in request of a save, or
   `{ mcp: { token, resource } }` of the OAuth bearer of his MCP client. Nothing reads the change from the task's
   text. If the kernel refuses it, the board cancels the task with the reason.
3. The kernel (`kernel/src/settings-change.ts`) checks the task (the owner's, made and held by no agent, open) and each change
   again: known kinds only, no unknown fields, schema-checked values, what it names exists, no free-form YAML. It computes
   exactly the files each kind may write (`PATHS`: `instance.yaml` through the yaml Document API so comments stay; an agent's
   `AGENTS.md` for `rules` and `handbook`) from the instance repo's main. Turning off a module of the default bundle also lists
   it in `modules_removed` (an upgrade never adds it back); turning it on takes it off the list.
4. The instance repo's code host writes those files as one commit on main's head on `settings/<task>` (`kernel/src/apply.ts`
   `hostApply`: codehost-local for a `local/...` instance, the github module otherwise), only while main is still the commit
   the kernel read.
5. The kernel files that commit as a `kernel.apply` on the task (requester `SETTINGS`). With a `credential` (the board session a
   save was made in, or the OAuth bearer of the owner's MCP client that called `change_settings` with the resource it was
   minted for) the kernel checks it (`uiSession("board", token)` or `mcpGrant(token, resource)`: a ready admin; every admin is
   an owner; a credential that doesn't check out is refused) and the
   record is the owner's (computeTier `ownerSave`: Tier 2, no reviewer), decided at filing as `account:<id>` via `save`. The
   planner still reads it (`kernel/src/apply-tier.ts`), so its refusals hold and its merit tier stays on the record. An agent's own
   change (`asAgent`) carries none and is tiered on its merits like any instance change: Tier 1, the AI reviewer's, with the
   module authority diff on the card for a module turned on or off. What only the owner grants goes to his card after the
   reviewer (`owner-authority`, `apply-tier.ts`): a changed setting that declares `writers: [owner]` (autonomy, the spend
   limits, sign-in and exposure, `agent_signature`, `auto_update`, `backup_repository` in kernel/settings.json; a module may
   declare its own, as google_send_needs_owner and the GitHub trust scope, github_orgs and github_fleet_org, do), a grants override that gives an agent a tool it lacked, and a write
   check or the reviewer that stops running (both sides compiled, so a local module turned off counts). On approval the code host lands exactly that commit and the apply runs `ops/apply-config.sh`.
   The same unchanged change from an agent path is one card: the record carries the change's own content key (a sha256 over
   the planned files' sorted `path\0newText`), and a second call while that card is still open (`review`, `owner`, `approved`,
   `claimed`) returns it instead of writing a new branch and commit. A card whose base is no longer main cannot land, so it is
   closed and the change is filed on the main just read. The owner notice is keyed on task + kind + content, so a refile or a
   stale successor announces nothing again; once the attempt ends (a failed land, a decision) a fresh attempt does announce.
   The owner's veto binds on that content key, so a rejected change refiled on a new commit is his card again.
6. An owner-decided change's task closes with its apply's outcome notice (one delivery, `notices.ts` `close`: done when it
   landed, cancelled with the output when it failed), so it never waits on the owner. The Settings and Code review pages show
   progress from the apply record (filed, applying, applied or failed, with the output), then the connection's live status; for
   a sign-in connection, Connect becomes the next step. A failed one stays a failed record (Approvals, Fleet) and is listed in
   the evening approvals digest; a save that applied is not (it was the owner's own decision).

Code writes the commit, not a model: a model adds nothing to a typed edit and could drift from it, and the card shows the exact
diff before anything lands. The board's check is the owner's feedback; the kernel's is the gate; the compiler's the last.

## An agent's change to itself (`self_change`)

Every crew agent holds `self_change` (tasks module, tagged `read`: the `kernel.apply` it files is its only record). The tasks
service forwards it to `POST /v1/settings/agent` with the call's assertion; the kernel takes the job from its own token and the
agent's key and roles from the live grants row, and treats the call as a self change only when the signed tool is `self_change`
(any other tool reaching the route, such as code review's config tool, is the `setting` path above, by module and
`settings.<key>.writers`). The typed changes, each naming only the filer:

| Kind | Writes |
|---|---|
| `{ kind: rules, agent, text }` | a local agent's `modules/<m>/agents/<k>/AGENTS.md` (no frontmatter, at most 120,000 characters), else `agents/<k>.md` (at most 20,000 characters) |
| `{ kind: skill, name, text }` | `modules/library/skills/<name>/SKILL.md` (id `library.<name>`; any agent; the first one also writes `modules/library/module.yaml`; text at most 20,000 characters) |
| `{ kind: skills, agent, add?, remove? }` | `instance.yaml` `overrides.agents.<k>.skills { add, remove }` |
| `{ kind: routine_def, key, routine? , delete? }` | `modules/library/module.yaml` `routines["<k>-<key>"]`, `agent` set to the filer |
| `{ kind: profile, text }` | `owner/profile.md`, at most 20 KB; the live role `kernel.fleet-admin` only |

It is validated at the instance's main as the kernel fetched it (`base`), never on the live config: the config files at `base`
(`instance.yaml`, `apps.yaml`, `owner/`, `agents/`, `modules/`, regular files, at most 2 MB) go into a scratch folder and compile
there with the staged compiler's own inputs (`scripts/compiler/inputs.ts`); paths, local or not, routine ownership and product
routine keys come from that compile. The edits are written into the folder and it compiles again: a compile error (a skill's
frontmatter, a routine's fields, a schedule faster than hourly) is the refusal.
Refusals come before any branch: `<k> changes only itself` (a present `agent` naming another agent), ``rules: `agent` is your own key``
(or the same for `skills`) when `agent` is missing or empty, `text must be at most 20,000 characters, without control characters`
(a module agent's rules or a skill's text) or `text must be at most 120,000 characters, without control characters` (a local
agent's handbook and a `handbook`), `routine <key> belongs to <other>`, `routine key <key> is a product
routine`, `only kernel.fleet-admin (Aiden) changes the owner profile: ask Aiden`, `a handbook has no frontmatter`. The commit is
written on that same `base`, so a main that moved since is the code host's "main moved on … try again". The record is Tier 1:
the AI reviewer reads it, with the agents each changed skill steers (apply-tier.ts).

The skills every agent gets are `{ kind: all_skills, add?, remove? }` (the board's Settings → Skills, or the chief of staff's
`change_settings`): it edits `instance.yaml` `overrides.all.skills.add`, and its card lists each agent that newly enables a
skill (`agent <k> enables skill <id>`, from the planner's two compiles).

## The chief of staff's change (`change_settings`)

The agent holding `kernel.fleet-admin` (Aiden) holds `change_settings` (tasks module, `named`, granted by chief-of-staff's
module.yaml): every kind the owner's Save takes (`setting`, `agent`, `module`, `routine`, `rules` for any agent, `handbook`,
`unfork`, `pin`, `marketplace`, `grants`, `all_skills`), and `connection_tools` (below), forwarded like `self_change` to
`POST /v1/settings/agent`. The kernel
refuses it from any other agent, from an untrusted agent and from a run fired by events, then takes the owner's own path
(`write()`: `checkTyped` against the live compiled config, `planFiles`, the code host's commit) on Aiden's own task with Aiden
as requester, never the owner's account, so the planner tiers it like any agent's change. A `setting` whose module names other
writer roles (`code_review`, ship's and Aria's settings) is refused: it changes through that module's own tool, which keeps the
module's own rules (ship refuses a loosening). Not open to it: a Library install and a module share (digest-bound saves of a
plan the owner saw); it turns a module on with `module`. A setting's module `validate:` hook is asked as on the board's save
(its errors are the refusal); the board's form checks (an engine's efforts, heartbeat hours) are the owner's feedback, and for
Aiden's change the planner's head compile is the check.

### Switching a listed connection's tools (`connection_tools`)

A listed connection (a form connection, `kernel/src/listed-connections.ts`) keeps its tools' on/off state in the kernel's
`listed_connections` row (`def.tools[].on`), not in `instance.yaml`; the owner switches them in Settings → Connections. An
agent may switch them too, through one typed change: `{ kind: "connection_tools", name, tools_on?, tools_off?, all_read?, base? }`.
`name` is a listed connection (a compiled module's connection is refused: its tools are the module's), `tools_on`/`tools_off`
name tools, and `all_read: true` means every read-class tool the connection discovered (leave `tools_on` out). The kernel flips
the row's `def.tools[].on` flags (adding a discovered tool the row doesn't hold yet with the class its annotations propose, never
assuming read) and keeps `def.seen` intact, so a later Refresh still catches a changed schema. It writes no `instance.yaml`
and no commit: the record is the kernel kind `connection.tools` on the filing agent's task.

What it refuses: a name that isn't a listed connection, a tool absent from the connection's discovered schema
(`connection_schemas`/`seen`), a tool that is already on (or off), and a change that flips nothing. `base` is the row's
revision the agent read its tools at (or the revision now when left out): a save (the owner's, or a sign-in) since then bumps
the revision, and the record refuses at execution instead of overwriting it. `switchCard` names each tool, its class and whether
it goes on or off, so the card is the audit. A sign-in again (Reconnect, or a disconnect) clears the connection's discovered
schema, so a switch must re-Test the new account before it may name a tool; a tool whose vendor annotations move (read → write
with the same input schema) is re-discovered and re-tested, and each tool being switched on is re-checked at its reviewed class
at execution (a Refresh of an already-off tool does not bump the revision, so only that re-check catches it). An agent reads a
listed connection's tools, disabled ones included, and its revision from `fleet_catalog` (`mcp_servers`, from the board's
`/internal/board-connections`), so it can name a disabled tool and file `base` against the row.

Tiering follows the tool's class, as the owner decided: read-class tools are the usual settings review (Tier 1, the AI
reviewer); write and destructive tools take the tier their call has on that connection. A listed connection is
connector-served, and every call on a connector-served connection is Tier 1, so a write or destructive switch is Tier 1 too
(rule `connection-write`/`connection-destructive`): no switch is owner-only. The owner's Connections dialog is the other path
and is unchanged; it does not take `connection_tools`.

## Routing tuning

The learning loop (`kernel/src/routing-tune.ts`): the same writer has one agent-filed variant, `routing.tune`, for the Fleet
Steward (role `kernel.routing-tuner`; the fleet-steward module requests the kernel role `kernel.routing`). Its routine
`routing-review` runs daily at 00:15 UTC with `autonomy: full`, using four tools on its own connection, which the module
forwards to `POST /v1/routing/<op>` with the Steward job's caller assertion; the kernel reads the job from its own token,
never from the request.

- **Evidence** (`routing_evidence`): the previous owner's day's decisions from `team_routes`, each with outcomes the kernel
  recorded: task status and completion time, reopen wakes. Never task text.
- **Replay** (`routing_replay`): code re-runs each decision's candidate snapshot (`team_routes.snapshot`) with the proposed
  weights or repos.
- **Scope**: members' `repos` and `teams.<t>.routing.weights` on existing teams and members, within the one team schema
  (weights 0 to 10, load at least 1). One gate, `routingDiff` in `apply-tier.ts`, proves a diff is only that: the writer
  refuses anything else, and the apply planner proposes Tier 1 `routing-only` for a commit this loop wrote (and refuses one
  that moves more), only while its experiment is live and only as filed by the experiment's agent on its own task. Any other
  `teams` change keeps its own rules (the panel's).
- **Filing** (`routing_tune`): `{ base_sha, team, weights?, repos?, decisions, hypothesis, revert }`. The kernel writes the
  commit with the code host and files one `kernel.apply` with the Steward as requester (no owner identity, no updater
  exemption). `computeTier` alone sets the tier: under autonomy `full` the AI reviewer approves it; with autonomy off or
  `tier0` or an owner veto, the owner decides as for any Tier 1 write. The card leads with the
  kernel's notes (the leaves, the replay, the revert criterion, the Steward's hypothesis, fenced as data).
- **Limits** (kernel.db `routing_experiments`, held by unique indexes): one open experiment per instance, one proposal per UTC
  day. An apply that failed, went stale or was cancelled without its commit landing on the instance's main (its experiment
  is `not_applied`) does not hold the day, so the same change can be filed again on the current main with a fresh approval.
  Landing is read from main itself (`git merge-base --is-ancestor`), never from the apply's recorded answer: a land whose
  answer was lost is still on main. A rejection holds it; so does `unknown` (`apply.ts`: the unit could not be read), a
  failure after the commit landed (a later apply can still deploy it), and any case where main can't be read (fails closed).
  An experiment an older version folded into `rejected` without a rejection is reclassified from its apply when the kernel
  starts reading the loop. No minimum sample or wait before the next change (owner, 2026-11-19: active discovery). After the
  review or the owner turns a team's proposal down, that team gets no other for 3 days, whatever its values, and the same
  change can't be filed again unchanged.
- **Revert** (`routing_judge`): the criterion is a finite schema (`metric`: `reopen_rate`, `cycle_hours` or `blocked_rate`;
  `min_sample` 1 to 200; `threshold`; `deadline_days` 1 to 30). Past the threshold the kernel files a rollback of only the
  experiment's own leaves still at the values it applied, through the same reviewed apply, so a later owner change stays. A
  rollback that can't be filed any more (the team gone, or nothing left to revert) closes the experiment as superseded. At the
  deadline it is kept, or closed as inconclusive when the sample is too small.

## Known limits

- **A changed URL keeps the old sign-in.** The proxies keep one token per connection; the declared host patterns (for example
  `*.glean.com`, `*.grafana.net`) bound that to the same vendor; a setting with no pattern has no such bound.
- **A value the compile accepts but the service can't use** (an unreachable URL) lands and fails at run time: the planner
  compiles the commit's head before it is filed, so a value compile refuses never lands.
- DNS rebinding to private addresses is not checked (the URL is the owner's own input, approved on a card).
