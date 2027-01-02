import { spawn } from "node:child_process";
import { statfsSync } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";
import { type AppStats, Hint, LABEL, endedLine } from "./protocol.ts";
import { sleptSince } from "./slept.ts";
import { type Box, type Ended, type ExecStream, type LaunchInputs, Problem, type Runtime, RuntimeFailed, SCRIPT_INPUT, type Volumes } from "./runtime.ts";

export type Result = { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };

// `max` keeps only the last bytes of each stream, for output a box controls (its logs).
export function exec(cmd: string, args: string[], o: { timeoutMs?: number; max?: number } = {}): Promise<Result> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    const t = setTimeout(() => ((timedOut = true), c.kill("SIGKILL")), o.timeoutMs ?? 60_000);
    const keep = (s: string) => (o.max !== undefined && s.length > o.max ? s.slice(-o.max) : s);
    c.stdout?.on("data", (d) => (stdout = keep(stdout + d)));
    c.stderr?.on("data", (d) => (stderr = keep(stderr + d)));
    c.on("error", (e) => (clearTimeout(t), resolve({ exitCode: 1, timedOut: false, stdout, stderr: e.message })));
    c.on("close", (code) => (clearTimeout(t), resolve({ exitCode: timedOut ? null : code, timedOut, stdout, stderr })));
  });
}

export const docker = (args: string[], o: { timeoutMs?: number; max?: number } = {}) => exec("docker", args, o);

// A `docker run` may pull its image first.
export const RUN_MS = 10 * 60_000;

/** An image Docker has, pulled first when it doesn't; a failed pull is `onFail`'s error, given Docker's stderr. */
export async function ensureImage(image: string, timeoutMs: number, onFail: (stderr: string) => Error): Promise<void> {
  if ((await docker(["image", "inspect", image])).exitCode === 0) return;
  const p = await docker(["pull", image], { timeoutMs });
  if (p.exitCode !== 0) throw onFail(p.stderr.trim());
}

/** Docker's CLI could not reach the daemon over the launcher's socket. The socket is a file bind, which pins the file the
 *  container saw at start: a daemon that recreated its socket (an upgrade, a restart of docker.socket) is never reached
 *  through it again, so the launcher exits once that lasts and its restart policy binds the socket that exists now. Docker 29's
 *  CLI says "failed to connect to the docker API", older ones "Cannot connect to the Docker daemon". */
export const daemonGone = (err: unknown): boolean => /Cannot connect to the Docker daemon|failed to connect to the docker API/i.test(err instanceof Error ? err.message : String(err));

// The label names the launcher adds beside protocol.ts's: `deadline` is when a check or job must be killed.
// `app` marks an app's own network (appnet.ts); `port` and `health` are where an app's health is probed.
// `config` and `image` are a runner's: the plan it was started under and the runner image it runs.
// An app's other services carry `service` (their name); its main container `services` (its own first, then theirs, so a
// missing one is seen), and
// `health-port` / `health-service` when its health is probed elsewhere than its serving port. `order`: an app container's
// place in its generation's start order; `oneshot`: a service another waits on to finish, so its clean exit is done, not down.
export const EXTRA = { deadline: "aidenhq.deadline", app: "aidenhq.app", port: "aidenhq.port", health: "aidenhq.health", canary: "aidenhq.canary", config: "aidenhq.config", image: "aidenhq.image", service: "aidenhq.service", services: "aidenhq.services", healthPort: "aidenhq.health-port", healthService: "aidenhq.health-service", order: "aidenhq.order", oneshot: "aidenhq.oneshot" } as const;

const Inspect = z.array(
  z.object({
    Id: z.string(),
    Name: z.string(),
    RestartCount: z.number(),
    Config: z.object({ Labels: z.record(z.string(), z.string()).nullable() }),
    HostConfig: z.object({ Memory: z.number() }),
    State: z.object({ Status: z.string(), ExitCode: z.number(), OOMKilled: z.boolean(), StartedAt: z.string(), FinishedAt: z.string() }),
  }),
);

export type { Box } from "./runtime.ts";

const stamp = (s: string) => (s.startsWith("0001-") ? null : s);

