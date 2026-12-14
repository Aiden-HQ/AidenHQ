// `aidenhq host`: the hosted install's host pod. It reconciles the release the platform names through the updater's own engine,
// and serves the private updater API (bearer) the kernel and the platform call: the seven verbs of createApi, the instance's
// hold and resume, offboarding, and `/release` (200 only when the desired release is settled and every object reconciled).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Pool } from "pg";
import { z } from "zod";
import { Config, CoreManifest, Refused, createApi, runningOf, settled, untrustedImage, type ConfigResult } from "../updater/index.ts";
import { reserveBytes, errText, log } from "../kinds/index.ts";
import { Conflict, apply, inCluster, type KubeClient } from "./client.ts";
import { kubeHost, type Cli, type KubeHost } from "./host.ts";
import { annotated } from "./pods.ts";
import { startLauncher } from "./launcher.ts";
import { kubeRuntime } from "./runtime.ts";
import { FILES_DIR, HOSTED_RESERVED, HOST_KEYS_SECRET, UPDATER_KEY_FILE, UPDATER_PORT } from "./names.ts";
import { broker } from "./builds.ts";
import { gateHosts, syncRoutes } from "./routes.ts";
import { hosted, mutex, type Desired, type Hosted } from "./reconcile.ts";
import { configMapStore, configMemory, type KubeStore } from "./store.ts";

type Env = Record<string, string | undefined>;

/** The release the chart names, checked: its bytes are the sha256 Kargo promoted, and every image is the canonical one. */
function desiredOf(text: string, sha256: string): Desired {
  const got = createHash("sha256").update(text).digest("hex");
  if (got !== sha256) throw new Error(`the release manifest is ${got}, not the promoted ${sha256}`);
  const manifest = CoreManifest.parse(JSON.parse(text));
  const bad = untrustedImage(manifest);
  if (bad) throw new Error(`${manifest.release}'s ${bad} is not from the canonical registries`);
  return { manifest, sha256 };
}

