// The fake Harness the runner tests use in place of a model: it runs the script at the end of the prompt. A resumed session ignores
// the script and dumps what it was restored to.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { loadSession, saveSession, type Harness } from "../../../image/runner/harness.ts";

const Step = z.discriminatedUnion("do", [
  z.object({ do: z.literal("commit"), file: z.string(), content: z.string(), message: z.string().default("fake") }),
  z.object({ do: z.literal("write"), file: z.string(), content: z.string() }),
  z.object({ do: z.literal("stage"), file: z.string(), content: z.string() }),
  z.object({ do: z.literal("delete"), file: z.string() }),
  z.object({ do: z.literal("state"), content: z.string() }),
  z.object({ do: z.literal("ready") }),
  z.object({ do: z.literal("lock") }),
  z.object({ do: z.literal("sleep"), ms: z.number() }),
  z.object({ do: z.literal("say"), text: z.string() }),
  // Never returns and ignores every signal it is sent (a hung harness).
  z.object({ do: z.literal("hang") }),
]);

const OUT = process.env.AIDENHQ_OUT ?? "/aidenhq-out";
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });

const harness: Harness = {
  name: "codex",
  async run(_spec, o) {
    if (o.resume) {
      const status = git(o.workdir, "status", "--porcelain").stdout;
      const log = git(o.workdir, "log", "--format=%H").stdout;
      let state = "";
      try {
        state = readFileSync(join(o.stateDir, "note.txt"), "utf8");
      } catch {
        state = "(none)";
      }
      writeFileSync(join(OUT, "resumed.json"), JSON.stringify({ status, log, state, resume: o.resume, session: loadSession(o.stateDir), prompt: o.prompt }));
      // A continued session's new instruction may carry a script of its own (a follow-up commit).
      if (!o.prompt.includes("SCRIPT:")) return { exit: "done", final: "resumed", session: o.resume };
    }
    const session = o.resume ?? `fake-${Date.now()}`;
    if (!o.resume) saveSession(o.stateDir, session);
    const steps = z.array(Step).parse(JSON.parse(o.prompt.slice(o.prompt.lastIndexOf("SCRIPT:") + "SCRIPT:".length)));
    let final = "";
    for (const s of steps) {
      if (s.do === "commit") {
        writeFileSync(join(o.workdir, s.file), s.content);
        git(o.workdir, "add", "-A");
        const r = git(o.workdir, "commit", "-q", "-m", s.message);
        appendFileSync(join(OUT, "commits.jsonl"), `${JSON.stringify({ file: s.file, code: r.status, out: r.stderr + r.stdout })}\n`);
      } else if (s.do === "write") writeFileSync(join(o.workdir, s.file), s.content);
      else if (s.do === "stage") {
        writeFileSync(join(o.workdir, s.file), s.content);
        git(o.workdir, "add", s.file);
      } else if (s.do === "delete") rmSync(join(o.workdir, s.file));
      else if (s.do === "state") writeFileSync(join(o.stateDir, "note.txt"), s.content);
      else if (s.do === "lock") {
        // Checkpoints can no longer be written: the final one fails.
        mkdirSync(join(OUT, "checkpoint"), { recursive: true });
        chmodSync(join(OUT, "checkpoint"), 0o555);
      } else if (s.do === "ready") writeFileSync(join(OUT, "ready"), "1");
      else if (s.do === "say") final = s.text;
      else if (s.do === "hang") await new Promise(() => undefined);
      else {
        await new Promise((r) => setTimeout(r, Math.min(s.ms, Math.max(0, o.deadline.getTime() - Date.now()))));
        if (Date.now() >= o.deadline.getTime()) return { exit: "timeout", final, session };
      }
    }
    return { exit: "done", final, session };
  },
};
export default harness;
