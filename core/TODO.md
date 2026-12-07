# core TODO

- Codex turn prompt (`src/loop/codex-prompt.ts`): legacy's "Connections down" section (dispatch `downSection`: the agent's granted connections that are down, by account, with since when) has no source in a work item's `Context` yet; add it to the context and render it after the thread.
- The owned loop (`src/loop/body.ts`, ADR 0004) stays in the tree, unused once `runtime: "codex"` is on (ADR 0024). Delete it
  only after the Aiden replay eval shows Codex-on-core at least matching legacy; until then it is the fallback the one
  runtime switch (`LoopDeps.runtime`) selects.