// The kernel's instance pause (its /v1/ops/pause forwards here): only the operator's hold is anyone's to set over this API.
const Hold = z.strictObject({ owner: z.literal("operator"), reason: z.string().min(1).max(300) });
const Resume = z.strictObject({ owner: z.literal("operator"), revision: z.number().int().optional() });
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The host's HTTP surface: `/healthz` answers anyone; `/release` needs the instance's ops key; the rest the updater key. */
export function hostApi(o: { k: KubeClient; store: KubeStore; host: KubeHost; rec: Hosted; desired: () => Desired; key: () => string; opsKey: () => string; disk: () => Promise<{ free: number; total: number }> }) {
  const { k, store, host, rec } = o;
  // The release that runs now (after a failed upgrade, the one that kept running): a settings push applies to it alone.
  const running = async () => {
    const s = await store.read();
    const now = s && settled(s) ? runningOf(s) : null;
    if (!now) throw new Refused("no release is running yet: the settings apply once the install settles");
    return now;
  };
  const api = createApi({
    store,
    lastConfig: configMemory(store),
    verify: async () => {
      throw new Refused("updated by its platform: the release is the platform's to promote");
    },
    selfUpdate: async () => {
      throw new Refused("updated by its platform: the release is the platform's to promote");
    },
    lock: () => rec.lock.tryLock(),
    upgrade: async () => {
      throw new Refused("updated by its platform");
    },
    check: async () => null,
    available: () => null,
    // The platform promotes this install's release: no night files one here.
    settings: async () => ({ auto_update: false, timezone: "UTC" }),
    // A settings push: its module services applied; a failed apply puts the last good settings' objects back.
    async config(c: Config): Promise<ConfigResult> {
      const before = (await store.host()).config;
      await store.setHost((h) => ({ ...h, config: c }));
      try {
        await host.applyConfig(await running());
        return { revision: c.revision, state: "applied" };
      } catch (e) {
        await store.setHost((h) => ({ ...h, config: before }));
        await host.applyConfig(await running()).catch((u: unknown) => log("error", "host", "restoring the last good services failed", u));
        return { revision: c.revision, state: "failed", detail: errText(e) };
      }
    },
    disk: async () => {
      const d = await o.disk();
      return { free: d.free, total: d.total, reserve: reserveBytes(d.total) };
    },
    moduleServices: async () => (await k.list("deployments", { "aidenhq.ai/owner": "host", "aidenhq.ai/part": "release" })).map((d) => d.metadata.name).filter((n) => !new Set<string>(HOSTED_RESERVED).has(n)).sort(),
    async restart(service) {
      if (await rec.held()) throw new Refused("the instance is held (paused, upgrading or offboarded)");
      const d = await k.get("deployments", service);
      if (!d) throw new Refused(`no module service ${service}`);
      // The vault files again first: a value pasted since the last apply reaches the service's Secret (a mounted Secret file never
      // changes in a running pod, and the kernel's vault is not shared with it as a server's folder is).
      await host.refreshFiles(await running(), service);
      const now = await k.get("deployments", service);
      if (!now) throw new Refused(`no module service ${service}`);
      await apply(k, "deployments", annotated(now, { "aidenhq.ai/restarted": new Date().toISOString() }));
    },
  });
  const authed = (req: Request, key = o.key) => {
    const want = key();
    const got = req.headers.get("authorization") ?? "";
    return want.length > 0 && got.length === want.length + 7 && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(`Bearer ${want}`));
  };
  return async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    try {
      if (req.method === "GET" && pathname === "/healthz") return new Response("ok\n");
      // The provisioner (aiden-system) reads release health with the instance's ops key.
      if (req.method === "GET" && pathname === "/release") {
        if (!authed(req, o.opsKey)) return json({ error: "unauthorized" }, 401);
        const why = await rec.release();
        return json({ release: o.desired().manifest.release, settled: why === null, ...(why ? { why } : {}) }, why ? 503 : 200);
      }
      // The kernel (updater key) or the platform (ops key, the kernel may be stopped) pauses, resumes and offboards.
      const platform = ["/hold", "/resume", "/offboard", "/holds", "/reconcile"].includes(pathname) && authed(req, o.opsKey);
      if (!platform && !authed(req)) return json({ error: "unauthorized" }, 401);
      if (req.method === "POST" && pathname === "/hold") {
        const b = Hold.safeParse(await req.json().catch(() => null));
        if (!b.success) return json({ error: "bad_request" }, 400);
        // Answered once the hold is recorded, before the kernel (the caller) is stopped.
        return json({ hold: "operator", revision: await rec.pause(b.data.reason) });
      }
      if (req.method === "POST" && pathname === "/resume") {
        const b = Resume.safeParse(await req.json().catch(() => null));
        if (!b.success) return json({ error: "bad_request" }, 400);
        await rec.resume(b.data.revision ?? (await store.holds()).operator?.rev ?? 0);
        return json({ resumed: true });
      }
      // One pass now, under the host's own lock (the updater's `reconcile` verb asks here): 200 only when the desired release is settled.
      if (req.method === "POST" && pathname === "/reconcile") {
        await rec.reconcile();
        const why = await rec.release();
        return json({ release: o.desired().manifest.release, settled: why === null, ...(why ? { why } : {}) }, why ? 409 : 200);
      }
      if (req.method === "GET" && pathname === "/holds") return json({ holds: await store.holds(), offboarded: (await store.host()).offboarded });
      if (req.method === "POST" && pathname === "/offboard") {
        await rec.offboard();
        return json({ offboarded: true });
      }
      // While held, no settings push changes what runs: the kernel keeps its revision pending and pushes again.
      if (req.method === "PUT" && pathname === "/config" && (await rec.held())) return json({ error: "busy", why: "the instance is held (paused or upgrading)" }, 409);
      return await api.fetch(req);
    } catch (e) {
      if (e instanceof Refused) return json({ error: "refused", why: e.message }, 409);
      log("error", "host", `${req.method} ${pathname} failed`, e);
      return json({ error: "internal" }, 500);
    }
  };
}

