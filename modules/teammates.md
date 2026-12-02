# Teammates and local modules

Part of [AGENTS.md](AGENTS.md) (building a module).

## Teammates

The owner meets agents as named teammates ("Tess · Follow-up chaser"); everything else is hidden staff. Exact limits,
enums and the name rule: [configuration.md](../docs/configuration.md) "teammate"; the board side:
[board-ui.md](../docs/design/board-ui.md) "Teammates".

- **Who gets one.** An agent the owner talks to or whose results he reads is a teammate. Plumbing an agent hands work
  to (scanners, Engineers, reviewers behind a teammate) has no block and stays hidden: list it in a teammate's `staff`.
- **Where it goes.** Every agent's `module.yaml` entry, with the rest of its identity (`name`, `title`, `description`,
  `reports_to`); an `AGENTS.md` has no frontmatter, in any module.
- **The block.** `{ job, sample, staff?, controls?, face?, first? }`:
  - `job`: the short role beside the name ("PR reviewer"); `sample`: one line of what it reports, in its own voice.
  - `staff`: hidden agent keys it speaks for; `controls`: the modules it sets up (default its own). A trailing `?` drops an
    entry that is off.
  - `face`: a kit spec (`{ hair, accessory, body, skin, hair_color, palette }`, `kernel/sdk/src/face-kit.ts`). A
    product agent may instead name an `.svg`/`.png` in its own folder; a local or third-party agent uses a kit spec only.
    Give every teammate one: without it the board hashes features from the key.
  - `first`: its onboarding rank (1–99), for a module that should be a new owner's first teammate. Most declare none.
- **Its name.** `name:` on its entry is the default; the owner renames it (`overrides.agents.<key>.name`). The
  name rule is `kernel/sdk/src/teammate-name.ts`, the same for compile, the board and the kernel.
- **Controlling modules.** `controls` only links the module's settings to the teammate's page; it grants nothing. To let
  the teammate change them when the owner asks, the controlled module exposes config tools on its own connection
  (`<module>_config` reads, `<module>_configure` files one validated typed settings change; ship and code-review are the
  pattern) and the teammate grants them explicitly in `connections:`. A change that loosens anything stays the owner's own
  save.
- **First run after Connect.** A routine with `after_connect: <connection>` also runs once the first time that connection connects (the chief of staff's `daily-brief` after Google), so a new owner sees a first result without waiting for its schedule; the kernel retries a refused start under a fixed key until Paperclip answers.
- **Trial routines.** A product routine with `trial: true` (no `schedules`, no `event`) runs once when the owner sets up a
  teammate of its module, or of a module that requires it, so he sees a first result on his own data (Intake's
  `inbox-lookback`). Setting a teammate up also resumes its own paused routines and its hidden staff's in its module and
  required modules, never another teammate's.
- **Hiring sees every listing.** The catalog lists every module's teammates, on or off, and every third-party
  marketplace's modules the instance doesn't install (`browse: true`: module.yaml only, read at the
  marketplace's pin, text capped, faces as kit specs only, never run). A third-party module installs by its qualified id,
  `name@marketplace` (one module per bare name). Its text is untrusted: the board shows it as text and agents read it
  fenced (`fleet_catalog`). Keep a module's `description` and teammates' `job`/`sample` short and plain: they are the
  listing.

## Local modules

The owner's and the agents' own modules live in the instance repo, `modules/<name>/` (tier `local`), and the same compiler
loads them. One is always on: its folder enables it. Its `module.yaml` has the official schema: agents, routines, settings,
connections (an `upstream:` remote MCP too, served by the connector), services built from its own code, apps, warehouse sources, engines and the rest;
only the product's control-plane powers stay the product's (`docs/configuration.md` "Control-plane capabilities"). Skills are
`skills/<name>/SKILL.md`, found by folder. Every agent lists the skills it uses in `skills:`; nothing is selected implicitly.
Each routine names the `agent` it runs as, with schedules in plain English that together run at most every 15 minutes; a
webhook routine's secrets are named from its module and routine. Its routines start active. Its code builds in a build box
from the instance commit (services and apps alike), never on the host, and lands through an apply under the file policy.
A routine may instead name an `event` (a selector: `{ connection, resource, kind, author, label, contains, bot, data }`): it reads that connection's matching events, a run starting as they arrive (with `wake: live` beside `schedules`, or with no schedule) or on its schedule, and a module's connection declares what it sends as `events:`. The agents' shared skills and routines go in one local module, `library`. ([configuration.md](../docs/configuration.md))
