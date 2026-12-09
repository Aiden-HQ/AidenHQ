# Building a module

The framework every official module follows, so all of them install, connect, look and behave alike. It is a short list on
purpose: each line links the rule's home, and the three conventions docs ([code](../docs/conventions-code.md), [design](../docs/conventions-design.md), [safety and delivery](../docs/conventions-safety-delivery.md)) still apply in full; rules are cited by id.

## The owner's experience

- **Working from day one, nothing empty.** A module's routines run as it declares; one that needs a connection declares
  `needs:` and waits until it is connected. Unconnected, it is an empty state that says how to connect, never an error or a
  failing check ([featureful-start.md](../docs/design/featureful-start.md), `[R:design.every-owner]`).
- **Fewest steps to connected** (`[R:design.one-click-connect]`). A company's own address is that field (the sign-in's `secrets`), never a setting: mark it `setup.address: true` and give a
  `setup.suggest` (`https://{company}.vendor.example/mcp`) when it follows the company's name (docs/configuration.md `secrets`).
- **A setup flow only when the owner must act elsewhere.** Use a `board.setup_flows` entry for something the owner makes
  first (an OAuth client, an app, a token, a bot), a channel to pair, or a mode to pick (`choose`, a setting with
  `values`) ([guided-setup.md](../docs/design/guided-setup.md), [configuration.md](../docs/configuration.md)).
- **Every mode, every surface.** A mode changes the Connect, status, setup help and secrets alike, with one test per mode
  from a fresh install to connected (`[R:safety.modules-modes]`).

## Declare, and the board and the owner's Claude both drive it

- **Everything the owner configures is declared in `module.yaml`:** settings (typed, with `values` and a comment that
  explains them), `board.signins`, `board.setup_flows` and its module page under Team (a module view: [board-ui.md](../docs/design/board-ui.md) "Modules"). The board draws them with its kit
  ([board-ui.md](../docs/design/board-ui.md)) and meets the [design-system floors](apps-platform/design-system/guidelines.md#clarity). The owner's MCP reads and sets the same declarations
  ([board-ui.md](../docs/design/board-ui.md) "In the owner's Claude"), so a module adds no owner-facing code of its own.
- **Secrets go through a board field, never chat.** Declare each with `setup:`. The board stores it in the vault and the
  module reads it as a file.
- **Every setting is explained** by a comment above it in `module.yaml` (the board's and MCP's help). `pattern` gives a
  value's shape, `when` limits a setting to one mode.
- **Every sign-in can be tested.** Its service answers `/auth/check` with ok, or what's wrong and how to fix it. The SDK
  proxy does this for you. The board reaches it only through the kernel's `/v1/signin/<module>`, which sends the module's
  `<module>_auth_token` (declare it under `generated_secrets`).
- **Setup can be changed later.** A finished flow reopens with its current choices.
- **Validate at the module.** A module whose values need more than a `pattern` declares a `validate` hook. The board and
  the MCP show its errors under the field.
- **A new building block goes in the schema, for every module.** Add it to `modules/board/schemas/` and the board, never to
  one module ([design](../docs/superpowers/specs/2026-11-20-module-primitives-design.md)).


## Features live on the module's own page

- **A module's user-facing features are configured from its own page (under the Agents door, `#/agents/m/<id>` on the new core; the legacy Board keeps `#/team/m/<id>` and its `/api/pages/<id>/save` until phase 9); the module-settings screen is for advanced settings only.**
  Declare the page in `module.yaml` (legacy Board) or in the `pages:` map of `core/modules/<m>/manifest.yaml` (the new core;
  the legacy file is never edited for it, `[R:core.side-by-side]`) and ship it as a module view; the how-to is in
  [board-ui.md](../docs/design/board-ui.md) "Modules". One editor per setting: moving a feature setting to its page removes
  it from the generic screens in the same change (`[R:design.one-way]`). Lay it out as "Settings pages" below says.
- **Saves are validated against the module's declared settings on every path, and on the new core every save is a revision (the legacy Board's owner save is its `/api/pages/<id>/save`).** The owner's
  save (a settings card, or Save on a page's proposal bar, limited to the page's declared settings) goes through
  `POST /api/settings` on the revision the page showed, with Undo; an agent's change goes through the core's
  `change_settings` / `change_authority` tools ([settings-changes.md](../docs/design/settings-changes.md)).
