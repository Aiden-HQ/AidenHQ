# Operator scripts

The operator's helper commands for the core, kept in the product so they follow it. Each talks to the owner MCP
(`POST <board>/mcp`, the one machine door), with no key of its own: the owner signs in once per machine (`login`), and the scripts hold
that OAuth grant (`~/.config/aidenhq-ops/tokens.json`, mode 0600; 1 hour access token, refreshed under one lock from a 30 day refresh
token; `AIDENHQ_OPS_DIR` and `AIDENHQ_URL` override). Node 18 or newer, no dependencies. Install with `install.sh vm|mac` (`vm` installs only `aidenhq-ops.mjs`; run it as `node ~/aidenhq-ops.mjs <sub>`).

| Script | Does |
| --- | --- |
| `aidenhq-ops.mjs msg [T-n\|WOR-n\|agent] < msg` | The operator's post to a task or an agent's chat (Aiden's with no argument). The core labels it the operator's, in code, and a closed chat reopens and the agent wakes. `WOR-n` means `T-n`: the cutover kept each issue's number. |
| `aidenhq-ops.mjs tick [T-n...]` | The watch summary: Aiden's chat, standing tasks (`AIDENHQ_TICK_TASKS`), working agents, approvals, open questions, alerts. |
| `aidenhq-ops.mjs approvals [write id]` | Pending approvals as JSON lines (`id`, `decision`, `digest`: what `decide` takes), or one write explained. |
| `aidenhq-ops.mjs forms [days]` | Agents' open questions to the owner, every one (pages past Home's ten). |
| `aidenhq-ops.mjs alerts [minutes]` | The Board's unread digest, failed work, apps and deploys not healthy (the minutes limit the deploys). |
| `aidenhq-ops.mjs attach <T-n> <file>...` | Attaches files (design references) to a task. |
| `verdict.sh <pr> [repo]` | The mandatory review's verdict at the PR's exact head: the `aidenhq/review` commit status, read with `gh`. Exit 0 only on `200 pass`; `merge-sweep.sh` reads that line. |
| `maintainer-tick.sh` | The Maintainer's tasks and the agent-fix issue counts. |
| `aidenhq-ops.mjs call <tool> [json]` | Any owner tool, raw. |
