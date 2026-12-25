# Module guidance: build plan

Spec: `docs/superpowers/specs/2026-12-25-module-guidance-design.md`. Read it first. Lanes run in parallel, each in its own worktree
and branch, and commit there. No lane pushes; the lead integrates, runs the full checks and one review, and opens the PRs.

## How to write (every lane)

Write each file from a blank page. The old text is where you look up facts, not a draft to shorten.

- A few carrots, as short points: how we like to work, what we want to happen, what done means. The agent makes the decisions.
- Say what we want, positively, in plain words.
- Keep only what a very smart newcomer couldn't know or find out: a command of ours, a marker or title that code or another agent
  looks up, a handoff between agents, our taste. Tools describe themselves.
- If a fact belongs to a tool, put it in the tool's description. If code can do it, name that in your report.
- A hard limit only where harm can't be undone and no code stops it. Say which in your report; expect none.
- A handbook is usually under 15 lines and a skill under 30. That is a feel, not a limit.
- No product repo paths, rule ids, organisation names, dates, ticket numbers or incident stories.
- Keep the frontmatter: `name`, a one-line `description` saying what and when, and `tools:` where it exists (only tools still named by
  the work). Keep any heading or HTML comment that code reads (`<!-- runs: … -->`); grep before renaming a heading.
- Routine and recipe `description:` text in a manifest is guidance too.
- Before dropping a line, ask "what would go wrong?". If the honest answer is a real, silent failure, keep the fact in few words.

The two samples in the spec (the Engineer handbook and `write-code`) set the voice.

## Retired skills

The spec's list. The lane that owns a manifest removes retired ids from its agents' `skills:` and adds the target where the agent
lacks it. The lane that owns the folder deletes it. Nobody else's file is edited: put cross-lane needs in your report.

## Lanes for PR 1 (guidance)

| Lane | Owns |
|---|---|
| core | `core/src`, `core/image`, `core/test`, `scripts`, `.github`, `core/modules/model-tools`, module TypeScript that names a retired skill or legacy marker, `core/modules/ship/src/work.ts` |
| repo | root `AGENTS.md` and `CLAUDE.md`, `core/AGENTS.md`, `CONTRIBUTING.md`, `docs/` except the spec and this plan |
| build | `tasks`, `engineering`, `platform`, `agent-builder`, `agent-anatomy.md`, `library-hub`, `memory`, `browser`, `github` prompts |
| apps | `apps-platform` (its starter and design-system too), `design`, `ci`, `ship`, `code-review`, `server-manager` |
| office | `chief-of-staff` except the `daily-brief` skill, `google`, `microsoft`, `aria`, `primer`, `calls`, `voice` |
| intake | `intake`, `meetings`, `open-loops`, `fleet-steward`, `maintainer`, `grading`, `approval-carry`, `monitoring`, and every module that is only a manifest |

A module lane owns its modules' `.md` files and `manifest.yaml`, not their code or tests.

**core lane:** (1) the loader skips a missing skill, keeps the module and reports it; (2) the runner's note names `AGENTS.override.md`,
else `AGENTS.md`, else `CLAUDE.md`; (3) `task_search` matches a marker with or without `source:`, and a migration gives tasks carrying the
renamed markers their current name; (4) `scripts/sync-shared.ts` loses the conventions copies and `scripts/lint` gains one check that
agent text under `core/modules` names no product repo path or rule id; (5) `core/src/board/apps-tools.ts` serves the surviving
files; (6) the advisor, web and fan-out facts move into their tools' descriptions and the prompts go; (7) Ship's fix brief says the
task ends with the push, or with why there was none; (8) tests that assert guidance wording go.

## PR 2 (brief) and PR 3 (security)

- **brief:** `fleet_status` or `fleet_costs` returns the counts, yesterday's spend, the seven-day average, the top agents and whether
  each figure is complete, on the owner's day boundaries. Then the short `daily-brief` skill. Flow test through the tool.
- **security:** the whole `core/modules/security` folder. The next-group read, `finding_verdict` with its pending follow-up, the
  subscriber filing it, App Auditor's removal, then the short guidance. Keep: stale evidence is refused; a deferred group comes back; a
  finding that becomes exploited later resurfaces; a target that left the scan is not resolved; private findings stay private.

## Checks

Tests run as `~/.local/bin/tmo 600 <cmd>`, only the files you touch. The lead runs `node scripts/ci-local.ts` on the integrated branch.

## Report

Under 250 words: files done, behaviours dropped on purpose (one line each), facts you kept that surprised you, what another lane must
do, and what you didn't verify.
