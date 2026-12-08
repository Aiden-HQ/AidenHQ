# core TODO

- Codex turn prompt (`src/loop/codex-prompt.ts`): legacy's "Connections down" section (dispatch `downSection`: the agent's granted connections that are down, by account, with since when) has no source in a work item's `Context` yet; add it to the context and render it after the thread.
- The owned loop (`src/loop/body.ts`, ADR 0004) stays in the tree: the kernel sets `runtime: "codex"` (ADR 0024), so it runs only where `runtimeFor` keeps an attempt on the loop: no launcher
  (the dev sandbox and scripted flows) or the Claude plan. Nothing calls it as a fallback from the Codex runtime. Delete it, with
  `LoopDeps.runtime`, once the Aiden replay eval shows Codex-on-core at least matching legacy.
