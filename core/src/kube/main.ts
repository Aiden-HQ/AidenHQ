// `aidenhq host`: the hosted install's host pod. It reconciles the release the platform names through the updater's own engine,
// and serves the private updater API (bearer) the kernel and the platform call: the seven verbs of createApi, the instance's
// hold and resume, offboarding, and `/release` (200 only when the desired release is settled and every object reconciled).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { z } from "zod";
import { CoreManifest, untrustedImage, Config, createApi, type ConfigResult, Refused } from "../updater/index.ts";
import { reserveBytes } from "../kinds/index.ts";
import { apply, inCluster, type KubeClient } from "./client.ts";
import { kubeHost, type Cli, type KubeHost } from "./host.ts";
import { annotated } from "./pods.ts";
import { HOSTED_RESERVED, UPDATER_KEY_FILE, UPDATER_PORT } from "./names.ts";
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
  const running = async () => {
    const s = await store.read();
    return s?.phase === "good" ? s.to : o.desired().manifest;
  };
  const api = createApi({
    store,
    lastConfig: configMemory(store),
    verify: async () => {
      throw new Refused("updated by its platform: the release is the platform's to promote");
    },
    lock: () => rec.lock.tryLock(),
    upgrade: async () => {
      throw new Refused("updated by its platform");
    },
    check: async () => null,
    available: () => null,
    // A settings push: its module services applied; a failed apply puts the last good settings' objects back.
    async config(c: Config): Promise<ConfigResult> {
      const before = (await store.host()).config;
      await store.setHost((h) => ({ ...h, config: c }));
      try {
        await host.applyConfig(await running());
        return { revision: c.revision, state: "applied" };
      } catch (e) {
        await store.setHost((h) => ({ ...h, config: before }));
        await host.applyConfig(await running()).catch((u: unknown) => console.error("host: restoring the last good services failed", u));
        return { revision: c.revision, state: "failed", detail: e instanceof Error ? e.message : String(e) };
      }
    },
    disk: async () => {
      const d = await o.disk();
      return { free: d.free, total: d.total, reserve: reserveBytes(d.total) };
    },
    moduleServices: async () => (await k.list("deployments", { "aidenhq.ai/owner": "host", "aidenhq.ai/part": "release" })).map((d) => d.metadata.name).filter((n) => !new Set<string>(HOSTED_RESERVED).has(n)).sort(),
    async restart(service) {
      const d = await k.get("deployments", service);
      if (!d) throw new Refused(`no module service ${service}`);
      await apply(k, "deployments", annotated(d, { "aidenhq.ai/restarted": new Date().toISOString() }));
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
      if (!authed(req)) return json({ error: "unauthorized" }, 401);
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
      console.error(`host: ${req.method} ${pathname} failed`, e);
      return json({ error: "internal" }, 500);
    }
  };
}

const need = (env: Env, name: string): string => {
  const v = env[name];
  if (!v) throw new Error(`aidenhq host needs ${name}`);
  return v;
};

export async function hostMain(env: Env): Promise<void> {
  const desired = desiredOf(readFileSync(need(env, "AIDENHQ_RELEASE_FILE"), "utf8"), need(env, "AIDENHQ_RELEASE_SHA256"));
  const selfImage = need(env, "AIDENHQ_HOST_IMAGE");
  const k = inCluster();
  const store = configMapStore(k);
  const pool = new Pool({ connectionString: need(env, "DATABASE_URL"), max: 2 });
  const cli: Cli = async (args, x = {}) => {
    const p = Bun.spawn(["aidenhq", ...args], { env: { ...process.env, ...x.env }, stdin: x.stdin !== undefined ? new TextEncoder().encode(x.stdin) : "ignore", stdout: "pipe", stderr: "pipe" });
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
    ...(env.AIDENHQ_INSTALL_ID ? { installId: env.AIDENHQ_INSTALL_ID } : {}),
  });
  const rec = hosted({ host, store, desired: () => desired, lock: mutex() });
  // The instance record's `paused`: the same operator hold, set at the start.
  if (env.AIDENHQ_PAUSED === "true") await store.hold("operator", "the instance record is paused");
  const fetch = hostApi({ k, store, host, rec, desired: () => desired, key: () => readFileSync(env.AIDENHQ_UPDATER_KEY_FILE ?? UPDATER_KEY_FILE, "utf8").trim(), opsKey: () => readFileSync(need(env, "AIDENHQ_OPS_KEY_FILE"), "utf8").trim(), disk: () => host.disk() });
  // Readiness is the process answering: the kernel reaches this API during an upgrade. Release health is `/release`.
  Bun.serve({ port: UPDATER_PORT, hostname: "0.0.0.0", development: false, fetch: (req, srv) => (srv.timeout(req, 0), fetch(req)) });
  console.error(`host: serving on ${UPDATER_PORT}; reconciling ${desired.manifest.release}`);
  // The start reconciles; a pass that stopped short (Postgres not up yet, a rollout that timed out) is tried again each minute.
  for (;;) {
    const ok = await rec.reconcile().then(() => true, (e: unknown) => (console.error("host: reconciling failed (tried again in a minute):", e instanceof Error ? e.message : e), false));
    if (ok) break;
    await Bun.sleep(60_000);
  }
}
