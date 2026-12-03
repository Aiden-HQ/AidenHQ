# lightdash

## What it does

Lets agents answer metric questions from your Lightdash semantic layer: Lightdash's hosted MCP server passed through as
you, with its projects, explores, governed metrics, saved charts and dashboards. It is declared in YAML alone: the connector
(`modules/connections`) serves it.

## Connect

Board, Settings, Connections: press Connect Lightdash, give your organisation's Lightdash MCP address
(`lightdash_mcp_url`, `https://<host>.lightdash.cloud/api/v1/mcp`) and allow access. Each organisation has its own host, so
Connect asks for it first, prefilled as `https://<company>.lightdash.cloud/api/v1/mcp` from your email's domain; change it if
yours differs. If Lightdash refuses the sign-in (an account not in that organisation), the dialog shows its message and the
address again. Lightdash asks which access to grant (`read`, `write`, `mcp:read`, `mcp:write`); pick `mcp:read` alone for
read-only use.

The address was the `lightdash_mcp_url` setting before; an apply moves a set value into the vault secret once.

## What agents get

The `lightdash` connection. Reads: `list_projects`, `get_context`, `list_explores`, `grep_fields`, `get_metadata`,
`search_field_values`, `find_content`, `list_content`, `read_content`, `resolve_url`, `list_verified_content`,
`run_metric_query`, `query`, `get_query_result` and `render_chart`. Destructive: `run_sql` (arbitrary SQL with the
project's warehouse credentials), reached only by a grant that names it, and every call is reviewed first.

## New installs

Not in the default bundle: nothing runs until you enable it. Once enabled, the board shows a banner until you connect (and give the address),
and calls say how to connect. Once it is connected, the Researcher, the Architect and sessions read it (`lightdash?: read`); any other agent needs a grant naming `lightdash`.
