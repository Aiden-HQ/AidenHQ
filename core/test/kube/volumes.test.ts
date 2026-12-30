// Workspaces and the claude box on a hosted install, through the launcher's own control API: a volume is a folder of the data
// claim, a script on one is a pod that mounts it alone with no network role, and nothing asks Docker.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlServer } from "../../launcher/api.ts";
import { loadConfig } from "../../launcher/config.ts";
import { PutRun } from "../../launcher/protocol.ts";
import { kubeRuntime, podName, type LaunchInputs } from "../../src/kube/index.ts";
import { launcherClient } from "../../src/sandbox/index.ts";
import { until } from "../until.ts";
import { fakeApi, type FakeApi } from "./fake-api.ts";

const root = mkdtempSync(join(tmpdir(), "kube-volumes-"));
const IMAGE = `ghcr.io/aiden-hq/computer@sha256:${"c".repeat(64)}`;
const HERE = `registry.example.com/p/aiden-hq/computer@sha256:${"c".repeat(64)}`;
const VOL = "ws-0123456789ab", TRIM = `aidenhq-trim-${VOL}`, CAP = "aidenhq-trim-aidenhq-pkg-cache";
const folder = (volume: string) => join(root, "volumes", volume);
const placement = { class: "aiden-sandbox", runtimeClass: "gvisor", tolerations: [], node: "node-a" };

let k: FakeApi, held = false;
let server: ReturnType<typeof controlServer>, port = 0;
let rt: ReturnType<typeof kubeRuntime>, client: ReturnType<typeof launcherClient>;
// How a script's pod goes, and what it saw while it ran.
let script: (pod: ReturnType<typeof JSON.parse>) => { phase: string; exitCode?: number };

beforeAll(async () => {
  const state = join(root, "launcher");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, "key"), "k");
  // Docker answers nothing here, as in the host's pod.
  process.env.DOCKER_HOST = "unix:///nonexistent.sock";
  const cfg = loadConfig({ LAUNCHER_STATE: state, LAUNCHER_KEY_FILE: join(root, "key"), KERNEL_URL: "http://127.0.0.1:1", LAUNCHER_LISTEN: "127.0.0.1:9", LAUNCHER_CLAUDE_IMAGE: IMAGE });
  k = fakeApi();
  k.podPhase = (p) => (p.metadata.labels?.["aidenhq.ai/role"] === "volume" ? script(p) : { phase: "Running" });
  rt = kubeRuntime(k, { placement, registry: "registry.example.com/p", dataRoot: root, pollMs: 1, held: async () => held });
  server = controlServer(cfg, rt);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const at = server.address();
  port = typeof at === "object" && at ? at.port : 0;
  client = launcherClient({ url: `http://127.0.0.1:${port}`, key: () => "k" });
});
afterAll(() => {
  delete process.env.DOCKER_HOST;
  server.closeClaude();
  server.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  held = false;
  k.objects.clear();
  k.writes.length = 0;
  script = () => ({ phase: "Succeeded", exitCode: 0 });
  for (const v of [VOL, "aidenhq-pkg-cache"]) {
    rmSync(folder(v), { recursive: true, force: true });
    mkdirSync(join(folder(v), "repo"), { recursive: true });
  }
});

const session = (): LaunchInputs => ({
  name: "aidenhq-sbx-t1-g1", image: IMAGE, env: {}, binds: [], volumes: [{ name: VOL, target: "/workspace", readOnly: false }, { name: "aidenhq-pkg-cache", target: "/aidenhq-cache", readOnly: false }],
  tmpfs: [], network: "aidenhq-boxes", hosts: [], labels: { "aidenhq.sandbox": "t1", "aidenhq.gen": "1", "aidenhq.kind": "session" }, user: null, readOnly: false, command: [], entrypoint: null,
  resources: { memoryMb: 256, cpus: 1, pids: 256, shm: false }, runtimeClass: "runsc", securityOpts: ["no-new-privileges"], capDrop: [], capAdd: [],
});

