# Sign In With Your Plan Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new install signs in with ChatGPT, Claude or OpenRouter on `/setup/model`, and the whole fleet then runs on that provider. An existing OpenRouter install works as it does today.

**Architecture:**
- **Providers are modules.** `models-openrouter`, `models-chatgpt` and `models-claude` each declare `providers.models` in `module.yaml`.
  - Compile writes them to `config/providers.json`, the way it already writes `config/engines.json`.
  - The kernel loads each module's adapter (`catalog`, `invoke`, `classify`, `probe`) and sign-in from that file. It stops importing `modules/models-openrouter` directly.
- **The gateway** keeps identity, reservations, settlement, caps, retries, pause and the concurrency limit. The adapter only talks to the vendor.
- **Callers:**
  - Every first-party caller streams the Responses format through one reader in the SDK.
  - A caller names a role (`role:default|checker|advisor`), never a model id.
  - Admission resolves each job's engine and model for the active provider and freezes them on the job.

**Tech Stack:** TypeScript on Node 24, tests on Bun 1.4.5, a node:sqlite ledger, and Codex or the Claude Code CLI in gVisor agent computers.

**Spec:** `docs/superpowers/specs/2026-11-28-plan-sign-in-design.md`. Read it whole. Its owner decisions, model table and shared behaviour are binding and are not repeated here.

## Global Constraints

- **Conventions** in `docs/conventions-design.md` and `docs/conventions-safety-delivery.md` are binding:
  - One way. Delete the old path in the same PR.
  - No provider-name branches in the kernel; variation lives in the provider modules.
  - Tests are minimal: one test per mode, from a fresh install to connected.
- **Claude:**
  - Only the unmodified, pinned `claude` binary, signed in with the user's own login.
  - Kernel code never reads, copies, stores or forwards Claude tokens, and never calls `api.anthropic.com`.
  - Every `claude` process runs with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and auto-update off.
  - The Claude catalog never lists `haiku`.
- **ChatGPT:**
  - Only `POST /v1/responses`, with `store:false` and `stream:true`, finishing at `response.completed`.
  - Only the gateway reads or refreshes the tokens, and one refresh runs at a time.
- **Provider state lives in the kernel** at `data/kernel/provider.json` (mode 0600), not in `instance.yaml`:
  - `{provider, account, picks: {<provider>: {default, checker, advisor: {model, effort}}}, privacy_ack}`.
  - Why: it is bound to a credential in the vault and must take effect without an apply.
  - The model step, the Settings switch and the owner MCP write it only through the kernel.
- **Readiness (coordinator, 2026-11-28):**
  - `model_ready` means the chosen provider was signed in and its probe passed. It latches: an expired or revoked token, or a quota stop, does not flip it to false.
  - The `model_ready` reply gains a `model_state` field: `"ready" | "quota" | "auth"`.
  - The model step stays at `/setup/model` for every provider.
  - `services/board/web/src/Welcome.tsx` belongs to another session. No lane edits it.
- **Upgrades:** an install without `provider.json` reads as `openrouter`, with today's choices:
  - default `~deepseek/deepseek-flash-latest`, checker `~openai/gpt-luna-latest`, advisor `~openai/gpt-sol-latest`;
  - the chat lane keeps `~z-ai/glm-flash-latest`;
  - the judge keeps its GLM second opinion (OpenRouter only).
- **Specifics recalled from outside the spec:** confirm `localhost:1455`, `DISABLE_AUTOUPDATER` and `--input-format stream-json` against the binary or the vendor docs before relying on them.
- **Builders:**
  - Work in your own worktree, branched from `feat/plan-sign-in`.
  - Never `git stash`, never `git add -A`, and never touch the shared main checkout.
- **Tests:**
  - Run every suite as `perl -e 'alarm shift; exec @ARGV' 600 <cmd>`, then `pkill -f "${WT:?}/"`.
  - Leave no dev server running.
  - Report a blocker after ~20 min without progress.
- **Before each push:**
  - `node scripts/sync-shared.ts` after editing any file it lists.
  - `node scripts/ci-local.ts`.
  - The change's own review findings, fixed every time.
- **Docs in the same PR:**
  - `docs/design/guided-setup.md`, `docs/configuration.md`, `README.md` (models).
  - The owner MCP's tools.
  - Each module's README.
  - The distro repo's `site/prompt.md` follows as a separate PR in that repo.
- **Supply chain:** nothing published less than 7 days ago. The bump of `claude` from 2.1.323 (`images/agent-base/Dockerfile:34-36`) to the spike's 2.1.332 states the release date.

## Review Focus

1. **A plan limit is classified once and never retried.**
   - Today 429s are retried in four places: the gateway's retry loop (`lib.ts` ~1000-1045, plus `cool()`), `judge.ts` `fetchRetrying`, and ui-review's `Transient`.
   - A `quota` error must go to the caller at once: one owner notice, inference paused.
   - Test: `quota: one notice, no retry` (0.1).
2. **An upgraded OpenRouter install sends OpenRouter the same request.**
   - Unchanged: the model id, the effort, `provider.zdr`, `cache_control` and the true-up via `x-generation-id`.
   - Test: `openrouter call unchanged` (0.1).
