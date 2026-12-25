// The fake Harness the runner tests use in place of a model: an agent run's turn, which plays the script at the end of its prompt.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { saveSession, type Harness } from "../../../image/runner/harness.ts";

const Step = z.discriminatedUnion("do", [
  z.object({ do: z.literal("sleep"), ms: z.number() }),
  z.object({ do: z.literal("say"), text: z.string() }),
  // A latch: writes `at-<name>` to the out folder, then waits until the test writes `go-<name>` there.
  z.object({ do: z.literal("wait"), name: z.string() }),
  // A shell command in the workspace (as a harness's Bash runs one), its exit code and output written to `sh.jsonl`.
  z.object({ do: z.literal("sh"), cmd: z.string() }),
  // One streamed model call through the kernel's forwarder, retried until it completes (as the harnesses retry, S5).
  z.object({ do: z.literal("model"), model: z.string(), once: z.boolean().optional() }),
  // TCP connects to each host:port, written to `connect.json` as host:port -> connected.
  z.object({ do: z.literal("connect"), targets: z.array(z.string()) }),
  // A push to the origin of the checkout at `dir` (the workspace when unset), its remotes and exit code written to `push.json`.
  z.object({ do: z.literal("push"), dir: z.string().optional() }),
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
  // What the turn was given, and a thread kept in its home as Codex keeps one.
  async run(spec, o) {
    const skills = existsSync(join(o.stateDir, "skills")) ? readdirSync(join(o.stateDir, "skills")) : [];
    writeFileSync(join(OUT, "agent.json"), JSON.stringify({ resume: o.resume, prompt: o.prompt, home: o.stateDir, workdir: o.workdir, handbook: readFileSync(join(o.stateDir, "AGENTS.md"), "utf8"), skills }));
    const thread = o.resume ?? `thread-${Date.now()}`;
    if (!o.resume) saveSession(o.stateDir, thread);
    // A turn whose prompt carries a script plays it, a relaunch's resumed turn again from the start.
    return o.prompt.includes("SCRIPT:") ? play(spec.kernelUrl, o, thread) : { exit: "done", final: "agent said", session: thread };
  },
};
export default harness;

async function play(kernelUrl: string, o: Parameters<Harness["run"]>[1], session: string): ReturnType<Harness["run"]> {
  const steps = z.array(Step).parse(JSON.parse(o.prompt.slice(o.prompt.lastIndexOf("SCRIPT:") + "SCRIPT:".length)));
  let final = "";
  const commands: { cmd: string; at: string; ms: number; exit: number | null }[] = [];
  for (const s of steps) {
    if (s.do === "say") final = s.text;
    else if (s.do === "sh") {
      const r = spawnSync("bash", ["-lc", s.cmd], { cwd: o.workdir, encoding: "utf8" });
      appendFileSync(join(OUT, "sh.jsonl"), `${JSON.stringify({ cmd: s.cmd, code: r.status, out: r.stderr + r.stdout })}\n`);
    } else if (s.do === "timings") commands.push({ cmd: s.cmd, at: new Date().toISOString(), ms: s.ms, exit: 0 });
    else if (s.do === "wait") {
      // Stopped while waiting, it ends as a harness the runner killed does.
      if (!(await latch(s.name, o.abort))) return { exit: "failed", final, session };
    } else if (s.do === "model") final = await model(kernelUrl, o.token, s.model, s.once ? new Date(Date.now() + 1) : o.deadline);
    else if (s.do === "connect") {
      const found = Object.fromEntries(await Promise.all(s.targets.map(async (t) => [t, await reach(t)] as const)));
      writeFileSync(join(OUT, "connect.json"), JSON.stringify(found));
    } else if (s.do === "push") {
      const dir = join(o.workdir, s.dir ?? "");
      writeFileSync(join(OUT, "push.json"), JSON.stringify({ remotes: git(dir, "remote", "-v").stdout.trim(), code: git(dir, "push", "origin", "HEAD:refs/heads/escape").status }));
    }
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
}
