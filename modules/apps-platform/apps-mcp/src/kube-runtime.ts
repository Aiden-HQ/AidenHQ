// Hosted apps (AIDENHQ_RUNTIME=kubernetes): the sandboxed compose of an app as Kubernetes objects in the instance's namespace.
// One pod per app (a Deployment `app-<name>`), one container per long-running service: they share the pod's network, so every
// compose service name (and the apps node's edge alias) resolves to 127.0.0.1 there, as on the app's own compose network,
// with no port list needed. A one-shot service (restart "no" or "on-failure", or none) runs as a Job beside it, its service
// names pointed at the app pod. A Service named like the compose container (`app-<name>-<service>-1`) carries each service's
// published and exposed ports: the gate's door and the warehouse's address. Named volumes, the read-only binds inside the
// checkout and the app's secret files are subPaths of the instance's one volume (so the pod runs on the kernel's node); the
// identity keys come from the kernel's runtime Secret. Its CiliumNetworkPolicy (the chart denies everything else) admits the
// app's own pods, the gate, apps-mcp and the pods sharing one of its networks, and lets it reach those and, with `internet`,
// the public Internet (never a private address or another namespace). Its page renders (app_view, the render checks) run in a
// one-shot render Job of the computer image (render), the one other pod its policy admits.
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { IDENTITY_SCRIPT } from "./checks.js";
import type { Kube, KubeObject } from "./kube.js";
import { objectPath } from "./kube.js";
import type { ComposeJson } from "./policy.js";
import { APPS_TOOLS_NET, APPS_TOOLS_PORT, callsConnections } from "./principal.js";
import type { App } from "./registry.js";
import { runCommand, SERVICE } from "./run.js";
import type { Container, Runtime } from "./runtime.js";

interface KubeRuntimeOptions {
  kube: Kube;
  /** The chart's release name: the kernel's pods carry it (the volume's node), and the gate's and apps-mcp's. */
  instance: string;
  /** The instance volume's claim and where apps-mcp mounts it: a host path under `root` is the claim's subPath below it. */
  claim: string; root: string;
  appsData: string;
  /** Render each app's CiliumNetworkPolicy (the chart's networkPolicies.enabled); off, the platform owns isolation. */
  cilium?: boolean;
  /** Each app's HTTPRoute: its door host (`{app}` in `host`) to the gate, on `gateway` (`<namespace>/<name>`). */
  route?: { host: string; gateway: string };
  /** apps-mcp's own image: the identity gate's scan container (scan). */
  scanImage?: string;
  /** The runtime class an `untrusted` app runs under (gVisor), and every render Job. */
  untrustedClass?: string;
  /** Where job pods (the kernel's) are scheduled by the chart's `jobs` settings: a render pod is a job pod and needs the same
   * nodes, or it stays unschedulable on an instance that pins them (a sandboxed ComputeClass). */
  nodeSelector?: Record<string, string>;
  tolerations?: unknown[];
  /** Where trusted apps run, with the core pods (the chart's `core`); untrusted apps use the job placement above. */
  core?: { nodeSelector?: Record<string, string>; tolerations?: unknown[] };
  /** The agent computer image (images.computer) render Jobs run. */
  browserImage?: string;
  sleep?: (ms: number) => Promise<void>;
}

const placed = (p?: { nodeSelector?: Record<string, string>; tolerations?: unknown[] }) => ({ ...(p?.nodeSelector && Object.keys(p.nodeSelector).length ? { nodeSelector: p.nodeSelector } : {}), ...(p?.tolerations?.length ? { tolerations: p.tolerations } : {}) });

/** Never reached from an app: private, cluster and link-local ranges (the chart's policy keeps the same list). */
const PRIVATE = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "240.0.0.0/4"];
// serves: the Deployment's pod only (a Service's endpoints), never a one-shot Job's.
const LABEL = { managed: "aidenhq.ai/managed", app: "aidenhq.ai/app", sha: "aidenhq.ai/app-sha", oneShot: "aidenhq.ai/app-job", serves: "aidenhq.ai/app-serves", noInternet: "aidenhq.ai/app-no-internet" };
/** A render Job's pod: never the instance's labels or an app's (the chart's aidenhq-renders policy keys on these). */
const RENDER = { of: "aidenhq.ai/renders-of", kind: "aidenhq.ai/render", app: "aidenhq.ai/render-app", noInternet: "aidenhq.ai/render-no-internet" };
const SERVICES = "aidenhq.ai/app-services";
const SCAN = "aidenhq-scan"; // pod annotation: container name → compose service
/** `docker compose config` doubles each literal `$` for compose's second parse; an exec probe gets no such parse. */
const lit = (v: unknown) => String(v).replaceAll("$$", "$");
const dns = (s: string, max = 63) => s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
const mem = (v: unknown) => (/^\d+$/.test(String(v)) ? String(v) : String(v).replace(/^(\d+(?:\.\d+)?)([kmg])b?$/i, (_m, n, u) => `${n}${u.toUpperCase()}i`));
const dur = (s: unknown) => { const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(String(s ?? "")); return m ? Math.max(1, Math.round(Number(m[1]) * (m[2] === "m" ? 60 : m[2] === "ms" ? 0.001 : 1))) : undefined; };
/** A compose network as a pod label: pods sharing a label reach each other (the app's Cilium policy, kube-render's for `sources`). */
const netLabel = (network: string) => `aidenhq.ai/net-${dns(network.replace(/^aidenhq_/, ""), 40)}`;
const longRunning = (s: { restart?: unknown }) => ["always", "unless-stopped"].includes(String(s.restart ?? ""));
const deploymentOf = (app: { name: string }) => `app-${app.name}`;
const serviceName = (app: { name: string }, service: string) => dns(`app-${app.name}-${service}-1`);

