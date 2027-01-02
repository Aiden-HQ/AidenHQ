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
   reconnects) only on `invalid_grant`, `invalid_client`, `unauthorized_client` or the names Slack and GitHub give the same
   refusals (`REFUSED_CODES` in `oauth.ts`); those naming the client mark the sign-in app refused, whose tile asks to fix the app's settings. Any other answer (another 4xx, a 429, an answer that can't be read) is the vendor
   being unavailable, and a new refresh token in an unreadable answer is still kept.
8. **Health comes from real use.** Every vendor exchange (an agent's read, a write's send, a module's credentialed
   `http.fetch`, a probe) tells the connection's health in `outbound.ts`'s terms: any answer (a 429 rate limit included) is healthy, a 5xx, 408 or no
   answer within the connection's own time is unavailable, and a caller's end is no evidence. One unavailable exchange is a blip and changes nothing: the connection reads "Not answering" only once two in a row found no answer with no answer between (counted in memory per connection, so a restart forgets it; any answer resets it). A refused sign-in (unauthorized) is never counted: it asks for a reconnect at once. A 401 renews the exact credential
   sent, once, under its account lock: a read goes again with the replacement, a write never does. A key or token that can't be
   renewed is sent once more by a read, and only its second 401 asks for a reconnect. An unavailable vendor reads
   "Not answering, retrying" (no Reconnect); the minute pass rechecks it four at a time, 30 s each, backing off 1 to 30 minutes.
   After 24 hours it reads "Not answering" under Needs you, and the owner is told once per outage; after that it shows on the Connections page alone. A saved token or a refresh is
   never proof it is back: a probe, an MCP tool list, an adapter's pairing or a real call is, and for an HTTP connection with no
   probe of its own, any answer from its address.
9. **Only the vendor ends a sign-in.** What is ours never asks for one again. A module that was refused and loads again gives its
   connections back as the saved sign-ins leave them. A refused sign-in is checked again on the same backoff as a problem, so one the
   vendor takes again comes back by itself, for the connections that borrow it too; the chosen model provider's saved login is
   checked on that backoff too, while it doesn't read connected. A saved sign-in is bound to its address, tenant, app and the connections that
   borrow it (`credentials.ts`), and never to its scopes: an official module's update may add a scope, a host or a borrowing
   connection. An address, tenant or sign-in app that a setting changed, or a local or third-party module whose borrowing connections changed, needs a new one.

A fresh install shows each vendor with its honest path: "Sign in" where possible, else "Create a small app" with the
manifest link, with the organisation pre-selected from the email domain when listed. Nothing is required to reach Aiden.

## The Connections page

`#/connections` (`core/web/src/Connections.tsx`) reads top to bottom: **Needs you** (broken sign-ins, a saved copy that fails,
and additions not finished yet, the first one holding the page's primary action), **Connected** (who uses each, **Manage**),
**Fits what you've connected**, **Add a service**, then **Optional extras** and **Built in** folded. A row opens the
connection's details: state, Test, accounts, **Saved copy for search** (the "Keep a saved copy" switch and each warehouse
source with its state and Resync), its tools, setup ways and technical details.

**Add a service** holds what is installed and not connected, then the listed services of `core/web/src/gallery.ts`, with
search. An installed connection's row says what it is for in its module's `connections.<name>.about` (at most 40
characters; `core/test/gate/connections-listed.test.ts` holds official modules to it), never a cut setup sentence: `why` is
the sentence on the connection's own page. A listed row is data: name, one line, address, sign-in type and logo. Adding a service is adding a row (run
`bun scripts/logos.ts` when it names a new logo; marks come from the pinned `@iconify-json/logos` and `simple-icons` sets, and
a letter tile stands in). A service an official module covers leads to that module. A server is listed only when its public
metadata (protected-resource and authorization-server documents) shows it registers a public client at sign-in, and its docs
name no allowlist of clients: an install has any address, and nobody registers it first.

## Adding one: two steps

For a listed service, or any MCP server or web API (**Add a custom connection**, `#/connections/add`):

1. **Save and sign in** (`AddConnection.tsx`): kind, address, name (filled in from the address) and how it signs in (the
   service's own sign-in, a key or token, or none). One press tries a key or open server first, saves the connection **with no
   tool on**, and opens the sign-in. A listed service's **Connect** does the same in one press.
2. **Confirm what agents can do** (`ConfirmConnection.tsx`, `?saved=<name>`): the tools are looked up by themselves and shown
   as Reads, Changes or Can't be undone (from what the server says about itself, so a person checks them; only the last is
   reviewed, and it starts off). The chief of staff (reads) and the researcher (reads and changes) start picked, with any other
   agent a choice away; a destructive tool reaches an agent only by name. A web API also says what it is for, takes its docs
   and offers "Review every call". **Turn on** saves the tools, then the grants.

A connection with no tool saved is unfinished: it sits under Needs you with **Finish setting up**, so closing the page loses
nothing. The address takes prefill parameters `name`, `kind` (`mcp` or `http`), `url`, `header` and `guide`, and never a
secret: Aiden answers "connect our Notion MCP" with that link (chief-of-staff skill `connect-something`), and the owner MCP's
`connect` tool returns the bare form address as `add_connection`.

An added connection's dialog holds its tools (with "N new tools" after **Refresh tools**: a tool the owner hasn't confirmed
arrives off), who uses it, its notes and **Remove**. A connection a module ships shows its tools read-only ("See its tools");
its tools and grants change in git.

A listed OAuth connection signs in through the one sign-in mechanism, on `/api/connections/:id/connect`
(`core/src/board/connections.ts`). The redirect is `register` without an own client and `preregistered` with one.

## Fits what you've connected (owner, 2026-12-08)

Connections shows up to three modules that fit what is connected, each with **Turn on** (the `module` setting, with Undo):
`GET /api/library/suggestions`. They come from the official catalogue only, the folder the product ships
(`ModuleDirs.official`, which the host reads for manifests because an off module is not loaded): never a marketplace listing, so a
third-party or local module is never offered. A module qualifies when its row is off, one of its routines is not shipped paused,
and it declares required `recipe.needs` (a connection, or a module meaning all its connections; `name?` is optional) that are all
connected (an optional `name?` need counts once its provider is on), the scheduler's own reading. The section stays until the module is on, and nothing is recorded as offered.
