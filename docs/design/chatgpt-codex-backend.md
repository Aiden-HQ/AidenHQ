# ChatGPT provider on the Codex backend (2026-11-30)

The owner's decision (fixed): ChatGPT signs in the way Hermes Agent and OpenClaw do. That means Codex CLI's public OAuth
client, OpenAI's device-code flow, and inference on `chatgpt.com/backend-api/codex`. "If something breaks, they'll break and
fix first." There is one way and no fallback.

References (read 2026-11-30):
- Hermes: `hermes_cli/auth_codex.py` (device flow and refresh), `agent/codex_headers.py` (identity and account headers),
  `agent/transports/codex.py` `build_kwargs` (request shape), `hermes_cli/codex_models.py` and
  `agent/model_metadata.py` (`fetch_codex_catalog_entries`, the catalog).
- OpenClaw: `packages/ai/src/providers/openai-chatgpt-request-headers.ts` and `openai-chatgpt-responses.ts`.
- Codex CLI: `codex-rs/login/src/device_code_auth.rs` and `server.rs`.

## Sign-in (`core/src/models/providers/chatgpt-signin.ts`)

1. `begin`: POST `https://auth.openai.com/api/accounts/deviceauth/usercode` with JSON `{client_id}`, where `client_id` is
   `app_EMoamEEZ73f0CkXaXp7hrann`. The answer is `{device_auth_id, user_code, interval}`. A 404 means device login is
   off: the error tells the owner where to turn it on. A 429 means "OpenAI is rate-limiting sign-ins, try again in a
   minute". The page shows the code and links to `https://auth.openai.com/codex/device`. The code expires after
   15 minutes (Codex CLI's limit).
2. `poll`, once per page refresh (about every 5 s, never faster than the vendor's interval): POST `/api/accounts/deviceauth/token`
   with `{device_auth_id, user_code}`.
   - 403 or 404: still pending.
   - 200: `{authorization_code, code_verifier}`.
   - Any other status: failed, and the error links to the device-login setting.
3. Exchange: POST `https://auth.openai.com/oauth/token`, form-encoded: `grant_type=authorization_code`, `code`,
   `redirect_uri=https://auth.openai.com/deviceauth/callback`, `client_id`, `code_verifier`. The answer carries
   `access_token`, `refresh_token` and `id_token`.
4. **The old login is kept until the new one works.** `poll` holds the exchanged set in memory, reads the model list and
   runs a test call with it (the provider over an in-memory store), and saves it only on success. A poll for an attempt a
   newer `begin` replaced is dropped, and the vendor is asked no faster than its `interval` (at least 3 s) whatever the
   page's refresh.
5. The account is the JWT claim `https://api.openai.com/auth.chatgpt_account_id`. The plan is `chatgpt_plan_type`.

Refresh (`core/src/models/providers/chatgpt-tokens.ts`; Hermes `refresh_codex_oauth_pure`, Codex CLI `manager.rs`): POST `https://auth.openai.com/oauth/token`, form
`grant_type=refresh_token, refresh_token, client_id`. Refresh tokens rotate and are single-use, so the existing lock (one
in-process promise plus a lock file beside the vault) stays. Results:
- `invalid_grant`, `refresh_token_reused` or a 401 or 403 that names an error: the login has ended, so the provider is paused as
  `auth` and the owner is asked to sign in again. A bare 401 or 403 (a proxy, a firewall page) answers `unavailable`, and the token stays.
- An update not opened yet refreshes nothing: a rollback would bring back the single-use token it spent.
- 429: a refresh rate limit, which is not an auth failure. It answers `unavailable`, and the token stays.
- The access token is refreshed 120 s before its `exp` (Hermes' skew).

## Inference (`core/src/models/providers/chatgpt.ts`)

The provider covers only the Responses route.

POST `https://chatgpt.com/backend-api/codex/responses`. Headers (Hermes `codex_cloudflare_headers`, OpenClaw `buildSSEHeaders`):
- `Authorization: Bearer <access>`
- `ChatGPT-Account-ID` and, when the JWT names one, `x-openai-internal-codex-residency`. A residency-enforced workspace
  answers 401 without the residency header.
- `originator: aidenhq` and `User-Agent: AidenHQ`: third-party harnesses identify themselves, as both references do.
- `OpenAI-Beta: responses=experimental`, `accept: text/event-stream`, `content-type: application/json`.
- No `session_id` header. It only steers the backend's prompt-cache affinity, and the caller's `prompt_cache_key`
  (passed through when present) does the same job.

Body translation:
- `instructions` is required and must be a non-empty string.
  - The caller's `instructions` is kept.
  - Any `system` or `developer` item in `input` before the first user item has its text moved into `instructions`
    (Hermes takes the first system message). Later system items become `developer` items.
  - An empty result gets "You are a helpful assistant."
- `store: false` and `stream: true` are always set.
- `include` keeps `reasoning.encrypted_content` (every first-party caller already sends it). Each call sends the full
  input, and `previous_response_id` is stripped.
- Stripped fields (the backend rejects them): `max_output_tokens`, `temperature`, `top_p`, `previous_response_id`,
  `metadata`, `user`, `truncation`, `service_tier`, `prompt_cache_retention`, `safety_identifier`, `background`,
  `conversation`, plus OpenRouter's and the model layer's own fields (`provider`, `usage`, `cache_control`).
- Tools are sent flat, as Codex CLI sends them (function, custom, web_search). `tool_choice` and `parallel_tool_calls` pass through.
- `reasoning: {effort}` passes through. The backend's efforts are `low|medium|high|xhigh`; `minimal` and `none` go up to
  `low` (Hermes clamps the same way), and `max` comes down to `xhigh`.

Response: the backend only streams, and every caller reads a stream, so no SSE-to-JSON aggregation is needed. Usage comes from
`response.completed.response.usage`.

## Catalog and picks

GET `https://chatgpt.com/backend-api/codex/models?client_version=99.0.0`, then `?client_version=0.0.0` when that answer is
empty or not 200 (Hermes `_codex_catalog_urls`). It needs the account headers: without `ChatGPT-Account-ID` the answer is
200 with an empty list.
- Each row is `{slug, display_name, visibility, priority, context_window}`. Rows with visibility `hide` or `hidden` are
  dropped, and so are `-pro` slugs, which the ChatGPT backend rejects (Hermes #52492).
- Rows are sorted by `priority`.
- Every model is `tools: true` and `reasoning: true`. Context is `context_window`, defaulting to 272k.
- The list is cached for 5 minutes per account. Prices stay an estimate.

Suggested picks:
- default: the newest `gpt-*-luna`; on a Pro plan, the newest `gpt-*-sol`.
- checker: the newest luna.
- advisor: the newest sol at `high`.

## Errors

- 429 with `error.type`/`code` `usage_limit_reached`, or any 429 with `resets_at`: `quota`, `resetAt` = `resets_at`
  (epoch s) as ISO. The provider pauses once, the owner is told once, and it probes at the reset time. Quota is never retried.
- `usage_not_included`: `auth` ("this ChatGPT plan doesn't include Codex").
- A plain 429 `rate_limit_exceeded` without a reset: transient, which is retried with backoff.
- 401: the provider refreshes once and retries. A second 401, or a refresh that ended the login: `auth`, so the provider
  pauses and the owner is asked to sign in again.
- A bare 403 is not a lost sign-in (a firewall or a model the plan lacks must never pause every agent).
- Account changed mid-request: 409 `account_changed`, request-local.

## Live check (owner, before release)

1. Settings → Model provider → switch to ChatGPT (or Home → Get started → Connect a model → ChatGPT). Enter the code at
   auth.openai.com/codex/device and approve. The page moves on by itself.
2. Settings shows ChatGPT ready, with its model list in the pickers (luna and sol suggested).
3. Ask Aiden something that needs a tool (e.g. "what tasks are open?"). A streamed reply that used a tool call.
4. File a small Engineer task: it runs Codex in a computer on ChatGPT and finishes.
5. Open a small PR on a repo with code review on: the reviewer check runs on ChatGPT.
6. About an hour later, send another message. It answers: the token refreshed.
7. Optional: on a plan at its limit, one owner notice with the reset time, then nothing until it resets.
