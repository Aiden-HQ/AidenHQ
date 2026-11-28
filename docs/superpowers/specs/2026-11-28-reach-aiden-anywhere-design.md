# Reach Aiden anywhere: WhatsApp and the phone app (design)

Date: 2026-11-28. Status: draft for owner approval. Launch group 2.

## Intent

AidenHQ's announcement is next week. Anyone who installs it should be able to reach Aiden from the phone they already carry,
be told when something needs them, and decide it in one tap, whatever exposure mode their server runs in. Two surfaces get
there:

1. **WhatsApp as the user's own account** (a linked device). For most of the world it is the main messenger. The user chats
   with Aiden there, Intake triages their WhatsApp chats into `src_whatsapp`, and agents send as them through the reviewed
   write gates, exactly as the `telegram` module does for Telegram.
2. **The board as a phone app.** It is installable to the home screen, gets push notifications for what needs the user,
   offers one-tap approvals and shows live status.

Both deliver through `owner-channel`: they are two more channels in its one routing path, sharing its notify and the
kernel's
channel card/token contract. Neither adds a second way to reach the owner.

## Owner decisions (2026-11-28, fixed)

- WhatsApp is a **linked device on the user's own account**, not the Business API. Setup documents the ban risk.
- The `telegram` module's design (`2026-11-27-telegram-module-design.md`) is the template.
- **Discord is out** for now.
- **Library: the most stable one, Go allowed.** We use whatsmeow (Go), driven by a TypeScript service the way TDLib is.
- **The chat with Aiden** is a WhatsApp group named "Aiden" that holds only the user. The fallback is their "Message yourself"
  chat, used only if WhatsApp refuses a one-member group; the build decides which, once.
- **Where messages go is configurable.** WhatsApp and push are entries in owner-channel's existing **Message channels**
  setting (`notify_transports`). WhatsApp is a *silent* channel, because WhatsApp never rings the user for their own account's
  messages. Decisions and alerts skip a silent channel whenever a ringing one is set up.
- **Cloudflare mode:** the board gets its own tunnel hostname behind board sign-in (password + TOTP). This is the same
  exposure as public mode, with no Cloudflare Access in front.
- **Local mode** stays desktop-only. It has no route to a phone, and setup says so.
- **One-tap approvals:** Approve and Reject buttons on the notification where the platform supports them (Android, desktop
  Chrome). They spend the same single-use card tokens Telegram buttons spend. iPhone opens `#/approvals/<id>`.
- **#1769** (the opencode web view of a session on the phone) is **out**. It stays in the backlog.
- **Simplicity:** the design must be as simple and maintainable as it can be, while keeping the setup easy and the features
  that make this useful for many users.

## Goals

- WhatsApp:
  - QR (or phone-number code) sign-in from the board in about two minutes;
  - live ingest of DMs and groups;
  - the history WhatsApp sends a new linked device;
  - Intake triage;
  - read, search and reviewed sends for agents;
  - summoning (`cc Aiden` in any chat);
  - the Aiden group as a chat with Aiden, which also receives owner-channel messages and approval cards.
- Phone app:
  - install to the home screen on iOS and Android;
  - push for owner-channel messages and pending cards;
  - Approve and Reject from the notification;
  - the app badge shows the count of things that need the user;
  - Home and the fleet are live, as on desktop;
  - works in public, tailscale and cloudflare modes.

## Non-goals

- WhatsApp Business API, Discord, and SMS.
- WhatsApp channels (newsletters), Status updates, calls, and media storage. Media is kept as metadata only, as in Telegram.
- Paging WhatsApp server history beyond what the phone sends at link time. WhatsApp keeps no server-side history.
- Offline use of the board. The service worker serves push, nothing else, and has no cache.
- A native app, and #1769.

## Anti-goals

