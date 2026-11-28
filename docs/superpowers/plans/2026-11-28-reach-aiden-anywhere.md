# Reach Aiden anywhere Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship two features. The first is WhatsApp as the user's own linked device: ingest, triage, reviewed sends, summon,
and an "Aiden" chat. The second is the board as an installable phone app: push, one-tap approvals and the badge. Both go
through owner-channel, and the phone app works in public, tailscale and cloudflare modes.

**Architecture:**
- **Routing (PR A).** owner-channel gains two channels (`whatsapp`, `push`) and a generic `silent` flag. Approval cards
  become routed owner-channel messages, so each card reaches exactly one channel.
- **WhatsApp (PR B).** A `whatsapp` module. Its TypeScript service drives a whatsmeow Go child over JSON lines, the way
  `telegram-live` drives TDLib.
- **Phone app (PR C).** A `channel-push` module plus the board's PWA pieces and the cloudflare exposure change.

**Tech Stack:**
- TypeScript on Node and Bun (bun test, Oxlint), the repo's standard.
- Go 1.x with `go.mau.fi/whatsmeow`.
- `web-push` (npm).
- Vite + React for the board.

**Spec:** `docs/superpowers/specs/2026-11-28-reach-aiden-anywhere-design.md`. Read it first: every task implements a
section of it.

## Global Constraints

- **Conventions.** The product `CLAUDE.md` "Conventions" section and `modules/AGENTS.md` apply in full.
  - One way: no fallbacks, no dual paths.
  - Variation lives in modules, and the kernel learns nothing WhatsApp- or push-specific beyond the generic `silent` flag and
    the card message.
- **Dependencies.**
  - Each must be more than 7 days old. Pin exact versions, and whatsmeow by commit hash.
  - Module licence: MIT. whatsmeow (MPL-2.0) is listed in `modules/LICENSES` / NOTICE.
- **Channel ids:** `whatsapp` (module `whatsapp`) and `push` (module `channel-push`).
- **Default `notify_transports`:** `[slack, channel-telegram, channel-push, whatsapp]`.
- **WhatsApp limits.**
  - Sends are capped at 30 per hour in code, plus a per-chat minimum gap, with no setting.
  - The module never sets presence to available and never sends read receipts.
  - History import keeps 30 days, fixed in code.
- **Push payload:** at most 3,993 bytes of JSON. A card that doesn't fit becomes link-only, never truncated next to buttons.
- **Copy:** plain, short, positive. Message prefix in the Aiden chat: `Aiden: `.
- **Tests:** minimal and end-to-end-ish. Run them under a hard timeout (`perl -e 'alarm shift; exec @ARGV' 600 …`). Run
  `pkill -f "${WT:?}/"` after each test run. Never leave vite or a mock API running. Never `git stash`.

## Review Focus

1. **A WhatsApp message arriving while the service restarts.** It must land exactly once, because the ack only goes out after
   commit. Covered by the Task B2 kill test with a fake `wa`.
2. **An echo of Aiden's own message in the Aiden chat.** It must never become an owner message or a summon. Task B2 tests
   that the pre-persisted id is dropped.
3. **Tapping Approve on a stale card.** The decide fails, the card opens, and nothing is approved. Task C2 tests that a 409
   from `/decide` opens the url.
4. **A decision while the owner last wrote from WhatsApp.** It goes to push or Telegram, not WhatsApp. Task A1 tests the
   order.
5. **A long card sentence in push.** It is sent link-only with no buttons. Task C1 tests the payload cap.

---

### Task A1: owner-channel routing, the silent flag, and cards routed once

**Model:** opus. **Branch:** `feat/route-cards-once`, from origin/main, which already holds the spec commit.

