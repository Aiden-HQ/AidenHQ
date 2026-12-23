// The processes behind a browser service (this module's bridge, and the calls module's): the screen (Xvnc on a unix socket, openbox),
// one headed Chromium with its kept profile and CDP on loopback, and the driver (agent-browser) that acts on the page. Nothing here
// turns the sandbox off or hides automation.
import { type Subprocess, spawn } from "bun";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { z } from "zod";

export const SCREEN_SOCKET = "/tmp/vnc.sock";
export const PROFILE = "/data/profile";
export const CDP = "http://127.0.0.1:9222";
const DRIVER_HOME = "/tmp/driver";

export type Profile = "new" | "ok" | "damaged" | "held";
export type Status = "starting" | "up" | "down";
const Targets = z.array(z.object({ id: z.string(), url: z.string(), title: z.string(), type: z.string(), webSocketDebuggerUrl: z.string().optional() }));
const Version = z.object({ webSocketDebuggerUrl: z.string() });
const Driven = z.object({ success: z.boolean(), data: z.record(z.string(), z.unknown()).nullish(), error: z.string().nullish() });
export type Page = { id: string; url: string; title: string };

const major = (v: string) => v.trim().split(".").map(Number);
const newer = (a: string, b: string) => {
  const [x, y] = [major(a), major(b)];
  const i = x.findIndex((n, i) => n !== (y[i] ?? 0));
  return i >= 0 && x[i]! > (y[i] ?? 0);
};

/** Whether this Chromium can safely open the kept profile: one written by a newer version, or an unreadable one, is left alone. */
function profileState(version: string): Profile {
  if (!existsSync(PROFILE) || !readdirSync(PROFILE).length) return "new";
  const read = (f: string) => (existsSync(`${PROFILE}/${f}`) ? readFileSync(`${PROFILE}/${f}`, "utf8") : null);
  const last = read("Last Version");
  if (last && newer(last, version)) return "held";
  try {
    for (const f of ["Local State", "Default/Preferences"]) {
      const text = read(f);
      if (text !== null) JSON.parse(text);
    }
  } catch {
    return "damaged";
  }
  return "ok";
}

/** A browser using the profile, whoever started it. */
const profileInUse = () =>
  readdirSync("/proc").some((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(`--user-data-dir=${PROFILE}`);
    } catch {
      return false; // it exited while being read
    }
  });

const run = (cmd: string[], env: Record<string, string> = {}) => spawn(cmd, { stdout: "inherit", stderr: "inherit", env: { ...process.env, ...env } });

/** The X server and window manager, up for the container's whole life: if either ends, so does the container. */
export async function startScreen(): Promise<void> {
  for (const f of ["/tmp/.X1-lock", "/tmp/.X11-unix/X1", SCREEN_SOCKET]) rmSync(f, { force: true });
  const fatal = (name: string, p: Subprocess) => void p.exited.then((code) => {
    console.error(`${name} ended (${code})`);
    process.exit(1);
  });
  fatal("Xvnc", run(["Xvnc", ":1", "-geometry", "1280x800", "-depth", "24", "-SecurityTypes", "None", "-rfbport", "-1",
    "-rfbunixpath", SCREEN_SOCKET, "-AlwaysShared", "-AcceptSetDesktopSize=0"]));
  for (let i = 0; !existsSync(SCREEN_SOCKET); i++) {
    if (i > 100) throw new Error("the screen did not start");
    await Bun.sleep(100);
  }
  fatal("openbox", run(["openbox"]));
}

/** The pages open in the browser, the one in front first. Answers even while a page dialog blocks the driver. */
export async function pages(): Promise<Page[]> {
  return (await targets()).map(({ id, url, title }) => ({ id, url, title }));
}

async function targets() {
  const r = await fetch(`${CDP}/json/list`, { signal: AbortSignal.timeout(3_000) });
  return Targets.parse(await r.json()).filter((p) => p.type === "page");
}

/** Gives up on whatever the page in front is still loading: until then the driver cannot attach to its tab. */
export async function stopLoading(): Promise<void> {
  const url = (await targets().catch(() => []))[0]?.webSocketDebuggerUrl;
  if (!url) return;
  const ws = new WebSocket(url);
  await Promise.race([
    new Promise<void>((done) => {
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Page.stopLoading" }));
      ws.onmessage = ws.onerror = () => done();
    }),
    Bun.sleep(3_000),
  ]);
  ws.close();
}

