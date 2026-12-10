import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { docker as dockerCli, type Result } from "./docker.ts";
import { APP_IMAGE, type AppBuildOptions, type AppBuildView, appImageTag, BuildId, ImageApp } from "./protocol.ts";

// App images built from source (legacy apps-mcp's `compose up --build` of a repo app): the host daemon's own BuildKit builds
// the app's folder at one commit, so its layer cache is shared across builds and a Dockerfile that upgrades libc6 (gVisor
// can't run that) still builds. The launcher is the one Docker client: the build gets only the tar the kernel sent as its
// folder, these fixed flags and the compose file's Dockerfile, stage and build args. No `--allow` (so `RUN --network=host`
// and insecure mode are refused), secret, ssh, extra context or platform; the host daemon's own builder (a buildx config of the launcher's own, empty, so no
// container or remote builder anyone selected is used); the default build network, as legacy. A build runs as this launcher's child: a restart
// ends it, and the kernel asks again (protocol.ts AppBuildView).

// Legacy's build box limit; a build past it is killed (BuildKit cancels it).
const APP_BUILD_MS = 30 * 60_000;
const LOG_MAX = 64 * 1024;
export const LABELS = { keep: "aidenhq.keep", app: "aidenhq.app-image", build: "aidenhq.app-build" } as const;

/** The UTC ISO week (`2026-W50`): the value release images build with (SECURITY_REFRESH). An app Dockerfile that declares
 * `ARG SECURITY_REFRESH` before its security upgrade (the starter does) rebuilds that layer at its first build each week
 * rather than reusing it from the build cache; a Dockerfile that does not declare the ARG ignores the value. */
export function securityRefresh(at: number): string {
  const d = new Date(at);
  const day = d.getUTCDay() || 7;
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 4 - day));
  const year = thursday.getUTCFullYear();
  const week = Math.ceil(((thursday.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

// The exact argv: of the app's choosing only the bytes of its context folder (its `.dockerignore` included) and the
// validated options, each its own element.
// The platform's SECURITY_REFRESH comes last, so an app's own args cannot pin it.
const buildArgs = (app: string, id: string, ctx: string, o: AppBuildOptions, at: number) => [
  "buildx", "build", "--progress", "plain", "--file", join(ctx, o.dockerfile ?? "Dockerfile"), "--tag", appImageTag(app, id),
  ...(o.target ? ["--target", o.target] : []), ...Object.entries(o.args).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
  "--build-arg", `SECURITY_REFRESH=${securityRefresh(at)}`,
  "--label", `${LABELS.keep}=1`, "--label", `${LABELS.app}=${app}`, "--label", `${LABELS.build}=${id}`, ctx,
];

type Docker = (args: string[], o?: { timeoutMs?: number; max?: number; stdin?: number }) => Promise<Result>;

// `docker buildx` runs the buildx plugin as a process of its own: the build is its own process group, killed whole at the
// deadline (killing only the docker CLI leaves the plugin building).
function build(args: string[], timeoutMs: number, buildxConfig: string): Promise<Result> {
  return new Promise((resolve) => {
    const c = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "BUILDX_BUILDER")), BUILDX_CONFIG: buildxConfig } });
    let out = "", timedOut = false;
    const keep = (d: Buffer) => (out = (out + d.toString("utf8")).slice(-LOG_MAX));
    c.stdout.on("data", keep);
    c.stderr.on("data", keep);
    const kill = () => {
      try {
        if (c.pid) process.kill(-c.pid, "SIGKILL");
      } catch {
        // ignore: the group is already gone
      }
    };
    const t = setTimeout(() => ((timedOut = true), kill()), timeoutMs);
    // A process that never ran answers no exit code: its failure is the host's, not the build's.
    c.on("error", (e) => (clearTimeout(t), resolve({ exitCode: null, timedOut: false, stdout: "", stderr: e.message })));
    c.on("close", (code) => (clearTimeout(t), kill(), resolve({ exitCode: timedOut ? null : code, timedOut, stdout: "", stderr: out })));
  });
}

// A failure the commit itself causes, the same on every try: a Dockerfile that doesn't parse, or one that copies a file the commit lacks.
// A step that exits non-zero is not one (a registry timing out fails `npm ci` the same way a bad lockfile does): it is tried again.
const OWN_FAILURE = /failed to compute cache key|dockerfile parse error/i;

