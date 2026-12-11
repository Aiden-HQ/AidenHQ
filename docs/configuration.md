# Configuration

Configuration has two sources: **modules** in the product repo (`modules/<name>/`) and your private **instance repo**.
`scripts/compile.ts` merges them into the files the stack reads.

## Modules

A module is a folder with a `module.yaml` and any of `agents/<key>/AGENTS.md`, `connections/<svc>/` and `apps/<app>/`. It
ships no compose file: compile generates its services from `services:`. There is no core module: `instance.yaml` `modules:` lists every module the instance runs (closed over `requires`); `modules/marketplace.json` `bundle` is the default set `ops/setup.sh` writes. A host that compiled an older bundle gets the members the new one gained: at the first compile after an upgrade the apply passes the previous product's bundle (`AIDENHQ_OLD_BUNDLE`), and compile records the bundle and what it added in `data/bundle-state.json`, so an added module stays on at later applies (an apply never writes the instance). A module whose required settings the instance lacks stays out with a warning. To remove a default module, delete it from `modules:` AND add it to `modules_removed: [name, ...]` in `instance.yaml`; that list is never re-added. The board's Turn off does both (kernel/src/settings-change.ts), and its Turn on takes the module off that list. A service may say `when: { <setting>: true }` to start only once that setting is set (jira-mcp, until the owner gives the site). The kernel's own settings (`owner_name`, `timezone`, `time_format`, `autonomy`, `exposure`, the spend limits and the rest) are declared in `kernel/settings.json`; the department registry and the kernel's generated secrets in `kernel/defaults.json`.