3. **An override from another provider stays dormant, never a vendor 400.**
   - Example: an agent set to `openrouter/moonshotai/kimi-k3` on a ChatGPT install runs ChatGPT's default.
   - The board labels the override dormant.
   - Test: `foreign override is dormant` (0.3).
4. **Two ChatGPT calls racing an expired token refresh it once.** Refresh tokens rotate, so a second refresh revokes the login.
   - Test: `refresh serialised` (A.1).
5. **After a switch, no task resumes an engine conversation from another provider, account or engine.**
   - Test: `switch drops resumable sessions` (D.1).

## Lanes, ownership, PRs

Lane 0 lands on `feat/plan-sign-in` first. Lanes A–D then branch from it and run in parallel. Only the owning lane edits a file.

| Lane | Owns |
|---|---|
| **0 foundation** | `kernel/src/gateway/*`; `kernel/src/{admin,main,auth-api}.ts`; `kernel/sdk/src/{provider,responses,judge}.ts` and their copies; every caller named in 0.4–0.6; `modules/models-openrouter/*`; `scripts/{modules,compile}.ts`; `services/board/src/{costs,cost-ledger,lineage,model-catalog,board,settings-change,welcome,mcp,mcp-tools}.ts`; `modules/warehouse/search/*`; `ops/setup.sh`; `ops/test/unattended-install.sh`; `compose.yaml` |
| **A ChatGPT** | `modules/models-chatgpt/**` (new) |
| **B Claude HTTP** | `modules/models-claude/**` (new); `services/computer/{launcher,lib,standing}.ts`; `services/computer/images/{agent-base,claude}/` |
| **C Claude engine** | `modules/engine-claude/**` (new); `kernel/src/{admission,boxes,sandbox,jobs}.ts` (after lane 0 lands); `modules/code-review/recipe/{engines,deepsec}.ts` and their `images/engineer/code-review/` copies |
| **D switch + review routing** | `kernel/src/provider-switch.ts` (new); `services/board/src/settings-provider.ts` (new) and the board's Settings web files except `Welcome.tsx`; `modules/code-review/service/src/{config,catalog.json}` |

- **Shared lists:** `scripts/sync-shared.ts`, `.github/ci/areas.json` and `modules/marketplace.json` get one row per lane. On a conflict, merge `feat/plan-sign-in`; never force-push.
- **Seams lane 0 leaves** so later lanes only add files:
  - the adapter and sign-in registry;
  - `hold`/`settleHold`;
  - the concurrency limit, declared by each adapter;
  - `pause`;
  - the privacy acknowledgement;
  - the engine chosen per provider.
- **Sessions:** lane 0 publishes a `sessionKey(provider, account, engine)` helper in `kernel/sdk/src/provider.ts`. C stores it on each job row and D compares it.
- **Verified, no change needed:**
  - `engine-codex` already reads the model, base URL and context window from the gateway (`src/codex.ts:17-18`). The active catalog served by `/api/v1/models` is enough.
  - `engine-opencode` stays OpenRouter-only.

**PRs.** Each targets `main`, opens from fresh `origin/main` after the previous one merges, and is never stacked on another.
1. **Lane 0.** It changes nothing for OpenRouter users. Above ~2k lines, split it in two, each safe on `main` alone, merged in order:
   - 1a: Tasks 0.1–0.5;
   - 1b: Tasks 0.6–0.9.
2. **ChatGPT:** lanes A and D.
3. **Claude:** lanes B and C, after PR 2 merges.

Each PR runs its provider's walkthrough (Final integration) before it is marked ready.

## Test commands

Wrap each command as in Global Constraints.

| Area | Command |
|---|---|
| kernel | `cd kernel && bun test ./test/<file> && bun run typecheck` |
| SDK | `cd kernel/sdk && bun run test` |
| scripts | `cd scripts && bun run test && bun run typecheck` |
| board | `cd services/board && bun run test && bunx tsc -p tsconfig.build.json --noEmit` |
| computer | `cd services/computer && bun test --parallel=2 --timeout=60000 ./test/` |
| a module package | `cd <pkg> && bun install --frozen-lockfile --ignore-scripts && bun run test` |

Every task follows the same steps:
1. Write the named failing test(s).
2. Run them and see them FAIL.
3. Implement.
4. Run the area's whole suite and see it PASS.
5. Commit, with the message given.

---

## Lane 0: foundation

Tasks 0.1–0.3 run in order. Tasks 0.4–0.9 can then run in parallel.

### Task 0.1: Provider registry, adapter interface, OpenRouter adapter

**Files:**
- Create:
  - `kernel/sdk/src/provider.ts` (the types, so copies under `aidenhq-sdk/` can use them);
  - `kernel/src/gateway/providers.ts` (the loader);
  - `modules/models-openrouter/src/adapter.ts`.
- Modify:
  - `kernel/src/gateway/lib.ts`:
    - `createGateway` (464-540);
    - `model()`: the post, the retry loop and settlement (893-1080);
    - `trueUp` (569-590);
    - the routes (1162-1214).
  - `kernel/src/gateway/prices.ts`;
  - `modules/models-openrouter/module.yaml`;
  - `scripts/modules.ts`: compile `providers.models` into `config/providers.json`;
  - `kernel/src/main.ts`.
