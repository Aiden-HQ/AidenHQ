import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it } from "bun:test";
import { createEngine } from "../src/deploy.js";
import { kubeObjects, kubeRuntime, NoPod } from "../src/kube-runtime.js";
import type { Kube, KubeObject } from "../src/kube.js";
import { parseApp } from "../src/registry.js";
import { openStore } from "../src/store.js";

// An in-memory API server: applied objects, and one Running pod per Deployment (and per render Job) at its template's labels.
function fakeKube(execResult = { code: 0, out: "migrated\n", stdout: "migrated\n" }) {
  const objects = new Map<string, KubeObject>();
  const execs: { pod: string; container: string; argv: string[]; input?: string }[] = [];
  const pods = () => [...objects.values()].filter((o) => o.kind === "Deployment" || o.metadata.name.startsWith("render-")).map((d) => ({ metadata: { name: `${d.metadata.name}-${d.spec.template.metadata.labels["aidenhq.ai/app-sha"] ?? "pod"}`, uid: "u1", labels: { ...d.spec.template.metadata.labels, ...(d.kind === "Job" ? { "batch.kubernetes.io/job-name": d.metadata.name } : {}) }, annotations: d.spec.template.metadata.annotations }, spec: d.spec.template.spec, status: { phase: "Running", podIP: "10.0.0.7", containerStatuses: d.spec.template.spec.containers.map((c: any) => ({ name: c.name, state: { running: {} }, restartCount: 0, ready: true })) } }));
  const matches = (labels: Record<string, string> = {}, sel: string) => sel.split(",").every((kv) => { const [k, v] = kv.split("="); return labels[k!] === v; });
  const kube: Kube = {
    namespace: "acme",
    async request(method: string, path: string): Promise<any> {
      const sel = decodeURIComponent(/labelSelector=([^&]+)/.exec(path)?.[1] ?? "");
      if (method === "GET" && /\/pods\?/.test(path)) return { status: 200, json: { items: pods().filter((p) => matches(p.metadata.labels, sel)) } };
      const kind = { deployments: "Deployment", services: "Service", jobs: "Job", ciliumnetworkpolicies: "CiliumNetworkPolicy", httproutes: "HTTPRoute" }[/\/(deployments|services|jobs|ciliumnetworkpolicies|httproutes)/.exec(path)?.[1] ?? ""];
      if (method === "GET" && path.includes("?")) return { status: 200, json: { items: [...objects.values()].filter((o) => o.kind === kind && matches(o.metadata.labels, sel)) } };
      if (method === "GET") { const o = objects.get(`${kind}/${path.split("/").pop()}`); return o ? { status: 200, json: o } : { status: 404, json: {} }; }
      return { status: 200, json: {} };
    },
    apply: async (o) => (objects.set(`${o.kind}/${o.metadata.name}`, structuredClone(o)), o),
    async remove(path) {
      const kind = { deployments: "Deployment", services: "Service", jobs: "Job", ciliumnetworkpolicies: "CiliumNetworkPolicy", httproutes: "HTTPRoute" }[/\/(deployments|services|jobs|ciliumnetworkpolicies|httproutes)\//.exec(path)?.[1] ?? ""];
      objects.delete(`${kind}/${path.split("/").pop()}`);
    },
    exec: async (pod, container, argv, o) => (execs.push({ pod, container, argv, input: o?.input }), execResult),
    log: async () => "",
  };
  return { kube, objects, execs };
}

it("deploys, runs on the live revision, and rolls a bad deploy back", async () => {
  const root = mkdtempSync(`${tmpdir()}/vol-`), src = mkdtempSync(`${tmpdir()}/src-`);
  writeFileSync(`${src}/compose.yaml`, "services: {}\n");
  const { kube, objects, execs } = fakeKube();
  const rt = kubeRuntime({ kube, cilium: true, route: { host: "aidenapp-acme--{app}.example.com", gateway: "gateways/edge" }, instance: "acme", claim: "data", root, appsData: `${root}/data/apps`, sleep: async () => {} });
  const sha = () => objects.get("Deployment/app-demo")?.spec.template.metadata.labels["aidenhq.ai/app-sha"];
  const store = openStore(":memory:");
  let out = "", now = 0;
  const engine = createEngine({
    runtime: rt, store, appsData: `${root}/data/apps`, secretsDir: "/none", hostSecretsDir: "/none", identityKeysHostFile: "secret://runtime/identity__keys.json", tailnetNode: () => false,
    exec: async () => JSON.stringify({ services: { web: { image: "registry.example/web@sha256:" + "a".repeat(64), restart: "unless-stopped", ports: [{ target: 8080, published: "8080", host_ip: "127.0.0.1" }] } } }),
    checkout: async (_a, s) => ((out = s ?? "v1"), { sha: out, dir: src }),
    probe: async () => ({ ok: sha() === "v1", ms: 1 }),
    now: () => now, sleep: async (ms) => void (now += ms),
  });
  const app = parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080 });
  expect(await engine.deploy(app, { sha: "v1", by: "t" })).toMatchObject({ status: "healthy" });
  const pod = objects.get("Deployment/app-demo")!.spec.template.spec;
  expect(pod.hostAliases[0]).toEqual({ ip: "127.0.0.1", hostnames: ["web", "edge-demo"] });
  expect(pod.containers[0].volumeMounts.find((m: any) => m.mountPath === "/run/secrets/AIDENHQ_IDENTITY_KEYS")).toBeTruthy();
  expect(objects.get("Service/app-demo-web-1")!.spec.ports).toEqual([{ name: "p8080", port: 8080, targetPort: 8080 }]);
  expect(objects.has("CiliumNetworkPolicy/app-demo")).toBe(true);
  expect(objects.get("HTTPRoute/app-demo")!.spec).toEqual({ parentRefs: [{ kind: "Gateway", name: "edge", namespace: "gateways" }], hostnames: ["aidenapp-acme--demo.example.com"], rules: [{ matches: [{ path: { type: "PathPrefix", value: "/" } }], backendRefs: [{ name: "gate", port: 8080 }], timeouts: { request: "1h" } }] });
  expect(rt.door(app, engine.compose(app))).toBe("app-demo-web-1:8080");

  expect(await engine.run(app, { script: "migrate", service: "web", sha: "v1", timeoutMs: 60_000 })).toMatchObject({ ok: true, output: "migrated\n" });
  expect(execs[0]).toMatchObject({ pod: "app-demo-v1", container: "web" });
  expect(execs[0]!.argv.slice(-3)).toEqual(["npm", "run", "migrate"]);

  expect(await engine.deploy(app, { sha: "v2", by: "t" })).toMatchObject({ status: "rolled_back", previous: "v1" });
  expect(sha()).toBe("v1");
});