/** Where a render's browser sits: on the public Internet alone, or also next to one app's pod. `internet` (an app's setting)
 * is false for an app whose own pods reach no public address, so its render is held to the same rule. */
type RenderAt = { app?: string; internet?: boolean };

/** `run`: this deploy's own suffix for its one-shot Jobs (a Job's pod template can't change, and a redeploy runs them again). */
/** Thrown by kubeObjects when the app's own config is refused before any object is built: `up()` has applied nothing. */
export class Refused extends Error {}

/**
 * The app has no running pod: its own outage (a pod that exited, or a Deployment with none up), never a failure to query the
 * platform. `podOf` throws it and `containers` reads a Deployment with no pod the same way, so a probe reports the app down
 * rather than a platform fault (platform.ts couldNotRun).
 */
export class NoPod extends Error {}

/** An app's CiliumNetworkPolicy: its own pods, those sharing one of its networks, the gate and apps-mcp, and its page renders;
 * with `internet`, the public Internet; with `calls:`, the kernel's apps listener (its port alone). One builder, so a re-enable
 * can restore it for a running app (`restorePolicies`). */
function appPolicy(app: App, nets: string[], o: { instance: string; namespace: string }) {
  const ns = o.namespace;
  const peers = [{ matchLabels: { [LABEL.app]: app.name } }, ...["gate", "apps-mcp"].map((c) => ({ matchLabels: { "app.kubernetes.io/instance": o.instance, "app.kubernetes.io/component": c } })), ...nets.map((l) => ({ matchLabels: { [l]: "1" } }))];
  const renders = { matchLabels: { [RENDER.of]: o.instance, [RENDER.app]: app.name } };
  return {
    apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name: deploymentOf(app), namespace: ns, labels: { [LABEL.managed]: "apps", [LABEL.app]: app.name } },
    spec: {
      endpointSelector: { matchLabels: { [LABEL.app]: app.name } }, ingress: [{ fromEndpoints: [...peers, renders] }],
      egress: [{ toEndpoints: peers }, ...(app.internet ? [{ toCIDRSet: [{ cidr: "0.0.0.0/0", except: PRIVATE }] }] : []),
        ...(callsConnections(app) ? [{ toEndpoints: [{ matchLabels: { "app.kubernetes.io/instance": o.instance, "app.kubernetes.io/component": "kernel" } }], toPorts: [{ ports: [{ port: APPS_TOOLS_PORT, protocol: "TCP" }] }] }] : [])],
    },
  } as KubeObject;
}

