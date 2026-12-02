# lightdash

## What it does

Lets agents answer metric questions from your Lightdash semantic layer: Lightdash's hosted MCP server passed through as
you, with its projects, explores, governed metrics, saved charts and dashboards. It is declared in YAML alone: the connector
(`modules/connections`) serves it.

## Connect

Board, Settings, Connections: press Connect Lightdash and allow access. Lightdash asks which access to grant (`read`,
`write`, `mcp:read`, `mcp:write`); pick `mcp:read` alone for read-only use. Setting `lightdash_mcp_url` defaults to
Lightdash Cloud (`https://app.lightdash.cloud/api/v1/mcp`); an organisation on its own `*.lightdash.cloud` host sets its
address there.

## What agents get

The `lightdash` connection. Reads: `list_projects`, `get_context`, `list_explores`, `grep_fields`, `get_metadata`,
`search_field_values`, `find_content`, `list_content`, `read_content`, `resolve_url`, `list_verified_content`,
`run_metric_query`, `query`, `get_query_result` and `render_chart`. Destructive: `run_sql` (arbitrary SQL with the
project's warehouse credentials), reached only by a grant that names it, and every call is reviewed first.

## New installs

Not in the default bundle: nothing runs until you enable it. Once enabled, the board shows a banner until you connect,
and calls say how to connect. No agent holds the connection until a grant names `lightdash`.
