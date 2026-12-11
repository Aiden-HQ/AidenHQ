# AidenHQ

## What this codebase does
- Self-hosted platform that runs AI agents (chief of staff Aiden, crews, Engineers) on one host, reached through Telegram, Slack or a web board. One kernel (TypeScript on Bun) on one Postgres 18 (`core/`).
- `core/src/<area>/` is the kernel: store, identity (Better Auth), policy and the write record (`policy`, `writes`), the durable engine, the module host (`modhost`), the sandbox gateway and launcher client (`sandbox`), sources, settings, the Board API (`board`), the apps registry (`apps`) and the updater (`updater`).
- Agents run as Codex turns inside gVisor agent computers started by the launcher (`core/launcher/`). A box holds only its own token and mounted workspace; the kernel's gateway meters every model call.
- `core/modules/*` holds the official modules (agents, connections, channels, the GitHub code host, code review, Ship, the security scanner, the apps platform and its gate). Their code runs in `bwrap`-sandboxed workers under the kernel's supervisor; `core/modules/*/adapter/` are foreign-runtime adapters (Telegram, WhatsApp) in their own images.
- `core/web/` is the Board web. The kernel serves the Board API, web, module pages, vendor sign-in callbacks and `/mcp` on one listener (`core/src/board/`).
- `deploy/helm/core/` is the hosted chart; the same updater engine runs as the host pod on Kubernetes (`core/src/kube/`).
- Ingress families: HTTP (the Board listener, the gate's visitor, app and test doors, the updater's private API, the launcher's control and box servers), the owner MCP (`/mcp`, OAuth bearer), the operator kill switch (`core/src/ops/routes.ts`, bearer `ops_key`), module host calls over a local socket, agent tool calls (every one through `policy.authorize`), cron-like schedules and source polls, and the CLI (`aidenhq` verbs, `aidenhq-updater`). No inbound GitHub or Slack webhooks: sources poll or hold an outbound socket.

## Auth shape
- Owner sign-in is Better Auth in the kernel (`core/src/identity/`): password, TOTP and backup codes, or OIDC (`login: oidc` closes the password, TOTP and first-run doors). One session class: a cookie for the Board, an OAuth access token for the owner's MCP clients. Device decisions use a paired device key (`ahqd_`).
- Run credentials are HMAC tokens bound to a row and a fence (`core/src/identity/tokens.ts`): agent tokens (`ahqa_`, valid only while the attempt runs at that fence), module worker capability tokens (`ahqm_`, per worker generation), sandbox tokens (`ahqs_`, per box id and generation) and invites (`ahqi_`). Each MAC covers its own prefix or domain string, so one kind never verifies as another.
- Module workers hold no credentials. Host calls are checked against the worker's current capability token and a live invoke (`core/src/modhost/`). A request carrying a connection credential may only read; the signed write executor (`core/src/modhost/executor.ts`) sends writes with the credential held in the kernel.
- Secrets are sealed rows of `core.secrets` under one master key (`core/src/modhost/vault.ts` is the module-facing side).
- Gate (`core/modules/apps-platform/gate/`): holds no state; the visitor door, app door (the only way an app reaches the kernel, with the gate secret) and test door. Visitor identity is signed per request and inbound identity headers are stripped.
- Operator routes (`core/src/ops/routes.ts`) check `ops_key` with `bearerIs` (timing-safe); with no key every call is refused.

## Threat model
- A prompt-injected or misbehaving agent exceeding its grants: `policy.authorize` before every tool call, the write record and its digest-bound decisions, signatures appended in code, and untrusted text fenced (`fence` in `core/sdk/src/fence.ts`).
- Module code reaching host secrets or the network: the `bwrap` sandbox (no network, cleared environment, schema-confined database login) and the net policy that refuses private, link-local and metadata addresses on the resolved socket address (`core/src/modhost/netpolicy.ts`).
- An internet visitor reaching the front door or gate: password plus TOTP, sign-in lockouts, origin checks on writes.
- Confused deputy between agents, modules and boxes: tokens bound to attempt, worker generation or box generation, and grants resolved in the kernel.
- Escape from agent computers into host secrets or the Docker socket: the launcher decides each box's mounts, and boxes sit on a bridge network with no traffic between them (`core/launcher/computer-net.sh`).
- Token leakage: a box never holds the GitHub token (the kernel pushes for it); vendor errors and logs are redacted (`core/src/modhost/redact.ts`).
- Shared-app cross-talk: preview hosts, host-only cookies and identity tokens scoped per app.

## Project-specific patterns to flag
- HTTP handlers on the Board, gate, updater or launcher listeners with no session, bearer or token check.
- Secret or token comparison with `===`, `==` or `!==` instead of `timingSafeEqual` (see `bearerIs`, `core/src/identity/tokens.ts`).
- Trust in `X-Forwarded-For`, `CF-Connecting-IP` or identity headers without the proxy secret.
- Writes that bypass `core.writes` (a vendor call outside the executor), or GitHub calls from agent-facing code outside the code host module.
- Tool or connection answers returned to agents without `fence`.
- New host functions or op namespaces (`registerHostFn`, `registerOpNamespace`) without the capability check, and launcher routes that mount secret folders, the data folder or the Docker socket.
- Module code that takes the caller or workspace from arguments instead of the host call's bound invoke.
- Unbounded body reads and unbounded SQL built from module-declared tables or views (they are validated before any SQL).

## Known false-positives
- `core/modules/*/adapter/` packages and `core/sdk/` are MIT and carry their own copies of small shared files, synced by `scripts/sync-shared.ts`.
- Unauthenticated by design: health and readiness routes, the JWKS and OAuth discovery routes, and the vendor sign-in callbacks (each is bound to a single-use `state` an owner's page made).
- Loopback and private-network listeners (the launcher's control server, the gate's app and test doors) are reached only by host processes and boxes; their route credentials are the box or gate secrets.
- Agent tool calls are checked against their grants by `policy.authorize` before they run; the autonomy setting and the AI reviewer then decide each write.
- Sign-in passwords are verified by Better Auth's own `verify`, not by code here.
