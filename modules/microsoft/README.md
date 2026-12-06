# microsoft

## What it does

Your Microsoft 365 for your agents, signed in as you: Outlook mail and calendar and OneDrive on Microsoft Graph. New mail
in your Inbox and Sent Items reaches Intake as events, so Outlook mail is triaged like Gmail. Agents you grant it can send
email, save drafts and change your calendar as you, each reviewed first. Design: [docs/design/microsoft-365.md](../../docs/design/microsoft-365.md).

## Connect

Board, Settings, Microsoft 365 (`#/setup/microsoft`). You connect through your own Microsoft Entra app: there is no
AidenHQ-owned shared Microsoft app (owner decision, 2026-12-06). About 5 minutes in the
[Microsoft Entra admin center](https://entra.microsoft.com):

1. Register a free app (**App registrations**, **New registration**): any organizational directory and personal accounts,
   platform **Public client/native (mobile & desktop)**, redirect address the board's own `/microsoft/callback` (the page
   shows the exact address).
2. Add the delegated Graph permissions the page lists.
3. Paste its Application (client) ID (secret `microsoft_client_id`), then Connect.

- **The redirect.** Entra's public client takes an https redirect address
  ([redirect URI rules](https://learn.microsoft.com/entra/identity-platform/reply-url),
  [which platform](https://learn.microsoft.com/entra/identity-platform/reply-url#what-platform-should-i-add-my-redirect-uris-to)),
  and the sign-in uses PKCE with no secret. So the sign-in returns to the board's own address and finishes by itself.
  A board with no https address (local exposure) uses the loopback address `http://localhost:3121/microsoft/callback`,
  which Entra accepts for a public client (it ignores the port); there you paste the redirected address back.
- **Admin consent.** Tenants on Microsoft's default consent policy let only an admin allow mail and calendar access. An
  admin presses **Grant admin consent** on the app's **API permissions** page once.

## What agents get

The `microsoft_365` connection, as you, times in UTC.

- **Read:** `outlook_search`, `outlook_read_thread` (one page at a time: pass `next_offset` back as `offset`), `calendar_list_events`, `calendar_get_event`, `onedrive_search`,
  `onedrive_read_file`. Text formats come back as text; Word, Excel and PowerPoint files come back as their link.
- **Destructive** (named grants only, each a record the AI reviewer decides first; skill `microsoft.outlook-writes`). Each
  names `account`, the connected mailbox every read answers, and is refused on another:
  - `outlook_send`, a new message or a reply in a conversation, always to the call's own `to` and `cc`: code appends the agent's signature, and setting
    `microsoft_send_needs_owner` sends each one to you instead;
  - `outlook_draft`, `calendar_create_event`, `calendar_update_event`, `calendar_delete_event`, `calendar_respond`.
- **Events** (resource: your address):
  - `message`, new Inbox or Sent Items mail. `data` holds `from_owner`, `sent_at`, `subject`, `message_id`, `automated`,
    `cc_only` and `category` (Focused Inbox's Other).
  - `drive_file`, a new or changed OneDrive file. `data` holds `file_id`, `mime_type` and `modified_time`.
  - Mail from before a folder's first read is never posted, even when Graph lists it again. An agent's own send is never an event: it carries an `X-AidenHQ-Token` the service
    recorded.
- **Granted when the module is on:**
  - Intake, Open Loops and Aria: reads;
  - Aiden: calendar reads;
  - the Researcher: reads and the writes.

## New installs

Not in the default bundle. Until it is connected, the tools say how to connect and the feeds idle.
