# linear

## What it does

Your Linear for your agents: Linear's hosted MCP server, passed through whole as you. Agents list and read issues,
comments, projects, cycles, milestones, documents and initiatives, and (when granted by name, each call reviewed first)
write. Its connection is declared in YAML (`upstream`) and served by the connector (`modules/connections`); a small sync service feeds the warehouse and Intake.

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

## Warehouse and Intake

`linear-sync` (a service of this module) writes `src_linear` (issues updated in the last 30 days then every change,
comments on the issues you are assigned or created, projects, cycles, people) and posts the owner's news to the kernel's
event log. It reads through the `linear` connection with the module's own token (`calls:`), so there is no second
sign-in. It polls every 5 minutes with a two-hour overlap and dedupes by id: a webhook can't be registered with the
connector's token or reach a tailnet or LAN install. The first pass is baseline rows and posts nothing. The news is
`issue_assigned` (an issue newly assigned to you: Intake files your task from it, in code) and `comment` (by someone else
on an issue you own or created; `mentions_me` when it names you). People are matched by the email Linear gives
(`src_linear.users`).

## New installs

Not in the default bundle: enable it from the board.
