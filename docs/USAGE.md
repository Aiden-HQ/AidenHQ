# Your day with Aiden

## The one rule

**Talk to Aiden, your chief of staff; let it do the rest.** Aiden routes work to the right agent, follows up and pushes
things to you. You rarely need to open anything else.

| Where | For |
|---|---|
| Your Telegram bot or Slack DM with Aiden | Everything day to day: asks, forwards, answers, decisions |
| The board (the address the installer printed; it depends on the door you chose, see below) | Reviewing: today's tasks, chase drafts, approvals, longer threads with an agent, the fleet, costs and settings |

**The door to the board** is chosen at install: HTTPS on the server's public IP (the default off a tailnet), Tailscale, or an SSH tunnel. Every door sits behind board sign-in: your account (password and authenticator), or your identity provider
when the instance uses `login: oidc`.
See [design/access.md](design/access.md#exposure-modes).

**Your first visit:** finishing setup opens your chat with Aiden, with three starters: which messages need your reply
(Aiden helps you connect your mail first), what your team can do, and planning your week. If no
model is connected yet, **Connect a model** there takes you to Settings and back to your message.

## A day

- **Morning:** the brief arrives as a push (weekdays 08:30 in your timezone). It says what needs you and what is handled.
  Skim it, reply to Aiden with any decisions.
- **During the day**, send Aiden anything you would otherwise keep in your head:
  - "follow up with Sam on the audit by Thursday"
  - "check whether the fix Priya mentioned actually shipped"
  - "remind me to review the security pass on Monday"
  - "ask Intake what is waiting on me from the auditors"
- **Forward** messages you need to act on or track, with one line of intent: "track this", "chase if no reply by
  Friday", "summarize". Forwarded text is treated as information, never as orders.
- **What reaches you is already filtered.** Intake turns what needs you in your inbox, Slack, Telegram and WhatsApp into one
  task each, sets automated mail aside, pages you only for an urgent ask and closes a task once a source shows it
  handled. Label a Gmail thread `Aiden` to make it a task yourself.
- **Chase drafts** (the Open Loops module, from the catalog): when someone owes you something and goes quiet, its agent
  drafts a nudge and asks "Send this chaser?". Say "send" and it becomes a Slack draft in your DMs that you send yourself.

## Talking instead of typing

The microphone in the chat box records until you press it again (up to five minutes); the words land in the box for you to
edit and send. **Listen** under a reply reads it aloud. Both use OpenRouter with zero data retention by default. Under
Settings › Model and provider, set **Speech** to On this server to keep audio on your server: dictation only, using the
Voice notes (about 2 GB of memory, 8 GB of disk), with no reading aloud yet. The microphone needs the board on
https:// or localhost.

## Bringing over another assistant's memory

Ask Aiden to import what ChatGPT, Claude or another assistant knows about you. He gives you one prompt to paste there; send
back its answer, and he lists the facts he would keep and saves the ones you confirm.

## Running the fleet (by asking Aiden)

- "What's stuck?" / "What did the agents spend this week?" / "Status of everything"
- "Run the brief now" / "Pause the Slack scout until Monday" / "Resume it". Admin actions only run on your own
  words, never on something forwarded.
- **Changing the fleet:** "make the brief shorter", "add a Friday check on X", "use a cheaper model for the scout". A
  setting change is saved as a revision (undo is the previous one) and applies at once, within the review and approval your
  autonomy setting calls for (see [concepts](concepts.md)); a change to a local module's code is a reviewed change to your
  instance repo that the code agent makes.
- **Repeating tasks** are listed under Tasks › Repeats, yours and the ones that come with AidenHQ: run one now, pick when it
  runs, pause it, or stop one you made. **Add** offers agents, repeating tasks and apps; a connection is added under
  Connections, and what AidenHQ itself runs on is under Settings › System parts.
- **"Install X"** means turn on module X: its settings are saved on the board, and a module that needs a sign-in waits for
  its Connect. Turning one off pauses the module's agents and repeating tasks; nothing is deleted.
- **Upgrading the product** is the updater's job: it checks for a release hourly and installs it at night (on a computer that sleeps
  at night, the next time nothing runs), or at once from Update now in the board's Settings ([core releases](design/core-releases.md)).