// The launcher's only memory: every container carrying the sandbox label, read from Docker each time.
export async function boxes(sandbox?: string): Promise<Box[]> {
  const ids = await docker(["ps", "-aq", "--no-trunc", "--filter", `label=${LABEL.sandbox}${sandbox ? `=${sandbox}` : ""}`]);
  if (ids.exitCode !== 0) throw new Error(`docker ps failed: ${ids.stderr.trim()}`);
  const list = ids.stdout.split("\n").filter(Boolean);
  if (!list.length) return [];
  // A container removed between the two calls leaves the rest of the answer intact.
  const r = await docker(["inspect", ...list]);
  // A container removed between the two calls fails the inspect but leaves the rest of the answer; no answer at all
  // (the daemon gone) is a failure, never "no boxes".
  if (r.exitCode !== 0 && !r.stdout.trim().startsWith("[")) throw new Error(`docker inspect failed: ${r.stderr.trim()}`);
  const rows = Inspect.parse(JSON.parse(r.stdout || "[]"));
  return rows.flatMap((x) => {
    const l = x.Config.Labels ?? {};
    const id = l[LABEL.sandbox], gen = Number(l[LABEL.gen]);
    if (!id || !Number.isInteger(gen)) return [];
    // `created` is a launch that never started: neither running nor finished.
    const created = x.State.Status === "created";
    const running = ["running", "paused", "restarting"].includes(x.State.Status);
    return [
      {
        name: x.Name.replace(/^\//, ""),
        cid: x.Id,
        id,
        gen,
        kind: l[LABEL.kind] ?? "",
        // Its time limit is the host's awake time, like an agent run's: a sleep while it ran moves it on.
        deadline: l[EXTRA.deadline] ? Number(l[EXTRA.deadline]) + (created ? 0 : sleptSince(Date.parse(x.State.StartedAt), running ? undefined : Date.parse(x.State.FinishedAt))) : null,
        config: l[EXTRA.config] ?? null,
        image: l[EXTRA.image] ?? null,
        service: l[EXTRA.service] ?? null,
        state: created ? "created" : running ? "running" : "exited",
        exitCode: running || created ? null : x.State.ExitCode,
        oom: x.State.OOMKilled,
        memoryMb: x.HostConfig.Memory > 0 ? Math.round(x.HostConfig.Memory / 1024 / 1024) : null,
        restarts: x.RestartCount,
        startedAt: stamp(x.State.StartedAt),
        finishedAt: running || created ? null : stamp(x.State.FinishedAt),
      } satisfies Box,
    ];
  });
}

const RM_POLLS = 3;
const RM_WAIT_MS = 2000;
const noSuch = (r: Result) => r.exitCode !== 0 && /No such (container|object)/i.test(r.stderr);

/**
 * Removes a container; one already gone counts as removed. A removal Docker already has under way ("removal of container X is
 * already in progress", what a slow stop leaves behind when an earlier request's CLI timed out) is no failure either: Docker finishes
 * what it started and refuses a second request meanwhile, so after a refusal or a timeout this looks for the container a few times
 * instead of asking again. All within the kernel's 60 s request deadline (20 s + 3 x (2 s + 5 s)); a container still there then is
 * the failed `Result`, and the caller's next pass looks again.
 */
export async function removeBox(name: string, o: { run?: typeof docker; wait?: (ms: number) => Promise<void> } = {}): Promise<Result> {
  const run = o.run ?? docker;
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const r = await run(["rm", "-f", "-v", name], { timeoutMs: 20_000 });
  if (r.exitCode === 0) return r;
  if (noSuch(r)) return { ...r, exitCode: 0, stderr: "" };
  if (!r.timedOut && !/already in progress/i.test(r.stderr)) return r;
  for (let i = 0; i < RM_POLLS; i++) {
    await wait(RM_WAIT_MS);
    if (noSuch(await run(["container", "inspect", "-f", "{{.Id}}", name], { timeoutMs: 5000 }))) return { ...r, exitCode: 0, timedOut: false, stderr: "" };
  }
  return r;
}


/** The `docker run` line that starts `i`. */
export function dockerArgs(i: LaunchInputs): string[] {
  const r = i.resources, h = i.health;
  const pairs = (flag: string, xs: string[]) => xs.flatMap((x) => [flag, x]);
  return [
    "run", "-d", "--name", i.name, `--runtime=${i.runtimeClass}`, "--init", "--network", i.network,
    "--memory", `${r.memoryMb}m`, "--memory-swap", `${r.memoryMb}m`, "--cpus", String(r.cpus), "--pids-limit", String(r.pids),
    ...(r.shm ? ["--shm-size", "1g"] : []), ...pairs("--security-opt", i.securityOpts), ...(i.user === null ? [] : ["--user", i.user]),
    ...pairs("--label", Object.entries(i.labels).map(([k, v]) => `${k}=${v}`)),
    ...(i.restart ? ["--restart", i.restart] : []), ...pairs("--cap-drop", i.capDrop), ...pairs("--cap-add", i.capAdd),
    ...(i.logDriver ? ["--log-driver", i.logDriver] : []), ...(i.ip ? ["--ip", i.ip] : []), ...pairs("--add-host", i.hosts),
    ...(i.envFile ? ["--env-file", i.envFile] : []), ...pairs("-e", Object.entries(i.env).map(([k, v]) => `${k}=${v}`)),
    ...(h ? (h.cmd === null ? ["--no-healthcheck"] : [...(h.cmd ? ["--health-cmd", h.cmd] : []), ...(h.interval ? ["--health-interval", h.interval] : []), ...(h.timeout ? ["--health-timeout", h.timeout] : []), ...(h.retries !== undefined ? ["--health-retries", String(h.retries)] : []), ...(h.startPeriod ? ["--health-start-period", h.startPeriod] : [])]) : []),
    ...(i.workdir ? ["-w", i.workdir] : []),
    ...pairs("-v", [...i.binds.map((b) => `${b.source}:${b.target}${b.readOnly ? ":ro" : ""}`), ...i.volumes.map((v) => `${v.name}:${v.target}${v.readOnly ? ":ro" : ""}`)]),
    ...(i.readOnly ? ["--read-only"] : []), ...pairs("--tmpfs", i.tmpfs),
    // docker run takes one entrypoint word; the rest go before the command (Compose's own mapping).
    ...(i.entrypoint ? ["--entrypoint", i.entrypoint[0] ?? ""] : []),
    i.image, ...(i.entrypoint ?? []).slice(1), ...i.command,
  ];
}

const StatsLine = z.object({ Name: z.string(), CPUPerc: z.string(), MemUsage: z.string() });
const UNITS: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
/** Docker's human size ("12.5MiB", "1.2GB") in bytes; 0 for one it can't read. */
function bytesOf(size: string): number {
  const m = /^([\d.]+)\s*([KMGT]?i?B)$/i.exec(size.trim());
  return m ? Math.round(Number(m[1]) * (UNITS[(m[2] ?? "B").toUpperCase()] ?? 0)) : 0;
}
// A line cut off when the daemon went away is no event.
const parsed = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    // ignore: a partial line
    return undefined;
  }
};
const refusedBy = (r: Result) => r.exitCode !== 0 && !r.stderr.includes("No such container");
const Detail = z.tuple([z.object({ Id: z.string(), Image: z.string(), Config: z.object({ Image: z.string() }), Mounts: z.array(z.object({ Type: z.string(), Name: z.string().optional(), Source: z.string().optional(), Destination: z.string() })) })]);
const DockerEvent = z.object({ Action: z.string(), Actor: z.object({ ID: z.string(), Attributes: z.record(z.string(), z.string()) }) });