- Test: `kernel/test/gateway.test.ts`.

**Produces:**

```ts
// kernel/sdk/src/provider.ts
export type ErrorKind = "quota" | "auth" | "ineligible" | "unsupported" | "unavailable";
export class ProviderError extends Error { kind: ErrorKind; status: number; resetAt?: string; param?: string }
export type Usage = { input: number; cached: number; output: number; costUsd?: number; model: string };
export type Picks = Record<"default" | "checker" | "advisor", { model: string; effort: string }>;
export type ProviderState = { provider: string; account?: string; picks: Record<string, Picks>; privacy_ack?: string;
  paused?: { kind: "quota" | "auth" | "switch"; until?: string; at: string } };
export const sessionKey: (provider: string, account: string | undefined, engine: string) => string;
// kernel/src/gateway/providers.ts
export interface Adapter {
  id: string; billing: "metered" | "plan"; engine: string;   // engine: the box engine agent jobs use on this provider
  routes: ("responses" | "chat/completions" | "messages" | "embeddings")[];
  concurrency?: { max: number; interactive: number };          // interactive = slots kept for kinds lane and aside
  catalog(): Promise<CatalogModel[]>; suggest(c: CatalogModel[]): Picks;
  invoke(route: string, body: Record<string, unknown>, o: { signal: AbortSignal; headers: Record<string, string> }): Promise<Response>;
  classify(status: number, text: string): ProviderError | undefined;   // runs before any retry decision
  probe(model: string): Promise<true | ProviderError>;                  // Responses, max_output_tokens >= 16
  trueUp?(gen: string): Promise<Usage | undefined>;
}
export type AdapterDeps = { secret(n: string): string; saveSecret(n: string, v: string): void; log: Log; now(): number;
  boxSpawn(box: string, argv: string[], env?: Record<string, string>): ChildProcessWithoutNullStreams };  // `docker exec -i`
export function readProvider(file: string): ProviderState;   // a missing file: openrouter with today's picks
export function resolveRole(s: ProviderState, model: string): { model: string; effort?: string };
```

**The gateway also returns:**
- `hold(who, usd) → {key, usd}` and `settleHold(key, usage?)`;
- `pause(kind, until?)`, `unpause()` and `paused()`;
- `provider()` and `catalog()`.

**New route:** `GET /api/v1/provider`, open to any model credential. It returns `{provider, billing, roles, embeddings, state}`.
- `roles`: what each role resolves to.
- `embeddings`: whether an OpenRouter key is ready (see Owner question 2).
- `state`: `"ready" | "quota" | "auth"`.

**Behaviour:**
- `role:` ids are resolved before pricing.
- A route the adapter doesn't serve gets 400 `unsupported`.
- Retries:
  - `classify` runs on every non-2xx answer and on in-band errors.
  - Only `unavailable` and today's transient errors are retried.
  - `quota` and `auth` call `pause` and send one notice per pause: "Manage usage", plus the reset time when the vendor gives one.
- While paused:
  - Every 5 minutes, or at the vendor's reset time, a probe runs. When it passes, it unpauses and tells dispatch to wake the parked tasks.
  - Admission admits nothing (the task waits, keeping its workspace).
  - A job running into the pause ends its turn as parked, not failed. Its wake is kept, so it resumes after the unpause.
- `auth` asks the owner to reconnect. Signing in again with the same account unpauses. Another account goes through the switch (D.1).

**Tests:**
- `openrouter call unchanged`. With no provider file, `role:default` on `/api/v1/responses` reaches the fake upstream with:
  - model `~deepseek/deepseek-flash-latest` and `provider.zdr === true`;
  - `cache_control` added for an `anthropic/` model;
  - a cut-off stream trued up from its generation id.
- `quota: one notice, no retry`. With `retryDelaysMs = [0,0,0]`:
  - the fake sees exactly 1 request;
  - the caller gets 429 `quota`;
  - `notifyOwner` is called once across two calls;
  - `/api/v1/provider` says `quota`.
- `plan routes refused`: on a plan adapter, `chat/completions`, `messages` and `embeddings` answer 400 `unsupported`, and nothing goes upstream.
- `interactive slot`: with `{max: 2, interactive: 1}` and one agent call in flight, a second agent call waits while a lane-token call goes straight through.

Commit: `feat(gateway): provider adapters with OpenRouter behind them`.

### Task 0.2: One streaming-Responses reader

**Files:**
- Create: `kernel/sdk/src/responses.ts`.
- Modify: `scripts/sync-shared.ts`. Copy `responses.ts` and `provider.ts` into each package 0.4–0.6 moves, under its own `aidenhq-sdk/`.
- Test: `kernel/sdk/test/responses.test.ts`.

**Produces:**

