# Conventions: design

How the product is designed. Part 2 of 3; `conventions-code.md` comes first (rule ids and how to cite
them), `conventions-safety-delivery.md` follows.

- **[R:design.one-way]** Every concern has exactly one path.
  - No fallbacks, compatibility shims or "until X" second paths.
  - A change that replaces a path moves its callers and deletes the old one in the same change (or the follow-up the body
    names). A half-finished migration gets finished, not left beside the old path.
  - Variation lives in a module behind one interface, never in a branch in core.
  - Before adding a path, grep the concern and extend the existing one. If there are two, collapse them first.
  - The one exception is the public module API: [R:design.module-api].
  - Example, a module's subscriber: the kernel keys every effect it returns `sub:<id>:<position>:<n>`, so a handler whose effects
    are a pure function of the event keeps no record table. A handler that also changes its own rows uses the SDK's `deliverOnce`,
    `deliverEach` or `deliverBatch`, never a hand-rolled read, replay and insert.
- **[R:design.module-api]** The public module API (the manifest schema, the SDK's `HostApi` and helpers, and the zod
  major the SDK re-exports) is SemVer, `MODULE_API` in `core/sdk/src/manifest.ts` and `core/sdk/package.json`.
  - Within a major, changes are additive: a new optional key, export or host function. A minor or patch bump never
    refuses a manifest or breaks module code that worked before.
  - A breaking change waits for the next major. The old form keeps working, marked deprecated, for one deprecation
    window (one major), and the major ships a codemod that rewrites modules to the new form (as `core/scripts/port-module.ts`).
  - Bumping zod's major, or any SDK dependency whose types modules see, is a breaking change.
  - Every manifest names its `version` and the `core` range it works with. A local module written before module API 1.0.0
    named them loads as `version: 1.0.0`, `core: ^2.0.0` (the current major's base).
    `core/sdk/manifest.schema.json` is regenerated with the schema (`bun core/scripts/manifest-schema.ts --write`). Product-only keys stay on `PRODUCT_ONLY`, outside the contract.
  - Enforced by: `core/sdk/test/manifest.test.ts`.
- **[R:design.simplest]** Build the least code and fewest moving parts that meet the need.
  - Handle the main path and let rare cases fail loudly; add no speculative hardening or config knobs.
  - Check what the system already records before building diagnostics or new records.
  - An issue's suggested implementation is a hint; the outcome it names is the spec.
  - Delete before adding: a change that can remove code to meet the need does.
  - Make design choices yourself, simplest to maintain long term, with one line of why; ask the owner only what is theirs
    (money, credentials they must create, security trade-offs, a change that reverses a decision they recorded).
- **[R:design.reuse-libraries]** Prefer a well-known, maintained library over writing and maintaining our own code for the
  same job.
  - This includes new code under `core/`, even where a plan says "no new dependency".
  - Keep [R:safety.supply-chain] for every dependency you add. Avoid obscure or unmaintained packages.
- **[R:design.one-authority]** A new caller uses the owner below and never adds a second:
  - The kernel: identity, credentials, policy, write records and their tier (`gateOf` in `core/src/settings/decide.ts` routes them).
  - The github module: the only holder of the owner's GitHub token and the GitHub App's key; it picks the identity of every
    GitHub write (`docs/design/github-identity.md`). Others use the kernel's `/v1/codehost/:op`.
  - `notify`: the only path to the owner.
  - The wake inbox and dispatch: the only way an agent job starts.
  - A repository a person or agent gives: the SDK's `repoName` / `numberedRef` / `RepoInput` / `repoNumberArgs` (`core/sdk/src/repo-ref.ts` over the import-free `repo-name.ts`; the board's web and the computer's `aidenhq` CLI run `repo-name.ts` itself, module pages use the copy in `page-kit.js`, all held to the same table by `repo-ref.test.ts`). Every input takes `owner/name` or any github.com address of it and stores `owner/name`; never a new regex. A setting that holds repositories declares `repo: true` beside its `pattern`, and the save path normalises a pasted address first.
- **[R:design.deep-modules]** SHOULD: a lot of behaviour sits behind a small interface (types, order, errors and config are
  all of it).
  - Deletion test: if deleting a module makes its complexity vanish, inline it; if it reappears in several callers, keep it.
  - A seam needs two adapters (production plus a fake the test really needs); an interface, port, factory or setting that
    nothing varies is deleted.
  - Checked by: code review.
- **[R:design.one-owner-state]** SHOULD: each fact is stored once and everything else derives from it. State kept in
  several places (a copy, a cache, a mirrored flag) is collapsed to one owner. Checked by: code review.
- **[R:design.locality]** SHOULD: what changes together lives together, and dependencies point toward code that changes less.
  Look for a hidden link (copies or conventions that must change in step with nothing in the code saying so), a needless
  link (code tied to something that changes for other reasons), surplus (a wrapper or setting that never changes alone) and a
  switch repeated across files (one table or union instead). Checked by: code review.
- **[R:design.rules-once]** A rule's text lives in the conventions; skills, handbooks and docs cite its id.
  - `write-code` and `publish` keep procedure only. How work is delegated lives in `delegate-work`. Whom to route work to
    lives in each agent's one-line `description:` (served by `team`).
  - Handbooks state the mission and link skills; how-to lives in skills. Fix a rule at its source.
- **[R:design.security-review-new-path]** Every new path gets a security review before it switches on, each finding is
  fixed, and one end-to-end test proves it where it is reachable in normal use. The reviewer eval gates `REVIEWER_CODE`.
- **[R:design.generic-core]** The core knows nothing about specific workflows. New behaviour is an agent definition, a
  tool or module code, never a special-case branch. Code finds an agent by its role (grants `roles`), never its key.
  - MUST: generic code (`core/src`, the SDK) has no branch, list or constant that names one agent, task, person or eval case,
    or a vendor outside that vendor's adapter or module; measure and fix generally.
    Checked by: code review.
- **[R:design.code-over-prompt]** Everything that can be deterministic code is code (owner, 2026-12-08).
  - Code owns routing, matching, dedupe, waits and wakes, retries, argument validation, limits, signatures and checks
    that a claimed action happened. A tool's shape, defaults and errors steer the model, not handbook sentences.
  - The model keeps only judgment: what to say, what matters, what to do next.
  - A misbehaving agent is fixed with a code check, a tool change or a test, never a new prompt rule. Touching a
    handbook deletes rules that code now enforces or that never worked.
  - Fixes are generic and at the root cause. No change keyed to specific eval case ids, phrasings, agents or dates; a
    check derived from real data is stated as a general rule and tested on examples it wasn't built from.
- **[R:design.every-owner]** Design each feature for any owner, not only the instance you test on. State what a fresh
  install sees first (empty states, the default bundle alone, optional modules missing, routines waiting for their
  connections) and how another owner's own modules plug in: a design note has a "New installs" section.
- **[R:design.shared-tools]** Every tool is usable by any agent it is granted; grants and roles decide access.
- **[R:design.one-click-connect]** A connection connects in one click: one Connect wherever it is listed (a
  `board.signins` entry) and the vendor's sign-in does the rest.
  - Where the vendor allows, it returns to the board's https callback and the tab finishes by itself; only where it
    can't (a Desktop client, a vendor that documents loopback) it returns to `http://localhost:3121/<callback>` (RFC 8252)
    and the owner pastes that page's address into the same Connect. One server-side resolver decides, from the module's
    `redirect` capability and the exposure (`signin-route.ts`).
  - A fixed or discoverable value is a module default; only a per-install value is asked for, as one inline field on that
    Connect (the sign-in's `secrets`). A setup flow is only for what the owner must make elsewhere first or a channel to pair.
- **[R:design.judgment-gates]** Judgment lives in agents, gates in code. Matching, routing, writes and approvals are
  enforced below the model; gate only real risk (writes, spend, auth and security boundaries, the sandbox, untrusted text)
  and set a default at its source, never re-enforce it downstream.
  - Writes are core records routed by `gateOf` (`core/src/settings/decide.ts`) from the write's access class (`write` or
    `destructive`) and the install's autonomy: a reversible write runs, a destructive one gets the AI reviewer or the owner
    ([R:core.destructive-only-review]). Agents are
    trusted: the reviewer blocks only explicit malice, fails open after one retry, and a reject goes back to the agent. A
    reviewer false reject becomes a planted case in `core/modules/ai-reviewer/cases/`.
  - With `auto_update` on, the updater installs each verified release without the owner: turning it on accepts that risk.
- **[R:design.cross-agent-in-module]** Cross-agent behaviour goes in a module, not in each handbook. Before changing an
  agent, skill, routine or memory, read `core/modules/agent-anatomy.md`. A skill (`core/modules/<m>/skills/<name>/SKILL.md`) is the
  on-demand mechanism (an agent gets the skills its `skills:` lists; each one-line description is in its handbook index); a
  module `prompts:` entry is for always-on text. Fix behaviour at the source.
- **[R:design.event-log]** New items flow through the event log (`core/src/events/`). One source finds what's new and
  posts it; every reader subscribes (`subscribes:`, a routine's `event:`): never a second poller or a hand-kept cursor.
  - A poller re-reads an overlap behind its position with id dedupe and never jumps to the newest item seen.
  - The log carries only news: what a source reads forward from its saved position. History (a first connect, a new scope)
    goes to the warehouse as baseline rows, never to the log.
  - One bad item never fails a pass (skip only permanent errors); passes are time-bounded. Probe a vendor MCP's real tool
    shapes live before trusting guessed params (`docker compose exec jira-mcp node dist/src/probe.js [tool '<json>']`).
- **[R:design.small-replies]** A tool reply stays under ~8k characters and pages with a cursor; a repeat read answers
  "unchanged since"; a tool description stays under ~600 characters; a skill, prompt or doc agents must read stays under
  10,000 characters.
