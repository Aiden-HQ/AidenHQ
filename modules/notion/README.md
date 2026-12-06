# notion

## What it does

Your Notion for your agents: Notion's hosted MCP server, passed through whole as you. Agents search the workspace,
open pages and databases, read rows, comments, meeting notes and page history, and (when granted by name, each call
reviewed first) write. Its connection is declared in YAML (`upstream`) and served by the connector (`modules/connections`); a small sync service feeds the warehouse and Intake.

## Connect

Board, Settings, Connections: press Connect Notion and allow access. The address is fixed (`https://mcp.notion.com/mcp`).
Notion registers AidenHQ as its client dynamically and sends the browser back to the board's own https address: one
click. On a board with no https address the sign-in returns to `http://localhost:3121/notion/callback` and its address
is pasted back into the dialog. A workspace admin may limit a connection's tools in Notion; comments and suggested
edits need a Business or Enterprise plan.

## What agents get

The `notion` connection, granted to no agent until one names it.

- Read: search, comments, users and teams, data-source queries, meeting notes, page versions and backlinks.
  `notion-fetch` (its options open your memories and signed file links), cross-app search (`notion-ai-search`, `notion-connector-search`), personal memories, calendars, file links, Skills and Custom Agent
  sessions are `named`: only a grant naming them reaches them.
- Destructive (reviewed, named grants only): every write, including page and database changes, suggested
  edits, files, calendar events and Custom Agent sessions.

The tags come from Notion's tool list (developers.notion.com/guides/mcp/tools-faqs); a tool Notion adds later reaches
nobody until it is tagged. `notion-create-comment`, `notion-update-comment` and `notion-create-suggested-edit` (its optional `comment` starts a discussion) are left untagged on purpose: a comment lands as yours and its text
argument isn't documented, so it can't carry the agent signature yet. Probe them on a signed-in instance, then tag them
with `signed`. `notion-search` can return a connected app's results when the workspace connects one, within your own Notion access.

## Warehouse and Intake

`notion-sync` (a service of this module) writes `src_notion` (pages, database rows and databases the owner edited or
recently viewed, the latest comments text per page, people) and posts the owner's news to the kernel's event log. It
reads through the `notion` connection with the module's own token (`calls:`), so there is no second sign-in. It polls
every 5 minutes and re-reads what it watched (a row or an event id that is unchanged is a no-op): Notion's MCP has no
"changed since" tool, and a webhook can't be registered with the connector's token or reach a tailnet or LAN install.
The first pass is baseline rows and posts nothing. The news is `comments`: new activity in a comment thread that
mentions you or that you wrote in. Intake reads these like any source and judges them (`triage` references). A page the
owner neither edited nor viewed recently is not watched. A Notion plan without editor filters or date sorting drops those
options: the pass records the notice as a gap. Match people by the email Notion gives (`src_notion.users`).

## New installs

Not in the default bundle: enable it from the board.
