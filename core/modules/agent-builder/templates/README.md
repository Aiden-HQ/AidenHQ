# Agent templates

The Agent Architect starts from the closest template and adapts it. Each template is a build kit of the library hub
(`core/modules/library-hub/kits/<kind>/`): `build_kit` with that `kind` and the new teammate's `name` serves it as a complete
local module (`manifest.yaml` + `agents/<name>/AGENTS.md`, which goes to `modules/<name>/` in the instance repo), with its
designed grants and one routine with a done condition. The kit's module, agent and routine take the builder's name. Every
template agent is a teammate (a `teammate:` block with a kit face, on its entry); an agent the Architect adds only for other
agents to hand work to gets none and stays hidden staff.

| Kit (`kind`) | Does | Grants |
|---|---|---|
| `pr-review-chaser` | Drafts nudges for pull requests waiting on review | github? read, slack? write (drafts) |
| `digest-writer` | Scheduled digest of named sources, posted to its task | slack?, github? read, `warehouse_query`; reads its sources through an `event:` routine (fill `event.resource`), daily so the 72-hour log is never outrun |
| `triage-bot` | Sorts a feed into act, delegate or ignore and files tasks | slack? read; reads its feed through an `event:` routine (fill `event.resource`) |

Connections other than the core's are granted with a `?`, so the module loads whether or not that connection is installed.
The archetype kits (`agent`, `feature`, `connection`, `recipe`, `service`) are the other starting points.
