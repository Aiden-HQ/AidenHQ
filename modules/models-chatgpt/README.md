# models-chatgpt

## What it does

ChatGPT as the model provider: sign in with your ChatGPT plan (Go, Plus, Pro or Business) on the model step and the fleet
runs on it with no API key. It uses OpenAI's official Sign in with ChatGPT path for open-source apps (a preview); on a
cloud server it is personal use of your own plan.

- Sign-in is authorization code + PKCE with a dynamically registered client. The browser ends on a `127.0.0.1` address that
  can't load on the server: paste that address into the board and the server finishes the sign-in.
- Only `POST /v1/responses` (`store:false`, `stream:true`, finished at `response.completed`). Fields the preview rejects
  (`max_output_tokens` and others) are removed. No chat completions, Anthropic messages or embeddings on this provider.
- Sessions take live input here: a session job runs on opencode (the adapter's `session` engine) over the Responses route, while
  every other profile runs Codex. The session offers only the models this list shows.
- The model list is your account's (`GET /v1/models`, `visibility: "list"`). Suggested picks: default and checker
  `gpt-6-luna` (the largest 5-hour allowance on Plus and Business), default the newest Sol on Pro, advisor the newest Sol.
- Plan limits: a limit stop pauses inference once and tells you (with a link to ChatGPT's usage page); an ended login asks
  you to sign in again. Neither blocks the board or Settings.
- Spend: plan usage is recorded as an API-equivalent estimate (`src/prices.ts`) and the install's spend limit applies.
- Enterprise and Edu workspaces (and Business without admin permission) aren't eligible; the sign-in says so.

## Tokens

`chatgpt_tokens` (the token set) and `chatgpt_host_id` (a stable id for this install) live in the vault, mode 0600. Only the
kernel's model gateway reads or refreshes them, one refresh at a time (refresh tokens rotate).

## Privacy

Prompts, code, tool results and screenshots go to OpenAI under your ChatGPT account's consumer terms (no zero data
retention). Turn off "Improve the model for everyone" in ChatGPT's Data Controls to keep them out of training.
