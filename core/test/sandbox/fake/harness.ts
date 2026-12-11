// The fake Harness the runner tests use in place of a model: it runs the script at the end of the prompt. A resumed session ignores
// the script and dumps what it was restored to.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, fstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { loadSession, saveSession, type Harness } from "../../../image/runner/harness.ts";

const Step = z.discriminatedUnion("do", [
  z.object({ do: z.literal("commit"), file: z.string(), content: z.string(), message: z.string().default("fake") }),
  z.object({ do: z.literal("write"), file: z.string(), content: z.string() }),
  z.object({ do: z.literal("stage"), file: z.string(), content: z.string() }),
  z.object({ do: z.literal("delete"), file: z.string() }),
  z.object({ do: z.literal("state"), content: z.string() }),
  // Writes `ready` to the out folder once a checkpoint holds everything the session did so far (its repo changes: put the harness's own `state` before them).
  z.object({ do: z.literal("ready") }),
  z.object({ do: z.literal("lock") }),
  z.object({ do: z.literal("sleep"), ms: z.number() }),
  z.object({ do: z.literal("say"), text: z.string() }),
  // Never returns and ignores every signal it is sent (a hung harness).
  z.object({ do: z.literal("hang") }),
  // A latch: writes `at-<name>` to the out folder, then waits until the test writes `go-<name>` there.
  z.object({ do: z.literal("wait"), name: z.string() }),
  // A relaunch of this session waits at this latch (in its own generation's out folder) before it resumes.
  z.object({ do: z.literal("holdResume"), name: z.string() }),
  // Holds this much memory (an OOM, once the box's limit is lowered below it).
  z.object({ do: z.literal("alloc"), mb: z.number() }),
  // One streamed model call through the kernel's forwarder, retried until it completes (as the harnesses retry, S5).
  z.object({ do: z.literal("model"), model: z.string(), once: z.boolean().optional() }),
  // TCP connects to each host:port, written to `connect.json` as host:port -> connected.
  z.object({ do: z.literal("connect"), targets: z.array(z.string()) }),
  // A push to the repo's origin, its exit code written to `push.json`.
  z.object({ do: z.literal("push") }),
  // A timed shell command the run's result carries, as the Codex harness reports one.
  z.object({ do: z.literal("timings"), cmd: z.string().default("git status"), ms: z.number().default(1200) }),
]);

const OUT = process.env.AIDENHQ_OUT ?? "/aidenhq-out";
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });

// Writes `at-<name>` and waits for the test's `go-<name>`; false when the box is stopped first.
async function latch(name: string, abort: AbortSignal): Promise<boolean> {
  writeFileSync(join(OUT, `at-${name}`), "1");
  while (!existsSync(join(OUT, `go-${name}`))) {
    if (abort.aborted) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

// Whether a saved checkpoint holds the repo as it is now: its head and dirty hash are the ones the runner computes
// (core/image/runner/checkpoint.ts) from the same trees.
function checkpointHolds(repo: string): boolean {
  const g = (args: string[], env: Record<string, string> = {}) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } }).stdout.trim();
  const tmp = join(OUT, ".ready.index");
  const real = g(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (existsSync(real)) {
    const fd = openSync(real, "r");
    try {
      const st = fstatSync(fd);
      writeFileSync(tmp, readFileSync(fd));
      utimesSync(tmp, st.atime, st.mtime);
    } finally {
      closeSync(fd);
    }
  } else rmSync(tmp, { force: true });
  g(["add", "-A"], { GIT_INDEX_FILE: tmp });
  const worktree = g(["write-tree"], { GIT_INDEX_FILE: tmp });
  const index = g(["write-tree"]) || worktree;
  const head = g(["rev-parse", "HEAD"]);
  const dirtyHash = createHash("sha1").update(`${index}:${worktree}`).digest("hex");
  const dir = join(OUT, "checkpoint");
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((n) => {
    try {
      const m = JSON.parse(readFileSync(join(dir, n, "manifest.json"), "utf8"));
      return /^\d+$/.test(n) && m.head === head && m.dirtyHash === dirtyHash;
    } catch {
      return false;
    }
  });
}

const reach = (target: string) =>
  new Promise<boolean>((resolve) => {
    const [host, port] = target.split(":");
    const c = connect({ host, port: Number(port), timeout: 3000 });
    c.on("connect", () => (c.destroy(), resolve(true)));
    c.on("timeout", () => (c.destroy(), resolve(false)));
    c.on("error", () => resolve(false));
  });