/** A server's named volumes: Docker's own, a script on one of them a short container that mounts nothing else and has no network. */
function dockerVolumes(runtimeClass: string): Volumes {
  const running = async (filter: string) => (await docker(["ps", "-q", "--filter", filter])).stdout.trim() !== "";
  return {
    exists: async (name) => (await docker(["volume", "inspect", name])).exitCode === 0,
    inUse: (name) => running(`volume=${name}`),
    // Docker refuses a volume a container (even a stopped one) still mounts.
    async remove(name) {
      const r = await docker(["volume", "rm", name]);
      if (r.exitCode !== 0 && !/no such volume/i.test(r.stderr)) throw new RuntimeFailed(r.stderr.trim());
    },
    running: (name) => running(`name=${name}`),
    async run(s) {
      if ((await docker(["image", "inspect", s.image])).exitCode !== 0) throw new Problem(400, "no_image", `${s.image} is not in Docker`);
      const rm = () => docker(["rm", "-f", s.name]);
      const stop = () => void rm();
      // Made before it starts, so a stop that arrives in between finds it too.
      const made = await docker(["create", "--rm", "--name", s.name, "--network", "none", `--runtime=${runtimeClass}`, "--user", s.user, "-v", `${s.volume}:${s.target}`, ...(s.input ? ["-v", `${s.input}:${SCRIPT_INPUT}:ro`] : []), "--entrypoint", "sh", s.image, "-c", s.script, "sh", ...(s.args ?? [])]);
      if (made.exitCode !== 0) return { exitCode: made.exitCode, output: made.stderr.trim() };
      s.signal?.addEventListener("abort", stop);
      try {
        if (s.signal?.aborted) return { exitCode: null, output: "stopped" };
        const r = await docker(["start", "-a", s.name], { timeoutMs: s.timeoutMs });
        return { exitCode: r.exitCode, output: (r.stderr || r.stdout).trim() };
      } finally {
        s.signal?.removeEventListener("abort", stop);
        // One cut off at its limit is still running: stopped before the volume is let go.
        await rm();
      }
    },
  };
}

