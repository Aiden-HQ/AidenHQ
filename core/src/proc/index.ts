import { spawn, type ChildProcess } from "node:child_process";

export { dueClock, dueRows, type DueClock, type DueRows, type DueStep } from "./due.ts";
export { keyedSerial, observeSteps, serialLane, serialPass, singleFlight, steps, within } from "./pass.ts";

export type Supervised = {
  pid(): number | undefined;
  send(msg: unknown): void;
  // Marks the child alive: with `ipc: "socket"` the owner of the socket calls it on each answered ping.
  alive(): void;
  stop(): Promise<void>;
  kill(why: string): void;
  // `code`: the child's exit code, when it exited on its own (null when a signal ended it).
  on(ev: "up" | "down", f: (why: string, code?: number | null) => void): void;
};
type SuperviseSpec = {
  name: string;
  // Functions are called before every start, so a restart can carry a fresh value (a new capability token).
  argv: string[] | (() => string[]);
  env: Record<string, string> | (() => Record<string, string>);
  cwd: string;
  livenessMs: number;
  backoff: { firstMs: number; maxMs: number };
  // "node": the child pings over Node IPC (`pingParent`). "socket": the owner pings over its own socket and calls `alive`.
  ipc: "node" | "socket";
  // How long `stop` waits for the child to exit on SIGTERM before SIGKILL (a draining child needs longer than the default).
  drainMs?: number;
};

// The `down` reason of a liveness kill.
export const SILENT = "no answer for two liveness intervals";
// A child that runs at least this long resets the restart backoff.
const STEADY_MS = 60_000;

// Every live supervised child's process group, killed when this process exits: `detached: true` puts each child in its
// own group, so the terminal's SIGINT/SIGTERM no longer reaches it and nothing else would stop an orphan.
const liveGroups = new Set<number>();
// SIGKILL to a whole group; a group already gone is no error. The leader, when given, is killed alone instead.
function killGroup(pid: number, leader?: ChildProcess): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    leader?.kill("SIGKILL");
  }
}
const killLiveGroups = () => {
  for (const pid of liveGroups) killGroup(pid);
  liveGroups.clear();
};
let shutdownHooked = false;
const hookShutdown = () => {
  if (shutdownHooked) return;
  shutdownHooked = true;
  // No listener on `exit`: only synchronous work runs there, and the groups die with a signal or the process ending.
  process.on("exit", killLiveGroups);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      // Another listener owns the shutdown (the kernel drains on SIGTERM, its workers still serving): it stops its children,
      // and the exit hook reaps what is left.
      if (process.listenerCount(signal) > 1) return;
      killLiveGroups();
      // Re-raise so the signal keeps its default meaning instead of being swallowed by this listener.
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
};

