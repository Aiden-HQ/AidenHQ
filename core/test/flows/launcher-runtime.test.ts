import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlServer } from "../../launcher/api.ts";
import { loadConfig } from "../../launcher/config.ts";
import { dockerArgs } from "../../launcher/docker.ts";
import { launchInputs, runArgs } from "../../launcher/kinds.ts";
import { containerName, LABEL, PutRun } from "../../launcher/protocol.ts";
import { type Box, type LaunchInputs, podName, type Runtime } from "../../launcher/runtime.ts";

// The launcher's control API on a runtime of the test's own: every start is seen as structured inputs, and the boxes it lists
// are the ones it started.
const state = mkdtempSync(join(tmpdir(), "launcher-rt-"));
writeFileSync(join(state, "key"), "k");
const started: LaunchInputs[] = [];
const fake: Runtime = {
  runtimeClass: "runsc",
  async start(i) {
    started.push(i);
  },
  async list(sandbox) {
    return started
      .filter((i) => !sandbox || i.labels[LABEL.sandbox] === sandbox)
      .map((i): Box => ({ name: i.name, cid: i.name, id: i.labels[LABEL.sandbox] ?? "", gen: Number(i.labels[LABEL.gen]), kind: i.labels[LABEL.kind] ?? "", deadline: null, tag: null, config: null, image: i.image, service: null, state: "running", exitCode: null, oom: false, restarts: 0, startedAt: "2026-12-10T00:00:00Z", finishedAt: null }));
  },
  async remove() {},
  async stop() {},
  exec: () => Promise.reject(new Error("no exec here")),
  logs: async function* () {},
  stats: async () => ({}),
  resolveDigest: async (ref) => ref,
  ended: async function* () {},
  disk: async () => ({ free: 1, total: 2 }),
  images: async () => [],
};
const cfg = loadConfig({ LAUNCHER_STATE: state, LAUNCHER_KEY_FILE: join(state, "key"), KERNEL_URL: "http://127.0.0.1:1", LAUNCHER_LISTEN: "127.0.0.1:9", LAUNCHER_NETWORK: "aidenhq-boxes", LAUNCHER_NET_BRIDGE: "br-x", LAUNCHER_NET_SUBNET: "10.9.0.0/24", LAUNCHER_NET_GATEWAY: "10.9.0.1", SANDBOX_RUNTIME: "runsc", LAUNCHER_APP_POOL: "10.10.0.0/16" });
const server = controlServer(cfg, fake);
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const at = server.address();
const base = `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`;
afterAll(() => {
  server.closeClaude();
  server.close();
  rmSync(state, { recursive: true, force: true });
});

const iso = () => new Date(Date.now() + 3_600_000).toISOString();
const session = (id: string, gen: number) =>
  PutRun.parse({
    gen,
    spec: {
      kind: "session", image: "img", token: `token-${id}`, limits: { memoryMb: 256, cpus: 1, pids: 256 }, deadlineAt: iso(), ownCache: true,
      sessionJson: { sandbox: id, repo: "o/r", branch: "b", base: "a".repeat(40), also: [], prompt: "p", preamble: "", agent: "Engineer", harness: "codex", model: "m", effort: "high", models: ["m"], skills: [], computer: {}, computerFrom: "b".repeat(40), declared: [], deadlineAt: iso(), kernelUrl: "http://kernel.invalid" },
    },
  });
const put = (id: string, body: unknown) => fetch(`${base}/runs/${id}`, { method: "PUT", headers: { authorization: "Bearer k", "content-type": "application/json" }, body: JSON.stringify(body) });

test("a session launch is one start on the runtime, with the binds and labels its docker line carries", async () => {
  const run = session("rt1", 2);
  const r = await put("rt1", run);
  expect(r.status).toBe(200);
  expect(started).toHaveLength(1);
  const got = started[0];
  expect(got?.name).toBe(containerName("rt1", 2));
  expect(got?.labels).toMatchObject({ [LABEL.sandbox]: "rt1", [LABEL.gen]: "2", [LABEL.kind]: "session" });
  expect(got?.binds.map((b) => b.target)).toEqual(["/etc/resolv.conf", "/aidenhq-out", "/aidenhq-in"]);
  // The token reaches the box in its run-scoped credential file, never in the inputs' plain environment.
  expect(JSON.stringify(got?.env)).not.toContain("token-rt1");
  expect(got?.envFile).toBeString();
  // The same inputs are today's docker line.
  const ctx = { state, runtime: "runsc", network: "aidenhq-boxes", boxUrl: cfg.boxUrl, user: got?.user ?? "", now: 0, ...(got?.envFile ? { envFile: got.envFile } : {}) };
  if (!got || run.spec.kind !== "session") throw new Error("no session");
  expect(dockerArgs(got)).toEqual(runArgs("rt1", 2, run.spec, ctx));
  expect(launchInputs("rt1", 2, run.spec, ctx)).toEqual(got);
  // Again at the same generation: the running box answers, nothing new starts.
  expect((await put("rt1", run)).status).toBe(200);
  expect(started).toHaveLength(1);
});

test("a launch at a generation below the running one is refused before anything starts", async () => {
  const r = await put("rt1", session("rt1", 1));
  expect(r.status).toBe(409);
  expect(await r.json()).toMatchObject({ error: "stale_gen" });
  expect(started).toHaveLength(1);
});

test("a box's name as a pod is a DNS label: kept when it is one, hashed apart when it is not", () => {
  expect(podName("aidenhq-sbx-rt1-g2")).toBe("aidenhq-sbx-rt1-g2");
  const a = podName("aidenhq-sbx-app-dash-g3_db"), b = podName("aidenhq-sbx-app-dash-g3-db");
  expect(a).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
  expect(a).not.toBe(b);
  const long = podName(`aidenhq-sbx-${"x".repeat(80)}-g1`);
  expect(long.length).toBeLessThanOrEqual(63);
  expect(long).toBe(podName(`aidenhq-sbx-${"x".repeat(80)}-g1`));
});
