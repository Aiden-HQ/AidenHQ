// One attempt of an agent job or a check as a Kubernetes Job (hosted): its deterministic name and its manifest. The pod gets
// no Secret, volume claim, host path or service-account token: only empty folders the in-pod bootstrap (aidenhq-pod) fills
// through the kernel's files API with the attempt's files token, and the gVisor runtime class the chart names. It runs in the
// instance's own namespace under labels of its own (aidenhq.ai/job, never the instance's), so the chart's network policy can
// hold it to the kernel's box port and the Internet.
import type { KubeObject } from "./client.ts";

/** The chart's settings for jobs, as the kernel's env carries them (deploy/helm/aidenhq templates/kernel.yaml). */
export type Cluster = {
  namespace: string; instance: string; runtimeClassName?: string;
  nodeSelector?: Record<string, string>; tolerations?: unknown[]; labels: Record<string, string>;
  /** The release's image digests by name (`computer-engineer` …). */
  images: Record<string, string>;
  /** The kernel's box listener as a job pod reaches it (http://kernel.<ns>.svc:8200). */
  boxUrl: string;
};
const json = <T>(s: string | undefined, d: T): T => { try { return s ? (JSON.parse(s) as T) : d; } catch { throw new Error(`not JSON: ${String(s).slice(0, 80)}`); } };
export function clusterFromEnv(env: (k: string) => string | undefined = (k) => process.env[k]): Cluster {
  const namespace = env("AIDENHQ_NAMESPACE"), boxUrl = env("AIDENHQ_BOX_URL");
  if (!namespace || !boxUrl) throw new Error("hosted: AIDENHQ_NAMESPACE and AIDENHQ_BOX_URL are the chart's (deploy/helm/aidenhq)");
  return {
    namespace, boxUrl, instance: env("AIDENHQ_INSTANCE") || namespace,
    ...(env("AIDENHQ_JOBS_RUNTIME_CLASS") ? { runtimeClassName: env("AIDENHQ_JOBS_RUNTIME_CLASS") } : {}),
    nodeSelector: json(env("AIDENHQ_JOBS_NODE_SELECTOR"), {}), tolerations: json(env("AIDENHQ_JOBS_TOLERATIONS"), []),
    labels: json(env("AIDENHQ_KUBE_LABELS"), {}), images: json(env("AIDENHQ_IMAGES"), {}),
  };
}

/** `aj-`/`ac-` + the id made a DNS label + `-<attempt>`, at most 63 characters (a Job's pods add their own suffix after it). */
export function jobName(kind: "job" | "check", id: string, attempt: string | number) {
  const tail = `-${String(attempt).replace(/[^a-z0-9]/gi, "").toLowerCase() || "1"}`;
  const body = id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63 - 3 - tail.length - 6).replace(/-+$/, "");
  return `${kind === "job" ? "aj" : "ac"}-${body}${tail}`;
}

/** A Job's labels: the chart's extra labels (`{service}` filled in) and a job's own identity, never the instance's services'. */
export function labelsFor(c: Pick<Cluster, "labels" | "instance">, component: string, extra: Record<string, string> = {}) {
  // The services' identity labels never reach a job pod, whatever extraLabels says: the network policy keys on them.
  return { ...Object.fromEntries(Object.entries(c.labels).filter(([k]) => !["app.kubernetes.io/instance", "app.kubernetes.io/component"].includes(k)).map(([k, v]) => [k, v.replaceAll("{service}", component)])), "app.kubernetes.io/name": "aidenhq", "aidenhq.ai/role": "job", "aidenhq.ai/job": component, "aidenhq.ai/jobs-of": c.instance, "aidenhq.ai/module": "kernel", "aidenhq.ai/service": component, ...extra };
}

export type RunSpec = {
  name: string; kind: "job" | "check"; box: string; nonce: string; image: string; argv: string[]; cwd: string; deadlineS: number;
  filesUrl: string; filesToken: string; clones?: string[];
  /** HOME in the pod (a job's env file sets its own). */
  home: string;
  /** Where the engine writes events.jsonl in the pod (a job's run folder); none for a check. */
  events?: string;
  /** Empty folders the pod gets, by mount path (each root the files API fills, plus scratch); `ro`: read-only while the
   * command runs (the files-in step fills it first, writable). */
  mounts: { path: string; ro?: boolean }[];
  resources: { cpu: string; memory: string; memoryLimit: string };
};

export function jobManifest(s: RunSpec, c: Cluster): KubeObject {
  const labels = labelsFor(c, s.kind, { "aidenhq.ai/box": s.box });
  const vol = (p: string) => p.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "root";
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: { name: s.name, namespace: c.namespace, labels, annotations: { "aidenhq.ai/run": s.nonce } },
    spec: {
      backoffLimit: 0, activeDeadlineSeconds: s.deadlineS, ttlSecondsAfterFinished: 3600,
      template: {
        metadata: { labels, annotations: { "linkerd.io/inject": "disabled" } },
        spec: {
          restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false,
          // The pause container is PID 1 and reaps the engine's orphaned children (docker run --init in a self-hosted box).
          shareProcessNamespace: true,
          ...(c.runtimeClassName ? { runtimeClassName: c.runtimeClassName } : {}),
          ...(c.nodeSelector && Object.keys(c.nodeSelector).length ? { nodeSelector: c.nodeSelector } : {}),
          ...(c.tolerations?.length ? { tolerations: c.tolerations } : {}),
          securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
          // Files in first, into writable folders; the command then runs with the read-only ones mounted read-only.
          initContainers: [{
            name: "files-in", image: s.image, command: ["/opt/aidenhq/bin/aidenhq-pod", "--in"], workingDir: "/tmp",
            env: [{ name: "AIDENHQ_FILES_URL", value: s.filesUrl }, { name: "AIDENHQ_FILES_TOKEN", value: s.filesToken }],
            resources: { requests: { cpu: s.resources.cpu, memory: s.resources.memory }, limits: { memory: s.resources.memoryLimit } },
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
            volumeMounts: [...s.mounts.map((m) => m.path), "/tmp"].map((p) => ({ name: vol(p), mountPath: p })),
          }],
          containers: [{
            name: "main", image: s.image, command: ["/opt/aidenhq/bin/aidenhq-pod"], args: s.argv, workingDir: "/tmp",
            env: [
              { name: "AIDENHQ_FILES_URL", value: s.filesUrl }, { name: "AIDENHQ_FILES_TOKEN", value: s.filesToken },
              { name: "AIDENHQ_CWD", value: s.cwd }, { name: "HOME", value: s.home },
              ...(s.events ? [{ name: "AIDENHQ_EVENTS", value: s.events }] : []),
              ...(s.clones?.length ? [{ name: "AIDENHQ_CLONES", value: JSON.stringify(s.clones) }] : []),
            ],
            resources: { requests: { cpu: s.resources.cpu, memory: s.resources.memory }, limits: { memory: s.resources.memoryLimit } },
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
            volumeMounts: [...s.mounts, { path: "/tmp" }].map((m) => ({ name: vol(m.path), mountPath: m.path, ...(m.ro ? { readOnly: true } : {}) })).concat([{ name: "shm", mountPath: "/dev/shm" }]),
          }],
          volumes: [...s.mounts.map((m) => m.path), "/tmp"].map((p) => ({ name: vol(p), emptyDir: {} })).concat([{ name: "shm", emptyDir: { medium: "Memory", sizeLimit: "1Gi" } } as never]),
        },
      },
    },
  };
}
