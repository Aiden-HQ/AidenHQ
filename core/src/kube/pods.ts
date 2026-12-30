// Pod specs: one placement rule stamped on every pod the host makes (boxes, release services, one-shot pods), and a box's pod
// built from the launcher's structured inputs. A bind is a subPath of the person's `data` claim at the same layout as on a
// server; a named volume is a folder under `volumes/`; nothing else of the node is reachable.
import { posix } from "node:path";
import { z } from "zod";
import { BOX_ROLE, CANARY_ROLE, RUNNER_ROLE, VOLUME_ROLE, COMPONENT_LABEL, DATA_CLAIM, DATA_ROOT, GEN_LABEL, ROLE_LABEL, NAME_LABEL, NET_LABEL, OWNER, OWNER_LABEL, PART_LABEL, RUN_ANNOTATION, dnsLabel, labelValue } from "./names.ts";
import { podName, SCRIPT_INPUT, type LaunchInputs, type Placement, type VolumeScript } from "../../launcher/runtime.ts";
import type { Obj } from "./client.ts";
import { START_FILE } from "../../launcher/runner.ts";
import { LABEL } from "../../launcher/protocol.ts";

type PodOpts = { placement: Placement; gen: number; registry: string; /** Where the data claim is mounted in the host (tests: a temporary folder). */ dataRoot?: string; /** A stop's grace, fixed at creation (a running pod's cannot change). */ graceS?: number };

/** Every tenant pod: the ComputeClass, gVisor, required affinity to the host's node, no service-account token, no service links. */
export function placed(spec: Record<string, unknown>, p: Placement): Record<string, unknown> {
  return {
    ...spec,
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    runtimeClassName: p.runtimeClass,
    ...(p.class ? { nodeSelector: { "cloud.google.com/compute-class": p.class } } : {}),
    ...(p.tolerations.length ? { tolerations: p.tolerations } : {}),
    affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: "kubernetes.io/hostname", operator: "In", values: [p.node] }] }] } } },
  };
}

/** A Deployment with these annotations on its pod template: a change rolls its pod (a restart, a forced recreate). */
export function annotated(d: Obj, annotations: Record<string, string>): Obj {
  const t = d.spec?.template ?? {};
  return { ...d, spec: { ...d.spec, template: { ...t, metadata: { ...t.metadata, annotations: { ...t.metadata?.annotations, ...annotations } } } } };
}

/** The labels every host-created object carries. An app's objects and the routes carry their own role, never a component. */
export const owned = (name: string, part: "release" | "box" | "oneshot" | "volume" | "app" | "route", gen: number, extra: Record<string, string> = {}): Record<string, string> => ({
  [OWNER_LABEL]: OWNER, [GEN_LABEL]: String(gen), [PART_LABEL]: part, [NAME_LABEL]: dnsLabel(name),
  ...(part === "box" ? { [ROLE_LABEL]: BOX_ROLE } : part === "release" || part === "oneshot" ? { [COMPONENT_LABEL]: part === "release" ? dnsLabel(name) : "oneshot" } : {}),
  ...extra,
});

/** A path on the data claim, relative to its root; a path outside it is refused (a box reaches nothing else of the node). */
export function subPathOf(source: string, root = DATA_ROOT): string {
  const n = posix.normalize(source);
  if (n !== root && !n.startsWith(`${root}/`)) throw new Error(`${source} is outside the install's data (${root}): a box mounts nothing else`);
  return posix.relative(root, n);
}
/** A Docker named volume's folder on the data claim. */
export const volumeSubPath = (name: string) => `volumes/${dnsLabel(name)}`;

/** An image reference moved to the platform's registry prefix, pinned by its digest (`registry` empty: unchanged). */
export function rewriteImage(ref: string, registry: string): string {
  if (!registry) return ref;
  const at = ref.indexOf("@sha256:");
  if (at < 0) throw new Error(`${ref} is not pinned by digest: hosted runs only digests`);
  const repo = ref.slice(0, at).replace(/^[^/]+\.[^/]+\//, "").replace(/^docker\.io\//, "");
  return `${registry.replace(/\/$/, "")}/${repo}${ref.slice(at)}`;
}

/** A box's or an app's image: the release's own (ghcr.io/aiden-hq) moved to the registry prefix; any other (an app's public
 * image, an image the build broker pushed) is pulled as it is named. */
export const boxImage = (ref: string, registry: string): string => (ref.startsWith(OFFICIAL) ? rewriteImage(ref, registry) : ref);
const OFFICIAL = "ghcr.io/aiden-hq/";

const MEM_UNITS: Record<string, number> = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6 };
const PodMemory = z.object({
  containers: z.array(
    z.object({
      resources: z.object({ limits: z.object({ memory: z.string().optional() }).optional() }).optional(),
    }),
  ),
});

