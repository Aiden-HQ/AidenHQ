# linear

## What it does

Your Linear for your agents: Linear's hosted MCP server, passed through whole as you. Agents list and read issues,
comments, projects, cycles, milestones, documents and initiatives, and (when granted by name, each call reviewed first)
write. It is declared in YAML alone (`upstream`): the connector (`modules/connections`) serves it.

## Connect

Board, Settings, Connections: press Connect Linear and allow access, choosing `read` alone for a read-only connection or
`read` and `write`. The address is fixed (`https://mcp.linear.app/mcp`). Linear registers AidenHQ as its client
dynamically and sends the browser back to the board's own https address: one click. On a board with no https address the
sign-in returns to `http://localhost:3121/linear/callback` and its address is pasted back into the dialog.

## What agents get

The `linear` connection, granted to no agent until one names it.

- Read: issues, comments, projects, teams, users, statuses, labels, cycles, milestones, documents, initiatives, status
  updates. `get_notifications` (your inbox) is `named`.
- Destructive (reviewed, named grants only): every write (`save_*`, `create_*`, `delete_*`, sharing, notifications). An
  agent's `save_comment` ends with its signature.

Linear's docs list no tools: the tags come from public repos that call the hosted server, until a signed-in `tools/list`
confirms them. A tool Linear adds later reaches nobody until it is tagged.

## New installs

Not in the default bundle: enable it from the board.
