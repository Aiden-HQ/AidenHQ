# Microsoft 365: Outlook mail, calendar and OneDrive

The `microsoft` module connects one Microsoft account (work, school or personal) as the owner: Outlook mail and calendar,
and OneDrive files. Its mail feeds the same event log Gmail feeds, so Intake triages Outlook mail like Gmail. Open Loops,
Aria, Aiden and the Researcher read Outlook mail, calendar and OneDrive through the `microsoft_365` connection when it is enabled.

## Vendor MCP or our own service

The owner's rule: use the vendor's MCP server signed in as the user, and build our own only when no vendor server works
for a normal Microsoft 365 user. Microsoft's servers don't work for one:

- **Work IQ MCP** is a preview, paid service. It needs a Microsoft 365 Copilot licence or Microsoft's usage-based billing,
  every one of its delegated scopes needs an admin's consent, and personal accounts are not supported
  ([Work IQ](https://learn.microsoft.com/microsoft-365/copilot/extensibility/work-iq/),
  [Work IQ permissions](https://learn.microsoft.com/microsoft-365/copilot/extensibility/work-iq/permissions)).
- **The older workload servers** (Mail, Calendar, OneDrive, Teams) are governed from the tenant's Agent 365 Tools
  registry. Microsoft marks them "backward compatibility only, don't use in production"
  ([Agent 365 MCP server options](https://learn.microsoft.com/microsoft-agent-365/tooling-servers-overview)).
- **Microsoft MCP Server for Enterprise** reads Entra directory data only: no mail, calendar or files.

So `microsoft-365-mcp` is our own small service on Microsoft Graph v1.0. It is a first-party MCP server (the SDK's module
MCP), the one holder of the token, and the source of the mail and OneDrive events.

We considered and rejected the community `@softeria/ms-365-mcp-server` (MIT, 300+ Graph tools, bearer pass-through):

- it is not the vendor's;
- 300+ tools to tag and keep tagged as they change;
- a large dependency tree holding the owner's mail token;
- we would still need our own Graph code for the event feed and the signed sends.

## Sign-in

- **Authorization code with PKCE, public client, no secret.** Endpoints `https://login.microsoftonline.com/common/oauth2/v2.0/{authorize,token}`
  (work, school and personal accounts). Uses the SDK's `oauth()` with fixed endpoints. Entra returns a refresh token only
  when `offline_access` is asked for, and the SDK never adds it for fixed endpoints, so the module appends it to the
  authorize URL (`auth.ts`).
- **The redirect is loopback for both clients:** the board's `http://localhost:3121/microsoft/callback` (`redirect: loopback`).
  Entra ignores the port of a localhost redirect URI, so the app registers `http://localhost/microsoft/callback` under
  **Mobile and desktop applications** ([redirect URI rules](https://learn.microsoft.com/entra/identity-platform/reply-url#localhost-exceptions)).
  A board opened on loopback or through the SSH tunnel lands by itself; elsewhere the owner pastes the address back. The
  shipped client can't list every install's https board address, and one way for both clients keeps a single path.
- **Not the device-code flow.** Microsoft creates a managed Conditional Access policy, *Block device code flow*, in eligible
  tenants. It starts report-only and Microsoft turns it on after 30 days unless an admin opts out
  ([Microsoft-managed policies](https://learn.microsoft.com/entra/identity/conditional-access/managed-policies)), so device
  code would fail for many work accounts.
- **Two clients, one field.** The client ID is the `microsoft_client_id` secret, marked `public_client`.
  - The owner's own Entra app: its ID is pasted in the module's advanced setup (`#/setup/microsoft?path=advanced`).
  - With the secret empty, the service uses `MICROSOFT_DEFAULT_CLIENT_ID` from `module.yaml`: the AidenHQ-owned multi-tenant
    public client, empty until the owner registers it.
  - The basic setup flow has no paste field, so the board never sends Connect to setup first. Filling that one line makes
    Connect work with nothing to make.
  - While the line is empty, Connect answers "No Microsoft app is set up yet" and links the advanced setup.
- **Scopes are the owner's pick** on Connect. Offered: `Mail.Read`, `Mail.ReadWrite`, `Mail.Send`, `Calendars.Read`,
  `Calendars.ReadWrite` and `Files.Read`. Recommended, so a first connect takes them: `Mail.ReadWrite`, `Mail.Send`,
  `Calendars.ReadWrite`, `Files.Read`. `User.Read` (it names the account, for the feeds and the check) and `offline_access`
  are always asked.
  - The recommended set is a strict subset on purpose: when it equals everything offered, the board asks a first connect
    for read-only scopes alone.
  - A tool whose scope wasn't granted answers what to reconnect with.
- **The own app** is registered for "any organizational directory and personal accounts", so `/common` takes it; a
  single-tenant app fails with AADSTS50194, and the setup's error notes link back to that step.

### Publisher verification and consent (checked 2026-12-06)

- **(a) Publisher verification is free.** "Microsoft doesn't charge developers for publisher verification. No license is
  required." It needs a verified Microsoft AI Cloud Partner Program (formerly MPN) account, whose Partner One ID is free,
  and a DNS-verified custom domain ([publisher verification](https://learn.microsoft.com/entra/identity-platform/publisher-verification-overview)).
- **(b) Users can still consent to an unverified multi-tenant app in default tenants, but not to mail or calendar.**
  - Unverified apps are blocked from user consent only where risk-based step-up consent is on.
  - The default for new tenants is the Microsoft-managed consent policy. It excludes `Mail.Read`, `Mail.ReadWrite`,
    `Calendars.*` and others from user consent, whoever the publisher is
    ([app consent policies](https://learn.microsoft.com/entra/identity/enterprise-apps/manage-app-consent-policies#microsoft-recommended-user-consent-policy)).
  - So in such a tenant an admin consents once for mail and calendar, verified or not. `Mail.Send`, `Files.Read` and
    `User.Read` stay user-consentable.
  - Personal Microsoft accounts are not affected.
  - The setup's `admin:` line and the Connect notes say this, with the admin's path: Entra admin center, Enterprise
    applications, the app, Permissions, **Grant admin consent**. The path is the same for both clients. On a first approval
    the shared app isn't in the tenant yet, so the admin presses Connect once and ticks **Consent on behalf of your
    organization**.
  - Risk-based step-up consent can also ask an admin before anyone consents to a new unverified cross-tenant app.
    Publisher verification lifts that one.

## Tools

The `microsoft_365` connection, tagged in `module.yaml`. It grants no agent anything until the agent names the tools.

- **Reads:**
  - `outlook_search`, `outlook_read_thread`;
  - `calendar_list_events`, `calendar_get_event`;
  - `onedrive_search`, `onedrive_read_file`: text formats as text; Word, Excel and PowerPoint files as their link and
    metadata. There is no "recent files" tool: Graph's `/me/drive/recent` was retired in November 2026.
- **Writes**, each `destructive`, so only a grant that names the tool reaches it, and every call is a record the AI reviewer
  decides first:
  - `outlook_send`: a new message, or a reply-all to a message;
  - `outlook_draft`;
  - `calendar_create_event`, `calendar_update_event`, `calendar_delete_event`, `calendar_respond`.
- **Signed sends.** `signed: { outlook_send: body }`: the kernel appends the agent's signature before review, exactly as for
  `gmail_send`. `microsoft_send_needs_owner` sends each one to the owner instead. Calendar invitations and responses
  carry no signature, the same as Google's calendar writes.
- **One way to send.** A new message and a reply both create a draft carrying the header, then send it. Graph takes custom
  headers only when a message is created.
  - A reply goes to the call's own `to` and `cc`, set on the reply draft, so the reviewer approves exactly who receives it.
- **One mailbox per write.** Every read answers `account`, the connected mailbox. Every write names it, and execution
  refuses another, so a record approved before the owner reconnected a different mailbox never runs on it.
- **Read paging.** Every list answers within the reply budget. Its cursor is opaque: it names the issuing tool, a Graph page
  and how far into it the answer got. It is followed only by that tool and only to that tool's own Graph path, checked after
  URL normalisation, so a cursor never reads another tool's data. A long message body says `body_truncated` and reads on by
  `body_offset`; a feed event whose text was clipped carries `truncated`. `outlook_read_thread` pages a long conversation by `offset` within the reply budget.
  `onedrive_read_file` reads text files up to 2 MB and checks the download's status.
- **Calendar edits.** `calendar_update_event` refuses a description change on an online meeting, because its body holds
  the join details.
- **Provenance.** Every agent send and draft carries an `X-AidenHQ-Token` header (Graph `internetMessageHeaders`). The
  service keeps its recent tokens, and the feed drops a message that carries one of them, so an agent's send never comes
  back as the owner's words.

## Mail and OneDrive events

- **Mail.**
  - A poll every 20 s reads Graph's message delta for Inbox and Sent Items. The delta link saved per folder is Graph's own
    change cursor, not a time cursor.
  - Each folder keeps a cutoff, the time it was first read. Its first delta asks for mail received since then, and a
    message is posted only when its own received time (Inbox) or sent time (Sent Items) is at or after the cutoff.
    Graph's delta can list an old message again when its read state changes, and the cutoff keeps that history out.
  - Each new message id (deduped against the last 5,000 posted) is read once (headers and `uniqueBody`) and becomes one
    `message` event: author (the sender's email, lowercased: people match by email), `thread` (conversation id), and
    `text` (the message's own new words, quoted history cut by Graph). Its `data` holds:
    - `from_owner` (Sent Items);
    - `sent_at`, the message's own time: Intake compares replies and asks by it, not by ingest order;
    - `automated` (list, bulk, auto or no-reply, from the headers);
    - `cc_only`;
    - `category: other` (Focused Inbox's Other);
    - `subject`.
  - Events go to a durable outbox file before the delta link is saved, so a crash or a down kernel loses nothing.
  - A delta link Graph rejects (410) re-reads that folder from 10 minutes before the last good poll (never before the
    cutoff), posting only unseen ids. It is logged as a gap.
  - Each folder runs on its own, and a message Graph refuses for good is skipped, so one failure never holds back the rest.
  - The account is checked against `/me` once per process and after each new sign-in. A different mailbox starts the feeds
    over, and a pass whose sign-in changed while it ran saves nothing.
  - Mail that an inbox rule files into another folder is not read; the owner's rules decide that.
- **OneDrive.**
  - `/me/drive/root/delta`, every minute. The first call asks for `token=latest`, so a first connect posts nothing.
  - Each changed file (not a folder, not deleted; an item listed twice in one round counts once, its last listing) is one
    `drive_file` event. Its id carries the eTag, since business drives omit the cTag in delta. `text` is its name, `url`
    its link, and `data` holds `file_id`, `mime_type` and `modified_time`.
  - A drive delta link Graph rejects lists the whole drive again and posts the files changed since 10 minutes before the
    last good poll, then logs the gap.
- **Readers.**
  - Intake subscribes to every event, so Outlook mail is triaged like Gmail. Its source table gains
    `microsoft_365: Email (outlook)`, and `intake.rules` leaves `drive_file`.
  - Intake's judge reads the thread with `outlook_read_thread` (granted with `?`).

## Warehouse

None yet. Mail and file changes flow through the event log, as Gmail's do. No reader needs a `src_m365` table, and drive
delta omits parent paths, so a useful file table needs more than the delta gives. A `src_m365` schema comes with its
first reader.

## Who uses it

Each grant is optional (`microsoft_365?`), so nothing changes for an install without the module:

- Intake: `outlook_search`, `outlook_read_thread`;
- Open Loops: the reads;
- Aria: calendar and mail reads (her scheduling writes stay on Google Calendar for now);
- Aiden: calendar reads;
- the Researcher: the reads, plus `outlook_draft`, `outlook_send` and the four calendar writes, with skill
  `microsoft.outlook-writes`.

## New installs

The module is not in the default bundle: an owner on Outlook enables it from the marketplace. Until it is connected:

- the tools say how to connect, and the feeds idle;
- `/healthz` reports "not connected";
- the setup page shows the own-app steps;
- with the shipped client filled in, Connect on Settings, Connections needs nothing else;
- in a tenant on Microsoft's default consent policy, the owner's admin approves mail and calendar once.

Other owners' modules read the same `microsoft_365` events and tools by grant.

## Deferred

- **Teams chat.** It needs `Chat.Read`, which is also admin-consent by default.
- **Outlook calendar replies** (iTIP REPLY and COUNTER as `calendar_reply`), and Aria's find-times, free/busy and
  working-hours parity.
- **Reading Word, Excel and PowerPoint text** from OneDrive (Graph converts them only to PDF).
- **Agent email addresses** and summons from the owner's own mail. These need a summon contract and `kernel.attest-owner`.
- **More than one account.**
- **SharePoint sites.**
- **A `src_m365` warehouse schema** with its first reader.
- **Returning own-app sign-ins to the board's https callback.**