export function appBuilds(o: { state: string; docker?: Docker; build?: typeof build; now?: () => number; log?: (m: string, e?: unknown) => void }) {
  const docker = o.docker ?? dockerCli;
  const run = o.build ?? build;
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m: string, e?: unknown) => console.error(m, e ?? ""));
  const root = join(o.state, "app-builds");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // A context left by a build a restart cut off: nothing reads it again.
  for (const d of readdirSync(root)) for (const f of ["ctx", "context.tar"]) rmSync(join(root, d, f), { recursive: true, force: true });
  // buildx keeps its builder choice here, and BUILDX_BUILDER is never passed on: nothing ever selects one, so a build runs on the current context's docker driver.
  const buildx = join(o.state, "buildx");
  rmSync(buildx, { recursive: true, force: true });
  mkdirSync(buildx, { recursive: true, mode: 0o700 });
  const running = new Map<string, { since: number; done: Promise<void> }>();
  const dir = (id: string) => join(root, BuildId.parse(id));
  const context = (id: string) => join(dir(id), "ctx");

  // The image the tag names, only while it carries this build's label.
  async function ready(app: string, id: string): Promise<string | undefined> {
    const r = await docker(["image", "inspect", "-f", `{{.Id}} {{index .Config.Labels "${LABELS.build}"}}`, appImageTag(app, id)]);
    if (r.exitCode !== 0) return undefined;
    const [image = "", label = ""] = r.stdout.trim().split(" ");
    return label === id && /^sha256:[0-9a-f]{64}$/.test(image) ? image : undefined;
  }

  async function status(app: string, id: string): Promise<AppBuildView> {
    const r = running.get(id);
    if (r) return { state: "building", since: r.since };
    const image = await ready(app, id);
    if (image) return { state: "ready", image };
    const failed = join(dir(id), "failed.log");
    return existsSync(failed) ? { state: "failed", log: readFileSync(failed, "utf8"), deterministic: existsSync(join(dir(id), "failed.exit")) } : { state: "missing" };
  }

  // Starts the build of the context already in `context(id)` (the caller unpacked it). Its outcome is the tag (ready) or the log.
  function start(app: string, id: string, o: AppBuildOptions): AppBuildView {
    const at = dir(id);
    rmSync(join(at, "failed.log"), { force: true });
    rmSync(join(at, "failed.exit"), { force: true });
    const since = now();
    const done = (async () => {
      let r: Result;
      try {
        r = await run(buildArgs(app, id, context(id), o, now()), APP_BUILD_MS, buildx);
      } finally {
        rmSync(context(id), { recursive: true, force: true });
      }
      const out = Array.from(`${r.stderr}${r.stdout}`.replaceAll("\0", "")).slice(-LOG_MAX).join("");
      if (r.exitCode === 0 && (await ready(app, id))) return;
      const why = r.timedOut ? `the build didn't finish within ${APP_BUILD_MS / 60_000} minutes\n` : r.exitCode === 0 ? "the build named no image\n" : "";
      writeFileSync(join(at, "failed.log"), `${why}${out}`);
      // BuildKit says a step of the commit's own build failed (a RUN step's exit, a COPY of a file the commit lacks, a Dockerfile
      // that doesn't parse): the same on every try. A registry, daemon or disk failure says none of these, and is tried again.
      if (!r.timedOut && typeof r.exitCode === "number" && r.exitCode !== 0 && OWN_FAILURE.test(out)) writeFileSync(join(at, "failed.exit"), String(r.exitCode));
    })()
      .catch((e: unknown) => {
        log(`launcher: app build ${id} failed to run`, e);
        writeFileSync(join(at, "failed.log"), `the build could not run: ${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => running.delete(id));
    running.set(id, { since, done });
    return { state: "building", since };
  }

  // Every tag of the app's own (`aidenhq-app/<app>:*`) whose image is not in `keep` goes; Docker refuses one a container uses.
  async function prune(app: string, keep: string[]): Promise<string[]> {
    const r = await docker(["image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}", `${APP_IMAGE}${ImageApp.parse(app)}`]);
    if (r.exitCode !== 0) throw new Error(`docker image ls failed: ${r.stderr.trim()}`);
    const removed: string[] = [];
    for (const line of r.stdout.split("\n").filter(Boolean)) {
      const [ref = "", image = ""] = line.split(" ");
      const id = ref.slice(`${APP_IMAGE}${app}:`.length);
      if (!ref.startsWith(`${APP_IMAGE}${app}:`) || !BuildId.safeParse(id).success || keep.includes(image) || running.has(id)) continue;
      if ((await docker(["rmi", ref])).exitCode !== 0) continue;
      removed.push(ref);
      rmSync(dir(id), { recursive: true, force: true });
    }
    return removed;
  }

  return { dir, context, status, start, prune, running: (id: string) => running.has(id), settled: () => Promise.all([...running.values()].map((r) => r.done)) };
}
