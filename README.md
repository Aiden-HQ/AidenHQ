# AidenHQ

**Powerful agents, made easy.** Website: **[aidenhq.ai](https://aidenhq.ai)**.

Start with Aiden, your chief of staff: it keeps track of everything, cuts the noise and follows up, so you focus on what
matters. Then add agents from the catalog, or build your own from one sentence. AidenHQ is the open-source Agent OS that
makes them all just work, on your own server, with any model.

Install it on a fresh Ubuntu or Debian server or a Mac: see [aidenhq.ai/install](https://aidenhq.ai/install/) and
[SETUP.md](SETUP.md). Releases and the installer live in
[aidenhq-distro](https://github.com/Aiden-HQ/aidenhq-distro).

## Meet Aiden

Aiden is the one agent you talk to, on Telegram, Slack or the board. It reads your inbox, Slack, Telegram and meetings,
and keeps the list of what is open. Here is a day.

- **Morning.** A short brief arrives as a message: "4 things need you. The rest is handled." You answer the four.
- **The noise is cut.** Newsletters, bots and automated mail are set aside, and a lot of mail you were only copied on waits in
  a digest. A real ask becomes one task, and the task closes by itself once the thread shows it was answered. You are
  paged only for an urgent ask.
- **Someone goes quiet.** Install Open Loops and, when a reply you are waiting on is overdue, Aiden drafts a nudge in your
  voice. You say "send" or edit it, and it lands as a Slack draft that you send yourself; nothing goes out without you.
- **"Where does this stand?"** You ask in plain words. Aiden searches your documents and chats, answers in a few lines and
  links the source.
- **After a meeting.** Your action items become tasks, one each, with no duplicates.
- **Anything else.** "Follow up with Sam on the audit by Thursday." "Research this vendor." Aiden hands it to the agent
  that owns it, checks the result and tells you when it is done.

Connect your accounts first: each routine starts once the connections it needs are connected (see
[docs/setup.md](docs/setup.md#slack) and [docs/design/featureful-start.md](docs/design/featureful-start.md)). Day to day:
[docs/USAGE.md](docs/USAGE.md).

## It just works

AidenHQ is built so a problem gets solved, not reported. This holds on every install:

- **Stuck work gets unstuck.** The Fleet Steward watches the fleet every 10 minutes. It settles stuck and failing work,
  pauses a looping routine, restarts a service or rolls back a bad update, then fixes why it happened and checks the fix.
  You hear from it only for what only you can give: a sign-in, a security signal, a real decision.
- **Your apps stay up.** The DevOps Engineer deploys, restarts and rolls back the apps your agents build, and wakes on
  every incident.
- **Fewer interruptions every day.** Each evening the Steward looks at every message and card that reached you and repairs
  the needless ones at their source.
- **Corrections stick.** Tell an agent "not right" and it is recorded. Cancel a task Intake filed in the last 48 hours and
  that sender is set aside. Agents propose changes to their own handbooks and skills; an AI reviewer checks each one, and it lands in git.
- **Missing features get built.** Ask for a new routine, skill, agent or app. Engineers write it in their own computers and
  open a pull request on your instance repo; nothing applies until it passes the review and approval your autonomy setting calls for.

## More agents

Aiden leads a team, and the team is yours to extend.

- **Install from the catalog.** Ship merges pull requests once checks pass. The Maintainer triages and fixes the issues in
  repos you point it at. Aria runs your calendar. Security Watch scans for vulnerabilities and the Red Teamer attacks your
  own apps. Open Loops tracks what people owe you and drafts the chasers. Meeting notes, a UI designer and more.
- **Or describe one in a sentence.** Tell the Agent Architect who you need. It first looks for an agent you could extend
  or install, otherwise it designs a new one: handbook, tools, schedule. An Engineer ships it behind your approval.

What makes the agents powerful is the Agent OS under them. Each agent gets its own computer, its own memory, only the tools
you grant it, and a team to hand work to. Every write an agent makes (a push, a deploy, a message, a config change)
passes an approval gate that code enforces, below the model (the documented exception: in a repo where the GitHub App is installed, an agent's job pushes and writes pull requests with a
repo-narrowed token: [conventions-safety-delivery](docs/conventions-safety-delivery.md)).

## Trust

- **Approvals in code.** Merges, deploys, config changes and messages sent as you are approval records, decided once. Code decides the risk: some run at once, an AI reviewer settles others, and the rest wait for your tap.
- **Its own computer.** Every agent job runs in an isolated container.
- **Only the tools you grant.** Each tool is read or write, and every call is checked against the agent's grants.
- **One spend limit.** Model calls stop at the install's limit (default $50 a day, $1000 a month) until you raise it. A job on a Claude plan's own
  engine reserves a job budget against the same limits.
- **Your data stays on your server,** and your secrets sit in an encrypted vault; agents are never handed your sign-ins. The
  prompts a model reads go to your model provider (OpenRouter by default, with zero data retention); choose it before you
  connect sensitive accounts.
- **Everything in git.** Agents, handbooks and settings live in your private instance repo, so every change can be read and
  rolled back.
- **One door in.** HTTPS on the server's public IP, Tailscale, a Cloudflare tunnel or an SSH tunnel, behind your
  board sign-in (password and authenticator, or your own identity provider). Text from the outside world is data, never instructions.

## How it works

- Everything runs on one host: Docker Compose for the services, plus the kernel and the computer launcher as systemd user
  units.
- The kernel runs every agent as a job in its own computer, gates every tool call and write, and meters every model call.
- [Paperclip](https://github.com/paperclipai/paperclip) keeps the tasks, routines, approvals and run history.
- Agents, connections, apps and channels are modules in `modules/`; your own live in a private instance repo, with
  `instance.yaml` pinning the product version.
- Shared connections (Google, Slack, GitHub and more) hold one sign-in each; agents call their tools.
- You use it through Telegram or Slack, and the board for tasks, approvals, apps and costs.

Contribute: [CONTRIBUTING.md](CONTRIBUTING.md). Contributors have read access: fork the repo and open a pull request.

## Docs

| | |
|---|---|
| [SETUP.md](SETUP.md) | Install your own instance: the one-prompt install |
| [docs/USAGE.md](docs/USAGE.md) | Your day with Aiden, and how to run the fleet |
| [docs/concepts.md](docs/concepts.md) | The building blocks in one page |
| [docs/setup.md](docs/setup.md) | Manual setup, step by step, and reference: connections, shared access |
| [docs/configuration.md](docs/configuration.md) | Modules, the instance repo, models and cost, settings, grants, the compile pipeline |
| [docs/modules.md](docs/modules.md) | The kernel contract a module author builds against: tasks, wakes, jobs and typed code host operations |
| [docs/architecture.md](docs/architecture.md) | Components, data flow, trust boundaries and the architecture diagram |
| [docs/core-components.md](docs/core-components.md) | Our core components and what each adds over Paperclip |
| [docs/operations.md](docs/operations.md) | Apply, upgrade, rollback, health, backups, pruning, debugging |
| [docs/design/](docs/design/) | Notes for features being built, and short references for how shipped subsystems work (approvals, access, sources); a shipped note keeps no history |
| [ops/vault/README.md](ops/vault/README.md) | The secret vault |
| [CONTRIBUTING.md](CONTRIBUTING.md), [CLAUDE.md](CLAUDE.md) | How to contribute; the guide for coding agents |

## Licence

AidenHQ is free software under the [GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`). You may use, modify and run it for any purpose. If you modify it and let others use it over a
network, offer them its source under the same licence. The official modules, the app starter and the design system are
MIT, so the apps your agents build carry no AGPL obligations. Contributions are accepted under the [CLA](CLA.md). Other
licensing arrangements, including commercial licences, are available on request. Third-party notices are in
[NOTICE](NOTICE) and [LICENSES/](LICENSES/).