This repo holds the kernel (gates, identity, job admission, metering, the board and setup) and the official modules under
`modules/` (the agents, connections, apps, engines and channels; MIT by folder, see `modules/LICENSE`), so one commit names a
kernel and the modules it was tested with. Third-party modules load from their own repositories (`marketplaces:` in
`instance.yaml`). Releases and the installer live in [aidenhq-distro](https://github.com/Aiden-HQ/aidenhq-distro): its
`releases/<release>.json` manifests pin one product sha and the prebuilt image digests. To enable a module, add it to
`modules:` in `instance.yaml` and apply.

`module.yaml` fields:

| Field | Meaning |
|---|---|
| `name`, `title`, `description` | Identity; shown in the catalog. `title` is the display name the board shows (the name when absent); `description` is one plain-language sentence a person reads. |
| `requires` | Modules that must also be enabled. |
| `roles` | `declares: [{ id, description }]`: roles this module checks (each declared by one module; never a `kernel.*` name, a write kind's or one a product module declares), which its agents hold with their own `roles:`; `requests: [kernel.<role>]`: kernel roles (the closed map `KERNEL_ROLES`, `kernel/src/kinds.ts`): a module-held one its services' token holds, an agent-held one (`kernel.fleet-admin`, `kernel.session`, …) its agents may list under `roles:`. Some are the product's own ([Control-plane capabilities](#control-plane-capabilities)). |
| `settings` | Values the instance supplies: `required`, `default`, `values` (allowed choices). |
| `agents` | Agent definitions: `adapter`, `model` (an id the active provider lists, or a role such as `role:advisor`; none: the provider's default; another provider's id is dormant there), `reasoning_effort`, `timeout_sec`, `connections` (grants), `roles`, `heartbeat`, `image`, `isolation`. |
| `routines` | Scheduled, webhook- or event-triggered runs for an agent: `title`, `agent`, `description`, `concurrency`, `only_if` (a slot files a run only when its pre-check finds work, else it passes with a `schedule.skipped` event saying why: `open_work`, the agent has an open task of its own; or `{ tool: <connection>.<tool>, nonempty: [keys] }`, a read tool the routine's agent holds, called with no arguments before the run, so no model runs when every listed key of its answer is empty, a list of 0 entries, `0` or `false`; a refusal, an error or any other answer files the run), `schedules`, `status`, `model` (see below) and `event` and `wake`: `event` is a selector (`connection` plus the keys of `subscribes` below), read from the kernel's event log; the agent must hold one of the connection's `events.reads` tools (any event connection's, for `connection: "*"`). A routine with `event` and no schedule is live: a run starts as matching events arrive (at most one in flight; the next run takes what came meanwhile). One with `schedules` reads its events on its schedule, unless it also says `wake: live`; a schedule longer than 3 days between runs is refused (the log keeps 3 days). An event routine takes no `webhook`, is `skip_if_active`, and its task ends with `New events for this routine: read them with routine_events, ack each page you finish`: the run reads page by page and acknowledges each page it finished. `webhook: true`: setup makes a signed trigger and writes its address and signing secret to the vault as `<module>_<routine>_webhook_url` and `_secret` (`-` becomes `_`), names the module owns; its caller reads those files. |
| `kind`, `needs`, `uses`, `web_search`, `group`, `sample` | A recipe (`kind: recipe`, the Library's small module): exactly one routine, run as an existing agent, and no `agents`, `services`, `apps` or `connections` of its own. `needs`: the connection modules it needs connected (`name?` optional). `uses`: every tool its run calls, in the grant shape `connection: read \| [tools]` (`connection?` dropped when the agent holds nothing there; `notify` included); `read` is the agent's own read tools there, and a listed tool the agent doesn't hold fails compile. Compile writes them to the routine (`tools`) and the agent's grants entry (`routines.<key>.tools`), and the kernel gives a run of that routine only the agent's grants ∩ these, no jobcaps; a later job on such a run's task whose routine no longer resolves gets no tools. A recipe's routine may read the event log on its schedule (`event:` with `schedules`, see `routines`; never `wake: live`): the connection belongs to a module in its `needs`, its `uses` lists one of the connection's `events.reads` tools, and compile gives the run `routine_events` itself (never list it in `uses`), which reads only that selector; its install plan says what it reads. `web_search: true`: its run may search the web (its install plan says so); a recipe without it runs with web search off. `group`: its Library section (`start-your-day`, `code`, `follow-ups`, `meetings`, `week`). `sample`: what it sends, at most 400 characters (required on official). |
| `connections` | MCP servers, keyed by a name of lowercase letters, digits and `_` (a-z, 0-9, `_`; compile refuses any other, because the launcher routes a job's MCP calls only at `/c/<name>/mcp`): `url` (or `command`/`args`), `bearer_token_env_var`, `guide` (shown to agents), `setup` (how to set it up, shown on the board's Settings, Connections), and `tools: { read: [...], write: [...], destructive: [...], named: [...] }` (`destructive`, optional: tools that delete; compile refuses a tool named like delete, trash, remove or purge under `read` or `write`. `named`, optional: `read` tools a grant must name, kept out of the `read` shorthand; a tool tagged `named` without `read`, or with `write` or `destructive`, is a compile error. `signed`, optional: `{ <write or destructive tool>: <argument> }`, a sending tool's message-text argument, where an agent's call carries its signature, setting `agent_signature`, appended by the kernel before the record is filed; a write kind names its own as `signs: <args property>`, `kernel/src/signature.ts`). `events`, optional: `{ resource, kinds, filter: [keys], reads: [read tools] }`, what its source module sends the kernel's event log: `filter` lists the selector keys a reader may use (`kind`, `author`, `label`, `contains`, `bot`, `data.<key>`), `reads` the read tools an agent must hold to read it; routines and modules read it through a selector. `health_probes`, optional: `<name>: { tool, args }`, one of its `read` tools called with fixed arguments as the narrowest agent granted it; the host's health check asks by name (`POST /v1/health/probe`), and the answer is ok or the error, never the tool's output. `upstream`, optional: a vendor's remote MCP server with no code (see "Remote MCP connections" below). |
| `apps` | Apps for `apps-mcp` ("Apps" below): `name`, `title` (what the Apps page shows; the name when absent), `description` (its one line there), `owner`, `port` (the host side of its one published port), `health` (`url`: the service and the port it listens on inside its container, e.g. `http://app:8080/api/health` for the starter; a deploy whose url names another port than the published one's container side is refused with the right one), `stateful`, `expose`, `caps`, `limits` (memory, cpus and pids per service; default `1g`, 1 CPU and 512 pids), `secrets`, `database`, `api`, `sources`, `calls`, `actions`, `roles` (the app's own people roles, each `{ name, meaning }`, beside blocked, member and admin), and where its code is: `path` (a folder of the module) or `own_repo` (its own repository, + `branch`, `path` in that repo). Never `share` or `panel` (the owner's, in instance.yaml). |
| `services` | Its containers (spec §5.11, `kernel/schemas/services.json`; any other field fails compile): `run: { <svc>: { image (by digest) or build (a folder in the module), command, entrypoint, env, secrets, port, ui_port (127.0.0.1 only), tmp, user, read_only, data, state, egress, links, join, on_demand, cpus, memory, pids } }` and `data: true`. Each becomes `<module>-<svc>` (the old name stays a network alias) with all capabilities dropped, `no-new-privileges`, a read-only root, the module's own network `aidenhq-mod-<module>` (internal) and, with `egress`, its own egress network. `data` mounts folders of `data/modules/<module>/`; `state` the module's own vault dir (`secrets.state: true`); `env` reads `${secrets.<own>}` (its file path). `join` names a module it `requires`; `links` (root services and networks) come only from the closed lists in `scripts/modules.ts`. |
| `secrets` | `provided` (secrets the module owns but doesn't generate) and `state: true` (its vault dir `modules/<module>/`, read-write). A secret is one module's; a root secret only through the legacy list. A provided entry `{ name, setup: { label, pattern, help?, required?, address?, suggest? } }` is asked for in the board's setup flow for the module (the gateway's `openrouter_key` on the kernel's first-run model step, `/setup/model`, when OpenRouter is chosen) or on its sign-in's Connect, and written to the vault once it matches `pattern` (anchored); `required` while the vault has none. `address: true` marks a per-company address, not a credential: Connect shows the saved one again and, when the vendor refuses the sign-in, asks for it again with the vendor's message (the kernel shows only a bare https value). `suggest` (with `address`) is that address with one `{company}`, e.g. `https://{company}.lightdash.cloud/api/v1/mcp`: Connect prefills it from the signed-in email's domain (its first label; never a free mail domain) when the result fits `pattern`. |
| `data_version` | With `services.data: true`: the format of `data/modules/<module>/`, an integer (default 0). The module migrates its own data at startup, forward only, and bumps this with each migration. Compile writes it to `data/modules/<module>/.data_version` before compose starts the module and refuses to start code whose `data_version` is below that marker; an apply snapshots the dir first, and `ops/rollback.sh` puts it back ([operations](operations.md#apply-upgrade-rollback)). |
| `checks` | Checks (spec §3.5): `[{id, at: write.filed \| task.rubric, kinds, post, auth}]`. A `task.rubric` check is where the kernel files the rubric of a task a module filed with one (`POST /v1/tasks` `{deliverable, rubric}`): `post` is its `http://<service>:<port>/<path>` and `auth` one of the module's own secrets (`config/kernel/checks.json`, keyed `<module>.<id>`). It holds and gates nothing: the task closes when its agent finishes it, the module checks the rubric once afterwards and tells the delegating agent what is unmet. A `write.filed` check names the write `kinds` it runs on: the kernel runs its code in process on every filing of those kinds, before the tier (`kernel/src/writes.ts`; a raise joins the tier, a deny refuses the filing, and a check with no code in the kernel, or a `checks.json` that won't load, refuses it too). `write.filed` checks and the hard gates in `HARD_GATES` always enforce; moving a check to observe counts as dropping it (the owner's). |
| `validate` | `{ post, auth, mode? }`: the module's own check of a value before it is saved. `post` is `http://<service>:<port>/<path>` of one of its own `services.run` (compile and the kernel refuse any other host: it is sent pasted secrets), `auth` one of its own secrets; adding or changing it is the owner's in the authority diff. Before the board files a settings change for this module's settings, and before the kernel writes a secret pasted for it, the kernel posts `{ settings?, secret?: { name }, value? }` (a secret's value goes only to its own module, never logged) and the module answers `{ ok: true }` or `{ ok: false, errors: [{ field, message }] }`; the error shows under the field. No answer within 10 s doesn't block: the value is saved and the board says it couldn't be checked. Ships with `mode: observe` first (`kernel/src/gates.ts`): a refusal is only recorded as a `gate.would_block` fact. |
| `points` | Extension points it owns (spec §3.6): `{ <point>: { schema: schemas/<file>.json } }`. Compile writes every contribution to its points to `config/points/<module>.json`, which only its own services mount. First-party points: `warehouse.sources` (a source's schema, the service that writes it, which compile gives its warehouse login and network, and the views `source_new` serves), `board.signins` (a vendor sign-in on the board), `intake.rules` (a module's rule for the items Intake settles, e.g. `leave` for the kinds it reads itself). |
| `contributes` | `{ "<module>.<point>": [ ... ] }`: entries for another module's point, which needs `requires: [<module>]`; `"<module>.<point>?"` contributes to an optional module instead (no `requires`: dropped while that module is off, validated while it is on; Aria's `intake.rules?`). Each entry is validated against that module's schema, so a bad one is a compile error naming the contributor. An `id` is unique per point. |
| `providers.models` | Model providers: `[{ id, label, adapter, signin?, default? }]`. Compile writes them to `config/providers.json`; the kernel loads each `adapter` (a file in the module exporting `createAdapter`, `kernel/src/gateway/providers.ts`) into its model gateway, and each `signin` (exporting `createSignin`: the provider's card and way in on `/setup/model`, `kernel/src/model-step.ts`). The instance's one active provider is the kernel's `data/kernel/provider.json` (`{provider, account, picks, privacy_ack, ready, paused}`; `ready` is set once, when the model step finishes); an install without it runs on the `default: true` provider with that adapter's suggested picks. Callers name a role (`role:default`, `role:checker`, `role:advisor`, `role:chat`) instead of a model id. |
| `board_env` | Environment (and its `${secrets.x}`) added to the root board service, until the board is a module. The product's own. No module key goes there: the board reaches modules through the kernel (`/v1/signin`, `/v1/board-api`). |
| `privileged` | Entries of the closed list `speaks-as-owner`, `git-credential`, `reviewer`, `host-metrics` (`scripts/compiler/services.ts` `PRIVILEGED`); `host-metrics` allows `host_mounts` (read-only `/`, `/sys`, `/proc`). The product's own. |
| `optional_secrets` | Secret files created empty when missing (an empty value means "not configured"). |
| `generated_secrets` | Secret files compile creates randomly when missing. |
| `subscribes` | `{ <connection>: <selector> }` (`<connection>?` is optional: dropped while no enabled module's connection declares events; `*` is every event connection one of the module's own agents may read, never its own): the events of the kernel's log a code service reads (`GET /v1/events/log` with its own committed cursor, until `more` is false; `kernel/src/events.ts`). The selector is the same as a routine's `event` without its `connection`: `resource` (`"*"`, a name, a list, or `{ setting, path }`, resolved from the instance's settings at compile: `path: "repos[].repo"` takes each entry's `repo`; a plain string entry stands for itself), `kind`, `author`, `label`, `contains` (a value or a list), `bot`, `data` (equality on flat data keys) and `history` (start at the oldest retained event, not the live tail). Each `kind` is one of the connection's `events.kinds`. The declaration is the grant: the log answers only what it selects. |
| `calls` | `{ <connection>: [tools] }` (`<connection>?` optional): the tools of another module's connection its own code calls through the kernel's proxy (`POST /c/<connection>/mcp`) with its own `<module>_token` (it must generate one), held like an agent's grant: writes are records tiered as an agent's are. Intake's service clears the Gmail `Aiden` label with `google_workspace.gmail_label`. |
| `summon` | `{ connection, url, auth }`: the module's summon contract (`kernel/src/summon.ts`). Needs `roles.requests: [kernel.attest-owner]`, which lets it mark each event of `connection` it posts with `from_owner` (decided in code from the signed-in account), `to_agent` (the message was sent to an agent's entry point: an agent key, or `"*"` for "the teammate named, else the chief of staff") and `entry` (its entry-point id, e.g. `slack:bot`, `slack:app:<app_id>`, `gmail:<account>:<address>`); the kernel drops all three from any other module, and honours `to_agent` only for `"*"` or a teammate. `author_name` (any module) is the sender's display name. The kernel calls `POST {url}/context` `{entry, resource, thread?, before?, n}` → `{messages: [{id, author, is_owner, text, ts}]}`, `/react` `{entry, resource, message, emoji}`, optionally `/prepare` `{entry, resource, thread?, in_reply_to, text, reply_as, agent: {key, name}}` → `{preview, payload}` (while planning a reply: `payload` is stored in the reviewed record; a 404 means the module has no prepare), and `/reply` `{entry, resource, thread?, in_reply_to, text, key, reply_as, agent, payload?}` → `{id}` (one post per `key`; `payload` exactly as prepared), with `auth` (one of its own secrets) as the bearer; `url` is one of its own services. `entry` is the conversation's entry point as its first event named it (`""` for the owner's own account); `reply_as` is `owner` (post as the owner; the kernel has appended the signature) or `agent` (post as the agent, through that entry point). Every message id is the event id as posted to `/v1/events`; a 403 means the conversation is excluded; react must answer 2xx for every entry point it serves, or the summons is never filed. Only `kind: message` events that carry `from_owner` or `to_agent` take part; the module drops or marks `bot: true` its own posts. |

A connection connects with one Connect click from wherever the board lists it (a `board.signins` entry; the vendor's sign-in
does the rest). Where the sign-in returns is decided once, in the board (`services/board/src/signin-route.ts`), from the entry's
`redirect` (what the vendor accepts), how the board is reached (exposure) and the address the request came by; Connect, a
setup flow's `{redirect_url}` and the start all use that answer. `redirect: register` (the service registers the exact redirect
as it starts: dynamic client registration) returns to the board's own https callback, `BOARD_LAN_URL` plus the entry's
`callback`: one click, the tab says Connected and the Connect dialog turns Connected by itself. `redirect: preregistered` (a
client the owner made by hand, e.g. HubSpot) does the same for a new sign-in (the setup steps show that callback), and a
connected one keeps the redirect its client was made with, remembered per client (a Slack workspace's own app, or a
`client_id` a Connect names, or the client the proxy would sign an untargeted Connect in with), so one app's landing never
decides another's; `also_loopback: true` for an app that lists the
loopback address beside the callback (an app AidenHQ made, such as Slack's), so "Use the paste way" still works once it has
landed on the callback; `named_host: true` (the vendor refuses an IP host) returns to the
sign-in name `0-signin.<ip-with-dashes>.sslip.io` while the board is reached at an IP address (docs/design/app-doors.md). `redirect: https` takes the callback only. `redirect: loopback` (the default for a genuine loopback-only client: a Desktop client, a vendor that
documents loopback; Primer's, whose OAuth server takes no other callback) returns to `http://localhost:3121` plus `callback`
(fixed, so a hand-made client registers it once): that page doesn't load, and the owner pastes its address into the same Connect,
which finishes it; no company domain allowlist applies. A core manifest's `route: { loopback_only: true, callback_under: <setting> }`
lifts that while the board's https host is exactly one label under the domain the module's setting holds (no port): the sign-in
then registers only the board's own callback (Primer's `primer_platform_domain`, its reserved platform domain: one consent page, no paste). Without an https address (local exposure) or from the SSH tunnel
(`http://localhost:3121`), every sign-in is loopback, Glean's included; Glean's paste-back is kept for that case.
A callback that doesn't work (the vendor refused the board's name) has a "Use the paste way" link on Connect, which starts a fresh
loopback attempt with the same target and scopes. A fixed or discoverable value is a module default; only a genuinely per-install value is asked for, as one
field on that Connect (the sign-in's `secrets`, each a provided secret with `setup:`). `board.setup_flows` is only for what
the owner must make elsewhere first (an OAuth client, an app, a token, a bot) or a channel to pair.

`mode: device` and `mode: qr` sign-ins have no redirect: Connect opens a dialog and the service waits for the token itself.
`device` shows a code to type on the vendor's page (GitHub's model); `qr` shows a link as a QR code to scan in the vendor's
app (it refreshes while pending) and may stop on one transient secret step (a password). `disconnect: true` adds a Disconnect
action on the connection's dialog that revokes the sign-in at the vendor. The board signs in through the kernel's
`/v1/signin/<module>/*` with its own key: the kernel forwards only the sign-in paths (`/auth/status`, `check`, `scopes`, `start`,
`finish`, `device`, `device/cancel`, `device/secret`, `phone`, `disconnect`) to the sign-in's `status_url` service with the
module's `<id>_auth_token` (one of its `generated_secrets`, which compile requires), and a setup flow's `/pair` and
`/setup/app` to its `pair_url` service with `<module>_pair_token`. The board holds none of those keys, has no network to the
module's services, and never stores or logs the secret. A service serves, behind that bearer:

| Route | Request | Response |
|---|---|---|
| `POST /auth/device` (qr) | `{}` | `{ qr: string (up to 1024 chars), expires_in: number, interval: number }` (device: `user_code`, `verification_uri`, `expires_in`, `interval`) |
| `GET /auth/device` | | `{ state: "idle"\|"pending"\|"secret"\|"ok"\|"expired"\|"denied"\|"cancelled"\|"failed", detail?, qr? (the current link while pending), secret?: { label, hint? } (while secret) }` |
| `POST /auth/device/secret` | `{ value: string (1 to 256) }` | `{ ok: true }`; a wrong value is 400 `{ error }` and the state stays `secret` |
| `POST /auth/device/cancel` | `{}` | `{ ok: true }` |
| `POST /auth/disconnect` (`disconnect: true`) | `{}` | `{ ok: true }` once the vendor session is revoked |

Any string may use `${settings.<name>}`, replaced with the instance's value (or the default).

### Remote MCP connections

A connection to a vendor's hosted MCP server needs no code: it declares `upstream` instead of `url` and `auth`, and keeps its
`tools` tags, `guide` and `setup` as any connection.

```yaml
connections:
  lightdash:
    upstream:
      url: ${secrets.lightdash_mcp_url}    # https://…, ${settings.<own setting>} or ${secrets.<own secret>} (a file read at start)
      auth: oauth                          # or { header: x-api-key, secret: <own secret> }: a fixed key header, no sign-in
      instructions: "…"                    # optional: the server's instructions to agents (default: its returns are untrusted data)
      deny: [admin]                        # optional: tool-name parts never listed or called
      lead: { search: "Start here …" }     # optional: a line put before a tool's description
      timeout_s: 120                       # optional: one call's limit, 1 to 600 (default 60)
```

Compile (`scripts/compiler/upstream.ts`) starts no service for it: the connection points at the one connector
(`modules/connections`, the product's `services/remote-mcp`, the SDK's vendor proxy) at `/c/<connection>/mcp`, keyed with the
connector's `connections_service_key`, and carries a `remote` block (address or `url_file`, `auth`, `instructions`, `lead`,
`deny`, `timeout_s`) that the kernel serves to the connector (`GET /v1/connections/served`). A `${secrets.<name>}` the
definition names is mounted into the connector as a file. An `oauth` upstream is signed in on the board: the module's
`board.signins` entry names `connection: <connection>` in place of `status_url` (compile points it at the connector, whose
`connections_auth_token` the kernel sends), and the module requires `connections`. A jobcap on the connection has no
`read_url`. One upstream connection per module. A hand-written `url`, `auth`, `remote` or jobcap `read_url` is a compile error.

The pass-through is tools only (`tools/list`, `tools/call`); prompts and resources aren't proxied. A tool a grant names
and the manifest tags but the upstream's `tools/list` omits is still listed, with the kernel's own note on why it can't
run, and its call is refused by the kernel; a new sign-in drops the cached list, so wider access applies to the next
session. The scopes are the ones the owner picks at Connect, never fixed by the module. A saved OAuth token is bound to
the whole address it was issued for (query included) and to any tenant header: a changed address reads as "Connect
again" and the token is never sent elsewhere
(a token saved before binding is kept while its resource matches and no tenant header applies; a cleared address, or one
that isn't https, is "not set up"). A refresh never rewrites what the token is bound to or where it refreshes. Discovery
accepts only https endpoints on public addresses, metadata that names its issuer and a protected resource on the server's
own origin, and no request follows a redirect. A declared `timeout_s` is the kernel's limit on the call too.

An agent's `connections` map names a connection and a grant: `read`, `write` (read plus write tools, never `destructive` ones) or an explicit
tool list, the only way to grant a destructive or a `named` tool. A trailing `?` (`github?: read`) grants it only when that module is enabled. A `?` name no module declares is a connection the owner added on the board (Settings, Connections, Add connection: `myapi?: write`, and an app's `calls: { myapi?: [get] }`): compile keeps it in the grants table (`listed`), and the kernel joins it to the owner's own grant on that connection, by its tool classes, live, with its revision bound into each write (`kernel/src/listed-connections.ts`). An untrusted module may only `read` one. A change that newly names one the board doesn't have, or a tool it lacks, is refused when it is filed, naming it. A handbook is the agent's
`AGENTS.md`; keep it generic and put workflow in prose, not core code.

### Control-plane capabilities

Every module, official, local or a marketplace's, has the same manifest. One compile rule (`scripts/compiler/capabilities.ts`
`CONTROL_PLANE`, the one list) keeps the gates themselves to the pinned product's own modules (`modules/` at the product pin):

- `privileged`, `codehost` (merge authority), `check_jobs` (kernel-signed check receipts), `board_env` (env in the board's
  process) and `checks` (the kernel's global hooks: a `write.filed` check runs on every filing of its kinds, a `task.rubric`
  hook receives other modules' rubrics);
- `providers.reviewer`, `providers.models` (adapters run in the kernel) and `providers.channel` (a channel speaks as the owner);
- the product-only kernel roles (`KERNEL_ROLES` `product`: apply and identity authority, the jobs, checks, notify, grader,
  lane, routing, test-session, app-build and app-principal routes, and the agent-held `kernel.session`, `kernel.platform-engineer`,
  `kernel.architect`, `kernel.fleet-admin`, `kernel.fleet-audit`, `kernel.fleet-settle`, `kernel.routing-tuner`,
  `kernel.librarian`, `kernel.repo-checkout`, `kernel.app-tester`, `kernel.security-fixes`, `kernel.researcher`);
- the bypasses: `connections.<name>.tools.unreviewed`, `connections.<name>.tools.owner`, `connections.<name>.returns: trusted` and `writes.<kind>.floor: 0`;
- `prompts` and `default_grants` that reach other modules' agents (one limited to `when: { fields: { module: <itself> } }` is
  open).

Compile checks it on each enabled module's manifest as compiled (settings substituted), so a setting can't turn a power on.
Outside the product, what a module hands out is literal (never `${settings.…}`): its agents' `connections`, `roles`,
`isolation` and `jobcaps`, its `isolation`, its prompts' and default grants' `when`, `unless` and `tools`, and its services'
`join`. The authority diff reads them unsubstituted, so a settings-only apply can't change them unseen. At most one agent
holds `kernel.ops-key` (ops-mcp acts as it).
Instance overrides can't add one: `overrides` sets models, engines, schedules, skills and grants, and an agent's `title` and
`description` (the text others route work to it by), only, and `writes:` only raises a floor. A fork of an official module is an ordinary module: it gets none of these, nor the product copy's legacy wiring or role ids. The
rest (connections, services, secrets, settings, sign-ins, setup flows, warehouse sources, apps, engines, executors, job tools,
board pages, event routines and the other kernel roles) is open to every module. A module may not declare a role a product
module declares.

Every endpoint a module declares (a connection's `url`, a jobcap's `read_url`, `providers.executor`, `reviewer`, `board`,
`jobtools` and `channel.transport`, `summon.url`, a check's or `validate`'s `post`, a sign-in's `status_url`) is
`http://<service>:<port>[/<path>]` on one of its own services (`services.run`: the service's name or its `<module>-<name>`
key), never an IP, `localhost` or another module's service; apps-platform's `apps-mcp` (a root service) is the one legacy
exception, `LEGACY_ENDPOINTS` in `scripts/modules.ts`.

## The instance repo

A private git repo (one per owner), checked out on the host and pointed to by `AIDENHQ_INSTANCE_DIR`:

```
instance.yaml                 product pin, modules, settings, overrides
agents/<key>.md               extra rules appended to that module agent's handbook
agents/<key>/AGENTS.md        a module agent's handbook fork (with overrides.agents.<key>.handbook_fork)
modules/<name>/               a local module: the instance's own agents, skills, routines and apps (below)
owner/profile.md              how the owner works, in every crew handbook and chat lane
```

```yaml
product: 0123456789abcdef0123456789abcdef01234567   # full sha; must be on product main
modules: [open-loops, google, slack, github]
settings:
  owner_name: Alice Doe
  timezone: Europe/London
  instance_name: acme
overrides:
  agents:   { assistant: { model: openrouter/~openai/gpt-luna-latest } }
  routines: { daily-brief: { status: paused } }
outcomes:
  - { id: ship-weekly, outcome: "The team's app ships every week.", done: "a release each week, linked on the board", owner: chief-of-staff }
```

- **Outcomes** are the owner's standing goals (at most 7), each `{id, outcome, done, owner}` with one owning agent (an
  agent key). Every crew handbook lists them under "Standing outcomes", next to the shared words ("Shared words",
  `GLOSSARY.md`) and the handoff shape ("Handing work on", `handoff.md`): a task names the outcome it
  serves, and a report leads with what moved. A wrong entry or an owner that isn't an agent fails compile.
- **The owner's profile** (`owner/profile.md`, at most 4 KB; longer is cut at a line end with a compile warning): how the
  owner likes to work (length, format, channels, what to lead with, taste), one preference per line, and under the heading
  "Owner decisions" the owner's standing decisions, one per line. Every crew handbook carries it under "How the owner
  works", and so does each agent's chat lane: agents follow its decisions as rules and read them before asking anyone. It
  never changes a grant or approval. Only the chief of staff (role `kernel.fleet-admin`) changes it, with `self_change` (`kind:
  profile`, the whole file), replacing a superseded decision in place (git keeps the history).

- **Overrides** change a fixed set of fields on things that exist: agents (`model`, `reasoning_effort`, `timeout_sec`,
  `computer`, `max_parallel` for a bigger host, and the routing text `title` and `description`: how other agents describe the
  agent and route work to it) and routines (`schedules`, `status`, `model`, `autonomy`). Anything else is refused.
- **Waiting for connections:** `needs: [<connection>, ...]` on a routine (`name?` waits only while a loaded module declares that connection, so a routine that reads a source an install may lack never holds for it): its schedules fire only while each connection is ready (its `/healthz` answers ok, or `state: "expired"`; `missing` or `empty` waits). The kernel alone switches those schedule triggers (`kernel/src/routine-needs.ts`): setup creates them off, the kernel turns them on (Paperclip moves the next run to the next tick from now) at start, every 10 minutes and on the board's Connect. The module page shows the routine as "Waits for <connection>". Compile warns about a connection that isn't installed. Design: `docs/design/featureful-start.md`.
- **A first run after onboarding:** `after_setup: true` on a routine that is not a trial: the board runs it once through Paperclip's `/run` with the fixed key `aidenhq-after-setup:<routine>` when the owner finishes onboarding (Get started's finish) and a model is connected. E.g. the chief of staff's `daily-brief`.
- **A first run after Connect:** `after_connect: <connection>` on a routine (any schedule or event stays): the kernel runs it once, the first time that connection connects (the board's Connect, `connection-state.ts`), through Paperclip's `/run` with the fixed key `after_connect:<routine>`; only a connect (the board's Connect) starts it, never a successful call's self-heal; a start Paperclip refused is retried on the next connect and every 10 minutes until it answers. A name no installed connection has never fires. E.g. the chief of staff's `daily-brief` after `google_workspace`.
- **A routine held to its tools:** `uses:` on a module's routine, in a recipe's `uses` shape (`<connection>: read | write |
  [tools]`, `<connection>?` dropped while the agent holds nothing there, `core: [<core tools>]`), holds its runs to those
  tools, resolved against the agent's grants, whatever else the agent holds; e.g. Intake's judgment routine, which decides
  through `intake_decide` and so is offered no `task_create`.
- **A trial routine:** `trial: true` on a product module's routine with no `schedules` and no `event` (compile refuses
  any other combination): it runs once when the owner sets up a teammate of that module or of one that requires it
  (onboarding and hiring, the board's `POST /api/teammates/<ref>/start`), e.g. Aria's `aria-setup`. The same setup
  resumes the teammate's paused scheduled and event routines and those of its module's hidden agents (and of the modules it
  requires), never another teammate's.
- **Schedules are plain English:** a routine's `schedules` entry is `{ schedule: "<English or cron>", timezone?, label? }` (`cron:` was the key before: an instance's override, local module or imported (pinned, non-bundled) module may still say it, with a compile warning; the bundled module.yaml files say `schedule:`). One parser, `kernel/sdk/src/schedule.ts`, serves compile, the board's routine fields and the task tools' structured schedule (a recurring task from chat takes `{ every, between, days, at, crons, timezone }`, which the board validates and the parser turns into its cron lines): "every weekday at 8am", "every 30 minutes on weekdays between 5:30 and 18:00", "weekdays at 5:30, 12:00 and 16:00", "every Monday at 9:00", "every month on the 1st at 9:00", "the first Monday of every month at 9", or a five-field cron. It refuses what cron can't say exactly (every other day, the last day of a month, 90 minutes) and anything that runs more often than every 15 minutes, counted over all of a routine's schedules and past midnight. A routine's schedules all share one time zone (a mix is refused). A schedule that needs several cron lines becomes one trigger per line, labelled `<label>#<n>`.
- **Missed schedule ticks:** setup sets every routine to catch up (`enqueue_missed_with_cap`), so a tick Paperclip lost (a stalled scheduler, a restart) runs on the next one instead of being dropped. Paperclip enqueues one run per missed tick (at most 25; one for crons that fire 24+ times a day); `always_enqueue` routines skip missed ticks.
- **A model per routine:** `model: <id>` on a routine runs its tasks on that model instead of the agent's (e.g. a cheap
  model for a frequent sweep, the agent's stronger one for everything else). Compile writes it into the agent's grants
  entry (`routines`), and the kernel's admission gives a routine run's job that model. `reasoning_effort:` on a routine
  works the same way (generated heartbeats use both).
- **Local modules** (`modules/<name>/` in the instance repo, tier `local`, always on: listing one in `modules:` is a
  compile error) hold the instance's own agents, skills, routines and code, compiled like product modules with the same
  schema: a `module.yaml` may declare anything an official one may (settings, connections and `upstream:` remote MCP,
  services built from its own folders, apps, warehouse sources, engines, writes, roles it declares) except the product's
  control-plane powers (below); `skills/<name>/SKILL.md` is found by folder. Every agent's identity is its `module.yaml`
  entry (`name`, `title`, default its `description`, `description` the routing contract, `reports_to`, `teammate`, `internal` for a module's own `calls.as` identity that takes no task), in
  every module, and its handbook (`agents/<key>/AGENTS.md`) is plain Markdown with no frontmatter. Its agents may set any
  agent field; a routine names its `agent` (required), may have a `webhook` (secrets named from module and routine) or
  `when`, runs at most every 15 minutes (checked after `overrides.routines`, over all its schedules together) and starts
  active. What stays the instance's own: an instance `agents/<key>.md` is for another module's agent, and
  `overrides.agents.<key>.connections` for one too (a local agent's grants are its own `module.yaml`). An agent that writes or designs code lists `engineering.engineering-standards` and `engineering.write-code` in `skills`
  (the rules code meets, and how code is changed here), plus `engineering.publish` when it runs `aidenhq publish`; every agent gets "How we work".
  The Agent Architect designs local agents (templates are the library hub's build kits, `modules/agent-builder/templates/README.md`); a new one starts with its
  designed grants, and the AI reviewer reads it at apply. The old `agents/<key>/agent.yaml` is a compile error naming
  the move. An apply lands any file of a local module (`kernel/sdk/src/instance-paths.ts` `MODULE_FILE`: no hidden file but
  `.dockerignore`, no `node_modules` or `dist`; the code hosts' 1 MB text files, 200 files and 8 MB an apply); its card
  stores each lockfile as one size line (its bytes still bound to the approval), while the reviewer, and the owner on an
  open card, read the change with each lockfile whole (at most 500,000 characters) and lists the module's authority from both
  trees, with `code changes in <module> (review)`. A settings save writes only the config paths (`SETTINGS_PATHS`). A local
  module's engine runs from the instance checkout at the applied commit (`config/engines.json` `tree: instance`; a
  marketplace module's from its pinned tree, `tree: sources`), and only the product's engine that calls its vendor itself
  gets the owner's Claude login. A local module's services and apps build in a build box from the instance commit, never on
  the host: the apply builds its services before the switch (`config/local-builds.json`), and apps-mcp asks the kernel to
  build an app's service at the app's pin or a commit below it (a rollback) (`POST /v1/builds/app`, role `kernel.app-build`;
  the app deploys from the instance checkout, `source: instance`). Such a build is a folder of the app's own path with its
  own Dockerfile, every image it names pinned by digest, no other compose build option (`target`, `args`, extra contexts),
  and the app runs on this host (`host: local`). A fresh install with local services seeds the launcher's `config/computers.json` from the staged compile so its
  first apply can build them.
- **A fast-lane tool of an optional connection.** An agent's `chat.tools` entry is `connection.tool`, and must be one of its granted tools. Written `connection?.tool`, it is kept while that connection is granted (its grant is `connection?:`) and dropped while the module is off, so the lane works either way.
- `computer: true` on a crew agent: its handbook gets the section about its agent computer (shell, browser, `gh`). Every job
  runs in one, in the one computer image, whatever the agent's profile. A retired `image:` is converted at compile, with a warning naming the edit.
- `jobcaps: [<id>]` on an Engineer (`profile: engineer`) (`<id>?` when its module is optional): the reads its jobs hold,
  through the kernel's proxy with the box's run token; no connection URL or token enters a job. A module declares them under
  `jobcaps:` (`id`, `connection`, `tools` or `read`, `tool_timeout_s`, `read_url`, `read_secret`). `engine:` on an
  agent names the engine its jobs run on; without one, the one enabled engine that runs in a computer (compile fails when
  there are none or several).
- `profile:` on an agent: `crew` (the default), `engineer`, `check` or `session` (a long-lived session, the sessions module's): which tools, writes and computer its kernel jobs get.
- `max_parallel` on an agent: how many of its kernel jobs run at once, each on its own task. Kept on the new core: a whole number 1 to 10 (default 1), enforced at the one spawn transition and saved from the agent's page through the revision API.
- `prompts:` in a module: handbook sections it adds after the kernel's Approvals, to every crew (`profile: crew`) agent
  and to an Engineer (`profile: engineer`) whose entry's `when` admits it (only `chief-of-staff`'s Replying rule does
  today): `{id, file: prompts/<id>.md, order: first|normal|last, when, unless, lane}`. The file goes in verbatim (its
  leading blank lines included); `{{fleet_issues}}` is filled in at compile, `{{memory}}` when a job starts (and each chat lane turn), from the agent's memory, fenced as data. `when` and `unless` test `tools`
  (every `connection.tool` granted), `tools_any` (at least one granted), `roles`, `modules` (enabled) and `fields` (an agent field: `true` means set and not false,
  anything else equal): every `when` test holds and no `unless` test. Ordered first, normal, last, then by module, then id.
  `lane: true` adds it to the fast chat lane's prompt too. A section that serves only some agents says so in `when`.
  A section is in the handbook of every kind of run unless its first line (after the `## ` heading) is `<!-- runs: task routine -->`:
  then only those runs get it (`task`: a chat, a delegation or any other task; `routine`: a routine's run; `heartbeat`: a
  heartbeat routine's). Any `## ` section of a handbook or prompt file takes the line (the chief of staff's Chat, Delegating,
  Daily brief and Heartbeats do); setup writes `config/handbooks/<agent id>.<run>.md` for each, and Paperclip shows the whole
  text. What an agent needs only for some work is a skill (below), which its engine reads natively from the job's engine home.
- `skills/<name>/SKILL.md` in a module: a skill in Codex's format (`name`, which is its folder's name, and a one-line
  `description`), with id `<module>.<name>`. A SKILL.md or prompt over 10,000 characters fails compile for an official module and warns for a local or marketplace one (an engine
  cuts a longer read); the detail goes in `references/<name>.md` beside `SKILL.md`, which an apply lands with the skill. An agent gets exactly the skills it lists: its effective list is
  `(skills ∪ overrides.all.skills.add ∪ overrides.agents.<key>.skills.add) − overrides.agents.<key>.skills.remove`, the one override shape for every
  agent, local or module. `overrides.all.skills.add` (`{ add: [ids] }`, set in the board's Settings → Skills) gives skills to every agent
  (a brand kit, a writing style); the skill's own description says when it applies, and a skill declaring connection `tools` fails
  compile naming it unless every agent is granted them. Compile lists the ids under `all_skills:` in `config/paperclip.yaml`. Membership and grants select nothing. A listed skill of an available module that isn't enabled
  is dropped. Compile lists every enabled skill under `skills:` in `config/paperclip.yaml` and each agent's effective list
  under its own `skills:`; an id no available module has, `when`/`unless` on a skill, two skills of
  one name for one agent, or a skill folder outside its module fail compile. In a protocol 2 manifest, a skill of another module is listed `module.skill?` when that module is optional: the agent holds it only while the module is loaded, as `connection?` does, and a skill tool of a `connection?` with no tools loaded is not checked. Without the `?`, an unloaded module's skill refuses the agent's module. Engineer jobs get theirs in the engine
  home; at every apply, setup imports crew agents' skills into Paperclip (copied into its managed skills root under
  `<data>/paperclip/instances/default/skills/<company id>/`) and sets each crew agent's to exactly its list. Two crew
  skills of one name fail the apply.
  `node scripts/compile.ts --sizes` prints each crew agent's handbook bytes per section and per kind of run
  (`scripts/handbook.ts`) and writes nothing.
- Disabling a module pauses its agents and routines; nothing is deleted.
- **`teammate:`** marks an agent the owner sees by name (on its `module.yaml` entry, in every module); an agent without one is
  hidden staff. `{ job, sample, staff?, controls?, face?, first? }`:
  - `job` (1–40 characters) and `sample` (1–140, one line of what it reports) are what the owner reads beside its name.
  - `staff`: the hidden agents it speaks for (keys; never a teammate, never itself). `controls`: the modules it sets up for
    the owner (default its own module). A trailing `?` drops an entry whose agent or module is off; one without `?` must
    be on. Grants stay explicit: `controls` grants nothing.
  - `face`: a kit spec the board draws, `{ hair, accessory, body, skin, hair_color, palette }` (enums and ranges in
    `kernel/sdk/src/face-kit.ts`), or (a product agent's only) the file name of an `.svg` or `.png` in the agent's own folder (at most 200 KB; an SVG
    with a script, an event handler, `foreignObject`, an entity, `@import` or an outside `href`/`url(` fails compile).
    Compile copies a file to `config/faces/<key>.<ext>` and the board serves it signed in, sandboxed, at
    `/api/faces/<key>`. With no face the board draws one from the agent's key.
  - `first`: its onboarding rank (1–99, lower first): onboarding recommends the available teammate with the lowest; with
    none declared, the first by job.
  - The name: `overrides.agents.<key>.name` renames a teammate (only a teammate; the board's rename is that typed
    settings change). Every teammate's name, its default included, is 1–24 ASCII letters, digits, spaces and `-`, at most 4
    words, and differs (case, spaces and punctuation aside) from every other agent's name and key, hidden ones included: chat's
    `@name`, a task comment's `@handle` (the name without spaces) and the task tools address agents by either (`kernel/sdk/src/teammate-name.ts`, the one rule for compile, the
    board and the kernel). A default name an existing agent already has (a local agent, a team member) warns, and the teammate
    goes by its key until renamed. A teammate is never a team's template: a team made on one keeps it as its hidden record,
    with a warning.
  - The catalog (`config/modules.json`) lists every module's teammates, enabled or not (`teammates: [{key, name, job, sample,
    description, department, face, first}]`, `department` the registry's display name); a module that is off and has a broken
    block is left out with a warning. Every third-party marketplace's modules the instance doesn't install are listed too, as
    `browse: true` rows (never enabled), read at the marketplace's pin outside the install graph and cached by it: module.yaml
    only, the text capped (a description at 300 characters) and a face only as a kit spec. A broken
    listing is skipped with a warning. The board installs one by its qualified name, `name@marketplace` (one module per name).

## Projects

Tasks fill in their project by themselves (kernel/src/projects.ts): a PR opened for a task puts it in its repo's project, an
agent may name one (`task_create`/`task_update` `project`), and a sub-task takes its parent's. A repo gets a project of its own,
named after it, unless `instance.yaml` lists it under a product; several repos form one product this way:

```yaml
projects:
  Acme: [acme/app, acme/app-infra]
```

Moving a repo into a product later is editing this map: after the apply the kernel moves the repo, and with it its open tasks
and those closed in the last two days; older tasks stay where they are and no project is archived. A repo belongs to one product.

## Teams

`teams.<name>` in `instance.yaml` turns one module agent into a team of named agents (schema: `kernel/src/team-routing.ts`):

```yaml
teams:
  engineering:
    template: engineering.engineer   # any module agent: <module>.<agent>
    routing: { weights: { repo: 3, continuity: 1, load: 1 } }
    defaults: { max_parallel: 5 }    # over the template, under each member
    members:
      kai: { name: Kai, repos: [acme/*] }   # the key is permanent; the name may change
      mina: { name: Mina, model: openrouter/~deepseek/deepseek-flash-latest, handbook: "Prefers small PRs." }
```

The template's key (`engineer`) becomes the team record: it keeps its roles, routines and description, so delegation, routines
and role-filed tasks keep one address, and it never runs. Each member is a real agent (its own record, grants, memory and
sessions). The kernel's wake path gives every task on the team record to one member (`kernel/src/wakes.ts`): a member named in
the assignment keeps it; otherwise the best score of repo match, continuity (1 if it finished a task in that repo in the last
7 days: familiarity, not volume) and load, ties to the least loaded and then the key, even when that member is busy. A task
the router placed that never ran a job, on a member running its `max_parallel` while another member has a free slot, is
scored again at that member's next scan and moves if another member scores higher; a task that ran a job, or one named
straight to a member, stays. A decision record goes on the task (each move too).
With no eligible member (all paused) the task is blocked and whoever delegated it is told. A
member with open tasks can't be removed: drain or hand them off first. Every agent commits as `<key>@<instance_name>.aidenhq.ai`.
The board's Agents page draws the team as a parent row (running of its members' parallel slots) over its members, and its
Settings tab edits the team in place: the record's model, effort and `max_parallel` write `teams.<name>.defaults`, a member's
write `teams.<name>.members.<key>`.
A task's repos are only those the code hosts have (the agents org's, the product, the instance, `github_orgs`, the listed repos (`listed_repos`: the Maintainer's and Ship's lists), and `local/…`
repos that exist): a branch, a path or a library named like `owner/name` is none. Weights are each 0 to 10, load at least 1;
a member lists at most 20 repo patterns. The Fleet Steward tunes members' `repos` and the `weights` daily, as reviewed
experiments ([design/settings-changes.md](design/settings-changes.md), Routing tuning).

## Compile and apply

1. `scripts/compile.ts` reads `modules/` and the instance and writes `config/paperclip.yaml` (company, agents,
   routines, labels, MCP servers), `config/apps.modules.yaml`, `compose.modules.yaml`, `config/modules.json` (the
   catalog) and `config/computers.json`. These are generated: edit the module or instance instead.
2. `node scripts/service-base.ts` builds the node services' shared runtime image (`services/service-base`, the `FROM` of every service Dockerfile that declares `ARG BASE=aidenhq/service-base`) when this host lacks it; the apply does it before the service builds. `docker compose up -d --build --remove-orphans` starts the services (`COMPOSE_FILE=compose.yaml:compose.modules.yaml`).
3. `scripts/paperclip-setup.ts` applies the Paperclip config idempotently and writes `config/grants/grants.json`.

`ops/apply-config.sh` runs all of it (see [operations.md](operations.md)).

## Grants and roles

Every tool call to a connection is checked against `config/grants/grants.json`, keyed by the caller's Paperclip agent
id: the tools it may use per connection and its roles. Roles gate a few capabilities (the board's fleet tools, changing an app with an open incident, a module's own checks): a module declares them under `roles.declares` with a description, and an agent holds a role through `roles:` in its definition (`id?` while that module is enabled). Instance agents get none. A module agent may set `delegate_to: [<agent key>, <key>?, app-owners]`: the kernel then
refuses its `task_create` and `task_delegate` to anyone else (`key?` only when that agent is on; `app-owners`: any agent that
owns an app); the Fleet Steward has one. Without one an agent delegates to its direct reports (`reports_to`) and the Engineers,
and the chief of staff (role `kernel.fleet-admin`) to anyone in its company (`delegateIds`, kernel/src/outcomes.ts). After editing `kernel/src/proxy.ts`,
run `node scripts/sync-shared.ts`.

## Apps

An app is always part of a module (official or local): its module's `apps:` entry (fields: `modules/apps-platform/apps-mcp/src/registry.ts`)
is its one definition, beside the agent that owns it (`owner`), its routines and its grants. New apps start from the
`app` kit (`core/modules/library-hub/kits/app/`: its code in its own agents-org repository). An app's code is either in its module's folder (`path:`; deployed from
the applied commit, built in a build box for a local module) or in its own repository (`own_repo:`, with `branch:` and `path:` inside it; deployed from that branch's head like any repo app, with pull request
previews for the agents org's repos). A module app's `repo:` only names where its source is published.

The owner's settings for an app live in `instance.yaml`, never in a module:

```yaml
apps:
  roadmap:
    share: { host: roadmap.example.com, aud: <Access AUD>, default_role: member }   # people reach it through the gate
    panel: Roadmap                                                                  # pinned in the board's nav
```

Compile merges them into the one registry (`config/apps.modules.yaml`, which apps-mcp reads) before the edge, port and
connection checks, and refuses a module that sets `share` or `panel`, an unknown key, or settings for an app no module has
(an app of a module that is off keeps them). `access.roles` (which agents may read the app) stays in the module.

What an app reaches is declared on its entry and shown as authority lines on its module's apply card: `sources` (warehouse
sources it reads), `calls` (connection tools its code calls as the app: `{ <connection>: [tools] }`), `actions` (`{ name,
inputs, does }`: requests people send its owning agent) and `api.reads` (GET path prefixes agents read); a change to who an
app is shared with is a line too. These are declarations: the platform doesn't grant them to the app yet.

An instance still holding the old `apps.yaml` compiles each entry as the app of a local module of its name (or
`<name>-app` when another module has that name), with its `share` and `panel` as the owner's settings, so nothing changes for
its apps; the kernel files the move itself (`scripts/compiler/apps-move.ts`): one reviewed apply that writes those modules and
settings and removes `apps.yaml`. No apply may add `apps.yaml` back.

## The web and apps' pages

- **Web search** is live for every agent's jobs (the kernel's admission). An agent turns it off with `web_search: disabled`
  in its module's or local module's definition (an agent reading private data it must not send out sets that); `cached`
  keeps search but from the cache. Computers inherit both.
- **`web_view(url, screenshot?, width?)`** and **`app_view(name, path?, screenshot?, width?)`** (apps-mcp, read tools):
  every codex agent is granted both explicitly (`apps: [web_view, app_view]`). One renderer
  (`modules/apps-platform/apps-mcp/src/view.ts`): a one-shot container of the computer image (`services/computer/image`:
  agent-browser and its pinned Chrome, the image every agent computer runs, built or pulled on the host by
  `ops/computer-images.sh` on every apply), non-root, `--cap-drop
  ALL`, read-only with a `/tmp` tmpfs, 1 GB / 1 CPU / 512 pids, no mounts, secrets or token, at most two at once, 40 s.
  GET only: no clicks, forms or cookies (`app_view` fails any other method, and sends its identity header to the app's own
  origin alone). It returns the page's accessibility snapshot (agent-browser's, ≤20 KB, fenced as untrusted) and, with
  `screenshot: true`, a PNG of the first screen. The post-deploy render check (`checks.ts`) runs in the same image.
- `web_view` runs on the `aidenhq-computers` network, whose host firewall (`ops/vm/computer-net.sh`) is the SSRF control:
  no LAN, tailnet, host (except the launcher gateway, which refuses without a run token), Docker networks or IPv6.
  apps-mcp also refuses non-http(s) URLs, `user:pass@`, URLs over 2,000 characters and hosts resolving to a non-public
  address. Without that network (no `ops/vm/setup.sh` yet), web_view fails. Each call is logged (caller, url, status).
- `app_view` runs inside the app's own container's network namespace (found by compose labels, like `app_api`) at
  `127.0.0.1:<port of health.url>`; the app needs `health.url` and must run on the local Docker host. Readable like
  `app_status`: open unless the app sets `access.roles`. Interactive browsing (sign-ins, forms) is agent-browser in an
  agent's computer.
- `repo-checkout <org/name> [sha]` in a computer (role `kernel.repo-checkout`): the launcher streams the kernel's code host snapshot of
  that commit (`POST /v1/checkout`: the kernel checks the role and the repo) into `/workspace/repos/<name>` of the caller's
  box. The GitHub fleet org (`github_fleet_org`) only, full SHA (none: the default branch), files only; no token enters the box.

### Quality checks

An app's health URL may return JSON with `checks: [{name, ok, count, sample}]`: rules about its own data it can evaluate
(names: letters, digits, `_ . -`, up to 60; at most 20; `ok` must be a boolean). Health is still the HTTP status alone, so
a failing check never opens an incident or rolls a deploy back; the board's detector raises it as `quality:<app>:<check>`
and the Fleet Steward routes it to the app's owner. A check that can't be evaluated (malformed, the app down) is unknown and keeps
its finding open. Samples stay in apps-mcp: `app_status` shows them to a caller who may read the app. No `checks` field
is the same as an empty list.

## Models and cost

Agents run on the instance's model provider (OpenRouter by default, `modules/models-openrouter`). An agent without its own
`model:` runs the provider's default; a model may also be a role (`role:default`, `role:checker`, `role:advisor`,
`role:vision`, `role:chat`). On OpenRouter the defaults are (an instance can override them):

| Role | Default model |
|---|---|
| Aiden, the Agent Architect and most agents | `~deepseek/deepseek-flash-latest` (high effort) |
| UI/UX Designer (mockups) | `~deepseek/deepseek-flash-latest` at high effort |
| UI Reviewer (screenshot reviews of UI PRs) | `role:vision` (`~openai/gpt-sol-latest`) at medium effort |
| Red Teamer (fewer refusals on offensive security work) | `~z-ai/glm-flash-latest` (high effort) |
| Advisor (`advisor_ask`, and `aidenhq advise` for Engineers: a second opinion at a decision point) | `~openai/gpt-sol-latest` (the core: `amazon/ergo-1.0` at medium, ADR 0030) |
| Engineers (coding jobs in agent computers) | `~deepseek/deepseek-flash-latest`, with a picker of others in `modules/engineering/module.yaml` |
| AI reviewer (Tier 1 approvals) and grader | `~openai/gpt-luna-latest` (medium effort), or `~deepseek/deepseek-flash-latest` (high) for an OpenAI-family requester: never the requesting model's family |
| Chat lane | `~z-ai/glm-flash-latest` |

`ops/setup.sh` creates one OpenRouter key per instance (no limit of its own) when given a management key; with none, the
setup page asks which provider to use. A new install starts working ([design/featureful-start.md](design/featureful-start.md)):
routines and heartbeats run as their modules declare, each routine that needs a connection once it is connected, and every
model call through the gateway stops at the install's spend limit (`spend_day_usd` 50 USD a day, `spend_month_usd` 1000 USD a month; one task
at `task_usd`, 20 USD) until the owner raises it (settings below). Typical daily spend: one owner's full fleet ran about
$30-50 a day before cost tuning. Most agents run on DeepSeek Flash; the expensive part is advisor calls. Raise the
limits accordingly for a full fleet. The board's Costs page shows the real figures. A job on an engine that calls its vendor itself (the Claude plan provider) is not metered per call: the kernel reserves a job budget against the same limits and settles it from the engine's report ([engine-claude](../modules/engine-claude/README.md)). Paperclip shows OpenRouter runs as
unpriced, so Paperclip budgets stay at 0 (any budget pauses the agent at $0); spend is limited in the kernel's gateway.

## Settings reference

Set under `settings:` in `instance.yaml`. The board's Settings (gear in the top bar) edits the general ones, in three groups: You (General, Notifications), Agents (Autonomy, Spend) and System (Updates, Board access, Backups, with a collapsed Advanced row on Board access). A module's own settings are edited on that module's page, never in general Settings: on its feature page where it has one (`board.pages` `settings:`), otherwise on the module's Settings tab. Each row shows the setting's `title`, the comment above it in `module.yaml` as its help and one control; Save files one change to `instance.yaml` (Ask Aiden files it as an apply card). Every setting of an official module has a comment above it in `module.yaml` (compile refuses one without) and a `title` (a short name, at most 40 characters: the row's label and the label on a teammate's "How <name> is set up" card). A setting may also declare `pattern` (an anchored regex its value must match), `min`/`max` (with `whole` and `exclusiveMin` for a number's range: compile, the board's card and the kernel's change check all apply the one rule, `kernel/sdk/src/number-setting.ts`) and `when: { <setting>: <value> }` (it applies, and is shown, only in that mode); a kernel setting may declare `install: true` (written once at install, never shown on the board). `owner_email` constrains setup, it does not rename an existing account: the General page shows the signed-in account's real address read-only, and a change of sign-in email is a new account made with `ops/setup.sh --reset` (docs/setup.md). A module without connections may set a top-level `setup:` for its row on Settings, Connections. A setting a release removed (its value is now fixed in code, or its feature is gone) fails compile naming the key: delete that line from `instance.yaml` (`REMOVED_SETTINGS` in `scripts/modules.ts` lists them). The table lists the settings an owner most often sets; every setting is declared with its comment in `kernel/settings.json` or its module's `module.yaml`.

| Setting | Module | Required | Default | Meaning |
|---|---|---|---|---|
| `owner_name` | kernel | yes | | The owner's name. |
| `timezone` | kernel | yes | | IANA timezone for schedules and the owner's day, for example `Europe/London`: the spend limits, per-day caps, memory dates and daily fleet figures reset at midnight in it. |
| `time_format` | kernel | no | `12h` | How times read to the owner, on the board and in what agents say: `12h` ("8:00 PM") or `24h` ("20:00"). Machine values (ISO timestamps, `wake_at`'s `YYYY-MM-DD HH:MM`, recurring tasks' `HH:MM` input, logs) stay 24-hour. |
| `company_name` | kernel | no | `work` | Retired on the new core (no Paperclip company); ignored. |
| `instance_name` | kernel | no | | Short name of this AidenHQ. Written at install; not on the board. |
| `computers_max` | kernel | no | smaller of RAM in GB / 1.5 and usable vCPUs, 4 to 64 | How many computers agent jobs run at once (1 to 64). Unset, compile takes the smaller of the host's RAM in GB divided by 1.5 and its usable vCPUs, within 4 to 64. |
| `github_fleet_org` | github | no | | The GitHub org the fleet's repositories live in: bare `create-repo` names and `@agents` grants resolve to it. Unset: they live on this server (`local`). A change is the owner's. |
| `github_orgs` | github | no | `[]` | GitHub orgs or users, besides the fleet org, the owner allows: the apps platform builds trusted apps from their repos (private ones through the code host) and `create-repo` creates repositories there at Tier 0. |
| `github_warehouse_coverage` | github | no | `[]` | What the warehouse's velocity data covers (`src_github` PR reviews, comments, files, timeline, size, checks, workflow runs and jobs, releases, deployments, default-branch commits): org or user names (all their repos but forks and archived ones) or `owner/repo`, any owner the sign-in or App can read. Empty: every repo of `github_orgs` and the fleet org. A newly covered repo gets 365 days of baseline rows within the background rate reserve. An owner named here that isn't in `github_orgs` or the fleet org gets velocity data only (no issues or boards). |
| `autonomy` | kernel | no | `off` (`ops/setup.sh` writes `full` for a new install) | Kept on the new core (Settings › Agents › Autonomy; the write record reads it in its own transaction at intent and again at execute, so a save binds the next write). On the new core: `off` = every write, reversible or not, is read by the AI reviewer and, unless the reviewer rejects it, then waits for the owner (the pause switch); `tier0` = a reversible write runs at once and a destructive one is read and, unless rejected, then waits for the owner; `full` = a reversible write runs and the AI reviewer decides a destructive one. Legacy tiers: `off` = every write is the owner's card, the AI reviewer reading Tier 1 first (its reject is final; also the pause switch); `tier0` = Tier 0 runs at once, the AI reviewer only notes its verdict on Tier 1; `full` = the reviewer decides Tier 1. A new install starts at `full`; the reviewer's exit test (`modules/ai-reviewer/scripts/reviewer-eval.ts`) gates every change to the reviewer. An agent's change to it goes to the owner's card after the AI reviewer (`writers: [owner]`). |
| `spend_day_usd`, `spend_month_usd` | kernel | no | `50`, `1000` | The install's spend limit on every model call (agents, check jobs, the AI reviewer, completion checks, CI review, source writers, side chat): USD per day and per calendar month (midnight in the owner's `timezone`), enforced in the kernel's model gateway. Past either, a call gets 402 `cap_reached` and the owner is told once per limit, period and value (no card); the board's header shows today's spend against the day limit. An agent's change to one goes to the owner's card after the AI reviewer, at every autonomy (`writers: [owner]`). |
| `task_usd` | kernel | no | `20` | Kept on the new core (Settings › Agents › Spend; the spend reservation reads it in its own transaction). What an agent's calls on one task may spend, install-wide (a chat or routine task: per owner's day). Past it that task's calls get 402 and the delegator is told once (a wake notice on the parent task, else the owner); admission holds new jobs on it. Raising it is the owner's. |
| `ci_review_model` | ci | no | `~deepseek/deepseek-flash-latest:high` | The template's code review (codex review): `<OpenRouter id>:<effort>` (minimal, low, medium, high, xhigh), handed to the job with its CI token; a sensitive PR (risk tiers, `code_review` rules) runs one effort higher. Used when the active provider lists the model; otherwise the job runs the provider's default pick. |
| `auto_update` | kernel | no | `on` | Release installs only (`release:` in `instance.yaml`, from the official distro repo): `on` verifies a newer release and installs it at night (02:00-05:00 in `timezone`), rolling back if its health check fails; `off` tells the owner, who installs it with Update now. An instance that pins `product:` by hand never updates itself. [design/release-updates.md](design/release-updates.md) |
| `backup_repository` | kernel | no | | Retired on the new core (no scheduled backups; the Backups page is gone); ignored. Legacy: Off-host backup: a restic repository URL, for example a Hetzner Storage Box at `sftp://u12345@u12345.your-storagebox.de:23/aidenhq`. Set, `ops/apply-config.sh` installs `aidenhq-backup.timer` (nightly at 03:00 UTC), which runs `ops/backup-offsite.sh`: `scripts/backup.sh --plain`, then restic with the vault ciphertext, `.env`, `compose.override.yaml`, `config/` and the notes vault; it keeps 7 daily, 4 weekly and 6 monthly snapshots. The password is the vault secret `restic_password` (keep a copy off the host); the host user's SSH key must be authorised on the target. Unset, the timer is removed. |
| `whatsapp_exclude_chats` | whatsapp | no | `[]` | Chat JIDs (a person's or a group's WhatsApp address) never stored or triaged. |
| `whatsapp_decide` | whatsapp | no | the same default `channel-telegram` uses for `telegram_decide` | Which approval cards the Aiden WhatsApp group may decide (the kernel's generic `<channel>_decide`). |
| `slack_events` | slack | no | `socket` | How Slack's events reach `slack-live`. `socket`: Socket Mode from your own Slack app (the board's setup makes the app and takes its tokens). `http` (hosted): Slack posts signed events, the `/aiden` command and interactivity to `https://<domain>/slack/events`, the one Connect saves the bot, and none of Socket Mode's setup shows ([slack](../modules/slack/README.md#hosted-slack-over-http-slack_events-http)). Set once at install. |
| `slack_post_channels` | slack | no | `[]` | Slack channel ids agents may post to with `slack_post` (the tool must also be granted); a post to any other destination, a DM included, is raised on its card for the AI reviewer. Channel ids only. |
| `notify_fyi` | owner-channel | no | `send` | `notify` messages of `kind: fyi`: `send`, or `mute` (they still land on the board's chat; returns reason `muted` when nothing else got them). `decision`, `done` and `alert` messages are never muted. Set on the board's Notifications page. |
| `notify_transports` | owner-channel | no | `[slack, channel-telegram, channel-push, whatsapp]` | The channels an owner message (and each new approval card) tries, in order: the first one set up that delivers it gets it (the one the owner last wrote from in that chat goes first; a silent channel, `providers.channel.silent`, goes last for decisions and alerts). |
| `owner_email` | kernel | yes | | The owner's email address: the only board account `ops/setup.sh` can make the owner's ([setup](setup.md#board-accounts)). With `edge`, the owner's account (like every admin account) is an admin of every shared app; the email alone grants nothing at the gate. |
| `exposure` | kernel | no | `tailscale` | How the board is reached, and so what the host firewall (`ops/vm/public-fw.sh`) opens on the public interface ([access](design/access.md#exposure-modes)): `public` = HTTPS on the host's public IPv4 through Caddy (tcp 22, 443, 8446, and 8447 only while a module door exists: the board on 443, sign-in on 8446, the module door on 8447; port 80 stays closed; `AIDENHQ_PUBLIC_IP` in `.env`, `scripts/front-door.ts`), `tailscale` = the tailnet (tcp 22, udp 41641), `cloudflare` = a Cloudflare tunnel that dials out (tcp 22) on the owner's `domain`: the board and its sign-in at `board_hostname` and `admin_hostname` behind password and authenticator with no Cloudflare Access, My apps, the module door at `door.<domain>` and app doors at `<app>.<domain>` (`scripts/edge.ts`), `local` = loopback, reached through an SSH tunnel (tcp 22), `gateway` = a hosted instance behind its platform's ingress: the gate is the one target, passing the instance's host to the kernel's admin listener and the board and opening app doors at `AIDENHQ_APPS_HOST` ([hosted](design/hosted.md#the-way-in-the-gate)). Unset is `tailscale`; `ops/setup.sh --exposure public|tailscale|cloudflare|local` writes the mode into `.env` and renders the firewall (a rerun with another mode switches it); `cloudflare` takes `--domain <domain>`: setup makes the tunnel from one Cloudflare sign-in link and writes `domain`, `board_hostname`, `admin_hostname`, `app_login: password` and `edge` (below). Compile writes it to `config/exposure` (and `config/module-door`, 8447's flag), and in `public` also `config/Caddyfile` and the `caddy` service. |
| `login`, `oidc_issuer`, `oidc_client_id`, `oidc_owner_subject`, `oidc_redirect_uri`, `oidc_require_mfa` | kernel | no | `accounts` | How the owner signs in to the board. `accounts`: the board's own accounts (password and an authenticator). `oidc`: one identity provider ([access](design/access.md#oidc-sign-in)), bound to `oidc_issuer` and the owner's `oidc_owner_subject`; its client secret is the vault secret `oidc_client_secret` and the provider must list `oidc_redirect_uri` (`https://<sign-in host>/auth/oidc/callback`). With `oidc` there is no password, authenticator or other account; compile refuses it without the four required ones. `oidc_require_mfa` (default `true`): the ID token must record a second factor (`amr` beyond `pwd`, or `acr` above 0), so a sign-in that fell back to a password never opens the fully enrolled owner session; turn it off only for a provider that offers MFA but records nothing. The token endpoint's client authentication follows the issuer's advertised method (`client_secret_basic`, Okta's web-app default, unless only POST is offered). |
| `domain` | compile | with `exposure: cloudflare` | unset | The zone on your Cloudflare account everything is served under, one label deep (Universal SSL covers one level). Written by `ops/setup.sh --exposure cloudflare --domain`; with it `scripts/edge.ts` adds the module door at `door.<domain>`, app doors at `<app>.<domain>` and one `*.<domain>` ingress rule to the gate (needs `app_login: password`, `edge`, `board_hostname` and `admin_hostname`). Other modes refuse it ([access](design/access.md#cloudflare-everything-on-the-owners-domain)). |
| `board_hostname`, `admin_hostname` | compile | with `exposure: cloudflare` | unset | The board's and the kernel's admin sign-in listener's hostnames on the Cloudflare tunnel (setup writes `board.<domain>` and `signin.<domain>`): set together, two distinct lowercase DNS names, with `edge`, in `cloudflare` exposure only. `scripts/edge.ts` routes them to `127.0.0.1:3121` and `127.0.0.1:3120` ahead of the gate's rules and refuses one an app, My apps or preview host already uses. On the new core both are retired: one listener and one origin serve the board and its sign-in, and the board is always `board.<domain>`, so the cutover drops a carried `board_hostname`/`admin_hostname`. |
| `edge` | compile | no | off | Shared access ([setup](setup.md#shared-access-apps-for-people-beyond-the-tailnet)): `{ team_domain: <team>.cloudflareaccess.com, tunnel_id: <tunnel UUID>, my_apps: { host, aud } }`. Turns on the gate and cloudflared. `previews: true` also serves shared apps' PR previews at `pr-<n>.<share.host>` with each app's own access ([access](design/access.md#pull-request-previews)): a wildcard DNS record, certificate and Access domain `*.<share.host>` per shared app. `my_apps` is the gate's page listing the apps a visitor may open (optional with `access`; required with `password`, where it is also the one sign-in host); `aud` is its Access application's tag. `team_domain` and every `aud` may be left out only with `app_login: password`. With `app_login: header-jwt` there is no `tunnel_id` or `team_domain`; instead `identity: { header, issuer, jwks_url, auth_method? }` (the front door's token: a lowercase header name, https issuer and JWKS URL, optionally the one `auth_method` claim to accept) and `front: { address, port }` (the tailnet IPv4 address in 100.64.0.0/10 and port, 1024-65535, the gate also listens on), and every host needs its `aud`. Changing it is a Tier 2 apply. `test_user: { email, apps }` names one non-owner account and the shared apps an agent holding role `kernel.app-tester` may sign in as on its own open task (read-only, or the Red Teamer's page-level `app_page_canary` submission) ([access](design/access.md#test-user-sign-in)); without it nothing mints a test session and no test listener serves a page. |
| `app_login` | apps-platform | no | `access` | How visitors sign in to shared apps (with `edge`). `access`: Cloudflare Access on every gate host; the token's email is mapped to the AidenHQ accounts (a disabled account is refused; an admin account is an admin of every shared app). `password`: the gate signs people in with their AidenHQ account through the kernel's sign-in listener (127.0.0.1:3129); a host that still has an `aud` needs Access too. `header-jwt`: the gate trusts a front door's signed identity header (for example Depoly's `x-depoly-identity`, ES256, per-host `aud`) reached over the tailnet at `edge.front`, with no tunnel or cloudflared and no public inbound port ([access](design/access.md#app-login-modes)). In every mode each app's admins set its roles on the my-apps host's Access page (see [App access](#app-access)). |
| `history_projects` | jira | no | `[]` | Jira project keys whose history to backfill once (for quiet projects the live sync's 30-day window misses). Each project is read back 365 days, resumably, as baseline rows (hidden from `source_new` unless `include_baseline`, visible to `warehouse_query`), and never again; a newly listed project is picked up on the next pass. |
| `atlassian_mcp_url` | jira | no | Atlassian's v2 MCP URL | Atlassian's remote MCP server. |
| `product_repo` | warehouse | yes | | `owner/repo` of your AidenHQ product checkout; the warehouse app is built from it at the pinned commit. A module app never fetches from this repo: its source is the host's own product checkout, so its org need not be in `github_orgs`. An app that is not a module app and uses this repo is still held to `github_orgs`. |
| `search_summaries` | warehouse | no | `off` | Task search (docs/design/task-search.md): `on` has a cheap model write a short summary and tags for each task whose content changed, which keyword and meaning search read too. Spend goes through the gateway under the install's limits. |

## App access

Design: [design/access.md](design/access.md).

- **Who may open an app and with which role:** `password` mode takes an enabled account; `access` mode takes everyone the
  Cloudflare Access policy admits unless their account is disabled. Roles, defaults, admins, the Access page and in-app
  requests are in [access](design/access.md#per-app-roles) and
  [In-app requests and roles](design/access.md#in-app-requests-and-roles); what an app must do is
  [What a shared app must do](design/access.md#what-a-shared-app-must-do).
- **In-app asks, actions and feedback:** one intake (`POST /.aidenhq/ask`) for every gate-fronted app: an ask or a declared
  action (registry `actions: [{name, inputs, does}]`) goes to the app's owning agent's fast lane (it needs a `chat:` block), an
  access request to the App builder, a feedback signal to the owning agent's routine through the `app.feedback` event
  ([access](design/access.md#in-app-requests-and-roles)). `api.reads` (GET path prefixes) is the app's read API any agent
  with apps read may query with `app_query`. `api.callers` entries may be `{agent, paths}` to narrow one caller's paths:
  a bare path is a prefix (any method, anything below it), and `METHOD /path` with `{name}` for one segment names one exact
  route (`GET /api/agent/intake`, `POST /api/agent/intake/{reference}/decision`). The app's own `api.paths` stay prefixes.
  `api.member_paths` (plain prefixes, empty by default) widens only an object-form caller, and only within that caller's own
  `paths`: a member-role call may reach `api.paths` or a public `member_paths` prefix. Admin calls stay limited to `api.paths`;
  a plain-string caller already reaches every route.
- **Data:** `data/kernel/auth/auth.db` (`app_roles`, `app_defaults`, `app_requests`, `app_access_log`), keyed by app name and
  exported to the gate in `data/gate/accounts.json`. An app that leaves `gate.json` takes its rows with it within a
  minute. A block or demotion returns only once the gate's file has it.

## Host-side `.env`

Copy `.env.example` to `.env`. It holds host paths and endpoints, never agent-editable values:

- Identity and paths: `PUID`/`PGID`, `AIDENHQ_SECRETS_DIR` (the vault view), `AIDENHQ_DATA_DIR`, `AIDENHQ_INSTANCE_DIR`.
  The Paperclip image only runs as uid 1000, so the AidenHQ user's uid must be 1000; `ops/setup.sh` refuses an install
  whose service user has another uid.
- `AIDENHQ_INSTANCE_REMOTE`: a local instance repo's bare repo (`ops/setup.sh` makes it), which codehost-local serves.
- Apps: `DOCKER_GID`, `WORK_COMPANY_ID`, `APPS_URL_BASE` (apps are served at `<base>:<port>`: the apps node's address,
  `https://<APPS_TS_HOSTNAME>.<tailnet>.ts.net`), `APPS_TS_HOSTNAME` (the apps' own tailnet node, default `aidenhq-apps`).
- Meetings: `TRANSCRIPTS_DIR`, `VAULT_DIR`, `VAULT_FOLDERS`, `KNOWLEDGE_BASES`.
- Connection endpoints: the legacy `SLACK_CLIENT_ID`. Leave one empty to skip that connection. Jira's, Primer's, Glean's and
  Grafana's addresses are asked for on their Connect (a sign-in's `secrets`, saved into the vault with no apply), and Slack's
  client id on its setup flow (`#/setup/slack`); a `SLACK_CLIENT_ID` is read only while that value is empty.
  ClickHouse's address is fixed (`clickhouse_mcp_url`, ClickHouse Cloud's by default): its Connect asks for nothing.
- Board: `BOARD_ALLOWED_HOSTS`, and the second listener's (3121: behind the front door, `tailscale serve` today;
  signed-in admins only) `BOARD_LAN_BIND`, `BOARD_LAN_PORT`, `BOARD_LAN_HOSTS`, `BOARD_LAN_URL`. It stays on loopback:
  it trusts `X-Forwarded-Proto` from whoever reaches it. Only a LAN-only VM in `local` exposure with
  `AIDENHQ_PUBLIC_IF=none` may publish it on the LAN; `scripts/verify-security.sh` fails it anywhere else. An https
  `BOARD_LAN_URL` is where a sign-in whose vendor takes it (board.signins `redirect: register`, `preregistered`, `https`)
  returns, from a request that reached the board by that name; the others return to `http://localhost:3121` and are pasted back; a module contributing board.signins may pass it to its service (`${BOARD_LAN_URL:-}`) as its allowed redirect, and one contributing board.setup_flows (a chat message links back to the board) may pass it so an in-app `#/route` link resolves to the board's own address.
- Host firewall: `AIDENHQ_PUBLIC_IF`, read by `ops/vm/setup.sh` with `settings.exposure` (default: the default-route interface; see
  [operations/migrate-host.md](operations/migrate-host.md#2-the-new-host-what-reaches-it-from-the-internet)).
- `PAPERCLIP_DISABLE_SIGN_UP` (unset means closed; `.env.example` opens it for the first account), `TELEGRAM_TASK_URL`, `COMPOSE_FILE`.

## Job settings

The kernel runs every agent's job (`kernel/src/jobs.ts`; the `dispatch` module turns wakes into jobs) and reads the optional,
untracked `config/runner.yaml` at start for its tuning: `work_dir` (default `~/aidenhq-work`), `state_dir` (default
`~/.local/state/aidenhq-runner`, which holds the job logs and the jobs' engine homes: live state, despite the name), `timeout_minutes` (per job, default 60; `ops/setup.sh` writes it
from `TIMEOUT_MINUTES`) and `gateway.url`. Which organizations agents may push and open PRs in is the instance's
`github_orgs` (`instance.yaml`), enforced by the code host (`modules/github`).

The release train (a fixed 60-minute batch window; `modules/github/service/src/train.ts`) writes
pin bumps in code. A green merge to the product opens one task, "Pin bump: this instance's product", that lists the merges
it carries; once the window from the first of them has passed, the train files one apply card moving `product:` to the
product's green tip (the official modules are its own `modules/`). The card is the AI reviewer's (Tier 1, raised as usual for
new authority). Each target has one bump in flight at a time; merges after it collect in the next task, which files once it
is over. A bump that is rejected, expires or fails is closed with the reason, and only a newer merge files the next one (a
reverted pin is never re-bumped on its own). Every poll also sweeps the open tasks of the train's own `release:instance:`
source family, so a bump filed by a process that is gone is settled from its
card instead of staying open forever. An agent waiting for a merge to go live blocks on the task that lists its merge commit, or waits with `task_wait` `on` the PR
(`{ref, until: "deployed"}`) or its merge commit (`{sha, until: "deployed"}`): the wait is made due once a good generation carries it (`kernel/src/idle.ts`).

Every Engineer runs `codex-openrouter` (Codex on OpenRouter models through the model gateway) in its agent computer; the
model is the agent's `model:` (or the task's override), the effort its `reasoning_effort:` (low, medium, high, xhigh, max;
`max` is DeepSeek's top effort on OpenRouter, which Codex passes through as is).
Design: [codex-openrouter engine](design/codex-openrouter-engine.md). Other example files in `config/` (`routing`, `system`) configure ops-mcp.