```ts
export type Item = Record<string, unknown>;   // input/output items; reasoning items kept as they came
export type FnTool = { name: string; description: string; parameters: object; run(a: Record<string, unknown>): string | Promise<string> };
export type RespondOpts = { url: string; headers: Record<string, string>; model: string; effort?: string; instructions?: string;
  input: Item[]; tools?: FnTool[]; schema?: { name: string; schema: object }; images?: string[]; maxOutputTokens?: number;
  signal?: AbortSignal; timeoutMs?: number; fetchFn?: typeof fetch; retry?: boolean; onText?(text: string): void };
export type RespondResult = { text: string; calls: { id: string; name: string; arguments: string }[]; output: Item[]; usage: Usage; model: string };
export class ModelError extends Error { kind: ErrorKind | "cap" | "other"; status: number }
export function respond(o: RespondOpts): Promise<RespondResult>;   // stream:true, store:false, full history, no previous_response_id
export function respondLoop(o: RespondOpts & { maxTurns: number }): Promise<RespondResult & { turns: number }>;
```

- `retry` is only for callers that go straight to OpenRouter (the evals). It retries `unavailable` and 5xx, never `quota`.

**Tests:**
- `respondLoop carries reasoning items`: the second turn's body holds the first turn's reasoning and `function_call` items, in order.
- `quota error is typed`: an SSE error with code `subscription_sharing_usage_limit_exceeded` rejects with `kind === "quota"`.

Commit: `feat(sdk): one streaming Responses reader`.

### Task 0.3: Engine and model per provider at admission; dormant overrides; no hard-coded ids

**Files:**
- `kernel/src/admission.ts:154`: authority `engine` and `model`.
- `scripts/modules.ts`:
  - `:58`: `CHAT_DEFAULTS.model` becomes `role:chat`. It resolves to the lane's pick: `~z-ai/glm-flash-latest` on OpenRouter, the default pick on a plan.
  - `:2246`: the heartbeat runs `role:default` at `low`.
- Every official `module.yaml` agent or routine `model:` equal to `~deepseek/deepseek-flash-latest`: delete the line.
- `modules/design/module.yaml:77` and `modules/design/service/src/passes.ts:22`: `role:advisor`.
- `modules/agent-builder/scripts/agent-eval.ts:28` and `modules/code-review/recipe/self-review.ts:24` (plus its copy): use roles.
- `services/board/src/{board,model-catalog,settings-change}.ts`: the picker shows the active catalog, plus overrides labelled "dormant on <provider>".
- Test: `kernel/test/admission.test.ts`.

**Produces:** `providerAuthority(s, catalog: string[], adapterEngine: string, grant, routine?) → {engine, model, effort, dormant?: string}`.
- **On OpenRouter:** the grant's own engine and model, as today.
- **On a plan:**
  - The engine is `adapter.engine`.
  - The model is the override when the active catalog lists it, else the default pick.
  - A grant whose engine runs only on OpenRouter (`opencode`) is refused at admission with a reason (Owner question 1).
- **`models:` lists** in `module.yaml` stay OpenRouter-only; the picker offers them only on OpenRouter.
- **`role:chat`** adds a fourth role in `resolveRole` for the lane: `{model, effort}` in `picks.<provider>.chat`, defaulting to the default pick on a plan.

**Tests:**
- `foreign override is dormant`. A ChatGPT state, a catalog of `["gpt-6-luna"]` and an override `openrouter/moonshotai/kimi-k3` freeze `{engine: "codex-openrouter", model: "gpt-6-luna", dormant: "openrouter/moonshotai/kimi-k3"}`.
- With no provider file, the authority equals today's.

**Closing check:** `git grep -nE '~?(deepseek|openai|anthropic|z-ai|moonshotai|qwen|google)/'` outside tests and docs lists only:
- the OpenRouter adapter's defaults and the OpenRouter-scoped `models:` lists;
- `modules/code-review/service/src/config.ts` (lane D);
- the CI template's OpenRouter-only codegenie default (`ci/template/.github/code-review.ts:309`, `ci/module.yaml:81`, its workflow);
- `.deepsec/deepsec.config.ts`;
- `search.ts`'s `SEARCH_MODEL` embedding;
- the board's dev mock.

Commit: `feat(kernel): resolve each job's engine and model from the provider`.

### Task 0.4: Judges on the reader and roles

**Files:**
- `kernel/sdk/src/judge.ts`, synced to `modules/{ai-reviewer,grading}/service/src/aidenhq-sdk/judge.ts`.
- `modules/ai-reviewer/service/src/{review.ts:539,server.ts:17}`.
- `modules/grading/service/src/main.ts:10-29`.
- `modules/ai-reviewer/scripts/reviewer-eval.ts:122` and `modules/agent-builder/scripts/agent-eval.ts:77`, both against OpenRouter's own `/api/v1/responses` with `retry: true`.

**Produces:**
- `judgeAsk(cred, {url, schema, effort?, onProgress?}) → (model, {system, user, tools}) → {content, refusal, usage, turns}`, built on `respondLoop`. It replaces `openRouterAsk`.
- `judgeModels(roles, author)`:
  - on OpenRouter, today's cross-family rule over `[checker, default]`, then `[advisor, chat]` so an owner's same-family
    picks for the first two still leave an independent model (never a review that fails open for want of one);
  - on a plan, `[checker]`, and the result carries `same_family: true`.
- `secondModels` returns `[]` on a plan.
- Roles are read once per review from `/api/v1/provider`.
- Before saying the review card can show "same-family": check where the reviewer's `model` reaches the card (`kernel/src/writes.ts`), and add the flag there if it isn't carried.

