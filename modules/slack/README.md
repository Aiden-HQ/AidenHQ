# slack

## What it does

Slack in two parts. Basic: agents read Slack as you (search, channel and thread history, canvases) through Slack's MCP
server, in every Slack workspace you connect, save drafts, and send after review. Advanced, with your own Slack app: the instance's bot and live listener
(Socket Mode) that feeds triage and the warehouse (`src_slack`), a command channel to chat with Aiden, Slack DMs as a
transport for owner-channel's notify (a question's options and one-tap answers show as buttons; a press is your own message, or your answer to that question, and the buttons then disappear; a typed reply is ordinary chat with Aiden; approval cards stay off Slack), and reviewed posting.

## Connect

Board, Settings, Connections, Slack (`#/setup/slack`): your organisation's app, or one AidenHQ makes for you from a pasted Slack App
Configuration Token (`apps.manifest.create`; the token is used once and never kept), then **Connect**, which signs you in with
the recommended reads (no permission picker on a first connect; **Change access** on the connection opens it later). The app
declares `chat:write` for `slack_send_message_draft`; granting that scope is yours to tick under Change access.

**Advanced: Aiden's Slack bot** (Settings, Connections, Slack, "Advanced" link; `#/setup/slack?path=advanced`; optional, about five
minutes). It adds live triage and 📌 tasks, the `src_slack` warehouse, the bot DM, channel binding and summoning: the same app
with the bot, Socket Mode and events (made, or added to the app made for the sign-in; beside an organisation's sign-in it is your
own app). Install it on its page in Slack, paste the bot token (`slack_live_bot_token`) and the app-level token
(`slack_live_app_token`: no Slack API makes it), then DM the bot the pairing code.

### More workspaces

Settings, Connections, Slack lists each connected workspace (Working, Stopped working, Reconnect) and marks the primary: the
first one connected, or where Aiden's bot lives. **Add a Slack workspace** makes an app in that workspace from an App
Configuration Token for it (or takes the Client ID of an app already there), then signs in with it. Each workspace keeps its
own app and sign-in in slack-mcp's `/state/workspaces.json`; Slack's MCP server serves only a workspace's own app, so one app
can't sign in to several. Reconnect uses the workspace's own app, and a sign-in that lands in another workspace changes
nothing. Disconnect signs a workspace out and deletes its `src_slack` rows; the primary stays while the bot lives there or
other workspaces are connected. When a workspace's admins approve apps, the sign-in comes back refused: ask them to approve
it and press Connect again (the app is kept), or ask them to share the channels you need into the primary with Slack Connect.
The bot, its live events, summoning and the command channel stay in the primary workspace.

**Events from the other workspaces.** The bot's workspace has the live feed. Every other connected workspace reaches the event log
from the same 15-minute gap pass that fills `src_slack` (one reader; each pass re-reads the last two hours and the events' ids
dedupe). What it posts is what needs you: a DM, a group DM, or a message that mentions you (`data.catch_up: true`), not every
channel's chatter. Its resource is `<team id>:<channel id>` and its event id `<team id>:<channel id>:<ts>` (so no id collides with
another workspace's or the bot's), with `data.team` and `data.workspace`; its link names the workspace; it is never addressed to a
bot, and never carries the summon path's `from_owner` (summoning is the bot workspace's). The owner's own message there does carry
`data.from_owner: true`, so triage can see that it answers an open task. The bot workspace's own DMs and mentions carry `data.catch_up` too, so one
selector (`connection: slack`, `data: { catch_up: true }`) reads them across all workspaces. Slack states no event scope (it reads
as `*`), so there is none to extend. A person's channel message that @mentions another bot of the workspace (or an agent's app)
and not the owner carries `data.other_bot: true`: it is that bot's ask, and Intake leaves it (a mention of one of this instance's
bots is `to_agent` instead, the owner naming themself keeps it theirs, and a reply in a thread the owner started stays theirs).

An app made before this page lacks the 📌 reaction events: the page offers "Update your bot app" (`apps.manifest.update`),
then a reinstall in Slack. The bot is never installed by an OAuth redirect: Slack refuses bot scopes on a PKCE app's
localhost redirect and takes server redirects over https only (`slack-app-manifest.yml`).

### Hosted: Slack over HTTP (`slack_events: http`)

The hosted platform makes the app for the instance from `slack-app-manifest.hosted.json` (the advanced manifest with `{{domain}}`,
`{{slug}}` and `{{handle}}` filled in; `node scripts/slack-manifest.ts --write` regenerates it) and gives the instance the app's
Client Secret and Signing Secret (`slack_client_secret`, `slack_signing_secret`). Nothing of Socket Mode shows: no App Configuration
Token, no pasted tokens.