**Files:**
- Modify:
  - `kernel/src/notify.ts`, `kernel/src/relay.ts` and `kernel/src/channels.ts` (the cards query by id, and card notices);
  - `kernel/src/backplane.ts` (the `card` query param);
  - `scripts/modules.ts` and the module schema (accept `providers.channel.silent`);
  - `modules/owner-channel/connections/notify/src/{notify,threads}.ts` and `modules/owner-channel/module.yaml` (the default
    order and the docs);
  - `modules/channel-telegram/connections/telegram/src/{main,approvals,kernel,send}.ts` (delete the independent card loop;
    render a routed card; typed `apply WOR-…` fetches that card's tokens);
  - the board's push-test, readiness and onboarding save (`services/board/src/app.ts` around `:2767`,
    `services/board/web/src/Welcome.tsx:370`), so each handles N channels.
- Test:
  - `modules/owner-channel/connections/notify/test/notify.test.ts`;
  - `kernel/test` (cards by id);
  - `modules/channel-telegram/.../test`.

**Interfaces:**
- Produces:
  - The `Message` that `/transport/send` receives gains `card?: { id: string; identifier: string; sentence: string;
    url: string }`.
  - **`GET /v1/channel/cards?card=<id>`** returns `{ cards: [<one card, as today's shape>] }`, with tokens minted for the
    calling channel by today's rules. The answer is 404 when the card is no longer pending.
  - `via` unions are `"telegram" | "slack" | "whatsapp" | "push" | "board"`.
  - `transportOf` adds `whatsapp: "whatsapp"` and `push: "channel-push"`.
  - `modules.json` channel info gets `silent?: boolean`.
  - `order(transports, via, kind, silent: Set<string>)`. For `decision` and `alert` it moves silent modules last, after the
    last-wrote-from promotion.
- The kernel queues one `decision` notice per newly pending Tier-2 card (keyed by card id and digest, so a resync never
  re-queues it). The approvals digest is unchanged.

- [ ] **Step 1: Write the failing tests.**
  - `order(["slack","channel-telegram","channel-push","whatsapp"], "whatsapp", "decision", new Set(["whatsapp"]))` equals
    `["slack","channel-telegram","channel-push","whatsapp"]`.
  - With kind `fyi` the result is `["whatsapp", …rest]`.
  - Kernel: a new card queues exactly one notice with `card.id`. `cards?card=<id>` returns one card with tokens, and
    returns 404 once the card is decided.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
  - The kernel card notice and cards-by-id.
  - The `silent` compile field.
  - Router ordering.
  - Telegram rendering a routed card.
  - Delete the Telegram card loop. Keep its `finished` and `ended` message edits by having it poll `cards` without
    delivering. If that turns out to need the loop, keep the loop for edits only and say so in the PR.
  - The board's N-channel test, readiness and onboarding.
- [ ] **Step 4: Run every suite CI runs for kernel, scripts, owner-channel, channel-telegram and board, and confirm they
  pass.**
- [ ] **Step 5: Commit** with message `feat(owner-channel): route cards once; whatsapp and push channels`.

### Task B1: the `wa` Go child

**Model:** sonnet. **Branch:** `feat/whatsapp`.

**Files:**
- Create:
  - `modules/whatsapp/connections/whatsapp-live/wa/{go.mod,go.sum,main.go,proto.go,events.go}`;
  - `modules/whatsapp/connections/whatsapp-live/Dockerfile` (multi-stage: a golang build stage producing a static `wa`,
    then a Node slim runtime copying it to `/usr/local/bin/wa`).
- Test: `wa/proto_test.go` (one test: a request and response round trip over pipes, with a fake client).

**Interfaces (JSON lines over stdio):**
- **Request** `{"id":"<n>","call":"<name>","args":{…}}`. **Response** `{"id":"<n>","ok":true,"result":{…}}` or
  `{"id":"<n>","ok":false,"error":{"code":"<str>","message":"<str>"}}`.
