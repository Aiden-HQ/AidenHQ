# AidenHQ

**Powerful agents, made easy.** Website: **[aidenhq.ai](https://aidenhq.ai)**.

Build a team of AI agents that works for you 24/7. Start with Aiden, your AI chief of staff, who keeps track of everything, cuts the noise, and handles routine work so you can focus on what matters. Grow your team with agents from the pre-built catalog, or create one by describing what you need in a single sentence.

AidenHQ is an open-source Agent OS. Run it on your own server with any model.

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
- **It just works.** It fixes its own problems, learns from your corrections and builds what's missing: the Fleet
  Steward unsticks stalled work and fixes the cause, and the code agent adds a missing skill, agent or app as a reviewed change.

Connect your accounts first: each routine starts once the connections it needs are connected (see
[docs/design/featureful-start.md](docs/design/featureful-start.md)). Day to day: [docs/USAGE.md](docs/USAGE.md).

## Add any agent in one sentence

Aiden leads a team, and the team is yours to extend.

- **Install from the catalog.** Ship merges pull requests once checks pass. The Maintainer triages and fixes the issues in
  repos you point it at. Aria runs your calendar. Security Watch scans for vulnerabilities and the Red Teamer attacks your
  own apps. Open Loops tracks what people owe you and drafts the chasers. Meeting notes, a UI designer and more.
- **Or describe one in a sentence.** Tell Aiden who you need. He first looks for an agent you could extend. One that reads
  and reports is on your team in about a minute; for more, the Agent Architect designs it with you (handbook, tools, schedule) and
  the code agent ships it behind your approval.

What makes the agents powerful is the Agent OS under them. Each agent gets its own computer, its own memory, only the tools
you grant it, and a team to hand work to. Every write an agent makes (a push, a deploy, a message, a config change)
goes through approval gates that code enforces, below the model.

## Trust

- **Approvals in code.** Merges, deploys, config changes and messages sent as you are approval records, decided once. Code decides the risk: some run at once, an AI reviewer settles others, and the rest wait for your tap.
- **Its own computer.** Every agent job runs in an isolated container.
- **Only the tools you grant.** Each tool is read or write, and every call is checked against the agent's grants.
- **One spend limit.** Model calls stop at the install's limit (default $50 a day, $1000 a month) until you raise it.
- **Your data stays on your server,** and your secrets are sealed in the database; a backup opens with your password. The
  prompts a model reads go to your model provider (OpenRouter by default, with zero data retention); choose it before you
  connect sensitive accounts. Set your [OpenRouter privacy settings](https://openrouter.ai/settings/privacy) to "ZDR only":
  an account left otherwise may still allow providers that keep prompts to investigate abuse.
- **Every change can be read and rolled back.** Your local modules (agents, handbooks, skills, apps) live in your private
  instance repo, and settings are revisioned, with undo.
- **One door in.** HTTPS on the server's public IP, Tailscale or an SSH tunnel, behind your
  board sign-in (password and authenticator, or your own identity provider). Text from the outside world is data, never instructions.

## How it works

- One kernel on one Postgres, with the services and the agents' computers beside it on one host.
- The kernel stores the tasks, schedules and approvals, runs every agent as a Codex turn in its own computer, gates every
  tool call and write, and meters every model call.
- Agents, connections, apps and channels are modules in `core/modules/`; your own live in a private instance repo, and
  settings are saved live from the board.
- Shared connections (Google, Slack, GitHub and more) hold one sign-in each; agents call their tools.
- You use it through Telegram or Slack, and the board for tasks, approvals, apps and costs.

Contribute: [CONTRIBUTING.md](CONTRIBUTING.md). Contributors have read access: fork the repo and open a pull request.

## Docs

| | |
|---|---|
| [SETUP.md](SETUP.md) | Install your own instance: the one-prompt install |
| [docs/USAGE.md](docs/USAGE.md) | Your day with Aiden, and how to run the fleet |
| [docs/concepts.md](docs/concepts.md) | The building blocks in one page |
| [docs/architecture.md](docs/architecture.md) | Components, data flow and trust boundaries |
| [docs/adr/](docs/adr/) | Decision records: why the core is built the way it is |
| [docs/operations/restore.md](docs/operations/restore.md) | Back up and restore an install |
| [docs/hosting/kubernetes.md](docs/hosting/kubernetes.md) | Hosting core on Kubernetes |
| [docs/design/](docs/design/) | Notes for features being built, and short references for how shipped subsystems work (approvals, access, sources); a shipped note keeps no history |
| [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) | How to contribute; the guide for coding agents |

## Licence

AidenHQ is free software under the [GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`). You may use, modify and run it for any purpose. If you modify it and let others use it over a
network, offer them its source under the same licence. The official modules, the app starter and the design system are
MIT, so the apps your agents build carry no AGPL obligations. Contributions are accepted under the [CLA](CLA.md). Other
licensing arrangements, including commercial licences, are available on request. Third-party notices are in
[NOTICE](NOTICE) and [LICENSES/](LICENSES/).

The Paperclip-era product's history lives on the `legacy` branch.
