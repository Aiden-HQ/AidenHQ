# Sign in with your plan (ChatGPT, Claude)

Owner-approved 2026-11-28 (launch group 1). Status: design, Codex-reviewed 2026-11-28 (findings folded in below).

## Why

Every install needs an OpenRouter key today (`modules/models-openrouter`, `openrouter_key` is `required: true`). Launch
users already pay for ChatGPT Plus/Pro or Claude Pro/Max; competitors (OpenClaw, Hermes) let them run on that plan. Goal:
a new user signs in with ChatGPT **or** Claude on the board's model step and the whole fleet works, with no API key.
OpenRouter stays as a third provider.

## Owner decisions (fixed)

- Both plans power **everything** (agents, Aiden's chat, reviewers, graders, summaries), no API key needed for either.
- Claude runs through the **unmodified `claude` binary** signed in with the user's own login on their server (Anthropic's
  carve-out: "an end user signing in to the unmodified Claude Code binary … including where a platform hosts Claude Code").
  We never read, copy, store or forward Claude tokens, and never call api.anthropic.com ourselves (that is the
  impersonation Anthropic blocks: Hermes' path).
- ChatGPT uses OpenAI's official **Sign in with ChatGPT** open-source path (dynamic client registration, `resource.invoke`
  with `chatgpt.tokens.use.direct`). Self-hosted on a cloud server counts as locally hosted personal use. Ship it.
- Optimise Claude latency (warm processes), spike as needed.

## Facts this rests on

- Spike on 2026-11-28 (Claude Code 2.1.332, haiku): a cold `claude -p` call is ~2.0 s end to end; a warm process with
  `--input-format stream-json --output-format stream-json` answers in 0.5–0.7 s to first token. `--json-schema` returns
  `structured_output`, and the result carries `usage` and `total_cost_usd`.
- OpenClaw keeps one warm `claude` process per agent session (stream-json control channel), exposes its own tools over a
  loopback MCP bridge (`mcp__openclaw__*`), turns Claude Code's built-in tools off (`--tools`), replaces the system prompt
  with its own (`--system-prompt-file`, `--exclude-dynamic-system-prompt-sections`), and resumes sessions by id.
- SIWC: browser auth-code + PKCE with a loopback (`127.0.0.1`) callback; access tokens 1 h, refresh tokens 30 days and
  rotating (serialise refresh); calls `POST /v1/responses` (`store: false`); per-app usage caps set by the user in ChatGPT;
  a hit cap returns 429 `subscription_sharing_usage_limit_exceeded`. No embeddings, no Chat Completions in the docs.
- Model callers today: agent jobs run Codex (`engine-codex`) against the gateway's `/api/v1/responses`; chat-lane runs its
  own streamed `chat/completions` tool loop; `judge.ts` (`openRouterAsk`: grader, ai-reviewer with read-only tools,
  summarisers, code-review plan/ui-review) calls `chat/completions` with JSON schemas; advisor/fanout use their gateway
  routes; warehouse search calls `/embeddings` (gemini-embedding-001).

## Design

One switch: the instance's **provider** (`chatgpt` | `claude` | `openrouter`), chosen on the model step. Every model call
still goes through the gateway (one path, one ledger, one cap), except Claude agent jobs, which run the `claude` binary as
their engine. The gateway picks the upstream from the provider; callers don't change.

### Providers and models

- **One provider interface** (a module per provider: `models-openrouter`, `models-chatgpt`, `models-claude`): connect,
  readiness, capabilities (vision, context, output limits, embeddings), default model per **role**, and invoke. The gateway
  keeps caller identity, reservation and settlement and calls the active provider's adapter; OpenRouter's catalog, request
  fields and `/generation` reconciliation move behind its adapter (no provider branches spread through `gateway/lib.ts`).
- **Models by role, not tiers.** Callers keep naming a role (agent default, chat, checker, advisor, vision, embeddings);
  the provider maps each role to a model by capability. The existing optional per-agent/routine `model:` override stays; a
  saved override that the new provider can't serve resolves to the role default on switch, and the model actually used is
  reported. Every hard-coded OpenRouter id (judge/family lists, advisor/fanout, design presets, session picker, ui-review,
  engine-opencode config) moves to a role.
- **Reviewer independence**: on OpenRouter the checker stays a different family; on a single plan it is the plan's
  strongest model (same family). Accepted.

### ChatGPT

- **Sign-in** (`models-chatgpt` module, kernel model step): "Continue with ChatGPT" → registration with
  `client_id=dynamic_agent_client`, a stable `ext_agent_host_id` (`urn:uuid:` minted once per install) and PKCE; the
  redirect goes to `127.0.0.1`, so the board shows "paste the address you land on" (the Google flow's existing pattern,
  guided-setup.md). Check the granted scope includes `chatgpt.tokens.use.direct`. Tokens live in the vault (0600), read only
  by the gateway; the gateway is the single refresher (serialised).
- **Gateway upstream**: `/api/v1/responses` passes through to OpenAI with the plan token (`store: false`, role → model).
  `/api/v1/chat/completions` (chat-lane, judge) is translated to Responses and back (messages, tools, tool calls,
  `response_format` json_schema, streaming). `/messages` is refused on this provider (only Claude-shaped callers use it).
- **Agent jobs**: unchanged Codex engine; it already speaks Responses to the gateway.

### Claude

- **Sign-in**: a standing **claude box** (an agent computer, `services/computer`) holds `CLAUDE_CONFIG_DIR` on a
  persistent volume. The model step runs `claude auth login --claudeai` there and relays the URL and the pasted code;
  `claude auth status` is the readiness check. The kernel never reads the credentials file.