test("a workspace is kept while a box runs on it, and its folder goes once none does", async () => {
  // What a package manager leaves read-only.
  writeFileSync(join(folder(VOL), "repo", "f"), "x");
  chmodSync(join(folder(VOL), "repo"), 0o555);
  await rt.start(session());
  expect(await client.removeVolume(VOL)).toBe(false);
  expect(existsSync(folder(VOL))).toBe(true);
  k.setPod("aidenhq-sbx-t1-g1", "Succeeded", 0);
  expect(await client.removeVolume(VOL)).toBe(true);
  expect(existsSync(folder(VOL))).toBe(false);
  expect(await client.removeVolume(VOL)).toBe(true);
});

test("a workspace a box is about to mount is kept, and no box starts on one being removed", async () => {
  const create = k.create;
  let removed: boolean | undefined;
  k.create = async (...a) => ((removed = await client.removeVolume(VOL)), create(...a));
  await rt.start(session()).finally(() => (k.create = create));
  expect(removed).toBe(false);
  expect(existsSync(folder(VOL))).toBe(true);
  k.setPod("aidenhq-sbx-t1-g1", "Succeeded", 0);
  const removal = rt.volumes.remove(VOL);
  await expect(rt.start(session())).rejects.toThrow("being removed");
  await removal;
  expect(existsSync(folder(VOL))).toBe(false);
});

test("a trim is one pod on that workspace alone: no network role, token or capability, and it is gone after", async () => {
  let pod: ReturnType<typeof JSON.parse>;
  script = (p) => ((pod = p), { phase: "Succeeded", exitCode: 0 });
  await client.trimVolume(VOL, IMAGE);
  expect(pod.metadata.name).toBe(TRIM);
  const { "aidenhq.ai/role": role, "app.kubernetes.io/component": component } = pod.metadata.labels;
  expect({ role, component }).toEqual({ role: "volume", component: undefined });
  expect(pod.spec).toMatchObject({ runtimeClassName: "gvisor", automountServiceAccountToken: false, restartPolicy: "Never", activeDeadlineSeconds: 600, volumes: [{ name: "data", persistentVolumeClaim: { claimName: "data" } }] });
  expect(pod.spec.containers[0]).toMatchObject({ image: HERE, volumeMounts: [{ name: "data", mountPath: "/workspace", subPath: `volumes/${VOL}` }], securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } } });
  expect(await k.get("pods", TRIM)).toBeNull();

  script = () => (k.podLogs.set(TRIM, "find: no room"), { phase: "Failed", exitCode: 1 });
  await expect(client.trimVolume(VOL, IMAGE)).rejects.toThrow("find: no room");
  held = true;
  await expect(client.trimVolume(VOL, IMAGE)).rejects.toThrow("the instance is held");
  held = false;
  // A volume already gone is nothing to trim.
  k.writes.length = 0;
  await client.trimVolume("ws-ffffffffffff", IMAGE);
  expect(k.writes).toEqual([]);
});

test("a workspace being trimmed is neither removed nor trimmed again until the trim ends", async () => {
  script = () => ({ phase: "Running" });
  const trim = client.trimVolume(VOL, IMAGE);
  await until("the trim's pod", async () => (await k.get("pods", TRIM)) ?? undefined);
  expect(await client.removeVolume(VOL)).toBe(false);
  await expect(client.trimVolume(VOL, IMAGE)).rejects.toThrow("in_use");
  k.setPod(TRIM, "Succeeded", 0);
  await trim;
  expect(await client.removeVolume(VOL)).toBe(true);
});

test("the package cache is capped only while no box runs on it", async () => {
  await rt.start(session());
  k.writes.length = 0;
  await client.capPackageCache(IMAGE, 1e9);
  expect(k.writes).toEqual([]);
  k.setPod("aidenhq-sbx-t1-g1", "Succeeded", 0);
  await client.capPackageCache(IMAGE, 1e9);
  expect(k.writes).toEqual([`create pods/${CAP}`, `delete pods/${CAP}`]);
});