- **Routing (prerequisite):** the product's own front doors (Caddy in `exposure: public`, the Cloudflare tunnel) serve the board and
  sign-in, not the module services: `/slack/events` must be routed to `slack-live:8089` (its own `port: 8089`) by the ingress the
  instance runs behind, before Slack can verify and deliver. With no separate ingress (a self-hosted `slack_events: http` behind only the
  built-in Caddy), add that route there yourself or stay on `socket`.
- **Events:** Slack posts events, the `/aiden` command and interactivity to one address, `https://<domain>/slack/events`
  (`slack-live` port 8089, `src/events-http.ts`). The `v0` signature is checked over the raw bytes with a 5-minute window before
  anything is parsed; the payload must name this app (`api_app_id`) and a workspace the instance knows (the bot's, or one the owner
  connected). Slack gets its 200 only once the event is durably stored (the same body Socket Mode runs, `socket.ts handleEnvelope`);
  any failure is a 500 and Slack retries, and a repeated event is dropped by its id. There is no timer.
- **Connect:** the one Slack sign-in on the board is Slack's v2 install: one approval gives the owner's reads (user scopes) and the
  instance's bot (bot scopes, the manifest's `HOSTED_BOT_SCOPES`). `slack-mcp` keeps the owner's token as always and saves the bot token
  to the module's state folder before the sign-in answers; `slack-live` reads it from there (`src/bot-token.ts`) and restarts once to hold
  it. The kernel's runtime-secret route replaces that file write when it lands. The owner then pairs by DMing the bot the code, as in
  Socket Mode.
- Socket Mode stays the self-hosted default (`slack_events: socket`).

## Summoning (advanced only)

Writing `cc <Agent>`, `@<Agent>` or `<Agent>@AidenHQ` in your own Slack message hands it to that agent as a task (the kernel's
summon path). slack-live is the Slack side of the contract:

- It marks each event `from_owner` (the author is the paired owner's user id, no bot or app marker, decided in code) and
  gives it its conversation: `thread` is `thread_ts`, or the message's own ts for a top-level channel message. A DM has one
  only for a reply inside a thread (so that thread is its own conversation, and the reply goes into it).
- It answers the kernel's `POST /summon/context|reply|react` (`src/summon.ts`) as you: reads and the 👀 reaction and the
  reply are Slack calls made with your sign-in's user token, through slack-mcp's relay (`/internal/post-message`,
  `/internal/add-reaction`: two fixed shapes, so the token never leaves slack-mcp). `reply` threads under the conversation's
  root in a channel, renders `[label](url)` as `<url|label>`, and a repeated `key` posts once. Ids are the event ids
  (`<channel>:<ts>`).
- The owner's own summons are answered by the instance bot (the Aiden app) wherever it can post: under the agent's name
  (`username`, `chat:write.customize`), signed, in a public channel (`chat:write.public`) or a private channel or group DM the bot
  is in. Where Slack turns the bot away (`channel_not_found`, `not_in_channel`: a DM, a conversation the bot is not in), `reply`
  posts from the owner's account through the relay instead. Without a bot token the owner's account always answers. The reply is
  tried on the bot first, so the owner's account is the fallback, never the first choice.
- Every call refuses (409) unless slack-mcp's sign-in is the account that paired the bot: attestation is the paired owner's,
  the token is the sign-in's, and they must be one person. Connect Slack as the paired account.
- The sign-in needs the user scopes `chat:write` and `reactions:write`: the advanced manifest adds them; an app connected
  before needs Connect again (a refused call says so).
- Messages the gap sync finds that the kernel didn't take are kept and retried on the next pass. The gap sync posts only news: a message or reply new to the store and dated after the channel's history line (when its first pass began); what existed before is history and goes to the warehouse alone. After slack-live was down for over half an hour, its first pass also checks each channel's newest 200 stored threads for replies the socket missed. A channel's cursor is saved as each history page ends, so a read that times out leaves the channel due with its pages kept and the next pass (15 minutes later) resumes from there rather than from the gap's start; that pass records `finished` false and a `gap` marker on the channel, and its pending threads are retried. A real network or database error still fails the whole pass.

## What agents get

- `slack`: every tool takes an optional `workspace` (a team id; default the primary). The four searches
  (`slack_search_public`, `slack_search_public_and_private`, `slack_search_channels`, `slack_search_users`) run in every
  workspace when it is left out, each result block naming its workspace, with one cursor for the next page of all of them;
  a workspace that failed is named with its error, and one that errored keeps its place in the cursor, so paging on asks it
  again. Writes go to one workspace, never several, and must name it with `workspace`: a filed approval then lands where the owner
  saw it even if the primary moved since. Reads such as
  `slack_search_public`, `slack_read_channel`, `slack_read_thread`; write
  `slack_send_message_draft` (needs the `chat:write` user scope: the basic app declares it, Connect pre-selects the reads only,
  and an owner who wants drafts saved as them ticks `chat:write` there, so without it a call asks for the scope rather than
  saying Slack doesn't offer the tool); destructive (reviewed, named grants only) `slack_send_message`, `slack_schedule_message`,
  `slack_add_reaction`, `slack_create_canvas` and others. An agent's message ends with its signature (setting
  `agent_signature`), appended by the kernel before review; a draft carries none.
- `slack_live` (advanced): read `slack_owner` (the paired account, else the sign-in's), `slack_channel_context`; write `slack_post` and
  `channel_memory`, granted per agent.
- Every agent post is a record the AI reviewer reads first. A destination outside `slack_post_channels` is raised on its card.
  The setting lists channels, so a DM is always raised; the card names the user the DM is with.
- `slack_post` takes a channel, a DM conversation id (D…) or a user id (U…, which the bot opens a DM with); the read and binding tools stay channel-only.
- One Slack thread bound to an agent is one conversation for it (`conversation_reply` answers in it); its text is fenced data.

## How people reach an agent (advanced only)

Every entry point is an event with `to_agent` on the kernel's summon path (`src/map.ts` classifies a message once, `src/reach.ts`
runs the apps). The precedence is the same live and on a gap replay: the owner's command DM (Aiden's chat), a bound channel (a
mention of the bot there goes to the bound agent, 30 an hour per channel), an addressed bot (a DM, or a mention), else a plain event.
`message` and `app_mention` for one message are one event (`reach_seen`).

