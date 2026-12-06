# notion

## What it does

Your Notion for your agents: Notion's hosted MCP server, passed through whole as you. Agents search the workspace,
open pages and databases, read rows, comments, meeting notes and page history, and (when granted by name, each call
reviewed first) write. It is declared in YAML alone (`upstream`): the connector (`modules/connections`) serves it.

## Connect

Board, Settings, Connections: press Connect Notion and allow access. The address is fixed (`https://mcp.notion.com/mcp`).
Notion registers AidenHQ as its client dynamically and sends the browser back to the board's own https address: one
click. On a board with no https address the sign-in returns to `http://localhost:3121/notion/callback` and its address
is pasted back into the dialog. A workspace admin may limit a connection's tools in Notion; comments and suggested
edits need a Business or Enterprise plan.

## What agents get

The `notion` connection, granted to no agent until one names it.

- Read: search, fetch, comments, users and teams, data-source queries, meeting notes, page versions and backlinks.
  `notion-fetch` (its options open your memories and signed file links), cross-app search (`notion-ai-search`, `notion-connector-search`), personal memories, calendars, file links, Skills and Custom Agent
  sessions are `named`: only a grant naming them reaches them.
- Destructive (reviewed, named grants only): every write, including page and database changes, suggested
  edits, files, calendar events and Custom Agent sessions.

The tags come from Notion's tool list (developers.notion.com/guides/mcp/tools-faqs); a tool Notion adds later reaches
nobody until it is tagged. `notion-create-comment`, `notion-update-comment` and `notion-create-suggested-edit` (its optional `comment` starts a discussion) are left untagged on purpose: a comment lands as yours and its text
argument isn't documented, so it can't carry the agent signature yet. Probe them on a signed-in instance, then tag them
with `signed`. `notion-search` can return a connected app's results when the workspace connects one, within your own Notion access.

## New installs

Not in the default bundle: enable it from the board.
