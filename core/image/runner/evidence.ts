import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CodeSessionSpec, Evidence, EvidenceName } from "../../launcher/protocol.ts";
import { git, killGroup, run } from "./proc.ts";

const SIZES = [[1512, 945], [390, 844]] as const;

// Only what a command needs: no sandbox token and nothing else the session's own process holds.
// The uid's passwd identity (libnss-wrapper) stays, so tools such as initdb resolve the user as they did in setup.
const IDENTITY = ["LD_PRELOAD", "NSS_WRAPPER_PASSWD", "NSS_WRAPPER_GROUP"] as const;
const cleanEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG ?? "C.UTF-8", CI: "1" };
  for (const k of IDENTITY) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
};

const slug = (page: string) => page.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "root";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const answers = (url: string, ms: number) => fetch(url, { signal: AbortSignal.timeout(Math.max(1, ms)) }).then(() => true, () => false);

async function waitFor(url: string, until: number): Promise<boolean> {
  while (Date.now() < until) {
    if (await answers(url, Math.min(5_000, until - Date.now()))) return true;
    await sleep(500);
  }
  return false;
}

type App = NonNullable<NonNullable<CodeSessionSpec["computer"]["evidence"]>["app"]>;

async function shots(app: App, { cwd, env, out, deadline }: { cwd: string; env: NodeJS.ProcessEnv; out: string; deadline: Date }): Promise<{ code: number; output: string; files: string[] }> {
  const dir = join(out, "shots");
  mkdirSync(dir, { recursive: true });
  // Bound to the server this check starts: a server already answering at the URL (a stale preview) fails the check, so
  // the screenshots can only come from app.start, even one that daemonizes and returns.
  if (await answers(app.url, 2_000)) return { code: 1, output: `${app.url} already answered before app.start ran: the screenshots would not be bound to the head`, files: [] };
  const server = spawn("bash", ["-lc", app.start], { cwd, env, detached: true, stdio: "ignore" });
  const files: string[] = [];
  let output = "";
  try {
    if (!(await waitFor(app.url, Math.min(Date.now() + 60_000, deadline.getTime())))) return { code: 1, output: `${app.url} did not answer in time`, files };
    const chrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/opt/chrome/chrome";
    for (const page of app.pages) {
      for (const [w, h] of SIZES) {
        if (Date.now() >= deadline.getTime()) return { code: 1, output: `${output}the deadline passed before ${page} ${w}x${h}`, files };
        const file = join(dir, `${slug(page)}-${w}x${h}.png`);
        const r = await run([chrome, "--headless=new", "--disable-dev-shm-usage", "--disable-gpu", "--hide-scrollbars", `--window-size=${w},${h}`, `--screenshot=${file}`, new URL(page, app.url).href], { env, timeoutMs: Math.min(60_000, left(deadline)) });
        if (r.code !== 0) return { code: 1, output: `${output}${page} ${w}x${h}: chrome exited ${r.code}: ${r.out.slice(-300)}`, files };
        files.push(file.slice(out.length + 1));
        output += `${page} ${w}x${h} ok\n`;
      }
    }
    return { code: 0, output, files };
  } finally {
    killGroup(server.pid, "SIGKILL");
  }
}

const left = (deadline: Date) => Math.max(1000, deadline.getTime() - Date.now() - 2_000);

// A tree is bound to `head` when HEAD is it and nothing is modified or untracked.
const bound = async (cwd: string, head: string) => (await git(cwd, ["rev-parse", "HEAD"])) === head && (await git(cwd, ["status", "--porcelain"])) === "";

// Evidence for every declared name, each measured on a tree bound to `head` and in a clean environment. A check runs in the repo
// when the repo is clean at head, else in a fresh checkout of head (with setup run there). It must leave that tree as it found it:
// a check that changes HEAD or the files, or whose tree cannot be bound, fails. A name with no command fails too.
export async function gatherEvidence(o: { spec: CodeSessionSpec; repo: string; head: string; out: string; scratch: string; deadline: Date }): Promise<Evidence[]> {
  const { spec } = o;
  const env = cleanEnv();
  const decl = spec.computer.evidence ?? {};
  const results: Evidence[] = [];
  for (const name of spec.declared) results.push(await one(name));
  return results;

  async function one(name: EvidenceName): Promise<Evidence> {
    const started = Date.now();
    const done = (command: string, exitCode: number, output: string, files: string[] = []): Evidence => ({ name, command, at: o.head, exitCode, ms: Date.now() - started, output: output.slice(-64 * 1024), files });
    const command = name === "screenshots" ? decl.app?.start : decl[name];
    if (!command) return done("", 1, `${name} is declared but computer.yaml has no command for it`);
    let cwd = o.repo;
    let tree: string | null = null;
    try {
      if (!(await bound(o.repo, o.head))) {
        tree = join(o.scratch, `evidence-${name}`);
        rmSync(tree, { recursive: true, force: true });
        await git(o.repo, ["worktree", "add", "--detach", "-f", tree, o.head]);
        cwd = tree;
        if (spec.computer.setup) {
          const s = await run(["bash", "-lc", spec.computer.setup], { cwd, env, timeoutMs: left(o.deadline) });
          if (s.code !== 0) return done(command, s.timedOut ? 124 : (s.code ?? 1), `setup in a clean checkout of ${o.head} failed: ${s.out.slice(-2000)}`);
          if (!(await bound(cwd, o.head))) return done(command, 1, `setup changed the clean checkout: the check is not bound to ${o.head}`);
        }
      }
      let r: { code: number; output: string; files: string[] };
      if (name === "screenshots" && decl.app) r = await shots(decl.app, { cwd, env, out: o.out, deadline: o.deadline });
      else {
        const ran = await run(["bash", "-lc", command], { cwd, env, timeoutMs: left(o.deadline) });
        r = { code: ran.timedOut ? 124 : (ran.code ?? 1), output: ran.out, files: [] };
      }
      if (!(await bound(cwd, o.head))) return done(command, 1, `${r.output}\nthe check left the tree changed or HEAD moved: its result is not bound to ${o.head}`, r.files);
      return done(command, r.code, r.output, r.files);
    } catch (e) {
      return done(command, 1, `could not bind the check to ${o.head}: ${e instanceof Error ? e.message : e}`);
    } finally {
      if (tree) {
        await run(["git", "worktree", "remove", "--force", tree], { cwd: o.repo });
        rmSync(tree, { recursive: true, force: true });
      }
    }
  }
}
