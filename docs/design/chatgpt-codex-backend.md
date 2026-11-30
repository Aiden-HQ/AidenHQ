# ChatGPT provider on the Codex backend (2026-11-30)

The owner's decision (fixed): ChatGPT signs in the way Hermes Agent and OpenClaw do. That means Codex CLI's public OAuth
client, OpenAI's device-code flow, and inference on `chatgpt.com/backend-api/codex`. "If something breaks, they'll break and
fix first." The "Sign in with ChatGPT" (SIWC) path is deleted: there is one way and no fallback.

References (read 2026-11-30):
- Hermes: `hermes_cli/auth_codex.py` (device flow and refresh), `agent/codex_headers.py` (identity and account headers),
  `agent/transports/codex.py` `build_kwargs` (request shape), `hermes_cli/codex_models.py` and
  `agent/model_metadata.py` (`fetch_codex_catalog_entries`, the catalog).
- OpenClaw: `packages/ai/src/providers/openai-chatgpt-request-headers.ts` and `openai-chatgpt-responses.ts`.
- Codex CLI: `codex-rs/login/src/device_code_auth.rs` and `server.rs`.

## Sign-in (modules/models-chatgpt `signin.ts`, behind the kernel's device contract)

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
4. **The old login is kept until the new one works** (module-local, the Codex review's pick). `poll` holds the exchanged set in
   memory, reads the model list and runs the adapter's probe with it (an adapter over an in-memory store), and writes the
   vault only on success. The kernel's `complete` then probes once more with the saved picks: one extra short call per sign-in,
   no commit/discard API. A poll for an attempt a newer `begin` replaced is dropped, and the vendor is asked no faster than its
   `interval` (at least 3 s) whatever the page's refresh.
5. The account is the JWT claim `https://api.openai.com/auth.chatgpt_account_id`. The plan is `chatgpt_plan_type`.

Refresh (Hermes `refresh_codex_oauth_pure`, Codex CLI `manager.rs`): POST `https://auth.openai.com/oauth/token`, form
`grant_type=refresh_token, refresh_token, client_id`. Refresh tokens rotate and are single-use, so the existing lock (one
in-process promise plus a lock file beside the vault) stays. Results:
- 401, 403, `invalid_grant` or `refresh_token_reused`: the login has ended, so the provider is paused as `auth` and the owner
  is asked to sign in again.
- 429: a refresh rate limit, which is not an auth failure. It answers `unavailable`, and the token stays.
- The access token is refreshed 120 s before its `exp` (Hermes' skew).

## Inference (adapter.ts)

The adapter covers only the Responses route (`routes: ["responses"]`), as today.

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
  `conversation`, plus OpenRouter's and the gateway's own fields (`provider`, `usage`, `cache_control`).
- Tools are sent flat, as Codex CLI sends them (function, custom, web_search). The SIWC preview's
  `additional_tools` regrouping is deleted. `tool_choice` and `parallel_tool_calls` pass through.
- `reasoning: {effort}` passes through. The backend's efforts are `low|medium|high|xhigh`; `minimal` and `none` go up to
  `low` (Hermes clamps the same way), and `max` comes down to `xhigh`.

Response: the backend only streams. The gateway already handles SSE (every adapter streams), and every first-party caller
reads a stream (`kernel/sdk/src/responses.ts`, one reader). So **no SSE-to-JSON aggregation is needed**. The Codex harness
(`codex_local` and Engineers in computers) streams too. Usage comes from `response.completed.response.usage`, which the
gateway already reads.

## Catalog and picks

GET `https://chatgpt.com/backend-api/codex/models?client_version=99.0.0`, then `?client_version=0.0.0` when that answer is
empty or not 200 (Hermes `_codex_catalog_urls`). It needs the account headers: without `ChatGPT-Account-ID` the answer is
200 with an empty list.
- Each row is `{slug, display_name, visibility, priority, context_window}`. Rows with visibility `hide` or `hidden` are
  dropped, and so are `-pro` slugs, which the ChatGPT backend rejects (Hermes #52492).
- Rows are sorted by `priority`.
- Every model is `tools: true` and `reasoning: true`. Context is `context_window`, defaulting to 272k.
- The list is cached for 5 minutes per account, as today. Prices stay the estimate in `prices.ts`.

Suggested picks (unchanged logic):
- default: the newest `gpt-*-luna`; on a Pro plan, the newest `gpt-*-sol`.
- checker: the newest luna.
- advisor: the newest sol at `high`.

The kernel's `model_provider` view gains `suggested: {default, checker, advisor}` so lane B's Settings pickers can tag
the suggestion.

## Gateway touchpoints (kernel/src/gateway/lib.ts): no code change

| Touchpoint | Today | With the Codex backend |
| --- | --- | --- |
| Route choice | `routes: ["responses"]` | unchanged; chat/completions and messages answer 400 `unsupported` |
| Output bound / reservation (lib.ts ~1086) | `boundsOutput: false`: reserve the model's whole output ceiling | unchanged (the backend ignores and rejects `max_output_tokens`) |
| Stream peek, idle cut, first-output retry | generic SSE | unchanged |
| Usage and settle | `response.completed` usage | unchanged; Codex sends `input_tokens`, `output_tokens`, `input_tokens_details.cached_tokens` |
| Error classification | `adapter.classify` → `ProviderError` | new codes, below |
| Pause, notice, probe every 5 min or at `reset_at` | generic | unchanged; `resetAt` comes from `resets_at` |
| Concurrency | `{max: 4, interactive: 1}` | unchanged |
| Embeddings | another ready provider that serves them, else 503 | unchanged: ChatGPT serves none. Warehouse search with ChatGPT as the only provider answers "no embedding model" as it does today |

Errors (`classify`; OpenClaw `parseCodexError`, Hermes `_codex_quota_exhausted_error`):
- 429 with `error.type`/`code` `usage_limit_reached`, or any 429 with `resets_at`: `quota`, `resetAt` = `resets_at`
  (epoch s) as ISO. The gateway pauses once, notifies the owner once, and probes at the reset time. No retry storm,
  because quota is never retried.
- `usage_not_included`: `ineligible` ("this ChatGPT plan doesn't include Codex").
- A plain 429 `rate_limit_exceeded` without a reset: `unavailable`, which the gateway retries with backoff.
- 401: the adapter refreshes once and retries. A second 401, or a refresh that ended the login: `auth`, so the provider
  pauses and the owner is asked to sign in again.
- 403 is `ineligible` only when the body says so. Otherwise it is `auth` (a workspace not authorised).
- Account changed mid-request: 409 `account_changed`, request-local, as today.
- `kernel/sdk/src/responses.ts` `VENDOR_CODES`: the SIWC `subscription_sharing_*` codes are replaced by `usage_limit_reached`
  (quota) and `usage_not_included` (ineligible), then synced to the SDK copies (`scripts/sync-shared.ts`).

## Callers that don't go through the gateway, or need what the backend lacks

- **Embeddings** (warehouse search, task search): no ChatGPT embeddings. Another ready provider serves them, else the existing
  "no embedding model" answer. This is today's behaviour.
- **Voice / transcription, image generation**: none goes through the model provider (they are separate connections or
  absent), so nothing changes.
- **Image input** (UI review screenshots): `input_image` items pass through, and Codex accepts them.
- **Code review engines**: they call through the gateway with `role:` ids. The `codex` engine works. Recipes that ChatGPT
  can't run are already swapped by the provider switch (`swapsFor`).
- **Claude Code engine (`claude` / messages route)** on ChatGPT: it answers `unsupported`. Switching provider already swaps
  those recipes.

## Existing SIWC installs

Their `chatgpt_tokens` carry the SIWC client id. `unready()` is undefined whenever a token file exists (only no file at all is
"not signed in"), so a call reaches the adapter. The adapter answers `401 auth` for a login of the wrong client. The gateway
pauses the provider as `auth` and notifies the owner once. Settings and Home show `model_state: auth` ("Sign in again"), and
the model page's ChatGPT card reads "Reconnect ChatGPT". Nothing breaks silently, and nothing is migrated.

## Kernel additions for lane B

- `model_provider.suggested`.
- `model_ready` readable with the board's key alone (no session): `{ready, model_state, provider?}`, where `provider` is the
  active provider's label when ready. Read-only.

## Tests

- A fake vendor for the device flow (usercode, pending, approved, exchange; plus disabled and expired).
- One adapter request-shape test (URL, headers, instructions hoist, stripped fields, flat tools).
- The catalog parse.
- The quota classification with `resetAt`.

## Live check (owner, before release)

1. Settings → Model provider → switch to ChatGPT (or Home → Get started → Connect a model → ChatGPT). Enter the code at
   auth.openai.com/codex/device and approve. The page moves on by itself.
2. Settings shows ChatGPT ready, with its model list in the pickers (luna and sol suggested).
3. Ask Aiden something that needs a tool (e.g. "what tasks are open?"). A streamed reply that used a tool call.
4. File a small Engineer task: it runs Codex in a computer on ChatGPT and finishes.
5. Open a small PR on a repo with code review on: the reviewer check runs on ChatGPT.
6. About an hour later, send another message. It answers: the token refreshed.
7. Optional: on a plan at its limit, one owner notice with the reset time, then nothing until it resets.

## Codex design review (2026-11-30), folded in

- Taken: the module-local probe; attempts guarded against a newer begin; `usercode` or `user_code` accepted and the string
  interval parsed; `unready()` no longer hides a wrong-client login (otherwise the gateway's 503 `no_upstream_key` would skip
  the auth pause); only the contiguous leading system or developer prefix is hoisted into `instructions`; a string input
  becomes a user item; `previous_response_id` is refused (400 `unsupported`) rather than dropping history; JSON schema
  (`text`), images, flat tools and encrypted reasoning pass through unchanged.
- Added since the review (issue #2329): a login generation on `TokenSet` (`generation`, string; kept across a refresh, new on a
  sign-in) and `Adapter.credential()`, so a pause and its unpause are fenced by the login that set it; a usage-less plan stream
  with no true-up settles as `estimated` at the reservation rather than a hold left `unsettled`.
- Existing gateway behaviour, not changed here (each is the same for every plan adapter):
  - Retries keep no account identity across gateway attempts (the adapter's 409 guard covers its own retry).
  - There is no Codex true-up: a stream that ends without final usage settles at the reservation, now marked `estimated`.
  - The SDK stops reading at completion while the gateway reads to EOF or the idle cut.
- More touchpoints, unchanged:
  - `unready()` and auth admission (above).
  - `/api/v1/models` and the board's catalog read `catalog()`.
  - Role and effort resolution: `role:` ids resolve to the saved picks, and effort is clamped in `toCodex`.
  - `/api/v1/provider` embedding readiness: false unless another provider serves embeddings.
  - Task search drops to keyword-only without an embedding provider.
- Effort per model is not validated. The backend's own 400 names a bad one, and the picks' efforts are `""` or `high`.
- To verify live (owner check): an Engineer turn with tools, resume and compaction on `codex-openrouter`; an opencode
  session; the `codex` and `codex-native` review recipes.
- Decision (2026-11-30): device-code sign-in being off is explained in the message, not by a deep link. There is no guessed
  settings URL: the 404 says "Turn on device code sign-in in ChatGPT's settings (Settings → Security); on a Business
  workspace, ask an admin to grant Workspace permissions", and a refused poll carries the same sentence with a link to
  OpenAI's Codex auth page (`https://developers.openai.com/codex/auth`), which documents the device-code flow and the
  workspace-permission case.