it("renders in a one-shot render Job its app's policy admits, with the input on stdin, and removes the Job", async () => {
  const { kube, objects, execs } = fakeKube({ code: 0, out: "chrome noise\n{}", stdout: '{"status":200}' });
  const rt = kubeRuntime({ kube, cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", untrustedClass: "gvisor", browserImage: "registry.example/computer@sha256:" + "b".repeat(64), nodeSelector: { "cloud.google.com/compute-class": "sandboxed" }, tolerations: [{ key: "sandbox", operator: "Exists", effect: "NoSchedule" }], sleep: async () => {} });
  const applied: KubeObject[] = [];
  const apply = kube.apply;
  kube.apply = async (o) => (applied.push(structuredClone(o)), apply(o));
  expect(await rt.render({ app: "demo" }, "SCRIPT", async () => ({ url: "http://10.0.0.7:8080/", code: "one-time" }), 45_000)).toBe('{"status":200}');
  const job = applied.find((o) => o.kind === "Job")!;
  const pod = job.spec.template.spec;
  expect(job.spec.template.metadata.labels).toEqual({ "app.kubernetes.io/name": "aidenhq", "aidenhq.ai/renders-of": "acme", "aidenhq.ai/render": "app", "aidenhq.ai/render-app": "demo" });
  expect(pod).toMatchObject({ runtimeClassName: "gvisor", automountServiceAccountToken: false, securityContext: { runAsNonRoot: true }, nodeSelector: { "cloud.google.com/compute-class": "sandboxed" }, tolerations: [{ key: "sandbox", operator: "Exists", effect: "NoSchedule" }] });
  expect(pod.containers[0]).toMatchObject({ image: "registry.example/computer@sha256:" + "b".repeat(64), securityContext: { readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } } });
  expect(pod.containers[0].env).toContainEqual({ name: "RENDER_SCRIPT", value: "SCRIPT" });
  expect(JSON.stringify(job)).not.toContain("one-time");
  expect(execs[0]).toMatchObject({ container: "browser", argv: ["sh", "-c", 'exec node -e "$RENDER_SCRIPT"'], input: '{"url":"http://10.0.0.7:8080/","code":"one-time"}' });
  expect([...objects.keys()].some((k) => k.startsWith("Job/render-"))).toBe(false);

  // An app with internet: false renders without public Internet: its render pod carries the label the chart's policy excludes.
  await rt.render({ app: "demo", internet: false }, "SCRIPT", async () => ({}), 45_000);
  expect(applied.filter((o) => o.kind === "Job").at(-1)!.spec.template.metadata.labels).toMatchObject({ "aidenhq.ai/render-app": "demo", "aidenhq.ai/render-no-internet": "1" });

  // The app's own policy admits that app's renders, and only those.
  const { objects: built } = kubeObjects(parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080 }), { services: { web: { image: "x", restart: "always", ports: [{ target: 8080 }] } } } as any, "v1", { cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", namespace: "acme" });
  expect(built.find((o) => o.kind === "CiliumNetworkPolicy")!.spec.ingress[0].fromEndpoints).toContainEqual({ matchLabels: { "aidenhq.ai/renders-of": "acme", "aidenhq.ai/render-app": "demo" } });

  // An app that calls connections reaches the kernel's apps listener, its port alone; one that doesn't, no kernel port at all.
  const kernel = { toEndpoints: [{ matchLabels: { "app.kubernetes.io/instance": "acme", "app.kubernetes.io/component": "kernel" } }], toPorts: [{ ports: [{ port: "3133", protocol: "TCP" }] }] };
  expect(built.find((o) => o.kind === "CiliumNetworkPolicy")!.spec.egress).not.toContainEqual(kernel);
  const caller = kubeObjects(parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080, calls: { github: ["pull_request_read"] } }), { services: { web: { image: "x", restart: "always", ports: [{ target: 8080 }] } }, networks: { tools: { name: "aidenhq-apps-tools", external: true } } } as any, "v1", { cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", namespace: "acme" });
  expect(caller.objects.find((o) => o.kind === "CiliumNetworkPolicy")!.spec.egress).toContainEqual(kernel);

  // Without the chart's policies (the platform owns isolation) no policy is built, so none is written.
  const plain = kubeObjects(parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080 }), { services: { web: { image: "x", restart: "always", ports: [{ target: 8080 }] } } } as any, "v1", { instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", namespace: "acme" });
  expect(plain.objects.some((o) => o.kind === "CiliumNetworkPolicy")).toBe(false);

  const failing = fakeKube({ code: 1, out: "boom", stdout: "" });
  const rt2 = kubeRuntime({ kube: failing.kube, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", browserImage: "img", sleep: async () => {} });
  await expect(rt2.render({}, "SCRIPT", async () => ({}), 45_000)).rejects.toThrow(/renderer failed/);
  expect([...failing.objects.keys()].some((k) => k.startsWith("Job/render-"))).toBe(false);
});

it("places trusted apps on the core nodes, untrusted ones on the job nodes, and refuses an untrusted app that needs the data volume", () => {
  const o = { cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", namespace: "acme", untrustedClass: "gvisor", nodeSelector: { pool: "sandbox" }, core: { nodeSelector: { pool: "core" } } };
  const compose = (volumes?: unknown[]) => ({ services: { web: { image: "x", restart: "always", ports: [{ target: 8080 }], ...(volumes ? { volumes } : {}) } } }) as any;
  const app = (untrusted: boolean) => parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080, untrusted });
  const pod = (u: boolean) => kubeObjects(app(u), compose(), "v1", o).objects.find((x) => x.kind === "Deployment")!.spec.template.spec;
  expect(pod(false).nodeSelector).toEqual({ pool: "core" });
  expect(pod(true).nodeSelector).toEqual({ pool: "sandbox" });
  expect(() => kubeObjects(app(true), compose([{ type: "volume", source: "db", target: "/db" }]), "v1", o)).toThrow(/app demo is untrusted and mounts the instance's data/);
});

it("refuses an untrusted app whose one-shot service needs the data volume before it applies anything", async () => {
  const o = { cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", namespace: "acme", untrustedClass: "gvisor", nodeSelector: { pool: "sandbox" }, core: { nodeSelector: { pool: "core" } } };
  const compose = { services: {
    web: { image: "x", restart: "always", ports: [{ target: 8080 }] },
    migrate: { image: "x", restart: "no", volumes: [{ type: "volume", source: "db", target: "/db" }] },
  } } as any;
  const app = parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080, untrusted: true });
  // The first pass (no app pod address yet) already refuses: the one-shot pod's rule is checked there.
  expect(() => kubeObjects(app, compose, "v1", o)).toThrow(/app demo is untrusted and mounts the instance's data/);

  const { kube, objects } = fakeKube();
  const applied: string[] = [];
  const apply = kube.apply;
  kube.apply = async (x) => (applied.push(`${x.kind}/${x.metadata.name}`), apply(x));
  const rt = kubeRuntime({ kube, ...o, sleep: async () => {} });
  await expect(rt.up(app, compose, "v1")).rejects.toThrow(/untrusted and mounts the instance's data/);
  expect(applied).toEqual([]);
  expect([...objects.keys()]).toEqual([]);
});

it("treats the same tolerations in another order as the same placement", () => {
  const tol = [{ key: "a", operator: "Exists", effect: "NoSchedule" }, { key: "b", operator: "Exists", effect: "NoSchedule" }];
  const o = { cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", namespace: "acme", untrustedClass: "gvisor", nodeSelector: { pool: "same" }, tolerations: [tol[1], tol[0]], core: { nodeSelector: { pool: "same" }, tolerations: tol } };
  const app = parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080, untrusted: true });
  const compose = { services: { web: { image: "x", restart: "always", ports: [{ target: 8080 }], volumes: [{ type: "volume", source: "db", target: "/db" }] } } } as any;
  expect(() => kubeObjects(app, compose, "v1", o)).not.toThrow();
});

it("keeps the running app when a preflight refusal applies nothing", async () => {
  const o = { cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", namespace: "acme", untrustedClass: "gvisor", nodeSelector: { pool: "sandbox" }, core: { nodeSelector: { pool: "core" } } };
  const compose = { services: { web: { image: "x", restart: "always", ports: [{ target: 8080 }], volumes: [{ type: "volume", source: "db", target: "/db" }] } } } as any;
  const app = parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080, untrusted: true });
  const rt = kubeRuntime({ kube: fakeKube().kube, ...o, sleep: async () => {} });
  expect(() => kubeObjects(app, compose, "v1", o)).toThrow(/untrusted and mounts the instance's data/);
  // The last deploy records what the refusal leaves running: `deploy` must not treat it as a started rollout.
  const { objects } = fakeKube();
  expect(objects.size).toBe(0);
  await expect(rt.up(app, compose, "v1")).rejects.toThrow(/untrusted and mounts the instance's data/);
});

it("removes the app policies it made before the platform took over isolation, and none while it owns them", async () => {
  const policy = (name: string) => ({ apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name, namespace: "acme", labels: { "aidenhq.ai/managed": "apps", "aidenhq.ai/app": name.replace(/^app-/, "") } }, spec: {} });
  const handover = fakeKube();
  await handover.kube.apply(policy("app-demo"));
  await handover.kube.apply(policy("app-preview-x"));
  const off = kubeRuntime({ kube: handover.kube, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", sleep: async () => {} });
  expect(off.ownsPolicies).toBe(false);
  expect(await off.sweepPolicies()).toBe(2);
  expect([...handover.objects.keys()].filter((k) => k.startsWith("CiliumNetworkPolicy/"))).toEqual([]);

  const owned = fakeKube();
  await owned.kube.apply(policy("app-demo"));
  const on = kubeRuntime({ kube: owned.kube, cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", sleep: async () => {} });
  expect(on.ownsPolicies).toBe(true);
  expect(await on.sweepPolicies()).toBe(0);
  expect(owned.objects.has("CiliumNetworkPolicy/app-demo")).toBe(true);
});

it("restores a running app's policy when the chart owns the policies again, and leaves an existing one", async () => {
  const { kube, objects } = fakeKube();
  const app = parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080 });
  objects.set("Deployment/app-demo", { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "app-demo", namespace: "acme", labels: { "aidenhq.ai/managed": "apps", "aidenhq.ai/app": "demo" } }, spec: { template: { metadata: { labels: { "aidenhq.ai/app": "demo", "aidenhq.ai/net-front": "1" } } } } });
  const other = parseApp({ name: "kept", repo: "example-org/kept", owner: "a", description: "d", port: 8080 });
  objects.set("CiliumNetworkPolicy/app-kept", { apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name: "app-kept", namespace: "acme", labels: { "aidenhq.ai/managed": "apps", "aidenhq.ai/app": "kept" } }, spec: { ingress: [{ fromEndpoints: [] }] } });
  const rt = kubeRuntime({ kube, cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", sleep: async () => {} });
  expect(await rt.restorePolicies([app, other])).toBe(1);
  const made = objects.get("CiliumNetworkPolicy/app-demo")!;
  expect(JSON.stringify(made)).toContain('"aidenhq.ai/net-front":"1"');
  expect(objects.get("CiliumNetworkPolicy/app-kept")).toMatchObject({ spec: { ingress: [{ fromEndpoints: [] }] } });
  // Off, there is nothing to restore: the platform owns the policies.
  const off = kubeRuntime({ kube: fakeKube().kube, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", sleep: async () => {} });
  expect(await off.restorePolicies([app])).toBe(0);
});

it("takes a platform without Cilium as having no policies to sweep", async () => {
  const kube = fakeKube().kube;
  kube.request = (async () => ({ status: 404, json: {} })) as Kube["request"];
  const rt = kubeRuntime({ kube, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", sleep: async () => {} });
  expect(await rt.sweepPolicies()).toBe(0);
});

it("labels every pod of an app without Internet", () => {
  const label = (internet: boolean) => kubeObjects(parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", internet }), { services: { web: { image: "x", restart: "always" } } } as any, "v1", { cilium: true, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", namespace: "acme" }).objects.find((x) => x.kind === "Deployment")!.spec.template.metadata.labels["aidenhq.ai/app-no-internet"];
  expect(label(false)).toBe("1");
  expect(label(true)).toBeUndefined();
});

// A hosted app whose Deployment has no running pod (its pod exited, was evicted, or is in CrashLoopBackOff) must read as the
// app's containers down: `containers()` returns the exited container so a probe raises `exited`, not an empty list (which a
// probe would read as healthy) nor a throw (which would read as a platform fault). Its address lookup names NoPod.
it("a Deployment with no running pod reads as its container exited, not no containers", async () => {
  const kube: Kube = {
    namespace: "acme",
    async request(method: string, path: string): Promise<any> {
      if (method === "GET" && /\/pods\?/.test(path)) return { status: 200, json: { items: [] } }; // its pod is gone
      if (method === "GET" && /\/deployments\/app-demo$/.test(path)) return { status: 200, json: { spec: { template: { metadata: { labels: { "aidenhq.ai/app-sha": "v1" } } } } } };
      return { status: 200, json: {} };
    },
    apply: async (o) => o,
    remove: async () => {},
    exec: async () => ({ code: 0, out: "", stdout: "" }),
    log: async () => "",
  };
  const rt = kubeRuntime({ kube, instance: "acme", claim: "data", root: "/aidenhq", appsData: "/aidenhq/data/apps", sleep: async () => {} });
  const app = parseApp({ name: "demo", repo: "example-org/demo", owner: "a", description: "d", port: 8080 });
  expect(await rt.containers(app)).toEqual([{ Service: "app", State: "exited", ExitCode: 0 }]);
  await expect(rt.address(app)).rejects.toBeInstanceOf(NoPod);
});
