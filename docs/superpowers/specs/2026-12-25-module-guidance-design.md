# Module guidance from a blank page

Status: approved by the owner (2026-12-25), in build.

## Why

Official modules carry 143 guidance files, about 550 KB. An Engineer can load 110 KB, 61 KB of it one repo's rules. The
modules are for every user, yet they name our repo's paths and one company's audit tool. Models are smart and getting
smarter: procedures and checklists turn into mandatory work and make results worse
([skill-induced failures](https://arxiv.org/abs/2608.11888), [AGENTS.md study](https://arxiv.org/abs/2602.11988),
[OpenAI](https://developers.openai.com/api/docs/guides/prompt-guidance-gpt-5p6),
[Anthropic](https://claude.dev/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models/)).

## Goal

Guidance is a few carrots: how we like to work and what we want to happen. The agent makes the decisions.

Owner decisions (2026-12-25):
- Rewrite every handbook, skill and prompt from a blank page, as short points. No before-and-after test runs.
- A hard limit stays only when absolutely necessary.
- One repo's knowledge lives in its `AGENTS.md`, which is canonical. `CLAUDE.md` is a pointer, read when there is no `AGENTS.md`.

Not goals: size limits or ratchets, new workflow gates, new agents, a changed module API major.

## Approaches

1. **Blank page (chosen).** Write what each agent needs now; the old text is a source of facts, not a draft.
2. Move and trim. Lower risk, but the procedures survive.
3. Blank page with paired test runs. Safer on weaker models; the owner chose speed.

## Where a fact lives

| True of | Home |
|---|---|
| the system | code: a tool's result, error or description |
| one repository | its `AGENTS.md` |
| one company or person | a local module, instance rules or a setting |
| a kind of work | one skill, in the module that owns the subject |
| one agent | its handbook: mission, what good looks like, done |

A line earns its place when a smart newcomer couldn't know it: our tools, our taste, what done means. A hard limit earns it
when the harm is irreversible and code can't stop it. This section goes into `core/modules/agent-anatomy.md`, the one home
agents and authors read, so new agents start lean.

## What it looks like

`engineering/agents/engineer/AGENTS.md`, whole:

> # Engineer
>
> You write and change code in the repositories a task names, and see it through to merged.
>
> - The repository's own `AGENTS.md` comes first.
> - The brief sets the scope. When the fix needs more, ask whoever wrote it.
> - `write-code` is how we like code. `publish` gets it reviewed and out.
> - Done is merged, or a clear word on what blocks it. While your own PR is open, wait on it.

`tasks/skills/write-code/SKILL.md`, the one coding skill for every agent that writes code (it absorbs `engineering-standards`):

> - **Simplest thing that works.** Delete before you add. Easy to maintain beats clever.
> - **Reuse first:** what the repo has, then a popular library, then your own code.
> - **One way to do each thing.** A new way replaces the old one in the same change.
> - **Generic.** Fix the cause for the whole class; variation sits in a module behind one interface.
> - **Small interfaces** with a lot behind them. Check data where it enters, then trust the types.
> - **The main path works well;** rare cases fail loudly.
> - **Fast by doing less:** fewer calls, less data, events instead of polls.
> - **Test what a user sees,** end to end, with few tests.
> - **Comments** say only the why the code can't.
> - **Ask your advisor** for the simplest design before a change of any size, and what to delete after it.

`publish` keeps the commands an agent can't guess. The local review stays in code: `aidenhq publish` refuses a head that
`self-review` hasn't recorded, so the skill only names the command. `self-review` runs the native reviewer on a branch's first
two heads (one for a Ship fix that merged the base in), then records later heads and leaves them to the PR's own review. It
records without a review where none gates the change or code review isn't installed.

## Changes

**Everywhere.** Rewrite all handbooks, skills, references and prompts. Tool lists go (tools describe themselves). Repeated
security text goes where the kernel already gives every run the untrusted-text rule. The shared prompts how-we-work and
progress become one. One hard limit stays, the Red Teamer's: its writes touch only test
records it made, because `app_api` can't tell a test record from a real one. The rest of its rules become its mission's scope. A lint over `core/modules` agent text fails on a
product repo path or a rule id. `task_search` reads a marker with or without its `source:` prefix, as filing already does, and
the few renamed markers get their new name added once; the fallback prose goes. Stored filing keys stay as they are.

**Deleted skills.** Today an agent that lists a skill no module has takes its whole module down, so a deleted official skill
would break a user's local module. The loader skips a missing skill and reports it; the local-module checker still names it, so an
author catches a typo when they next change the module.

**Prompts every run reads.** The advisor, web and fan-out prompts become their tools' descriptions.

**engineering.** Delete `aidenhq-product`, its sync entries and `build-app`. `fleet-change` becomes one short skill for landing
a local module with `aidenhq apply`; who decides grants and schedules is unchanged.

**The product repo.** `AGENTS.md` becomes canonical, cut to what a newcomer couldn't know; `CLAUDE.md` is `@AGENTS.md`. The
runner's note names `AGENTS.md` (`AGENTS.override.md` first, as now), else `CLAUDE.md`. The conventions keep their ids and checks.

**apps-platform.** The starter's `AGENTS.md` holds an app repo's own rules. The `design-system` skill, which every
app-writing agent holds, gets one short reference with the platform contract older apps need (signed identity, safe retries of
writes, migrations that can roll back). The Board's build guide reads skills by file and heading, so its source list moves in
the same PR. Manifest facts move to the app kit. Watching shared sources moves to the Fleet Steward through `fleet_status`.

**chief-of-staff.** Aiden's and the Researcher's handbooks become mission and ways of working. One line replaces six on acting
for the owner. A read returns the daily brief's counts and spend comparison; the agent writes the brief.

**security.** App Auditor goes: connection, settings, code, table and the Slack-command tasks. Our instance never connected it (no
audits, no findings), so nothing moves. Two tools replace the triage bookkeeping: one read returns the next group with its evidence
and an evidence version; one write, extending `finding_verdict`, records the verdict with a pending follow-up, which the
subscriber files under its own key and retries. The skill keeps the judgment: is it reachable, is it worth fixing, whose call.

**Retired skills** (left goes into right): `tasks.engineering-standards` and `tasks.supply-chain` into `tasks.write-code`;
`engineering.build-app` into `apps-platform.design-system`; `agent-builder.agent-definition` into `agent-design`;
`chief-of-staff.research-tools` into `research-tasks`; `fleet-steward.handbook-prune` into `knowledge-lint`;
`maintainer.report-product-bug` into the `github` module's product-bugs prompt; `engineering.aidenhq-product` is deleted. Every
agent stays.

## Delivery

1. **Guidance PR:** every rewrite, the product repo's `AGENTS.md`, the runner note, the lint, the marker aliases and the skill
   merges. Ship's fix brief says the task ends with the push. The security triage and daily-brief text waits for its code. Lanes by module group run in parallel; one person's
   read at the end keeps one voice.
2. **Brief PR:** the brief's numbers in code, with its short skill.
3. **Security PR:** the triage tools with the module's short guidance, and App Auditor's removal.

Each PR body lists, per module, the behaviours it drops on purpose. Existing flow tests and CI run as usual. Tests that
assert guidance wording are deleted.

**Risk.** Without paired runs, a quality drop on the default open model shows up only in use. Each module's rewrite is its own
commit, so one can be reverted alone. A miss is fixed in code or a tool first.

## Left to the builder

Exact wording, tool names, and which facts from the old text a newcomer couldn't know.
