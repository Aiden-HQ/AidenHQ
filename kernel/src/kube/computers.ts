// The hosted computer launcher (AIDENHQ_RUNTIME=kubernetes): the same job routes boxes.ts and checkbox.ts call on the
// self-hosted launcher (`/job`, `/job/renew`, `/job/release`, `/check`), answered in the kernel. A box is a folder on the
// kernel's volume (its env file, its out folder, its record) and a Job-name prefix; each attempt of it is one Kubernetes Job
// (job.ts), run by follow.ts as the detached process jobs.ts and checkbox.ts already follow. The pod's files come and go
// through files.ts. The owner's Claude login (the claude-box Deployment's folder on the volume) goes to a job as one more
// root, read-write, and comes back with the commit; a session's standing box has no hosted form yet.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { COMMIT_MSG_HOOK, engineFolder, jobEnvFile } from "../../../services/computer/lib.ts";
import { mintToken } from "../gateway/token.ts";
import { spawnDetached } from "../jobs.ts";
import { readEngines, type Box, type SandboxConfig } from "../sandbox.ts";
import type { BoxExec } from "../boxes.ts";
import { inCluster, type Kube } from "./client.ts";
import { writeRegistry, type Root } from "./files.ts";
import { jobManifest, jobName, type Cluster, type RunSpec } from "./job.ts";
import type { FollowSpec } from "./follow.ts";

const FOLLOW = resolve(import.meta.dirname, "follow.ts");
const repoRoot = resolve(import.meta.dirname, "../../..");
const IDENTIFIER = /^[A-Z][A-Z0-9]*-\d+$/;
/** A job's record of its box, beside its out folder: what each attempt's files are, and the repos its first attempt clones. */
type BoxRecord = { workspace: string; state: string; engineDir: string; image: string; clones: string[]; claudeLogin?: true };
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const recordOf = (outDir: string) => join(dirname(outDir), "box.json");
const readRecord = (outDir: string) => JSON.parse(readFileSync(recordOf(outDir), "utf8")) as BoxRecord;

