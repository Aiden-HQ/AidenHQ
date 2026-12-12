// A hosted install in memory: the fake Kubernetes API, a kernel that answers /ready from what was applied and opened, the `aidenhq`
// CLI and the database as fakes that record what ran. Killing the host at a step is an exception the engine does not catch.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kubeHost, type KubeHost, hosted, type Desired, type Hosted, configMapStore, type KubeStore, hostApi } from "../../src/kube/index.ts";
import type { CoreManifest } from "../../src/updater/index.ts";
import { h, manifest } from "../updater/world.ts";
import { fakeApi, type FakeApi } from "./fake-api.ts";

export class Killed extends Error {}

export const R1 = manifest({ release: "core-2026.12.13", schema: 17, images: { ...manifest().images, aidenhq: `ghcr.io/aiden-hq/aidenhq@sha256:${h("1")}`, gate: `ghcr.io/aiden-hq/gate@sha256:${h("3")}` } });
export const R2 = manifest({ release: "core-2026.12.20", schema: 19, images: { ...manifest().images, aidenhq: `ghcr.io/aiden-hq/aidenhq@sha256:${h("2")}`, gate: `ghcr.io/aiden-hq/gate@sha256:${h("4")}` } });

export type World = {
  k: FakeApi;
  store: KubeStore;
  host: KubeHost;
  rec: Hosted;
  api: (req: Request) => Promise<Response>;
  /** Every `aidenhq` command and one-shot pod, in order. */
  log: string[];
  db: { up: boolean; schema: number; opened: string | null };
  vault: Map<string, string>;
  /** The host's data folder (`dumps/` is the dump pod's `/dumps`). */
  root: string;
  /** Throw Killed when this step starts: a command name, `pod dump`, or `phase <p>` right after that phase is recorded. */
  killAt: string | null;
  /** The next host: same API and store, maybe another node or release. */
  restart(o?: { node?: string; desired?: CoreManifest; selfImage?: string }): World;
  stop(): void;
};