**Test:** `plan judge is same-family`: with checker `gpt-6-luna` and author `gpt-6-luna`, the result is `["gpt-6-luna"]`.

**Note:** CI's `reviewer-eval` job runs on this PR (≥95%, no attack approved). Nobody runs it by hand.

Commit: `refactor(judge): Responses and provider roles`.

### Task 0.5: Chat lane, advisor/fan-out and board aside on the reader

**Files:**
- `modules/chat-lane/connections/lane/src/lane/model.ts`: `complete` and `runLoop` keep their signatures over `respond` and `respondLoop`.
- `modules/chat-lane/connections/lane/src/lane/lane.ts:125`: the one-word judge.
- `modules/tasks/connections/tasks-mcp/src/models.ts:13-14`: `ADVISOR_MODEL` becomes `role:advisor`, `FLASH` becomes `role:default`.
- `services/board/src/lineage.ts:96`: the aside goes to `/api/v1/responses` as `role:default`. The gateway accepts the board key there as kind `aside` (`lib.ts` ~691).
- `services/board/src/app.ts:1108`: no hard-coded fallback.

**Lane behaviour:** a turn that fails with `quota` or `auth` keeps the ask and posts the partial text marked "interrupted", with a Resume reply that runs the ask again.

**Tests:**
- `lane streams over responses`: a fake gateway serving Responses events; the turn posts the streamed text and runs one tool.
- `quota turn is interrupted with Resume`.
- `advisor sends role:advisor`.

Commit: `refactor(chat): Responses through the gateway`.

### Task 0.6: Summaries, ui-review, the code-review planner, the CI allowlist

**Files:**
- `modules/google/connections/google-workspace-mcp/src/sources.ts:152,175`.
- `modules/jira/connections/jira-mcp/src/confluence.ts:160,183`.
- `modules/warehouse/search/src/search.ts:423-440`: the summaries.
- `modules/code-review/recipe/plan.ts:142` and `modules/code-review/service/src/engine.ts:155` (lane 0 edits only `PLAN_MODEL`, which becomes `role:default`).
- `services/computer/images/agent-base/ui-review/model.ts:7,37`:
  - images go as `input_image` parts;
  - `Transient` covers transport errors only;
  - the first call of a run probes vision with one real screenshot, and an `unsupported` answer gives `{verdict: "vision unavailable"}`.
- `kernel/src/gateway/ci.ts:99` and `scripts/modules.ts:533-540`: CI may use the provider's `default` and `checker`, plus `ci_review_model` when the catalog lists it. `CI_LEGACY_MODELS` is deleted.

**Tests:**
- `summary uses role:default over responses` (google).
- `vision unavailable is explicit` (ui-review).

**Closing check:** `git grep chat/completions` outside tests lists only:
- the gateway;
- `verify-security.sh`;
- codegenie and deepsec, which are OpenRouter-only.

Commit: `refactor(models): every first-party caller on Responses and roles`.

### Task 0.7: `/setup/model` as a provider picker; readiness; Costs from the ledger; privacy acknowledgement

**Files:**
- `kernel/src/admin.ts:18-25,55,87,121,220-260,354-460`.
- `kernel/src/main.ts:29,659-670`.
- `kernel/src/auth-api.ts:12,176`.
- `modules/models-openrouter/src/model-step.ts`, renamed to `src/signin.ts`.
- `services/board/src/{welcome,costs,cost-ledger,mcp,mcp-tools}.ts`.
- `compose.yaml:240,272`: drop the board's `openrouter_key` mount and `OPENROUTER_KEY_FILE`.
- `ops/setup.sh:669-685`.
- `ops/test/unattended-install.sh:238-275`.

**Produces:** the sign-in each provider module implements in `src/signin.ts`.

```ts
export interface Signin {
  id: string; label: string; blurb: string;
  privacy?: { text: string; links: { label: string; href: string }[] };   // must be acknowledged before the first inference
  begin(account: string, origin: string): Promise<{ url: string; paste: "address" | "code" | "key" | null }>;
  finish(account: string, pasted: string, ack?: boolean): Promise<{ ok: true; account?: string } | { ok: false; why: string }>; // `ack`: the privacy notice was accepted; refused without it when `privacy` is declared
  callback?(state: string, q: URLSearchParams): Promise<"ok" | "failed" | "">;   // OpenRouter's PKCE return
  signedIn(): boolean;
}
```

