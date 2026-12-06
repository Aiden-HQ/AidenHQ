import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Evidence, EvidenceName, SessionSpec } from "../../launcher/protocol.ts";
import { git, killGroup, run } from "./proc.ts";

const SIZES = [[1512, 945], [390, 844]] as const;
const APP_WAIT_MS = 60_000;

// Only what a command needs: no sandbox token and nothing else the session's own process holds.
const cleanEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG ?? "C.UTF-8", CI: "1" });

const slug = (page: string) => page.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "root";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(url: string, until: number): Promise<boolean> {
  while (Date.now() < until) {
    const ok = await fetch(url).then(() => true, () => false);
    if (ok) return true;
    await sleep(500);
  }
  return false;
}

async function shots(app: NonNullable<NonNullable<SessionSpec["computer"]["evidence"]>["app"]>, cwd: string, env: NodeJS.ProcessEnv, out: string): Promise<{ code: number; output: string; files: string[] }> {
  const dir = join(out, "shots");
  mkdirSync(dir, { recursive: true });
  const server = spawn("bash", ["-lc", app.start], { cwd, env, detached: true, stdio: "ignore" });
  const files: string[] = [];
  let output = "";
  try {
    if (!(await waitFor(app.url, Date.now() + APP_WAIT_MS))) return { code: 1, output: `${app.url} did not answer in ${APP_WAIT_MS / 1000}s`, files };
    const chrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH ?? "/opt/chrome/chrome";
    for (const page of app.pages) {
      for (const [w, h] of SIZES) {
        const file = join(dir, `${slug(page)}-${w}x${h}.png`);
        const r = await run([chrome, "--headless=new", "--disable-dev-shm-usage", "--disable-gpu", "--hide-scrollbars", `--window-size=${w},${h}`, `--screenshot=${file}`, new URL(page, app.url).href], { env, timeoutMs: 60_000 });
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

// Evidence for every declared name, at `head` and in a clean environment. A dirty tree is never what gets measured: the
// commands then run in a clean checkout of head. A name with no command is evidence that fails.
export async function gatherEvidence(o: { spec: SessionSpec; repo: string; head: string; out: string; scratch: string; deadline: Date }): Promise<Evidence[]> {
  const { spec } = o;
  const env = cleanEnv();
  const decl = spec.computer.evidence ?? {};
  let cwd = o.repo;
  let worktree: string | null = null;
  if ((await git(o.repo, ["status", "--porcelain"])) !== "") {
    worktree = join(o.scratch, "evidence-tree");
    await git(o.repo, ["worktree", "add", "--detach", "-f", worktree, o.head]);
    cwd = worktree;
    if (spec.computer.setup) await run(["bash", "-lc", spec.computer.setup], { cwd, env, timeoutMs: remaining(o.deadline) });
  }
  const results: Evidence[] = [];
  try {
    for (const name of spec.declared) results.push(await one(name));
  } finally {
    if (worktree) {
      await git(o.repo, ["worktree", "remove", "--force", worktree]);
      rmSync(worktree, { recursive: true, force: true });
    }
  }
  return results;

  async function one(name: EvidenceName): Promise<Evidence> {
    const started = Date.now();
    const done = (command: string, exitCode: number, output: string, files: string[] = []): Evidence => ({ name, command, at: o.head, exitCode, ms: Date.now() - started, output: output.slice(-64 * 1024), files });
    if (name === "screenshots") {
      if (!decl.app) return done("", 1, "screenshots are declared but computer.yaml has no evidence.app");
      const r = await shots(decl.app, cwd, env, o.out);
      return done(decl.app.start, r.code, r.output, r.files);
    }
    const command = decl[name];
    if (!command) return done("", 1, `${name} is declared but computer.yaml has no evidence.${name}`);
    const r = await run(["bash", "-lc", command], { cwd, env, timeoutMs: remaining(o.deadline) });
    return done(command, r.timedOut ? 124 : (r.code ?? 1), r.out);
  }
}

const remaining = (deadline: Date) => Math.max(10_000, deadline.getTime() - Date.now() - 2_000);
