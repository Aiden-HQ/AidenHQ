# Concepts

A one-page map of the words used everywhere else (the short definitions agents share are in [GLOSSARY.md](../GLOSSARY.md)).
[architecture.md](architecture.md) shows how the parts connect.

**Aiden (chief of staff).** The one agent the owner talks to, on Telegram, Slack or the board's chat, and the reason most people
install AidenHQ. It keeps track of everything: it reads widely, turns messages and forwards into tasks, cuts the noise,
chases what others owe, delegates the doing to other agents, follows each task to a verified result, sends a daily brief and
relays the owner's decisions, so the owner focuses on what matters. It never needs the owner to write prompts.

**The four words.** An **agent** does work, a **task** is what gets done (once or repeating), an **app** is something you
open and a **connection** is an account agents use. Everything below is how these are built.

**AidenHQ.** A self-hosted platform for creating, running and managing your own AI agents and the applications they
build, for one person (the *owner*). It runs on one server you control: one kernel on one Postgres, with the agents' computers
beside it. New agents and apps are designed, deployed and maintained by agents, behind the gates the owner controls. You talk
to Aiden; a fleet works behind it.

**Agents.** Specialist agents under Aiden: the Researcher (long research and drafts, repeating reports), the Agent
Architect (designs new agents), the code agent (changes the instance and the product), the Maintainer (issues on the repos you
list), Ship (merges pull requests once checks pass), code review, Intake (turns your inbox, Slack and meetings into
tasks), and whatever modules add (Open Loops, Aria, Security Watch, ...). Each agent is defined by a module's manifest
plus an `AGENTS.md` handbook ([agent anatomy](../core/modules/agent-anatomy.md)). Agents wake on schedules, on events or when
a task is assigned to them; they don't loop.

**Modules.** A module is the package agents, apps, connections and repeating tasks ship in: `core/modules/<name>/manifest.yaml` (settings, agents, connections, tools,
sources, pages), agent handbooks and, where needed, code that runs in a sandboxed worker. Official modules are MIT; your own
local modules live in your private instance repo, and third parties publish theirs. A module is
configured from the Board's Settings; every value applies live.

**Instance repo.** Your private repo holding the code of your local modules (agents, skills, routines, apps defined just for
you), so every change to them is in git and can be rolled back. Settings and secrets live in the install's database, not in
the repo.

**Connections.** Each external system (Google Workspace, Slack, GitHub, Glean, Jira, Primer, Grafana, ClickHouse, ...) is a
connection that holds one sign-in in the kernel. Agents never see the credentials; they call the connection's tools.

**Grants.** Every tool is tagged read or write. An agent is granted `connection: read | write | [tool list]`, and every tool
call is checked in code against those grants before it runs (`policy.authorize`).

**Code host.** The `github` module (and `codehost-local`) owns every git write: pushes, pull requests and merges, and checks
each in code before it happens. Code agent coding jobs run in agent computers.

**Writes and approvals.** Every write that leaves the system is a record: the exact request, a digest over its signed
arguments, one decision bound to that digest and an outcome (`delivered` or `unknown`). A send carries the agent's signature,
appended in code. Which writes run at once, which an AI reviewer reads and which wait for the owner follows the `autonomy`
setting.

**Autonomy.** The `autonomy` setting chooses how much of that runs without the owner: `off` (every write is the owner's
card, after the AI review, and the pause switch), `tier0` (writes run, the reviewer reads destructive ones and the owner
decides them) and `full` (the reviewer decides destructive writes). A new install starts at `full`.

**Apps.** Long-running services that agents build, deploy and maintain through the apps platform: dashboards, trackers,
small tools. Each runs sandboxed with no host access unless its definition grants it, gets secrets as files, and can be
shared with colleagues through the gate ([access](design/access.md)).

**Sources and the warehouse.** The kernel runs every source and writes the `src_*` tables (`src_slack`, `src_github`,
`src_jira`, ...) in the one Postgres. Agents query them read-only; an app reads only the sources it declares
([sources](design/sources.md)).

**Board.** The owner's daily web surface: Home, Tasks, Agents, Connections and Settings, with approvals, chats with agents,
apps and costs inside them. Sign-in is the owner's account with a password and TOTP, or your own identity provider.

**Agent computers.** The gVisor containers every agent run and check runs in.

**Self-improvement.** Corrections are captured; agents propose handbook, skill and config changes for themselves; an AI
reviewer checks each one and it lands in git (for local modules) or as a revisioned setting, so it can be rolled back.
Official module text changes only upstream.

**Trust model.** Inbound is one door, chosen at install (HTTPS on the public IP, Tailscale or an SSH
tunnel; owner accounts with password and TOTP; Cloudflare Access for shared apps). Outbound is open by design. Untrusted text
(Slack, email, documents, forwards) is data, never instructions. Gates live in code below the model; a send as the owner's
own account is a write like any other.
