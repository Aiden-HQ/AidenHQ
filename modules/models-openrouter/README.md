# models-openrouter

## What it does

OpenRouter as the model provider: it asks for your OpenRouter key. Any model OpenRouter lists works by its id: the gateway
prices each call from OpenRouter's own models list and records what OpenRouter billed for it. An id OpenRouter doesn't list
is refused.

It is the default provider (`providers.models`, its adapter `src/adapter.ts`): an install that never chose one on the model
step runs on it with these picks: default `~deepseek/deepseek-flash-latest`, checker `~openai/gpt-luna-latest`, advisor
`~openai/gpt-sol-latest` and the chat lane `~z-ai/glm-flash-latest`. Every call goes up with zero data retention, an
Anthropic model gets a cache breakpoint, every call carries its caller (an agent, else the kind of check) as an `x-session-id`
so OpenRouter keeps that caller on one upstream host and its prompt cache stays warm across runs, and a cut-off call is settled from OpenRouter's record of it. It serves every
route (Responses, chat completions, Anthropic messages, embeddings), and it serves embeddings beside a plan provider when
its key is set.

## Connect

Choose OpenRouter on the model step (`/setup/model`) and either Connect (OpenRouter's OAuth sign-in, where the address can
be called back) or paste a key (`openrouter_key`, `sk-or-...`). One small call to the default model checks it before it is
saved; an account without credit is told so, with Retry. It goes into the vault and only the kernel's model gateway reads it.
Set a spend limit on the key itself. The sign-in is `src/signin.ts`.

## What agents get

No tools. Agents name a model by id (for example `~deepseek/deepseek-flash-latest`, `~openai/gpt-luna-latest`,
`~openai/gpt-sol-latest`), and the gateway checks it against OpenRouter's list and the install's spend limit.

## New installs

In the default bundle. Every install has a spend limit of $50 a day (`spend_day_usd`) and $1000 a month (`spend_month_usd`); past either a call is
refused and you are told once. Raise it in Settings.