- **`writers` name who may change a setting:** `owner`, or the module tools that write it (`<connection>.<tool>`). A role
  (`aria-admin`, `ship-admin`, `reviewer-manager`) became a grant on those tools: an agent holding the grant may call the tool,
  and only that tool writes the key; the generic settings tools refuse it.

### Settings pages

The Maintainer page (`modules/maintainer/service/src/page.html`) is the reference.
- Group settings by what the owner wants done (Issues, Cleanup, Pull requests), never by how the code is built.
- One row per setting: its name, a one-line description, and the control flush right. Every control in a card has the same width.
- Use one control kind, a segmented choice (`editor({ kind: "seg" })`), for every choice, booleans included.
- A field that applies to one option alone (a number of days for Close) appears under that row's description, only while
  the option is picked. No column is reserved for it.
- Give each item (a repo, an app) a plain-language summary line built from its settings, and show collapsed items with Edit.
- Give every setting a `title:` in module.yaml (a few words, the label teammates' cards show; the comment above it is the hover
  help); compile fails an official module's setting without one. Offer a setting only when most owners need it.
- The general Settings screen holds only owner-wide settings (name, timezone, channels); a module's settings live on its own page.
- Choose good defaults instead of presets, fold near-duplicate settings into one, and make rarely-changed numbers product constants.
- Advanced holds at most a few settings and starts collapsed.
- Keep one local draft and propose it whole on each change, so the board's bar is the one Save/Discard. Drop per-field resets
  and override badges.
- Before review, check the page in a browser at 1512, 1920, 820 and 390 px in every layout-changing state (each optional
  field shown, Advanced open). Controls share one x, end at the card's inner edge, and nothing overflows.

## Connections are MCP servers

- **A vendor's hosted MCP server is YAML only:** declare `connections.<name>.upstream` (its address, OAuth or a key header,
  deny and lead lines) and the one connector (`modules/connections`) serves it ([configuration.md](../docs/configuration.md)
  "Remote MCP connections"; `modules/glean`, `modules/lightdash`). Write a service only for real logic the proxy's hooks need
  (a pinned argument, an SQL policy): build it on the SDK's vendor proxy (`import { createVendorProxy } from "@aidenhq/sdk/vendor/proxy"`, pinned exactly in your service's `package.json`). Either way the full
  upstream MCP passes through and tools are tagged read, write or destructive in `module.yaml`. A first-party server uses the same SDK in stateless Streamable HTTP mode
  with `readOnlyHint` annotations (`modules/apps-platform/apps-mcp/src/main.ts`).
- **Not signed in still starts.** `/healthz` says whether it is connected, the tools it saw last stay listed, and every call
  says how to connect: never a crash loop, never a silently empty tool list. Health comes from the kernel, not board
  probes.
- **Grants decide access.** Any agent a tool is granted may use it (`[R:design.shared-tools]`).

### Tools

A tool's description and replies land in the agent's context, every turn. Keep them small:

- **Replies stay under about 8,000 characters** and page with a cursor: end a cut list with "more: call with cursor X".
  The engine cuts a long output itself (Codex keeps about 3k tokens and drops the middle without saying so), so a tool
  pages its own replies.
