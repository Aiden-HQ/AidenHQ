# Agent templates

The Agent Architect starts from the closest template here and adapts it. Each is a local module (`module.yaml` +
`agents/<key>/AGENTS.md`, which goes to `modules/<name>/` in the instance repo) with its designed grants and one routine
with a done condition. Every template agent is a teammate (a `teammate:` block with a kit face, on its `module.yaml`
entry: [modules/teammates.md](../../teammates.md) "Teammates"); an agent the Architect adds only for other agents to hand work to
gets none and stays hidden staff.

| Template | Does | Grants |
|---|---|---|
| `pr-review-chaser` | Drafts nudges for pull requests waiting on review | github? read, slack? write (drafts) |
| `digest-writer` | Scheduled digest of named sources, posted to its task | slack?, github? read, `warehouse_query`; reads its sources through an `event:` routine (fill `event.resource`), daily so the 72-hour log is never outrun |
| `triage-bot` | Sorts a feed into act, delegate or ignore and files tasks | slack read, `task_create`, `task_delegate`; reads its feed through an `event:` routine (fill `event.resource`) |
| `app` | One app and the agent that owns it: the app's entry (its code in its own agents-org repository, from the app starter), an owning agent with a fast-lane `chat:` block and a daily routine; the App builder's "A new app" builds from it, and an app with no Ask, actions or jobs drops the agent | apps read, `warehouse_query`, `app_requests`, `task_delegate` |
