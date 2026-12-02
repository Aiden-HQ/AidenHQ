# Add a connection from a form: any MCP server or plain HTTP API (#2492)

Status: approved by the owner, 2026-12-03 (build it all, Glean and Lightdash included; a Reconnect after the move is acceptable).

## Why

A user who wants to connect a system AidenHQ doesn't ship a module for has to hand-write an `upstream:` block in a
module's `module.yaml` (remote MCP) and wait for an apply, and a plain HTTP API with no MCP server can't be connected at
all. Most companies have many of both. Anyone, developer or not, should connect one from a form or one chat request and
have their agents use it on their next run.

Today each remote MCP server is a whole module with its own container (`scripts/compiler/upstream.ts`), hand-written
read/write tags, and compile-time grants; a vendor's new tool is invisible until someone tags it. The owner asked
whether a full module per MCP server is needed at all. It isn't.

## Goals

- One form (Settings, Connections, **Add connection**) and the same flow by chat adds a remote MCP server or a plain HTTP
  API. No YAML, no apply.
- Agents get the new tools as ordinary tools at their next job.
- Every user benefits: works on any install and exposure mode, with no GitHub or extra service dependency.
- One way: the shipped remote-MCP modules (Glean, Lightdash) run on the same path; the per-module container path is
  deleted.

Non-goals: generating tools from OpenAPI; tools changing mid-job; pinned tools; a tool-search meta-tool; team-install
questions (who may add connections, personal vs company: parked with the team version).

Anti-goals: connections that bloat every agent's context; a write reaching a vendor without the normal gate; a second
path beside the old one.

## Owner decisions (2026-12-03)

1. One generic connections path instead of a module per MCP server; added live from a form or chat, no apply.
2. Agents get a connection's tools as **native tools at their next job** (not search-and-call tools). Search for very
   large catalogs only if measured to be needed later.
3. Default access for a new connection: **Aiden gets its read tools; the Researcher gets reads plus reviewed writes**.
   Other agents get it only when picked in the form or added later. (Grants are narrow on purpose today: more tools cost
   context and hurt tool choice on DeepSeek Flash.)
4. Plain HTTP APIs: **GET is a read, every other method a reviewed write**, with a per-API switch "review every call"
   for APIs whose GETs change things.

## Approaches considered

- **A, generic and live, native tools at next job (picked).** One connector service; connections in kernel state;
  each job's frozen tool list already reads fresh grants and connections at admission (`kernel/src/admission.ts`
  `freeze`, `kernel/src/boxes.ts` `jobServers`), so a new connection reaches the next job with no new runtime mechanism.
- A with search-and-call meta-tools (Nango-style `connection_search`/`connection_call`): scales to huge catalogs, but
  adds a step to every use, is less reliable on a cheap model, and needs new gate code for a tool whose class depends on
  its arguments. Rejected for v1.
- B, the form writes a local module per server: least new code, but a container and an apply per server and hand
  re-tagging when the vendor adds tools. Rejected: it's the "module per MCP" the owner questioned.
- C, one module compiled from a list: one process, but still an apply per change and a frozen tool list.

Research: Nango (ELv2: ideas only, no code), Claude.ai and ChatGPT custom connectors, MetaMCP, MCP annotations guidance.
A Codex design consult (Sol, high) recommended A with native tools and shaped the gate and migration notes below.

## Design

### 1. The connection list

Connections live in kernel state (SQLite), one row per connection: name (the `/c/<name>/mcp` route, same naming rule as
today), kind (`mcp` or `http`), endpoint, auth mode, the confirmed tool list with each tool's class
(`read | write | destructive`), the guide text, the grants, and a revision. Credentials live in the vault, written in
place by the kernel as board-pasted secrets are today.

Every add or change is recorded as an approval record of the owner's own action (who, what changed: endpoint, tools,
classes, grants), which is the history; restoring an earlier revision is another such change. Kernel state is covered by
the existing backups. Agent definitions and shipped connection definitions stay in git.

### 2. Adding one

**Form** (Settings, Connections, Add connection), one screen:
1. What it is: name, and either an MCP URL (https) or an API base URL.
2. Sign-in: OAuth (dynamic client registration where the vendor offers it; otherwise "bring your own client" fields), a
   bearer token or API key (header name and value), or none.
3. **Test.** MCP: connect and list tools. HTTP: call a test path the owner gives (should fail without the key).
4. Tools (MCP): the listed tools, each with a proposed class (MCP `readOnlyHint`/`destructiveHint` and the existing
   delete/trash/remove/purge name rule as suggestions; a tool with no hint is a write). The owner can switch a tool off or
   change its class. Over about 20 tools, the form says so and suggests switching off the ones not needed.
