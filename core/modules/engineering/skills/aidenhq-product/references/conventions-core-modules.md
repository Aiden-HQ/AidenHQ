# Conventions: core, modules and the board

The core's rules for the SDK, capabilities, the module sandbox, executors, the Board contract and module pages. Read it with [conventions-code.md](conventions-code.md) (rule ids and how to
cite them) for any change under `core/` that touches them; the other areas are `conventions-core-*.md`.

- **[R:core.connection-status]** MUST: a connection's status lives in one row of `core.connections`, written only by
  `reportStatus` (which appends `connection.status`), and "what to do" is derived once by the pure `connectionView`. Every
  surface (Connections, the banner, Get started, the owner MCP) reads that row. A vendor that fails to answer twice in a row is an
  outage (`problem` with `outage_since`, opened and cleared only through `reportHealth` in observation order); a failed refresh
  or a 401 makes it `needs_connect` only when the vendor refused the sign-in. Enforced by: `core/test/flows/connection-status.test.ts`, `core/test/flows/connection-health.test.ts`.
- **[R:core.modules-through-sdk]** MUST: module code reaches the kernel only through the SDK (`core/sdk`, `@aidenhq/core-sdk`)
  and the host calls it declares, never `core/src` or `core/test`: the host runs it as a separate, sandboxed worker.
  A module's own tests may import the kernel and its fixtures. Enforced by: `.dependency-cruiser.mjs` (`modules-through-sdk`).
- **[R:core.module-capabilities]** MUST: module code holds no ambient credential. Every host call carries the worker's current
  capability token and names a live invoke on that worker, before its deadline and not cancelled; it then acts with
  the kernel's record of that invoke (module, attempt, bound connection and account), never values the worker names,
  and only through a function the module declares. Enforced by: `core/test/flows/modhost.test.ts`,
  `core/test/flows/module-api.test.ts`.
- **[R:core.module-sandbox]** MUST: every module worker, official or third-party, and every third-party build runs only in
  the `bwrap` sandbox, with no network and no vault, kernel data directory or kernel `/proc` in its view; where the
  sandbox can't start on Linux, module code is refused, never run unsandboxed. Enforced by:
  `core/test/flows/modhost.test.ts` (the sandbox tests, which fail on Linux without `bwrap`). See ADR 0014.
- **[R:core.writes-through-executor]** MUST: module code never sends a mutating vendor request with a credential: a
  credentialed host request may use GET or HEAD, a declared read POST or a named GraphQL query document, and every
  mutation is planned and sent by the kernel's write executor. Enforced by: `core/test/flows/module-api.test.ts`.
- **[R:core.module-powers]** MUST: every module power is a declaration the core loads generically: agents, grants, routines,
  recipes, skills, prompts, labels and points become rows in the module revision's own transaction, and no module's
  name appears in kernel code. A local or third-party module has exactly an official module's powers, granted by the owner
  at install, except owner identity (`OWNER_IDENTITY_ONLY` and owner notices: `TIER.mayAttest`, `TIER.ownerNotices`) and
  third-party isolation (own worker, sandboxed build, kernel-made credentialed calls: the other `TIER` flags). The install,
  update and share dialogs show the effective access (the install run and rolled back), and a publish that would hand out
  more than the owner was shown is refused until reviewed again. Enforced by:
  `core/test/flows/declarations.test.ts` and the `no-module-name-lookup` lint.
- **[R:core.module-retention]** MUST: a module's log-like table (event receipts, run history) declares its age limit in its
  manifest: `retention: [{ table, time_column, days }]`, up to 10 entries, with `migrations: true`. `table` is in the
  module's own schema and `time_column` a `timestamptz` column of it (a module that lacks one adds it in a migration, with
  an index); a module refused at load when it is not. The kernel's hourly retention pass deletes rows older than `days`
  in batches of 2,000 (at most 50 batches per table per pass) on the module's own login, so a module writes no pruning
  of its own. Choose `days` past the longest reader of the table: an event receipt (the position of a delivered event)
  is read only while the event log still holds the event (`LOG_DAYS`, 14), so receipts declare 21. Domain state
  (findings, adoptions, runs a page shows) is not retention, except the rows of a record that ended (a closed PR, a replaced
  verdict or pass): they age out by an end time that stays null while the row is live. Enforced by: `core/test/flows/module-ticks-worklist.test.ts`.
