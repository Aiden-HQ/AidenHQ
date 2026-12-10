// Builds and runners on Kubernetes, through the launcher's own control API: an app's source goes to the build broker (the host's
// token, the app's Dockerfile, target and build args) and its pushed image runs as the app; the `build` kind's repo image is built
// on the release's computer image; a CI runner runs the release's runner image with its start file given to it alone.
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlServer } from "../../launcher/api.ts";
import { loadConfig } from "../../launcher/config.ts";
import { BUILDKIT_IMAGE } from "../../launcher/protocol.ts";
import { broker, kubeRuntime } from "../../src/kube/index.ts";
import { fakeApi, type FakeApi } from "./fake-api.ts";

const scratch = mkdtempSync(join(tmpdir(), "kube-builds-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const placement = { class: "aiden-sandbox", runtimeClass: "gvisor", tolerations: [], node: "node-a" };
const REGISTRY = "europe-docker.pkg.dev/p/aidenhq";
const PUSHED = (service: string) => `europe-docker.pkg.dev/p/builds/example/${service}@sha256:${"b".repeat(64)}`;
const COMPUTER = `ghcr.io/aiden-hq/computer@sha256:${"c".repeat(64)}`;
const RUNNER = `ghcr.io/aiden-hq/ci-runner@sha256:${"d".repeat(64)}`;

// The broker as the provisioner answers: an upload URL of its own, a build per submit (running once, then done).
function stubBroker() {
  const seen: { path: string; auth: string | null; body?: unknown }[] = [];
  const uploads = new Map<string, Uint8Array>();
  const builds = new Map<string, { service: string; polls: number; object: string }>();
  let n = 0;
  const srv: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const u = new URL(req.url);
      if (u.pathname.startsWith("/upload/") && req.method === "PUT") {
        uploads.set(decodeURIComponent(u.pathname.slice("/upload/".length)), new Uint8Array(await req.arrayBuffer()));
        return new Response("ok");
      }
      const body = req.method === "POST" && u.pathname === "/v1/builds" ? await req.json() : undefined;
      seen.push({ path: `${req.method} ${u.pathname}`, auth: req.headers.get("authorization"), ...(body ? { body } : {}) });
      if (u.pathname === "/v1/builds/uploads") {
        const object = `tenant/ctx-${++n}.tgz`;
        return Response.json({ object, url: `http://127.0.0.1:${srv.port}/upload/${encodeURIComponent(object)}`, headers: { "content-type": "application/gzip" } });
      }
      if (u.pathname === "/v1/builds") {
        const b = body as { object: string; service: string };
        const id = `b-${++n}`;
        builds.set(id, { service: b.service, polls: 0, object: b.object });
        return Response.json({ id });
      }
      const b = builds.get(decodeURIComponent(u.pathname.slice("/v1/builds/".length)));
      if (!b) return new Response("no", { status: 404 });
      return Response.json(b.polls++ < 1 ? { status: "WORKING" } : { status: "SUCCESS", image: PUSHED(b.service), digest: `sha256:${"b".repeat(64)}` });
    },
  });
  // A file of the uploaded context, by its object name.
  const file = (object: string, name: string) => {
    const tgz = join(scratch, `up-${Math.random()}.tgz`);
    writeFileSync(tgz, uploads.get(object) ?? new Uint8Array());
    return execFileSync("tar", ["-xzOf", tgz, `./${name}`], { encoding: "utf8" });
  };
  return { url: `http://127.0.0.1:${srv.port}`, seen, file, stop: () => srv.stop(true) };
}

async function launcher(o: { k: FakeApi; brokerUrl: string; runnerImage?: string }) {
  const root = mkdtempSync(join(scratch, "data-"));
  const state = join(root, "launcher");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "key"), "k");
  const rt = kubeRuntime(o.k, { placement, registry: REGISTRY, dataRoot: root, pollMs: 5, probe: async () => true, broker: broker({ url: o.brokerUrl, token: () => "host-sa-token", pollMs: 5 }) });
  const cfg = loadConfig({ LAUNCHER_STATE: state, LAUNCHER_KEY_FILE: join(state, "key"), KERNEL_URL: "http://127.0.0.1:1", LAUNCHER_LISTEN: "127.0.0.1:9", SANDBOX_RUNTIME: "runsc", ...(o.runnerImage ? { LAUNCHER_CI_RUNNER_IMAGE: o.runnerImage } : {}) });
  const server = controlServer(cfg, rt);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const at = server.address();
  const base = `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`;
  const call = async (method: string, path: string, body?: BodyInit, json = true) => {
    const r = await fetch(`${base}${path}`, { method, headers: { authorization: "Bearer k", ...(json && body ? { "content-type": "application/json" } : {}) }, ...(body ? { body } : {}) });
    return { status: r.status, body: await r.json() };
  };
  return { rt, root, state, call, stop: () => (server.closeClaude(), server.close()) };
}