export function kubeObjects(app: App, compose: ComposeJson, sha: string, o: Omit<KubeRuntimeOptions, "kube" | "sleep"> & { namespace: string; appPodIp?: string; run?: string }) {
  const ns = o.namespace;
  const services = Object.entries<any>(compose.services ?? {}).filter(([, s]) => !(Array.isArray(s.profiles) && s.profiles.length));
  // The apps' tools network is no peer group: on it apps never reach each other (Docker's enable_icc=false), so it gives no label.
  const nets = Object.values<any>(compose.networks ?? {}).filter((n) => n.name !== APPS_TOOLS_NET).map((n) => netLabel(String(n.name)));
  const labels = { [LABEL.managed]: "apps", [LABEL.app]: app.name };
  // noInternet: on every pod of an app without Internet, so a platform that supplies its own policies (chart policies off) can hold it.
  const podLabels = { ...labels, [LABEL.sha]: sha, ...(app.internet ? {} : { [LABEL.noInternet]: "1" }), ...Object.fromEntries(nets.map((l) => [l, "1"])) };
  const names = new Map<string, string>();
  for (const [n] of services) {
    const c = dns(n);
    if (!c || [...names.values()].includes(c)) throw new Error(`${app.name}: service ${n} has no container name of its own on Kubernetes`);
    names.set(n, c);
  }
  const subPath = (hostPath: string) => {
    const p = posix.normalize(hostPath);
    if (!p.startsWith(`${o.root}/`)) throw new Error(`${app.name}: ${hostPath} isn't on the instance volume`);
    return p.slice(o.root.length + 1);
  };
  const volumeDir = (key: string) => posix.join(o.appsData, ".volumes", `app-${app.name}_${key}`);
  let claim = false;
  const extra: any[] = [];
  const container = (n: string, s: any) => {
    const mounts: any[] = [];
    for (const v of s.volumes ?? []) {
      if (v.type === "volume") { claim = true; mounts.push({ name: "data", mountPath: v.target, subPath: subPath(volumeDir(v.source)), ...(v.read_only ? { readOnly: true } : {}) }); }
      else if (v.type === "bind") { claim = true; mounts.push({ name: "data", mountPath: v.target, subPath: subPath(v.source), readOnly: true }); }
      else { const vol = dns(`tmp-${n}-${v.target}`); extra.push({ name: vol, emptyDir: { medium: "Memory" } }); mounts.push({ name: vol, mountPath: v.target }); }
    }
    for (const t of (s.tmpfs ?? []) as string[]) {
      const [path = "/tmp", opts = ""] = t.split(":");
      const size = /size=(\d+[kmg]?)/i.exec(opts)?.[1];
      const vol = dns(`tmp-${n}-${path}`);
      extra.push({ name: vol, emptyDir: { medium: "Memory", ...(size ? { sizeLimit: mem(size) } : {}) } });
      mounts.push({ name: vol, mountPath: path });
    }
    // Secret files: each one is mounted alone at /run/secrets/<name>, from the volume or (secret://<Secret>/<key>) a Secret.
    for (const x of (s.secrets ?? []) as (string | { source: string; target?: string })[]) {
      const source = typeof x === "string" ? x : x.source;
      const target = typeof x === "string" ? `/run/secrets/${x}` : x.target?.startsWith("/") ? x.target : `/run/secrets/${x.target ?? x.source}`;
      const file = String((compose.secrets as Record<string, { file?: string }> | undefined)?.[source]?.file ?? "");
      const ref = /^secret:\/\/([a-z0-9.-]+)\/(.+)$/.exec(file);
      if (ref) {
        const vol = dns(`secret-${ref[1]}-${ref[2]}`);
        if (!extra.some((e) => e.name === vol)) extra.push({ name: vol, secret: { secretName: ref[1], items: [{ key: ref[2], path: "file" }] } });
        mounts.push({ name: vol, mountPath: target, subPath: "file", readOnly: true });
      } else { claim = true; mounts.push({ name: "data", mountPath: target, subPath: subPath(file), readOnly: true }); }
    }
    const user = /^(\d+)(?::(\d+))?$/.exec(String(s.user ?? ""));
    if (s.user != null && s.user !== "" && !user) throw new Error(`${app.name}/${n}: user ${s.user} must be numeric (uid[:gid]) on a hosted instance: Kubernetes runs a container only as a number`);
    const test = s.healthcheck?.test as string[] | undefined;
    const probe = test && test[0] !== "NONE" && !s.healthcheck?.disable ? { exec: { command: (test[0] === "CMD-SHELL" ? ["sh", "-c", test[1]!] : test.slice(test[0] === "CMD" ? 1 : 0)).map(lit) }, periodSeconds: dur(s.healthcheck.interval) ?? 30, timeoutSeconds: dur(s.healthcheck.timeout) ?? 30, failureThreshold: Number(s.healthcheck.retries) || 3 } : undefined;
    return {
      name: names.get(n)!, image: String(s.image),
      // Kubernetes reads `$$` as one `$` in these fields, as compose's second parse does: left as compose wrote them.
      ...(s.entrypoint ? { command: s.entrypoint } : {}), ...(s.command ? { args: s.command } : {}),
      ...(s.working_dir ? { workingDir: s.working_dir } : {}),
      env: Object.entries<unknown>(s.environment ?? {}).map(([name, value]) => ({ name, value: String(value ?? "") })),
      resources: { requests: { cpu: Number(s.cpus) > 0 && Number(s.cpus) < 0.05 ? String(s.cpus) : "50m", memory: "64Mi" }, limits: { memory: mem(s.mem_limit ?? "1g"), ...(Number(s.cpus) > 0 ? { cpu: String(s.cpus) } : {}) } },
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], ...(s.cap_add?.length ? { add: s.cap_add } : {}) }, ...(s.read_only ? { readOnlyRootFilesystem: true } : {}), ...(user ? { runAsUser: Number(user[1]), ...(user[2] ? { runAsGroup: Number(user[2]) } : {}) } : {}) },
      ...(probe ? { readinessProbe: probe } : {}),
      volumeMounts: mounts,
    };
  };
  const pod = (list: [string, any][], aliases: { ip: string; hostnames: string[] }[]) => {
    claim = false;
    extra.length = 0;
    const containers = list.map(([n, s]) => container(n, s));
    // The instance volume pins a pod to the kernel's (core) node: an untrusted app needing it is only schedulable where the job and core placements are the same.
    // The same set of constraints in another order is the same placement to Kubernetes (a toleration list is a set): compare it sorted.
    const placementOf = (p: { nodeSelector?: Record<string, string>; tolerations?: unknown[] }) => JSON.stringify([p.nodeSelector ?? {}, [...(p.tolerations ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]);
    if (app.untrusted && claim && placementOf(o) !== placementOf(o.core ?? {})) throw new Refused(`app ${app.name} is untrusted and mounts the instance's data (a named volume, bind mount or file-backed secret): it must run on the sandbox nodes, which the data volume (on the core nodes) cannot reach; remove the mount or run the app trusted`);
    return {
      metadata: { labels: podLabels, annotations: { [SERVICES]: JSON.stringify(Object.fromEntries(list.map(([n]) => [names.get(n), n]))) } },
      spec: {
        automountServiceAccountToken: false, enableServiceLinks: false, hostAliases: aliases,
        ...(app.untrusted && o.untrustedClass ? { runtimeClassName: o.untrustedClass } : {}),
        ...placed(app.untrusted ? o : o.core),
        ...(claim ? { affinity: { podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: "kubernetes.io/hostname", labelSelector: { matchLabels: { "app.kubernetes.io/instance": o.instance, "app.kubernetes.io/component": "kernel" } } }] } } } : {}),
        securityContext: { seccompProfile: { type: "RuntimeDefault" } },
        containers,
        volumes: [...(claim ? [{ name: "data", persistentVolumeClaim: { claimName: o.claim } }] : []), ...extra],
      },
    };
  };
  // A one-shot runs once the app pod is up, so nothing may wait for it to finish first: refused before anything changes.
  for (const [n, s] of services) for (const [dep, c] of Object.entries<any>(s.depends_on ?? {})) if (c?.condition === "service_completed_successfully") throw new Error(`${app.name}/${n}: depends_on ${dep} with service_completed_successfully isn't supported on a hosted instance (one-shot services start after the app); make ${n} wait for it itself`);
  const hostnames = [...new Set([...services.map(([n]) => n), `edge-${app.name}`])];
  const long = services.filter(([, s]) => longRunning(s));
  const once = services.filter(([, s]) => !longRunning(s));
  // A one-shot pod is rendered only once the app's pod has an address; an untrusted app's volume rule is pod()'s, so run it here too:
  // the refusal has to land before up() applies the Deployment, not after it has left the app half-deployed.
  if (app.untrusted && o.appPodIp === undefined && long.length) for (const [n, s] of once) pod([[n, s]], []);
  const out: KubeObject[] = [];
  const tpl = pod(long, [{ ip: "127.0.0.1", hostnames }]);
  if (long.length) out.push({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: deploymentOf(app), namespace: ns, labels }, spec: { replicas: 1, strategy: { type: "Recreate" }, selector: { matchLabels: { [LABEL.app]: app.name } }, template: { ...tpl, metadata: { ...tpl.metadata, labels: { ...tpl.metadata.labels, [LABEL.serves]: "1" } } } } });
  for (const [n, s] of long) {
    const ports = [...new Set([...(s.ports ?? []).map((p: any) => Number(p.target)), ...(s.expose ?? []).map((p: unknown) => parseInt(String(p), 10))])].filter((p) => Number.isInteger(p) && p > 0);
    if (ports.length) out.push({ apiVersion: "v1", kind: "Service", metadata: { name: serviceName(app, n), namespace: ns, labels }, spec: { selector: { [LABEL.app]: app.name, [LABEL.sha]: sha, [LABEL.serves]: "1" }, ports: ports.map((p) => ({ name: `p${p}`, port: p, targetPort: p })) } });
  }
  // One-shot services start once the app's pod has an address, which their compose service names resolve to.
  if (o.appPodIp !== undefined || !long.length) for (const [n, s] of once) {
    const t = pod([[n, s]], o.appPodIp ? [{ ip: o.appPodIp, hostnames }] : []);
    out.push({ apiVersion: "batch/v1", kind: "Job", metadata: { name: `${dns(`app-${app.name}-${n}-${sha.slice(0, 8)}`, 62 - (o.run ?? "").length)}-${o.run ?? ""}`.replace(/-$/, ""), namespace: ns, labels: { ...labels, [LABEL.oneShot]: "1" } }, spec: { backoffLimit: 0, ttlSecondsAfterFinished: 86400, template: { metadata: { ...t.metadata, labels: { ...t.metadata.labels, [LABEL.oneShot]: "1" } }, spec: { ...t.spec, restartPolicy: "Never" } } } });
  }
  // The app's door host to the gate (the gate signs people in). "--" parts the handle from the app name, so a name has none.
  if (o.route && long.some(([, s]) => s.ports?.length)) {
    if (app.name.includes("--")) throw new Error(`${app.name}: an app name with "--" has no door host on a hosted instance (the handle and the name part there): rename it`);
    const [gwNs = "", gwName = ""] = o.route.gateway.split("/");
    out.push({ apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute", metadata: { name: deploymentOf(app), namespace: ns, labels }, spec: { parentRefs: [{ kind: "Gateway", name: gwName, namespace: gwNs }], hostnames: [o.route.host.replace("{app}", app.name)], rules: [{ matches: [{ path: { type: "PathPrefix", value: "/" } }], backendRefs: [{ name: "gate", port: 8080 }], timeouts: { request: "1h" } }] } });
  }
  if (o.cilium) out.push(appPolicy(app, nets, o));
  return { objects: out, oneShots: once.length, volumes: Object.keys(compose.volumes ?? {}).map(volumeDir) };
}

export function kubeRuntime(o: KubeRuntimeOptions): Runtime & { address(app: App): Promise<string>; scan(app: App, compose: ComposeJson, input: object): Promise<{ service: string; scan: any }>; render(at: RenderAt, script: string, input: () => Promise<object>, timeoutMs: number): Promise<string>; ownsPolicies: boolean; sweepPolicies(): Promise<number>; restorePolicies(deployed: App[]): Promise<number> } {
  const { kube } = o;
  const ns = kube.namespace;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sel = (l: Record<string, string>) => `labelSelector=${encodeURIComponent(Object.entries(l).map(([k, v]) => `${k}=${v}`).join(","))}`;
  const list = async (kind: "Deployment" | "Service" | "Job" | "CiliumNetworkPolicy" | "HTTPRoute" | "Pod", l: Record<string, string>, missing = false) => {
    const api = kind === "Deployment" ? "apps/v1" : kind === "Job" ? "batch/v1" : kind === "CiliumNetworkPolicy" ? "cilium.io/v2" : kind === "HTTPRoute" ? "gateway.networking.k8s.io/v1" : "v1";
    const r = await kube.request<{ items?: any[] }>("GET", `${objectPath({ apiVersion: api, kind, metadata: { namespace: ns } }, false)}?${sel(l)}`);
    // `missing`: the platform may run no Cilium at all (a cluster without its CRDs), so a listing of our own policies may 404.
    if (r.status === 404 && missing) return { api, items: [] };
    if (r.status !== 200) throw new Error(`listing ${kind}s: ${r.status}`);
    return { api, items: r.json.items ?? [] };
  };
  const live = (p: any) => !p.metadata?.deletionTimestamp;
  /** The sha the app's Deployment runs now (its pod template's label). */
  const current = async (app: App) => (await kube.request<any>("GET", `/apis/apps/v1/namespaces/${ns}/deployments/${deploymentOf(app)}`)).json?.spec?.template?.metadata?.labels?.[LABEL.sha] as string | undefined;
  /** The app's running pod of revision `sha` (default: the Deployment's), never a terminating one. */
  const podOf = async (app: { name: string }, sha?: string) => {
    const want = sha ?? (await current(app as App));
    const p = (await list("Pod", { [LABEL.app]: app.name })).items.filter((x) => live(x) && x.status?.phase === "Running" && !x.metadata.labels?.[LABEL.oneShot] && (!want || x.metadata.labels?.[LABEL.sha] === want));
    if (!p.length) throw new NoPod(`${app.name} has no running pod${want ? ` at ${want.slice(0, 8)}` : ""}`);
    return p[0];
  };
  const services = (p: any): Record<string, string> => { try { return JSON.parse(p.metadata.annotations?.[SERVICES] ?? "{}"); } catch { return {}; } };
  const containerFor = (p: any, service: string) => Object.entries(services(p)).find(([, s]) => s === service)?.[0] ?? (() => { throw new Error(`no service ${service} in ${p.metadata.name}`); })();
  const execOrThrow = async (p: any, c: string, argv: string[], opt: { input?: string; timeoutMs?: number }) => {
    const r = await kube.exec(p.metadata.name, c, argv, opt);
    if (r.code !== 0) throw Object.assign(new Error(`${argv[0]} in ${c} failed${r.timedOut ? " (timed out)" : ""} (exit ${r.code}): ${r.out.trim().slice(-600)}`), { stdout: r.out, killed: !!r.timedOut, code: r.code });
    return r.out;
  };
  /** An API call retried twice at 30 s: a transient failure in the security cleanup must not wait for a restart. */
  async function retry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await call(); } catch (err) { if (attempt >= 2) throw err; await sleep(30_000); }
    }
  }
  async function removeAll(app: { name: string }, keep: Set<string> = new Set()) {
    // CiliumNetworkPolicy is always swept, even with `cilium` off: the chart's RBAC then grants delete alone, so the handover
    // removes the policy this app made while the chart owned them; a policy it no longer renders must never keep admitting traffic.
    for (const kind of ["Job", "Service", "CiliumNetworkPolicy", ...(o.route ? ["HTTPRoute" as const] : []), "Deployment"] as const) {
      const { api, items } = await list(kind, { [LABEL.app]: app.name, [LABEL.managed]: "apps" }, kind === "CiliumNetworkPolicy");
      for (const x of items) if (!keep.has(`${kind}/${x.metadata.name}`)) await kube.remove(objectPath({ apiVersion: api, kind, metadata: { name: x.metadata.name, namespace: ns } }));
    }
  }
  /**
   * Until the app's only pods are the new template's (`fresh`) and their containers have started (or 2 minutes pass): the
   * health wait then judges the new pod, never the old one or an image still pulling.
   */
  async function settled(app: { name: string }, fresh: (p: any) => boolean) {
    for (let i = 0; i < 60; i++) {
      const pods = (await list("Pod", { [LABEL.app]: app.name })).items.filter((p) => !p.metadata.labels?.[LABEL.oneShot]);
      if (pods.length && pods.every((p) => live(p) && fresh(p) && (p.status?.containerStatuses ?? []).length && p.status.containerStatuses.every((c: any) => c.state?.running || c.state?.terminated || c.restartCount > 0))) return;
      await sleep(2000);
    }
  }
  const opts = { route: o.route, cilium: o.cilium, instance: o.instance, claim: o.claim, root: o.root, appsData: o.appsData, untrustedClass: o.untrustedClass, nodeSelector: o.nodeSelector, tolerations: o.tolerations, core: o.core, namespace: ns };
  return {
    kind: "kubernetes",
    ownsPolicies: Boolean(o.cilium),
    async up(app, compose, sha) {
      const first = kubeObjects(app, compose, sha, opts); // a Refused here has applied nothing, and deploy.ts keeps the running app
      // A Service name is the compose container's, as Docker's is: another app's of the same name fails loudly, as `up` would.
      for (const x of first.objects.filter((y) => y.kind === "Service")) {
        const other = (await kube.request<any>("GET", objectPath(x))).json?.metadata?.labels?.[LABEL.app];
        if (other && other !== app.name) throw new Error(`${app.name}: its service name ${x.metadata.name} is app ${other}'s: rename the service`);
      }
      // New ones only: any uid the image runs as writes it; an existing one keeps what its image made of it.
      for (const v of first.volumes) if (!existsSync(v)) { mkdirSync(v, { recursive: true }); chmodSync(v, 0o777); }
      for (const x of first.objects) await kube.apply(x);
      let all = first.objects;
      if (first.oneShots && first.objects.some((x) => x.kind === "Deployment")) {
        let ip: string | undefined;
        for (let i = 0; i < 60 && !ip; i++) { ip = await podOf(app, sha).then((p) => p.status?.podIP as string | undefined, () => undefined); if (!ip) await sleep(2000); }
        if (!ip) throw new Error(`${app.name}: its pod got no address, so its one-shot services can't start`);
        const jobs = kubeObjects(app, compose, sha, { ...opts, appPodIp: ip, run: Date.now().toString(36) }).objects.filter((x) => x.kind === "Job");
        for (const j of jobs) await kube.apply(j);
        all = [...all, ...jobs];
      }
      await removeAll(app, new Set(all.map((x) => `${x.kind}/${x.metadata.name}`)));
      if (first.objects.some((x) => x.kind === "Deployment")) await settled(app, (p) => p.metadata.labels?.[LABEL.sha] === sha);
    },
    async down(app, { purge = false } = {}) {
      await removeAll(app);
      // Confirmed stopped only once its pods are gone (compose down returns after its containers stop).
      for (let i = 0; ; i++) {
        if (!(await list("Pod", { [LABEL.app]: app.name })).items.length) break;
        if (i >= 60) throw new Error(`${app.name}: its pods didn't stop within 2 minutes`);
        await sleep(2000);
      }
      if (purge && existsSync(posix.join(o.appsData, ".volumes"))) for (const f of readdirSync(posix.join(o.appsData, ".volumes"), { withFileTypes: true }).filter((e) => e.name.startsWith(`app-${app.name}_`))) rmSync(posix.join(o.appsData, ".volumes", f.name), { recursive: true, force: true });
    },
    async restart(app) {
      const at = new Date().toISOString();
      const r = await kube.request("PATCH", `/apis/apps/v1/namespaces/${ns}/deployments/${deploymentOf(app)}`, { spec: { template: { metadata: { annotations: { "aidenhq.ai/restarted-at": at } } } } }, "application/strategic-merge-patch+json");
      if (r.status >= 300) throw new Error(`restarting ${app.name}: ${r.status}`);
      await settled(app, (p) => p.metadata.annotations?.["aidenhq.ai/restarted-at"] === at);
    },
    async snapshot(app) {
      const out = new Map<string, string>();
      for (const p of (await list("Pod", { [LABEL.app]: app.name })).items.filter((x) => live(x) && !x.metadata.labels?.[LABEL.oneShot]))
        for (const c of p.status?.containerStatuses ?? []) out.set(`${p.metadata.uid}/${c.name}`, `${!!c.state?.running} ${c.restartCount ?? 0}`);
      return out;
    },
    async containers(app) {
      const out: Container[] = [];
      // A one-shot service that finished cleanly is done, not down (compose's `up` leaves it the same way).
      const pods = (await list("Pod", { [LABEL.app]: app.name })).items.filter((x) => live(x) && !(x.metadata.labels?.[LABEL.oneShot] && x.status?.phase === "Succeeded"));
      // No long-running pod (a one-shot still running does not hide it) is the app's own container down: exited, evicted or
      // CrashLoopBackOff, reported as exited so the probe's `exitedContainer` names it, never an empty list or a throw that
      // reads as a fault. A pod mid-rollout is phase Running (not Ready), so it counts here; only the Deployment's pod gone does not.
      if (!pods.some((x) => !x.metadata.labels?.[LABEL.oneShot]) && (await current(app).catch(() => undefined))) return [{ Service: "app", State: "exited", ExitCode: 0 }];
      for (const p of pods) {
        const map = services(p);
        const probed = new Set((p.spec?.containers ?? []).filter((c: any) => c.readinessProbe).map((c: any) => c.name));
        for (const c of p.status?.containerStatuses ?? []) {
          const st = c.state ?? {};
          const State = st.running ? "running" : st.terminated ? "exited" : st.waiting?.reason === "CrashLoopBackOff" ? "restarting" : "created";
          out.push({ Service: map[c.name] ?? c.name, State, ...(probed.has(c.name) && st.running ? { Health: c.ready ? "healthy" : "starting" } : {}), ExitCode: st.terminated?.exitCode ?? c.lastState?.terminated?.exitCode ?? 0 });
        }
      }
      return out;
    },
    async logs(app, tail, service) {
      // ignore: a failed read reads as none
      const p = await podOf(app).catch(() => undefined);
      if (!p) return "";
      const parts = [];
      for (const [c, s] of Object.entries(services(p))) if (!service || s === service) parts.push((await kube.log(p.metadata.name, c, tail).catch((e: Error) => `(${e.message})\n`)).split("\n").filter(Boolean).map((l) => `${s}  | ${l}`).join("\n"));
      return parts.join("\n");
    },
    stats: async () => undefined,
    async run(app, service, script, timeoutMs, sha) {
      if (!SERVICE.test(service)) throw new Error("bad service or script name");
      const c = runCommand(script, timeoutMs); // the command `docker compose exec` runs (run.ts)
      const p = await podOf(app, sha);
      return execOrThrow(p, containerFor(p, service), ["env", ...c.env, ...c.argv], { timeoutMs: timeoutMs + 30_000 });
    },
    apps: async () => [...new Set((await list("Deployment", { [LABEL.managed]: "apps" })).items.map((d) => String(d.metadata.labels?.[LABEL.app] ?? "")).filter(Boolean))],
    /**
     * The handover to a platform that owns isolation: every Cilium policy this runtime made for an app (a preview's too) is
     * removed. Only with `cilium` off, where the chart grants delete alone: a leftover policy would keep admitting traffic the
     * platform's own rules deny, and nothing else ever lists policies then. Answers how many it removed. A failed list or delete
     * is retried a few times before it throws, so a transient API error doesn't leave a policy to the next restart.
     */
    async sweepPolicies() {
      if (o.cilium) return 0;
      const doomed = await retry(async () => (await list("CiliumNetworkPolicy", { [LABEL.managed]: "apps" }, true)).items);
      for (const x of doomed) await retry(() => kube.remove(objectPath({ apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name: x.metadata.name, namespace: ns } })));
      return doomed.length;
    },
    /**
     * The other direction: with the chart owning the policies again, a running app has the one its next reconcile would make
     * (that reconcile skips an app already settled at its commit). Services already present are left as they are. `apps` is
     * the registry's: a deployment no longer declared is reap's to remove, never restored.
     */
    async restorePolicies(deployed: App[]) {
      if (!o.cilium) return 0;
      const have = new Set((await retry(async () => (await list("CiliumNetworkPolicy", { [LABEL.managed]: "apps" }, true)).items)).map((x) => String(x.metadata.name)));
      // The app's networks are its running pods' net labels (what its policy admits beside its own pods): read from its Deployment.
      const nets = new Map((await retry(async () => (await list("Deployment", { [LABEL.managed]: "apps" })).items)).map((d) => [String(d.metadata.labels?.[LABEL.app] ?? ""), Object.keys(d.spec?.template?.metadata?.labels ?? {}).filter((l) => l.startsWith("aidenhq.ai/net-"))]));
      let made = 0;
      for (const app of deployed) {
        if (have.has(deploymentOf(app))) continue;
        await retry(() => kube.apply(appPolicy(app, nets.get(app.name) ?? [], { instance: o.instance, namespace: ns })));
        made++;
      }
      return made;
    },
    async execIn(t, argv, opt = {}) {
      const p = await podOf({ name: t.app });
      return execOrThrow(p, containerFor(p, t.service), argv, { ...(opt.input !== undefined ? { input: opt.input } : {}), timeoutMs: opt.timeout ?? 900_000 });
    },
    instanceOf: (t) => podOf({ name: t.app }).then((p) => `${p.metadata.uid}/${(p.status?.containerStatuses ?? []).find((c: any) => services(p)[c.name] === t.service)?.containerID ?? ""}`, () => undefined),
    door(app, compose) {
      const [n, s] = Object.entries<any>(compose?.services ?? {}).find(([, s]) => s.ports?.length) ?? [];
      return n ? `${serviceName(app, n)}:${Number(s.ports[0].target)}` : undefined;
    },
    address: async (app) => String((await podOf(app)).status?.podIP ?? ""),
    /**
     * One renderer script (view.ts, checks.ts) in a fresh render Job of the computer image, as `docker run --rm` does on a host:
     * its stdout. `web` reaches only the public Internet; `app` also that app's pod (its policy admits this app's renders
     * alone). `input` (it may carry a one-time code) is made once the pod runs and goes on stdin, never into the spec.
     */
    async render(at, script, input, timeoutMs) {
      if (!o.browserImage) throw new Error("no computer image (AIDENHQ_BROWSER_IMAGE): the page renderer can't start");
      const name = `render-${randomBytes(5).toString("hex")}`;
      const labels = { "app.kubernetes.io/name": "aidenhq", [RENDER.of]: o.instance, [RENDER.kind]: at.app ? "app" : "web", ...(at.app ? { [RENDER.app]: at.app } : {}), ...(at.internet === false ? { [RENDER.noInternet]: "1" } : {}) };
      const deadline = Math.ceil(timeoutMs / 1000) + 180; // the image pull and the start, then the script's own limit
      const job: KubeObject = {
        apiVersion: "batch/v1", kind: "Job", metadata: { name, namespace: ns, labels },
        spec: {
          backoffLimit: 0, activeDeadlineSeconds: deadline, ttlSecondsAfterFinished: 60,
          template: {
            metadata: { labels, annotations: { "linkerd.io/inject": "disabled" } },
            spec: {
              restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false,
              ...(o.untrustedClass ? { runtimeClassName: o.untrustedClass } : {}),
              ...(o.nodeSelector && Object.keys(o.nodeSelector).length ? { nodeSelector: o.nodeSelector } : {}),
              ...(o.tolerations?.length ? { tolerations: o.tolerations } : {}),
              securityContext: { runAsUser: 65534, runAsGroup: 65534, runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
              containers: [{
                name: "browser", image: o.browserImage, command: ["sleep", String(deadline)], workingDir: "/tmp",
                env: [{ name: "HOME", value: "/tmp" }, { name: "RENDER_SCRIPT", value: script }],
                resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { cpu: "1", memory: "1536Mi" } },
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
                volumeMounts: [{ name: "tmp", mountPath: "/tmp" }],
              }],
              // On disk, not memory: Chrome's profile and cache would count against the memory limit.
              volumes: [{ name: "tmp", emptyDir: { sizeLimit: "512Mi" } }],
            },
          },
        },
      };
      await kube.apply(job);
      try {
        let p: any;
        for (let i = 0; i < 90; i++) {
          p = (await list("Pod", { "batch.kubernetes.io/job-name": name })).items[0];
          if (p?.status?.phase === "Failed" || p?.status?.phase === "Succeeded") throw new Error(`the render pod stopped before it rendered (${p.status.phase}${p.status.reason ? `: ${p.status.reason}` : ""})`);
          if (p?.status?.containerStatuses?.[0]?.state?.running) break;
          p = undefined;
          await sleep(2000);
        }
        if (!p) throw new Error("the render pod didn't start within 3 minutes");
        const r = await kube.exec(p.metadata.name, "browser", ["sh", "-c", 'exec node -e "$RENDER_SCRIPT"'], { input: JSON.stringify(await input()), timeoutMs, stdout: true });
        if (r.code !== 0) throw new Error(`the renderer failed${r.timedOut ? " (timed out)" : ""} (exit ${r.code}): ${r.out.trim().slice(-300)}`);
        return r.stdout;
      } finally {
        // ignore: ttlSecondsAfterFinished and the deadline reap it otherwise
        await kube.remove(objectPath(job)).catch(() => undefined); // ttlSecondsAfterFinished and the deadline reap it otherwise
      }
    },
    /**
     * The identity gate's scan (checks.ts IDENTITY_SCRIPT) of the app pod, from apps-mcp: the pod's TCP listeners as the
     * platform's own container in that pod reads them (an ephemeral container of apps-mcp's image, sharing the pod's network
     * namespace: never the app's own binaries), each probed on the pod's address. A listener bound to loopback only is
     * reachable from nothing outside the pod, so it isn't probed.
     */
    async scan(app, compose, input) {
      let p = await podOf(app);
      if (!o.scanImage) throw new Error("no scan image (AIDENHQ_SCAN_IMAGE): the identity gate can't read the app's sockets");
      const scanning = (x: any) => (x.status?.ephemeralContainerStatuses ?? []).some((c: any) => c.name === SCAN && c.state?.running);
      if (!(p.spec?.ephemeralContainers ?? []).some((c: any) => c.name === SCAN)) {
        const r = await kube.request("PATCH", `/api/v1/namespaces/${ns}/pods/${p.metadata.name}/ephemeralcontainers`, { spec: { ephemeralContainers: [{ name: SCAN, image: o.scanImage, command: ["sleep", "infinity"], securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } } }] } }, "application/strategic-merge-patch+json");
        if (r.status >= 300) throw new Error(`adding the scan container to ${p.metadata.name}: ${r.status}`);
      }
      for (let i = 0; i < 60 && !scanning(p); i++) { await sleep(2000); p = (await kube.request<any>("GET", `/api/v1/namespaces/${ns}/pods/${p.metadata.name}`)).json; }
      if (!scanning(p)) throw new Error(`the scan container in ${p.metadata.name} didn't start`);
      const dir = mkdtempSync(join(tmpdir(), "scan-"));
      try {
        mkdirSync(join(dir, "net"));
        for (const f of ["tcp", "tcp6"]) writeFileSync(join(dir, "net", f), await execOrThrow(p, SCAN, ["cat", `/proc/net/${f}`], { timeoutMs: 30_000 }));
        const scan = await new Promise<string>((ok, no) => {
          const child = execFile(process.execPath, ["-e", IDENTITY_SCRIPT], { timeout: 300_000, maxBuffer: 10e6 }, (err, stdout) => (err ? no(err) : ok(stdout)));
          child.stdin?.end(JSON.stringify({ ...input, proc: dir, all: true, loopback: false, ips: [p.status?.podIP] }));
        });
        const declared = Object.entries<any>(compose.services ?? {}).find(([, s]) => s.ports?.length || s.expose?.length)?.[0] ?? Object.keys(compose.services ?? {})[0] ?? app.name;
        return { service: declared, scan: JSON.parse(scan) };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}