export function kubeComputers({ cluster, kube, cfg, secret, log = () => {}, product = repoRoot, claudeLoginDir, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: {
  cluster: Cluster; kube: Kube; cfg: SandboxConfig; secret: (name: string) => string;
  log?: (msg: string, f?: Record<string, unknown>) => void; product?: string;
  /** The login folder on the volume (CLAUDE_CONFIG_DIR in the claude-box Deployment, which mounts its parent). */
  claudeLoginDir: string; sleep?: (ms: number) => Promise<unknown>;
}) {
  const runsDir = join(cfg.boxDir, "runs");
  const api = inCluster() ? `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT || 443}` : process.env.AIDENHQ_KUBE_API;
  const filesToken = (name: string, deadlineS: number) => mintToken(secret("gateway_job_secret"), { kind: "files", component: name, ttlMs: (deadlineS + 3600) * 1000 });
  const image = (name: unknown) => {
    const ref = cluster.images[`computer-${String(name)}`];
    if (!ref) throw fail(503, `the release names no image computer-${String(name)} (the chart's images)`);
    return ref;
  };

  /** One attempt: its files' registry, the Job's manifest and follow.ts's spec beside the log; the argv that runs it, detached. */
  function attempt({ name, kind, box, image: img, argv, cwd, deadlineS, roots, envFile, events, eventsIn, clones, home, log: logPath, resources }: {
    name: string; kind: "job" | "check"; box: string; image: string; argv: string[]; cwd: string; deadlineS: number; roots: Root[]; envFile: string;
    events?: string; eventsIn?: string; clones?: string[]; home: string; log: string; resources: RunSpec["resources"];
  }): string[] {
    const committed = join(runsDir, `${name}.committed`);
    rmSync(committed, { force: true });
    writeRegistry(runsDir, name, { roots, envFile, committed });
    const nonce = randomBytes(8).toString("hex");
    const manifest = jobManifest({ name, kind, box, nonce, image: img, argv, cwd, deadlineS, filesUrl: `${cluster.boxUrl}/v1/jobtools/files`, filesToken: filesToken(name, deadlineS), home, ...(clones?.length ? { clones } : {}), ...(eventsIn ? { events: eventsIn } : {}), mounts: [...roots.map((r) => ({ path: r.at, ...(r.ro ? { ro: true } : {}) })), { path: "/opt/aidenhq/npm-cache" }], resources }, cluster);
    const spec: FollowSpec = { name, namespace: cluster.namespace, nonce, manifest, log: logPath, committed, ...(events ? { events } : {}), ...(api ? { api } : {}) };
    writeFileSync(`${logPath}.kube.json`, JSON.stringify(spec), { mode: 0o600 });
    return [process.execPath, FOLLOW, `${logPath}.kube.json`];
  }

  /** follow.ts again for a run whose follower died with its kernel: it attaches by the UID its spec holds, or ends the run gone. */
  function reattach(logPath: string): number | undefined {
    if (!existsSync(`${logPath}.kube.json`)) return undefined;
    rmSync(`${logPath}.exit`, { force: true });
    return spawnDetached([process.execPath, FOLLOW, `${logPath}.kube.json`], logPath);
  }

  async function release(container: string) {
    const list = await kube.request<{ items?: { metadata: { name: string; uid: string } }[] }>("GET", `/apis/batch/v1/namespaces/${cluster.namespace}/jobs?labelSelector=${encodeURIComponent(`aidenhq.ai/box=${container}`)}`);
    if (list.status !== 200) throw fail(list.status >= 500 ? 503 : list.status, `listing ${container}'s Jobs: ${list.status}`);
    for (const j of list.json.items ?? []) await kube.remove(`/apis/batch/v1/namespaces/${cluster.namespace}/jobs/${j.metadata.name}`, { uid: j.metadata.uid });
    // Every attempt's files access ends with the box, whether or not its Job is still there (a stop may have deleted it first).
    const mine = (n: string) => n === container || n.startsWith(`${container}-`);
    for (const f of existsSync(runsDir) ? readdirSync(runsDir) : []) if (/\.(json|committed)$/.test(f) && mine(f.replace(/\.(json|committed)$/, ""))) rmSync(join(runsDir, f), { force: true });
    if (container.startsWith("aj-")) rmSync(join(cfg.boxDir, container), { recursive: true, force: true });
    log("hosted computer released", { container, jobs: (list.json.items ?? []).length });
  }

  const call = async (route: string, b: Record<string, any>): Promise<Record<string, unknown>> => {
    if (route === "/job") {
      if (b.standing === true) throw fail(400, "a session's standing box has no hosted form yet");
      if (typeof b.job !== "string" || !b.job || typeof b.identifier !== "string" || !IDENTIFIER.test(b.identifier)) throw fail(400, "the kernel sends the job and its task's identifier");
      if (typeof b.token !== "string" || !b.token.startsWith("ahqj_")) throw fail(400, "the kernel sends the job's token");
      const entry = readEngines(cfg)[String(b.engine)];
      if (entry?.state !== "task") throw fail(400, `engine ${b.engine} keeps no per-task home, which a hosted job needs`);
      const claudeLogin = b.claudeLogin === true;
      const engineDir = engineFolder(String(b.engine), entry, { product, ...(cfg.instanceDir ? { instance: cfg.instanceDir } : {}), ...(cfg.sourcesDir ? { sources: cfg.sourcesDir } : {}) }, claudeLogin);
      if (claudeLogin && !existsSync(join(claudeLoginDir, ".credentials.json"))) throw fail(409, "Claude isn't signed in on this server (the model step)");
      const container = jobName("job", b.job, 0).replace(/-0$/, "");
      const dir = join(cfg.boxDir, container), outDir = join(dir, "out"), envFile = join(dir, "env");
      mkdirSync(join(dir, "hooks"), { recursive: true, mode: 0o700 });
      mkdirSync(outDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "hooks", "commit-msg"), COMMIT_MSG_HOOK, { mode: 0o755 });
      writeFileSync(envFile, jobEnvFile({ token: b.token, mcp: b.mcp, gatewayUrl: cluster.boxUrl, identity: b.identity }), { mode: 0o600 });
      writeFileSync(recordOf(outDir), JSON.stringify({ workspace: b.workspace, state: b.state, engineDir, image: image(b.image), clones: [], ...(claudeLogin ? { claudeLogin: true as const } : {}) } satisfies BoxRecord), { mode: 0o600 });
      // `stateIn`: the engine home as the pod mounts it (a code-mode engine's tool files go there, boxes.ts).
      return { container, envFile, outDir, kube: true, stateIn: "/codex-home" };
    }
    if (route === "/job/renew") return { ok: true };
    if (route === "/job/release") {
      if (typeof b.container !== "string" || !/^a[jc]-[a-z0-9-]+$/.test(b.container)) throw fail(400, "not a hosted computer");
      await release(b.container);
      return { released: true, state: "missing" };
    }
    if (route === "/check") {
      if (typeof b.check !== "string" || !/^c-[0-9a-f]{16}$/.test(b.check)) throw fail(400, "check is the kernel's check id");
      if (b.claudeLogin !== undefined) throw fail(400, "a check box never gets the Claude login");
      image(b.image);
      return { container: jobName("check", `${b.check}-${randomBytes(3).toString("hex")}`, basename(String(b.out)).replace(/^out-?/, "") || "0") };
    }
    if (route === "/claude/start") {
      // The claude box is the chart's Deployment, at 0 replicas until the owner signs in (or switches back to) Claude.
      mkdirSync(claudeLoginDir, { recursive: true, mode: 0o700 });
      const path = `/apis/apps/v1/namespaces/${cluster.namespace}/deployments/claude-box`;
      const up = await kube.request("PATCH", path, { spec: { replicas: 1 } }, "application/merge-patch+json");
      if (up.status === 404) throw fail(501, "this release has no claude box (the chart's images.computer-agent-base)");
      if (up.status >= 300) throw fail(503, `starting the claude box: ${up.status}`);
      for (let n = 0; n < 60; n++) {
        const d = await kube.request<{ status?: { replicas?: number; readyReplicas?: number } }>("GET", path);
        if (d.status === 200 && d.json.status?.replicas === 1 && d.json.status.readyReplicas === 1) return { box: "claude-box", state: "started" };
        await sleep(2000);
      }
      throw fail(503, "the claude box isn't ready yet; ask again");
    }
    throw fail(404, `no route ${route}`);
  };

  return {
    call,
    /** jobs.ts: the argv that runs one attempt of an agent job (its run folder `jobDir`, its log), for the in-box command. */
    jobArgv(box: Box, run: { jobDir: string; log: string; inBox: string[]; workdir: string }) {
      const rec = readRecord(box.outDir);
      const n = Number(/^job(?:-(\d+))?$/.exec(basename(run.jobDir))?.[1] ?? 1);
      const deadlineS = cfg.timeout_minutes * 60;
      const at = `/aidenhq-out/${basename(run.jobDir)}`;
      return attempt({
        name: `${box.container}-${n}`, kind: "job", box: box.container, image: rec.image, argv: run.inBox, cwd: run.workdir, deadlineS, envFile: box.envFile, home: "/workspace/.aidenhq/home",
        roots: [
          { name: "workspace", dir: rec.workspace, at: "/workspace", out: true },
          { name: "codex-home", dir: rec.state, at: "/codex-home", out: true },
          { name: "aidenhq-out", dir: box.outDir, at: "/aidenhq-out", out: false },
          { name: "engine", dir: rec.engineDir, at: "/opt/aidenhq/engine", out: false, ro: true, exclude: ["node_modules", "dist"] },
          { name: "hooks", dir: join(dirname(box.outDir), "hooks"), at: "/opt/aidenhq/hooks", out: false, ro: true },
          // Claude Code rewrites the login when it refreshes it: it comes back with the commit like the engine home.
          ...(rec.claudeLogin ? [{ name: "claude-login", dir: claudeLoginDir, at: "/claude-login", out: true }] : []),
        ],
        events: join(run.jobDir, "events.jsonl"), eventsIn: `${at}/events.jsonl`, clones: rec.clones, log: run.log, // every attempt: `aidenhq clone --keep` keeps a clone a committed workspace already has
        resources: { cpu: "250m", memory: "1Gi", memoryLimit: "6Gi" },
      });
    },
    /** checkbox.ts: the argv that runs a check's command in its own Job. */
    checkArgv(container: string, run: { workspace: string; out: string; cwd: string; argv: string[]; envFile: string; log: string; timeoutMs: number; readOnly?: boolean }) {
      return attempt({
        name: container, kind: "check", box: container, image: image("engineer"), argv: run.argv, cwd: run.cwd, deadlineS: Math.ceil(run.timeoutMs / 1000), envFile: run.envFile, home: "/aidenhq-out/home", log: run.log,
        roots: [
          // A judged run's snapshot is read-only while it runs (the self-hosted check box's `:ro`).
          { name: "workspace", dir: run.workspace, at: "/workspace", out: false, ...(run.readOnly ? { ro: true } : {}) },
          { name: "aidenhq-out", dir: run.out, at: "/aidenhq-out", out: true },
          { name: "supply-chain", dir: join(product, "modules/ci/template/.github/supply-chain"), at: "/opt/aidenhq/supply-chain", out: false, ro: true, exclude: ["node_modules"] },
        ],
        resources: { cpu: "250m", memory: "1Gi", memoryLimit: "6Gi" },
      });
    },
    reattach,
    /** boxes.ts cloneNamed: an Engineer's clones run in its pod before the engine (aidenhq-pod), so here they are only recorded. */
    deferredExec: (async (box, argv) => {
      const repo = argv[0] === "aidenhq" && argv[1] === "clone" && argv[2] === "--keep" ? argv[3] : undefined;
      if (!repo) return { code: 1, out: "only `aidenhq clone` runs before a hosted job starts" };
      const rec = readRecord(box.outDir);
      writeFileSync(recordOf(box.outDir), JSON.stringify({ ...rec, clones: [...new Set([...rec.clones, repo])] }), { mode: 0o600 });
      return { code: 0, out: "" };
    }) as BoxExec,
  };
}
export type KubeComputers = ReturnType<typeof kubeComputers>;
