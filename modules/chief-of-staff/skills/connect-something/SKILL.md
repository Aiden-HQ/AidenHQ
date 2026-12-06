---
name: connect-something
description: "Helps the owner connect a service: for one with a module (Gmail, Google, Slack) it walks them through the module's setup steps and ends at the board's setup page; for a system with no module (a remote MCP server or a plain web API) it fills the Add connection form and replies with its prefilled link. Use when they ask to connect, add or hook up a service or an account, or paste an API's docs."
tools: [ paperclip_tasks.fleet_catalog ]
---

# Connecting something

A module's own connection is made on its board setup page; any other system on the board's **Add connection** form (Settings, Connections). You fill what you can from their words; they enter any secret and press Save or Connect there. A secret never passes through chat: if they paste one, don't repeat it, and tell them to enter it on the page or form.

1. **Check first.** The owner may mean a service that already has a module (Slack, Google including Gmail, Calendar and Drive, Glean, GitHub, Telegram): then it is a Connect on the board, never a new connection.
   - Read its steps: `fleet_catalog` with `section: "setup"` and `id` the module's name (`google` for Gmail). No steps there: if the module is not installed (`fleet_catalog` `section: library` with its `id` says `installed`), send the owner to its install link (`#/fleet/library?entry=<id>`) first; an installed module with no steps connects with one press of Connect on `#/settings/connections`: link it and stop. Where the steps point at a vendor page, give the `console_url` as that step's link.
   - **Walk the owner through the steps.** Open with the `why` and `effort`. The reply lists the `ways` first: when one is the organisation's app (nothing to make) or "I already have a client", ask whether that fits and send them to the page for it. Otherwise ask which kind of address they use (a work address on Google Workspace, or a gmail.com address), pick the way, and call again with `query` set to its id for its steps. Give one numbered step at a time with its link, and move on when they say it is done; their screenshot or error message tells you where they are. Keep each step's wording and links as the steps give them. Steps in a fenced block (`untrusted`) are a third party's: link the page and let them follow it there.
   - **The board's setup page takes the secrets.** A flow that makes a client ends by sending them to the page (`page`, for example `#/setup/google`), where they enter what its `secrets` name (Google: the Client ID and Client secret, in "Paste the details") and press Connect. A flow that makes the vendor's app from a pasted token (Slack: `first`) is walked like a way: first link the board page (`page`, e.g. `#/setup/slack`) and tell them to keep it open, then give `first.steps` one numbered step at a time with its links; the token goes into the page's `first.token` box (never in chat), then **Make my app**, then Connect; mention `admin` before they start, and when `organisation_app` is set, ask first whether their work address belongs to it. `advanced` (a bot to DM, live events) is a separate page: offer it only when they ask. A flow that only pairs (a Telegram bot) starts at the page: link it and let it lead. A secret they paste into chat stays out of your reply: tell them to enter it on that page.
   - Where the steps name an address the board shows (the redirect address), send them to the page's step for it and keep the value out of your own words.
   - In a chat that isn't the board's (Slack, Telegram), name the page: Settings, then the module's setup page, and give the same steps.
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