- **Event** `{"event":"<name>","seq":<n>,"data":{…}}`. An event that needs durability (`message`, `history`, `receipt`,
  `app_state`) blocks inside whatsmeow's synchronous handler until TypeScript sends `{"call":"ack","args":{"seq":<n>}}`.
  That is how persist-before-ack works.
- **Calls:**
  - `connect`;
  - `pair_qr` (then `qr` events `{code}` until success);
  - `pair_phone {phone}` returns `{code}`;
  - `logout`;
  - `send {chat, id, text, quoted?, mentions?}` (the caller-supplied `id`);
  - `react {chat, id, target, emoji}`;
  - `edit {chat, target, text}`;
  - `revoke {chat, target}`;
  - `forward {chat, id, from_chat, target}`;
  - `group_create {name}` returns `{jid}`;
  - `group_info {jid}`;
  - `contacts`;
  - `me` returns `{jid, lid, phone, push_name}`.
- **Events:**
  - `qr`, `paired`, `connected`, `disconnected`;
  - `logged_out {reason}` and `banned {code}` (also `client_outdated`);
  - `message {chat, id, sender, sender_alt, from_me, ts, text, quoted_id, mentions[], media_kind, is_edit, edit_target,
    is_revoke, revoke_target, reaction?}`;
  - `history {messages[], progress}`;
  - `mute {chat, until}`, `archive {chat, on}`, `contact {jid, name}`, `push_name {jid, name}`, `group_members {jid,
    members[]}`;
  - `offline_sync {count, done}`.
- Presence is never sent. Read and played receipts are never sent. whatsmeow's own delivery receipts are left as they are.

- [ ] **Step 1:** Write `proto_test.go`. It sends `{"id":"1","call":"me"}` to a fake client and expects
  `{"id":"1","ok":true,"result":{"jid":"…"}}`.
- [ ] **Step 2:** Run `go test ./...` and confirm it fails.
- [ ] **Step 3:** Implement `proto.go` (the line codec plus dispatch), `events.go` (whatsmeow events to JSON, with the
  blocking ack for durable kinds) and `main.go` (the sqlstore at `$WA_DATA/session.db`, the device name "AidenHQ").
- [ ] **Step 4:** Confirm `go test ./...` passes and `docker build` succeeds.
- [ ] **Step 5:** Commit with message `feat(whatsapp): wa, a whatsmeow child over JSON lines`.

### Task B2: the whatsapp-live service and module

**Model:** sonnet (or opus if the outbox/ack path fights back). **Branch:** `feat/whatsapp`, alongside B1.

**Files:**
- Create:
  - `modules/whatsapp/{module.yaml,README.md,schemas/{send,reply,react,forward,edit,delete}.json}`;
  - `modules/whatsapp/connections/whatsapp-live/{package.json,bun.lock,bunfig.toml,tsconfig*.json}`;
  - `modules/whatsapp/connections/whatsapp-live/src/{main,wa,store,filter,ingest,sources,source-store,mcp,send,summon,channel,auth,format,kernel}.ts`;
  - `src/aidenhq-sdk/*`, copied from telegram-live (caller, executor, fence).
- Test: `test/{fake-wa.ts,ingest.test.ts,send.test.ts,channel.test.ts,filter.test.ts}`.
- Model each file on its `modules/telegram/connections/telegram-live/src` sibling. `wa.ts` replaces `td.ts`: it spawns
  `wa`, correlates ids, emits events and acks each durable event after its transaction commits.

**Interfaces:**
- Consumes:
  - the B1 protocol;
  - the A1 `Message.card` and `GET /v1/channel/cards?card=`;
  - the summon contract (`kernel/src/summon.ts`);
  - the executor@1 contract (as telegram).
