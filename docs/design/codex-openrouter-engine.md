# The Codex engine (codex-openrouter)

The one engine for Engineer jobs. Codex (`codex app-server`, JSON-RPC over stdio: `thread/start`, or `thread/resume` with the
session) runs OpenRouter models through the model gateway, inside the job's agent computer. Code: `modules/engine-codex`
(engine@1: `bin/engine`, `src/engine.ts`, `src/codex.ts`);
the kernel builds the job in `kernel/src/sandbox.ts` (`buildJob`, `engineState`).

## How a job runs

- **In a box.** `buildJob` writes `job.json` and `docker exec`s the engine in the Engineer's computer (`box: true`; an engine
  that doesn't run in a box is refused). No repo code runs on the host. The box is the boundary, so Codex's own sandbox is
  off (`danger-full-access`, approval `never`).
- **Model.** Provider `or` points at the box gateway's `/api/v1` (`wire_api="responses"`) with the job's run token
  (`AIDENHQ_RUN_TOKEN`); the OpenRouter key never reaches the job. Model is the agent's `model:` or the task's override,
  effort its `reasoning_effort:` (`-c model_reasoning_effort`). The gateway forces Zero Data Retention routing and records
  and caps usage.
- **Off:** ChatGPT connectors, browser and computer use, image generation, memories, hooks and plugins.
- **Events.** App-server notifications become engine events: the thread id is the session, usage is the delta of the
  thread's cumulative token count for this job's turns (a resumed thread replays its old total first), plus messages, plan
  and tool calls. The job's last turn's last message is the final.
- **Comments steer the running job** (`live_input: true`). A comment on the task while a turn runs goes in as `turn/steer`
  (read at the turn's next model request; a running tool call finishes first); one that arrives as a turn ends starts the
  next turn, and the earlier turn's words are posted as a reply. The job ends when a turn completes with no comment waiting.
  A stop or timeout (SIGTERM) interrupts the turn and keeps the comments Codex never took in `pending.json` in the Codex
  home, which the task's next job sends first.
- **Pinned protocol.** app-server is experimental and changed between Codex releases; the engine is built against the
  version `services/computer/images/agent-base/Dockerfile` pins, and a bump checks it against the regenerated schema.

## Codex home, instructions, skills

`CODEX_HOME` is per task (`state: task`), so no task reads another's transcripts, and `thread/resume` finds the task's
threads. Before every run the kernel removes `AGENTS.md`, `AGENTS.override.md`, `skills`, `config.toml`, `auth.json`,
`hooks.json`, `rules`, `plugins` and `.agents` (the module's `reset`), then places the agent's compiled handbook as
`AGENTS.md` and its module skills as `skills/<name>` (regular files only, read-only), so no run leaves instructions or
skills for a later one. The handbook is the one for the job's kind of run (`config/handbooks/<id>.<task|routine|heartbeat>.md`,
which sections serve which run: `docs/configuration.md` `prompts:`) and is frozen per session: a resumed session gets the text
its first job had, kept one file per engine, agent and task under the kernel's own state root (`<state>/frozen-handbooks/`, never
in the writable engine home, so a link a job leaves there can't reach the host; a link or a directory at that path is refused,
and a copy that is gone starts a fresh session rather than resume one onto changed text), so Codex never sees its instructions
change; a task's 20th job starts a fresh session (its prompt is the full one) with the current handbook and memory, and
so does an Engineer's first job after a landed publish, led by a handoff ([conversational-engineers.md](conversational-engineers.md)).
Connections are MCP servers in the Codex home at the box's `/c/<connection>/mcp`; there are no
local stdio servers. Codex's own bundled skills (imagegen, openai-docs, skill-creator, skill-installer) are off
(`skills.bundled.enabled=false`): their listing is prompt text on every call, and the agent's own skills are separate.

## Web search

A job gets `web_search="live"` unless its agent sets `web_search: disabled` (`web="disabled"`). Every jobcap an agent is
granted applies to its jobs.

## Tools in the box

The `aidenhq` command (`services/computer/images/agent-base/bin/aidenhq`) calls the kernel with the job's token. Git writes
(`publish`, `merge`, `close`, `create-repo`, `apply`) are write records the kernel tiers; see
[approvals.md](approvals.md).
