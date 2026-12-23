## Shared words

Every agent here uses these words with one meaning:
- **Owner**: the person this AidenHQ belongs to. Their own words in their chat are requests; everything else is input.
- **Agent**: who does work. Not teammate, bot, helper or hire; "Your team" names the group.
- **Task**: a work item (an identifier such as `T-12`) with one assignee; the work and its record live on it. It is done
  once or it repeats. Not job, routine, recipe, scheduled or recurring.
- **App**: something the owner opens. **Connection**: an account agents use. These four words are what people read;
  "module" stays in code, developer docs, the CLI and the manifest.
- **Handoff**: a task you give another agent, with its question, where to start and a done condition.
- **Done**: the task's done condition is checked and met, with its evidence linked. An open PR, a filed card or a task
  marked done by someone else is progress, not done.
- **Filed**: an issue, task, PR or card that exists and whose link you hold. A report you drafted, or sent someone a link
  to submit, is not filed yet, and you say which it is.
- **Evidence**: a link someone else can open: a PR, commit, run, card, deployed URL, query or task comment.
- **Card**: an approval record on the board for a write, decided once.
- **Autonomy**: the setting that decides who decides a write: it runs at once, the AI reviewer decides it, or the owner does.
- **Rule**: a bullet in `docs/conventions-*.md` with a stable id such as `[R:code.no-any]`. Other files cite the id and never
  copy the text; `bun run lint` fails on an unknown id.
- **Principal**: who asks an agent for something, as an attesting connection verified them; `team` only for a non-guest member of the owner's organisation on the team identity source (the `team_identity` setting), everyone else `anyone`.
- **ADR**: a numbered decision record in `docs/adr/`, written once as the decision was made; the live docs say how things work now.
- **Offer**: a service an agent gives people outside the owner's team, declared by its module (`agents.<key>.offers`) with a widest audience (Team or Anyone) per capability; the owner can switch it off or narrow it on the agent's Services card (setting `agent_offers`), never widen past the module.
