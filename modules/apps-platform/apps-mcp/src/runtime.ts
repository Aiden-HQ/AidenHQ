// Where an app's containers run: the host's Docker daemon through compose (self-hosted), or Kubernetes (hosted:
// kube-runtime.ts). The deploy engine and the platform reach running apps only through this; everything above it (the app
// spec, health, rollback, roles, previews, the warehouse) is the same on both.
import type { ComposeJson } from "./policy.js";
import type { App } from "./registry.js";
import { runArgv } from "./run.js";

export type Exec = (args: string[], opts?: { env?: Record<string, string>; timeout?: number; both?: boolean; input?: string }) => Promise<string>;
/** One container of an app as `docker compose ps --format json` names its fields. */
export interface Container { Service: string; State: string; Health?: string; ExitCode?: number }
export interface Stats { cpu_pct: number; mem_bytes: number; mem_limit_bytes: number }

export interface Runtime {
  kind: "compose" | "kubernetes";
  /** Starts the app's sandboxed compose (already written beside it) at `sha`; builds were resolved in prepare. */
  up(app: App, compose: ComposeJson, sha: string): Promise<void>;
  /** Stops the app; `purge` also drops its volumes and the images it built (a preview's remove). */
  down(app: App, o?: { purge?: boolean }): Promise<void>;
  restart(app: App): Promise<void>;
  /** Each container's id → `<running> <restart count>`: a restart loop reads as unsteady. */
  snapshot(app: App): Promise<Map<string, string>>;
  containers(app: App): Promise<Container[]>;
  logs(app: App, tail: number, service?: string): Promise<string>;
  stats(app: App): Promise<Stats | undefined>;
  /** `npm run <script>` once in the running service of revision `sha`. A failure throws with `stdout` and `killed`. */
  run(app: App, service: string, script: string, timeoutMs: number, sha: string): Promise<string>;
  /** The names of apps (previews included) that have something deployed. */
  apps(): Promise<string[]>;
  /** A command in one service's running container (the warehouse's psql); stdin when given. */
  execIn(target: { app: string; service: string }, argv: string[], o?: { input?: string; timeout?: number }): Promise<string>;
  /** Changes when that container is recreated (the warehouse's sources are provisioned once per container). */
  instanceOf(target: { app: string; service: string }): Promise<string | undefined>;
  /** The gate's door target for an exposed app: its loopback port, or `host:port` in the cluster. */
  door(app: App, compose: ComposeJson | undefined): number | string | undefined;
}

/** Today's host Docker daemon, through `docker compose` on the sandboxed file. */
export function composeRuntime({ exec, appsData }: { exec: Exec; appsData: string }): Runtime {
  const project = (app: App) => `app-${app.name}`;
  const sandboxed = (app: { name: string }) => `${appsData}/.platform/${app.name}/compose.sandboxed.json`;
  const docker = (app: App, args: string[], o: { timeout?: number; both?: boolean } = {}) => exec([...(app.host === "local" ? [] : ["--context", app.host]), ...args], { env: { APPS_DATA: appsData }, ...o });
  const compose = (app: App, args: string[], o?: { timeout?: number; both?: boolean }) => docker(app, ["compose", "-p", project(app), "-f", sandboxed(app), ...args], o);
  const container = (t: { app: string; service: string }) => `app-${t.app}-${t.service}-1`;
  return {
    kind: "compose",
    up: async (app) => void (await compose(app, ["up", "-d", "--build", "--remove-orphans"])),
    down: async (app, o = {}) => void (await compose(app, ["down", ...(o.purge ? ["--volumes", "--rmi", "local"] : []), "--remove-orphans"])),
    restart: async (app) => void (await compose(app, ["restart"])),
    async snapshot(app) {
      const ids = (await compose(app, ["ps", "-a", "-q"])).split("\n").filter(Boolean);
      if (!ids.length) return new Map();
      const rows = (await docker(app, ["inspect", "--format", "{{.Id}} {{.State.Running}} {{.RestartCount}}", ...ids])).split("\n").filter(Boolean);
      return new Map(rows.map((r) => { const [id = "", running = "", restarts = ""] = r.trim().split(" "); return [id, `${running} ${restarts}`]; }));
    },
    containers: async (app) => (await compose(app, ["ps", "-a", "--format", "json"])).split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    logs: (app, tail, service) => compose(app, ["logs", "--no-color", "--tail", String(tail), ...(service ? [service] : [])]),
    async stats(app) {
      const ids = (await compose(app, ["ps", "-q"])).split("\n").filter(Boolean);
      if (!ids.length) return undefined;
      const rows = (await docker(app, ["stats", "--no-stream", "--format", "{{json .}}", ...ids])).split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const bytes = (s: string) => parseFloat(s) * ({ B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, kB: 1e3, MB: 1e6, GB: 1e9 } as Record<string, number>)[/[A-Za-z]+$/.exec(s.trim())?.[0] ?? "B"]!;
      const sum = (f: (r: any) => number) => rows.reduce((t, r) => t + f(r), 0);
      return { cpu_pct: sum((r) => parseFloat(r.CPUPerc)), mem_bytes: sum((r) => bytes(r.MemUsage.split("/")[0]!)), mem_limit_bytes: sum((r) => bytes(r.MemUsage.split("/")[1]!)) };
    },
    run: (app, service, script, timeoutMs) => compose(app, runArgv(service, script, timeoutMs), { timeout: timeoutMs + 30_000, both: true }),
    apps: async () => (JSON.parse((await exec(["compose", "ls", "--format", "json"])) || "[]") as { Name: string }[]).map((r) => /^app-(.+)$/.exec(r.Name)?.[1]).filter((n): n is string => !!n),
    execIn: (t, argv, o = {}) => exec(["exec", ...(o.input !== undefined ? ["-i"] : []), container(t), ...argv], { ...(o.input !== undefined ? { input: o.input } : {}), ...(o.timeout ? { timeout: o.timeout } : {}) }),
    instanceOf: (t) => exec(["inspect", "-f", "{{.Id}}", container(t)], { timeout: 15_000 }).then((o) => o.trim() || undefined, () => undefined),
    door: (app) => app.port,
  };
}