- **A repeat read answers what changed**: "unchanged since <time>", or only the items after a cursor. The kernel SDK's
  `repeat.ts` (#2075) does this for the tasks tools.
- **Descriptions stay short**, under about 600 characters: what the tool does and when to call it. Detail goes in the
  reply or a skill.
- **An agent is granted the tools its job uses**, named in its `connections:`.
- **A tool that sends into a chat** (a message, reply or draft, in any channel) joins the `tools_any` list of the tasks
  module's `chat-writing` prompt, so every agent holding it writes for a phone. Its connector renders that markdown
  natively for its channel (Slack's `toSlackMrkdwn`, telegram-live's `format.ts`).

## Code

- **TypeScript, one way, one owner:** `[R:code.typescript]`, `[R:design.one-way]`, `[R:design.one-authority]`. Behaviour that varies lives in the module, never as a kernel branch.
- **Find new items through the event log.** A module that reacts to new items (issues, messages, mail, files) subscribes to
  the source's events (`subscribes:` for a service, `event:` for a routine) and never polls the vendor or keeps a "since"
  cursor itself. A view the warehouse already keeps current (`source_new`, its cursor in `src_meta.cursor` written only by
  apps-mcp) is not a poller: its readers stay until the source module posts those items as events, then migrate
  producer-first (the source posts them, then the reader switches and the view read goes). A source with no events yet gets
  them in its own module first (`[R:design.event-log]`).
- **Agent behaviour is a module skill or prompt.** A handbook states the mission and links the skill (`[R:design.rules-once]`).
- **Cards state facts.** A write's card (and any record a reviewer reads) says who asked, the exact ask fenced, and what
  will happen. It never addresses the reviewer ("block only malice", "the owner trusts this"): the reviewer reads such a
  line as injection, and its policy (`modules/ai-reviewer/service/security/policy/`) already holds the rules. Compile fails
  a card template that does; a planner's code-written card is held to the same rule by its tests
  (`kernel/test/summon.test.ts`).
- **Gates.** A new non-security gate ships in observe mode. A module never touches the host firewall
  ([minimal-core-install.md](../docs/design/minimal-core-install.md)).
- **Times:** a module's services, connections and tool schemas keep and exchange UTC instants and take local time only where
  the input says so (`[R:safety.utc-times]`).
- **Apps a module owns** start from the app starter and the design system (`modules/apps-platform/`).

## Agent anatomy

[agent-anatomy.md](agent-anatomy.md) holds the parts, skills, routines, one output path per run type, required reading, memory, self-change and sharing. Read it and [the spec](../docs/superpowers/specs/2026-11-22-agent-anatomy-design.md) before changing an agent, skill, routine or memory.

## Teammates and local modules

[teammates.md](teammates.md) holds who gets a teammate, the `teammate:` block, names, controlled modules, trial routines and hiring, and the local modules in the instance repo (`modules/<name>/`, tier `local`): the same schema as every module, code included.

## Tests and docs

- **A few end-to-end tests** per package, run by its CI suite (`.github/ci/areas.json`; [README.md](README.md) "Test
  locally").
- **A README with one shape:**
  1. what the module does for the owner;
  2. how to connect it (or "nothing to connect");
  3. what it grants agents (its tools, read or write);
  4. what a new install sees (`New installs`).

## New core: protocol 2

The rebuilt core loads `core/modules/<m>/manifest.yaml` (`protocol: 2`, schema `core/sdk/src/manifest.ts`) beside the
legacy `module.yaml`; `bun core/scripts/port-module.ts <m>` writes one ([core/AGENTS.md](../core/AGENTS.md)).

- **The contract is versioned** ([R:design.module-api], ADR 0026). Every manifest starts `protocol: 2`, `version: <its own
  SemVer>`, `core: ^1.0.0` (caret ranges of the module API, `MODULE_API`); a module whose range misses the running API is
  refused with a line saying so. The published JSON Schema is `core/sdk/manifest.schema.json`. A module name is lowercase
  letters, digits and `-`; official names are reserved, and a local or third-party module using one refuses that name
  until it is renamed. A module's data lives in `mod_<name>` with each `-` written `_` (`mod_code_review`), with no
  `workspace_id` (ADR 0025).

- **Agent modules** (agents, skills, routines, prompts, labels, recipes): the same keys as today. Task tools, `notify`,
  memory, the advisor and fan-out are core tools every run has, so no agent is granted `paperclip_tasks` or
  `owner_channel` (the settings tools stay grants: `core?: [change_settings]`); a recipe lists the ones its run calls under
  `uses.core`, a run closes its own task with `task_close`, which every run is offered, so a recipe never lists it there (listing it lets the run close other tasks), and a prompt selects on `core.<tool>`. `requires` only orders loading: name no retired module there. A routine description's `{{date}}`, `{{timestamp}}` and `${settings.<key>}` are filled in when its run is filed.
- **Services** (a foreign runtime the module runs itself, open to every tier): `services.<name>` gives `image` pinned by
  digest, `port`, optional `command`, `env` (literals or `${settings.<key>}` of the module's own settings, never a
  secret), `volume: true` for its own data volume, and `limits: { memory, cpus, pids? }`. Outbound is open by design
  ([concepts.md](../docs/concepts.md)), so placement gives each placed service its own network with outbound instead of
  the legacy per-service `egress` switch (owner decision 6). The sandbox that remains is the verified one: the container
  sees no vault, credential or Docker socket; it runs under gVisor (runsc), which a third-party module's service requires,
  while a local one falls back to runc; and only the module's own worker reaches it, with
  `ctx.services.call("<name>", { method, path, headers, body })`.
