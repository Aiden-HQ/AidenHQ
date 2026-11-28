# Sign in with your plan (ChatGPT, Claude)

Owner-approved 2026-11-28 (launch group 1). Two Codex design reviews and a spike folded in; second pass simplified.

## Why

Every install needs an OpenRouter key today (`modules/models-openrouter`, `openrouter_key` `required: true`). Launch users
already pay for ChatGPT or Claude; OpenClaw and Hermes let them run on that plan. Goal: a new user signs in with ChatGPT
**or** Claude on the model step and the whole fleet works with no API key. OpenRouter stays as the third provider.

## Owner decisions (fixed)

- Both plans power **everything** (agents, Aiden's chat, reviewers, graders, summaries) with no API key.
- Claude runs only through the **unmodified `claude` binary** signed in with the user's own login on their server
  (Anthropic's carve-out). We never read, copy, store or forward Claude tokens and never call api.anthropic.com ourselves.
- ChatGPT uses OpenAI's official **Sign in with ChatGPT** open-source path; self-hosted on a cloud server is personal,
  locally hosted use. Ship it.
- Claude latency is optimised (warm process where it matters).

## Facts this rests on

- **Spike (2026-11-28, Claude Code 2.1.332):** cold `claude -p` ≈ 2.0 s; a warm stream-json process 0.5–0.7 s to first
  token; `--json-schema` returns `structured_output`; `result` carries `usage` and `total_cost_usd`. Tool calls through a
  JSON envelope: **Sonnet correct 3/3, Haiku 0/3** (it answered that the tools "aren't available").
- **SIWC:** auth-code + PKCE, loopback redirect; only `POST /v1/responses` (`store:false`, `stream:true`, done at
  `response.completed`, full input history incl. reasoning items); catalog from `GET /v1/models` (`visibility:"list"`,
  account-specific); errors `subscription_sharing_usage_limit_exceeded` 429, `_user_not_eligible` 403,
  `_unsupported_capability` 400 (`error.param`), `_usage_unavailable`/`_user_unavailable` 503, `_invalid_user` 401; refresh
  tokens rotate (serialise). Eligible: Go, Plus, Pro, Business (admin permission); not Enterprise/Edu. Plus/Business have a
  5-hour window shared across apps (≈ Sol 15–180, Luna 350–3,000 messages); Pro has none. No embeddings.
- **Claude Code on plans:** aliases `haiku` / `sonnet` / `opus` (5.5) / `fable`; Opus is on Pro; `--effort`
  low…max; limits are a 5-hour window plus weekly, shared with claude.ai; limit errors are documented message prefixes
  ("You've hit your session limit", "…weekly limit", "…Opus limit", "Request rejected (429)") with a non-zero exit.
  Consumer plans train on data while "Help improve Claude" is on (5-year retention; 30 days off). No embeddings.
- OpenClaw keeps one warm `claude` per chat session, tools over a loopback MCP bridge, built-ins off, own system prompt.

## Design

### One provider at a time, one wire format

- The instance has one **provider**: `openrouter` | `chatgpt` | `claude`. Chosen on the model step; switched only from
  Settings (validate the target first, pause new admissions, drain finite work, end standing sessions at a turn
  boundary, restart; files, task and chat history, wakes and routine schedules are kept; engine conversations start
  fresh from task context, since resumability is keyed by provider + account + engine). An existing install with no
  provider set is `openrouter` with no behaviour change.
- **Every first-party caller speaks streaming Responses** through the gateway (chat-lane, judge: grader, ai-reviewer,
  summaries; advisor/fanout; ui-review). One SDK reader replaces the per-caller `chat/completions` loops. OpenRouter serves
  Responses too, so there is no wire translator. Third-party harnesses (OpenCode, Pi, Claude Code via `/messages`) keep
  their routes and run only on the OpenRouter provider.
- **Provider adapter** (one module per provider) = `catalog()` + `invoke(request, signal)` returning a Responses stream
  with normalised usage and normalised errors (`quota`, `auth`, `ineligible`, `unsupported`, `unavailable`). The gateway
  keeps identity, reservation, settlement and caps; setup owns sign-in and probes.

### Models: two settings plus the advisor

Each provider offers **default** (agents and chat) and **checker** (grader, reviewer), shown on the model step with the
suggestion pre-selected; the advisor uses the strongest model in the catalog. Vision is a capability check, not a setting.
Agent/routine `model:` overrides stay, scoped to a provider: dormant (and shown as such) on another provider.

| | default (agents, chat) | checker | advisor |
|---|---|---|---|
| OpenRouter (unchanged) | `~deepseek/deepseek-flash-latest` | `~openai/gpt-luna-latest` | `~openai/gpt-sol-latest` |
| ChatGPT | `gpt-6-luna` (Plus/Business: highest 5-hour allowance) — suggest `gpt-6.1-sol` on Pro | `gpt-6-luna` | newest Sol in `/v1/models` |
| Claude | `sonnet` (medium) | `sonnet` | `opus` |

- Only models the account's catalog lists are offered; ChatGPT ids are read from `/v1/models`, never hard-coded per plan;
  Claude uses aliases. Claude never uses Haiku for tool-calling work (spike: 0/3).
- On a plan the checker is same-family (labelled so on review cards); OpenRouter keeps cross-family review.
- Every hard-coded OpenRouter id (judge family lists, advisor/fanout, design presets, session picker, ui-review,
  engine-opencode) reads the provider's settings instead.

### ChatGPT

- **Sign-in:** "Continue with ChatGPT" → dynamic registration (`client_id=dynamic_agent_client`, a stable per-install
  `ext_agent_host_id`, PKCE); the board says "paste the address you land on" (the Google flow's pattern), the server
  exchanges the code, checks `chatgpt.tokens.use.direct`. Tokens in the vault, read and refreshed (serialised) only by the
  gateway. Ineligible accounts (Enterprise/Edu, Business without admin permission) get a plain explanation and the other
  options.
- **Adapter:** passthrough to `/v1/responses` with the plan token; forces `store:false`, `stream:true`; strips fields the
  preview rejects (incl. the gateway's `max_output_tokens`); waits for `response.completed`. Agent jobs: Codex, unchanged.

### Claude

- **Sign-in:** a standing **claude box** (agent computer) holds `CLAUDE_CONFIG_DIR` on a persistent volume and is the only
  place the login is mounted. The model step runs `claude auth login --claudeai` there and relays the URL and pasted code;
  `claude auth status` + a probe decide readiness. Team/Enterprise need a Code-enabled seat; the probe tells. The binary is
  pinned in the images, auto-update off, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
- **Agent jobs:** `engine-claude` (engine@1, `box: true`): `claude -p` stream-json in the job's box, handbook as
  `--system-prompt-file`, connections as `--mcp-config` from `job.json` (incl. `X-Agent-Key`) with `--strict-mcp-config
  --setting-sources ''`, built-ins by profile (honours `spec.web`), `--resume` per task (session history in the task's
  engine state), `--model`/`--effort` from settings. The login never enters a job or check box: `claude` in the job box runs
  with no credential and its model calls go through the gateway to the claude box, which adds the login and runs no
  repository code. **Metered at admission:** reserve before launch, pass the reservation as `--max-budget-usd` with headroom,
  settle once on result, cancel or missing result.
- **HTTP callers (the Claude adapter):** each Responses request becomes one stream-json user message to a tool-free
  `claude` (`--tools '' --strict-mcp-config --setting-sources '' --no-session-persistence`). Requests with tools use a
  validated envelope (either tool calls with ids, or a final answer in the caller's own schema); the transcript keeps tool
  ids and roles. Structured results are buffered; plain text streams from partial events. Exactly **one warm slot**, for
  the owner chat's default shape; every other call starts cold (~2 s, irrelevant for graders and summaries).

### Shared behaviour

- **Readiness:** the chosen provider is signed in and a probe on the route the fleet uses passes (Responses ≥16 output
  tokens). `auth` (expired/revoked) and `quota` are different states; neither blocks the board or Settings. Admin, board
  and MCP readiness read the same provider state; `ops/setup.sh` validates only the chosen provider; Costs read the ledger.
- **Plan limit hit** (mid-task or mid-chat): the error is classified before the gateway's retry loop; inference for that
  provider pauses; tasks park with their workspace; the chat keeps the ask and marks partial output interrupted with
  Resume; **one** owner notice with "Manage usage" (and the reset time only when the vendor gives it); no silent switch.
  `unavailable` backs off and retries; `auth` asks to reconnect (same account resumes; another account is a switch).
- **Concurrency on a plan:** a plan-wide limit on concurrent inference with one slot reserved for interactive chat, and
  native jobs under their own admission limit so nested advisor calls proceed. Quiet start stays.
- **Spend caps:** plan usage is recorded as an API-equivalent estimate (Claude's `total_cost_usd`; a small price table for
  ChatGPT) and the one spend limit applies; Costs labels it "estimate, paid by your plan".
- **Privacy (before first inference):** one acknowledgement on the model step: prompts, code, tool results and screenshots
  go to the vendor under the user's consumer terms (no ZDR on plans), with links: ChatGPT Data Controls ("Improve the model
  for everyone"), claude.ai privacy controls ("Help improve Claude", recommended off).
- **Vision:** ui-review probes real screenshot bytes on the active provider; if it can't, it returns an explicit
  "vision unavailable" result rather than a guess.
- **Embeddings:** only OpenRouter has them. Without it, warehouse search turns embedding calls and requeues off and runs
  keyword (FTS) only, later pages included; connecting OpenRouter later turns semantic search on and backfills.
- **Code review:** the review recipe uses the provider's own harness (Claude Code on Claude, Codex on ChatGPT, today's
  on OpenRouter); saved recipes are validated on switch; CI's model allowlist reads the provider.

## Approaches considered

1. Plans power only agent jobs; OpenRouter required — rejected by the owner.
2. Everything through the gateway incl. Claude agent jobs (envelope for long coding loops) — rejected: loses Claude Code's
   native tools and caching.
3. Native Claude sessions with MCP tools for every HTTP tool caller — deferred: stateful; the envelope works on Sonnet.
   Revisit if envelope reliability is poor in use.
4. **Chosen:** one provider, Responses everywhere through the gateway, Claude agent jobs on the native engine, envelope
   for Claude HTTP tool callers, one warm slot.

## Risks

- Anthropic: limits "assume ordinary, individual usage"; rules can change without notice. Quiet start and caps bound use.
- OpenAI: SIWC is a preview; unattended use isn't explicitly addressed (owner accepts).
- Envelope tool calls rely on Sonnet-class models; measured 3/3 in the spike only.
- Agent shells can read the mounted Claude login (own agents are trusted; the box is the boundary).

## Left to the builder

Pool details beyond the one warm slot; exact price table; concurrency numbers; Settings layout for switching; the SDK
Responses reader's API.
