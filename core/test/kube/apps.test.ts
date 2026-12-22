// Apps on Kubernetes: a generation is a Deployment and a Service of its own, the gate's three doors in policy mode across a
// generation change (visitors reach the new generation's Service, the app door and the canary's door answer by NetworkPolicy, not
// address), one stable route per hostname, hostnames refused outside the instance or over 63 characters a label, and a pause or a
// node move starting again exactly the apps that ran.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http, { request, type IncomingHttpHeaders, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { gateHosts, hostProblem, kubeApps, kubeRuntime, syncRoutes } from "../../src/kube/index.ts";
import { writeFileSync } from "node:fs";
import { launchInputs } from "../../launcher/kinds.ts";
import type { AppSpec } from "../../launcher/protocol.ts";
import { createAppDoor, createGate, parsePool, SESSION_COOKIE, target, type Table } from "../../modules/apps-platform/gate/src/gate.ts";
import { createPassDoor } from "../../modules/apps-platform/gate/src/pass-door.ts";
import { signer } from "../../modules/apps-platform/gate/src/identity.ts";
import { kernelClient } from "../../modules/apps-platform/gate/src/kernel.ts";
import { fakeApi } from "./fake-api.ts";
import { world } from "./world.ts";

const root = mkdtempSync(join(tmpdir(), "kube-apps-"));
const placement = { class: "aiden-sandbox", runtimeClass: "gvisor", tolerations: [], node: "node-a" };
const DOMAIN = "example.aidenhq.example.com";
const IMAGE = `europe-docker.pkg.dev/p/builds/example/notes@sha256:${"a".repeat(64)}`;
const spec: AppSpec = { image: IMAGE, port: 8080, health: "/health", limits: { memoryMb: 512, cpus: 1, pids: 256 }, stateful: true, env: { MODE: "x" }, secrets: { AIDENHQ_APP_TOKEN: "app-token" } };
const inputs = (gen: number) => launchInputs("app-notes", gen, { kind: "app", ...spec }, { state: join(root, "launcher"), runtime: "runsc", network: "aidenhq-core-boxes", boxUrl: "http://host:8200", user: "0:0", now: Date.now() });

// Each generation's Service answers as itself: the test's own connections stand in for cluster DNS.
const services = new Map<string, number>();
const apps: Server[] = [];
let kernel: ReturnType<typeof Bun.serve>;
let table: Table;
let renderAt = "";
const SECRET = "gate-secret";
const original = http.globalAgent;
const listen = (s: Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
async function appServer(name: string) {
  const s = http.createServer((_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end(`from ${name}`));
  apps.push(s);
  services.set(name, await listen(s));
}

beforeAll(() => {
  // An Agent whose connections the test routes by Service name (cluster DNS here); as: the global agent's own type
  http.globalAgent = new (class extends http.Agent {
    override createConnection(o: http.ClientRequestArgs, cb?: (err: Error | null, stream: Duplex) => void) {
      const port = services.get(o.host ?? "");
      const sock = net.createConnection({ host: "127.0.0.1", port: port ?? Number(o.port) }, () => cb?.(null, sock));
      return sock;
    }
  })() as never;
  kernel = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (req.headers.get("x-aidenhq-gate") !== SECRET) return new Response("not found", { status: 404 });
      if (u.pathname === "/v1/gate/routes") return Response.json(table);
      if (u.pathname === "/v1/gate/who") return Response.json({ email: "o@x.test", name: "Owner", role: "admin", app: "notes" });
      // A page render's pass, for the generation the kernel names.
      if (u.pathname === "/v1/gate/app-session") return Response.json({ app: "notes", agent: "scout", origin: "http://gate:3132", until: Date.now() + 60_000, read_only: true, address: renderAt });
      if (u.pathname.startsWith("/apps/v1/")) return Response.json({ called: u.pathname, auth: req.headers.get("authorization") });
      return new Response("not found", { status: 404 });
    },
  });
});
afterAll(async () => {
  http.globalAgent = original;
  for (const s of apps) s.close();
  await kernel.stop(true);
  rmSync(root, { recursive: true, force: true });
});

