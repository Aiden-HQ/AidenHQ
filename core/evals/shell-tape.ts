import type { TapeCall } from "./cases.ts";
import { toolMap } from "./tool-map.ts";

// The agent's shell in a replay (`--runtime codex`), ported from the agent-shell spike's replay shell (feat/agent-shell,
// core/evals/shell-tape.ts). Nothing the legacy run recorded runs again: a command is answered with what the legacy run's shell
// printed for the same command (white space aside), once per recording. A command the tape lacks may still run in the box when
// it only reads the agent's own skill files or is plumbing (`date`, `echo`, `cd`): what the tool map already serves without a
// recording. Anything else is `not_recorded`, a tape miss like any unrecorded read.

type ShellAnswer = { how: "local"; local: true } | { how: "served" | "missed"; exit: number; output: string };
const same = (cmd: string) => cmd.replace(/\s+/g, " ").trim();
const cmdOf = (args: unknown) => (typeof args === "object" && args !== null && "cmd" in args ? String(args.cmd) : "");
/** A recorded result as Codex's exec tool gave it (a header, then `Output:`): the command's own output and exit code, for the
 * new Codex to wrap in its own header. A recording without the header is all output. */
export function recordedRun(result: string, error?: string): { exit: number; output: string } {
  if (error !== undefined) return { exit: 1, output: error };
  const at = result.startsWith("Output:\n") ? 0 : result.indexOf("\nOutput:\n") + 1;
  if (at <= 0 && !result.startsWith("Output:\n")) return { exit: 0, output: result };
  const code = /Process exited with code (-?\d+)/.exec(result.slice(0, at));
  return { exit: code ? Number(code[1]) : 0, output: result.slice(at + "Output:\n".length) };
}
export const NOT_RECORDED = "not_recorded: the replay has no recording of this command (a limit of the replay, not of the agent)\n";

/** One case's shell: `tape` is read at each command, so a world serving case after case swaps it under the same shell. */
export function tapeShell(o: { tape(): readonly TapeCall[]; miss(cmd: string): Promise<void> | void }) {
  let used = new Set<number>();
  let tape: readonly TapeCall[] = [];
  return {
    async exec(cmd: string): Promise<ShellAnswer> {
      // A new tape is a new case: its recordings are all unused.
      if (o.tape() !== tape) [tape, used] = [o.tape(), new Set()];
      const at = tape.findIndex((c, i) => c.tool === "shell" && !used.has(i) && same(cmdOf(c.args)) === same(cmd));
      const hit = tape[at];
      if (hit) {
        used.add(at);
        return { how: "served", ...recordedRun(hit.result ?? "", hit.error) };
      }
      const m = toolMap("shell", { cmd });
      if (m.kind === "none" || (m.kind === "core" && m.tool === "skill_read")) {
        return { how: "local", local: true };
      }
      await o.miss(cmd);
      return { how: "missed", exit: 1, output: NOT_RECORDED };
    },
  };
}
