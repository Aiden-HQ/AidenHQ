# whatsapp

## What it does

Your own WhatsApp account as a linked device, the way WhatsApp Web works. Every DM and group lands in the warehouse
(`src_whatsapp`), Intake turns what you owe or are asked into tasks, and agents you allow read your chats and send from your account,
each send signed as the agent (setting `agent_signature`) and reviewed first. It also gives you a chat with Aiden: a WhatsApp group named **Aiden** that holds only you, where
you write to Aiden and approval requests arrive.

AidenHQ shows in WhatsApp's Linked devices list, where you can end it. It never sets your presence to online and never sends
a read receipt, so your phone keeps its notifications and nobody sees you read anything.

## The risk, plainly

WhatsApp has no official way to link a personal account to software like this, and **WhatsApp may restrict accounts that use
unofficial clients**. AidenHQ reads, and sends only what you or your reviewed agents do, at human pace: at most 30 agent sends an
hour across chats and a short gap per chat, no bulk sends, no joining chats, no adding contacts. The risk is not zero. Connect
is your opt-in: the setup page asks you to read this first.

If WhatsApp signals a ban, or says AidenHQ's client is out of date, AidenHQ stops reading and sending, tells you once (naming
the signal) and does **not** reconnect by itself. Relinking is your Connect.

## Connect

Board, Settings, WhatsApp (`#/setup/whatsapp`), about two minutes, needs the WhatsApp app. No keys to paste.

1. Read the risk, then press **Connect**. In WhatsApp open **Settings, Linked devices, Link a device** and scan the QR code.
2. If the board is open on the phone itself (a phone cannot scan its own screen), press **Link with phone number instead**,
   enter your number in international format and type the 8-character code WhatsApp asks for. The code is short-lived: the
   dialog shows when it expires and offers **New code**.
3. AidenHQ creates the **Aiden** group (once) and posts a welcome. The phone's history sync follows: the last 30 days are
   stored, with no triage events.

**Disconnect** on the same page logs the device out in WhatsApp and deletes the module's stored data. WhatsApp itself unlinks
a companion device when the phone has not opened WhatsApp for about 14 days, or the device stays inactive for about 30; a
notice tells you which, and Connect links again.

Settings: `whatsapp_exclude_chats` (chat JIDs or bare phone numbers never stored or triaged; a LID matches an entry written as
a phone number once WhatsApp has shown the pair), `whatsapp_decide` (`all`, `standard` or `none`: which approval cards the Aiden
group may decide). Muted groups follow a fixed rule: they are stored, and only messages that tag or reply to you wake triage.

## The chat with Aiden

- **You to Aiden.** What you write in the group is your message to Aiden, stamped `[whatsapp]`. Quote one of Aiden's
  messages and your reply continues that task's chat.
- **Aiden to you.** Messages arrive prefixed `Aiden: `. WhatsApp is a *silent* channel: it never rings for your own account's
  messages, so owner-channel tries it after a ringing channel (push, Telegram) for decisions and alerts.
- **Approvals.** A card is one message ending "Reply *yes* or *no* to this message". A quoted yes or no from your own JID
  spends that card's single-use token; the same reply from anyone else does nothing. If the group's membership ever changes,
  delivery to it is suspended until it holds only you again.
- **Questions with options** are numbered: quote the message and reply with the number.
- **Summon.** `cc Aiden` (or any teammate) in any chat summons them there, as in the other sources.
- The group is created once. If WhatsApp refuses a one-member group, the module uses your "Message yourself" chat instead:
  the build decides which, once (see "Verified live" below).

## What agents get

- `whatsapp_account` read: `whatsapp_list_chats`, `whatsapp_read_chat`, `whatsapp_search`, `whatsapp_get_message`,
  `whatsapp_chat_info`, `whatsapp_owner`. Reads come from the module's own store (WhatsApp keeps no server-side history).
  Message text and names are fenced data.
- Destructive (named grants only; each a record the AI reviewer decides first, filed as its own kind: `whatsapp.send`,
  `.reply`, `.react`, `.forward`, `.edit`, `.delete`): `whatsapp_send`, `whatsapp_reply`, `whatsapp_react`,
  `whatsapp_forward`, `whatsapp_edit_own`, `whatsapp_delete_own`. There is no draft tool: WhatsApp has no server-side drafts.
  An agent's `whatsapp_forward` is refused (plan and execution): a forward resends the source's words with no room for the agent's
  signature, and an agent's sends from your account are always signed.
- Intake's inbox agent reads (`whatsapp_account?: read`).
- Warehouse views: `src_whatsapp.messages`, `chats`, `changes` (edits, revokes, reactions), `users`.

## How it works

- `whatsapp-live` is the only client of the account. It runs `wa`, a small Go program on whatsmeow (MPL-2.0, unmodified), as a
  child and speaks JSON lines to it. All AidenHQ logic (filter, store, outbox, MCP, executor, summon, channel) is TypeScript.
  A dead `wa` exits the service and the container restarts.
- **A message lands exactly once.** Each event commits its warehouse rows and its kernel event to a local outbox in one
  transaction and is acknowledged to WhatsApp only afterwards, so anything lost in a crash is redelivered and deduplicated
  by (chat, message id).
- **Send ids are allocated first.** Every send, summon replies and the Aiden chat included, allocates its message id here and
  records it before `wa` is called, so an echo of it is always recognised as agent-sent and can never become an owner message
  or a summon.
- **JIDs are normalised.** WhatsApp addresses a person by phone-number JID or by LID: every check (exclusions, mentions, who
  is the owner, the Aiden group, quoted-reply decisions) compares canonical JIDs.
- Status updates and channels are dropped; the Aiden group is not a source.
- Sign-in sets `board.signins` `mode: qr` with `phone: true` (the board's phone-code branch).

## Verified live

Pending (needs a test WhatsApp account): one-member group creation, whether the phone still rings with the companion
connected, and the acceptance list in the PR.

## New installs

In the default bundle once enabled, idle until you connect. Nothing is read, stored, triaged or sent before that. Under quiet
start the WhatsApp triage routine stays off until you turn schedules on. Your WhatsApp data stays in your instance's warehouse
and the module's volume on your server.