type Res = { status: number; headers: IncomingHttpHeaders; body: string };
const hit = (port: number, o: { host: string; path?: string; method?: string; headers?: Record<string, string>; body?: string }) =>
  new Promise<Res>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, method: o.method ?? "GET", path: o.path ?? "/", headers: { host: o.host, ...o.headers }, agent: original }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on("error", reject);
    r.end(o.body);
  });

describe("apps on Kubernetes", () => {
  test("all three gate doors across an app generation change; one stable route per hostname", async () => {
    const k = fakeApi();
    k.deploymentPods = true;
    const rt = kubeRuntime(k, { placement, registry: "europe-docker.pkg.dev/p/aidenhq", dataRoot: root, probe: async () => true });
    const a = rt.apps!;
    await a.start("app-notes", 1, spec, inputs(1));
    await appServer("app--app-notes-g1");

    // The generation's own objects: its pod on the host's node under gVisor, its secrets a Secret (never the claim), its /data a
    // folder of the app's own on the claim, the image as the build service pushed it.
    const d = k.must("deployments", "app--app-notes-g1");
    const pod = d.spec.template.spec;
    expect(d.spec.template.metadata.labels).toMatchObject({ "aidenhq.ai/role": "app", "aidenhq.ai/app": "app-notes", "aidenhq.ai/part": "app", "aidenhq.ai/owner": "host" });
    expect(pod.runtimeClassName).toBe("gvisor");
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.containers[0].image).toBe(IMAGE);
    expect(pod.containers[0].volumeMounts).toEqual([{ name: "data", mountPath: "/data", subPath: "apps/app-notes/aidenhq-app-notes-data", readOnly: false }, { name: "secrets", mountPath: "/run/secrets", readOnly: true }]);
    expect(pod.volumes).toContainEqual({ name: "secrets", secret: { secretName: "app--app-notes-g1-secrets", defaultMode: 0o444 } });
    expect(k.must("secrets", "app--app-notes-g1-secrets").stringData).toEqual({ AIDENHQ_APP_TOKEN: "app-token" });
    expect(existsSync(join(root, "apps/app-notes/aidenhq-app-notes-data"))).toBe(true);
    expect(k.must("services", "app--app-notes-g1").spec.selector).toEqual({ "aidenhq.ai/name": "app--app-notes-g1" });

    const [box] = await rt.list("app-notes");
    expect(box).toMatchObject({ kind: "app", gen: 1, state: "running", service: null, memoryMb: 512 });
    const s1 = await a.status(box!);
    expect(s1).toMatchObject({ gen: 1, state: "running", healthy: true, address: "app--app-notes-g1:8080" });

    // The gate in policy mode: the kernel's table names the generation's Service.
    const pool = parsePool("policy");
    const key = signer(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    let clock = 0;
    const kc = () => kernelClient({ url: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET, now: () => (clock += 600_000) });
    const host = `notes.${DOMAIN}`;
    table = { login: "password", signin: `https://${DOMAIN}`, hosts: { [host]: { app: "notes", origin: `https://${host}` } }, apps: { notes: { address: s1.address } } };
    const visitor = createGate({ kernel: kc(), signer: () => key, pool, log: () => undefined });
    const appDoor = createAppDoor({ kernel: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET, pool });
    const testDoor = createPassDoor({ kernel: kc(), signer: () => key, appsSigner: () => key, secret: () => SECRET, pool, log: () => undefined });
    const [vp, ap, tp] = await Promise.all([listen(visitor), listen(appDoor), listen(testDoor)]);
    const cookie = { cookie: `${SESSION_COOKIE}=${"s".repeat(43)}` };
    try {
      expect(await hit(vp, { host, path: "/", headers: cookie })).toMatchObject({ status: 200, body: "from app--app-notes-g1" });
      // The app door (:3131) and the pass door (:3132) admit their callers by NetworkPolicy: any peer that reaches them is served.
      expect(await hit(ap, { host: "gate:3131", method: "POST", path: "/apps/v1/c/notes/mcp", headers: { authorization: "Bearer ahqa_x" } })).toMatchObject({ status: 200 });
      expect((await hit(tp, { host: "notes.canary.localhost:3132" })).status).toBe(401);
      // Hosted, every non-browser caller reaches the generation's Service through the pass door: the kernel's own request, and a
      // page render's browser with its pass.
      const ask = await hit(tp, { host: "gate:3132", method: "POST", path: "/v1/request", headers: { "x-aidenhq-gate": SECRET, "content-type": "application/json" }, body: JSON.stringify({ app: "notes", address: s1.address, as: { agent: "scout", role: "member", methods: ["GET"], path: "/x" }, request: { method: "GET", path: "/x", headers: {} }, timeoutMs: 5000 }) });
      expect(JSON.parse(ask.body)).toMatchObject({ status: 200, body: "from app--app-notes-g1" });
      renderAt = s1.address ?? "";
      expect(await hit(tp, { host: "gate:3132", path: "/", headers: { "x-aidenhq-app-session": `ahqr_${"r".repeat(43)}` } })).toMatchObject({ status: 200, body: "from app--app-notes-g1" });

      const routes = await syncRoutes(k, { appDomain: DOMAIN, parents: [{ name: "aidenhq", namespace: "gateway-system" }], hosts: [host] });
      expect(routes.routed).toEqual([host]);
      const route = k.must("httproutes", "app-host-notes");
      expect(route.spec).toEqual({ parentRefs: [{ name: "aidenhq", namespace: "gateway-system" }], hostnames: [host], rules: [{ backendRefs: [{ name: "gate", port: 3130 }] }] });

      // Generation 2: generation 1 stops and is kept (zero replicas) for a restore; the new one answers at its own Service.
      await a.start("app-notes", 2, spec, inputs(2));
      await appServer("app--app-notes-g2");
      expect(k.must("deployments", "app--app-notes-g1").spec.replicas).toBe(0);
      expect(k.must("deployments", "app--app-notes-g1").metadata.annotations["aidenhq.ai/want"]).toBe("down");
      expect(k.objects.has("pods/app--app-notes-g1-0")).toBe(false);
      const b2 = (await rt.list("app-notes")).sort((x, y) => y.gen - x.gen)[0]!;
      const s2 = await a.status(b2);
      expect(s2.address).toBe("app--app-notes-g2:8080");
      table = { ...table, apps: { notes: { address: s2.address } } };
      expect(await hit(vp, { host, path: "/", headers: cookie })).toMatchObject({ status: 200, body: "from app--app-notes-g2" });
      expect(await hit(ap, { host: "gate:3131", method: "POST", path: "/apps/v1/c/notes/mcp", headers: { authorization: "Bearer ahqa_x" } })).toMatchObject({ status: 200 });
      expect((await hit(tp, { host: "notes.canary.localhost:3132" })).status).toBe(401);
      // The gate never reaches a name outside the apps' own (the kernel, Postgres, the host).
      for (const at of ["kernel:3000", "postgres:5432", "host:8300", "10.232.0.9:8080"]) expect(target(at, pool)).toBeUndefined();
      table = { ...table, apps: { notes: { address: "kernel:3000" } } };
      expect((await hit(vp, { host, path: "/", headers: cookie })).status).toBe(503);

      // The route did not move: nothing was written to it.
      const before = k.writes.filter((w) => w.includes("httproutes")).length;
      await syncRoutes(k, { appDomain: DOMAIN, parents: [{ name: "aidenhq", namespace: "gateway-system" }], hosts: [host] });
      expect(k.writes.filter((w) => w.includes("httproutes")).length).toBe(before);
      expect(k.must("httproutes", "app-host-notes").metadata.resourceVersion).toBe(route.metadata.resourceVersion);

      // A restore brings generation 1 back and removes 2.
      await a.restore("app-notes", 1, 2);
      expect(k.objects.has("deployments/app--app-notes-g2")).toBe(false);
      expect(k.must("deployments", "app--app-notes-g1").spec.replicas).toBe(1);
      // The app's host gone from the gate: its route goes.
      await syncRoutes(k, { appDomain: DOMAIN, parents: [], hosts: [] });
      expect(k.objects.has("httproutes/app-host-notes")).toBe(false);
    } finally {
      for (const s of [visitor, appDoor, testDoor]) s.close();
    }
  });

  test("a hostname with a label over 63 characters, or outside the instance, is refused with its reason; previews stay off", async () => {
    const k = fakeApi();
    const long = `${"x".repeat(64)}.${DOMAIN}`;
    const alerts: string[] = [];
    const r = await syncRoutes(k, { appDomain: DOMAIN, parents: [], hosts: [long, "notes.other.example.com", `deep.notes.${DOMAIN}`, `*.notes.${DOMAIN}`, `ok.${DOMAIN}`], alert: async (_id, text) => void alerts.push(text) });
    expect(r.routed).toEqual([`ok.${DOMAIN}`]);
    expect(r.refused.map((x) => x.host).sort()).toEqual([`*.notes.${DOMAIN}`, `deep.notes.${DOMAIN}`, long, "notes.other.example.com"].sort());
    expect(hostProblem(long, DOMAIN)).toContain("over the 63");
    expect(hostProblem("notes.other.example.com", DOMAIN)).toContain("outside this instance");
    expect(alerts).toHaveLength(4);
    expect([...k.objects.keys()].filter((x) => x.startsWith("httproutes/"))).toEqual(["httproutes/app-host-ok"]);
  });

  test("the hostnames are the gate's own: doors, shares, the module door and My apps; a preview's is not", async () => {
    const secret = join(root, "gate-secret");
    writeFileSync(secret, SECRET);
    table = { login: "password", signin: `https://${DOMAIN}`, my_apps: { host: `apps.${DOMAIN}` }, hosts: { [`notes.${DOMAIN}`]: { app: "notes", origin: "" }, [`door.${DOMAIN}`]: { app: "primer", origin: "", door: true, module: true }, [`pr-3.notes.${DOMAIN}`]: { app: "notes-pr-3", origin: "", parent: "notes" } }, apps: {} };
    expect((await gateHosts({ kernelUrl: `http://127.0.0.1:${kernel.port}`, secretFile: secret })()).sort()).toEqual([`apps.${DOMAIN}`, `door.${DOMAIN}`, `notes.${DOMAIN}`]);
  });

  test("a multi-service app is refused with its reason; a held instance starts no app", async () => {
    const k = fakeApi();
    let held = false;
    const a = kubeApps(k, { placement, registry: "", dataRoot: root, held: async () => held });
    await expect(a.start("app-notes", 1, { ...spec, service: "web", services: [{ name: "db", image: IMAGE, env: {} }] } as AppSpec, inputs(1))).rejects.toThrow("multi-service");
    held = true;
    await expect(a.start("app-notes", 1, spec, inputs(1))).rejects.toThrow("held");
    expect(k.writes).toEqual([]);
  });

  test("a user given by name is read once per image digest from a short pod of that image, and the Deployment runs as its ids; an unknown name is refused", async () => {
    const k = fakeApi();
    const lookups = () => k.writes.filter((w) => w.startsWith("create pods/aidenhq-uid-aaaaaaaaaaaa-node-")).length;
    k.podPhase = (pod) => (pod.metadata.name.startsWith("aidenhq-uid-") ? { phase: pod.metadata.name.includes("ghost") ? "Failed" : "Succeeded" } : { phase: "Running" });
    const logs = k.logs.bind(k);
    k.logs = (pod, o) => (pod.startsWith("aidenhq-uid-") ? (async function* () { yield "ids=1000:1000\n"; })() : logs(pod, o));
    const a = kubeApps(k, { placement, registry: "", dataRoot: root, waitMs: 1000, pollMs: 5 });
    const named = { ...spec, user: "node" };
    await a.start("app-notes", 1, named, { ...inputs(1), user: "node" });
    expect([...k.objects.keys()].some((n) => n.startsWith("pods/aidenhq-uid-"))).toBe(false);
    expect(lookups()).toBe(1);
    const sc = k.must("deployments", "app--app-notes-g1").spec.template.spec.containers[0].securityContext;
    expect([sc.runAsUser, sc.runAsGroup, sc.runAsNonRoot]).toEqual([1000, 1000, true]);
    await a.start("app-notes", 2, named, { ...inputs(2), user: "node" });
    expect(lookups()).toBe(1);
    expect(k.must("deployments", "app--app-notes-g2").spec.template.spec.containers[0].securityContext.runAsUser).toBe(1000);
    await expect(a.start("app-ghost", 1, { ...spec, user: "ghost" }, { ...inputs(1), user: "ghost" })).rejects.toThrow("is not known in the app's image");
    expect(k.objects.has("deployments/app--app-ghost-g1")).toBe(false);
  });

  test("a user lookup that ends after its start window never cuts over the serving generation", async () => {
    const k = fakeApi();
    k.podPhase = (pod) => (pod.metadata.name.startsWith("aidenhq-uid-") ? { phase: "Succeeded" } : { phase: "Running" });
    const logs = k.logs.bind(k);
    k.logs = (pod, o) => (pod.startsWith("aidenhq-uid-") ? (async function* () { yield "ids=1000:1000\n"; })() : logs(pod, o));
    const get = k.get.bind(k);
    // A cold lookup: reading the lookup pod's phase takes a moment, so the start outlives the window it was given.
    k.get = async (kind, name) => {
      if (kind === "pods" && name.startsWith("aidenhq-uid-")) await Bun.sleep(30);
      return get(kind, name);
    };
    const a = kubeApps(k, { placement, registry: "", dataRoot: root, waitMs: 1000, pollMs: 1 });
    await a.start("app-late", 1, spec, { ...inputs(1), name: "app-late" });
    await expect(a.start("app-late", 2, { ...spec, user: "node", startBy: Date.now() + 10 }, { ...inputs(2), name: "app-late" })).rejects.toThrow("start window passed");
    expect(k.must("deployments", "app--app-late-g1").spec.replicas).toBe(1);
    expect(k.objects.has("deployments/app--app-late-g2")).toBe(false);
    expect(k.objects.has("services/app--app-late-g2")).toBe(false);
  });

  test("a start whose window already passed makes no lookup pod and no workload", async () => {
    const k = fakeApi();
    const a = kubeApps(k, { placement, registry: "", dataRoot: root, waitMs: 1000, pollMs: 1 });
    await expect(a.start("app-old", 1, { ...spec, user: "node", startBy: Date.now() - 1 }, { ...inputs(1), name: "app-old", user: "node" })).rejects.toThrow("start window passed");
    expect(k.writes.some((w) => w.includes("aidenhq-uid-"))).toBe(false);
    expect(k.objects.has("deployments/app--app-old-g1")).toBe(false);
  });

  test("a pause stops every app; the start after it (or a node move) brings back only the generations that ran, on the new node", async () => {
    const w = world();
    try {
      const a = kubeApps(w.k, { placement, registry: "", dataRoot: root, waitMs: 1000, pollMs: 5 });
      await a.start("app-notes", 1, spec, inputs(1));
      await a.start("app-notes", 2, spec, inputs(2));
      await w.host.quiesce({ all: true });
      expect(w.k.must("deployments", "app--app-notes-g2").spec.replicas).toBe(0);
      const moved = w.restart({ node: "node-b" });
      expect(await moved.host.resumeApps()).toEqual([]);
      const g2 = w.k.must("deployments", "app--app-notes-g2");
      expect(g2.spec.replicas).toBe(1);
      expect(g2.spec.template.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].values).toEqual(["node-b"]);
      // The kept generation stays stopped.
      expect(w.k.must("deployments", "app--app-notes-g1").spec.replicas).toBe(0);
      moved.stop();
    } finally {
      w.stop();
    }
  });
});
