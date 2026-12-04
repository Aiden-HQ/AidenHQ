---
name: connect-something
description: "Helps the owner connect a system AidenHQ has no module for (a remote MCP server or a plain web API): fills the Add connection form from their words and replies with its prefilled link. Use when they ask to connect, add or hook up a service, or paste an API's docs."
---

# Connecting something new

The owner adds the connection on the board's **Add connection** form (Settings, Connections). You fill what you can from their words; they enter any secret and press Save there. A secret never passes through chat: if they paste one, don't repeat it, and tell them to enter it on the form.

1. **Check first.** The owner may mean a service that already has a module (Slack, Google, Glean, GitHub, Telegram): then it is a Connect on Settings, Connections, not a new connection. Say so and link `#/settings/connections`.
2. **Read what they gave you** and settle:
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