test("a session launch takes the cache over from a cap still running", async () => {
  script = () => ({ phase: "Running" });
  const capped = client.capPackageCache(IMAGE, 1e9);
  await until("the cap's pod", async () => (await k.get("pods", CAP)) ?? undefined);
  const deadlineAt = new Date(Date.now() + 3_600_000).toISOString();
  const sessionJson = { sandbox: "t2", mode: "agent", prompt: "p", handbook: "", fresh: true, web: true, repos: [], agent: "Aiden", harness: "codex", model: "m", effort: "high", models: ["m"], skills: [], deadlineAt, kernelUrl: "http://kernel.invalid" };
  const run = PutRun.parse({ gen: 1, spec: { kind: "session", image: IMAGE, token: "t", limits: { memoryMb: 256, cpus: 1, pids: 256 }, deadlineAt, sessionJson } });
  expect(await client.put("t2", run)).toMatchObject({ id: "t2", state: "running" });
  await capped;
  const writes = k.writes.filter((w) => /pods\//.test(w));
  expect(writes).toEqual([`create pods/${CAP}`, `delete pods/${CAP}`, "create pods/aidenhq-sbx-t2-g1"]);
});

test("an export goes into the running session's own workspace, its bytes given to the pod as a read-only file", async () => {
  await rt.start(session());
  let given = "", mounts: unknown;
  script = (p) => {
    mounts = p.spec.containers[0].volumeMounts;
    given = readFileSync(join(root, p.spec.containers[0].volumeMounts[1].subPath), "utf8");
    return { phase: "Succeeded", exitCode: 0 };
  };
  const name = "source-export-0123456789ab.jsonl";
  expect(await client.workspace("t1", 1, name, new TextEncoder().encode("{}\n"))).toEqual({ file: `/workspace/.aidenhq/exports/${name}`, bytes: 3 });
  expect(given).toBe("{}\n");
  expect(mounts).toEqual([{ name: "data", mountPath: "/workspace", subPath: `volumes/${VOL}` }, { name: "data", mountPath: "/aidenhq-input", subPath: expect.stringMatching(/^launcher\/runs\/t1\/workspace-/), readOnly: true }]);
  script = () => ({ phase: "Failed", exitCode: 3 });
  await expect(client.workspace("t1", 1, name, new TextEncoder().encode("{}\n"))).rejects.toThrow("workspace_refused");
  script = () => ({ phase: "Succeeded", exitCode: 0 });
  await client.workspaceRemove("t1", 1, name);
  await expect(client.workspaceRemove("t1", 2, name)).rejects.toThrow("not_running");
});

test("a Claude sign-in check runs in the claude box's pod once it has started", async () => {
  const box = podName("aidenhq-sbx-claude-g1");
  const phase = k.podPhase;
  k.podPhase = (p) => (p.metadata.labels?.["aidenhq.kind"] === "claude" ? { phase: "Pending" } : phase(p));
  k.onExec = (_pod, cmd) => (cmd.includes("claude") ? { out: '{"loggedIn":false}', code: 0 } : { code: 0 });
  try {
    const answer = new Promise<string>((resolve, reject) => {
      const req = http.request({ port, path: "/claude/exec?op=status", headers: { authorization: "Bearer k", connection: "Upgrade", upgrade: "aidenhq-claude" } });
      req.on("error", reject);
      req.on("response", (r) => reject(new Error(`answered ${r.statusCode}`)));
      req.on("upgrade", (_r, socket, head) => {
        let text = head.toString();
        socket.on("data", (c: Buffer) => (text += c.toString()));
        socket.on("end", () => (socket.end(), resolve(text)));
      });
      req.end();
    });
    const name = await until("the claude box's pod", async () => (await k.list("pods")).find((p) => p.metadata.labels?.["aidenhq.kind"] === "claude")?.metadata.name);
    expect(name).toBe(box);
    k.setPod(box, "Running");
    expect(await answer).toContain('"loggedIn":false');
  } finally {
    k.podPhase = phase;
  }
});