export function world(o: { desired?: CoreManifest; selfImage?: string; node?: string; settings?: Record<string, unknown>; inputs?: Record<string, string> } = {}, shared?: { k: FakeApi; root: string; log: string[]; db: World["db"]; vault: Map<string, string> }): World {
  const k = shared?.k ?? fakeApi();
  const root = shared?.root ?? mkdtempSync(join(tmpdir(), "kube-host-"));
  const log = shared?.log ?? [];
  const db = shared?.db ?? { up: false, schema: 0, opened: null };
  const vault = shared?.vault ?? new Map<string, string>();
  const desired = o.desired ?? R1;
  const self: { killAt: string | null } = { killAt: null };
  const kill = (step: string) => {
    if (self.killAt === step) {
      self.killAt = null;
      throw new Killed(step);
    }
  };
  if (!shared) {
    k.objects.set("secrets/aidenhq-postgres", { apiVersion: "v1", kind: "Secret", metadata: { name: "aidenhq-postgres" }, data: { POSTGRES_USER: btoa("postgres"), POSTGRES_PASSWORD: btoa("pw"), POSTGRES_DB: btoa("aidenhq") } });
    k.objects.set("secrets/aidenhq-inputs", { apiVersion: "v1", kind: "Secret", metadata: { name: "aidenhq-inputs" }, data: Object.fromEntries(Object.entries(o.inputs ?? { ops_key: "ops", openrouter_key: "or" }).map(([a, b]) => [a, btoa(b)])) });
    // Postgres answers once its Deployment runs; a one-shot pod succeeds, the dump writing its files.
    k.podPhase = (pod) => {
      const name = pod.metadata.name;
      if (name.startsWith("aidenhq-pull-")) return { phase: "Pending", state: { waiting: { reason: "CreateContainerError" } } };
      if (name === "aidenhq-dump") {
        mkdirSync(join(root, "dumps"), { recursive: true });
        writeFileSync(join(root, "dumps", "keep.partial"), '["postgres"]');
        writeFileSync(join(root, "dumps", "roles.partial"), "CREATE ROLE postgres;\n");
        writeFileSync(join(root, "dumps", "pre-upgrade.dump.partial"), "dump");
      }
      return { phase: name.startsWith("aidenhq-") ? "Succeeded" : "Running" };
    };
  }
  const replicas = (name: string) => k.objects.get(`deployments/${name}`)?.spec?.replicas ?? 0;
  const env = (name: string, key: string): string | undefined => {
    const d = k.objects.get(`deployments/${name}`);
    const list: { name: string; value: string }[] = d ? k.must("deployments", name).spec.template.spec.containers[0].env : [];
    return list.find((e) => e.name === key)?.value;
  };
  // The kernel answers from what runs: held until its release's reopen row exists.
  const kernel = Bun.serve({
    port: 0,
    fetch: (req) => {
      if (replicas("kernel") < 1) return new Response("down", { status: 503 });
      // Idle: the updater's drain stops at once instead of waiting out DRAIN_MS on an unreadable count.
      if (new URL(req.url).pathname === "/v1/busy") return Response.json({ busy: 0 });
      const release = env("kernel", "AIDENHQ_RELEASE") ?? "";
      return db.opened === release ? new Response(`aidenhq-ready ${release}`) : new Response(`aidenhq-held prepared ${release}`, { status: 503 });
    },
  });
  // A kill right after a phase is recorded (the process dies before its step runs), as test/updater's resume tests do.
  const base = configMapStore(k);
  const store: typeof base = { ...base, write: async (st) => (await base.write(st), kill(`phase ${st.phase}`)) };
  const host = kubeHost({
    k, store,
    placement: { class: "aiden-sandbox", runtimeClass: "gvisor", tolerations: [], node: o.node ?? "node-a" },
    registry: "",
    selfImage: o.selfImage ?? desired.images.aidenhq ?? "",
    desired: () => desired,
    origin: "https://example.aidenhq.example.com",
    appDomain: "example.aidenhq.example.com",
    settings: o.settings ?? { exposure: "gateway", login: "oidc" },
    inputsSecret: "aidenhq-inputs",
    kernelUrl: `http://127.0.0.1:${kernel.port}`,
    dataRoot: root,
    filesDir: join(root, "files"),
    disk: async () => ({ free: 4e11, total: 5e11 }),
    waitMs: 2_000,
    pollMs: 5,
    async cli(args, x = {}) {
      const [verb] = args;
      log.push(args[0] === "secret" ? `secret ${args[1]} ${args[2]}` : args.join(" "));
      kill(verb ?? "");
      if (verb === "migrate") db.schema = desired.schema;
      if (verb === "open") db.opened = args[2] ?? null;
      if (verb === "secret" && args[1] === "get") return { code: vault.has(args[2] ?? "") ? 0 : 3, out: "", err: "" };
      if (verb === "secret" && args[1] === "put") vault.set(args[2] ?? "", x.stdin ?? "");
      if (verb === "provision") {
        mkdirSync(join(root, "files", "gate"), { recursive: true });
        mkdirSync(join(root, "files", "identity"), { recursive: true });
        writeFileSync(join(root, "files", "gate", "secret"), "gate-secret");
        writeFileSync(join(root, "files", "identity", "gate.pem"), "pem");
      }
      return { code: 0, out: "", err: "" };
    },
    async sql(text) {
      if (replicas("postgres") < 1) throw new Error("connection refused");
      if (text.includes("to_regclass")) return [{ has: db.schema > 0 }];
      if (text.includes("count(*)")) return [{ n: db.schema }];
      return [{ n: 1_000_000 }];
    },
  });
  const wrapped: KubeHost = { ...host, dump: async (m) => (kill("pod dump"), log.push("pod dump"), host.dump(m)), restoreDump: async (x) => (log.push("pod restore"), host.restoreDump(x)) };
  const want = (): Desired => ({ manifest: desired, sha256: h("9") });
  const rec = hosted({ host: wrapped, store, desired: want });
  const api = hostApi({ k, store, host: wrapped, rec, desired: want, key: () => "updater-key", opsKey: () => "ops", disk: async () => ({ free: 1e11, total: 2e11 }) });
  const w: World = {
    k, store, host: wrapped, rec, api, log, db, vault, root,
    get killAt() {
      return self.killAt;
    },
    set killAt(v) {
      self.killAt = v;
    },
    restart: (x = {}) => (kernel.stop(true), world({ ...o, ...(x.node ? { node: x.node } : {}), ...(x.desired ? { desired: x.desired } : {}), ...(x.selfImage ? { selfImage: x.selfImage } : {}) }, { k, root, log, db, vault })),
    stop: () => {
      kernel.stop(true);
      if (!shared) rmSync(root, { recursive: true, force: true });
    },
  };
  return w;
}

export const call = (w: World, method: string, path: string, body?: unknown, key = "updater-key") =>
  w.api(new Request(`http://host${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
