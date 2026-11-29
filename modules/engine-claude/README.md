# engine-claude

## What it does

Claude Code as the engine for agent jobs when the model provider is your Claude plan (`models-claude`). Each job runs the
unmodified `claude` binary in its agent computer, signed in with your own login (the claude box's, mounted into the job's box;
never read or copied by AidenHQ). Two engines:

- `claude`: one turn per job (crew and Engineer jobs). The agent's handbook is the system prompt, its connections are MCP
  servers through the box gateway, and the task's Claude Code session is resumed on the next job.
- `claude-session`: a long-lived session (the Session agent): comments arrive as live input, and its connections are code (the
  kernel's tool files). It has no terminal view yet.

Claude Code calls Anthropic itself, so the gateway can't meter its calls. The kernel reserves a budget for each job before it
starts, passes it on as `--max-budget-usd`, and settles it from what Claude Code reports (`total_cost_usd`, an API-equivalent
estimate: your plan pays). A plan limit fails the job with Claude Code's own words, and the kernel pauses the provider.

## Connect

Nothing to connect here: sign in with Claude on the model step.

## What agents get

No tools. It provides the `engine` role. Web search and fetch are off for a job whose agent turns web search off.

## New installs

In the default bundle. It runs only while the model provider is Claude.
