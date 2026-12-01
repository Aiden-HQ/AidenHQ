import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it } from "bun:test";
import { createEngine } from "../src/deploy.js";
import { kubeRuntime } from "../src/kube-runtime.js";
import type { Kube, KubeObject } from "../src/kube.js";
import { parseApp } from "../src/registry.js";
import { openStore } from "../src/store.js";

// An in-memory API server: applied objects, and one Running pod per Deployment at its template's labels.
function fakeKube() {
  const objects = new Map<string, KubeObject>();
  const execs: { pod: string; container: string; argv: string[] }[] = [];
  const pods = () => [...objects.values()].filter((o) => o.kind === "Deployment").map((d) => ({ metadata: { name: `${d.metadata.name}-${d.spec.template.metadata.labels["aidenhq.ai/app-sha"]}`, uid: "u1", labels: d.spec.template.metadata.labels, annotations: d.spec.template.metadata.annotations }, spec: d.spec.template.spec, status: { phase: "Running", podIP: "10.0.0.7", containerStatuses: d.spec.template.spec.containers.map((c: any) => ({ name: c.name, state: { running: {} }, restartCount: 0, ready: true })) } }));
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
    async remove(path) { for (const k of objects.keys()) if (k.endsWith(`/${path.split("/").pop()}`) && path.includes(k.split("/")[0]!.toLowerCase())) objects.delete(k); },
    exec: async (pod, container, argv) => (execs.push({ pod, container, argv }), { code: 0, out: "migrated\n" }),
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