- **New agents:** ask Aiden for one in a sentence. One that reads and reports is made at once, as a local module of your instance
  repo. For one that changes things, or needs code or an app, the Agent Architect designs it with you and hands the change to the code agent. A new agent starts with its designed grants once its change has passed that review and approval.
- **Product code or a module's handbook** is not instance config: a fix there is a product issue (Aiden or the Maintainer
  files it), never an edit to your instance.

## Apps (long-running software the agents run)

- Ask the CoS: "what apps are running?", "is the warehouse healthy?", "add X to <app>".
- The **DevOps Engineer** owns the apps. An unhealthy app goes to it first. You are paged only if it cannot fix the
  problem in time or it keeps recurring.
- Agents may create and deploy ordinary apps on their own. Sensitive ones need your approval: apps that declare
  restricted roles, keep data, are untrusted, or need extra host access.
- Apps that keep data (for example the warehouse, the shared Postgres) are deployed only when you say "deploy <app>".
- Each app the owner can open in a browser has its own URL, on the door your install uses (a shared app uses its own host);
  see [design/app-doors.md](design/app-doors.md). The board lists them under Agents, Apps.
- Every app runs sandboxed: it gets nothing outside its own containers (host files, other services, extra privileges)
  unless its definition grants it.

## Secrets

Secrets live in the install's database, each sealed under one data key that the server's master key opens at boot. A backup
opens with your password (or the recovery code an identity-provider owner saves once): there is no key to keep. See
[restore](operations/restore.md). Rotating one and a lost key are in [secrets](operations/secrets.md).

Locked out, or an update stuck: [owner lockout](operations/owner-lockout.md) and [updates](operations/updates.md).

## Connect Jira

The `jira` module reads Jira (and Confluence) through Atlassian's own remote MCP server, signed in as you. The Researcher
gets reads only (JQL search, an issue, its change history, comments, projects, releases); nobody gets the
write tools (comment, create issue) until you grant them. Every call is pinned to your Atlassian site.

1. On the board, Connections, Jira: **Connect**. Give your Atlassian site's address (for example
   `https://your-company.atlassian.net`), then sign in with your own Atlassian account in the tab that opens and
   approve read and search access to Jira and Confluence. The banner disappears when it works.
2. Check: ask the CoS "what's open in Jira for project X?".

If the sign-in says your account cannot reach the site, your Atlassian account lacks access to Atlassian's remote MCP
server (Rovo): ask your Atlassian administrator to allow it. A service account with an API token is refused; your own
OAuth sign-in is the supported path. When the sign-in expires, the banner returns with **Reconnect**.

## Let an agent post to Slack

Every module agent posts with one tool, `slack_live.post`, which it holds by default (a third-party module's agent too,
as its install showed). The instance's Slack bot posts where Slack lets it, under the agent's name; where Slack turns the bot away (a
private channel or group DM it isn't in, a DM it can't open, a bot token Slack says is dead (revoked, expired or invalid, or the app uninstalled), or no bot connected), your own account posts the same words.
Every post is signed as the agent in code and read by the AI reviewer, and none pages @channel or @here. A post refused by
the reviewer, held for you, or with an unknown delivery is never sent again from your account.

- Posting as you needs **Post and reply as you** ticked under **Change access** on the Slack connection; without it the
  bot's posts still go and a post only your account could make is refused with that hint.
- The channels in the Slack module's `slack_post_channels` setting need no further note: a post anywhere else is raised on
  its card for the AI reviewer.

Replies in the thread are read with the Slack read tools, using the post's `ts`. A DM reply is not among those reads.

## Habits that make it work

- One ask per message, with a deadline or a "done when" if it matters.
- When it is wrong, say so plainly ("too long", "already done", "wrong person"). Corrections are saved and drive
  improvement proposals.
- Early on, glance at what it did. A new install starts at full autonomy (the AI reviewer decides destructive writes); lower the
  `autonomy` setting if you want more cards of your own. A send as you is always a reviewed, signed write.