- **The instance bot (the default).** Anyone's DM or @mention is `to_agent: "*"`, `entry: slack:bot`: a name in the message picks
  the agent, otherwise Aiden hands it on. The reply (`reply_as: agent`) is posted by the bot with `username` set to the agent's name
  (bot scope `chat:write.customize`, in the advanced manifest; an app made before needs "Update your bot app" and a reinstall).
  The bot's avatar stays (Slack needs a public `icon_url`, and the board's faces aren't public); `icon_emoji` is used when the kernel
  sends the agent an emoji. `users:read` names the sender (`author_name`).
- **An agent's own Slack app (opt-in).** List the agent in the setting `slack_agent_apps` (`{ agent }`), make its app with slack-live's
  `/setup/app` route (`agent` in the body: the app is named after the agent and has no user token, events or `/aiden`; the board's
  setup form for it comes with the teammate page's "How to reach" card), and paste
  its two tokens into the secret `slack_agent_apps`: `{"aria": {"app_token": "xapp-…", "bot_token": "xoxb-…"}}`. slack-live reads the map every
  30 s: one installation record per app (`inst:<app id>`), one Socket Mode worker per record, each with its own socket, token and
  state (`/healthz` `agent_apps`). A pair is checked first and refused unless proven (both tokens one app, which needs the bot scope `users:read`; the
  instance bot's workspace; not an app already in use, the instance's own included); a changed pair stops its old worker before the new one starts. Events carry `to_agent: <key>`,
  `entry: slack:app:<app id>`, and the owner is the same Slack user id as the pairing. Replies, context and 👀 use that app's bot token.
  Cutting over an existing app: stop its old Socket Mode consumer first, since two consumers split events.
- An instance app made before the bot scope `users:read` cannot be matched to its tokens: slack-live still listens (an upgrade never cuts DMs),
  `/healthz` says to update and reinstall the app (Update my app on the Slack setup page), and pairing waits for that. A proven mismatch (both tokens
  answer, different apps) keeps the socket off.
- Every call the kernel makes names the conversation's `entry`; the entry picks the token. An owner chat (`cc <Agent>`, no entry) is
  unchanged: as the owner, through slack-mcp's relay.

## New installs

In the default bundle. Until you connect, a banner says the agents can't read Slack, and nothing is posted. Once you are
signed in without a bot, Settings, Connections shows Slack live as needing you: Slack triage and 📌 tasks need the bot.
src_slack's gap sync reads as you, in every connected workspace, through slack-mcp's relay of the sign-ins
(`slack_relay_key`); slack-live never holds your user tokens. An instance from before several workspaces moves its one
sign-in into `workspaces.json` on start, as the primary, and relabels its existing `src_slack` rows with that workspace once
(the first workspace verified, kept even if a later primary moves, so the rows stay with the workspace they came from).