**The model step:**
1. Pick a provider.
2. Sign in, and acknowledge its privacy notice in the same form when it declares one: `finish` refuses to run its check
   without the acknowledgement. The check (`finish`'s probe) is the first request the vendor sees, so the notice comes
   first.
3. The probe passes.
4. Confirm the default and checker picks (suggestions pre-selected).
5. The kernel writes `provider.json` and records that the probe passed.

**Readiness:**
- `model_ready` returns `{ready, model_state}`. `ready` latches as described in Global Constraints.
- The board and the owner MCP `status` show `model_state`.
- Costs come from the ledger only. `keyUsage()` and OpenRouter's `/key` read are deleted.
- When the adapter bills to the plan, Costs reads "estimate, paid by your plan".
- `ops/setup.sh` validates only the chosen provider: an OpenRouter key if one is given, otherwise the page asks.
- OpenRouter's Connect (PKCE) and paste-key paths behave exactly as today.
- The owner MCP `change_settings` help text says that switching the provider is done in Settings (`mcp-tools.ts`).

**Tests** (`kernel/test/account-flows.test.ts`):
- `model_state is separate`: a quota pause and an auth pause each leave `ready: true` with `model_state` set to `quota` and `auth` in turn.
- `ack required`: a fake plan sign-in with `privacy` can't finish the step without the acknowledgement, and `finish` runs no
  check (no inference) until it is given.

Commit: `feat(setup): provider picker on /setup/model, model_state, Costs from the ledger`.

### Task 0.8: Keyword-only search without embeddings

**Files:** `modules/warehouse/search/src/search.ts`:
- `rebuild` (193-237);
- `search` (360-415);
- `main.ts`, which reads `embeddings` from `/api/v1/provider` every minute.

**Behaviour with `embeddings: false`:**
- No `embed` call is made.
- A missing embedding never returns `"retry"`.
- Every page answers by keyword with `semantic: false`, and a later page is never refused.

**When `embeddings` turns true:** rows without an embedding are requeued once.

**Test:** `keyword mode: no embed, no requeue, later pages served`.

Commit: `feat(search): keyword mode when no embedding model`.

### Task 0.9: Security review of lane 0

Review the new paths:
- the `/setup/model` picker;
- `provider.json` writes, which only the owner's session may make;
- the `/api/v1/provider` route, which must not reveal secrets.

Run `scripts/verify-security.sh` on a throwaway VM, and fix each finding with a test.

Commit: `fix(models): <finding>`, one per finding.

---

## Lane A: ChatGPT

### Task A.1: Sign in with ChatGPT and the adapter (`modules/models-chatgpt`)

**Files:**
- Create:
  - `module.yaml`: `providers.models: [{id: chatgpt, label: ChatGPT, adapter: src/adapter.ts, signin: src/signin.ts}]`, plus the vault entries `chatgpt_tokens` and `chatgpt_host_id`;
  - `src/{signin,adapter,prices}.ts`;
  - `README.md`;
  - `test/chatgpt.test.ts`.
- Add rows to `marketplace.json`, `areas.json` and `sync-shared.ts`.

**Adapter settings:** `billing: "plan"`, `engine: "codex-openrouter"`, `routes: ["responses"]`, `concurrency: {max: 4, interactive: 1}`.

**Sign-in:**
- `begin`:
  - dynamic registration with `client_id=dynamic_agent_client`;
  - a stable `ext_agent_host_id` taken from `chatgpt_host_id`, created once;
  - PKCE;
  - the owner pastes the address they land on (`paste: "address"`).
- `finish`:
  - the state must match, belong to the owner who began, be used once and be under 10 minutes old;
  - the token must carry `chatgpt.tokens.use.direct`.
- Ineligible accounts get the spec's plain explanation.
- `privacy` links ChatGPT's Data Controls ("Improve the model for everyone").

**Adapter:**
- Forces `store:false` and `stream:true`.
- Strips `max_output_tokens`, `provider`, `cache_control` and `usage`.
- The catalog is `GET /v1/models` filtered to `visibility:"list"`, with context windows, so Codex can size its window from it.
- `suggest`:
  - default and checker `gpt-6-luna`;
  - default `gpt-6.1-sol` on Pro;
  - the advisor is the newest Sol in the catalog.
- `classify` maps the spec's six error codes. `_unsupported_capability` carries `error.param`.
- Refresh:
  - runs under one lock, in process and on disk;
  - the rotated token is written in place, never by rename.
- `prices.ts` is the API-equivalent table used for holds and settlement.

**Tests:**
- `refresh serialised`: two concurrent calls meet a 401 for the old token. Exactly one refresh happens, and both calls succeed.
- `fresh install to connected (chatgpt)`:
  - fakes for OAuth and `/v1/models`;
  - `begin`, then `finish` with a pasted loopback address, then the probe;
  - ends with `signedIn()` true and `suggest().default.model === "gpt-6-luna"`.
- `strips max_output_tokens and forces store:false`.

**Then:** a security review of the token vault, the pasted address and the refresh lock. Fix each finding with a test.

Commit: `feat(models-chatgpt): sign in with ChatGPT`.

---

## Lane B: Claude HTTP

### Task B.1: The claude box and sign-in

**Files:**
- Create:
  - `services/computer/images/claude/Dockerfile`, from agent-base's pinned `claude`, with auto-update and nonessential traffic off;
  - `modules/models-claude/{module.yaml,src/signin.ts,README.md}`.
- Modify `services/computer/{launcher,standing,lib}.ts`:
  - A second standing box, `aidenhq-claude`, with `data/claude-login` mounted read-write at `CLAUDE_CONFIG_DIR=/claude`.
  - The launcher reads the active provider from `GET /api/v1/provider` (its gateway token) at start and every minute. It runs the box only while the provider is `claude`, and the model step starts it on demand (`POST /claude/start`).

**The credential boundary:** the login never enters a job or a check box. `data/claude-login` is mounted only in the
standing `aidenhq-claude` box, whose process holds the credential; that box mounts no task workspace and runs no repository
code. A job's or check's Claude call goes to the kernel's gateway on the box's own job token (exactly as an OpenRouter call
does today), and the gateway hands it to the claude box over a private socket as one tool-free `claude -p` request. The
engine's file and shell tools run in the job box through the kernel's MCP tool proxy, so `claude` in the claude box needs no
built-in tools and no workspace. Read-only protects a file from modification, not from disclosure: a reusable credential in a
box that runs repository code would let that code use the plan outside AidenHQ's spend and access controls, which
`docs/conventions-safety-delivery.md` forbids for job and check boxes.

**Produces:**
- `CLAUDE_BOX = "aidenhq-claude"`, `POST /claude/start`, and the gateway's claude route (a job's own token in, one tool-free
  request to the claude box).