/** Today's runtime: the Docker CLI on the launcher's socket. `state` is the folder whose disk `disk()` reports; `members`,
 *  the containers besides the sandbox's own whose starts and ends a sweep answers. */
export function dockerRuntime(o: { runtimeClass: string; state: string; startMs: number; members?: string[] }): Runtime {
  return {
    runtimeClass: o.runtimeClass,
    async start(i) {
      const r = await docker(dockerArgs(i), { timeoutMs: o.startMs });
      if (r.exitCode !== 0) throw new RuntimeFailed(r.stderr.trim());
    },
    list: (sandbox) => boxes(sandbox),
    // A box already gone counts as removed or stopped.
    async remove(name) {
      const r = await removeBox(name);
      if (refusedBy(r)) throw new RuntimeFailed(r.stderr.trim());
    },
    async stop(name, graceMs) {
      const s = Math.round(graceMs / 1000);
      const r = await docker(["stop", "-t", String(s), name], { timeoutMs: (s + 20) * 1000 });
      if (refusedBy(r)) throw new RuntimeFailed(r.stderr.trim());
    },
    async exec(name, cmd, x): Promise<ExecStream> {
      const env = Object.entries(x.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
      const c = spawn("docker", ["exec", ...(x.stdin ? ["-i"] : []), ...(x.tty ? ["-t"] : []), ...env, name, ...cmd], { stdio: ["pipe", "pipe", "pipe"] });
      const exit = new Promise<number | null>((resolve) => {
        c.on("error", () => resolve(1));
        c.on("close", (code) => resolve(code));
      });
      return { stdin: c.stdin, stdout: c.stdout, stderr: c.stderr, exit, kill: () => void c.kill("SIGKILL") };
    },
    async *logs(name, x) {
      // A box's logs are what it wrote: only the last bytes of each stream are kept.
      const r = await docker(["logs", ...(x.tail !== undefined ? ["--tail", String(x.tail)] : []), ...(x.since ? ["--since", `${x.since}s`] : []), name], { max: 64 * 1024 });
      yield r.stdout + r.stderr;
    },
    async stats() {
      const running = new Map<string, string>();
      for (const b of await boxes()) if (b.kind === "app" && b.state === "running" && b.id.startsWith("app-")) running.set(b.name, b.id.slice(4));
      if (!running.size) return {};
      const r = await docker(["stats", "--no-stream", "--format", "{{json .}}", ...running.keys()], { timeoutMs: 30_000 });
      if (r.exitCode !== 0) throw new RuntimeFailed(r.stderr.trim().slice(0, 300));
      const out: Record<string, AppStats> = {};
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const x = StatsLine.safeParse(JSON.parse(line));
        const app = x.success ? running.get(x.data.Name) : undefined;
        if (!x.success || !app) continue;
        const [used = "", limit = ""] = x.data.MemUsage.split("/").map((v) => v.trim());
        const was = out[app] ?? { cpu_pct: 0, mem_bytes: 0, mem_limit_bytes: 0 };
        out[app] = { cpu_pct: was.cpu_pct + (Number.parseFloat(x.data.CPUPerc) || 0), mem_bytes: was.mem_bytes + bytesOf(used), mem_limit_bytes: was.mem_limit_bytes + bytesOf(limit) };
      }
      return out;
    },
    // A reference pulled only when missing here (compose's own pull policy), answered by its repository's digest.
    async resolveDigest(ref) {
      let r = await docker(["image", "inspect", "-f", "{{json .RepoDigests}}", ref]);
      if (r.exitCode !== 0) {
        const pulled = await docker(["pull", ref], { timeoutMs: o.startMs });
        if (pulled.exitCode !== 0) throw new RuntimeFailed(`pulling ${ref}: ${pulled.stderr.trim().slice(0, 300)}`);
        r = await docker(["image", "inspect", "-f", "{{json .RepoDigests}}", ref]);
      }
      const digests = r.exitCode === 0 ? (z.array(z.string()).nullable().parse(JSON.parse(r.stdout.trim() || "null")) ?? []) : [];
      const repo = (x: string) => x.replace(/@.*$/, "").replace(/:[^/:]*$/, "").replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, "").replace(/^library\//, "");
      const pinned = digests.find((d) => repo(d) === repo(ref));
      if (!pinned) throw new RuntimeFailed(`${ref} has no registry digest to pin`);
      return pinned;
    },
    // Docker's container starts and ends, followed again a second after the stream ends. `changed` hears each (re)connection,
    // and a sandbox box's or a member's start or end; only a box's `die` is yielded.
    async *ended(signal, changed) {
      // `--since`: nothing is missed between the spawn and the subscription.
      let since = Math.floor(Date.now() / 1000);
      while (!signal?.aborted) {
        const p = spawn("docker", ["events", "--since", String(since), "--filter", "type=container", "--filter", "event=die", "--filter", "event=start", "--format", "{{json .}}"], { stdio: ["ignore", "pipe", "ignore"] });
        const stop = () => p.kill();
        signal?.addEventListener("abort", stop);
        changed?.();
        try {
          for await (const line of createInterface({ input: p.stdout })) {
            const e = DockerEvent.safeParse(parsed(line)).data;
            if (!e) continue;
            const a = e.Actor.Attributes;
            if (a[LABEL.sandbox] !== undefined || o.members?.includes(a.name ?? "")) changed?.();
            if (e.Action !== "die") continue;
            if (a[LABEL.kind]) console.log(endedLine(e.Actor.ID, a[LABEL.kind]!));
            const hint = Hint.safeParse({ id: a[LABEL.sandbox], gen: Number(a[LABEL.gen]), exitCode: a.exitCode === undefined ? null : Number(a.exitCode) });
            if (hint.success) yield { name: a.name ?? "", kind: a[LABEL.kind] ?? "", ...hint.data } satisfies Ended;
          }
        } finally {
          signal?.removeEventListener("abort", stop);
          p.kill();
        }
        since = Math.floor(Date.now() / 1000);
        if (!signal?.aborted) await new Promise((r) => setTimeout(r, 1000));
      }
    },
    async inspect(name) {
      const r = await docker(["inspect", "--type", "container", name]);
      if (r.exitCode !== 0) return undefined;
      const [c] = Detail.parse(JSON.parse(r.stdout));
      return { id: c.Id, image: c.Config.Image, imageId: c.Image, mounts: c.Mounts.map((m) => ({ source: (m.Type === "volume" ? m.Name : m.Source) ?? "", target: m.Destination })) };
    },
    async imageId(ref) {
      const r = await docker(["image", "inspect", "-f", "{{.Id}}", ref]);
      return r.exitCode === 0 ? r.stdout.trim() || undefined : undefined;
    },
    volumes: dockerVolumes(o.runtimeClass),
    async disk() {
      const s = statfsSync(o.state);
      return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
    },
    async images() {
      const r = await docker(["image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}}"]);
      if (r.exitCode !== 0) throw new RuntimeFailed(r.stderr.trim());
      return r.stdout.split("\n").filter((x) => x && !x.includes("<none>"));
    },
    async ensureImage(ref, x) {
      await ensureImage(ref, x.timeoutMs, (e) => new RuntimeFailed(e));
    },
  };
}