5. HTTP: paste the API's docs (text or markdown) and a one-line "what it's for"; the "review every call" switch.
6. Who uses it: Aiden (reads) and the Researcher (reads and reviewed writes) are ticked; any other agent can be ticked,
   with read or read and reviewed writes. Destructive tools reach only an agent the owner grants them to by name.
7. Save: one primary action.

**Chat:** the owner asks Aiden to connect something ("connect our Notion MCP at <url>", or pastes API docs). Aiden
fills what it can and replies with the form's link prefilled; the owner enters any secret and saves there. Secrets never
pass through chat.

### 3. Running it

One shared connector service (the `services/remote-mcp` image, grown to serve many connections) serves every MCP and
HTTP connection at its route, reading the connection list from the kernel. It replaces the per-upstream container.

- **MCP:** a pass-through proxy per connection, as today's `createVendorProxy`, with deny/switch-off applied.
- **HTTP:** one native tool per API, `<name>.request(method, path, query, body)`. Bound to the configured origin and
  base path; the credential is injected server-side; redirects off; no caller-supplied auth headers; responses and the
  pasted docs are fenced as untrusted data. The docs become the connection's guide. Owner-configured internal origins
  are allowed (outbound is free); the platform's own control-plane addresses are not reachable through it.
- Tool schemas are cached at confirm time; job start never waits on a vendor.

### 4. Agents get the tools

At job admission the kernel's frozen tools come from the agent's compiled grants plus its grants on listed connections;
routes come from compiled connections plus listed ones. Nothing else in the job path changes (`services/computer`
untouched). A connection added mid-job appears at the agent's next job. Removing a connection or a grant is checked live
for running jobs and pending writes, not only at the next job.

A vendor tool that appears later, or whose schema changed materially, stays off until the owner confirms it on the
connection's page (the page shows "N new tools").

### 5. Writes

A write or destructive tool call on a listed connection files a write record through the existing proxy path
(`kernel/src/proxy.ts` grant check, `kernel/src/writes.ts` filing), like any connection's. Floor: AI review (Tier 1),
including in session jobs; when the review can't finish, it goes to the owner rather than failing open. The record binds
the connection's endpoint, credential and tool revision; a change to any of them before the record runs refuses it.
An ambiguous vendor timeout on a write is reported as "outcome unknown", never retried blindly.

HTTP: `GET` is a read unless the connection's "review every call" switch is on; every other method is a write.

### 6. Migration (one way)

The only official `upstream:` modules are Glean and Lightdash. Their curated definitions (URL rule, tool classes, lead
lines, Glean's read jobcap and loopback callback, Lightdash's registration flow) become shipped connection definitions
served by the same connector service; their existing grants in other modules' `module.yaml` keep working, by the same
connection names. A local module with `upstream:` is converted once into a listed connection. OAuth tokens carry over
where the binding matches; otherwise the connection shows Reconnect. The per-upstream service generation in
`scripts/compiler/upstream.ts` is deleted at cutover; its authority checks move to the change record in section 1.

`board.signins` today binds a sign-in to a module; it carries the connection name through start, callback and status
instead (`services/board/src/config.ts`, `signin-route.ts`, `kernel/src/board-api.ts`), with OAuth state per connection.

### 7. Docs

`docs/configuration.md` "Remote MCP connections" is rewritten for the connection list; `docs/design/connections-simple.md`
gains the Add connection flow; `modules/glean/README.md`, `modules/lightdash/README.md`; the Keep-in-sync pair for
`upstream.ts` / `remote-mcp` `readConfig` is replaced.

## Left to the builder

- The kernel table's exact shape, the change-record kind and the revision check.
- How shipped definitions (Glean, Lightdash) are declared in their modules once `upstream:` is gone, as long as there is
  one runtime path.
- The form's layout and copy, within `modules/apps-platform/design-system/guidelines.md` (one primary action, AA contrast).
- The tool-count threshold for the "switch some off" hint.
- Measuring tool choice on DeepSeek Flash with a large connection (a one-off check, not a CI eval), to decide later
  whether search is ever needed.
- Splitting into PRs (kernel and connector service together; form; migration), each safe on main alone.

## Builder's calls (added at build, #2492)

The rest of this spec is as approved; these are the builder's choices within "Left to the builder".

- **Store and record.** Listed connections live in the kernel's records database (`listed_connections`: name, definition,
  revision; `connection_schemas`: the confirmed tool list). A save or remove is a `kernel.connection` record filed as the
  owner from his signed-in board session (floor 0, filer `owner`, like a settings save); its executor checks the revision
  it was filed against. Credentials never sit in a definition or a record: the kernel writes them to the connector's
  state folder as files (`<name>.secret`), which the connector reads by path.