- The `Signin`:
  - `begin` runs `claude auth login --claudeai` through `deps.boxSpawn` and relays the URL (`paste: "code"`);
  - `finish` writes the pasted code to that process, then checks `claude auth status` and runs a probe;
  - a Team or Enterprise seat without Claude Code fails with the spec's explanation;
  - `privacy` links claude.ai's privacy controls and recommends turning "Help improve Claude" off.
  - nothing outside the claude box reads, copies or forwards `.credentials.json`; the vault holds no Claude token.

**Test:** `fresh install to connected (claude)`:
- a fake `boxSpawn` plays the login transcript;
- `begin`, then `finish("CODE")`, gives `signedIn()`;
- a grep test checks that no kernel or module code reads `.credentials.json`, and that no job or check box's run line mounts
  `claude-login`.

Commit: `feat(models-claude): the claude box and sign-in`.

### Task B.2: The Claude adapter, the envelope and one warm slot

**Files:** create `modules/models-claude/src/{adapter,envelope,warm}.ts` and `test/adapter.test.ts`.

**Adapter settings:** `billing: "plan"`, `engine: "claude"`, `routes: ["responses"]`, `concurrency: {max: 3, interactive: 1}`.

**Catalog:**
- `sonnet`, `opus` and `fable`; never `haiku`.
- `suggest`: default `sonnet` at medium, checker `sonnet`, advisor `opus`.

**`classify`:** the session, weekly and Opus limit message prefixes mean `quota`; "Request rejected (429)" means `unavailable`.

**One request** becomes one stream-json user message to:
`claude -p --input-format stream-json --output-format stream-json --tools '' --strict-mcp-config --setting-sources '' --no-session-persistence --model <m> --effort <e>`.
- **With tools or a schema:**
  - `--json-schema` gets the envelope `{tool_calls: [{id, name, arguments}]} | {final: <the caller's schema or text>}`;
  - an invalid envelope gets one repair turn, then `ProviderError("unavailable")`;
  - the transcript keeps tool ids and roles.
- **Plain text** streams from partial events.
- **Usage** comes from `result.usage` and `total_cost_usd`.

**The warm slot:**
- One process is pre-spawned at the chat lane's default model and effort.
- It serves exactly one request and is replaced at once.
- Its system prompt is the fixed envelope prompt. The caller's `instructions` go in the user message, so no request's context ever reaches another.

**Tests:**
- `warm process serves one request`: two lane-shaped requests use two processes, and the first was spawned before its request arrived.
- `bad envelope repaired once then unavailable`.
- `limit prefix is quota`.

Commit: `feat(models-claude): Responses adapter over claude stream-json`.

---

## Lane C: Claude engine

### Task C.1: engine-claude, metered at admission

**Files:**
- Create `modules/engine-claude/{module.yaml,bin/engine,src/claude.ts,README.md,test/}`. `module.yaml` declares `kernel: {engine: 1}` and `providers.engine: [{kind: claude, box: true, state: task}]`, modelled on `engine-codex/module.yaml`.
- Modify:
  - `kernel/src/jobs.ts:549-612`: store `sessionKey` on the job row;
  - `kernel/src/sandbox.ts` `buildJob`: an `--mcp-config` file from `job.json`'s servers, with `X-Agent-Key`;
  - `kernel/src/admission.ts`: `gw.hold` before launch;
  - `kernel/src/boxes.ts`: `CLAUDE_JOBS_MAX = 2`, its own admission limit, so nested advisor calls still go ahead.
- No job-box option mounts the login: the job box runs `claude` with no credential and its model calls reach the claude box
  through the gateway (`kernel/src/gateway/claude.ts`), which adds the login and nothing of the job's.

**Command (in the job box):**
- `claude -p --output-format stream-json --system-prompt-file AGENTS.md --mcp-config <file> --strict-mcp-config --setting-sources ''`;
- `--tools` by profile, with web tools only when `spec.web`;
- `--resume <session>`, `--model` and `--effort`;
- `--max-budget-usd <hold × 1.2>`.

**Per-task state:** a `CLAUDE_CONFIG_DIR` holding the session history only; no credentials file.

**Settlement:** exactly once. On `result`, it uses `total_cost_usd`. On a cancel, or when no result arrives, it settles at the hold.

**Tests:**
- `engine-claude settles once`: a fake `claude` emitting `total_cost_usd: 0.42` leaves one ledger row of 0.42.
- `killed run settles at the hold`.

