# models-chatgpt

## What it does

ChatGPT as the model provider: sign in with your ChatGPT plan (Plus, Pro or Business) on the model step and the fleet runs on
it with no API key. It signs in and calls models the way Codex CLI, Hermes Agent and OpenClaw do (design:
`docs/design/chatgpt-codex-backend.md`).

- Sign-in is OpenAI's device code for Codex's public client: the model page shows a code, you enter it at
  auth.openai.com/codex/device and approve, and the page moves on by itself. If device code sign-in is off for your account,
  the page says to turn it on in ChatGPT's settings (Settings → Security), or, on a Business workspace, to ask an admin to
  grant Workspace permissions; a refused sign-in also links OpenAI's Codex auth page. The new login replaces the saved one
  only after it lists your models and answers a test call.
- Calls go to `chatgpt.com/backend-api/codex/responses` (`store:false`, `stream:true`, finished at `response.completed`), with
  your account's headers. Fields the backend rejects (`max_output_tokens`, `temperature` and others) are removed; leading
  system text becomes the required `instructions`. No chat completions, Anthropic messages or embeddings on this provider.
- Sessions take live input here: a session job runs on opencode (the adapter's `session` engine) over the Responses route, while
  every other profile runs Codex.
- The model list is your account's (`GET …/codex/models`). Suggested picks: default and checker the newest Luna (the newest Sol
  on Pro), advisor the newest Sol.
- Plan limits: usage counts against your ChatGPT plan's Codex limits. Reaching one pauses inference once and tells you when it
  resets; an ended login asks you to sign in again. Neither blocks the board or Settings.
- Spend: plan usage is recorded as an API-equivalent estimate (`src/prices.ts`) and the install's spend limit applies.

## Tokens

`chatgpt_tokens` (the token set) lives in the vault, mode 0600. Only the kernel's model gateway reads or refreshes it, one
refresh at a time (refresh tokens rotate). A login from the old "Sign in with ChatGPT" path no longer works: the provider asks
you to sign in again.

## Privacy

Prompts, code, tool results and screenshots go to OpenAI under your ChatGPT account's consumer terms (no zero data
retention). Turn off "Improve the model for everyone" in ChatGPT's Data Controls to keep them out of training.
