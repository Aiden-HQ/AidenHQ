// The launcher's Runtime on Kubernetes: each `session`, `check`, `job`, `claude` and `runner` box is a pod on the person's node
// under gVisor, its binds subPaths of the `data` claim. The run-scoped credential file becomes the pod's own Secret, deleted with
// it. A pod that stays Pending past PENDING_MS is deleted and reported ended with no exit code (a recoverable failure), so an
// unschedulable box never holds a computer slot. Apps are Deployments (apps.ts); app images go to the platform's build broker
// (builds.ts).
import { chownSync, mkdirSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { containerName, LABEL } from "../../launcher/protocol.ts";
import type { KubeClient, Obj } from "./client.ts";
import { DATA_ROOT, OWNER, OWNER_LABEL, PART_LABEL, PENDING_MS, RUN_ANNOTATION, labelValue } from "./names.ts";
import { boxImage, memoryMbOf, mountingOf, podFor, runnerPod, volumeSubPath } from "./pods.ts";
import { kubeVolumes } from "./volumes.ts";
import { podName, RuntimeFailed, type AppStats, type Box, type Ended, type ExecStream, type LaunchInputs, type Placement, type Runtime } from "../../launcher/runtime.ts";
import { startFile } from "../../launcher/runner.ts";
import { kubeApps } from "./apps.ts";
import { kubeAppBuilds, type Broker } from "./builds.ts";
import { registryDigest } from "./registry.ts";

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
  /** The platform's build broker; absent, app images are refused. */
  broker?: Broker;
  /** The registry lookups (tests answer them themselves). */
  fetch?: typeof fetch;
  /** An app's health look (tests answer it themselves). */
  probe?: (url: string) => Promise<boolean>;
  /** The host's memory of a user name's ids in an image (by digest). */
  ids?: { get(key: string): Promise<string | undefined>; set(key: string, ids: string): Promise<void> };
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
    config: a["aidenhq.config"] ?? null,
    image: a["aidenhq.image"] ?? null,
    service: a["aidenhq.service"] ?? null,
    // An accepted pod still Pending (scheduling, an image pull) is a launch in progress: the Pending deadline decides, not a retry.
    state: done ? "exited" : "running",
    exitCode: done ? exitOf(p) : null,
    oom: st?.state?.terminated?.reason === "OOMKilled",
    memoryMb: memoryMbOf(p.spec),
    restarts: st?.restartCount ?? 0,
    startedAt: st?.state?.running?.startedAt ?? st?.state?.terminated?.startedAt ?? null,
    finishedAt: st?.state?.terminated?.finishedAt ?? null,
  };
}

