import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import type { SkillIndex } from "../src/loop/index.ts";
import type { TapeCall } from "./cases.ts";
import { commands } from "./tool-map.ts";

// The agent's shell in a replay (`--runtime codex`), ported from the agent-shell spike's replay shell (feat/agent-shell,
// core/evals/shell-tape.ts). Nothing runs: a command is answered with what the legacy run's shell printed for the same command
// (white space aside), once per recording. A read of the agent's own skill files (`cat`, `sed -n 'a,bp'`, `head -n`) is
// answered from the skill index, as the box lays the skills out. Anything else is `not_recorded`, a tape miss like any
// unrecorded read.

type ShellAnswer = { how: "served" | "skill" | "missed"; exit: number; output: string };
/** A command with white space outside quotes collapsed: what is inside quotes is an argument, kept as written. */
export function same(cmd: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] ?? "";
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < cmd.length) out += c + (cmd[++i] ?? "");
      else out += c;
      if (c === quote) quote = "";
    } else if (/\s/.test(c)) {
      if (!out.endsWith(" ")) out += " ";
    } else {
      if (c === "'" || c === '"') quote = c;
      else if (c === "\\" && i + 1 < cmd.length) {
        out += c + (cmd[++i] ?? "");
        continue;
      }
      out += c;
    }
  }
  return out.trim();
}
const cmdOf = (args: unknown) => (typeof args === "object" && args !== null && "cmd" in args ? String(args.cmd) : "");
export const NOT_RECORDED = "not_recorded: the replay has no recording of this command (a limit of the replay, not of the agent)\n";

/** A recorded result as Codex's exec tool gave it (a header, then `Output:`): the command's own output and exit code, for the
 * new Codex to wrap in its own header. A recording without the header is all output. */
export function recordedRun(result: string, error?: string): { exit: number; output: string } {
  if (error !== undefined) return { exit: 1, output: error };
  const at = result.startsWith("Output:\n") ? 0 : result.indexOf("\nOutput:\n") + 1;
  if (at <= 0 && !result.startsWith("Output:\n")) return { exit: 0, output: result };
  const code = /Process exited with code (-?\d+)/.exec(result.slice(0, at));
  return { exit: code ? Number(code[1]) : 0, output: result.slice(at + "Output:\n".length) };
}

const SKILL_FILE = /\/skills\/([^/]+)\/(.+)$/;
/** One read of skill files, as one simple command: `cat f…`, `sed -n 'a,bp' f` or `head -n N f` (redirects aside). Only the
 * agent's own skills, as its box holds them: a path through a link is not one. */
function skillRead(cmd: string, skills: SkillIndex): string | undefined {
  const all = commands(cmd);
  const [head = "", ...rest] = all.length === 1 ? (all[0] ?? []) : [];
  let lines: [number, number] = [1, Number.POSITIVE_INFINITY];
  let files = rest;
  const range = /^(\d+),(\d+)p$/.exec(rest[1] ?? "");
  if (head === "sed" && rest[0] === "-n" && range) [lines, files] = [[Number(range[1]), Number(range[2])], rest.slice(2)];
  else if (head === "head" && rest[0] === "-n" && /^\d+$/.test(rest[1] ?? "")) [lines, files] = [[1, Number(rest[1])], rest.slice(2)];
  else if (head !== "cat") return undefined;
  if (!files.length || (head !== "cat" && files.length > 1) || files.some((f) => f.startsWith("-"))) return undefined;
  const texts = files.map((f) => {
    const m = SKILL_FILE.exec(normalize(f));
    const skill = m?.[1] ? skills.get(m[1]) : undefined;
    if (!skill || !m?.[2]) return undefined;
    const root = realpathSync(dirname(skill.file));
    const file = normalize(join(root, m[2]));
    return existsSync(file) && realpathSync(file) === file && file.startsWith(`${root}/`) && statSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
  });
  if (texts.some((t) => t === undefined)) return undefined;
  const text = texts.join("");
  if (head === "cat") return text;
  const picked = text.replace(/\n$/, "").split("\n").slice(lines[0] - 1, lines[1]);
  return picked.length ? `${picked.join("\n")}\n` : "";
}

/** One world's shell: `tape` is read at each command, so a world serving case after case swaps it under the same shell. */
export function tapeShell(o: { tape(): readonly TapeCall[]; skills(): SkillIndex; miss(cmd: string): Promise<void> | void }) {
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
      const own = skillRead(cmd, o.skills());
      if (own !== undefined) return { how: "skill", exit: 0, output: own };
      await o.miss(cmd);
      return { how: "missed", exit: 1, output: NOT_RECORDED };
    },
  };
}
