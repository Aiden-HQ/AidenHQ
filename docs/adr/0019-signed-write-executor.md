# ADR 0019: One signed write executor, the kernel's MCP client and the tool catalog

Status: accepted (2026-12-06)

## Context

Today a vendor write leaves through whichever service holds the vendor's token, and a signed send rests on optional
metadata. The core rebuild keeps credentials in the kernel (spec 4.13) and signs every send in code (spec 11.2). Phase 1
gave the write record its ports (P1-1 `Executor` with `unknown`, P1-2 `ToolPorts`, P1-3 the runtime slots, P1-4 writes
with no attempt). Phase 3a fills them from the module host.

## Decision

- **One executor** (`core/src/modhost/executor.ts`) serves every connection of the module host's workspace, chosen by
  the connection's `transport.kind`. Every transport first re-reads the write row by id, recomputes the digest over
  `{ connection, tool, account, args, rendered }`, and checks a signing tool's field with `endsSigned` (MIT, in
  `@aidenhq/core-sdk`) against the exact signature recorded at intent in `core.writes.signed`. The template can change
  between intent and send (it becomes a live setting), so the recorded signature, not today's template, is the one
  checked. An owner's own action carries the owner's words and is not signed.
- **Transports.**
  - `mcp`: the MCP SDK's `Client` over its Streamable HTTP transport (`mcp.ts`), one session per (connection, account).
    Its `fetch` is the net policy with the kernel-held credential, and it keeps each call's wire record (did the request
    reach a socket, the reply, the status, the size), so the outcome comes from the wire, not the SDK's errors: a write
    tells `not_sent` from `lost`. The SDK's server stream (GET) and redirects are refused. A session the server ended
    (404) is re-created and the request sent once; a lost read is retried once on a new session; a lost write is never
    sent again.
  - `worker`: the module's own write tool, invoked with the write's attempt, binding and effect key. The answer is
    recorded with a kernel receipt in `core.module_receipts`, which module logins cannot write; `status` proves the
    write from it after a restart, and a receipt already there is the result. An answer `{ ok: false, ... }` whose words
    match one of the connection's `no_effect` patterns is a refusal that changed nothing: the write is `failed` with the
    module's words, never `delivered`; any other answer stands as delivered.
  - `adapter`: the foreign-runtime adapters' client (Task 8), injected; absent, the write fails before sending.
  - `http`: planned requests. The module's `plan:` turns the signed logical args into requests (or a `webpush`); the
    kernel's `plan-check.ts` decodes each with the tool's declared `verify.format` (json, form, MIME through
    `postal-mime`, or the `webpush` rendering) and checks recipient, content and fixed fields against the signed args, the
    header allow-list and the connection's hosts. A mismatch is a `Refusal` and nothing is stored. At effect time the
    executor sends the stored requests in order with the credential, no worker involved. A `$ref` (`"<index>#<pointer>"`)
    in a path segment or a whole body value takes an earlier response of the same write. A `path_token` connection's plan
    writes `<token>` where the token goes (`/bot<token>/sendMessage`); the executor fills it at send time, and redacts
    the token from every vendor error it records. Each stored request names its destination (the path is bound to the
    connection's base at intent). A `webpush` names a subscription in `core.push_subscriptions` and goes out on a
    connection with `auth: none`; it is encrypted (RFC 8291, `web-push`) and its VAPID header (RFC 8292) signed from the
    vault's `vapid.json` at send time, from the kernel's own endpoint and keys, so a retried intent hashes the same and no
    key is stored with a request. A plan has one time budget (10 minutes), under the reconcile threshold.
- **Delivery.** Once a request may have left, only a documented no-effect rejection is `failed`: a 401 or 403, a
  JSON-RPC `-32602` or `-32601`, or the connection's declared `no_effect` pattern. Every other error after sending is
  `unknown`, because a vendor may act before it reports an error. For `http`, the same holds for the first request;
  once any request has left, every trouble is `unknown` and the outcome lists the sent indexes. A plan whose first request is its one idempotent write may then carry GETs with `expect` (a list in each JSON answer must hold `includes` and, when given, not `excludes`): the read-backs after that write, one per thing it wrote (a batch restore reads back one thread at a time; a trash reads every targeted message back). No write may follow a read-back, so each GET proves the whole write before it; the plan holds at most 201 requests (one write and 200 read-backs). A read-back without `excludes` whose list lacks `includes` proves the vendor answered success and changed nothing, so the write is `failed`. With `excludes`, only a set of read-backs where every one lacks `includes` and still holds `excludes` proves the write left nothing (`failed`); a read-back showing the change only in part, a mix of applied and no-effect targets, or an answer with no such list leaves it `unknown`.
- **Tool ports.** `prepare` refuses a `refuse` send, a disconnected connection (naming the fix) and arguments that fail
  the stored schema, resolves the account of an `accounts: many` connection, and runs the module's `hook:args`. `read`
  runs the transport, the module's `hook:result` and the 1 MiB cap. Results are not fenced here: the loop fences every
  result of a tool whose `core.tools.fenced` is set, which the loader fills from `returns`.
- **Catalog and drift.** `tools/list` (MCP) and `hook:tools` (code connections) fill `core.tools.description` and the
  normalised `input_schema` at start and every 10 minutes; MCP lists are kept in `core.connections.tools_seen`. A vendor
  tool that is gone, no longer takes its signed field as text, or no longer says it only reads while tagged read gets
  `core.tools.drift`: the loop never offers it, `authorize` and the executor refuse it, and the connection's problem
  names it with the fix, beside its sign-in state (`problem` no longer implies `status = 'problem'`). The row, its
  grants and its `needs_owner` stay, so a clean list brings the tool back as it was, and a reload keeps the drift.
  Only a complete list counts: a vendor that can't be listed whole changes nothing.

## Consequences

- Phase 2's loop lists tools from `core.tools` and fences by `fenced`; the module host adds no second listing.
- Task 6's credential store implements `Credentials.headers`; the executor never reads a token any other way, except a
  path token, which it reads from the credential store and redacts everywhere it is stored.
- Effects a module write returns (phase 4's closed union) and staged host functions join the worker arm later; until
  then a module's own write mutates through its host functions, and a crash between those and the receipt leaves the
  write `unknown`, never applied twice.