- **One connector service.** A core module `connections` runs one connector (`services/remote-mcp`) that serves every
  connection at `/c/<name>/…` and reads the served list from the kernel (`GET /v1/connections/served`). Each connection
  is the SDK's existing proxy driven in-process, so no SDK change and one PR.
- **HTTP APIs serve two tools:** `get(path, query?)` (a read; a write when "review every call" is on) and
  `request(method, path, query?, body?)` (a write). Method authority is by tool name, so a read grant can never send a
  non-GET call.
- **Shipped and local definitions stay in git.** A module's `upstream:` block (Glean, Lightdash, any local module) is now
  a definition the connector serves, with no container of its own; nothing is imported, grants and names stay, and the
  names are reserved against form additions. This replaces the one-time import of local `upstream:` modules.
- **Dropped:** the `/mcp/read` route and a jobcap's `read_url`/`read_secret` for upstream connections (nothing read a
  jobcap's URL; the jobcap still grants its reads).
- **Reconnect after the move.** Glean and Lightdash sign in again once (owner accepted): their tokens move from each
  module's own state to the connector's.
- **Revisions** are never reused for a name (a removed and re-added connection starts above its last), and a finished
  sign-in or disconnect of a listed connection bumps it. An HTTP API's two tool schemas are the kernel's, set on save
  with the owner's notes fenced as data; an MCP connection's notes go to its server instructions.
- **Defaults by role:** the chief of staff by `kernel.fleet-admin` (reads), the Researcher by a new agent role
  `kernel.researcher` (reads and reviewed writes).

## Build notes (Codex final review, Sol high; simplified)

Required:
- **One snapshot per job.** Admission merges the agent's listed-connection grants (kernel SQLite) into the frozen tools
  before routine scoping (`kernel/src/admission.ts` `freeze`/`scopeOf`; check jobs still get none). `grants.json` stays
  setup-owned. `jobServers` (`kernel/src/boxes.ts`) gets the routes from the same snapshot, and the confirmed tool schemas
  are served from it (native MCP and code-mode alike), so a job starts with the vendor offline. Keep the existing
  preflight for compiled declarations.
- **Default grants by role**, not by agent key: the chief of staff (reads) and the Researcher (reads + reviewed writes,
  give it a declared role), each skipped when that agent is absent.
- **Live revocation.** Both tool-list filters, the call check and the moment an approved write is dispatched
  (`kernel/src/proxy.ts`) intersect the frozen authority with the current connection, tool and grant state. Each write
  record binds the connection's revision (bumped on any endpoint, credential/Reconnect, tool-class or grant change; a
  routine OAuth refresh is not a change); a revision mismatch at dispatch refuses it.
- **Write floor.** Connector writes get a Tier 1 floor in `kernel/src/tier.ts` `computeTier`, sessions included; a review
  that can't finish after the existing retry goes to the owner. A lost response after dispatch is recorded as outcome
  unknown and never resent. Note this scoped rule in `docs/conventions-safety-delivery.md`.
- **HTTP authority by method.** Normalise the method before the grant check: a read grant allows only `GET`; with "review
  every call" every call is a write. Test, discovery and execution share one destination policy (configured origin and
  base path, no redirects, platform addresses blocked, owner-configured internal origins allowed). Test is an explicit
  owner action; don't assume an unauthenticated probe fails.
- **OAuth per connection.** Reuse the redirect resolver; sign-ins for listed connections load live; start, finish,
  status and health route by connection name passed explicitly (the kernel forwarder strips the path today,
  `kernel/src/board-api.ts`). OAuth state is single-use and bound to the connection and redirect. Secrets are staged in
  the vault, then the revision and its owner record are written together.
- **Cutover keeps access.** Shipped definitions (Glean, Lightdash) stay declared in git, so existing named grants still
  compile, and their names are reserved against form additions. Preserve Glean's URL rule, lead lines, `named` reads,
  `glean-read` jobcap and bare `/callback`; Lightdash's host rule, registration and destructive `run_sql`. Their first
  confirmed schemas come from a tools/list at cutover (the old cache holds names only); if the vendor is unreachable the
  connection shows Refresh. Local `upstream:` import is idempotent, keeps effective grants and stops on a name collision.
  Compile-time authority checks stay for git-managed definitions; live edits use the owner record.

Cut from v1: background polling for new vendor tools (the connection page's Refresh/Test finds them and shows the
count); a separate restore flow (edit and save the earlier values).

PR split: one PR if no SDK change is needed; otherwise first a PR that publishes the SDK change with every caller still
working, then one PR that switches everything (kernel, connector, form, chat, migration, removal, docs).
