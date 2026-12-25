# Guided setup: a light install (account, authenticator), then Aiden's chat

The default module set ("the bundle" below) is `core/modules/defaults.json` `bundle`.

## Why

A non-technical tester tried to set up AidenHQ and was overwhelmed at every stage:
- the server and the terminal;
- the prerequisites and keys (Tailscale, a Google OAuth client, OpenRouter, BotFather);
- the one long `/setup` form;
- not knowing what to do after it.

The owner's direction: the initial setup is extremely light and only gets the person talking to Aiden. Onboarding then
sets up one teammate on the owner's own data and where the team reaches them, every step skippable, on Home
(Part 2 and Part 3).

Success: a person who has never used SSH pastes one prompt into their own AI (Claude Code, Codex, ...). They watch the
install's progress in their AI. Within a couple of minutes of opening the link they are chatting with Aiden. They meet
no key, file or command they have to understand.

## Goals

1. **Install = one prompt to the user's AI.**
   - The AI either gets a server and runs the installer over SSH, or runs it on the user's Linux machine or Mac (Lima
     VM). The user may decide with their AI, or let the AI decide: we don't care which.
   - The AI asks the user only that choice and their email (the AI usually knows it already).
   - The install ends with one clickable link.
   - **Everything installs before the link, with visible progress.** No background stage: when the link arrives,
     everything works.
2. **First browser screen = account, authenticator.** Then Aiden's chat: nothing else blocks reaching it, and the chat and
   Home work without a model.
3. **Get started, on Home** (Part 2), one expanding item per thing left; everything but the model is skippable:
   - connect a model (required);
   - start the recommended teammate, set up on the owner's own data, its first look run in the background;
   - where the team reaches you (Telegram, Slack or only the board), with a real test message sent for you.

   Google is a teammate's setup flow when that teammate needs it. A **guided Google setup** (create your own OAuth
   client, then connect) is Google's setup flow.
4. **There is no separate end:** Get started is a card on Home (Part 2), with Ask Aiden under it, the Tips and then Needs you.
5. **Every module that needs user setup has a setup flow,** one generic component opened at `#/connections/setup/<module>`.
   Get started and hiring show the ones a teammate needs inline, and Add's Turn on opens
   them after install or enable. Skipped ones stay reachable that way. Background work never pings the owner; his own request gets the one Connect link in that conversation.
6. **No GitHub needed, apps included.** A new on-server code host (`codehost-local`) lets agents build, review, merge
   and deploy apps with git repos on the server. GitHub becomes an optional add-on for syncing off the server.

## Non-goals

- Multi-tenant or hosted onboarding (the later team product).
- Windows.
- The marketplace page and when it triggers a flow (other work).
- Settings pages for modules that need no user setup (other work).
- Changing what any connection can do once connected.

## Anti-goals (failure even if it works)

- **Half-baked features.** Owner's rule: a feature is either offered in full or not offered until its setup is done.
  Nothing shows up partly working, degraded, or as "still setting up, try later". In particular, Aiden's first chat is
  the full Aiden, with all his tools.
- Anything in install or first run that asks for a GitHub token or GitHub org. GitHub is optional: it's
  only for syncing work off the server. Without it everything stays on the server.
- A step the person must finish before they can talk to Aiden, other than the account, authenticator and model.
- A terminal command, SSH tunnel or `sudo cat` shown to the person anywhere in the default path.
- Module-specific branches in the core. Onboarding renders what modules declare (teammate blocks, setup flows).
- Lower security. The authenticator stays mandatory; secrets still go only into the kernel's secret store.

## Constraints

- The kernel owns accounts, the secrets and the first-run page (`core/src/board/firstrun.ts`). Secrets live in Postgres
  ([ADR 0029](../adr/0029-secrets-in-postgres.md)); a pasted setup secret goes through the kernel, never into a file the board
  writes.
- Generic core: code finds modules by what they declare, never by name.

## Design