- **Agent jobs**: new `engine-claude` module (engine@1, `box: true`). Runs `claude -p --input-format stream-json
  --output-format stream-json` in the job's box with the same config volume mounted, the agent's compiled handbook as
  `--system-prompt-file`, the job's connections as `--mcp-config` (the box's `/c/<connection>/mcp`) plus
  `--strict-mcp-config --setting-sources ''`, built-ins limited by job profile (crew: Read/Grep/Glob/WebSearch/WebFetch +
  agent-browser via Bash; engineer: default set), `--resume <session>` per task (the task's engine state keeps the session
  id), and `--model` from the role. Usage events map from the stream's `result` (`usage`, `total_cost_usd`) to engine
  events so the ledger and caps keep working.
- **Gateway upstream** for every HTTP caller: a small **pool server** in the claude box keeps warm, tool-free `claude`
  processes (`--tools '' --strict-mcp-config --setting-sources '' --no-session-persistence`, stream-json), each used for
  exactly one request then replaced. One global bound on warm processes, pre-warmed only for recurring request shapes
  (model, system prompt, schema); anything else starts cold. Measure prompt-cache hits before relying on them. The
  gateway translates a request to one stream-json user message:
  - plain / JSON-schema calls: `--json-schema` from `response_format`; text streams back as deltas;
  - calls with tools (chat-lane, ai-reviewer): the tool definitions and the transcript (tool ids and roles preserved)
    go in the message, one content block per turn, and the output schema is a validated envelope: either tool calls or a
    final answer that keeps the caller's own verdict schema. The gateway returns it as native tool calls; the caller's
    loop runs the tools exactly as today. Structured results are buffered; plain text streams from partial events. The
    same tool round trip is verified on ChatGPT with `store: false`, reasoning items included.
- Usage: the `result` event's `total_cost_usd` (API-equivalent) settles the reservation, so the one spend limit still
  bounds plan use; a usage-limit error surfaces as the provider's limit error (no silent switch to another provider).
- **Native Claude jobs are metered at admission**: reserve before launch, pass the reservation as the CLI's budget (with
  headroom: its budget can overshoot), settle once against the job id on result, cancel or missing result.
- **Claude job state**: per-task session history stays in the task's engine state (`CLAUDE_CONFIG_DIR` per task holding
  only sessions, credentials linked from the shared login volume); verify concurrent refresh across boxes on the pinned
  image (agent-base pins 2.1.323; bump if needed). MCP config built from `job.json` incl. `X-Agent-Key`; `spec.web` honoured.

### Shared

- **Code review and sessions**: review recipes route by provider (Claude Code harness on Claude, Codex on ChatGPT,
  today's on OpenRouter); saved recipes are validated on provider switch. CI's token/model allowlist (`gateway/ci.ts`),
  DeepSec/Pi's client and OpenCode sessions' `/models` limits read the provider's capabilities. Every other caller (board
  aside chat, Google/Jira source summaries, screenshot review's images) goes through the same gateway path.
- **Plan exhaustion** is classified before the gateway's generic 429 retry, and interrupted streams settle per provider.

- `openrouter_key` becomes `required: false`. Readiness = the chosen provider is signed in and a small probe on the route
  the fleet uses passes (Responses needs ≥16 output tokens). Expired sign-in and quota exhaustion are different states: a
  quota incident never blocks the board or Settings. Admin, board and MCP readiness read the same provider state;
  `ops/setup.sh` validates only the chosen provider; the Costs page reads the ledger, not OpenRouter's `/key`.
- Model step: one `/setup/model` page for first run, switching and reconnect (Settings and the owner MCP link to it).
- Model step: three cards (ChatGPT plan, Claude plan, OpenRouter key); switching provider later lives in Settings.
- **Embeddings**: only OpenRouter provides them. Without OpenRouter, warehouse search explicitly disables embedding calls
  (no retries of missing vectors, keyword pages never 503) and is keyword (FTS) only; adding an OpenRouter key later
  turns semantic search on and backfills vectors. Said once on the model step.
- Prices: plan providers ship a small API-equivalent price table per model so caps and the Costs page stay meaningful
  (Claude uses the CLI's own `total_cost_usd`).
- Docs: setup and README say usage draws from the user's plan limits and point at each vendor's terms.

## Approaches considered

1. **Plans power only agent jobs; OpenRouter stays required** — rejected by the owner (kills "no API key").
2. **Everything through the gateway, Claude included (envelope tool calls for agent jobs too)** — rejected: long coding
   jobs lose Claude Code's native tool use and caching, and every step resends the whole context.
3. **Chosen**: gateway for every HTTP caller on both providers; Claude agent jobs on the native `claude` engine.
4. Native tool calls for HTTP callers via an MCP bridge that parks the warm process until the caller returns tool results —
   rejected for now: stateful correlation across requests; the envelope is stateless. Revisit if envelope quality is poor.

## Risks

- Anthropic: "advertised usage limits … assume ordinary, individual usage"; a 24/7 fleet drains a plan fast. Caps and the
  quiet start bound it; docs say so. Anthropic may change rules without notice.
- OpenAI: SIWC is a preview; unattended server use is not explicitly addressed (owner accepts).
- Several boxes share one Claude config dir; Claude Code's own locking handles concurrent token refresh (verify in build).
- Agent shells can read the mounted Claude credentials (own agents are trusted; the box is the boundary).

## Left to the builder

Exact role → model ids; pool sizes and idle caps; the Responses ↔ Chat Completions translation details; which
built-in Claude tools each profile gets; Settings UI for switching provider.
