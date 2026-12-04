// The Kubernetes Secret backend (kube/secrets.ts kubeSecretStore): a write is persisted when the API answered, its version is the
// Secret's resourceVersion, a module's state file becomes a link to its Secret's key, and its pod mounts that Secret inside /state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kubeSecretStore } from "../src/kube/secrets.ts";
import { vaultStore } from "../src/module-secrets.ts";
import { kubeRuntime } from "../src/kube/apply.ts";
import type { Kube } from "../src/kube/client.ts";

function fakeKube(known: string[]) {
  const patches: { path: string; data: Record<string, string> }[] = [];
  let rv = 100;
  const kube = {
    async request(method: string, path: string, body?: any) {
      if (method !== "PATCH") return { status: 404, json: {} };
      const name = path.split("/").pop()!;
      if (!known.includes(name)) return { status: 403, json: {} };
      await new Promise((r) => setTimeout(r, 30));
      patches.push({ path, data: body.data });
      return { status: 200, json: { metadata: { resourceVersion: String(++rv) } } };
    },
  } as unknown as Kube;
  return { kube, patches };
}

test("a module's state is written through to its Secret, answers its resourceVersion, and shows at the name the module reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kube-store-"));
  const vault = join(dir, "vault");
  mkdirSync(join(vault, "modules", "slack"), { recursive: true });
  // A file the module (or an earlier self-hosted save) left at the name is replaced by the link.
  writeFileSync(join(vault, "modules", "slack", "token.json"), "old");
  const { kube, patches } = fakeKube(["aidenhq-state-slack", "runtime"]);
  const store = kubeSecretStore({ kube, namespace: "ns", runtimeSecret: "runtime", staticKeys: ["slack_client_secret"], secretsDir: vault, vault: vaultStore(vault) });
  const started = Date.now();
  const r = await store.saveState("slack", "token.json", '{"a":1}');
  assert.ok(Date.now() - started >= 30, "the answer waited for the API write");
  assert.deepEqual(r, { version: "101" });
  assert.deepEqual(patches, [{ path: "/api/v1/namespaces/ns/secrets/aidenhq-state-slack", data: { "token.json": Buffer.from('{"a":1}').toString("base64") } }]);
  const link = join(vault, "modules", "slack", "token.json");
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readlinkSync(link), ".secret/token.json");
  assert.equal(existsSync(join(vault, "modules", "slack", ".secret")), true, "the mountpoint of the Secret exists for a read-only parent");
  // A module with no state Secret (no Secret made for it) fails loudly and leaves no link.
  await assert.rejects(store.saveState("other", "token.json", "x"), /writing Secret aidenhq-state-other: 403/);
  assert.equal(existsSync(join(vault, "modules", "other")), false);
  // The state's name is one key, never the mount directory or a parent.
  await assert.rejects(store.saveState("slack", ".secret", "x"), /\.secret/);
  await assert.rejects(store.saveState("slack", "..x", "x"), /not a Secret key/);
});

test("a board paste is written through to the runtime Secret and the vault view; ESO's keys stay out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kube-store-"));
  const { kube, patches } = fakeKube(["runtime"]);
  const store = kubeSecretStore({ kube, namespace: "ns", runtimeSecret: "runtime", staticKeys: ["slack_client_secret"], secretsDir: dir, vault: vaultStore(dir) });
  assert.deepEqual(await store.saveSecret("openrouter_key", "sk-or-1"), { version: "101" });
  assert.equal(readFileSync(join(dir, "openrouter_key"), "utf8"), "sk-or-1");
  assert.equal(patches.length, 1);
  await store.saveSecret("slack_client_secret", "static");
  assert.equal(patches.length, 1, "a static key is not written to the runtime Secret");
});

test("a refused paste leaves the vault view as it was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kube-store-"));
  writeFileSync(join(dir, "openrouter_key"), "sk-or-old");
  const { kube } = fakeKube([]);
  const store = kubeSecretStore({ kube, namespace: "ns", runtimeSecret: "runtime", staticKeys: [], secretsDir: dir, vault: vaultStore(dir) });
  await assert.rejects(store.saveSecret("openrouter_key", "sk-or-new"), /403/);
  assert.equal(readFileSync(join(dir, "openrouter_key"), "utf8"), "sk-or-old");
  await assert.rejects(store.saveSecret("fresh_key", "x"), /403/);
  assert.equal(existsSync(join(dir, "fresh_key")), false);
});

test("a pause's start can wait for the pods to be ready", async () => {
  const ready: Record<string, number> = { "slack-live": 0 };
  let reads = 0;
  const calls: string[] = [];
  const kube = {
    async request(method: string, path: string, body?: any) {
      calls.push(`${method} ${path.split("/").pop()}`);
      if (method === "PATCH") { ready["slack-live"] = body.spec.replicas; return { status: 200, json: {} }; }
      // The controller has not seen the scale-up on the first read (generation 2, observed 1, the old pod still ready), and has on the second.
      return { status: 200, json: { metadata: { generation: 2 }, status: reads++ === 0 ? { observedGeneration: 1, readyReplicas: 1 } : { observedGeneration: 2, readyReplicas: ready["slack-live"] } } };
    },
  } as unknown as Kube;
  await kubeRuntime({ kube, namespace: "ns", waitMs: 5_000 }).startWorkloads([{ kind: "deployment", name: "slack-live", replicas: 1 }], { ready: true });
  assert.deepEqual(calls, ["PATCH slack-live", "GET slack-live", "GET slack-live"]);
});

test("a put-back that fails names the original failure, the workloads left stopped and the put-back error", async () => {
  let slackLive = 0;
  const kube = {
    async request(method: string, path: string) {
      if (method === "GET" && path.includes("/deployments?")) return { status: 200, json: { items: [{ metadata: { name: "slack-live" }, spec: { replicas: 1 } }, { metadata: { name: "other-svc" }, spec: { replicas: 1 } }] } };
      if (method === "GET") return { status: 200, json: { items: [] } };
      // The first stop of slack-live works; its put-back is the second patch and fails too.
      if (path.endsWith("/deployments/slack-live") && slackLive++ === 0) return { status: 200, json: {} };
      return { status: 500, json: {} };
    },
  } as unknown as Kube;
  await assert.rejects(kubeRuntime({ kube, namespace: "ns" }).stopWorkloads(), (e: Error) => {
    assert.match(e.message, /stopping the module services failed \(deployments other-svc: 500\)/);
    assert.match(e.message, /slack-live, other-svc may be stopped/);
    assert.match(e.message, /putting them back failed \(deployments slack-live: 500\)/);
    return true;
  });
});

test("a scale-down whose answer is lost is still put back, not left at zero", async () => {
  // The deployment's `replicas: 0` applies, but the connection drops before its answer: the request fails with no status, so the
  // scale-down may have happened. The failed pass must put the workload back, at its original scale, rather than leave it at zero.
  const patched: number[] = [];
  let answers = 0;
  const kube = {
    async request(method: string, path: string, body?: any) {
      if (method === "GET" && path.includes("/deployments?")) return { status: 200, json: { items: [{ metadata: { name: "slack-live" }, spec: { replicas: 2 } }] } };
      if (method === "GET") return { status: 200, json: { items: [] } };
      patched.push(body.spec.replicas);
      if (answers++ === 0) throw new Error("the connection dropped"); // the stop applied, its answer lost
      return { status: 200, json: {} };
    },
  } as unknown as Kube;
  await assert.rejects(kubeRuntime({ kube, namespace: "ns" }).stopWorkloads(), /the connection dropped/);
  assert.deepEqual(patched, [0, 2], "stopped, then put back at its original replicas");
});
