// Hosted (docs/design/hosted.md): compile's generated module services (compose.modules.yaml) as Kubernetes objects, one
// Deployment and one headless Service per service (declaring the module's `port`), keeping compose's names, networks, probes, users and mounts. Every stateful
// pod mounts the instance's one volume (claim `data`, the kernel's) at a subPath in the same layout as a self-hosted host
// (data/modules/<module>/<folder>, state/modules/<module>, config/points/<module>.json), so all of them run on the kernel's
// node (a required pod affinity) and roll by Recreate. A secret file is a projected item of the chart's static Secret or the
// kernel's runtime one. A module that needs the host (host_mounts, the docker socket) is refused by name; an image built on the
// instance runs as the digest Cloud Build pushed (`built`). The core (kernel, Paperclip, board) is the chart's, never rendered here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import type { KubeObject } from "../kernel/src/kube/client.ts";
import { STATE_SECRET_DIR, stateSecretName } from "../kernel/src/kube/state-secret-name.ts";

type Dict = Record<string, any>;
export type RenderOptions = {
  ns: string; instance: string;
  /** The release's image digests by name (`<module>-<service>`, `remote-mcp`: the connections module's connector). */
  images: Record<string, string>;
  /** The instance's own builds: `aidenhq-local/<service>:<hash>` → the pushed `repo@sha256:…` (hosted-apply builds them). */
  built?: Record<string, string>;
  /** Extra labels (`{service}` is the compose key). */
  labels?: Record<string, string>;
  /** Services whose memory is reserved (request = limit): the warehouse's Postgres. */
  reserved?: string[];
  /** The chart's Secrets: static (ESO) names its keys; every other secret file is the runtime one's. */
  secrets: { static: string; staticKeys: string[]; runtime: string };
  /** The modules compile says save state (`secrets.state`, kernel/modules.json): each gets its empty `aidenhq-state-<module>` Secret here, and a module mounting its state folder must be one of them. */
  stateModules: string[];
  /** The instance's one volume claim (the kernel's). */
  claim: string;
  /** Host env for compose interpolations compile leaves (`${AIDENHQ_PRODUCT_REPO:-}`). */
  env?: Record<string, string | undefined>;
  /** Render compose's networks as CiliumNetworkPolicies (the chart's networkPolicies.enabled). */
  cilium?: boolean;
  /** Where the core and trusted pods run (the chart's `core`): the node selector and tolerations of every rendered pod. */
  placement?: { nodeSelector?: Record<string, string>; tolerations?: unknown[] };
  /** A hash of what a volume subPath holds now: config a service reads only at start rolls its pods when it changes. */
  stamp?: (subPath: string) => string;
};
/** The modules compile says save state (`secrets.state`, official or local), from kernel/modules.json's `modules`. */
export const stateModulesOf = (kernelModules: Record<string, { state?: boolean }> = {}) => Object.entries(kernelModules).filter(([, m]) => m.state === true).map(([k]) => k);
export const MANAGED = { "aidenhq.ai/managed": "modules" };
const fail = (m: string): never => { throw new Error(`kube-render: ${m}`); };
/** compose's `${NAME}`, `${NAME:-default}`, `${NAME:?msg}` and `$$`, from the host env. */
const interp = (v: string, env: Record<string, string | undefined>) => v.replace(/\$\$|\$\{([A-Z0-9_]+)(?::?([-?])([^}]*))?\}/g, (m, name, op, rest) => (m === "$$" ? "$" : env[name] || (op === "-" ? rest : "")));
const dur = (s: unknown) => { const m = /^(\d+)(ms|s|m)?$/.exec(String(s ?? "")); return m ? Math.max(1, Math.round(Number(m[1]) * (m[2] === "m" ? 60 : m[2] === "ms" ? 0.001 : 1))) : undefined; };
const mem = (s: unknown) => String(s).replace(/^(\d+)([kmg])b?$/i, (_m, n, u) => `${n}${u.toUpperCase()}i`);
const keyOf = (path: string) => path.replace(/\//g, "__");
const volName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

export function render(compose: Dict, o: RenderOptions): KubeObject[] {
  const env = o.env ?? process.env;
  const out: KubeObject[] = [];
  const nets = new Set<string>();
  // A state Secret is made empty (the kernel's saves fill it) and never pruned or reset; applied before the Deployments that mount it.
  for (const m of o.stateModules) out.push({ apiVersion: "v1", kind: "Secret", metadata: { name: stateSecretName(m), namespace: o.ns, annotations: { "helm.sh/resource-policy": "keep", "argocd.argoproj.io/sync-options": "Prune=false,Delete=false" }, labels: { "app.kubernetes.io/name": "aidenhq", "app.kubernetes.io/instance": o.instance, "aidenhq.ai/module": m, "aidenhq.ai/state": "true" } }, type: "Opaque" });
  const secretFiles = (compose.secrets ?? {}) as Record<string, { file?: string }>;
  for (const [key, s] of Object.entries((compose.services ?? {}) as Record<string, Dict>)) {
    const module = s.labels?.["aidenhq.module"];
    if (!module) continue; // a root service's additions (networks): the chart's
    const svc = String(s.labels["aidenhq.service"] ?? key);
    const at = `${module}: service ${svc}`;
    const labels = { ...Object.fromEntries(Object.entries(o.labels ?? {}).map(([k, v]) => [k, v.replaceAll("{service}", key)])), "app.kubernetes.io/name": "aidenhq", "app.kubernetes.io/instance": o.instance, "app.kubernetes.io/component": key, "aidenhq.ai/module": module, "aidenhq.ai/service": svc, ...MANAGED };
    // Images: the release's digest for a built one, an instance build's pushed digest (`built`), a pinned digest as it is.
    const local = /^aidenhq\/([a-z0-9][a-z0-9._-]*):local$/.exec(String(s.image ?? ""));
    const image = String(s.image ?? "").startsWith("aidenhq-local/") ? (o.built?.[s.image] ?? fail(`${at}: no built image for ${s.image}`)) : local ? (o.images[local[1]!] ?? fail(`${at}: the release names no image ${local[1]}`)) : /@sha256:[0-9a-f]{64}$/.test(String(s.image ?? "")) ? String(s.image) : fail(`${at}: image ${s.image} is neither the release's nor pinned by digest`);
    const mounts: Dict[] = [], volumes: Dict[] = [], items: Dict[] = [];
    let usesClaim = false;
    const claimAt = (subPath: string, mountPath: string, readOnly: boolean) => { usesClaim = true; mounts.push({ name: "data", mountPath, subPath, ...(readOnly ? { readOnly: true } : {}) }); };
    const environment: Record<string, string> = Object.fromEntries(Object.entries((s.environment ?? {}) as Record<string, unknown>).map(([k, v]) => [k, interp(String(v ?? ""), env).replaceAll("10.231.0.1", "kernel")]));
    for (const v of (s.volumes ?? []) as string[]) {
      // `<source>:<container path>[:<mode>]`; a source may hold compose's `${X:-default}`.
      const parts = /^(.+?):(\/[^:]+)(?::([a-z,]+))?$/.exec(v) ?? fail(`${at}: can't read the mount ${v}`);
      const [, src = "", dst = "", mode = ""] = parts;
      const ro = mode.split(",").includes("ro");
      let m: RegExpExecArray | null;
      if ((m = /^\$\{AIDENHQ_DATA_DIR:-\.\/data\}\/(.+)$/.exec(src))) claimAt(`data/${m[1]}`, dst, ro);
      else if ((m = /^\$\{AIDENHQ_SECRETS_DIR\}\/(modules\/[a-z0-9-]+)$/.exec(src))) {
        // A module's state folder: writable, on the volume (its non-secret files), and its saved tokens (kernel/src/kube/secrets.ts
        // `linkState`: a link per file into `.secret`) are the module's own KMS-encrypted Secret mounted inside it, live.
        if (!o.stateModules.includes(module)) fail(`${at}: mounts its state folder, but compile lists no state Secret for ${module} (secrets.state)`);
        claimAt(`state/${m[1]}`, dst, ro);
        volumes.push({ name: "state-secret", secret: { secretName: stateSecretName(module), optional: true } });
        mounts.push({ name: "state-secret", mountPath: `${dst}/${STATE_SECRET_DIR}`, readOnly: true });
      }
      else if ((m = /^\$\{AIDENHQ_CONFIG_DIR:-\.\/config\}(\/.*)?$/.exec(src))) claimAt(`config${m[1] ?? ""}`, dst, ro);
      else if (dst === "/tasks" || /\/tasks$/.test(src)) environment.TASKS_URL = "http://kernel:3130/v1/bundles"; // job bundles through the kernel (kube/files.ts)
      else if (src === "/var/run/docker.sock" || /^\/(sys|proc)?$/.test(src) || src.startsWith("/")) fail(`${at} mounts the host (${src}), which a hosted instance has none of`);
      else if ((m = /^\$\{([A-Z0-9_]+)/.exec(src))) claimAt(`data/host/${m[1]!.toLowerCase()}`, dst, ro); // a host folder setup names (.env): the volume's own
      else fail(`${at}: no hosted form for the mount ${v}`);
    }
    if (environment.TASKS_DIR === "/tasks") delete environment.TASKS_DIR;
    // The SDK's default kernel address is the self-hosted bridge's; a service reaches the kernel's Service here.
    environment.AIDENHQ_KERNEL_URL ??= "http://kernel:3130";
    for (const x of (s.secrets ?? []) as (string | { source: string; target?: string })[]) {
      const source = typeof x === "string" ? x : x.source, target = typeof x === "string" ? x : (x.target ?? x.source);
      const file = /^\$\{AIDENHQ_SECRETS_DIR\}\/(.+)$/.exec(String(secretFiles[source]?.file ?? ""))?.[1] ?? fail(`${at}: secret ${source} isn't a vault file`);
      items.push({ secret: { name: o.secrets.staticKeys.includes(file) ? o.secrets.static : o.secrets.runtime, optional: true, items: [{ key: keyOf(file), path: target }] } });
    }
    if (items.length) { volumes.push({ name: "secrets", projected: { sources: items } }); mounts.push({ name: "secrets", mountPath: "/run/secrets", readOnly: true }); }
    for (const t of (s.tmpfs ?? []) as string[]) {
      const [p = "/tmp", opts = ""] = t.split(":");
      const size = /size=(\d+[kmg])/i.exec(opts)?.[1];
      volumes.push({ name: volName(`tmp-${p}`), emptyDir: { medium: "Memory", ...(size ? { sizeLimit: mem(size) } : {}) } });
      mounts.push({ name: volName(`tmp-${p}`), mountPath: p });
    }
    if (usesClaim) volumes.push({ name: "data", persistentVolumeClaim: { claimName: o.claim } });
    for (const n of Object.keys(s.networks ?? {})) { nets.add(n); (labels as Dict)[`aidenhq.ai/net-${volName(n)}`] = "1"; }
    const user = /^(\d+):(\d+)$/.exec(interp(String(s.user ?? ""), env));
    const limit = s.mem_limit ? mem(s.mem_limit) : undefined;
    const test = s.healthcheck?.test as string[] | undefined;
    const probe = test && test[0] !== "NONE" ? { exec: { command: test[0] === "CMD-SHELL" ? ["sh", "-c", test[1]!] : test.slice(test[0] === "CMD" ? 1 : 0) }, periodSeconds: dur(s.healthcheck.interval) ?? 30, timeoutSeconds: dur(s.healthcheck.timeout) ?? 10, failureThreshold: Number(s.healthcheck.retries) || 3 } : undefined;
    const selector = { "app.kubernetes.io/instance": o.instance, "app.kubernetes.io/component": key };
    const configs = mounts.filter((m) => m.name === "data" && String(m.subPath).startsWith("config")).map((m) => `${m.subPath}=${o.stamp?.(m.subPath) ?? ""}`);
    out.push({
      apiVersion: "apps/v1", kind: "Deployment", metadata: { name: key, namespace: o.ns, labels },
      spec: {
        replicas: Array.isArray(s.profiles) && s.profiles.length ? 0 : 1, // an on-demand service starts only when asked
        selector: { matchLabels: selector },
        // The instance's one ReadWriteOnce volume: a holder never overlaps its successor.
        strategy: { type: usesClaim ? "Recreate" : "RollingUpdate" },
        template: {
          metadata: { labels, ...(configs.length && o.stamp ? { annotations: { "aidenhq.ai/config": createHash("sha256").update(configs.join(",")).digest("hex").slice(0, 16) } } : {}) },
          spec: {
            automountServiceAccountToken: false, enableServiceLinks: false, shareProcessNamespace: s.init === true,
            ...(Object.keys(o.placement?.nodeSelector ?? {}).length ? { nodeSelector: o.placement!.nodeSelector } : {}),
            ...(o.placement?.tolerations?.length ? { tolerations: o.placement.tolerations } : {}),
            ...(usesClaim ? { affinity: { podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: "kubernetes.io/hostname", labelSelector: { matchLabels: { "app.kubernetes.io/instance": o.instance, "app.kubernetes.io/component": "kernel" } } }] } } } : {}),
            securityContext: { ...(user ? { runAsUser: Number(user[1]), runAsGroup: Number(user[2]), fsGroup: Number(user[2]) } : {}), seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: "main", image,
              ...(s.entrypoint ? { command: (s.entrypoint as string[]).map((x) => interp(x, env)) } : {}),
              ...(s.command ? { args: (s.command as string[]).map((x) => interp(x, env)) } : {}),
              env: Object.entries(environment).map(([name, value]) => ({ name, value })),
              resources: { requests: { cpu: "50m", memory: o.reserved?.includes(key) && limit ? limit : "64Mi" }, ...(limit ? { limits: { memory: limit } } : {}) },
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, ...(s.read_only ? { readOnlyRootFilesystem: true } : {}) },
              ...(probe ? { readinessProbe: probe } : {}),
              volumeMounts: mounts,
            }],
            volumes,
          },
        },
      },
    });
    // Headless: the declared name resolves to the pod, on any port. The module's `port` (compose `expose`) is also declared, which a gateway's HTTPRoute backendRef requires (slack-live:8089).
    const ports = ((s.expose ?? []) as (string | number)[]).map((p) => ({ name: `p${p}`, port: Number(p), targetPort: Number(p), protocol: "TCP" }));
    out.push({ apiVersion: "v1", kind: "Service", metadata: { name: svc, namespace: o.ns, labels }, spec: { clusterIP: "None", selector, ...(ports.length ? { ports } : {}) } });
  }
  // compose's networks (Cilium, the chart's dataplane: deploy/helm/aidenhq/templates/ciliumnetworkpolicy.yaml): members reach
  // each other; the chart already lets the kernel and the gate reach every service.
  for (const n of o.cilium ? nets : []) {
    const member = { [`aidenhq.ai/net-${volName(n)}`]: "1" };
    out.push({ apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name: volName(`net-${n}`), namespace: o.ns, labels: { "app.kubernetes.io/name": "aidenhq", "app.kubernetes.io/instance": o.instance, ...MANAGED } }, spec: { endpointSelector: { matchLabels: member }, ingress: [{ fromEndpoints: [{ matchLabels: member }] }] } });
  }
  return out;
}

// `node scripts/kube-render.ts <compose.modules.yaml>`: the objects as JSON (for a look; hosted-apply renders in process).
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const j = (k: string) => JSON.parse(process.env[k] || "{}");
  console.log(JSON.stringify(render(YAML.parse(readFileSync(process.argv[2]!, "utf8")), { ns: process.env.AIDENHQ_NAMESPACE ?? "aidenhq", instance: process.env.AIDENHQ_INSTANCE ?? "aidenhq", images: j("AIDENHQ_IMAGES"), labels: j("AIDENHQ_KUBE_LABELS"), claim: "data", secrets: { static: "static", staticKeys: [], runtime: "runtime" }, stateModules: stateModulesOf(JSON.parse(readFileSync(process.argv[3] ?? "config/kernel/modules.json", "utf8")).modules) }), null, 1));
}