- Produces:
  - **module.yaml** keys:
    - `privileged: [speaks-as-owner]`;
    - `providers.channel: {transport: http://whatsapp-live:8090/transport/send, silent: true}`;
    - `providers.executor`;
    - `summon`;
    - `roles.requests: [kernel.events, kernel.owner-notice, kernel.attest-owner]`, plus whatever the channel role needs as
      channel-telegram has it;
    - `board.signins` `{id: whatsapp, mode: qr, phone: true, disconnect: true, …}`;
    - `board.setup_flows` (order 31);
    - `warehouse.sources` `src_whatsapp` with views `messages`, `chats`, `changes` and identity `users`.
  - **Connection** `whatsapp_account`, with tools as the spec lists. **Settings:** `whatsapp_exclude_chats`,
    `whatsapp_decide`.
  - **`/auth/*`**, the same as telegram-live (`status`, `device` start/state/cancel, `disconnect`), plus
    `POST /auth/phone {phone}` returning `{code, expires_in}`.
  - The **Aiden chat JID** is stored in the store table `kv` under `aiden_chat`.

- [ ] **Step 1: Write the failing tests against `fake-wa.ts`.**
  - **Ingest:** a `message` event commits a row plus an outbox event, then acks. A crash before commit (the fake kills the
    handler) means no ack, and a redelivery stores it once.
  - **Echo:** a `send` from the transport persists `agent_sent(id)` before the `wa.send` call. The echoed `message` with
    that id fires no event and no owner-message.
  - **Channel:** a routed card renders as text ending "Reply *yes* or *no* to this message". A quoted reply "yes" from the
    owner's canonical JID in the Aiden chat spends the approve token. The same reply from another JID does nothing.
  - **Filter:** a muted group plus an untagged message gives stored and no event. A tagged message gives an event. A JID in
    LID form matches the exclusion written in phone form.
  - **Send cap:** the 31st send in an hour is refused, saying so.
- [ ] **Step 2:** Run with `bun test` under the timeout and confirm they fail.
- [ ] **Step 3:** Implement, copying telegram-live's structure. The sign-in flow does three things:
  - explicit opt-in (setup copy carries the ban risk);
  - QR or phone code;
  - on `paired`, it runs `group_create {name:"Aiden"}` once and posts the welcome. If WhatsApp refuses a one-member group in
    the live test (Task B4), switch the single code path to the self-chat and record that in the README.
- [ ] **Step 4:** Confirm the tests pass. Then confirm `tsc` and Oxlint pass, compile is clean (`node scripts/compile.mjs`
  on the test instance), and `docker build` succeeds.
- [ ] **Step 5:** Commit with message `feat(whatsapp): own-account module`.

### Task B3: the board's phone-code sign-in, Intake triage and docs

**Model:** sonnet. **Branch:** `feat/whatsapp`.

**Files:**
- Modify:
  - `modules/board/schemas/signins.json` (`phone: boolean` for `mode: qr`);
  - `services/board/src/device-signin.ts` (`POST /api/sign-ins/:id/device/phone {phone}` proxied to the module's
    `/auth/phone`);
  - the board's Connect dialog (a "Link with phone number instead" link: a number field, then the code, its expiry and
    **New code**);
  - `modules/intake/module.yaml` (`whatsapp_account?: read`, the `whatsapp-triage` routine gated on the module);
  - `docs/configuration.md`;
  - `modules/marketplace.json` (default bundle).
- Create: `modules/intake/skills/triage-whatsapp/SKILL.md`, a sibling of triage-telegram that keeps the read-cap size check
  green.

- [ ] **Step 1:** Write a board test: POST phone proxies, and a bad number pattern gives 400.
- [ ] **Step 2:** Confirm it fails.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the board tests, `npx tsc -p tsconfig.build.json --noEmit`, the scripts tests and the size check, and
  confirm they pass.
- [ ] **Step 5:** Commit with message `feat(board): phone-code linking for QR sign-ins; whatsapp triage`.

### Task B4 (orchestrator, live): verification on a test WhatsApp account

These are the spec's live checks. If the owner hasn't given a test number, they are listed in the PR as a manual
acceptance checklist rather than run.
- One-member group creation.
- The phone still rings with the companion connected.
- The acceptance list.

