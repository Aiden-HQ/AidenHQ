// The loop arm's harness (eval only): no agent runs in the box. The kernel's loop drives the session's repo through the agent
// shell (`POST /runs/:id/shell`), then writes DONE; the runner then checkpoints and gathers the declared evidence as for any harness.
import { existsSync, readFileSync } from "node:fs";
import type { Harness } from "../../../image/runner/harness.ts";

export const DONE = "/tmp/aidenhq-loop-done";

const hold: Harness = {
  name: "codex",
  async run(_spec, o) {
    o.progress("harness ready");
    while (!existsSync(DONE)) {
      if (o.abort.aborted) return { exit: "failed", final: "stopped", session: null };
      if (Date.now() > o.deadline.getTime()) return { exit: "timeout", final: "", session: null };
      await Bun.sleep(250);
    }
    return { exit: "done", final: readFileSync(DONE, "utf8"), session: null };
  },
};
export default hold;
