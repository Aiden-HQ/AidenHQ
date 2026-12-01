#!/usr/bin/env node
// The hosted apply (AIDENHQ_RUNTIME=kubernetes; docs/design/hosted.md), run by the kernel under the instance's apply lock
// (`flock data/apply.lock node scripts/hosted-apply.ts --unit <u>`, kernel/src/kube/apply.ts) in its own pod. It applies the
// instance's main as self-hosted's apply does, minus what Argo CD, Kargo and GKE own (the product checkout and pin, installs,
// image builds, systemd, the kernel's restart, host networking): compile (staged first, so a bad instance changes nothing),
// the vault into the runtime Secret, the module services rendered (scripts/kube-render.ts), applied and pruned by label,
// waited on, then Paperclip setup. Good: a generation in generations.jsonl like self-hosted's. Failed: the last good
// generation's objects applied again; the same pair stays held until the instance's main moves (or --force).
//   --unit <u>   write <state>/units/<u>.{json,log} (the kernel follows it); --force   apply a held pair again
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import YAML from "yaml";
import { kubeClient, objectPath, type Kube, type KubeObject } from "../kernel/src/kube/client.ts";
import { syncRuntime } from "../kernel/src/kube/secrets.ts";
import { render } from "./kube-render.ts";

const repo = resolve(import.meta.dirname, "..");
const env = (k: string, d = "") => process.env[k] ?? d;
const stateDir = env("AIDENHQ_STATE_DIR"), instanceDir = env("AIDENHQ_INSTANCE_DIR"), ns = env("AIDENHQ_NAMESPACE");
const genFile = join(stateDir, "generations.jsonl");
/** `images`: a hash of the release's image map (the chart's), so new images apply even on the same product and instance. */
type Gen = { n: number; at: string; product: string; instance: string; images?: string; health: string; reason?: string; log?: string; revert_of?: number; lkg?: number };
const gens = (): Gen[] => (existsSync(genFile) ? readFileSync(genFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Gen) : []);
function mark(n: number, fields: Partial<Gen>) {
  const rows = gens().map((g) => (g.n === n ? { ...g, ...fields } : g));
  writeFileSync(`${genFile}.tmp`, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  execFileSync("mv", [`${genFile}.tmp`, genFile]);
}
const run = (cmd: string, args: string[], extra: Record<string, string> = {}) => {
  const r = spawnSync(cmd, args, { cwd: repo, env: { ...process.env, ...extra }, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} exited ${r.status ?? r.signal}`);
};

const paused = () => {
  try { return (new DatabaseSync(join(repo, "data", "kernel", "kernel.db"), { readOnly: true }).prepare("SELECT v FROM ops_state WHERE k = 'paused'").get() as { v?: string } | undefined)?.v === "1"; } catch { return false; }
};
/** Deployments this apply holds at 0 for a pause, added to the pause's record (kernel ops.ts) so its resume starts them. */
function holdForPause(objects: KubeObject[]) {
  const db = new DatabaseSync(join(repo, "data", "kernel", "kernel.db"));
  try {
    db.exec("BEGIN IMMEDIATE");
    const rec = JSON.parse((db.prepare("SELECT v FROM ops_state WHERE k = 'pause'").get() as { v?: string } | undefined)?.v ?? '{"routines":{},"workloads":[]}') as { at?: string; routines: Record<string, string[]>; workloads: { kind: string; name: string; replicas?: number }[] };
    for (const o of objects) {
      const spec = (o as unknown as { spec: { replicas: number } }).spec;
      if (o.kind !== "Deployment" || spec.replicas === 0) continue; // an on-demand service stays at 0 on resume too
      if (!rec.workloads.some((w) => w.kind === "deployment" && w.name === o.metadata.name)) rec.workloads.push({ kind: "deployment", name: o.metadata.name, replicas: spec.replicas });
      spec.replicas = 0;
    }
    db.prepare("INSERT OR REPLACE INTO ops_state (k, v) VALUES ('pause', ?)").run(JSON.stringify({ at: rec.at ?? new Date().toISOString(), ...rec }));
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; } finally { db.close(); }
}
const MANAGED_KINDS = [["apps/v1", "Deployment"], ["v1", "Service"], ["networking.k8s.io/v1", "NetworkPolicy"]] as const;
async function applyAll(kube: Kube, objects: KubeObject[]) {
  for (const o of objects) await kube.apply(o);
  const keep = new Set(objects.map((o) => `${o.kind}/${o.metadata.name}`));
  for (const [apiVersion, kind] of MANAGED_KINDS) {
    const list = await kube.request<{ items?: KubeObject[] }>("GET", `${objectPath({ apiVersion, kind, metadata: { namespace: ns } }, false)}?labelSelector=${encodeURIComponent("aidenhq.ai/managed=modules")}`);
    for (const o of list.json.items ?? []) if (!keep.has(`${kind}/${o.metadata.name}`)) await kube.remove(objectPath({ apiVersion, kind, metadata: { name: o.metadata.name, namespace: ns } }), { uid: o.metadata.uid! });
  }
}
async function available(kube: Kube, objects: KubeObject[], ms = 10 * 60_000) {
  const deps = objects.filter((o) => o.kind === "Deployment" && (o as { spec?: { replicas?: number } }).spec?.replicas !== 0);
  for (const end = Date.now() + ms; ;) {
    const waiting: string[] = [];
    for (const d of deps) {
      const r = await kube.request<{ metadata?: { generation?: number }; status?: { observedGeneration?: number; availableReplicas?: number; updatedReplicas?: number } }>("GET", objectPath(d));
      const st = r.json?.status ?? {};
      if (!(st.observedGeneration === r.json?.metadata?.generation && (st.availableReplicas ?? 0) >= 1 && (st.updatedReplicas ?? 0) >= 1)) waiting.push(d.metadata.name);
    }
    if (!waiting.length) return;
    if (Date.now() > end) throw new Error(`not available after ${ms / 60_000} minutes: ${waiting.join(", ")}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function main() {
  const args = process.argv.slice(2), unit = args[args.indexOf("--unit") + 1], force = args.includes("--force");
  const unitFile = unit && args.includes("--unit") ? join(stateDir, "units", `${unit}.json`) : undefined;
  const say = (state: string, extra: Record<string, unknown> = {}) => { if (unitFile) { mkdirSync(join(stateDir, "units"), { recursive: true }); writeFileSync(unitFile, JSON.stringify({ state, host: env("HOSTNAME"), pid: process.pid, at: new Date().toISOString(), ...extra })); } };
  say("running");
  const kube = kubeClient();
  const staticKeys = JSON.parse(env("AIDENHQ_STATIC_KEYS", "[]")) as string[];
  const sync = () => syncRuntime({ kube, namespace: ns, name: env("AIDENHQ_RUNTIME_SECRET"), dir: env("AIDENHQ_SECRETS_DIR"), staticKeys });
  // The instance's main as it is now.
  execFileSync("git", ["-C", instanceDir, "fetch", "--quiet", "origin", "main"]);
  execFileSync("git", ["-C", instanceDir, "checkout", "--quiet", "--detach", "FETCH_HEAD"]);
  const instance = execFileSync("git", ["-C", instanceDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const product = env("AIDENHQ_PRODUCT_SHA");
  const images = createHash("sha256").update(env("AIDENHQ_IMAGES", "{}")).digest("hex").slice(0, 16);
  const last = gens().filter((g) => !g.revert_of && g.product === product && g.instance === instance && g.images === images && g.health !== "pending").at(-1);
  if (last?.health === "good" && !force) { console.log(`generation ${last.n} already runs instance ${instance.slice(0, 9)}`); say("done"); return; }
  if (last?.health === "failed" && !force) { console.log(`held: generation ${last.n} failed on this pair; it applies again once the instance's main moves (or --force)`); say("failed", { held: last.n }); return; }
  const n = gens().reduce((m, g) => Math.max(m, g.n), 0) + 1;
  appendFileSync(genFile, JSON.stringify({ n, at: new Date().toISOString(), product, instance, images, health: "pending", ...(unit ? { log: join(stateDir, "units", `${unit}.log`) } : {}) } satisfies Gen) + "\n");
  console.log(`generation ${n}: instance ${instance.slice(0, 9)}, product ${product.slice(0, 9)}`);
  let objects: KubeObject[] = [];
  try {
    run("node", ["scripts/compile.ts", "--stage"]);
  } catch (e) {
    mark(n, { health: "refused", reason: (e as Error).message });
    say("failed");
    process.exitCode = 1;
    return;
  }
  try {
    run("node", ["scripts/compile.ts"]);
    await sync();
    objects = render(YAML.parse(readFileSync(join(repo, "compose.modules.yaml"), "utf8")), {
      ns, instance: env("AIDENHQ_INSTANCE", ns), images: JSON.parse(env("AIDENHQ_IMAGES", "{}")), labels: JSON.parse(env("AIDENHQ_KUBE_LABELS", "{}")), reserved: JSON.parse(env("AIDENHQ_RESERVED", "[]")),
      secrets: { static: env("AIDENHQ_STATIC_SECRET"), staticKeys, runtime: env("AIDENHQ_RUNTIME_SECRET") }, claim: env("AIDENHQ_CLAIM", "data"),
    });
    // Each folder a service mounts from the volume, made as this user first (the kubelet would make a missing one as root).
    for (const o of objects) for (const c of (o as any).spec?.template?.spec?.containers ?? []) for (const m of c.volumeMounts ?? []) if (m.name === "data" && m.subPath && !/\.json$/.test(m.subPath)) mkdirSync(join(env("AIDENHQ_VOLUME", "/data"), m.subPath), { recursive: true });
    // A paused instance (kernel ops.ts) gets its services at 0: an apply never undoes the platform's pause.
    if (paused()) holdForPause(objects);
    mkdirSync(join(stateDir, "gens", String(n)), { recursive: true });
    writeFileSync(join(stateDir, "gens", String(n), "kube.json"), JSON.stringify(objects));
    await applyAll(kube, objects);
    await available(kube, objects);
    const settings = (YAML.parse(readFileSync(join(instanceDir, "instance.yaml"), "utf8"))?.settings ?? {}) as Record<string, string>;
    run("node", ["scripts/paperclip-setup.ts"], { PAPERCLIP_URL: env("PAPERCLIP_URL", "http://paperclip:3100"), PAPERCLIP_NAME: String(settings.owner_name ?? "Owner"), AIDENHQ_SKIP_RESTART: "1" });
    await sync();
    // This generation's config, kept beside its objects: a later failed apply restores both together.
    cpSync(realpathSync(join(repo, "config")), join(stateDir, "gens", String(n), "config"), { recursive: true });
    mark(n, { health: "good" });
    console.log(`generation ${n} is good`);
    say("done");
  } catch (e) {
    const reason = (e as Error).message.slice(0, 300);
    console.error(`generation ${n} failed: ${reason}`);
    mark(n, { health: "failed", reason });
    const lkg = gens().filter((g) => g.health === "good").at(-1);
    if (lkg && existsSync(join(stateDir, "gens", String(lkg.n), "kube.json"))) {
      // Its config first (the kernel and the restored pods read it), then its objects.
      const kept = join(stateDir, "gens", String(lkg.n), "config");
      // A real copy only: a link would name the live folder this is about to clear.
      if (existsSync(kept) && lstatSync(kept).isDirectory() && existsSync(join(kept, "kernel", "modules.json"))) {
        try {
          const live = realpathSync(join(repo, "config"));
          for (const f of readdirSync(live)) rmSync(join(live, f), { recursive: true, force: true });
          cpSync(kept, live, { recursive: true });
        } catch (c) { console.error(`its config wasn't restored: ${(c as Error).message}`); }
      } else console.error(`generation ${lkg.n} kept no config; the live config stays as this apply left it`);
      try { await applyAll(kube, JSON.parse(readFileSync(join(stateDir, "gens", String(lkg.n), "kube.json"), "utf8"))); console.error(`generation ${lkg.n}'s services applied again`); } catch (r) { console.error(`the revert failed too: ${(r as Error).message}`); }
    }
    say("failed");
    process.exitCode = 1;
  }
}
await main().catch((e) => { console.error(`hosted apply: ${(e as Error).message}`); process.exitCode = 1; });
