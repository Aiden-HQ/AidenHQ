import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import type { SkillIndex } from "../src/loop/index.ts";
import type { ShellPort } from "../src/sandbox/index.ts";
import type { TapeCall } from "./cases.ts";

// The agent shell in a replay (`--shell`): nothing runs. A command is answered with what the legacy run's shell printed for the
// same command (whitespace aside), once per recording; `cat` of the agent's own files under /aidenhq-in (a skill's file, its
// memory) reads them as the box would lay them out. Anything else is `not_recorded`, a tape miss like any unrecorded read.

const IN = "/aidenhq-in/";
const same = (cmd: string) => cmd.replace(/\s+/g, " ").trim();
const cmdOf = (args: unknown) => (typeof args === "object" && args !== null && "cmd" in args ? String(args.cmd) : "");

export function tapeShell(o: { tape(): readonly TapeCall[]; skills(): SkillIndex; memory(): Promise<string>; miss(cmd: string): Promise<void> }): ShellPort {
  const used = new Set<number>();
  // `cat <one path under /aidenhq-in>`: the box's own read-only files.
  const own = async (cmd: string): Promise<string | undefined> => {
    const m = /^cat\s+(\S+)$/.exec(same(cmd));
    const path = m?.[1] ? normalize(m[1]) : undefined;
    if (!path?.startsWith(IN)) return undefined;
    const rel = path.slice(IN.length);
    if (rel === "memory.md") return `${await o.memory()}\n`;
    const s = /^skills\/([^/]+)\/(.+)$/.exec(rel);
    const skill = s?.[1] ? o.skills().get(s[1]) : undefined;
    if (!skill || !s?.[2]) return undefined;
    const root = dirname(skill.file);
    const file = normalize(join(root, s[2]));
    return file.startsWith(`${root}/`) && existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
  };
  return {
    boot: () => undefined,
    end: async () => undefined,
    async exec(_a, cmd) {
      const mine = await own(cmd);
      if (mine !== undefined) return { exitCode: 0, timedOut: false, output: mine, cut: false };
      const tape = o.tape();
      const at = tape.findIndex((c, i) => c.tool === "shell" && !used.has(i) && same(cmdOf(c.args)) === same(cmd));
      if (at < 0) {
        await o.miss(cmd);
        return { exitCode: 1, timedOut: false, output: "not_recorded: the replay has no recording of this command (a limit of the replay, not of the agent)", cut: false };
      }
      used.add(at);
      const hit = tape[at];
      return { exitCode: hit?.error ? 1 : 0, timedOut: false, output: hit?.error ?? hit?.result ?? "", cut: false };
    },
  };
}
