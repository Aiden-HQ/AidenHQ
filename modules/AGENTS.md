# Building a module

The framework every official module follows, so all of them install, connect, look and behave alike. It is a short list on
purpose: each line links the rule's home, and [conventions-design.md](../docs/conventions-design.md) and [conventions-safety-delivery.md](../docs/conventions-safety-delivery.md) still apply in full.

## The owner's experience

- **Working from day one, nothing empty.** A module's routines run as it declares; one that needs a connection declares
  `needs:` and waits until it is connected. Unconnected, it is an empty state that says how to connect, never an error or a
  failing check ([featureful-start.md](../docs/design/featureful-start.md), conventions-design.md "Every owner, every new install").
- **Fewest steps to connected.** One Connect (a `board.signins` entry), module defaults for every fixed or discoverable
  value, and one inline field only for a genuinely per-install value (conventions-design.md "A connection connects in one click").
  A company's own address is that field (the sign-in's `secrets`), never a setting: mark it `setup.address: true` and give a
  `setup.suggest` (`https://{company}.vendor.example/mcp`) when it follows the company's name (docs/configuration.md `secrets`).
- **A setup flow only when the owner must act elsewhere.** Use a `board.setup_flows` entry for something the owner makes
  first (an OAuth client, an app, a token, a bot), a channel to pair, or a mode to pick (`choose`, a setting with
  `values`) ([guided-setup.md](../docs/design/guided-setup.md), [configuration.md](../docs/configuration.md)).
- **Every mode, every surface.** A mode changes the Connect, status, setup help and secrets alike, with one test per mode
  from a fresh install to connected (conventions-safety-delivery.md "Modules with modes").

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

- **A module's user-facing features are configured from its own page (under Team); the module-settings screen is for advanced settings only.**
  Declare the page in `module.yaml` and ship it as a module view; the how-to is in
  [board-ui.md](../docs/design/board-ui.md) "Modules". One editor per setting: moving a feature setting to its page removes
  it from the generic screens in the same change (conventions-design.md "One way to do each thing"). Lay it out as "Settings pages" below says.
- **Saves are validated against the module's declared settings on every path.** An owner's Fleet save goes through the
  board's `/api/pages/<id>/save`, limited to the page's declared settings, as the owner's own change; an agent's change goes
  through the kernel's tiered settings-change path (`/v1/settings/agent`, [settings-changes.md](../docs/design/settings-changes.md)).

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
- **Grants decide access.** Any agent a tool is granted may use it ([conventions-design.md](../docs/conventions-design.md) "One shared tools
  repository").

### Tools

A tool's description and replies land in the agent's context, every turn. Keep them small:

- **Replies stay under about 8,000 characters** and page with a cursor: end a cut list with "more: call with cursor X".
  The engine cuts a long output itself (Codex keeps about 3k tokens and drops the middle without saying so), so a tool
  pages its own replies.
- **A repeat read answers what changed**: "unchanged since <time>", or only the items after a cursor. The kernel SDK's
  `repeat.ts` (#2075) does this for the tasks tools.
- **Descriptions stay short**, under about 600 characters: what the tool does and when to call it. Detail goes in the
  reply or a skill. `node scripts/tool-budget.ts` lists every description over that.
- **An agent is granted the tools its job uses**, named in its `connections:`.
- **A tool that sends into a chat** (a message, reply or draft, in any channel) joins the `tools_any` list of the tasks
  module's `chat-writing` prompt, so every agent holding it writes for a phone. Its connector renders that markdown
  natively for its channel (Slack's `toSlackMrkdwn`, telegram-live's `format.ts`).

## Code

- **TypeScript, one way, one owner.** These are conventions-design.md's "TypeScript", "One way to do each thing" and "One authority per
  concern". Behaviour that varies lives in the module, never as a kernel branch.
- **Find new items through the event log.** A module that reacts to new items (issues, messages, mail, files) subscribes to
  the source's events (`subscribes:` for a service, `event:` for a routine) and never polls the vendor or keeps a "since"
  cursor itself. A view the warehouse already keeps current (`source_new`, its cursor in `src_meta.cursor` written only by
  apps-mcp) is not a poller: its readers stay until the source module posts those items as events, then migrate
  producer-first (the source posts them, then the reader switches and the view read goes). A source with no events yet gets
  them in its own module first (conventions-design.md "New items flow through the event log").
- **Agent behaviour is a module skill or prompt.** A handbook states the mission and links the skill (conventions-design.md "Rules live
  in one place").
- **Cards state facts.** A write's card (and any record a reviewer reads) says who asked, the exact ask fenced, and what
  will happen. It never addresses the reviewer ("block only malice", "the owner trusts this"): the reviewer reads such a
  line as injection, and its policy (`modules/ai-reviewer/service/security/policy/`) already holds the rules. Compile fails
  a card template that does; a planner's code-written card is held to the same rule by its tests
  (`kernel/test/summon.test.ts`).
- **Gates.** A new non-security gate ships in observe mode. A module never touches the host firewall
  ([minimal-core-install.md](../docs/design/minimal-core-install.md)).
- **Times:** a module's services, connections and tool schemas keep and exchange UTC instants and take local time only where
  the input says so (conventions-safety-delivery.md "Times are UTC instants").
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
