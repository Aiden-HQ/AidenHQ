# Connections: sign in by default, your own app only for more

Extends [guided-setup.md](guided-setup.md). By default a module needs only a sign-in (MCP + OAuth). An owner makes their own
app only for more features (a bot, live events, merges as a bot). Code cites the numbered items under "How it works" as
"§<n>" (the GitHub one is §6).

## Who signs in how

| User | Slack | Google | GitHub, Atlassian, Notion, Linear, Glean |
|---|---|---|---|
| Member of an org that runs internal apps (listed in the catalog) | Sign in, with the org's app | Sign in, with the org's Internal client | Sign in |
| Anyone, vendors that self-register | | | Sign in |
| Anyone else | One small app from a manifest link | Own Desktop client, guided | |

A shared app shares only the sign-in: each person's token reaches only their own data and stays on their own instance. A
bot is never shared (a bot token is the app's one install in a workspace), so advanced mode always uses the person's own app.

## How it works

1. **One module per vendor, basic and advanced.** `slack` and `github` each carry a basic part (a sign-in) and an advanced
   part on the same module page ("Create your own app to unlock: a bot, live events, ..."), set up by the module's
   `board.setup_flows` (steps with `mode: advanced`, `capabilities`, completion by a secret). The advanced
   services idle until their credentials exist. GitHub's code host (App-key holder and token broker) stays isolated inside
   the module.
2. **One client path per connection.** Each OAuth connection reads its client from its own fields (`client_id`, optional
   public secret; `vendor/oauth.ts` `client()`). Three ways fill them: nothing (vendors that self-register); **choosing your
   organisation** in setup (`core/modules/organisations.json`: name, email domains, per-connection client IDs;
   `core/src/modhost/organisations.ts` pre-selects the one matching the admin's email domain and, on choosing it, writes
   only the compiled catalog's values through the admin secret write); or the guided own-app flow, which ends by writing the
   same fields. Orgs join by PR. Safe to publish (owner rule): a client ID is public, no secret is listed (Slack uses PKCE;
   Google's Desktop secret is non-confidential by Google's definition) and the vendor refuses anyone outside the org. Never
   bot credentials. "Use my own app" replaces the client explicitly; a failed sign-in never switches clients silently.
3. **Headless sign-in.** Connect opens the vendor in the laptop browser; the redirect lands on the board's callback
   (`<board origin>/<vendor>/callback`), or the person pastes the redirected address back. GitHub uses device flow (a
   code typed at github.com) with the AidenHQ OAuth App's public client ID shipped in the product.
4. **Slack.** One app for both modes, made from the manifests in `core/modules/slack/src/app-manifests.ts` (the "create app" and "upgrade"
   links come from it). Basic: user scopes for search and history, `pkce_enabled`, `is_mcp_enabled`; no secret anywhere.
   Advanced adds bot scopes, Socket Mode, DM and mention events and `/aiden`.
5. **Google.** `google-workspace-mcp` with a Desktop client, loopback or paste-back, pasted on the board at
   `#/connections/setup/google`. The guide shows Internal vs External and the 7-day testing expiry before starting. Multi-account.
6. **GitHub.** One device sign-in. The token is the bearer to GitHub's official
   MCP, read-only (every tool outside the module's read list is refused), and the code host's: code reaches GitHub only through its
   reviewed push, PR and merge records, as the owner and labelled as AidenHQ (trailer and footer).
7. **An outage is not a sign-out.** A token refresh that has run out and that the vendor can't answer (502, 503, 504 or a
   timeout) is retried three times within one ~18 s budget, then reads "<vendor> is unavailable"; a token not yet run out is
   refreshed with one attempt, then keeps serving, so a caller's deadline isn't spent. A refresh is refused (the owner
   reconnects) only on `invalid_grant`, `invalid_client` or `unauthorized_client`; the last two mark the sign-in app refused,
   whose tile asks to fix the app's settings. Any other answer (another 4xx, a 429, an answer that can't be read) is the vendor
   being unavailable, and a new refresh token in an unreadable answer is still kept.
8. **Health comes from real use.** Every vendor exchange (an agent's read, a write's send, a module's credentialed
   `http.fetch`, a probe) tells the connection's health in `outbound.ts`'s terms: any answer (a 429 rate limit included) is healthy, a 5xx, 408 or no
   answer within the connection's own time is unavailable, and a caller's end is no evidence. One unavailable exchange is a blip and changes nothing: the connection reads "Not answering" only once two in a row found no answer with no answer between (counted in memory per connection, so a restart forgets it; any answer resets it). A refused sign-in (unauthorized) is never counted: it asks for a reconnect at once. A 401 renews the exact credential
   sent, once, under its account lock: a read goes again with the replacement, a write never does. An unavailable vendor reads
   "Not answering, retrying" (no Reconnect); the minute pass rechecks it four at a time, 30 s each, backing off 1 to 30 minutes.
   After 24 hours it reads "Not answering" under Needs you, and the owner hears once a day. A saved token or a refresh is
   never proof it is back: a probe, an MCP tool list, an adapter's pairing or a real call is.

A fresh install shows each vendor with its honest path: "Sign in" where possible, else "Create a small app" with the
manifest link, with the organisation pre-selected from the email domain when listed. Nothing is required to reach Aiden.

## Add connection: any MCP server or web API, from a form

For a system no module covers, Connections, **Add connection** (`#/connections/add`,
`core/web/src/AddConnection.tsx`) is one screen; the kernel keeps the list. Top to bottom:

1. **What it is.** A name (2 to 31 lower-case letters, digits and underscores, free of every module's name) and a kind: an MCP server
   address or a web API's base address.
2. **How it signs in.** Sign in with the service (OAuth; "Bring your own client" fields only when the service asks for one),
   a key or token (header name and value, kept in the vault and never shown again), or none.
3. **Test it.** An MCP server lists its tools. A web API calls a path the owner gives (a harmless read) and shows the status
   and the start of the answer. An OAuth service that needs sign-in first says so: save, press Connect, and its tools appear.
4. **Tools** (MCP). Each tool with the class the kernel proposed (read, write reviewed, destructive) that the owner can change
   or switch off. Over 20 tools the form says that every agent carries all of them and suggests switching some off.
5. **What agents should know** (web API). A one-line "what it's for" and pasted docs (together the connection's guide), and a
   "review every call" switch for an API whose GETs change things; otherwise GET reads freely and everything else is reviewed.
6. **Who uses it.** Aiden (reads) and the Researcher (reads and reviewed writes) start ticked, from the kernel's defaults by
   role; any other agent is picked with read or read and reviewed writes. A destructive tool reaches an agent only when that
   agent is given it by name.
7. **Save**, the one primary action; it says what is missing while it can't be pressed. A save is the owner's own task and
   record; OAuth connections save first, then open their dialog to Connect, Refresh and confirm the tools (save again).

The address takes prefill parameters `name`, `kind` (`mcp` or `http`), `url`, `header` and `guide`, and never a secret:
Aiden answers "connect our Notion MCP" with that link (chief-of-staff skill `connect-something`), and the owner MCP's
`connect` tool returns the bare form address as `add_connection`.

Each connection added here is a tile under **Added by you** (state, agents, tools on). Its dialog holds the tools (with "N new
tools" after **Refresh tools**: a tool the owner hasn't confirmed arrives off), who uses it, **Reconnect** for OAuth and
**Remove**. A connection a module ships (Glean, Lightdash) shows the same dialog read-only, from its own tile's "See its
tools", with Refresh only: its tools and grants change in git.

A listed OAuth connection signs in through the one sign-in mechanism, on `/api/connections/:id/connect`
(`core/src/board/connections.ts`). The redirect is `register` without an own client and `preregistered` with one.


## Fits what you've connected (owner, 2026-12-08)

Connections shows up to three modules that fit what is connected, each with **Turn on** (the `module` setting, with Undo):
`GET /api/library/suggestions`. They come from the official catalogue only, the folder the product ships
(`ModuleDirs.official`, which the host reads for manifests because an off module is not loaded): never a marketplace listing, so a
third-party or local module is never offered. A module qualifies when its row is off, one of its routines is not shipped paused,
and it declares required `recipe.needs` (a connection, or a module meaning all its connections; `name?` is optional) that are all
connected (an optional `name?` need counts once its provider is on), the scheduler's own reading. The section stays until the module is on, and nothing is recorded as offered.
