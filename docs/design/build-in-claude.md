# Build in Claude, and asking for an app

Two ways to ask for an app or a teammate; both end as the same thing, a local module (`modules/<name>/` in the instance repo) that lands
through one `kernel.apply` card the AI reviewer decides, and that the App builder (apps) or the hiring agent's normal ownership (teammates)
keeps afterwards.

- **The Apps page's bar** (`#/apps`, `web/src/Apps.tsx`): text that names no app offers **Build "<text>"**, which starts a chat with the
  App builder, and **Build it in Claude Code instead**. **+ New agent** (Team) opens the Architect's page. The board finds the builder
  by role, never by key (`/api/build/builders`: grants role `app-requests` for apps, `kernel.architect` for teammates). The App builder
  writes a one-page plan (Primer), keeps the build record apps-mcp holds, gets the owner's one design pick, then delegates the module
  to the Engineer. Each app opens into its Studio (`#/apps/<name>`, `web/src/Studio.tsx`): the build's stages (Plan, Design, Build,
  Live) from that record, the request task's thread beside them, and **Use this design**, which posts the pick on the designer's task.
- **Build in Claude** (the bar's second row; **Build in Claude** on Team) copies a short prompt the owner pastes into Claude Code or
  Codex and shows its three steps in place (connect once, paste, it lands here). The template is
  `modules/apps-platform/prompts/build-in-claude.md`; the board fills the owner's words (fenced, their closing fence neutralised), the
  connect commands Settings › Connect your Claude shows (`web/src/build-in-claude.tsx`) and the kind. Claude reports its stages on the
  same build record, so the Studio shows its build too. The board never opens a browser dialog (`board/no-browser-dialog`).
  claude.ai can design with the owner but not build: the served guide tells it to hand the plan to the agent that builds that kind (the App builder for an app, the teammate builder `teammates` names) with `ask`.

## The owner MCP's build tools

The prompt carries no rules; the instructions are served, so they always match the instance's version.

- `build_guide(kind: app|teammate, cursor)`: pages under ~5k characters of the product's own text (the process and rules in
  `modules/apps-platform/prompts/build-guide.md`, then look-first, the App builder's "A new app", write-code's `references/apps.md` and the
  design-system guidelines and checklist for an app; the Architect's design-doc, design and definition skills, agent anatomy and the
  templates README for a teammate), then this instance's facts as pages (sources with view columns, connection tools by read/write,
  existing apps and teammates, design tokens). The product's text is the reply's text; the instance's facts are in `structuredContent`,
  so they come back fenced as data. Every page names `base`, the instance main's commit.
- `build_kit(kind, module?)`: the build's files move as `.tar.gz` over one-time addresses on the board's own origin
  (`/mcp/files/<token>`, beside `/mcp`, so every exposure mode reaches them as it reaches the MCP), never through the model's
  context (`services/board/src/build-transfer.ts`, `tarball.ts`). It answers `download` (GET once, 15 minutes) and `upload`
  (PUT once, 2 hours), each a 32-byte token bound to the admin account that asked, with the curl and tar commands to run. The
  download is `module/` (the app template, or with `module` that local module's files without the kernel's `PLAN.md`) and, for
  an app, `app/`: its repository at its head when it exists, else the app starter its new repository is seeded with, and
  `app_base`, the commit it came from (the kernel's `/v1/modules/app-start`, `kernel/src/app-repo.ts`); a teammate gets the agent
  templates as `templates/<name>/`. A download redeemed by an account that is no longer an admin is refused.
  The upload answers an `upload` id, held 24 hours for that account (a retried proposal reuses it); the archive is read in
  memory (regular files and folders only, plain relative paths, bounded) and must hold `module/` and, for an app, `app/` only.
- `source_sample(source, view, limit)`: at most 10 newest rows of one readable view, long text cut, through apps-mcp's read-only
  login (`/internal/source-sample`), fenced as untrusted.
- `propose_module(name, base, upload, plan, app_base?)` (`app_base` with an `app/` folder): a write, so the board asks the kernel afresh about the bearer. The board
  expands the upload into the module's files and the app's tree; the kernel (`kernel/src/module-proposal.ts`,
  `settings-change.ts proposeModule`) checks the proposal (paths a local module's apply may land, text only, bounded, no secret
  by `maskSecrets`), refuses an official module's name or a `base` that is not main's head, writes the files (plus the plan as
  `PLAN.md`; a file the proposal leaves out is removed) on that base, compiles the instance before and after, refuses a newly
  named board connection (`name?`) that doesn't exist or a tool it lacks, and files one `kernel.apply` the AI reviewer decides.
  The same content is the same card; changed content closes the module's open card (cancelled) and files a new one. The code
  host's write accepts `module/<name>-<hash>` branches with a module's files.

## An app's code

The apply card shows at most `DIFF_MAX` characters of changed text, so an app's code is not in the module card: the module's `apps:` entry
names its own repository (`own_repo`, as fleet-built apps do), and the upload's `app/` is that repository's whole tree. The kernel turns
it into a change set before anything is filed, against the commit the download came from (`app_base`): the repository's head, or
for a new app the app starter at the kernel's applied product (`seed`; the starter's files less its `.gitattributes` export-ignores,
read from the product's files so a hosted image without git serves it too). Anything else (a moved head, a newer product's starter)
is refused for a fresh download. Files the download never served (binary, over the size bound, named or written like a credential,
or what the upload command leaves out: `node_modules`, `dist`, `.git`, `.aidenhq`, `test-results`) are kept. The change set is filed as `github.publish_app` (`modules/github`): with
`seed`, the repository is created when absent and seeded with the starter (and the CI template while the ci module is on) at that
commit while it holds only GitHub's first commit (one with more history is refused); the change set is one commit on a `build/<hash>`
branch and a pull request opens with the `ship` label, so CI, code review and ship take it. The write is Tier 0 (it only opens a PR,
which those gates judge), Tier 1 when it changes `.github/` (its workflows run on the PR itself); the org, product and instance
refusals stay in code. The PR closes the repository's earlier open `build/` PRs ("superseded by #n"). The answer carries the module
card and the app's write (`app_record`); the pull request's address is in that record's outcome once it runs. A changed proposal closes
the module's open card as `cancelled` (the records allow `stale` only from the owner state).

## Connections added on the board

A module names one of the owner's board connections (Settings, Connections, Add connection) as `name?`, in an agent's `connections:`
and an app's `calls:` ([configuration.md](../configuration.md#remote-mcp-connections)). `build_guide`'s connection facts and
`fleet_catalog`'s `mcp_servers.board_connections` list them in that form, so the owner's Claude and the Architect both see them.

## New installs

Nothing is configured: the bar and the buttons need no module but the builders (the App builder is in `apps-platform`, the Architect
in `agent-builder`); with none on the team, the bar offers only Build it in Claude Code, New agent is not shown and Build in Claude is
Team's one primary action. A fresh Apps page says there are no apps yet and offers the ideas under the bar.
