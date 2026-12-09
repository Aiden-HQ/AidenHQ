import { spawn } from "node:child_process";
import { z } from "zod";
import { LABEL } from "./protocol.ts";

export type Result = { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };

// `max` keeps only the last bytes of each stream, for output a box controls (its logs).
// `stdin`: an open descriptor the command reads as its input.
export function exec(cmd: string, args: string[], o: { timeoutMs?: number; max?: number; stdin?: number } = {}): Promise<Result> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: [o.stdin ?? "ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    const t = setTimeout(() => ((timedOut = true), c.kill("SIGKILL")), o.timeoutMs ?? 60_000);
    const keep = (s: string) => (o.max !== undefined && s.length > o.max ? s.slice(-o.max) : s);
    c.stdout?.on("data", (d) => (stdout = keep(stdout + d)));
    c.stderr?.on("data", (d) => (stderr = keep(stderr + d)));
    c.on("error", (e) => (clearTimeout(t), resolve({ exitCode: 1, timedOut: false, stdout, stderr: e.message })));
    c.on("close", (code) => (clearTimeout(t), resolve({ exitCode: timedOut ? null : code, timedOut, stdout, stderr })));
  });
}

export const docker = (args: string[], o: { timeoutMs?: number; max?: number; stdin?: number } = {}) => exec("docker", args, o);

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

// The label names the launcher adds beside protocol.ts's: when a check or build must be killed, and what a build tags.
// `app` marks an app's own network (appnet.ts); `port` and `health` are where an app's health is probed.
// `config` and `image` are a runner's: the plan it was started under and the runner image it runs.
// An app's other services carry `service` (their name); its main container `services` (its own first, then theirs, so a
// missing one is seen), and
// `health-port` / `health-service` when its health is probed elsewhere than its serving port. `order`: an app container's
// place in its generation's start order; `oneshot`: a service another waits on to finish, so its clean exit is done, not down.
export const EXTRA = { deadline: "aidenhq.deadline", tag: "aidenhq.tag", app: "aidenhq.app", port: "aidenhq.port", health: "aidenhq.health", canary: "aidenhq.canary", config: "aidenhq.config", image: "aidenhq.image", service: "aidenhq.service", services: "aidenhq.services", healthPort: "aidenhq.health-port", healthService: "aidenhq.health-service", order: "aidenhq.order", oneshot: "aidenhq.oneshot" } as const;

const Inspect = z.array(
  z.object({
    Id: z.string(),
    Name: z.string(),
    RestartCount: z.number(),
    Config: z.object({ Labels: z.record(z.string(), z.string()).nullable() }),
    State: z.object({ Status: z.string(), ExitCode: z.number(), OOMKilled: z.boolean(), StartedAt: z.string(), FinishedAt: z.string() }),
  }),
);

export type Box = {
  name: string;
  // Docker's own id: a name a later container may take again, this never.
  cid: string;
  id: string;
  gen: number;
  kind: string;
  deadline: number | null;
  tag: string | null;
  config: string | null;
  image: string | null;
  // An app's other service (its compose name); null for every other container, an app's main one included.
  service: string | null;
  state: "running" | "created" | "exited";
  exitCode: number | null;
  oom: boolean;
  restarts: number;
  startedAt: string | null;
  finishedAt: string | null;
};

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
        deadline: l[EXTRA.deadline] ? Number(l[EXTRA.deadline]) : null,
        tag: l[EXTRA.tag] ?? null,
        config: l[EXTRA.config] ?? null,
        image: l[EXTRA.image] ?? null,
        service: l[EXTRA.service] ?? null,
        state: created ? "created" : running ? "running" : "exited",
        exitCode: running || created ? null : x.State.ExitCode,
        oom: x.State.OOMKilled,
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