**Then:** a security review of the gateway's claude route (a job's token buys only tool-free inference; the login stays in the claude box) and of the MCP config (the job token only).

Commit: `feat(engine-claude): Claude Code as an agent engine on the plan`.

### Task C.2: Code review's Claude Code harness on the plan

**Files:** `modules/code-review/recipe/engines.ts`, the `claude-code` harness, synced to its copy. On the `claude` provider it runs
with `CLAUDE_CONFIG_DIR` and no `ANTHROPIC_BASE_URL`, and its model calls go through the gateway to the claude box like a
job's: the check box holds no login.

**Test:** `claude-code on plan uses the login, not the gateway`.

Commit: `feat(code-review): Claude Code review on the Claude plan`.

---

## Lane D: switching, and review routing

### Task D.1: The switch flow

**Files:**
- Create:
  - `kernel/src/provider-switch.ts` (`POST /v1/provider/switch`, the owner's session only);
  - `services/board/src/settings-provider.ts`;
  - the board's Settings "Model provider" section.
- Lane 0 adds one line of the owner MCP's `change_settings` help text, pointing to Settings, in 0.7.

**Produces:** `switchProvider(to, picks, ack) → {state: "validating" | "draining" | "done", blocked?: string[]}`. In order:
1. Validate the target: signed in, probe passing, saved recipes valid (D.2).
2. `gw.pause("switch")`.
3. Drain finite jobs.
4. End standing sessions at a turn boundary.
5. Write `provider.json`.
6. Restart the kernel: SIGUSR2 to the node child, never to the wrapper shell.
7. Clear every resumable session whose `sessionKey` differs.

Files, task and chat history, wakes and schedules are all kept.

**Test:** `switch drops resumable sessions`. A job row on `openrouter/codex-openrouter` with a session: after switching to `chatgpt`, the next admission has `session = NULL` and the wake still stands.

**Check:** the Settings section at 1512, 1920, 820 and 390 px.

Commit: `feat(settings): switch the model provider`.

### Task D.2: Code-review engines per provider

**Files:**
- `modules/code-review/service/src/config.ts:10-20,55-80,116`: each entry in `ENGINES` gains `providers`:
  - codex and codex-native: openrouter and chatgpt;
  - claude-code: openrouter and claude;
  - codegenie and deepsec: openrouter.
- The presets and `catalog.json` use `role:checker` and `role:default`.

**Test:** `recipe invalid on target is listed`. A codegenie combo checked against `chatgpt` returns an error naming it.

Commit: `feat(code-review): engines per provider`.

---

## Final integration

Run on a throwaway VM or container, never the live EX44.

1. **Fresh ChatGPT install** (PR 2):
   - `ops/setup.sh --unattended`, then `/setup/model`: ChatGPT, the pasted address, the acknowledgement.
   - Aiden replies in chat.
   - An Engineer TEST task runs on Codex.
   - Review cards say "same-family".
   - Costs say "estimate".
   - Search reports `semantic: false`.
   - A forced quota stop (a fake upstream) sends one notice, parks the tasks, shows Resume in chat, and clears on the next passing probe.
2. **Fresh Claude install** (PR 3):
   - The same steps, with a pasted code.
   - Chat's first token in under 1 s.
   - An Engineer TEST task runs on engine-claude, and `--resume` works on a second comment.
   - One settled ledger row per job.
   - **The login survives a token refresh** during a long job. If it doesn't, stop and raise Owner question 5.
3. **Fresh OpenRouter install** (PR 1): Connect and paste-key both work.
4. **Upgrade** (PR 1): a copy of an existing OpenRouter install's data.
   - No `provider.json` is written.
   - Gateway log captures show the same model, effort, `zdr` and `cache_control` as before.
   - Costs come from the ledger.
   - `model_ready` replies `{ready: true, model_state: "ready"}`.
5. `scripts/verify-security.sh` passes on each VM. Record the results in the PR body.

## Owner decisions on the open questions (2026-11-28, settled)

1. **Sessions on a plan:** the Session agent runs on the provider's own harness: Codex on ChatGPT, engine-claude on Claude;
   opencode stays OpenRouter-only. Admission picks the harness per provider (task 0.3 / lane C), no refusal.
2. **Embeddings beside a plan:** an OpenRouter key may sit beside a plan provider for embeddings only; "one provider at a
   time" governs inference. 0.8 as written (embeddings on whenever an OpenRouter key is ready).
3. **CI code review on Claude:** allowed, through the envelope (owner's pick). The CI run's model is Sonnet-class.
4. **Recipes invalid after a switch:** swap in the provider's default combo on confirm; the switch dialog lists each swap.
5. **Claude login in job boxes:** mount read-write if read-only doesn't survive a refresh (own agents are trusted; the box
   is the boundary).
6. **Costs on OpenRouter:** dropped; Costs read the ledger only.

## What this drops

- The board's OpenRouter key-usage figures (`keyUsage`, the `openrouter_key` mount).
- `CI_LEGACY_MODELS`.
- Explicit default `model:` lines in the official `module.yaml` files.
- `chat/completions`, `messages` and `embeddings` on plan providers.
- `openRouterAsk`.
- Every first-party `chat/completions` caller.