/** A pod's first container memory limit in MiB, from its Kubernetes quantity (`8192Mi`, `8Gi`, or plain bytes); null when none is declared or read. */
export function memoryMbOf(podSpec: Record<string, unknown> | undefined): number | null {
  const parsed = PodMemory.safeParse(podSpec);
  const limit = parsed.success ? parsed.data.containers[0]?.resources?.limits?.memory : undefined;
  const m = limit === undefined ? null : /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|Pi|Ei)?$/.exec(limit.trim());
  if (!m?.[1]) return null;
  const mb = (Number(m[1]) * (m[2] ? (MEM_UNITS[m[2]] ?? 1) : 1)) / 1024 / 1024;
  return Number.isFinite(mb) && mb >= 1 ? Math.round(mb) : null;
}

const Mounting = z.object({ containers: z.array(z.object({ image: z.string(), volumeMounts: z.array(z.object({ name: z.string(), mountPath: z.string(), subPath: z.string().optional() })).default([]) })) });

/** A pod's first container: its image, and the folders of the data claim it mounts. */
export function mountingOf(podSpec: Record<string, unknown> | undefined): { image: string; data: { subPath: string; target: string }[] } | undefined {
  const parsed = Mounting.safeParse(podSpec);
  const c = parsed.success ? parsed.data.containers[0] : undefined;
  return c && { image: c.image, data: c.volumeMounts.flatMap((m) => (m.name === "data" && m.subPath !== undefined ? [{ subPath: m.subPath, target: m.mountPath }] : [])) };
}

const user = (u: string | null) => {
  if (!u) return {};
  const [uid, gid] = u.split(":").map(Number);
  return { runAsUser: uid, runAsGroup: gid ?? uid, runAsNonRoot: uid !== 0 };
};

const KINDS_HERE = new Set(["session", "check", "job", "claude"]);

/** The box's role and network labels: a page canary's browser (its own network on a server) reaches only the gate's pass door;
 * every other box is a job. */
function roleOf(network: string): Record<string, string> {
  if (network.startsWith("aidenhq-canary-")) return { [ROLE_LABEL]: CANARY_ROLE, [NET_LABEL]: "canary" };
  return { [ROLE_LABEL]: BOX_ROLE, [NET_LABEL]: dnsLabel(network) };
}

/** The data-claim mounts of a launch: its binds as subPaths (a server's resolver file left out) and its named volumes. */
function dataMounts(i: LaunchInputs, root?: string): Record<string, unknown>[] {
  return [
    // Pod DNS is the kubelet's: a server's resolver file is not mounted.
    ...i.binds.filter((b) => b.target !== "/etc/resolv.conf").map((b) => ({ name: "data", mountPath: b.target, subPath: subPathOf(b.source, root), readOnly: b.readOnly })),
    ...i.volumes.map((v) => ({ name: "data", mountPath: v.target, subPath: volumeSubPath(v.name), readOnly: v.readOnly })),
  ];
}

/** One launch's container (named `name`) and the in-memory volumes it needs beside the data claim. */
export function containerOf(i: LaunchInputs, o: { name: string; registry: string; envSecret?: string; mounts: Record<string, unknown>[] }): { container: Record<string, unknown>; volumes: Record<string, unknown>[] } {
  const mounts = [...o.mounts, ...i.tmpfs.map((t, n) => ({ name: `tmp-${n}`, mountPath: t.split(":")[0] ?? t })), ...(i.resources.shm ? [{ name: "shm", mountPath: "/dev/shm" }] : [])];
  const caps = { drop: i.capDrop.length ? i.capDrop : ["ALL"], ...(i.capAdd.length ? { add: i.capAdd } : {}) };
  return {
    container: {
      name: o.name,
      image: boxImage(i.image, o.registry),
      ...(i.entrypoint ? { command: i.entrypoint } : {}),
      ...(i.command.length ? { args: i.command } : {}),
      ...(i.workdir ? { workingDir: i.workdir } : {}),
      env: Object.entries(i.env).map(([n, value]) => ({ name: n, value })),
      ...(o.envSecret ? { envFrom: [{ secretRef: { name: o.envSecret } }] } : {}),
      volumeMounts: mounts,
      resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: String(i.resources.cpus), memory: `${i.resources.memoryMb}Mi` } },
      securityContext: { ...user(i.user), readOnlyRootFilesystem: i.readOnly, allowPrivilegeEscalation: !i.securityOpts.includes("no-new-privileges"), capabilities: caps },
    },
    volumes: [...i.tmpfs.map((_, n) => ({ name: `tmp-${n}`, emptyDir: { medium: "Memory" } })), ...(i.resources.shm ? [{ name: "shm", emptyDir: { medium: "Memory", sizeLimit: "1Gi" } }] : [])],
  };
}

