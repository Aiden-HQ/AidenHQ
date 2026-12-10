// Pod specs: one placement rule stamped on every pod the host makes (boxes, release services, one-shot pods), and a box's pod
// built from the launcher's structured inputs. A bind is a subPath of the person's `data` claim at the same layout as on a
// server; a named volume is a folder under `volumes/`; nothing else of the node is reachable.
import { posix } from "node:path";
import { BOX_ROLE, COMPONENT_LABEL, DATA_CLAIM, DATA_ROOT, GEN_LABEL, ROLE_LABEL, NAME_LABEL, NET_LABEL, OWNER, OWNER_LABEL, PART_LABEL, RUN_ANNOTATION, dnsLabel, labelValue } from "./names.ts";
import { podName, type LaunchInputs, type Placement } from "../../launcher/runtime.ts";
import type { Obj } from "./client.ts";

type PodOpts = { placement: Placement; gen: number; registry: string; /** A stop's grace, fixed at creation (a running pod's cannot change). */ graceS?: number };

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

/** The labels every host-created object carries. */
export const owned = (name: string, part: "release" | "box" | "oneshot", gen: number, extra: Record<string, string> = {}): Record<string, string> => ({
  [OWNER_LABEL]: OWNER, [GEN_LABEL]: String(gen), [PART_LABEL]: part, [NAME_LABEL]: dnsLabel(name),
  ...(part === "box" ? { [ROLE_LABEL]: BOX_ROLE } : { [COMPONENT_LABEL]: part === "release" ? dnsLabel(name) : "oneshot" }),
  ...extra,
});

/** A path on the data claim, relative to its root; a path outside it is refused (a box reaches nothing else of the node). */
export function subPathOf(source: string): string {
  const n = posix.normalize(source);
  if (n !== DATA_ROOT && !n.startsWith(`${DATA_ROOT}/`)) throw new Error(`${source} is outside the install's data (${DATA_ROOT}): a box mounts nothing else`);
  return posix.relative(DATA_ROOT, n);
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

const user = (u: string | null) => {
  if (!u) return {};
  const [uid, gid] = u.split(":").map(Number);
  return { runAsUser: uid, runAsGroup: gid ?? uid, runAsNonRoot: uid !== 0 };
};

const KINDS_HERE = new Set(["session", "check", "job", "claude"]);

/** The pod of one box. `build`, `app` and `runner` are not on this host yet. */
export function podFor(i: LaunchInputs, o: PodOpts & { envSecret?: string }): Obj {
  const kind = i.labels["aidenhq.kind"] ?? "";
  if (!KINDS_HERE.has(kind)) throw new Error(`${kind || "this kind of"} box is not on this host yet`);
  const name = podName(i.name);
  const mounts = [
    // Pod DNS is the kubelet's: a server's resolver file is not mounted.
    ...i.binds.filter((b) => b.target !== "/etc/resolv.conf").map((b) => ({ name: "data", mountPath: b.target, subPath: subPathOf(b.source), readOnly: b.readOnly })),
    ...i.volumes.map((v) => ({ name: "data", mountPath: v.target, subPath: volumeSubPath(v.name), readOnly: v.readOnly })),
    ...i.tmpfs.map((t, n) => ({ name: `tmp-${n}`, mountPath: t.split(":")[0] ?? t })),
    ...(i.resources.shm ? [{ name: "shm", mountPath: "/dev/shm" }] : []),
  ];
  // A label value Kubernetes refuses (a comma list) is kept as an annotation only.
  const labels = Object.fromEntries(Object.entries(i.labels).flatMap(([k, v]) => (labelValue(v) !== null ? [[k, v]] : [])));
  const caps = { drop: i.capDrop.length ? i.capDrop : ["ALL"], ...(i.capAdd.length ? { add: i.capAdd } : {}) };
  const container = {
    name: "box",
    image: rewriteImage(i.image, o.registry),
    ...(i.entrypoint ? { command: i.entrypoint } : {}),
    ...(i.command.length ? { args: i.command } : {}),
    ...(i.workdir ? { workingDir: i.workdir } : {}),
    env: Object.entries(i.env).map(([n, value]) => ({ name: n, value })),
    ...(o.envSecret ? { envFrom: [{ secretRef: { name: o.envSecret } }] } : {}),
    volumeMounts: mounts,
    resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: String(i.resources.cpus), memory: `${i.resources.memoryMb}Mi` } },
    securityContext: { ...user(i.user), readOnlyRootFilesystem: i.readOnly, allowPrivilegeEscalation: !i.securityOpts.includes("no-new-privileges"), capabilities: caps },
  };
  // `name:address` entries the box resolves without DNS.
  const hostAliases = i.hosts.map((h) => ({ hostnames: [h.slice(0, h.lastIndexOf(":"))], ip: h.slice(h.lastIndexOf(":") + 1) }));
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, labels: { ...labels, ...owned(name, "box", o.gen, { [NET_LABEL]: dnsLabel(i.network) }) }, annotations: { ...i.labels, [RUN_ANNOTATION]: i.name } },
    spec: placed(
      {
        restartPolicy: "Never",
        ...(o.graceS ? { terminationGracePeriodSeconds: o.graceS } : {}),
        containers: [container],
        ...(hostAliases.length ? { hostAliases } : {}),
        volumes: [
          { name: "data", persistentVolumeClaim: { claimName: DATA_CLAIM } },
          ...i.tmpfs.map((_, n) => ({ name: `tmp-${n}`, emptyDir: { medium: "Memory" } })),
          ...(i.resources.shm ? [{ name: "shm", emptyDir: { medium: "Memory", sizeLimit: "1Gi" } }] : []),
        ],
      },
      o.placement,
    ),
  };
}