- **[R:core.adapter-signed-sends]** MUST: a foreign-runtime adapter (a process holding a vendor session that can write as the
  user) runs a write only with the kernel's Ed25519 `SendAuth` for exactly that call: its connection, tool, effect key
  and arguments' digest, unexpired, and for a signed tool the agent signature its signed field must close with. Every
  write handler goes through the SDK's `adapterGuard`, which claims the effect key in the adapter's own ledger before
  the vendor call, so a replay, a duplicate or a restart never calls the vendor twice and a send cut off mid-call stays
  `unknown`. A write approved for one account is refused once the adapter is signed in as another (`SendAuth.account`), and an
  adapter that sends as the owner's own account paces its actions (`sendPacer`: 30 an hour, one per chat per 10 s). Adapters hold
  only the public key and their own session; every call carries the adapter's own bearer. An adapter whose vendor pushes
  (a chat account) keeps a durable queue of normalized updates (`updateFeed`) that its module's source reads as a token
  cursor through a `named` tool; the read with `after` is the acknowledgement, so rows go only after the kernel committed.
  Enforced by: `core/test/restart/signed-send.test.ts`, and each adapter's signed-send test (over its real server).
- **[R:core.one-executor]** MUST: every vendor write, whatever its origin, is sent by the module host's one executor. It
  re-reads the write row, recomputes its digest, checks a signing tool's field against the signature recorded at
  intent (`core.writes.signed`), then sends exactly the stored request with the row's own connection and account. Once a
  request may have left, only a documented no-effect rejection (a 401 or 403, a JSON-RPC parameter error, the
  connection's `no_effect`, or a plan request's `expect` read-back that proves the write left nothing) is `failed`; anything else is `unknown`, and a re-created MCP session never replays a write.
  A module's own write tool is recorded with a kernel receipt (`core.module_receipts`), which proves it after a restart.
  Enforced by: `core/test/flows/executor.test.ts`, `core/test/flows/executor-http.test.ts`, `core/test/restart/hung-worker.test.ts`.
- **[R:core.sends-declared]** MUST: every write and destructive tool declares exactly one send: `signs` (the field the kernel
  signs; a list when a tool carries more agent text, such as a review's line comments), `none` or `refuse`, each with its reason. A vendor tool whose signed field, existence or read hint changes
  upstream is held off (`core.tools.drift`: never offered, refused by `authorize`) with the connection's problem naming
  it, and is never called unsigned. Enforced by: `core/sdk/test/manifest.test.ts`, `core/test/flows/executor.test.ts`.
- **[R:core.board-contract]** MUST: every Board JSON route is one row of `ROUTES` in `core/src/board/contract.ts`, keyed
  `"METHOD /path"` with its credential, bounds and Zod input and output; `core/src/board` binds each key to its handler with
  `on(key, …)`, and the routes that answer with their own Response (streams, frames, OAuth) stay outside the table. The gate parses both and returns a refusal whole (`{ code, why, subject?, value?, rev? }`)
  at its status. Each credential keeps its own check: the session cookie (plus the JSON and same-origin check on
  mutations), the owner MCP's bearer for `/mcp` only, the paired device key, or a route's own single-use state. Reads are
  SQL over the core tables; every write goes through its owning entry (`work`, `writes`, `settings`, `identity`). The
  owner MCP's tools are adapters over those routes, called by key in process (`via: "mcp"`), and every string they return that the kernel can't
  prove its own is fenced. The web imports only the contract, type-only (dependency-cruiser `web-contract-only`), and calls a route by its key.
  Enforced by: `core/test/flows/board-auth.test.ts`, `core/test/flows/board-api.test.ts`,
  `core/test/flows/owner-mcp.test.ts`.
- **[R:core.live-updates]** MUST: the Board's live view is one SSE stream per tab relaying `events.log` positions as view
  names (ids only), from one `LISTEN events` per process. A reconnect resumes from `Last-Event-ID`; a pruned gap or an id
  past the head sends `reset` and the client refetches. A stream ends when its session does. Live chat text is a second,
  per-task stream; the journaled reply is the final rendering. Enforced by: `core/test/flows/board-sse.test.ts`.
- **[R:core.page-sandbox]** MUST: a module page is served only in the sandboxed frame with the exact CSP in
  `core/src/board/pages.ts`, and calls only the tools its page declares; a page's write or destructive tool is
  an owner write with a receipt, and a page's settings proposal is inert until the owner saves it, limited to the page's
  own keys. Enforced by: `core/test/flows/board-pages.test.ts`.
