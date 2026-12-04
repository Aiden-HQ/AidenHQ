# Your day with Aiden

## The one rule

**Talk to Aiden, your chief of staff; let it do the rest.** Aiden routes work to the right agent, follows up and pushes
things to you. You rarely need to open anything else.

| Where | For |
|---|---|
| Your Telegram bot or Slack DM with Aiden | Everything day to day: asks, forwards, answers, decisions |
| The board (the address setup printed; it depends on the door you chose, see below) | Reviewing: today's tasks, chase drafts, approvals, longer threads with an agent |
| Paperclip (`http://localhost:3100` through an SSH port-forward; see [setup](setup.md)) | Inspecting the fleet: org chart, runs, costs, routines |

**The door to the board** is chosen at install: HTTPS on the server's public IP (the default off a tailnet), Tailscale, a
Cloudflare tunnel on your domain, or an SSH tunnel. Every door sits behind board sign-in: a board account (password and authenticator), or your identity provider
when the instance uses `login: oidc`.
See [design/access.md](design/access.md#exposure-modes).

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
  task each, sets automated mail aside, pages you only for an urgent ask and closes a task once its source shows it
  handled. Label a Gmail thread `Aiden` to make it a task yourself.
- **Chase drafts** (the Open Loops module, from the catalog): when someone owes you something and goes quiet, its agent
  drafts a nudge and asks "Send this chaser?". Say "send" and it becomes a Slack draft in your DMs that you send yourself.

## Running the fleet (by asking Aiden)

- "What's stuck?" / "What did the agents spend this week?" / "Status of everything"
- "Run the brief now" / "Pause the Slack scout until Monday" / "Resume it". Admin actions only run on your own
  words, never on something forwarded.
- **Changing the fleet:** "make the brief shorter", "add a Friday check on X", "use a cheaper model for the scout". Aiden
  hands it to the Engineer, which edits your instance repo (`instance.yaml`, `apps.yaml`, `agents/`) and shows you the
  diff. It applies once it has passed the review and approval your autonomy setting calls for (see [concepts](concepts.md)).
- **"Install X"** means enable module X: the Engineer adds it to `modules:` in `instance.yaml` (and any settings it
  needs) and it goes through approval. Disabling pauses the module's agents and routines; nothing is deleted.
- **Upgrading the product** is a `product:` bump in `instance.yaml`. The Engineer shows the product commits between the
  old and new pin; the new commit must be on product main.
- **New agents:** ask the Agent Architect for one; it designs the agent (a local module of your instance repo) and hands
  the change to the Engineer. A new agent starts with its designed grants once its change has passed that review and approval.
- **Product code or a module's handbook** is not instance config: a fix there is a product issue (Aiden or the Maintainer
  files it), never an edit to your instance.

## Apps (long-running software the agents run)

- Ask the CoS: "what apps are running?", "is the warehouse healthy?", "add X to <app>".
- The **DevOps Engineer** owns the apps. An unhealthy app goes to it first. You are paged only if it cannot fix the
  problem in time or it keeps recurring.
- Agents may create and deploy ordinary apps on their own. Sensitive ones need your approval: apps that declare
  restricted roles, keep data, are untrusted, or need extra host access.
- Apps that keep data (for example the warehouse, the shared Postgres) are deployed only when you say "deploy <app>".
- Each app the owner can open in a browser has its own URL, on the door your install uses (a shared app uses its own host): `https://<app>.<ip-with-dashes>.sslip.io` (public),
  `https://<user>-apps.<tailnet>:<port>` on the apps' own tailnet node (Tailscale), `https://<app>.<domain>` (Cloudflare) or
  `http://<app>.localhost:3130` through the tunnel (SSH tunnel); see [design/app-doors.md](design/app-doors.md). The board
  lists them under Fleet, Apps.
- Every app runs sandboxed: it gets nothing outside its own containers (host files, other services, extra privileges)
  unless its registry entry (instance `apps.yaml`, or the module's own for module apps) grants it.

## Secrets

Secrets live in the secret vault: the secrets directory on the host is an encrypted gocryptfs folder, unlocked at boot
with a password sealed to the host's TPM2 (or to a host key where there is none), plaintext only while mounted. Keep the recovery key in a password manager. See
[ops/vault/README.md](../ops/vault/README.md).

## Connect Jira

The `jira` module reads Jira (and Confluence) through Atlassian's own remote MCP server, signed in as you. The Researcher
gets reads only (JQL search, an issue, its change history, comments, projects, releases); nobody gets the
write tools (comment, create issue) until you grant them. Every call is pinned to your Atlassian site.

1. In the instance repo, add `jira` to `modules:` in `instance.yaml` and apply.
2. On the board, Settings, Connections, Jira: **Connect**. Give your Atlassian site's address (for example
   `https://your-company.atlassian.net`), then sign in with your own Atlassian account in the tab that opens and
   approve read and search access to Jira and Confluence. Atlassian then sends that tab to `http://localhost:3121/jira/callback?...`,
   which can't load: copy its full address into the Connect dialog and press **Finish**
   ([docs/setup.md](setup.md#connecting-accounts)). The banner disappears when it works.
3. Check: ask the CoS "what's open in Jira for project X?".

If the sign-in says your account cannot reach the site, your Atlassian account lacks access to Atlassian's remote MCP
server (Rovo): ask your Atlassian administrator to allow it. A service account with an API token is refused; your own
OAuth sign-in is the supported path. When the sign-in expires, the banner returns with **Reconnect**.

## Let an agent post to Slack

Agents post from the instance's Slack bot (never your account), each message headed "*<Agent>* (AI agent)", with no
@channel or @here. The channels you list are the ones a post needs no further note for: a post anywhere else, a DM
included, is raised on its card for the AI reviewer. Two steps, both reviewed like any change:

1. Add the channel ids to `instance.yaml`: `settings: { slack_post_channels: [C0123ABCD] }`.
2. Grant the agent the tool: `slack_live: [slack_post]`.

Replies in the thread are read with the Slack read tools, using the post's `ts`. A DM reply is not among those reads.

## Habits that make it work

- One ask per message, with a deadline or a "done when" if it matters.
- When it is wrong, say so plainly ("too long", "already done", "wrong person"). Corrections are saved and drive
  improvement proposals.
- Early on, glance at what it did. A new install starts at full autonomy (the AI reviewer decides Tier 1 writes); lower the
  `autonomy` setting if you want more cards of your own. A send as you is always a reviewed, signed write.
