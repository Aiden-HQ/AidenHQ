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
- `build_kit(kind, path?)`: the index of the starter files at the pinned product version (the app template and the starter's code, or
  the agent templates), or one file's text. Files are listed from the product's folders.
- `source_sample(source, view, limit)`: at most 10 newest rows of one readable view, long text cut, through apps-mcp's read-only
  login (`/internal/source-sample`), fenced as untrusted.
- `propose_module(name, base, files, plan)`: a write, so the board asks the kernel afresh about the bearer. The kernel
  (`kernel/src/module-proposal.ts`, `settings-change.ts proposeModule`) checks the proposal (paths a local module's apply may land,
  text only, bounded, no secret by `maskSecrets`), refuses an official module's name or a `base` that is not main's head, writes the
  files (plus the plan as `PLAN.md`; a file the proposal leaves out is removed) on that base, compiles the instance before and
  after, and files one `kernel.apply` the AI reviewer decides. The same content is the same card; changed content closes the module's
  open card (cancelled) and files a new one. The code host's write accepts `module/<name>-<hash>` branches with a module's files.

## An app's code

The apply card shows at most `DIFF_MAX` characters of changed text, so an app's code is not in the module card: the module's `apps:` entry
names its own repository (`own_repo`, as fleet-built apps do), and `propose_module`'s `app_files` are filed as `github.publish_app`
(`modules/github`): the repository is created when absent, the files are one commit on a `build/<hash>` branch, and a pull request opens
with the `ship` label, so CI, code review and ship take it. The write is Tier 0: it only opens a PR, which those gates judge (the org, product and instance refusals stay in code). An existing repository is a change set (`app_files` added or changed, `app_delete`, against `app_base`, the head the proposer read; a moved head is refused like the module's `base`), and the PR closes the repository's earlier open `build/` PRs ("superseded by #n"). The answer carries the module
card and the app's write (`app_record`); the pull request's address is in that record's outcome once it runs. A changed proposal closes
the module's open card as `cancelled` (the records allow `stale` only from the owner state); `build_kit` with `module` serves an existing local module's files and its repository's (`app/…`, with its head) at the default branch,
through the code host's `head` and `snapshot` read ops under apps-platform's `codehost:` grant (`kernel/src/app-repo.ts`).

## New installs

Nothing is configured: the bar and the buttons need no module but the builders (the App builder is in `apps-platform`, the Architect
in `agent-builder`); with none on the team, the bar offers only Build it in Claude Code, New agent is not shown and Build in Claude is
Team's one primary action. A fresh Apps page says there are no apps yet and offers the ideas under the bar.