### Task C1: the channel-push module

**Model:** sonnet. **Branch:** `feat/phone-app`.

**Files:**
- Create:
  - `modules/channel-push/{module.yaml,README.md}`;
  - `modules/channel-push/connections/push/{Dockerfile,package.json,bun.lock,tsconfig*.json,src/{main,store,send,payload,kernel}.ts,test/payload.test.ts,test/send.test.ts}`.

**Interfaces:**
- **module.yaml:**
  - `privileged: [speaks-as-owner]`;
  - `providers.channel.transport: http://push:8089/transport/send`;
  - setting `push_decide`;
  - a generated `channel_push_token` and a `push_board_token` (the board's bearer);
  - a network link to the board;
  - data volume `push:/data`.
- **Service endpoints:**
  - `POST /transport/send` returns `{sent, off?}`.
  - **Board-only, with the bearer `push_board_token`:**
    - `GET /devices` returns `{key, devices:[{id,label,created,last_ok}]}`;
    - `POST /devices {subscription,label}` returns `{id}`;
    - `DELETE /devices/:id`;
    - `POST /decide {token}` returns the kernel's answer (the status is passed through).
- **Payload** (`payload.ts`, `build(m: Message, badge: number): object | null`):
  - `{title, body, url, tag, silent, badge, actions?: [{action:"approve",title:"Approve"},{action:"reject",title:"Reject"}],
    tokens?: {approve, reject}}`;
  - `tag` is `card:<id>` for cards and `msg:<hash>` otherwise;
  - `silent` is true for `done`, `fyi` and `digest`;
  - `url` is `/#/approvals/<id>` for a card, otherwise the task link or `/#/`.
- **VAPID:** a P-256 key pair at `/data/vapid.json`, created on first start, with subject `mailto:` from the `owner_email`
  setting if one exists, else the board origin. TTL 86400 seconds. Urgency `high` for decision and alert, `normal`
  otherwise.
- The badge count comes from the kernel's Needs-you count. Use the existing kernel read the board's Home count uses, or the
  card count from `/v1/channel/cards` if no such read is granted to modules. State which in the PR.

- [ ] **Step 1: Write the tests.**
  - `build` with a 5,000-character card sentence returns a payload with no `actions` and no `tokens`, whose JSON is at most
    3,993 bytes.
  - An `fyi` gives `silent: true`.
  - `send` against a fake push endpoint: a 410 deletes the subscription, and no subscriptions gives `{sent:false, off:true}`.
- [ ] **Step 2:** Confirm they fail.
- [ ] **Step 3:** Implement with `web-push`.
- [ ] **Step 4:** Confirm the tests, `tsc`, compile and `docker build` pass.
- [ ] **Step 5:** Commit with message `feat(channel-push): web push channel`.

### Task C2: the board phone app

**Model:** sonnet. **Branch:** `feat/phone-app`.

**Files:**
- Modify:
  - `services/board/web/public/manifest.webmanifest` (`id`, `scope`, `start_url: "/#/"`, icons 192, 512 and 512 maskable);
  - `services/board/web/index.html` (a 180 px apple-touch-icon, the status-bar meta);
  - `services/board/src/app.ts`:
    - `/sw.js`, the manifest and the icons served ahead of the session gate;
    - `/api/push/*` proxied to the C1 endpoints with `PUSH_BOARD_TOKEN_FILE` (`GET /api/push`, `POST /api/push`,
      `DELETE /api/push/:id`, `POST /api/push/decide`), behind the session and CSRF guards;
  - Settings: a new "Phone app" card (install steps per platform, **Turn on notifications**, the device list, Remove, Send
    a test);
  - Home load: `navigator.clearAppBadge`, and close the delivered notifications.
- Create:
  - `services/board/web/public/sw.js`;
  - the icon PNGs (generate once from `icon.png` and commit them);
  - `services/board/web/src/phone.ts` (the subscribe helpers).
- Delete: `services/board/web/src/notify.ts` and its poll in `App.tsx`.

**Interfaces:**
- Consumes: the C1 endpoints and payload.
- **`sw.js`:**
  - `push`: `showNotification(title, {body, tag, silent, data:{url,tokens}, actions: maxActions ≥ 2 ? actions : []})`,
    then `setAppBadge?.(badge)`.
  - `notificationclick`, with an action: `waitUntil(fetch("/api/push/decide", {method:"POST", credentials:"same-origin",
    headers:{"content-type":"application/json","x-aidenhq-board":"1"}, body: JSON.stringify({token})}))`.
    - Ok closes the notification.
    - Anything else does `clients.openWindow(url)`.
  - `notificationclick`, without an action: focus an existing client and navigate it, or open the url.
- **Sign-in keeps its destination.** `kernel-auth.ts` handoff carries the hash (`#/approvals/<id>`) through `/auth/start`
  and the handoff, so the redirect lands on it.

- [ ] **Step 1: Write the board tests.**
  - `GET /sw.js` without a session gives 200 with a JavaScript content-type.
  - `POST /api/push/decide` without a session gives 401.
  - The proxy passes a 409 through.
  - The handoff with a `to` hash redirects to `/#/approvals/x`.
- [ ] **Step 2:** Confirm they fail.
- [ ] **Step 3:** Implement. Check the Phone app card and Home at 390 px, 1512 px and 1920 px in a real browser (a
  playwright-core script in the scratchpad), and fix anything that doesn't fit.
- [ ] **Step 4:** Confirm the board tests, `tsc` and the build pass.
- [ ] **Step 5:** Commit with message `feat(board): installable phone app with push`.

### Task C3: the board through the cloudflare tunnel

**Model:** sonnet. **Branch:** `feat/phone-app`.

**Files:**
- Modify:
  - `scripts/edge.ts`: two validated ingress exceptions, board → `127.0.0.1:3121` and admin → `127.0.0.1:3120`, from the
    settings `board_hostname` and `admin_hostname`. Refuse collisions with app hostnames, and keep the app rules unchanged.
  - `ops/setup.sh` (around `:370` and `:557`): ask for both hostnames in cloudflare mode, provision the tunnel DNS routes,
    and write `BOARD_LAN_HOSTS`, `BOARD_LAN_URL` and `AIDENHQ_ADMIN_URL`.
  - `kernel/src/main.ts` (around `:802` and `:827`): in cloudflare mode, strip client-sent identity headers on the admin
    listener and feed the peer identity (from `CF-Connecting-IP`, trusted only from cloudflared on loopback) to the
    limiter, matching public mode.
  - `docs/design/access.md`: the cloudflare row and the owner ruling.
  - `docs/setup.md`.
- Test: `scripts/test/edge.test.ts`.

- [ ] **Step 1: Write the tests.**
  - The ingress with `board_hostname` contains a board rule to 3121 ahead of the gate rules.
  - A hostname equal to an app hostname is refused.
  - With neither hostname set, the ingress is unchanged.
- [ ] **Step 2:** Confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the scripts and kernel suites, and `bash -n ops/setup.sh`, and confirm they pass.
- [ ] **Step 5:** Commit with message `feat(edge): board and sign-in through the cloudflare tunnel`.

## Order and PRs

1. **PR A** is `feat/route-cards-once`: Task A1 plus the spec and this plan. It is opened first, gets the `ship` label, and
   merges.
2. **B tasks and C tasks build in parallel** from origin/main, coded against A1's Interfaces.
   - After PR A merges, merge `origin/main` into each branch. Never rebase and force-push.
   - Run the Codex review, push, and open PR B `feat(whatsapp): your own WhatsApp account` and PR C
     `feat(board): phone app with push and one-tap approvals`.
3. Each PR gets the `ship` label once it is final.
