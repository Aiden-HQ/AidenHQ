# Fleet Engineer Guidance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Engineers read a short, simple handbook that asks the advisor at fixed stages: plan before editing, simplify
the diff, design findings. The result is simpler merged code, with no gates.

**Architecture:** This is text only, in `core/modules/engineering/`: the Engineer handbook and the `write-code` and
`publish` skills, plus on-demand references for the procedures moved out of them. It makes no change to kernel, harness,
tools or lint. The tests that assert handbook or skill text are updated to the new words.

**Tech Stack:** Markdown skills; Bun tests (`bun test`), `bun run aidenhq:fast-check`, `node scripts/ci-local.ts`.

**Spec:** removed; `core/modules/agent-anatomy.md` says how agent guidance is written now.

## Global Constraints

- No kernel, harness, tool, memo or lint change (owner, 2026-12-13: guidance only, no gates).
- Advisor stays `amazon/ergo-1.0`, and `ADVISOR_CALLS` stays 5.
- The Engineer reads clearly fewer words before coding than today. Baseline: handbook 801, `write-code` 1,532,
  `publish` 1,457, `engineering-standards` SKILL 256. Target: those four together under 2,500 words. The references
  load on demand and are not counted.
- Every behaviour still wanted survives, either in the three files or in a reference they link at the moment it
  applies.
- Rules are stated once and positively ([R:design.rules-once]). Repository text never names AidenHQ, task numbers or
  local paths (the existing rule).
- Meet `engineering-standards`. Run every test command as `~/.local/bin/tmo 600 <cmd>`.

## Review Focus

1. **A procedure the fleet still needs is lost in the cut:** the wrong-target hold, the stop after a second rejection,
   duplicate-PR closing with live-state checks, handoff, the app repo rules, `task_close` on **Done**, refused
   credentials, expired approval cards, supply-chain, image-scan. Task 1 lists each behaviour and where it now lives.
2. **A link points to a reference that doesn't exist, or to a section that moved.** Task 3 checks every
   `references/...` path in the three files.
3. **A test or a generator copies or asserts the old text** (`scripts/sync-shared.ts`, module-load flows, the
   computer-image tests). Task 3 runs them.
4. **Product-only rules land in generic skills.** Product CI exceptions move to `aidenhq-product`, so other owners'
   repos don't read them.
5. **The advisor steps are vague about what to send.** Each step names its payload: brief, plan, `path:line` excerpts,
   rule ids, and the diff command.

---

### Task 1: Inventory, then rewrite the three files and move procedures to references

**Files:**
- Modify: `core/modules/engineering/agents/engineer/AGENTS.md`
- Modify: `core/modules/engineering/skills/write-code/SKILL.md`
- Modify: `core/modules/engineering/skills/publish/SKILL.md`
- Modify: `core/modules/engineering/skills/aidenhq-product/SKILL.md` (receives the product-only CI and image-scan lines)
- Modify: `core/modules/engineering/skills/write-code/references/apps.md` (receives "App repositories")
- Create: `core/modules/engineering/skills/publish/references/duplicates-and-merging.md` (duplicate-PR closing, manual
  merges)
- Create: `core/modules/engineering/skills/publish/references/reviews-and-rejections.md` (review-finding answers,
  AI-reviewer rejections, the wrong-target hold, the second-rejection stop)

- [ ] **Step 1: Write the inventory** into the PR body draft (`<scratchpad>/inventory.md`): one line per behaviour in
  today's three files: `behaviour → kept in <file>/<section> | moved to <reference> | deleted: <why>`. "Deleted" is
  allowed only for a rule stated elsewhere or enforced by a tool's own messages, and names where.
- [ ] **Step 2: Rewrite `write-code`.**
  - **Start:** refresh the branch, fast-forward, stop on failure; the large-change and app links stay.
  - **Build:** exactly the five steps in the spec's draft (the spec's quoted block), tightened, never expanded.
  - **Checks:** the pre-commit lint and typecheck line.
  - Everything else moves per the inventory. The description line keeps the skill's trigger.
- [ ] **Step 3: Rewrite `publish` as numbered steps:** self-review, title, body and Evidence, hold, what lands, reply.
  - The reply drops the "5 to 10 lines" Decisions quota and keeps "the decisions the next wake needs".
  - Add the design-findings step: when review findings point at the design, send the advisor the finding and the
    relevant patch and ask what design change resolves it.
  - Each moved procedure gets one line linking its reference at the moment it applies.
  - The Engineer handbook's closing on **Done**, refused credentials and expired approvals move here.
- [ ] **Step 4: Rewrite `AGENTS.md`:**
  - keep the mission, the skill triggers, and "the scope widens only on explicit approval from the brief's author or
    the owner";
  - cut the tool catalogue and the delegation mechanics;
  - keep the two-rejection stop as a link to the publish reference.
- [ ] **Step 5: Count the words.** Run `wc -w` on the four files from the Global Constraints. Expected: under 2,500 in
  total. Record before and after in the PR body.
- [ ] **Step 6: Commit** `refactor(engineering): short Engineer handbook with advisor plan and simplify steps`.

### Task 2: Make the tests and generators that read this text agree

**Files:**
- Test: `core/test/flows/official-modules-load.test.ts`, `core/test/flows/real-modules-load.test.ts`,
  `core/test/flows/owner-mcp.test.ts`, `core/modules/design/test/world.ts`; any `services/computer`, `scripts` or
  `core/test` test that `git grep` shows asserting a phrase from the old text.
- Modify, only if it copies skill text: `scripts/sync-shared.ts`, `core/src/board/apps-tools.ts`.

- [ ] **Step 1: Find every reader.** `git grep -n -F` each distinctive old phrase that Task 1 removed or moved (for
  example "Closing a duplicate PR", "Decisions", "A repair loop stops at two rejections") across `*.ts`, `*.mjs` and
  `*.json`. List the hits.
- [ ] **Step 2: Run the readers.** Run `~/.local/bin/tmo 600 bun test core/test/flows/official-modules-load.test.ts
  core/test/flows/real-modules-load.test.ts core/test/flows/owner-mcp.test.ts` and each other hit's test file. Expected
  before fixes: failures only where a test asserts moved text.
- [ ] **Step 3: Update the assertions** to the new text or the reference path. A test that only pinned removed prose is
  deleted with it. Re-run until it passes.
- [ ] **Step 4: Commit** `test(engineering): follow the shortened Engineer skills`.

### Task 3: Whole-branch checks, review, PR

- [ ] **Step 1: Check the links.** For every `references/...` in the three files, `test -f` the path. Expected: all
  exist.
- [ ] **Step 2:** Run `~/.local/bin/tmo 600 bun run aidenhq:fast-check` and `~/.local/bin/tmo 600 node
  scripts/ci-local.ts`. Expected: pass, including `rule-ids: … all citations resolve`.
- [ ] **Step 3:** Run the local Codex review: `codex exec review --base origin/main -m gpt-6.2-sol -c
  model_reasoning_effort=medium -o <scratchpad>/review.md < /dev/null`, in the background. Fix every important finding,
  with one re-run at low effort on the delta.
- [ ] **Step 4:** Push, then open a PR against `main` titled `refactor(engineering): short Engineer handbook with advisor
  plan and simplify steps`. The body carries the inventory, the word counts, the spec link (this branch also carries
  the design doc and this plan), and the attribution line. Mark it ready when it is final, then watch the mandatory
  review: one commit fixing every finding, then a final commit.