const need = (env: Env, name: string): string => {
  const v = env[name];
  if (!v) throw new Error(`aidenhq host needs ${name}`);
  return v;
};

/** The updater's `reconcile` verb: the running host does one pass under its own lock (never a second writer beside it). */
export async function reconcileOnce(env: Env): Promise<boolean> {
  const url = env.AIDENHQ_HOST_URL ?? `http://host:${UPDATER_PORT}`;
  const r = await fetch(`${url}/reconcile`, { method: "POST", headers: { authorization: `Bearer ${readFileSync(need(env, "AIDENHQ_OPS_KEY_FILE"), "utf8").trim()}` } });
  process.stdout.write(`${await r.text()}\n`);
  return r.ok;
}

export async function hostMain(env: Env): Promise<boolean> {
  const desired = desiredOf(readFileSync(need(env, "AIDENHQ_RELEASE_FILE"), "utf8"), need(env, "AIDENHQ_RELEASE_SHA256"));
  const selfImage = need(env, "AIDENHQ_HOST_IMAGE");
  const k = inCluster();
  const store = configMapStore(k);
  // The database login from the platform's Secret, each part encoded: a password may hold any URL delimiter.
  const databaseUrl = `postgres://${encodeURIComponent(need(env, "POSTGRES_USER"))}:${encodeURIComponent(need(env, "POSTGRES_PASSWORD"))}@postgres:5432/${encodeURIComponent(need(env, "POSTGRES_DB"))}`;
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  const cli: Cli = async (args, x = {}) => {
    const p = Bun.spawn(["aidenhq", ...args], { env: { ...process.env, DATABASE_URL: databaseUrl, ...x.env }, stdin: x.stdin !== undefined ? new TextEncoder().encode(x.stdin) : "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  const tolerations = z.array(z.object({ key: z.string(), operator: z.enum(["Equal", "Exists"]).default("Equal"), value: z.string().optional(), effect: z.string().optional() })).parse(JSON.parse(env.AIDENHQ_TOLERATIONS ?? "[]")).map((t) => ({ key: t.key, operator: t.operator, ...(t.value !== undefined ? { value: t.value } : {}), ...(t.effect !== undefined ? { effect: t.effect } : {}) }));
  const placement = { class: env.AIDENHQ_COMPUTE_CLASS ?? "", runtimeClass: env.AIDENHQ_RUNTIME_CLASS ?? "gvisor", tolerations, node: need(env, "NODE_NAME") };
  const host = kubeHost({
    k, store, placement, selfImage, cli,
    registry: env.AIDENHQ_REGISTRY ?? "",
    desired: () => desired.manifest,
    origin: need(env, "AIDENHQ_ORIGIN"),
    appDomain: need(env, "AIDENHQ_APP_DOMAIN"),
    sql: async (text) => (await pool.query(text)).rows,
    settings: env.AIDENHQ_SETTINGS_FILE ? z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(env.AIDENHQ_SETTINGS_FILE, "utf8"))) : {},
    inputsSecret: env.AIDENHQ_INPUTS_SECRET ?? "aidenhq-inputs",
  });
  const rec = hosted({ host, store, desired: () => desired, lock: mutex() });
  await recordPaused(store, env.AIDENHQ_PAUSED === "true");
  const keys = await hostKeys(k, env.AIDENHQ_KEYS_DIR ?? dirname(UPDATER_KEY_FILE));
  const fetch = hostApi({ k, store, host, rec, desired: () => desired, key: () => keys.updater, opsKey: () => readFileSync(need(env, "AIDENHQ_OPS_KEY_FILE"), "utf8").trim(), disk: () => host.disk() });
  // The launcher: boxes as pods on this node, refused while the instance is held.
  const keysDir = env.AIDENHQ_KEYS_DIR ?? dirname(UPDATER_KEY_FILE);
  const builds = env.AIDENHQ_BUILDS_BROKER ? broker({ url: env.AIDENHQ_BUILDS_BROKER }) : undefined;
  const rt = (graceS: number) => kubeRuntime(k, { placement, registry: env.AIDENHQ_REGISTRY ?? "", gen: () => 0, held: () => rec.held(), graceS, ids: { get: async (key) => (await store.host()).ids[key], set: async (key, v) => void (await store.setHost((h) => ({ ...h, ids: { ...h.ids, [key]: v } }))) }, ...(builds ? { broker: builds } : {}) });
  const runnerImage = desired.manifest.images["ci-runner"];
  const launcher = startLauncher({ rt, keyFile: join(keysDir, "launcher"), ...(desired.manifest.images.computer ? { claudeImage: desired.manifest.images.computer } : {}), ...(runnerImage ? { ciRunnerImage: runnerImage } : {}) });
  // The app hostnames the gate serves, each its own route to the gate (routes.ts), looked at every 30 s.
  const parents = z.array(z.unknown()).parse(JSON.parse(env.AIDENHQ_GATEWAY_PARENTS ?? "[]"));
  const hosts = gateHosts({ kernelUrl: "http://kernel:3000", secretFile: join(FILES_DIR, "gate", "secret") });
  setInterval(() => {
    void (async () => {
      if (await rec.held()) return;
      await syncRoutes(k, { appDomain: need(env, "AIDENHQ_APP_DOMAIN"), parents, hosts: await hosts(), alert: (id, text) => store.alert(id, text, "alert") });
    })().catch((e: unknown) => log("error", "host", "the app routes were not synced (again in 30 s):", errText(e)));
  }, 30_000);
  process.on("SIGTERM", () => (launcher.stop(), process.exit(0)));
  // Readiness is the process answering: the kernel reaches this API during an upgrade. Release health is `/release`.
  Bun.serve({ port: UPDATER_PORT, hostname: "0.0.0.0", development: false, fetch: (req, srv) => (srv.timeout(req, 0), fetch(req)) });
  log("error", "host", `serving on ${UPDATER_PORT}; reconciling ${desired.manifest.release}`);
  // The start reconciles; until a release runs (Postgres not up yet, a first install that failed) it is tried again each minute.
  for (;;) {
    const s = await rec.reconcile().catch((e: unknown) => (log("error", "host", "reconciling failed (tried again in a minute):", errText(e)), null));
    if (s && settled(s) && runningOf(s)) return true;
    await Bun.sleep(60_000);
  }
}

/** The instance record's `paused`: the same operator hold, set at the start, and cleared at a start once the record no longer says so. */
const RECORD_PAUSED = "the instance record is paused";
export async function recordPaused(store: KubeStore, paused: boolean): Promise<void> {
  const held = (await store.holds()).operator;
  if (paused) await store.hold("operator", RECORD_PAUSED);
  else if (held?.reason === RECORD_PAUSED) await store.unhold("operator", held.rev);
}

/** The host's own keys (its updater API, the launcher's control listener): a Secret it makes once and keeps, so a chart render
 * never rotates them under the kernel. Written as files for the launcher, which reads its key from one. */
async function hostKeys(k: KubeClient, dir: string): Promise<{ updater: string; launcher: string }> {
  const fresh = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  if (!(await k.get("secrets", HOST_KEYS_SECRET))) {
    await k.create("secrets", { apiVersion: "v1", kind: "Secret", metadata: { name: HOST_KEYS_SECRET, labels: { "aidenhq.ai/owner": "host" } }, type: "Opaque", stringData: { updater: fresh(), launcher: fresh() } }).catch((e: unknown) => {
      if (!(e instanceof Conflict)) throw e;
    });
  }
  const s = await k.get("secrets", HOST_KEYS_SECRET);
  const read = (key: string) => Buffer.from(s?.data?.[key] ?? "", "base64").toString("utf8");
  const keys = { updater: read("updater"), launcher: read("launcher") };
  if (!keys.updater || !keys.launcher) throw new Error(`the Secret ${HOST_KEYS_SECRET} holds no updater or launcher key`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "updater"), keys.updater, { mode: 0o600 });
  writeFileSync(join(dir, "launcher"), keys.launcher, { mode: 0o600 });
  return keys;
}
