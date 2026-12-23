# Build in Claude, and asking for an app

Two ways to ask for an app or a teammate; both end as the same thing, a local module (`modules/<name>/` on the instance
repository's main) that a proposal lands as one commit (`code.propose_module`, `core/src/sandbox/propose.ts`).

- **The Apps page's bar** (`core/web/src/modules/apps-platform/LaunchBar.tsx`, `Apps.tsx`): text that names no app offers
  **Build "<text>"**, which starts a chat with the App builder, and **Build it in Claude Code instead**. An agent is asked for
  on the Add page (`core/web/src/AddBrowse.tsx`), which opens the chief of staff's chat with the sentence ([agent-and-module-pages.md](agent-and-module-pages.md)). Each app opens into its Studio
  (`core/web/src/modules/apps-platform/Studio.tsx`): the build's stages, the request task's thread beside them and the owner's
  design pick.
- **Build in Claude** (the bar's second row; also on Add) copies a short prompt the owner pastes into Claude Code or Codex and
  shows its three steps in place (connect once, paste, it lands here). The template is the one in
  `core/web/src/modules/apps-platform/build-in-claude.tsx`; it is filled with the owner's words (fenced, their closing fence
  neutralised), the connect commands and the kind. claude.ai can design with the owner but not build: the served guide tells
  it to hand the plan to the agent that builds that kind with `ask`.

## The owner MCP's build tools

The prompt carries no rules; the instructions are served, so they always match the instance's version. The tools are the owner
MCP's `build_guide`, `build_kit`, `source_sample` and `propose_module` (`core/src/board/mcp.ts`).

- `build_guide(kind: app|teammate, cursor)`: pages of the product's own text (the process and rules in
  `core/modules/apps-platform/prompts/build-guide.md`, the design system, the App builder's and Architect's skills and the agent
  anatomy), then this instance's facts as pages. The product's text is the reply's text; the instance's facts are in
  `structuredContent`, so they come back fenced as data. Every page names `base`, the instance main's commit.
- `build_kit(kind, module?)` (`core/src/board/build-kit.ts`, `tarball.ts`): the build's files move as `.tar.gz` over one-time
  addresses on the board's own origin (`/mcp/files/<token>`, beside `/mcp`, so every exposure mode reaches them as it reaches the
  MCP), never through the model's context. It answers `download` (GET once, 15 minutes) and `upload` (PUT once, 2 hours), each a
  32-byte token bound to the owner who asked, with the curl and tar commands to run. The download is `module/` (the app
  template, or with `module` that local module's files) and, for an app, `app/`: its repository at its head when it exists,
  else the app starter, and `app_base`, the commit it came from. A download redeemed by an account that is no longer the owner
  is refused. The upload is held 24 hours under an id only that owner can name (a retried proposal reuses it); the archive is
  read in memory (regular files and folders only, plain relative paths, bounded) and must hold `module/` and, for an app,
  `app/` only. Everything is in memory: a restart asks for a new address.
- `source_sample(source, view, limit)`: at most 10 newest rows of one readable view, long text cut, fenced as untrusted.
- `propose_module(name, base, upload, plan, app_base?)`: a write. It checks the proposal (paths a local module may land, text
  only, bounded, no secret), refuses a `base` that is not main's head, and writes the module's folder (plus the plan as
  `PLAN.md`; a file the proposal leaves out is removed) as one commit onto the instance repository at `base`. The same content
  is the same proposal.

## An app's code

The module's `apps:` entry names its own repository (`own_repo`), and the upload's `app/` is that repository's whole tree.
`propose_module` turns it into a change set against the commit the download came from (`app_base`): the repository's head, or
for a new app the app starter. Anything else is refused for a fresh download. Files the download never served (binary, over the
size bound, or named or written like a credential) are kept. The change set goes to the app's own repository through
`code.publish_app` (`core/src/sandbox/publish-app.ts`, `core/src/board/app-publish.ts`): the repository is created when absent
and seeded with the starter while it holds only GitHub's first commit, the change set is one commit on a `build/<hash>` branch,
and a pull request opens so CI and code review take it. The pull request closes the repository's earlier open `build/` pull
requests ("superseded by #n"). The write is the owner's alone: no agent and no module's write reaches it.

## New installs

The bar and the buttons need no module but the builders (the App builder is in `apps-platform`, the Architect in
`agent-builder`). A fresh Apps page says there are no apps yet and offers ideas under the bar.