// A synchronously blocked event loop can't report itself, so liveness is judged from outside: silence for two
// intervals kills the child's whole process group (grandchildren included), and an unexpected exit restarts it.
export function supervise(spec: SuperviseSpec): Supervised {
  type Listener = (why: string, code?: number | null) => void;
  const listeners = { up: new Set<Listener>(), down: new Set<Listener>() };
  let child: ChildProcess | undefined;
  let lastSeen = performance.now();
  // One fresh interval per silence, granted when this process was blocked itself (the timer below); an answer renews it.
  let granted = false;
  const seen = () => {
    lastSeen = performance.now();
    granted = false;
  };
  let stopped = false;
  let delay = spec.backoff.firstMs;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let reason: string | undefined;
  const exits = new WeakMap<ChildProcess, () => void>();
  let stopping: Promise<void> | undefined;
  const emit = (ev: "up" | "down", why: string, code?: number | null) => {
    for (const f of listeners[ev]) f(why, code);
  };
  const killLive = (c: ChildProcess) => {
    if (c.pid !== undefined && c.exitCode === null && c.signalCode === null) killGroup(c.pid, c);
  };
  const again = (startedAt: number) => {
    if (stopped) return;
    if (performance.now() - startedAt > STEADY_MS) delay = spec.backoff.firstMs;
    restart = setTimeout(() => {
      restart = undefined;
      if (!stopped) start();
    }, delay);
    delay = Math.min(delay * 2, spec.backoff.maxMs);
  };
  const start = () => {
    seen();
    const startedAt = performance.now();
    let c: ChildProcess;
    try {
      const argv = typeof spec.argv === "function" ? spec.argv() : spec.argv;
      c = spawn(argv[0] ?? "", argv.slice(1), {
        cwd: spec.cwd,
        env: typeof spec.env === "function" ? spec.env() : spec.env,
        detached: true,
        stdio: spec.ipc === "node" ? ["ignore", "inherit", "inherit", "ipc"] : ["ignore", "inherit", "inherit"],
      });
    } catch (err) {
      // A launch that fails before a process exists (its argv or env could not be made) is retried like a crash; the
      // first start runs before anyone subscribes, so `down` goes out on the next tick.
      const why = `could not start: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`proc ${spec.name}: ${why}`);
      queueMicrotask(() => emit("down", why));
      again(startedAt);
      return;
    }
    child = c;
    const pid = c.pid;
    if (pid !== undefined) {
      liveGroups.add(pid);
      hookShutdown();
      c.once("exit", () => liveGroups.delete(pid));
    }
    c.on("message", () => {
      if (child === c) seen();
    });
    // One way down for every end: an exit, or a spawn that failed (no exit follows a missing binary or cwd).
    let ended = false;
    const down = (why: string, code?: number | null) => {
      if (ended) return;
      ended = true;
      // The group may hold grandchildren after the leader exits.
      if (c.pid !== undefined) killGroup(c.pid);
      exits.get(c)?.();
      if (child !== c) return;
      child = undefined;
      const said = reason ?? why;
      reason = undefined;
      emit("down", said, code);
      again(startedAt);
    };
    c.on("error", (err) => {
      console.error(`proc ${spec.name}: ${err.message}`);
      if (c.pid === undefined) down(`could not start: ${err.message}`);
    });
    c.on("exit", (code, signal) => down(signal ? `killed by ${signal}` : `exited with ${String(code)}`, code));
    c.once("spawn", () => {
      if (child === c) emit("up", `started pid ${String(c.pid)}`);
    });
  };
  const kill = (why: string) => {
    const c = child;
    if (!c) return;
    reason ??= why;
    killLive(c);
  };
  const everyMs = Math.min(100, spec.livenessMs);
  let looked = performance.now();
  const timer = setInterval(() => {
    const at = performance.now();
    // A look this late means this process was blocked itself, unable to ask or to read an answer: the child gets one interval to
    // give one, and no second one until it does, so a hung child is still caught however often this process blocks.
    if (at - looked > spec.livenessMs && !granted) {
      granted = true;
      lastSeen = Math.max(lastSeen, at - spec.livenessMs);
    }
    looked = at;
    if (child && at - lastSeen > 2 * spec.livenessMs) {
      lastSeen = at;
      kill(SILENT);
    }
  }, everyMs);
  start();
  return {
    pid: () => child?.pid,
    send(msg) {
      if (child?.connected) child.send(JSON.stringify(msg));
    },
    alive: seen,
    kill,
    on(ev, f) {
      listeners[ev].add(f);
    },
    stop() {
      stopping ??= (async () => {
        stopped = true;
        clearInterval(timer);
        clearTimeout(restart);
        const c = child;
        if (!c) return;
        const exited = new Promise<void>((resolve) => exits.set(c, resolve));
        reason = "stopped";
        c.kill("SIGTERM");
        const hard = setTimeout(() => killLive(c), spec.drainMs ?? 5_000);
        await exited;
        clearTimeout(hard);
      })();
      return stopping;
    },
  };
}

// The child's side of `ipc: "node"`: a ping from its own event loop, so a blocked loop goes silent.
export function pingParent(ms = 250): () => void {
  const send = process.send?.bind(process);
  if (!send) return () => undefined;
  const t = setInterval(() => send("ping"), ms);
  return () => clearInterval(t);
}
