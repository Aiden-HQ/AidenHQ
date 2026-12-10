// The launcher's Runtime on Kubernetes: each `session`, `check`, `job` and `claude` box is a pod on the person's node under
// gVisor, its binds subPaths of the `data` claim. The run-scoped credential file becomes the pod's own Secret, deleted with it. A
// pod that stays Pending past PENDING_MS is deleted and reported ended with no exit code (a recoverable failure), so an
// unschedulable box never holds a computer slot.
import { chownSync, mkdirSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { LABEL } from "../../launcher/protocol.ts";
import type { KubeClient, Obj } from "./client.ts";
import { DATA_ROOT, OWNER, OWNER_LABEL, PART_LABEL, PENDING_MS, RUN_ANNOTATION, labelValue } from "./names.ts";
import { podFor, volumeSubPath } from "./pods.ts";
import { podName, RuntimeFailed, type AppStats, type Box, type Ended, type ExecStream, type LaunchInputs, type Placement, type Runtime } from "../../launcher/runtime.ts";

type KubeRuntimeOpts = {
  placement: Placement;
  registry: string;
  /** The host's apply generation, stamped on each box. */
  gen?: () => number;
  /** Where the data claim is mounted in the host (tests: a temporary folder). */
  dataRoot?: string;
  /** While the instance is held (paused, upgrading, offboarded) no box starts. */
  held?: () => Promise<boolean>;
  /** The launcher's stop grace (its LAUNCHER_STOP_GRACE_S), set on each box pod at creation. */
  graceS?: number;
  /** How often `ended()` reads the box pods. */
  pollMs?: number;
  now?: () => number;
};

const envSecretOf = (pod: string) => `${pod}-env`;
const parseEnvFile = (text: string) => Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const statusOf = (p: Obj) => p.status?.containerStatuses?.[0];
const exitOf = (p: Obj): number | null => {
  const t = statusOf(p)?.state?.terminated;
  return typeof t?.exitCode === "number" ? t.exitCode : p.status?.phase === "Succeeded" ? 0 : null;
};
const boxes = { [OWNER_LABEL]: OWNER, [PART_LABEL]: "box" };

function boxOf(p: Obj): Box {
  const a = p.metadata.annotations ?? {};
  const phase = p.status?.phase;
  const done = phase === "Succeeded" || phase === "Failed";
  const st = statusOf(p);
  return {
    name: a[RUN_ANNOTATION] ?? p.metadata.name,
    cid: p.metadata.uid ?? p.metadata.name,
    id: a[LABEL.sandbox] ?? "",
    gen: Number(a[LABEL.gen] ?? 0),
    kind: a[LABEL.kind] ?? "",
    deadline: a["aidenhq.deadline"] ? Number(a["aidenhq.deadline"]) : null,
    tag: a["aidenhq.tag"] ?? null,
    config: a["aidenhq.config"] ?? null,
    image: a["aidenhq.image"] ?? null,
    service: a["aidenhq.service"] ?? null,
    // An accepted pod still Pending (scheduling, an image pull) is a launch in progress: the Pending deadline decides, not a retry.
    state: done ? "exited" : "running",
    exitCode: done ? exitOf(p) : null,
    oom: st?.state?.terminated?.reason === "OOMKilled",
    restarts: st?.restartCount ?? 0,
    startedAt: st?.state?.running?.startedAt ?? st?.state?.terminated?.startedAt ?? null,
    finishedAt: st?.state?.terminated?.finishedAt ?? null,
  };
}

export function kubeRuntime(k: KubeClient, o: KubeRuntimeOpts): Runtime {
  const root = o.dataRoot ?? DATA_ROOT;
  const now = o.now ?? Date.now;
  const reported = new Set<string>();

  // A named volume's folder exists, owned by the box's user, before the pod starts (the kubelet would make it root's).
  const prepare = (i: LaunchInputs) => {
    const [uid, gid] = (i.user ?? "0:0").split(":").map(Number);
    for (const v of i.volumes) {
      const dir = join(root, volumeSubPath(v.name));
      mkdirSync(dir, { recursive: true });
      if (process.getuid?.() === 0) chownSync(dir, uid ?? 0, gid ?? uid ?? 0);
    }
  };

  return {
    // Every pod runs under gVisor: an untrusted app's requirement holds everywhere here.
    runtimeClass: "runsc",
    networks: false,
    async start(i) {
      if (await o.held?.()) throw new RuntimeFailed("the instance is held (paused, upgrading or offboarded): no box starts until it resumes");
      const pod = podName(i.name);
      const envSecret = i.envFile ? envSecretOf(pod) : undefined;
      const spec = podFor(i, { placement: o.placement, gen: o.gen?.() ?? 0, registry: o.registry, ...(o.graceS ? { graceS: o.graceS } : {}), ...(envSecret ? { envSecret } : {}) });
      prepare(i);
      if (envSecret && i.envFile) {
        await k.delete("secrets", envSecret);
        await k.create("secrets", { apiVersion: "v1", kind: "Secret", metadata: { name: envSecret, labels: { ...spec.metadata.labels } }, type: "Opaque", stringData: parseEnvFile(readFileSync(i.envFile, "utf8")) });
      }
      await k.create("pods", spec);
    },
    async list(sandbox) {
      const sel = sandbox && labelValue(sandbox) !== null ? { ...boxes, [LABEL.sandbox]: sandbox } : boxes;
      return (await k.list("pods", sel)).filter((p) => !sandbox || p.metadata.annotations?.[LABEL.sandbox] === sandbox).map(boxOf);
    },
    async remove(name) {
      const pod = podName(name);
      await k.delete("pods", pod, { graceSeconds: 0 });
      await k.delete("secrets", envSecretOf(pod));
      reported.delete(pod);
    },
    // Ends the box but keeps its pod (its exit, finish time and logs are read after): the kubelet stops it at its deadline, with the
    // grace the pod was created with (`graceS`).
    async stop(name) {
      const p = await k.get("pods", podName(name));
      if (!p || p.status?.phase === "Succeeded" || p.status?.phase === "Failed") return;
      const started = Date.parse(p.status?.containerStatuses?.[0]?.state?.running?.startedAt ?? p.metadata.creationTimestamp ?? new Date(now()).toISOString());
      const deadline = Math.max(1, Math.ceil((now() - started) / 1000));
      await k.replace("pods", { ...p, spec: { ...p.spec, activeDeadlineSeconds: deadline } });
    },
    async exec(name, cmd, x): Promise<ExecStream> {
      const env = Object.entries(x.env ?? {}).map(([a, b]) => `${a}=${b}`);
      const io = await k.exec(podName(name), env.length ? ["env", ...env, ...cmd] : cmd, { ...(x.stdin ? { stdin: true } : {}), ...(x.tty ? { tty: true } : {}) });
      return {
        stdin: io.stdin ? Writable.fromWeb(io.stdin) : new Writable({ write: (_c, _e, cb) => cb() }),
        // as: a web stream of bytes, which Node's typings name by its own ReadableStream type
        stdout: Readable.fromWeb(io.stdout as never),
        // as: the same
        stderr: Readable.fromWeb(io.stderr as never),
        exit: io.exit,
        kill: () => io.close(),
      };
    },
    logs: (name, x) => k.logs(podName(name), { follow: x.follow, ...(x.since !== undefined ? { sinceSeconds: Math.max(1, Math.floor((now() - x.since) / 1000)) } : {}), ...(x.tail !== undefined ? { tailLines: x.tail } : {}) }),
    // No metrics API in the namespace: Platform's Alloy scrapes the boxes' usage.
    stats: async (): Promise<Record<string, AppStats>> => ({}),
    async resolveDigest(ref) {
      const at = ref.indexOf("@sha256:");
      if (at < 0) throw new Error(`${ref} is not pinned by digest: hosted runs only digests`);
      return ref.slice(at + 1);
    },
    async *ended(signal) {
      while (!signal?.aborted) {
        for (const p of await k.list("pods", boxes)) {
          const pod = p.metadata.name;
          if (reported.has(pod)) continue;
          const b = boxOf(p);
          const ended: Ended = { name: b.name, id: b.id, gen: b.gen, kind: b.kind, exitCode: b.exitCode };
          const phase = p.status?.phase;
          if (phase === "Succeeded" || phase === "Failed") {
            reported.add(pod);
            yield ended;
          } else if (phase === "Pending" && now() - Date.parse(p.metadata.creationTimestamp ?? new Date(now()).toISOString()) > PENDING_MS) {
            // Unschedulable (a full node, a missing image): the run fails as recoverable, and the slot is free again.
            await k.delete("pods", pod, { graceSeconds: 0 });
            await k.delete("secrets", envSecretOf(pod));
            reported.add(pod);
            yield { ...ended, exitCode: null };
          }
        }
        await Bun.sleep(o.pollMs ?? 2_000);
      }
    },
    async disk() {
      mkdirSync(root, { recursive: true });
      const s = statfsSync(root);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    },
    // Nothing is warmed on a node the host does not own: the kubelet pulls each image from the registry at start.
    images: async () => [],
  };
}
