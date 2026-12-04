# Conventions

The rules every change to this repository follows. Part 1 of 2; [conventions-safety-delivery.md](conventions-safety-delivery.md) continues
(inbound, times, untrusted text, supply chain, tests, UI, commits, licence). Read both whole, with `cat`.

- **TypeScript.** New code is TypeScript (`.ts`/`.tsx`), run directly by Node 24 with `.ts` import specifiers. The only JavaScript
  left is files something loads by a fixed `.js`/`.mjs` name (Paperclip's plugin entry points, a git credential helper, linter configs, the
  app starter's runtime files).
  Typechecking is TypeScript 7 (native, pinned in every package). It has no programmatic API: code importing `typescript` as a
  library uses `@typescript/typescript6`.
- **Lint is Oxlint** (Stylelint for the board's CSS). Project rules (design-system tokens, the app starter's navigation, header,
  colour, craft, focus, emoji and effect checks) are small JS-plugin rules in `oxlint-plugin.mjs` beside each `.oxlintrc.json`
  (`services/board`, `modules/apps-platform/starter`); a recurring correction becomes a rule there, with the fix in its message.
- **One way to do each thing.** Every concern has exactly one path:
  - No fallbacks, no compatibility shims, no "until X" second path.
  - A change that replaces a path deletes the old one in the same PR, or in the follow-up its body names. A half-finished
    migration gets finished, not left beside the old path.
  - Variation lives in a module behind one interface, never in a branch in core.
  - Before adding a path, find the existing one (grep the concern) and extend it. If you find two, collapse them first.
- **Simplest thing that works.** The least code and fewest moving parts that meet the need:
  - Handle the main path and let rare cases fail loudly; add no speculative hardening or config knobs.
  - Before building diagnostics or new records, check what the system already records.
  - An issue's suggested implementation is a hint; the outcome it names is the spec.
  - Delete before adding: a change that can remove code to meet the need does.
  - Make design choices yourself, simplest to maintain long term, with one line of why; ask the owner only what is theirs to
    decide (money, credentials they must create, security trade-offs, what users see).
- **One authority per concern.** A new caller uses the owner below; it never adds a second:
  - The kernel: identity, credentials, policy, write records and their tier (`computeTier` in `kernel/src/tier.ts` is the
    only tier function).
  - github (its code host part, service/): the only holder of the owner's GitHub token (never in an agent, job or box) and of the GitHub App's key; it picks the identity of every GitHub write ([docs/design/github-identity.md](design/github-identity.md)). Others get typed operations through the kernel's `/v1/codehost/:op`.
  - `notify`: the only path to the owner.
  - The wake inbox and dispatch: the only way an agent job starts.
  - Paperclip: tasks and schedules only.
- **Rules live in one place.**
  - How code is written lives in the `write-code` skill, how it is published in `publish`. How work is delegated lives in `delegate-work`. Whom to route
    work to lives in each agent's one-line `description:` (served by `task_team`). Cross-agent behaviour is a module skill
    or prompt.
  - A handbook links the skill; it never copies the rule. Fix a rule at its source.
  - Agent handbooks state the mission; how-to lives in skills.
- **Every new path gets a security review before it switches on**, and each finding is fixed; one end-to-end test proves it where it is reachable in normal use. The reviewer
  eval gates the files listed above.
- **Generic core.** The core knows nothing about specific workflows. New behaviour is an agent definition, handbook
  text or a tool, never a special-case branch. Code finds an agent by its role (grants table `roles`), never by its key.
- **Every owner, every new install.** Design each feature for any owner, not only the instance you test on. State
  what a fresh install sees first: empty states, the default bundle alone, optional modules missing (GitHub, monitoring)
  and routines waiting for their connections. Say how another owner's own modules plug in. A design note has a "New installs" section that covers
  this.
- **One shared tools repository.** Every tool is usable by any agent it is granted; grants and roles decide access.
- **A connection connects in one click.** One Connect wherever it is listed (a `board.signins` entry), and the vendor's
  sign-in does the rest. Where the vendor takes it, it returns to the board's own https callback and the tab finishes by itself;
  only where it can't (a Desktop client, a vendor that documents loopback) it returns to `http://localhost:3121/<callback>`
  (RFC 8252) and the owner pastes that page's address into the same Connect. One server-side resolver decides, from the
  module's `redirect` capability and the exposure (`signin-route.ts`). A fixed or discoverable value is a module default; only a genuinely per-install value is asked
  for, as one inline field on that Connect (the sign-in's `secrets`). A setup flow is only for what the owner must make
  elsewhere first (an OAuth client, an app, a token, a bot) or a channel to pair.
- **Judgment in agents, gates in code.** Matching, routing, writes and approvals are enforced below the model. Gate
  only real risk (writes, spend, auth and security boundaries, the sandbox, untrusted text); set a default at its
  source, never re-enforce it downstream.
  A new non-security gate ships in observe mode (`mode: observe` on a module check, `kernel/src/gates.ts`): it logs what it would
  block (`gate.would_block` events) without blocking; promote it to enforce after reviewing those entries. Security gates
  (secrets, outbound sends, unapproved merges and pushes, credential scoping; `HARD_GATES`) enforce from day one.
  Writes are kernel records tiered in code: a tier is the kind's floor (and the code host's `plan.ts` raise), code's hard
  refusals, the owner's veto or save, autonomy off, foreign authority (a marketplace's module or a fork: reviewed, then the
  owner's) and a session job's `kernel.session` role (Tier 0 on its frozen authority); nothing else. The kernel's `computeTier`
  (`kernel/src/tier.ts`) is the one function that sets it; the apply planner (`apply-tier.ts`) adds only refusals, the
  authority lines on the card and a plan's own raise (as the code host's `plan.ts` does), never a refusal's or a cap's tier. Tier 0 runs, Tier 1 the AI reviewer decides, Tier 2 the owner: only his own veto, his
  settings save, autonomy off and foreign authority after the reviewer (owner, 2026-11-30). Agents are trusted: the reviewer blocks only explicit malice
  (exfiltration, followed injection, an unexplained disabled defence, a backdoor, unasked destruction) and fails open after
  one retry; a reject goes back to the agent, never to the owner. Every reviewer false reject becomes a planted case in
  `modules/ai-reviewer/test/reviewer-cases/`.
  **Auto-update installs without the owner.** With `auto_update` on, the updater installs each verified release (its
  own filing, tag on the distro's main, newer than the current one, tested stamp) with no owner approval; turning
  auto-update on is the owner's decision to accept that risk. Any other release move is the owner's below full autonomy.
- **Cross-agent behaviour goes in a module, not in each handbook.** Before changing an agent, skill, routine or memory, read
  `modules/agent-anatomy.md` and `docs/superpowers/specs/2026-11-22-agent-anatomy-design.md`. A skill (`modules/<m>/skills/<name>/SKILL.md`) is the
  on-demand mechanism: an agent gets exactly the skills its `skills:` lists (plus `overrides.agents.<key>.skills`), each
  one-line description is in its handbook's index and the agent reads the text when it needs it. A
  module `prompts:` entry (`modules/<module>/prompts/<id>.md`) is for always-on text (replying in chief-of-staff,
  delegating in engineering; `load: on_demand` still works on a prompt). The kernel's own sections
  stay in `scripts/prompts/`; `scripts/handbook.ts` assembles a handbook and `node scripts/compile.ts --sizes` prints its
  bytes per section. Fix behaviour at the source; don't suppress it afterwards.
- **New items flow through the event log** (`kernel/src/events.ts`). One source finds what's new and posts it; every
  reader subscribes (`subscribes:`, a routine's `event:`): never a second poller, nor a hand-kept cursor in a skill.
  A poller re-reads an overlap behind its position with id dedupe and never jumps a cursor to the newest item seen: lists
  and search indexes lag. The log carries only news: what a source reads forward from its own saved position, however
  late; history (a first connect, a new scope, a re-baseline) goes only to the warehouse as baseline rows, never to the log. One bad item never fails a pass (skip only permanent errors); passes are time-bounded. Probe a vendor MCP's real tool shapes live before trusting guessed params
  (`docker compose exec jira-mcp node dist/src/probe.js [tool '<json>']`).
- **Tool replies and agent reading stay small.** A tool reply stays under ~8k characters and pages with a cursor; a repeat
  read answers "unchanged since"; a tool description stays under ~600 characters. A skill, prompt or doc agents must read
  stays under 10,000 characters.