/** The launch's labels Kubernetes accepts (a comma list is kept as an annotation only). */
export const keptLabels = (labels: Record<string, string>) => Object.fromEntries(Object.entries(labels).flatMap(([k, v]) => (labelValue(v) !== null ? [[k, v]] : [])));

/** The pod of one box. An app is the host's own (Deployments); a runner is runnerPod. */
export function podFor(i: LaunchInputs, o: PodOpts & { envSecret?: string }): Obj {
  const kind = i.labels["aidenhq.kind"] ?? "";
  if (!KINDS_HERE.has(kind)) throw new Error(`${kind || "this kind of"} box is not started as a pod`);
  const name = podName(i.name);
  const { container, volumes } = containerOf(i, { name: "box", registry: o.registry, mounts: dataMounts(i, o.dataRoot), ...(o.envSecret ? { envSecret: o.envSecret } : {}) });
  // `name:address` entries the box resolves without DNS.
  const hostAliases = i.hosts.map((h) => ({ hostnames: [h.slice(0, h.lastIndexOf(":"))], ip: h.slice(h.lastIndexOf(":") + 1) }));
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, labels: { ...keptLabels(i.labels), ...owned(name, "box", o.gen, roleOf(i.network)) }, annotations: { ...i.labels, [RUN_ANNOTATION]: i.name } },
    spec: placed(
      {
        restartPolicy: "Never",
        ...(o.graceS ? { terminationGracePeriodSeconds: o.graceS } : {}),
        containers: [container],
        ...(hostAliases.length ? { hostAliases } : {}),
        volumes: [{ name: "data", persistentVolumeClaim: { claimName: DATA_CLAIM } }, ...volumes],
      },
      o.placement,
    ),
  };
}

/** A short script on one named volume: the box's user with no capability, that volume and the script's input alone, no network. */
export function scriptPod(s: VolumeScript, o: PodOpts & { pod: string }): Obj {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: o.pod, labels: owned(o.pod, "volume", o.gen, { [ROLE_LABEL]: VOLUME_ROLE }), annotations: { [RUN_ANNOTATION]: s.name } },
    spec: placed(
      {
        restartPolicy: "Never",
        // Ends by itself when the host that made it is gone.
        activeDeadlineSeconds: Math.ceil(s.timeoutMs / 1000),
        containers: [
          {
            name: "script",
            image: boxImage(s.image, o.registry),
            command: ["sh", "-c", s.script, "sh", ...(s.args ?? [])],
            volumeMounts: [
              { name: "data", mountPath: s.target, subPath: volumeSubPath(s.volume) },
              ...(s.input ? [{ name: "data", mountPath: SCRIPT_INPUT, subPath: subPathOf(s.input, o.dataRoot), readOnly: true }] : []),
            ],
            resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "1", memory: "1Gi" } },
            securityContext: { ...user(s.user), allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
          },
        ],
        volumes: [{ name: "data", persistentVolumeClaim: { claimName: DATA_CLAIM } }],
      },
      o.placement,
    ),
  };
}

/**
 * A CI runner's pod (core/modules/ci/runner): the release's runner image, as a server's runner container (no capability, no
 * mount of the install, no token, 8 GiB, 4 CPUs). Its start file reaches it alone: an init container copies it from the run's own
 * Secret into an in-memory folder at /opt/aidenhq/start, where the entrypoint reads and deletes it before it registers.
 */
export function runnerPod(o: { name: string; run: string; id: string; gen: number; image: string; config: string; secret: string; placement: Placement; registry: string; hostGen: number }): Obj {
  const image = boxImage(o.image, o.registry);
  const labels = { [LABEL.sandbox]: o.id, [LABEL.gen]: String(o.gen), [LABEL.kind]: "runner" };
  const annotations = { ...labels, "aidenhq.config": o.config, "aidenhq.image": o.image, [RUN_ANNOTATION]: o.run };
  const locked = { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } };
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: o.name, labels: { ...keptLabels(labels), ...owned(o.name, "box", o.hostGen, { [ROLE_LABEL]: RUNNER_ROLE }) }, annotations },
    spec: placed(
      {
        restartPolicy: "Never",
        initContainers: [{ name: "start", image, command: ["cp", "/run/start-file/runner", START_FILE], volumeMounts: [{ name: "start-file", mountPath: "/run/start-file", readOnly: true }, { name: "start", mountPath: "/opt/aidenhq/start" }], resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "64Mi" } }, securityContext: locked }],
        containers: [{ name: "runner", image, command: ["/opt/aidenhq/start.sh"], volumeMounts: [{ name: "start", mountPath: "/opt/aidenhq/start" }], resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { cpu: "4", memory: "8Gi" } }, securityContext: locked }],
        volumes: [{ name: "start-file", secret: { secretName: o.secret, defaultMode: 0o444 } }, { name: "start", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }],
      },
      o.placement,
    ),
  };
}
