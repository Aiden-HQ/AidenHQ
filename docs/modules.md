# Modules: the kernel contract

A module author builds against the kernel's routes, not Paperclip's. This page covers the task routes a module
service calls and the rules the kernel applies to each; the wider `module.yaml` surface is in
[configuration.md](configuration.md#modules), and the kernel's own routes are listed in `kernel/src/backplane.ts`.

Every call carries the module's own token. A route that names a role is refused with 403 unless the module's
`module.yaml` `roles.requests` lists it; the compiler writes that list into the grants table. The kernel's roles are the
closed map `KERNEL_ROLES` (`kernel/src/kinds.ts`): each is held by a module's token (`holder: module`, e.g. `kernel.tasks`)
or by the module's agents that list it under `roles:` (`holder: agent`, e.g. `kernel.fleet-admin`); a `product` one only the
pinned product's modules may request ([configuration.md](configuration.md#control-plane-capabilities)). A task's `role:`
target names an agent-held role, such as `kernel.platform-engineer`.

### A refusal's shape

A refused call answers a 4xx (or a 5xx for an upstream failure) with one error body, and the client
the kernel is called through (`kernel/sdk/src/kernel-client.ts`, copied into every module that calls it) throws it
as a `KernelError`:

```json
{ "error": { "code": 403, "type": "no-grants", "message": "agent <id> has no grants" } }
```

`status` is the HTTP status; `body.type` names the refusal (`no-grants`, `not-your-agent`, `bad-profile`,
`task-not-assigned`, `provenance-unsettled`, `task-closed`, `job-running`, `wake-not-claimed`, …) and `body.message`
is the kernel's own words, so a module can say on a task what it was refused and by which rule without re-parsing the
message. `body` is absent when the answer carried none. Retry a refusal the kernel can clear on a recompile or a
re-queue (`no-grants`, `not-your-agent`, `bad-profile`, `task-not-assigned`, `provenance-unsettled`) a bounded number
of times; a refusal that never changes is final. A refusal that shows the wake stale (`task-not-assigned`, a missing task, `task-closed`) drops it with a log line and no notice: a closed task takes no work by design, so a refusal for it is bookkeeping. Never retry a 429 as a refusal: that is "busy", and
the work stays where it is until it comes back.

## What a connection answers: a need, or a signed-in success

A connection's MCP server answers a tool call it cannot serve, where only the owner can fix why, with `needsOwner(need)`
(`kernel/sdk/src/vendor/needs.ts`, imported from `@aidenhq/sdk` by every connection). The proxy records the connection as down, tells the
owner, and wakes the waiting task when it clears; the agent reads the kernel's own words, never the need's.

```ts
type Need = { cause: "not_connected" | "expired" | "scope" | "sso" | "restricted"; detail: string; scope?: string; org?: string; url?: string; account?: string };
```

`account`: the account of a multi-account connection a need is about (an `expired` sign-in, say). The down state is keyed
by it, so a healthy account's success never clears another's need and only that account's tasks wake. Omit it and the
need is about the whole connection, as github, jira and slack's are.

A successful answer a connection's sign-in served is marked `signedIn(result, account?)`: it is the only answer that
clears a full need (`not_connected`, `expired`), and with `account` it clears that account alone. Mark only the account
that actually served the call: an answer from one account proves nothing about another whose sign-in failed.

## The tool list a caller sees

`tools/list` is the connection's list, filtered to the caller's granted and manifest-tagged tools. A granted tool the
manifest tags but the module's `tools/list` omits (its sign-in doesn't offer it: a write scope the owner didn't grant, say)
is still listed, with the kernel's own description saying it is not available from this connection and that reconnecting
on the board (Settings, Connections) with the access it needs brings it back; a call to it answers that same note as an
error and never reaches the module. A tool the manifest doesn't tag is never listed or callable. A new sign-in, or a
disconnect, drops the list kept for the old one (`kernel/src/proxy.ts` `signedIn`), so the next session sees the new
sign-in's tools at once instead of after the cache's lifetime.

## `POST /v1/codehost/<op>` — a module's typed code host operations

Grant: the module's `module.yaml` `codehost:` block, per op. The kernel checks the grant and every field's shape, then
calls the code host module, which holds the GitHub sign-in: no op returns a token.

```yaml
codehost:
  read: { repos: [ "@product" ] }                     # a PR, or a repo's open PRs
```

## `POST /v1/tasks` — file a task

Grant: `kernel.tasks`.

```json
{ "title": "...", "description": "...", "role": "kernel.platform-engineer", "source": "dependabot:acme/app/7", "parent": "<task id>" }
```

Send `role` (an agent holding it is assigned) or `agent` (an agent by Paperclip id), never both. The kernel appends
`<!-- source:<source> -->` and `<!-- aidenhq-module:<module> -->` to the description itself; text in the request never
adds a marker. Filing the same `source` twice answers the first task with `deduplicated: true`, so a restarted service
adopts its own task instead of opening a second one. `"untrusted": true` marks a task whose jobs run outside code (ship's
task for a fork's PR): its jobs get no GitHub token for `git` or `gh` (`kernel/src/jobtools.ts` `gitToken`).

## `GET /v1/tasks?source=<family>` — list a module's own tasks

Grant: `kernel.tasks` (the same role as filing; no extra role is needed).

```http
GET /v1/tasks?source=<module>:
```

**Accepts** a module token and a `source` that starts with the caller's own module name (`<module>:…`, for example the
design module's `design:pass:`), or, for `github` alone (the module that owns the release train, its code host part),
`release:instance:`. Only open tasks are returned. A `<module>:` row is the one the kernel's filing record says this module
filed under that family; a release row is one whose description carries `<!-- source:release:instance:<40-hex sha> -->`. The
answer is `{ tasks: [{ id, identifier, status, createdAt, source }] }`.

**Refuses** with 400 any other `source:` family and any other caller. A row that merely mentions the family in prose is never
returned: the kernel checks each row again rather than trusting the control plane's text search. A row that carries another
module's `<!-- aidenhq-module:… -->` marker is not the caller's either, so it is never returned (see the close rule below).
No route lists another module's family.

## `POST /v1/tasks/:task/close` — close a task the module filed

Grant: `kernel.tasks`.

```json
{ "status": "cancelled", "body": "**Not landed:** it was approved but failed: <reason>." }
```

`status` is `done` only when the write did what the task exists for, and `cancelled` for every other ending. The
release train's bump closes `done` only when its apply card ended `done`, and `cancelled` when its card ended failed,
unknown, rejected, cancelled or stale — or when filing the apply was refused for good.

The rule, for every module: the task's description carries this module's `<!-- aidenhq-module:<module> -->` marker
and **no other** module's marker, and the task has no `createdByAgentId`. Every other task is refused with 403,
whatever its source and whatever card it holds.

A task with a second module's marker is refused even when it also carries this module's: neither module may close it
as its own, so a task that more than one module has touched is settled by a person. There is no release-specific
widening — a task without a module marker is refused, and a task with no `kernel.apply` record is admitted only by the
marker rule above.

## `POST /v1/tasks/:task/comment` — add a line to a task the module filed

Grant: `kernel.tasks`.

```json
{ "body": "**ACME-1 is still blocked.** Its latest reason: ..." }
```

The same ownership rule as closing it: the description carries this module's `<!-- aidenhq-module:<module> -->` marker and no
other module's, and no agent made the task. Every other task is refused with 403, an unknown one with 404, an empty `body` with 400.

The line is posted as the card's own agent through the kernel's post path, so it carries the kernel's own tag
(`<!-- aidenhq:job=<task> kind=comment -->`): it wakes nobody and is never read as the owner's words, and the control plane's
reopen never runs, so a card its delegator has closed stays closed. A closed or cancelled task takes no comment and answers
`{ "comment": "", "already": true }`; one with no agent assignee is refused with 409.

Use it to keep a card the module already opened current — a module that dedupes its escalations by episode posts the newest
reason here instead of filing a second card.

## `POST /v1/wakes/claim` — the rows to run, and what the pass left

Grant: `kernel.jobs`.

```json
{ "wakes": [ { "key": "comment:c1", "task": "…", "agent": "…", "cause": "comment" } ],
  "left": [ { "key": "comment:c2", "task": "…", "agent": "…", "cause": "comment", "reason": "task-started" } ] }
```

`wakes` is what this dispatch pass claimed (held for its lease). `left` lists the startable rows it did not take and why:
`task-started` (another starter holds the task, so the row waits for the job that starter brings), `undispatched` (the
module runs no agent of that name), or `batch-full` (the row was within the pass's `limit`, which was already reached — it
is runnable work the next pass takes, not a blocked wake). `/v1/work`'s `waiting` counts its set by this same rule, so a
row a pass cannot take is never shown as waiting work.

## `GET /v1/wakes/pending?task=<task>` — is a wake still waiting for a task?

Grant: `kernel.jobs`.

```http
GET /v1/wakes/pending?task=<task id>
```

Answers `{ "pending": true | false }`: whether the kernel still holds a wake for the task that has not started a job —
an open row (due now or scheduled for later), or one a dispatcher has claimed whose job has not started. A task with a
live job is not pending: read `GET /v1/jobs?task=<task>` for that. The two together say whether a task is in flight.

Only a wake for an agent this module dispatches counts; a task the module does not dispatch answers `false`. The task is
read by id and must match `[\w.:-]{1,100}`; anything else is refused with 400. The answer is a read only: nothing is
claimed or changed.

Dispatch uses it before folding a routine run into an earlier open run of the same routine (`routines.ts`): an earlier
run whose job ended and left no wake is idle, not in flight, so a new run proceeds instead of being cancelled into it.

## `PUT /v1/builds/context?app=<app>&service=<compose service>` — build an app's service image (hosted)

Grant: `kernel.app-build`. Only on a hosted instance (Cloud Build); a self-hosted kernel answers 404, and the module asks
`POST /v1/builds/app` for a commit's context instead.

```http
PUT /v1/builds/context?app=blog&service=web
content-type: application/gzip

<a gzip tar of the build context>
```

The context is unpacked (at most 512 MiB; a link that leaves the folder is refused with 400) and must have a `Dockerfile`
whose images are all stages or pinned by digest. It is built by Cloud Build, named `app-<app>-<service>` as
`POST /v1/builds/app` names it, and cached by its content: the same bytes answer from the record. Answers
`{ "image": "<repo>/<instance>/<service>@sha256:…" }`. 400: not a usable archive or name; 413: unpacks past the limit;
422: the context's own failure (an unpinned image, a failed build), the message says which; 502: Cloud Build or the bucket
failed, so try again.

## `/v1/app-principal` — apps' own credentials (apps-platform)

Grant: `kernel.app-principal`. `POST /v1/app-principal/issue {app}` mints a new credential for an app whose registry entry
declares `calls:` and answers `{ token, task }` (its app task); the app's previous credential stops working at once.
`POST /v1/app-principal/revoke {app}` drops it. `GET /v1/app-principal` answers `{ apps: { <name>: { task, owner } } }`: each
app's task and owning agent. 404 for an app the grants table doesn't list with `calls:`. The token is a caller only on the
kernel's apps listener, never on the backplane: see `modules/apps-platform/README.md` "Apps call connections".

## `GET /api/v1/provider` — the model provider (the gateway)

Any model credential (a module's system token, a job's token). Answers `{provider, billing, roles, embeddings, state}`:
the active provider and whether it bills per call (`metered`) or to the owner's plan (`plan`), what each role
(`default`, `checker`, `advisor`, `chat`) resolves to (`{model, effort?}`), whether an embedding model is reachable, and
`ready`, `quota` (a plan limit paused model calls) or `auth` (the sign-in expired or was revoked). A model call may name
`role:<role>` as its model. A paused provider's calls answer 429 `quota` or 403 `auth` at once; a route the provider
doesn't serve answers 400 `unsupported`. A pause is fenced by the login that set it (the provider's `credential()`): one a
superseded sign-in left is ignored (a reconnect runs again), and a late unpause from that sign-in can't clear the current one's
(pass "the pause it saw" to `unpause` so an answer about a replaced pause clears nothing). A pause replacing a superseded login's
keeps the earlier start, so work cut off under the replaced pause still wakes when it clears.
`embeddings` false means the active provider serves none and no other ready one does, so task search is keyword-only.

## Job views: a refused write and its rule code

Grant: `kernel.jobs`, for `GET /v1/jobs?open=1` and `GET /v1/jobs?task=<task>`.

A job the kernel admits carries `refused` when its last write was refused at plan time and nothing later went through: the
words the refusal gave (`<kind>: <reason>`). A refusal whose kind names a rule also carries `refusedCode`, that rule's stable
identifier, so a dispatcher matches the code and never the message's prose. A write that goes
through clears all of them. `executor@1` sends the code beside its words in the plan's 422
(`{ "error": "...", "code": "..." }`); a module whose plan throws an error carrying `code` needs no more than that, and a
refusal with no code answers without one.

A coded refusal also carries `refusedKind` and `refusedSource`: the kind the caller asked for, and the module whose kind the
kernel routed (the `module` of the kind's entry in the registry). Neither is anything the executor says — the code is the
executor's, so the kernel records the kind and module it routed itself. All three together name a rule: a dispatcher that acts
terminally on a code without checking them would let any executor block a task by returning someone else's code, and the
module alone is too broad, since another kind in the same module could return the same code.

## `POST /v1/state/<name>` — save the module's own runtime state

Grant: the module declares `secrets: { state: true }`. The caller is the module's connection service, known by its service key
(`MCP_SERVICE_TOKEN_FILE`); the target is that module's own secret store, never the request.

```http
POST /v1/state/token.json
content-type: text/plain

{"access_token": "…", "refresh_token": "…"}
```

The body is the file's text (64 KiB at most), the name one path segment (`[\w.-]{1,100}`: a name with `/` is 400). It answers
`{ "version": "…" }` only after the write is persisted, so a caller keeps nothing in memory that a restart would lose; a failed
write is 503. A module without `secrets.state` is refused with 403. A token pair, a registered client or any other sign-in state
that must survive a restart goes through this route (`saveState` in `@aidenhq/sdk/state-secrets`; the SDK's `oauth()` does it for
its token and client files when the service has a key). Reads stay local: the module keeps reading `/state/<name>`. Self-hosted, the
kernel writes the module's vault folder (the same files `/state` mounts); a hosted runtime supplies its own secret store
(`SecretStore` in `kernel/src/module-secrets.ts`).