- **Getting the account banned.**
  - Sends are rate-capped in code.
  - The module never bulk-sends, never joins or creates chats on its own (the Aiden group is created once, at setup, by the
    user's action), and never adds contacts.
  - Presence is never set to "available".
- **Touching read state.** No read receipts are ever sent, and the user's phone keeps its notifications.
- **A lock-screen approval of something the user did not see.** The notification shows the card's sentence. The token is
  bound to the card's digest, and a stale card's token fails.
- **Two delivery paths.** Push and WhatsApp are owner-channel transports and kernel channels, nothing else.
- **Leaking credentials.** Message text is untrusted data and fenced wherever an agent reads it. Push payloads are encrypted
  end-to-end (RFC 8291); the push service never reads them.

## Today (research, 2026-11-28)

**owner-channel**
- Messages queued in the kernel (`kernel/src/notify.ts`) are routed by `modules/owner-channel/connections/notify`. Each goes
  to the first channel in `notify_transports` that delivers it. The channel the owner last wrote from goes first.
- Delivery is `POST /v1/notify/send {to, message}`. The kernel then POSTs to that module's `providers.channel.transport`
  (`/transport/send`) with the module's own token, and the transport answers `{sent}` or `{sent:false, off:true}`.
- Channel names are hard-coded in three places:
  - `transportOf` in the connection's `notify.ts`;
  - the `via: telegram|slack` unions (kernel `notify.ts` and `relay.ts`, the connection's `notify.ts` and `threads.ts`);
  - the setting's default.

**Cards**
- A channel module (`privileged: [speaks-as-owner]` plus `providers.channel`) pulls pending cards from
  `GET /v1/channel/cards`. Each comes with single-use approve and reject tokens bound to {card, digest, channel, decision},
  stored as sha256 only (`kernel/src/channels.ts`).
- It spends one with `POST /v1/channel/decide {token}`, which burns every token of that card. The `<channel>_decide` setting
  gates which cards get tokens.
- Owner chat goes to `POST /v1/channel/owner-message`.
- `channel-telegram` is the reference: `approvals.ts` and `send.ts`.

**`telegram` (own account)**
- One service, `telegram-live`, is the only client of the account. It runs:
  - TDLib driven over JSON;
  - the warehouse writer for `src_telegram`;
  - the kernel event outbox;
  - MCP tools;
  - one write kind per action, executed by its executor;
  - the summon adapter (`context`, `reply`, `react`);
  - the board sign-in (`board.signins` with `mode: qr`).
- It is **not** a channel: the owner's Telegram chat with Aiden is the `channel-telegram` bot.

**Board**
- Vite + React with hash routes (`#/approvals/<id>`), and live updates over SSE (`/api/events`).
- Needs you is built in `services/board/src/home.ts`. Each row already has a dedupe key (`id:since`).
- `manifest.webmanifest` has one 627 px icon. There is no service worker. The only notifications use `new Notification()`
  while the page is open (`web/src/notify.ts`), which phone Chrome refuses.
- Writes need a session, JSON, `X-AidenHQ-Board: 1` and a same-origin `Origin`.
- The CSP allows a same-origin worker.

**Exposure** (`docs/design/access.md`)

| Mode | Board address | Phone can use it |
|---|---|---|
| public | `https://<ip>`, Let's Encrypt | Yes |
| tailscale | `https://<host>.<tailnet>.ts.net` | With the Tailscale app on. Push arrives either way. |
| cloudflare | Not served (the tunnel carries only shared apps and My apps) | No (this design adds it) |
| local | SSH tunnel to `127.0.0.1:3121` | No |

## Approaches considered

**WhatsApp library**
1. **whatsmeow (Go), picked.** It is maintained by the author of the mautrix bridges, which run it at scale, and it follows
   protocol changes quickly.
   - It handles multi-device, app-state sync (mute, archive, pin), history sync on link, and pairing by QR or phone-number
     code.
   - License: MPL-2.0, file-level copyleft. Our module stays MIT: we don't modify its files, and the module's `LICENSES`
     lists it.
2. **Baileys (TypeScript, used by OpenClaw).** It is in our stack, but it has a longer history of breaking on protocol
   changes, and the owner allowed Go for stability.
3. **Dismissed.** The Business Cloud API (owner: not the user's account) and a Matrix bridge (heavy).

**How Go sits in the module**
1. **Picked: a small Go program `wa` as a child of the TypeScript service, speaking JSON lines over stdio.** It is the shape
   `td.ts` already has with TDLib. The Go side is only the protocol: connect, pair, events and calls, about 600 lines. All
   AidenHQ logic (filter, store, outbox, MCP, executor, summon, channel) is TypeScript, copied from `telegram-live` and its
   `aidenhq-sdk`, so it stays one language for the logic and one service.
2. **The whole service in Go.** That would mean porting the SDK pieces (caller, executor, fence, MCP), which is more code and
   a second implementation of the contracts.
3. **Two services (a Go bridge and a TS app over HTTP).** That adds two containers, a network contract and a split lifecycle
   for one session.

**Where push lives**
1. **Picked: a `channel-push` module.** It is a channel like any other: providers.channel.transport, card tokens and
   `speaks-as-owner`. Its small service holds the VAPID keys and the subscriptions and sends Web Push. The board adds only
   generic phone-app pieces (manifest, service worker, a "Phone app" settings card) and proxies two calls to the module. This
   needs no kernel change to the channel contract, and turning the module off turns push off.
2. **The board as the transport.** It is the board's own feature, but the board is the root compose service, not a channel
   module. The kernel would need a special case, and `via: board` already means "the owner wrote on the board".
3. **WhatsApp or Telegram only, no push.** WhatsApp can't ring, and Telegram needs a bot set up. It fails the "everyone gets
   told" goal.

## Design

### 1. owner-channel: two more channels, one generic rule

- `transportOf` and the `via` unions gain `whatsapp` (module `whatsapp`) and `push` (module `channel-push`). The channel id
  stays the module name minus `channel-`, so the ids are `whatsapp` and `push`.
- **Silent channels.**
  - `providers.channel` gains an optional `silent: true`. Compile writes it to `modules.json`, and owner-channel reads it with
    the transport list. Only `whatsapp` sets it.
  - `order()` moves silent channels to the end for `decision` and `alert` messages, even when the owner last wrote from one.
    The ringing channels are tried first.
  - Routine messages follow the owner's order unchanged.
- **Cards are routed once (Codex).** Today only `channel-telegram` polls `/v1/channel/cards` and renders every card on its
  own, outside `notify_transports`. With push and WhatsApp added, each card would ring on every channel at once.
  - The kernel queues each new card as one owner-channel message: kind `decision`, carrying `card: <id>` and its sentence.
  - owner-channel routes it like any decision. The chosen transport fetches that card's tokens
    (`GET /v1/channel/cards?card=<id>`, the same token rules) and renders its buttons or reply prompt.
  - `channel-telegram`'s independent card loop is deleted. Its typed `apply WOR-…` keeps working by fetching that card's
    tokens on demand.
  - The silent rule above therefore applies to cards, decisions and alerts alike.
  - Task questions keep the existing `answer` path, and conversational replies stay pinned to the chat they came from.
- **Default order:** `[slack, channel-telegram, channel-push, whatsapp]`. Each entry is tried only if set up. The board's
  Message channels setting already lets the user reorder or drop any of them.
- **Push renders by kind.** `decision` and `alert` ring. `done`, `fyi` and `digest` are shown with `silent: true` and no
  vibration.

### 2. The `whatsapp` module

`modules/whatsapp/` mirrors `modules/telegram/`, plus the channel role.

**Service `whatsapp-live`** (port 8090). This is TypeScript on Node, as `telegram-live` is, with the Go child `wa` built in
the same Dockerfile (multi-stage, static binary).

| Piece | Rule |
|---|---|
| Client of the account | `wa` is the only one. Its session lives in whatsmeow's SQLite store under `/data/wa/`. |
| A dead child | The service exits and the container restarts. |
| SIGTERM | The child disconnects cleanly. |
| Presence | Never sent. A linked device that reports itself online stops the phone's notifications. |
| Read receipts | Never sent. |
| `wa` protocol | One JSON object per line. Requests `{id, call, args}`, responses `{id, ok, result \| error}`, events `{event, data}`. |
| `wa` calls | pair (QR / code), logout, send, react, edit, revoke, group create, get group info, get contacts. |

**Connection key** `whatsapp_account`. The tools:

| Tag | Tools |
|---|---|
| read | `whatsapp_list_chats`, `whatsapp_read_chat`, `whatsapp_search`, `whatsapp_get_message`, `whatsapp_chat_info`, `whatsapp_owner` |
| destructive | `whatsapp_send`, `whatsapp_reply`, `whatsapp_react`, `whatsapp_forward`, `whatsapp_edit_own`, `whatsapp_delete_own` |

- Reads come from the module's own store, because WhatsApp has no server history to page.
- There is no draft tool: WhatsApp has no server-side drafts.

**Writes.** One kind per action (`whatsapp.send`, `.reply`, …), each routing exactly one tool, at floor 1, with cards like
Telegram's. The executor:
- is idempotent on the write id;
- marks an ambiguous outcome after a crash `unknown` for review;
- enforces a cap of 30 sends per hour plus a per-chat gap in code;
- honours `whatsapp_exclude_chats`.

**Settings**

| Setting | Default | Meaning |
|---|---|---|
| `whatsapp_exclude_chats` | `[]` | Chat JIDs never stored or triaged. |
| `whatsapp_decide` | the same default `channel-telegram` uses for `telegram_decide` | Which cards the Aiden group may decide (the kernel's generic `<channel>_decide`). |

**Sign-in** (`board.signins`, `mode: qr`, no secrets to paste):
1. Press **Connect**. In WhatsApp: **Settings → Linked devices → Link a device**, and scan the QR code. When the board is open
   on the same phone, which can't scan its own screen, the user taps **Link with phone number instead**, enters their number
   in international format, and gets the 8-character code whatsmeow's `PairPhone` returns, to type into WhatsApp. The code
   is short-lived, so the same Connect dialog shows its expiry and a **New code** button.
   - This extends the board's shared QR sign-in (`device-signin.ts` and the signins schema) with a generic "code" branch
     that any module can use.
   - Connect asks for explicit opt-in first, with the ban-risk text below.
2. On success the module creates the "Aiden" group with only the user (or uses the self-chat, per the build's one decision)
   and posts a welcome line there.
3. Disconnect calls logout (the session ends on the phone too) and deletes `/data/wa/`.

The setup copy carries the ban risk plainly. WhatsApp may restrict accounts that use unofficial clients. AidenHQ only reads
and sends what you or your reviewed agents do, at human pace, but the risk is not zero.

**Session health**
- A `LoggedOut` event, or a stream replaced by another client, marks the connection "needs you" and files one owner notice
  through owner-channel. Transient disconnects retry.
- WhatsApp unlinks companion devices when the primary phone hasn't used WhatsApp for about 14 days. It also unlinks devices
  that stay inactive for about 30 days. The notice says which.
- **Ban signals stop everything.** On a ban or "client outdated" signal, the module stops sending and receiving, files one
  notice (naming which signal it was) and never relinks on its own. Relinking is the user's Connect.

**Ingest: `src_whatsapp`.** These are warehouse sources provisioned the way `src_telegram` is.

| View | Holds |
|---|---|
| `messages` | Keyed `(chat_jid, message_id)`: chat, sender JID, `outgoing`, time, text/caption, quoted id, `mentions_me`, `replies_to_me`, media kind, `tsv`. |
| `chats` | JID, type (dm or group), name, effective mute, archived, member count. |
| `changes` | Edits, revokes and reactions. |
| `users` | Identity: JID, phone, push name, contact name. |

Filtering runs first, as in Telegram's filter: chat type, mute, exclude list, tags me, replies to me.
- Muted groups follow Telegram's default rule, fixed in code with no setting (Codex): they are stored, and only messages that
  tag or reply to the user wake triage.
- **JIDs are normalised first.** WhatsApp addresses one person by phone-number JID or by LID. Every check (exclusions,
  mentions, owner authorship, the Aiden group, quoted-reply decisions) compares canonical JIDs.
- DMs are always stored and triaged.
- Status broadcasts and newsletters are dropped.
- The user's own messages from any device are stored and fire `outgoing` events.
- Agent-sent message ids are recorded and fire nothing.
- The Aiden group is not ingested as a source.

**Delivery and recovery**
- **Persist before acknowledging (Codex).** `wa` uses whatsmeow's synchronous event handler and acknowledges a message to
  WhatsApp only after the TypeScript side answers that it has committed it. WhatsApp therefore redelivers anything that was
  lost in a crash. Replays are deduplicated by canonical `(chat, message id)`. A newer edit or tombstone is never overwritten
  by history or a replay.
- Each kept event commits its rows and its kernel event to an outbox in one transaction, as in Telegram.
- **Send ids are allocated first.** Every send, including transport and summon replies, allocates its WhatsApp message id
  in TypeScript and persists it before calling `wa` (whatsmeow accepts a caller-supplied id). An early echo is then always
  recognised as agent-sent and can never pass as owner input. A transport retry reuses the same delivery id.
- After downtime, WhatsApp's server delivers the queued offline messages to the linked device on reconnect, and whatsmeow
  handles that. There are no per-chat history reconciles: the protocol has nothing to reconcile against.
- A message whatsmeow can't decrypt is recorded as undecryptable and retried once. Retries are whatsmeow's own.

**History**
- On link, the phone pushes a history sync. Messages within `whatsapp_backfill_days` are stored, set to 30 and fixed in code
  (not a setting), with no triage events.
- Progress shows on the setup card.

**Triage**
- One event kind, `message`, with `mentions_me`, `replies_to_me` and `outgoing`. The resource is the chat JID.
- The Intake grant is `whatsapp_account?: read`.
- The routine `whatsapp-triage` is gated on the module, and its skill is `intake.triage-whatsapp`, written as a sibling of
  `triage-telegram`.
- The task key is the chat plus the quoted root, or the chat plus the message id.
- Quiet start applies: nothing triages until the user turns it on.

**Summon**
- `summon: {connection: whatsapp_account, url: http://whatsapp-live:8090/summon, auth: …}` implements context, reply and
  react per the summon contract.
- `from_owner` is set in code from `outgoing`, never from text.
- Replies go through the executor (cap, idempotency, echo suppression).

**Channel role** (the chat with Aiden)
- The module is `privileged: [speaks-as-owner]`, with
  `providers.channel: {transport: http://whatsapp-live:8090/transport/send, silent: true}`.
- **Inbound.**
  - What the user writes in the Aiden group goes to `/v1/channel/owner-message`, stamped `[whatsapp]`.
  - Voice notes are out of v1, as in Telegram.
- **Outbound.**
  - Messages land in the Aiden group, prefixed `Aiden:` (all messages in it are from the user's own account).
  - Their ids are recorded, so they never come back in as owner messages.
- **Cards.**
  - Cards arrive as routed card messages (section 1). Personal WhatsApp has no buttons, so each card is one message that
    ends "Reply *yes* or *no* to this message".
  - A decision is accepted only from the owner's canonical JID, inside the Aiden group's bound JID. Private delivery is
    suspended if the group's membership changes.
  - A quoted reply of yes/no (or approve/reject) to that message spends the matching token.
  - Anything else in a quoted reply is an owner message about that card's task.
  - A card with no tokens carries its board link.
- **Answers.** `answer.options` are numbered. A quoted reply with a number claims `{task, wait_since}` before it posts, as
  Telegram's one-tap answer does, and so answers that task's wait.
- **Summon roles.** The module requests `kernel.events` and `kernel.attest-owner`. The adapter receives the exact event id,
  and `/reply` is idempotent and returns that id. The build checks that `cc Aiden` resolves against the roster.

### 3. The phone app

**Board: installable.**
- Manifest: `id`, `scope: "/"`, `start_url: "/#/"`, and icons at 192, 512 and 512 maskable, plus a 180 px apple-touch-icon,
  generated once from `icon.png` and committed.
- iOS standalone status-bar meta.
- The manifest, icons and `/sw.js` are served without a session. The board checks that the static files sit ahead of the
  session gate and moves them if they don't.

**Board: the service worker** (`/sw.js`, plain JS, no build step and no cache).
- `push` always shows a visible notification (Safari drops subscriptions that receive silent pushes). It uses the decrypted
  payload `{title, body, url, tag, silent, actions?, tokens?, badge}`.
  - It sets `navigator.setAppBadge()` (a plain dot; Home clears it) where that exists (it doesn't on Chrome Android).
  - Actions appear only where `Notification.maxActions` allows them.
- The payload is capped at 3,993 bytes of JSON, tokens included. A card whose sentence doesn't fit intact is sent as a
  link-only notification ("A request needs you"), never truncated next to Approve.
- `notificationclick`:
  - With an action, it POSTs `{token}` to `/api/push/decide` inside `waitUntil`. The SW's same-origin fetch carries the
    session cookie, JSON, `X-AidenHQ-Board: 1` and the Origin. The board requires a live admin session.
  - On success it closes the notification. On failure (the card is stale, decided, or the session has expired) it opens the
    card's url.
  - With no action, it focuses the open board window or opens `url`.

**Board: the "Phone app" card** (Settings, and the onboarding reach screen, which Group 3 owns; we coordinate the one line
there).
- Install instructions per platform: iOS, Share → Add to Home Screen; Android, the browser's install prompt.
- A **Turn on notifications** button. It calls `PushManager.subscribe` with the VAPID public key from `GET /api/push/key`,
  then `POST /api/push/subscribe {subscription, label}`.
- The device list with **Remove** (`DELETE /api/push/subscribe/:id`) and **Send a test** (the existing push test, picking
  `push`).
- iOS needs the app on the Home Screen before it will subscribe, and the card says so when it detects iOS outside standalone.

**Board: the proxy.**
- `/api/push/*` sits behind the session gate and CSRF guard. The board forwards each call to the module's service over a
  board–push network, with a scoped bearer (as Telegram's sign-in does, network included). The board holds no keys and no
  subscriptions.
- The endpoints:
  - `GET` returns the key and the device list;
  - `POST` subscribes;
  - `DELETE` removes a device;
  - `/decide` spends a token;
  - the test reuses the existing push-test route.
- The page loads the worker and the key before the user taps **Turn on notifications**, because iOS requires the subscribe
  call to come straight from that tap.

**One way for browser notifications.** The board's foreground `new Notification()` poll (`web/src/notify.ts`) is deleted.
Desktop browsers enrol in push the same way phones do. Push works at `127.0.0.1`, so desktop notifications keep working in
local mode.

**Module `channel-push`, service `push`** (port 8089, TypeScript):
- **VAPID.** A P-256 key pair generated on first start into its data dir. The subject is the board origin.
- **Subscriptions.** SQLite: endpoint, keys, label, created, last success.
- **`/transport/send`.**
  - It renders the message as the payload and sends it to every subscription with the `web-push` library.
  - It answers `sent` if any device accepted, and `off` if there are no subscriptions.
  - A 404 or 410 deletes that subscription.
  - The TTL is 24 hours, and urgency is `high` for decision and alert.
- **Cards.**
  - A routed card message (section 1) becomes a push tagged `card:<id>`, with that card's approve and reject tokens as the
    two actions.
  - Tokens are persisted when first issued, so a resend reuses them.
  - There is no close-only push. A decided card's buttons fail and open the card instead, and the board clears delivered
    notifications and the badge when it is opened (`getNotifications` plus `close`).
- **`/decide {token}`** calls `/v1/channel/decide` and returns its answer. Decisions are stamped `via: push`.
- **The badge.** Each push carries the Needs you count from the board's Home count, which the module reads through the
  kernel. The board resets the badge whenever Home loads.
- **Setting `push_decide`.** The kernel's generic `<channel>_decide`, defaulting to the same as Telegram's.

**Live status on the phone.** It is the same Home and fleet over the existing SSE. The work is the phone layout: a check of
Home, Approvals, a card and the fleet at phone width, fixing what doesn't fit. There are no new endpoints.

### 4. Exposure

**cloudflare**
- The tunnel ingress (`scripts/edge.ts`) gains the board at a hostname the owner sets: the new instance setting
  `board_hostname`, asked by setup in cloudflare mode. The admin sign-in listener comes along at its own hostname
  (`admin_hostname`), because board sign-in hands off to it.
- `scripts/edge.ts` sends every tunnel hostname to the app gate today. It gains exactly two validated exceptions:
  board → 3121 and admin → 3120. The app rules are kept, and hostname collisions are refused.
- The tunnel's DNS routes are provisioned by setup. Each carries the public Host and the https scheme through.
- `BOARD_LAN_HOSTS`, `BOARD_LAN_URL` and `AIDENHQ_ADMIN_URL` come from the same setup inputs.
- The admin listener gets public mode's hardening: client-sent identity headers are stripped, and the peer identity reaches
  the admin limiter.
- **Sign-in keeps its destination.** The kernel handoff redirects to `/` today, so it gains the return hash. An approval
  link opened from a notification on a signed-out phone lands on that card after sign-in, in every mode.
- `docs/design/access.md` changes its cloudflare row and records the owner's ruling.

**public / tailscale.** No change. The Phone app card notes that a tailscale phone needs the Tailscale app on to open the
board or use a notification button. Push itself always arrives.

**local.** The Phone app card says the phone app needs public, tailscale or cloudflare mode, and links the mode switch doc.

### 5. PRs

1. **`feat(whatsapp)`:** the module, the Intake skill and routine, docs, and the owner-channel changes:
   - the `via` and `transportOf` entries;
   - `silent`;
   - cards routed once, with `channel-telegram`'s card loop removed;
   - the `push` entries too, so PR 2 doesn't touch the router again.
2. **`feat(board)`: the phone app:** `channel-push`, the board PWA and service worker, the Phone app card, cloudflare
   exposure, docs.

The two touch the owner-channel lines independently. PR 2 is rebased onto main after PR 1 merges, and each is safe on main
alone.

## Acceptance (manual, real accounts)

**WhatsApp**
1. Link by QR, and by phone code with the board open on the same phone.
2. The Aiden group appears.
3. History lands without triage.
4. A DM, an own message, an edit, a revoke and a reaction each land within seconds.
5. A tag in a muted group makes a task, and chatter doesn't.
6. Kill the service mid-ingest: every message lands once and every event fires once.
7. In the Aiden group:
   - writing to Aiden gets a reply there;
   - a card replied *yes* is approved;
   - a numbered answer answers.
8. `cc Aiden` in a DM summons a reply.
9. A reviewed send works, and a burst hits the cap.
10. The phone still rings for normal incoming messages, and nothing is marked read.
11. Disconnect ends the linked device.

**Phone app** (iPhone and Android)
1. Install.
2. Turn on notifications.
3. A decision rings and an fyi lands silently.
4. Android Approve decides the card. iPhone opens the card.
5. A decided card's notification goes away.
6. The badge counts.
7. Removing a device stops its pushes.
8. Tested in public, tailscale and cloudflare modes.

## Settled after Codex review (Sol, high)

Codex kept both architecture picks: `channel-push` as a module, and the Go child over stdio as the smallest whatsmeow
integration. Its findings folded in above:
- Cards are routed once through owner-channel, and Telegram's own card loop is deleted.
- WhatsApp:
  - a message is acknowledged only after it is committed;
  - send ids are allocated and persisted before sending;
  - JIDs are normalised (LID and phone number);
  - the phone-code branch asks for the number and shows expiry;
  - the unlink rules are 14 days and 30 days;
  - ban signals stop everything, with no auto-relink;
  - `whatsapp_muted` is cut (fixed to `tagged`).
- Push:
  - always visible;
  - no close-only push;
  - payload cap with link-only overflow;
  - action and badge feature-detected;
  - the worker and key preload for iOS;
  - the foreground `Notification()` poll is deleted.
- Cloudflare: two explicit edge exceptions, admin hardening, and sign-in that keeps its destination.
- Contracts:
  - the compiler accepts `silent`;
  - the board's test and readiness checks and the onboarding save handle more than two channels;
  - relay and thread discovery parse `[whatsapp]`;
  - quoted answers claim the wait first;
  - summon gets its roles.

To verify live, not on paper: one-member group creation; whether the phone keeps ringing with the companion connected;
iPhone subscription on a public IP origin.

## Left to the builder

- Exact columns, indexes and the payload schema.
- Icon generation.
- How the board detects iOS standalone.
- The newest whatsmeow commit older than 7 days, pinned by hash.
- Whether WhatsApp accepts a one-member group. Try it once with a test account and record the result. If it does not, use the
  self-chat. There is no runtime fallback.