export function kubeRuntime(k: KubeClient, o: KubeRuntimeOpts): Runtime {
  const root = o.dataRoot ?? DATA_ROOT;
  const now = o.now ?? Date.now;
  const reported = new Set<string>();
  const apps = kubeApps(k, { placement: o.placement, registry: o.registry, dataRoot: root, ...(o.gen ? { gen: o.gen } : {}), ...(o.held ? { held: o.held } : {}), ...(o.probe ? { probe: o.probe } : {}), ...(o.ids ? { ids: o.ids } : {}), ...(o.pollMs ? { pollMs: o.pollMs } : {}) });
  const volumes = kubeVolumes(k, { placement: o.placement, registry: o.registry, dataRoot: root, ...(o.gen ? { gen: o.gen } : {}), ...(o.held ? { held: o.held } : {}), ...(o.pollMs ? { pollMs: o.pollMs } : {}) });
  const state = join(root, "launcher");
  const noBroker = { submit: async () => Promise.reject(new Error("this install has no build broker (the chart's builds.brokerUrl): images are not built here")), get: async () => Promise.reject(new Error("no build broker")) } satisfies Broker;
  const broker = o.broker ?? noBroker;
  const appBuilds = kubeAppBuilds({ state, broker, ...(o.held ? { held: o.held } : {}), now, ...(o.pollMs ? { pollMs: o.pollMs } : {}) });
  // A box's pod: its own name, else (an app's box) its generation's pod.
  const podOfName = async (name: string) => ((await k.get("pods", podName(name))) ? podName(name) : await apps.podOf(name));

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
      const spec = podFor(i, { placement: o.placement, gen: o.gen?.() ?? 0, registry: o.registry, dataRoot: root, ...(o.graceS ? { graceS: o.graceS } : {}), ...(envSecret ? { envSecret } : {}) });
      await volumes.mounting(i.volumes.map((v) => v.name), async () => {
        prepare(i);
        if (envSecret && i.envFile) {
          await k.delete("secrets", envSecret);
          await k.create("secrets", { apiVersion: "v1", kind: "Secret", metadata: { name: envSecret, labels: { ...spec.metadata.labels } }, type: "Opaque", stringData: parseEnvFile(readFileSync(i.envFile, "utf8")) });
        }
        await k.create("pods", spec);
      });
    },
    async list(sandbox) {
      const sel = sandbox && labelValue(sandbox) !== null ? { ...boxes, [LABEL.sandbox]: sandbox } : boxes;
      const pods = (await k.list("pods", sel)).filter((p) => !sandbox || p.metadata.annotations?.[LABEL.sandbox] === sandbox).map(boxOf);
      return [...pods, ...(await apps.boxes(sandbox))];
    },
    async remove(name) {
      if (await apps.deployment(name)) return apps.remove(name);
      const pod = podName(name);
      await k.delete("pods", pod, { graceSeconds: 0 });
      await k.delete("secrets", envSecretOf(pod));
      await k.delete("secrets", `${pod}-start`);
      reported.delete(pod);
    },
    // Ends the box but keeps its pod (its exit, finish time and logs are read after): the kubelet stops it at its deadline, with the
    // grace the pod was created with (`graceS`).
    async stop(name) {
      if (await apps.deployment(name)) return apps.stop(name);
      const p = await k.get("pods", podName(name));
      if (!p || p.status?.phase === "Succeeded" || p.status?.phase === "Failed") return;
      const started = Date.parse(p.status?.containerStatuses?.[0]?.state?.running?.startedAt ?? p.metadata.creationTimestamp ?? new Date(now()).toISOString());
      const deadline = Math.max(1, Math.ceil((now() - started) / 1000));
      await k.replace("pods", { ...p, spec: { ...p.spec, activeDeadlineSeconds: deadline } });
    },
    async exec(name, cmd, x): Promise<ExecStream> {
      const env = Object.entries(x.env ?? {}).map(([a, b]) => `${a}=${b}`);
      const pod = await podOfName(name);
      if (!pod) throw new RuntimeFailed(`${name} has no pod`);
      // A box just started is still scheduled or pulled: `ended()` deletes one Pending too long.
      for (let p = await k.get("pods", pod); p?.status?.phase === "Pending"; p = await k.get("pods", pod)) await Bun.sleep(o.pollMs ?? 500);
      const io = await k.exec(pod, env.length ? ["env", ...env, ...cmd] : cmd, { ...(x.stdin ? { stdin: true } : {}), ...(x.tty ? { tty: true } : {}) });
      // as: a web stream of bytes, which Node's typings name by its own ReadableStream type
      const node = (w: ReadableStream<Uint8Array>) => Readable.fromWeb(w as never);
      const stdout = node(io.stdout), stderr = node(io.stderr);
      return {
        stdin: io.stdin ? Writable.fromWeb(io.stdin) : new Writable({ write: (_c, _e, cb) => cb() }),
        stdout,
        stderr,
        // As a child process's `close`: the exit is told once its output was read.
        exit: io.exit.then(async (code) => {
          await Promise.allSettled([stdout, stderr].map((r) => finished(r.resume())));
          return code;
        }),
        kill: () => io.close(),
      };
    },
    async *logs(name, x) {
      const pod = await podOfName(name);
      if (!pod) return;
      yield* k.logs(pod, { follow: x.follow, ...(x.since !== undefined ? { sinceSeconds: Math.max(1, Math.floor((now() - x.since) / 1000)) } : {}), ...(x.tail !== undefined ? { tailLines: x.tail } : {}) });
    },
    // No metrics API in the namespace: Platform's Alloy scrapes the boxes' usage.
    stats: async (): Promise<Record<string, AppStats>> => ({}),
    // A tag (a compose service's pulled image) resolved at its registry; a pinned reference is its own.
    resolveDigest: (ref) => registryDigest(ref, o.fetch),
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
            await k.delete("secrets", `${pod}-start`);
            reported.add(pod);
            yield { ...ended, exitCode: null };
          }
        }
        await Bun.sleep(o.pollMs ?? 2_000);
      }
    },
    // A pod's name carries its generation: runs name it, never its uid.
    async inspect(name) {
      const c = mountingOf((await k.get("pods", podName(name)))?.spec);
      if (!c) return undefined;
      const mounts = c.data.map((m) => ({ source: m.subPath.startsWith("volumes/") ? m.subPath.slice("volumes/".length) : join(root, m.subPath), target: m.target }));
      return { id: name, image: c.image, imageId: c.image, mounts };
    },
    imageId: async (ref) => boxImage(ref, o.registry),
    volumes,
    async disk() {
      mkdirSync(root, { recursive: true });
      const s = statfsSync(root);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    },
    // Nothing is warmed on a node the host does not own: the kubelet pulls each image from the registry at start.
    images: async () => [],
    apps,
    appBuilds,
    runners: {
      async start(id, gen, spec, image) {
        if (await o.held?.()) throw new RuntimeFailed("the instance is held (paused, upgrading or offboarded): no runner starts until it resumes");
        const run = containerName(id, gen);
        const name = podName(run);
        const secret = `${name}-start`;
        await k.delete("secrets", secret);
        await k.create("secrets", { apiVersion: "v1", kind: "Secret", metadata: { name: secret, labels: { [OWNER_LABEL]: OWNER } }, type: "Opaque", stringData: { runner: startFile(spec) } });
        // A pod that is never made leaves no start file behind.
        await k.create("pods", runnerPod({ name, run, id, gen, image, config: spec.config, secret, placement: o.placement, registry: o.registry, hostGen: o.gen?.() ?? 0 })).catch(async (e: unknown) => {
          await k.delete("secrets", secret);
          throw e;
        });
      },
      // Busy while it runs a job (Runner.Worker); a runner the API can't read is busy, so a job is never cancelled on a guess.
      async busy(name) {
        try {
          const io = await k.exec(podName(name), ["ps", "-eo", "args"], { container: "runner" });
          let out = "";
          for await (const c of io.stdout) out += new TextDecoder().decode(c);
          return (await io.exit) !== 0 || /Runner\.Worker/.test(out);
        } catch {
          return true;
        }
      },
    },
    // The gate's Service address: a page canary's browser names the gate by it, never by DNS it may not use.
    async canaryHosts() {
      const ip = (await k.get("services", "gate"))?.spec?.clusterIP;
      if (!ip || ip === "None") throw new RuntimeFailed("the gate has no Service address yet");
      return [`gate:${ip}`];
    },
  };
}
