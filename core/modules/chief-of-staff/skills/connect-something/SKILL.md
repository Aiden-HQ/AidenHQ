---
name: connect-something
description: "Helps the owner connect a service: for one with a module (Gmail, Google, Slack) it checks the module and sends them to the board's guided setup page; for a system with no module (a remote MCP server or a plain web API) it fills the Add connection form and replies with its prefilled link. Use when they ask to connect, add or hook up a service or an account, or paste an API's docs."
---

# Connecting something

A module's own connection is made on its board setup page; any other system on the board's **Add connection** form (Settings, Connections). You fill what you can from their words; they enter any secret and press Save or Connect there. A secret never passes through chat: if they paste one, don't repeat it, and tell them to enter it on the page or form.

1. **Check first.** The owner may mean a service that already has a module (Slack, Google including Gmail, Calendar and Drive, Glean, GitHub, Telegram): then it is a Connect on the board, never a new connection.
   - Check it with `fleet_catalog`: `section: "modules"` says whether the module is installed and on, `section: "connections"` whether its connection is connected (`status`). Not installed: send the owner to the [Library](#/fleet/library) to add it first.
   - **The board walks them through the setup.** An installed module whose connection needs setup has a guided page that asks for each step and value in turn, and takes the secrets: link it as `#/connections/setup/<module>` (Google, including Gmail: `#/connections/setup/google`; Slack: `#/connections/setup/slack`) and say it leads from there. One with no setup connects with one press of Connect on `#/settings/connections`: link that and stop. A secret they paste into chat stays out of your reply: tell them to enter it on that page.
   - Their screenshot or error message from the page tells you where they are: answer that step's question in one or two lines and send them back to the page.
   - In a chat that isn't the board's (Slack, Telegram), name the page: Settings, Connections, then the module's Set up.
2. **For a system no module covers, read what they gave you** and settle:
   - `name`: one word of lower-case letters, digits and underscores that names the service (`notion`, `billing`).
   - `kind`: `mcp` when they give an MCP server address or say "MCP"; `http` for a plain API (a base address and docs).
   - `url`: the https address they gave. Never invent one; if they gave none, leave it out.
   - `header`: only for a key or token they said goes in a named header (`X-Api-Key`); leave it out for sign-in with the service (OAuth), which is the default.
   - `guide`: for a web API, the docs or notes they pasted, trimmed to what an agent needs (paths, fields, rules), under 1500 characters.
3. **Reply with the link,** in the board's own address form, every value URL-encoded and left out when unknown:
   `[Add the connection](#/settings/connections/add?name=notion&kind=mcp&url=https%3A%2F%2Fmcp.notion.com%2Fmcp)`.
   In a chat that isn't the board's (Slack, Telegram), name the page instead: Settings, Connections, Add connection, with the values to type.
4. **Say what happens next, in two lines:** they check the name and address, press Test, choose which tools are on and who uses it (you read it; the Researcher reads and has its writes reviewed), then Save. Writes on a new connection are always reviewed first.
5. A web API's "what it's for" is theirs to put in one line on the form; offer a suggestion drawn from their words.

Never create or change a connection yourself: only the owner's own Save does that.