const tarOf = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(scratch, "ctx-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  execFileSync("tar", ["-cf", `${dir}.tar`, "-C", dir, "."]);
  return readFileSync(`${dir}.tar`);
};
const until = async <T>(f: () => Promise<T>, ok: (x: T) => boolean) => {
  for (let i = 0; i < 400; i++) {
    const x = await f();
    if (ok(x)) return x;
    await Bun.sleep(10);
  }
  throw new Error("timed out");
};

describe("builds and runners on Kubernetes", () => {
  test("an app's source at one commit is built by the broker, and its pushed image runs as the app", async () => {
    const b = stubBroker();
    const k = fakeApi();
    k.deploymentPods = true;
    const l = await launcher({ k, brokerUrl: b.url });
    try {
      const id = `ab-${"1".repeat(40)}`;
      const q = `app=notes&dockerfile=${encodeURIComponent("web/Dockerfile")}&target=prod&arg=${encodeURIComponent("NODE_ENV=production")}`;
      const put = await l.call("PUT", `/app-builds/${id}?${q}`, tarOf({ "web/Dockerfile": "FROM node\nCOPY . .\n", "web/app.js": "1" }), false);
      expect(put).toMatchObject({ status: 200, body: { state: "building" } });
      const ready = await until(() => l.call("GET", `/app-builds/${id}?app=notes`), (r) => r.body.state !== "building");
      expect(ready.body).toEqual({ state: "ready", image: PUSHED("notes") });
      // The host's own token on every broker call; the app's Dockerfile, target and args, the platform's SECURITY_REFRESH last.
      expect(b.seen.every((s) => s.auth === "Bearer host-sa-token")).toBe(true);
      const submit = b.seen.find((s) => s.path === "POST /v1/builds")?.body as { object: string; service: string; dockerfile: string; target: string; args: Record<string, string> };
      expect(submit).toMatchObject({ service: "notes", dockerfile: "web/Dockerfile", target: "prod", args: { NODE_ENV: "production", SECURITY_REFRESH: expect.stringMatching(/^\d{4}-W\d{2}$/) } });
      expect(b.file(submit.object, "web/app.js")).toBe("1");
      // Asked again, the same build answers ready without building twice.
      expect((await l.call("GET", `/app-builds/${id}?app=notes`)).body).toEqual({ state: "ready", image: PUSHED("notes") });
      expect(b.seen.filter((s) => s.path === "POST /v1/builds")).toHaveLength(1);

      const spec = { kind: "app", image: ready.body.image, port: 3000, health: "/", limits: { memoryMb: 512, cpus: 1, pids: 256 }, stateful: false, env: {}, secrets: { AIDENHQ_APP_TOKEN: "t" } };
      const started = await l.call("PUT", "/runs/app-notes", JSON.stringify({ gen: 1, spec }));
      expect(started).toMatchObject({ status: 200, body: { id: "app-notes", gen: 1, state: "running" } });
      // The pushed image runs as named: never moved to the release's registry prefix.
      expect(k.must("deployments", "app--app-notes-g1").spec.template.spec.containers[0].image).toBe(PUSHED("notes"));
      expect((await l.call("GET", "/runs/app-notes/app")).body).toMatchObject({ gen: 1, state: "running", healthy: true, address: "app--app-notes-g1:3000" });
      // Stopped, then removed: the generation's objects go with it.
      expect((await l.call("DELETE", "/runs/app-notes?gen=1&purge=1")).status).toBe(200);
      for (const x of ["deployments/app--app-notes-g1", "services/app--app-notes-g1", "secrets/app--app-notes-g1-secrets"]) expect(k.objects.has(x)).toBe(false);
    } finally {
      l.stop();
      b.stop();
    }
  });

  test("the build kind's repo image is built on the release's computer image, and its result names the pushed image", async () => {
    const b = stubBroker();
    const k = fakeApi();
    const l = await launcher({ k, brokerUrl: b.url });
    try {
      expect((await l.call("PUT", "/runs/rb-1/context", tarOf({ "repo.bundle": "bundle", Dockerfile: "FROM base\nRUN true\n" }), false)).status).toBe(200);
      const put = await l.call("PUT", "/runs/rb-1", JSON.stringify({ gen: 1, spec: { kind: "build", builder: BUILDKIT_IMAGE, tag: "aidenhq-repo/o-r:0123456789ab", timeoutMs: 600_000, base: COMPUTER } }));
      expect(put).toMatchObject({ status: 200, body: { id: "rb-1", gen: 1 } });
      const done = await until(() => l.call("GET", "/runs/rb-1/result"), (r) => r.body.result !== null);
      expect(done.body.result).toMatchObject({ exitCode: 0, tag: PUSHED("repo-o-r") });
      const submit = b.seen.find((s) => s.path === "POST /v1/builds")?.body as { object: string };
      expect(b.file(submit.object, "Dockerfile")).toBe(`FROM ${REGISTRY}/aiden-hq/computer@sha256:${"c".repeat(64)}\nRUN true\n`);
      expect(b.file(submit.object, "repo.bundle")).toBe("bundle");
      // No pod is made for it: the broker builds.
      expect([...k.objects.keys()].filter((x) => x.startsWith("pods/"))).toEqual([]);
    } finally {
      l.stop();
      b.stop();
    }
  });

  test("a runner pod runs the release's runner image; its registration token is only in its start file's Secret", async () => {
    const k = fakeApi();
    const l = await launcher({ k, brokerUrl: "http://127.0.0.1:1", runnerImage: RUNNER });
    try {
      const token = "AAAABBBBCCCCDDDD";
      const r = await l.call("PUT", "/runs/ci-acme-1", JSON.stringify({ gen: 1, spec: { kind: "runner", org: "acme", allowed: ["acme/*"], token, config: "0123456789abcdef" } }));
      expect(r).toMatchObject({ status: 200, body: { id: "ci-acme-1", gen: 1, state: "running", config: "0123456789abcdef" } });
      const pods = [...k.objects.values()].filter((o) => o.kind === "Pod");
      expect(pods).toHaveLength(1);
      const pod = JSON.parse(JSON.stringify(pods[0]));
      expect(pod.spec.containers[0].image).toBe(`${REGISTRY}/aiden-hq/ci-runner@sha256:${"d".repeat(64)}`);
      expect(pod.spec.initContainers[0].image).toBe(pod.spec.containers[0].image);
      expect(pod.metadata.labels).toMatchObject({ "aidenhq.ai/role": "runner", "aidenhq.kind": "runner" });
      expect(pod.spec.automountServiceAccountToken).toBe(false);
      expect(JSON.stringify(pod)).not.toContain(token);
      const secret = pod.spec.volumes.find((v: { name: string }) => v.name === "start-file").secret.secretName;
      expect(k.must("secrets", secret).stringData.runner).toContain(`token=${token}`);
      // A new generation replaces it, its start file with it.
      await l.call("PUT", "/runs/ci-acme-1", JSON.stringify({ gen: 2, spec: { kind: "runner", org: "acme", allowed: ["acme/*"], token, config: "0123456789abcdef" } }));
      expect(k.objects.has(`secrets/${secret}`)).toBe(false);
    } finally {
      l.stop();
    }
  });
});

describe("image tags on Kubernetes", () => {
  test("a compose service's tag is resolved at its registry, signing in anonymously when asked", async () => {
    const digest = `sha256:${"e".repeat(64)}`;
    const seen: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      seen.push(u);
      if (u.startsWith("https://auth.docker.io/token")) return Response.json({ token: "anon" });
      const auth = new Headers(init?.headers).get("authorization");
      if (!auth) return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"' } });
      return new Response(null, { status: 200, headers: { "docker-content-digest": digest } });
    }) as typeof fetch;
    const { registryDigest } = await import("../../src/kube/index.ts");
    expect(await registryDigest("nginx:1.27", f)).toBe(`docker.io/library/nginx@${digest}`);
    expect(seen[0]).toBe("https://registry-1.docker.io/v2/library/nginx/manifests/1.27");
    expect(await registryDigest(`ghcr.io/acme/web@${digest}`, f)).toBe(`ghcr.io/acme/web@${digest}`);
  });
});
