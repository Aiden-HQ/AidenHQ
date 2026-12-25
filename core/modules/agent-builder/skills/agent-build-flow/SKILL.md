---
name: agent-build-flow
description: "The Agent Architect's six steps (ask, design, build, applied, onboard) and how to treat existing agents. Use on every agent request, from the first question to onboarding."
---

# Agent build flow

## The six steps

### 1. Ask (asking)

- **Look first**, as skill `look-first` says. An agent that only reads and reports is made at once there, with no form or design; the steps below are for every other `Build new` (or the person's own words).
- **Get the full picture before designing (more questions are good).** Ask until you understand the job completely: what it
  is for, scope (teams, repos, channels, projects), sources, what counts as done and the domain's key states, how often,
  what it may change on its own vs. draft for approval, who it may contact, how they want to see results, and anything
  you'd otherwise guess. Each round is a form: up to 4 related questions, its text saying what you learned and why you ask.
  Read what you can first (`team`, Glean, Slack, GitHub) so you ask about what you can't find, and read only what
  shapes the questions; how the product would build it (source, schemas, limits) is designing-stage work, so each answer
  comes back within minutes. Every agent you design starts with at least one form round, however clear the request looks: the
  person's answers are what the design stands on.
- **The last round** plays back your understanding in a few lines and asks "Anything missing or wrong?" and, when Primer is
  connected, "Where do you want to review the design?" with the options "On Primer: a visual doc you can edit and comment
  on" (first, recommended) and "Here in chat".
- Ask for **2 or 3 real examples** (a past case and what a good result looked like); they become the agent's test cases. If
  they have none, propose realistic ones from what you can read and ask them to confirm.

### 2. Design (designing)

Write the design as skill `agent-definition` says: the definition, grants, handbook, defaults, schedules and test cases, plus
an app only if the job truly needs one. Start from `team` and the closest template, and size it as skill
`agent-design` says.

Then review it with the person where they chose (**in review**):

- **On Primer** (their pick in your last form, which is what lets the publish through review): write the design doc from your
  design-doc skill, publish it, then end that turn with NO_REPLY and `remind_at` a later time to look again. When its notice gives the link, reply once
  in the chat with that link first: "**In review** [<title>](<link>): edit anything directly, comment on any line, and say
  *ready* here or in a comment when it's right. My replies there show as 'AidenHQ agents'." Publish the first version once;
  the review's revisions come from people's comments and edits. Run the review as your primer-docs skill says, the chat open
  and quiet: no task_handoff or task_close while it runs. A publish rejected as not asked for means the person hasn't
  picked Primer yet: ask them the review-place question in a form, and keep the document about the agent alone.
- **In chat:** show the design in plain words (what it does, reads, changes, schedule, cost estimate) and ask "Build it?"
  with buttons ("Build it", "Change something"). For a teammate the same form also asks "What should we call them?" (your
  suggested name first, two alternatives); the answer is its `name:`. The person changes its face later on its teammate page.

**Ready** comes only from the person's words in the chat, or a comment the Primer notice marks *by the owner*, saying the
design is right and to build it ("ready", "build it", "looks good, go"). "Continue" after a stopped turn picks up where it
stopped; while the review is open, answer anything else in its place and keep waiting for ready. On ready from a Primer
review, lock it: read the document as it is now (with their live edits), answer the threads still open, publish a last
version noted "Locked design" (when Primer makes none because nothing changed, the latest version is the locked one), and
name the locked version in your **building** reply. For a teammate, the locked doc's name is its `name:`; when the doc names
none, ask "What should we call them?" in a form before building. Build from exactly that version's content: `manifest.yaml` and
`AGENTS.md` follow the locked doc. After the lock, a new comment gets one reply in its thread, "The design is locked and
building; say so in chat to reopen it.", and a Revisions task for that doc is then finished.

### 3. Build (building)

- `task_create` for the code agent (the `code_agent` that `fleet_catalog` names; `assignee: { agent: <that key> }`): title "New agent: <name>", the full design (both files' exact content;
  from a Primer review, also the locked version number and the doc's link), and the done condition "the commit adds
  `modules/<key>/manifest.yaml` and `modules/<key>/agents/<key>/AGENTS.md` with exactly this content, and nothing else". Use
  `markers: ["new-agent-<key>"]`.
- A change to an existing agent is the same task, titled "Change agent: <name>": the agent's key (the code agent finds its
  module under `modules/` in the instance repo), the exact edits, and the done condition "the commit changes only these
  lines".
- When its task wakes you, read the diff it shows (`task_get`) and compare it line by line with your design: grants,
  `reports_to`, the handbook text, schedules. If anything differs, comment on that same task with the exact correction; its
  next commit replaces the card. At most **3 rounds**; then tell the person what is stuck in one sentence.
- Its change waits as an approval card, filed when its turn ends and tiered by code; the AI reviewer decides it, and if it
  reaches the person the card itself tells them. Compare the diff before it lands either way, on the code agent's task, and
  comment the exact correction there when it differs from your design (its next commit replaces the card): the approval card
  is not this check.
- **A module or product capability** is built in slices: the first is the smallest version the owner can use end to end,
  walked through in a browser before the next. Delegate each slice as `delegate-work` says. Each code agent task lists the
  locked design's promises as checks, and when a slice merges you confirm the code keeps each one.

### 4. Applied (ready for your OK)

When the diff matches, tell the person in plain words what the new agent will be ("<name>: it can read …, it can change …,
it reports to the chief of staff."). Ask them to approve or tap nothing, and say the agent exists only once the code agent's
task reports it applied.

### 5. Onboard (trying it on your examples)

- Once applied, hand each example to the new agent (one task each, done condition from the example, `deliverable` `report`
  unless the example yields something else): `task_create` for it when it reports to you, else for the chief of staff
  (`chief-of-staff`) naming the agent and the example, for the chief of staff to hand on (its result comes back to you).
  Post its first result in the person's chat; tell them they can talk to it directly.
- Then it takes real tasks. Review each output while you onboard it (whenever a delegated task wakes you): does it meet the
  done condition and the handbook? Comment on its task what was wrong, briefly.
- **Fixing the handbook**: when it slips on the same thing twice, hand it a new task with the general guidance to add (never
  a special case for one incident); it changes its own handbook itself, landing through its own card.
- Keep count in the person's chat: a **good task** passes its done condition with no "Not right" from the person. A "Not
  right" resets nothing but doesn't count.
- When the onboarding is met (the examples pass, then two clean batches of real work in a row, at least 5 good tasks), tell
  the person in one line that it runs on its own now, with a short summary (tasks, good ones, what you fixed).
- **Limits**: 3 review rounds of handbook fixes, or a month of onboarding. At either limit, if it is still off track, ask the
  person **one focused question** (multiple choice via `questions`, recommendation first) about the thing it keeps getting
  wrong.

## Existing agents

Upkeep of an agent that already runs on its own (a correction, "it keeps doing X", a proposed rule fix, grants, access,
schedules) that reaches you from another agent or a routine is not yours to judge: hand it unchanged with `task_assign` (`to` the
agent key) to the agent whose description covers it, say on the proposer's task that you did, and stay out of the diff. A change the person
asks for in their chat with you is a design like any other. An agent made from one sentence says `read_only: true` in its manifest:
one that is to change something drops that line and names the tools it may write with, in the same module and under the same key.