### Part 1: first-run page and Aiden's first chat

One short page behind a single-use setup link (`core/src/board/firstrun.ts`; the link lives 24 hours in every exposure mode and
a reload resumes at the first unfinished step; a link opened before the installer has stored it says AidenHQ is still
starting and continues by itself), in this order:
1. **Name, email, password.**
2. **Authenticator.** It explains itself in one line ("an app on your phone, like Google Authenticator, that shows a
   6-digit code") and shows the QR code and the manual key.

It asks for no model and no key. A key the installer put in the vault is recorded as the OpenRouter connection at finish. A
used or expired link's screen gives the installer command for a new one (`curl -fsSL https://get.aidenhq.ai | sh -s --
--link`, on the server or in the Mac's Terminal).

On finish, the kernel signs the owner in and the page opens **Aiden's chat** (`#/agents/t/chief-of-staff`). The account and
authenticator steps already done are kept across a failure; a retry never starts over.

**The empty chat** (`core/web/src/aiden-opening.tsx`) is static words from the board, with no model call: a short greeting and
three starters. The first, "Show me which messages need my reply" (also Home's **Connect your email**), has Aiden answer from the
mail and chat already connected, and offer the mail Connect card when no mail is; with neither it starts with the card
(skill `connect-something`); the other two need nothing connected. A starter only fills the box. With no
working model the greeting says so under one **Connect a model** button; a starter or a send keeps the words as the unsent
draft and opens Settings › Model and provider (`?then=<chat>`), which returns there once the model in use is connected.

**Connecting a model** happens in one place, Settings › Model and provider, reached from the chat or Get started:
OpenRouter's key, the ChatGPT plan's device-code sign-in ([chatgpt-codex-backend.md](chatgpt-codex-backend.md)) or the
Claude plan's login (`core/src/models/signin.ts`). On an install whose chosen provider has never worked, the first one that
connects becomes the chosen one (`core/src/board/connections.ts`); otherwise the owner chooses with Use and Save.
Until a provider has ever worked, that page shows only the providers: what each needs, one primary **Connect** (OpenRouter's),
no "In use" and no model picks.
**Model ready means a real reply:** one small call to the provider's default model proves the sign-in. A plan at its limit or
an account with no credit says so, with a retry. A new ChatGPT login is checked in memory and saved only when it works.

### Part 2: Get started (board, on Home)

**Where.** The card at the top of Home (`core/web/src/GettingStarted.tsx`, `getStarted` in `core/src/board/reads/home.ts`),
for the owner, while anything is left; there is no onboarding page or gate. The card shows one step at a time ("Step N of 3")
beside the list of steps. Home renders without a model. What is
left is **derived** from the instance's own state; only the owner's choices are stored (`core.get_started`: skips and the
tips; `POST /api/get-started` finishes setup). Three items, each opening the page that does it (Connections,
Agents), so a thing is set up in one place only; all but the first can be skipped and come back:
1. **Connect a model** (required). Until one is connected, Aiden's empty chat keeps what is typed
   as the draft instead of sending it, and setting a teammate up is answered "Connect a model first".
2. **Set up the recommended teammate**: the first teammate whose sources are all connected; with none, **Connect your mail and
   calendar**. Its first look runs in the background and shows on Home as a card, never a screen to wait on.
3. **Choose where we reach you.** Telegram, Slack, the phone app or the board only.

Finishing setup runs each routine that declares `after_setup` once ([featureful-start.md](featureful-start.md)). With every step done or skipped, the headline asks for that finish and its button is the primary one. Under the
card: **Ask Aiden** once a model is connected, then the roster. Tips (each dismissable, Hide tips, kept per owner) and
Your day wait until setup is done. Only a finished setup gets the tick: one
finished with steps skipped says the first of them as the card's title, with its one button and a dismiss.

**Through the owner MCP** (the install prompt finishes setup this way), each step is a tool on the same routes: `teammates`
(the list and the one to start with), `change_settings` (turn its module on, rename it, `channels`), `connect` (its
setup flows), `set_up_teammate` (its routines resumed, its first look run once), `notify_test`, and `finish_onboarding`.
Hiring is `ask` with the agent that builds teammates. Add's **Build in Claude** hands the owner's own Claude the
same job ([build-in-claude.md](build-in-claude.md)).

**Steps are module setup flows.** A setup flow is the general way any module asks its user for setup. Only modules that can't
work without the user's input (a token, a sign-in, a pairing) have one. A module declares it as `setup_flows` in its
`manifest.yaml` (`SetupFlow` in `core/sdk/src/manifest.ts`): each flow is one way to set the module up, with ordered steps of
kind `paste` (a secret the owner pastes), `choose`, `action` (an owner write the Board files through the executor,
`core/src/modhost/setup.ts`), `redirect` (a vendor round trip) or `wait` (a pairing or a thing only the owner can do). Each
step carries short markdown instructions with links. The Board renders every flow with one component and opens it at
`#/connections/setup/<module>`; Get started and Add show the ones a teammate needs inline.
- **Completion** comes from the module's real connection status. The board stores only "dismissed".
- **Pairing.** A `wait` step with `pairs: <attesting connection>` shows a code the owner sends from their own account (with a
  link and QR code where the app supports one); the step ends when the pairing lands. The paired account is the owner's, and
  the paired chat decides approvals.

- **A downloaded client file.** A paste step naming `client_file` also takes the vendor's JSON file of a Web application
  client: read in the browser (never uploaded), checked for the board's redirect address, then saved through the two paste
  steps. Typing the values stays.
- **A chat that asks for a connection.** `connect_request` (core tool, owner chats) puts a Connect card under Aiden's reply
  and arms a fact wait ([work.md](work.md#waits-on-a-fact)) on the sign-in it needs; the sign-in landing wakes that chat
  once. With no sign-in app yet the card opens the guided setup, which returns to the chat.

**A plain sign-in is not a flow.** A connection connects with one Connect from wherever it is listed (Connections;
its module's page; its banner): the vendor's sign-in opens in a new tab. Where the vendor takes the board's own https address
the tab returns to the board and the dialog turns Connected by itself. Where it can't, the tab ends on a loopback address that
doesn't load and the owner pastes it into the same dialog ("Use the paste way"). Fixed or discoverable values are module
defaults; only a genuinely per-install value (a company's own Glean, Grafana or Primer address) is asked for, as a field in
Connect's dialog. Flows remain only where the owner must make something elsewhere first (Google's OAuth client, the Slack app,
a bot) or pair a channel.

Every flow has **Skip this step**; a teammate set up with a skipped connection starts on its next run once it is connected.

**Honest effort.** Each flow says up front how long it takes and what it needs ("about 2 minutes, needs the Telegram app"),
and no channel is presented as a quick connect.

**Look.** The board's design system ([design-system.md](design-system.md)): one flow per screen, the "why" in one sentence,
and the action as the one primary button.

### Part 3: after Get started

Home is where the owner already is. Later modules and teammates are set up from Add or by asking Aiden.

### Part 4: on-server code host

A fresh install with no GitHub builds, reviews, merges and deploys agent-made apps, with every repository on the server. A
code host is a role a module provides; the default bundle carries `codehost-local` and `github`, and GitHub stays idle until
connected. The design is [codehost-local.md](codehost-local.md).

## Decided with the owner

- Google is not an onboarding step of its own (a teammate that needs it sets it up inline). A shared AidenHQ client was
  rejected: Google's paid restricted-scope assessment, and a relay that would see users' tokens.
- GitHub is fully optional; the on-server code host replaces it by default.
- Aiden's first chat is the full Aiden. A feature is offered in full or not until its setup is done; never half-working.
- Setup is one general per-module flow. Every module that needs user setup has a flow; modules that need none get no flow,
  and their settings page is separate.
- Aim for chatting within a couple of minutes.