/** `flags` and `env` are the service's own, on top of the shared ones. */
export function chromium(onExit: () => void, { flags = [], env = {} }: { flags?: string[]; env?: Record<string, string> } = {}) {
  let proc: Subprocess | null = null;
  let status: Status = "down";
  let profile: Profile = "new";
  let stopping = false;
  let cdp = true;

  const version = async () => (await new Response(spawn(["chromium", "--version"]).stdout).text()).match(/\d+(\.\d+)+/)![0];

  /** Asks the browser to quit so it writes its cookies out, and ends it if it does not. */
  async function close(p: Subprocess): Promise<void> {
    // With no CDP, SIGINT is the clean quit: on SIGTERM Chromium drops the cookies of its last 30 s.
    if (!cdp) p.kill("SIGINT");
    else try {
      const { webSocketDebuggerUrl } = Version.parse(await (await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(3_000) })).json());
      const ws = new WebSocket(webSocketDebuggerUrl);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    } catch (e) {
      console.error("the browser did not take the request to quit", e);
      p.kill("SIGTERM");
    }
    if (await Promise.race([p.exited.then(() => false), Bun.sleep(8_000).then(() => true)])) p.kill("SIGKILL");
    await p.exited;
  }

  return {
    status: () => status,
    profile: () => profile,
    /** `byHand`: opens this address with no CDP, for a person alone to use (a sign-in). */
    async start(byHand?: string): Promise<void> {
      profile = profileState(await version());
      if (profile === "held" || profile === "damaged" || proc) return;
      // A lock left by a container that is gone names a host that no longer exists.
      if (!profileInUse()) for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) rmSync(`${PROFILE}/${f}`, { force: true });
      mkdirSync("/data/home", { recursive: true });
      status = "starting";
      stopping = false;
      cdp = byHand === undefined;
      const p = run(["chromium", `--user-data-dir=${PROFILE}`, ...(cdp ? ["--remote-debugging-port=9222"] : []), "--no-first-run", "--no-default-browser-check",
        "--password-store=basic", "--start-maximized", "--hide-crash-restore-bubble", "--use-gl=angle", "--use-angle=gl", "--ignore-gpu-blocklist", ...flags, byHand ?? "about:blank"], env);
      proc = p;
      void p.exited.then(() => {
        if (proc !== p) return;
        proc = null;
        status = "down";
        if (!stopping) onExit();
      });
      if (!cdp) status = "up";
      for (let i = 0; i < 300 && proc === p && status === "starting"; i++) {
        if ((await pages().catch(() => [])).length) status = "up";
        else await Bun.sleep(100);
      }
      // One that never answers is ended, which counts as a crash.
      if (proc === p && status === "starting") p.kill("SIGKILL");
    },
    async stop(): Promise<void> {
      stopping = true;
      if (proc) await close(proc);
    },
    /** Deletes the kept profile; only once the browser is stopped. */
    erase(): void {
      if (profileInUse()) throw new Error("the browser is still running");
      rmSync(PROFILE, { recursive: true, force: true });
      profile = "new";
    },
  };
}

export type Answer = { ok: true; data: Record<string, unknown> } | { ok: false; error: string } | { ok: false; lost: true };

/** agent-browser attached over CDP. Its background process keeps the refs; `kill` stops it mid-action. */
export function driver() {
  const running = new Set<Subprocess>();
  return {
    /** One command. `lost`: it was stopped, or ended without saying how, so what it did is not known. */
    async run(...args: string[]): Promise<Answer> {
      mkdirSync(DRIVER_HOME, { recursive: true });
      const p = spawn(["agent-browser", "--cdp", "9222", "--no-auto-dialog", "--json", ...args], { stdout: "pipe", stderr: "inherit", env: { ...process.env, HOME: DRIVER_HOME } });
      running.add(p);
      try {
        const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
        if (p.signalCode) return { ok: false, lost: true };
        const r = Driven.parse(JSON.parse(out));
        return r.success ? { ok: true, data: r.data ?? {} } : { ok: false, error: r.error ?? "it failed" };
      } catch {
        return { ok: false, lost: true };
      } finally {
        running.delete(p);
      }
    },
    kill(): void {
      for (const p of running) p.kill("SIGKILL");
      const pid = `${DRIVER_HOME}/.agent-browser/default.pid`;
      if (!existsSync(pid)) return;
      try {
        process.kill(Number(readFileSync(pid, "utf8")), "SIGKILL");
      } catch {
        // already gone
      }
      rmSync(`${DRIVER_HOME}/.agent-browser`, { recursive: true, force: true });
    },
  };
}