// Each try is logged to `model.jsonl`; the call's last event is the session's final text.
async function model(kernelUrl: string, token: string, name: string, deadline: Date): Promise<string> {
  for (let n = 1; ; n++) {
    try {
      const r = await fetch(`${kernelUrl}/api/v1/responses`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ model: name, input: "go", stream: true }) });
      const text = await r.text();
      appendFileSync(join(OUT, "model.jsonl"), `${JSON.stringify({ n, status: r.status, completed: text.includes("response.completed") })}\n`);
      if (r.ok && text.includes("response.completed")) return `model ok after ${n}`;
    } catch (e) {
      appendFileSync(join(OUT, "model.jsonl"), `${JSON.stringify({ n, error: String(e) })}\n`);
    }
    if (Date.now() >= deadline.getTime()) return "model never answered";
    await new Promise((r) => setTimeout(r, 500));
  }
}

const harness: Harness = {
  name: "codex",
  async run(spec, o) {
    // An agent run: what the turn was given, and a thread kept in its home as Codex keeps one.
    if (spec.mode === "agent") {
      const skills = existsSync(join(o.stateDir, "skills")) ? readdirSync(join(o.stateDir, "skills")) : [];
      writeFileSync(join(OUT, "agent.json"), JSON.stringify({ resume: o.resume, prompt: o.prompt, home: o.stateDir, workdir: o.workdir, handbook: readFileSync(join(o.stateDir, "AGENTS.md"), "utf8"), skills }));
      const thread = o.resume ?? `thread-${Date.now()}`;
      if (!o.resume) saveSession(o.stateDir, thread);
      return { exit: "done", final: "agent said", session: thread };
    }
    if (o.resume) {
      if (existsSync(join(o.stateDir, "hold-resume")) && !(await latch(readFileSync(join(o.stateDir, "hold-resume"), "utf8"), o.abort))) return { exit: "failed", final: "", session: o.resume };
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
    const commands: { cmd: string; at: string; ms: number; exit: number | null }[] = [];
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
      } else if (s.do === "ready") {
        while (!checkpointHolds(o.workdir)) {
          if (o.abort.aborted) return { exit: "failed", final, session };
          await new Promise((r) => setTimeout(r, 50));
        }
        writeFileSync(join(OUT, "ready"), "1");
      }
      else if (s.do === "say") final = s.text;
      else if (s.do === "timings") commands.push({ cmd: s.cmd, at: new Date().toISOString(), ms: s.ms, exit: 0 });
      else if (s.do === "hang") await new Promise(() => undefined);
      else if (s.do === "wait") {
        // Stopped while waiting, it ends as a harness the runner killed does.
        if (!(await latch(s.name, o.abort))) return { exit: "failed", final, session };
      } else if (s.do === "holdResume") writeFileSync(join(o.stateDir, "hold-resume"), s.name);
      else if (s.do === "alloc") {
        const held: Buffer[] = [];
        for (let i = 0; i < s.mb; i++) held.push(Buffer.alloc(1 << 20, 1));
        writeFileSync(join(OUT, "allocated"), String(held.length));
      } else if (s.do === "model") final = await model(spec.kernelUrl, o.token, s.model, s.once ? new Date(Date.now() + 1) : o.deadline);
      else if (s.do === "connect") {
        const found = Object.fromEntries(await Promise.all(s.targets.map(async (t) => [t, await reach(t)] as const)));
        writeFileSync(join(OUT, "connect.json"), JSON.stringify(found));
      } else if (s.do === "push") writeFileSync(join(OUT, "push.json"), JSON.stringify({ remotes: git(o.workdir, "remote", "-v").stdout.trim(), code: git(o.workdir, "push", "origin", "HEAD:refs/heads/escape").status }));
      else {
        // Stopped while sleeping, it ends as a harness the runner killed does (as it does at a latch).
        const woke = await new Promise<"slept" | "aborted">((r) => {
          if (o.abort.aborted) return r("aborted");
          const t = setTimeout(() => r("slept"), Math.min(s.ms, Math.max(0, o.deadline.getTime() - Date.now())));
          o.abort.addEventListener("abort", () => (clearTimeout(t), r("aborted")), { once: true });
        });
        if (woke === "aborted") return { exit: "failed", final, session };
        if (Date.now() >= o.deadline.getTime()) return { exit: "timeout", final, session };
      }
    }
    return { exit: "done", final, session, ...(commands.length ? { commands } : {}) };
  },
};
export default harness;
