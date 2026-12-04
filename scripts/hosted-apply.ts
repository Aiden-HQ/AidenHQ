#!/usr/bin/env node
// The hosted apply (AIDENHQ_RUNTIME=kubernetes; docs/design/hosted.md), run by the kernel under the instance's apply lock
// (`flock data/apply.lock node scripts/hosted-apply.ts --unit <u>`, kernel/src/kube/apply.ts) in its own pod. It applies the
// instance's main as self-hosted's apply does, minus what Argo CD, Kargo and GKE own (the product checkout and pin, installs,
// systemd, the kernel's restart, host networking): compile (staged first, so a bad instance changes nothing),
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
import { noBox, remoteBuilder } from "../kernel/src/kube/cloudbuild.ts";
import { ensureLocalImages, imageOf } from "../kernel/src/local-images.ts";
import type { LocalBuilds } from "./compiler/services.ts";
import { STATE_SECRET_DIR } from "../kernel/src/kube/state-secret-name.ts";
import { render, stateModulesOf } from "./kube-render.ts";

const repo = resolve(import.meta.dirname, "..");
const env = (k: string, d = "") => process.env[k] ?? d;
const stateDir = env("AIDENHQ_STATE_DIR"), instanceDir = env("AIDENHQ_INSTANCE_DIR"), ns = env("AIDENHQ_NAMESPACE");
const genFile = join(stateDir, "generations.jsonl");
/** `images`: a hash of the release's image map and core placement (the chart's), so new images or a new placement apply even on the same product and instance. `policies`: whether the chart owns the Cilium policies, so the handover's prune runs when only that changes too. */
type Gen = { n: number; at: string; product: string; instance: string; images?: string; policies?: string; health: string; reason?: string; log?: string; revert_of?: number; lkg?: number };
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
/** The objects as the pause stands now: unpaused as they are; paused, a copy with every Deployment at 0 (holdForPause). */
const forPause = (objects: KubeObject[]) => (paused() ? holdForPause(structuredClone(objects)) : objects);
/** A kept generation's objects, minus Cilium policies when the chart no longer owns them (the kernel may not write them). */
const forPolicies = (objects: KubeObject[]) => (env("AIDENHQ_CILIUM_POLICIES") ? objects : objects.filter((o) => o.kind !== "CiliumNetworkPolicy"));
/** A file's or folder's contents as one short hash: a pod reading it only at start rolls when it changes. */
function stampOf(path: string): string {
  const h = createHash("sha256");
  const add = (p: string) => { const st = lstatSync(p, { throwIfNoEntry: false }); if (!st) return; if (st.isDirectory()) for (const f of readdirSync(p).sort()) { h.update(`${f}\0`); add(join(p, f)); } else if (st.isFile()) h.update(readFileSync(p)); };
  add(path);
  return h.digest("hex").slice(0, 16);
}
/** Deployments this apply holds at 0 for a pause, added to the pause's record (kernel ops.ts) so its resume starts them. */
function holdForPause(objects: KubeObject[]): KubeObject[] {
  const db = new DatabaseSync(join(repo, "data", "kernel", "kernel.db"));
  try {
    db.exec("BEGIN IMMEDIATE");
    const rec = JSON.parse((db.prepare("SELECT v FROM ops_state WHERE k = 'pause'").get() as { v?: string } | undefined)?.v ?? '{"routines":{},"workloads":[]}') as { at?: string; routines: Record<string, string[]>; workloads: { kind: string; name: string; replicas?: number; module?: string }[] };
    for (const o of objects) {
      const spec = (o as unknown as { spec: { replicas: number } }).spec;
      if (o.kind !== "Deployment" || spec.replicas === 0) continue; // an on-demand service stays at 0 on resume too
      if (!rec.workloads.some((w) => w.kind === "deployment" && w.name === o.metadata.name)) rec.workloads.push({ kind: "deployment", name: o.metadata.name, replicas: spec.replicas, ...(o.metadata.labels?.["aidenhq.ai/module"] ? { module: o.metadata.labels["aidenhq.ai/module"] } : {}) });
      spec.replicas = 0;
    }
    db.prepare("INSERT OR REPLACE INTO ops_state (k, v) VALUES ('pause', ?)").run(JSON.stringify({ at: rec.at ?? new Date().toISOString(), ...rec }));
    db.exec("COMMIT");
  // ignore: the rollback of a failed write; the write's own error is handled around it
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; } finally { db.close(); }
  return objects;
}
/** The instance's own service images, built by Cloud Build from `instance`'s commit (cached by content): tag → repo@digest. */
async function buildImages(instance: string): Promise<Record<string, string>> {
  const file = join(repo, "config", "local-builds.json");
  const plan = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as LocalBuilds) : { builder: "", builds: [] };
  if (!plan.builds.length) return {};
  const store = join(repo, "data", "kernel", "local-images");
  await ensureLocalImages(plan, { instanceDir, commit: instance, workDir: join(env("AIDENHQ_VOLUME", "/data"), "work"), store, call: noBox, docker: noBox, remote: remoteBuilder(env), log: (...a) => console.log(...a) });
  return Object.fromEntries(plan.builds.map((b) => [b.tag, imageOf(store, b.tag)!]));
}
const MANAGED_KINDS = [["apps/v1", "Deployment"], ["v1", "Service"], ["cilium.io/v2", "CiliumNetworkPolicy"]] as const;
async function applyAll(kube: Kube, objects: KubeObject[]) {
  for (const o of objects) await kube.apply(o);
  const keep = new Set(objects.map((o) => `${o.kind}/${o.metadata.name}`));
  // CiliumNetworkPolicy is always pruned, even when the chart no longer owns the policies: with the flag off the kernel renders
  // none, and the chart then grants delete alone (rbac.yaml), so this removes the ones it made while the flag was on instead of
  // leaving a module policy admitting traffic the platform's own isolation denies.
  for (const [apiVersion, kind] of MANAGED_KINDS) {
    // A platform may run no Cilium at all (no CRDs): its own policies' listing is then a 404, not a failure.
    const r = await kube.request<{ items?: KubeObject[] }>("GET", `${objectPath({ apiVersion, kind, metadata: { namespace: ns } }, false)}?labelSelector=${encodeURIComponent("aidenhq.ai/managed=modules")}`);
    if (r.status === 404 && kind === "CiliumNetworkPolicy") continue;
    // Any other answer is a failure, never an empty list: a transient error here must not mark a generation good with a leftover policy.
    if (r.status !== 200) throw new Error(`listing ${kind}s: ${r.status} ${String((r.json as { message?: string })?.message ?? "").slice(0, 200)}`);
    for (const o of r.json.items ?? []) if (!keep.has(`${kind}/${o.metadata.name}`)) await kube.remove(objectPath({ apiVersion, kind, metadata: { name: o.metadata.name, namespace: ns } }), { uid: o.metadata.uid! });
  }
}
async function available(kube: Kube, objects: KubeObject[], ms = 10 * 60_000) {
  const deps = objects.filter((o) => o.kind === "Deployment" && (o as { spec?: { replicas?: number } }).spec?.replicas !== 0);
  for (const end = Date.now() + ms; ;) {
    const waiting: string[] = [];
    for (const d of deps) {
      const r = await kube.request<{ metadata?: { generation?: number }; spec?: { replicas?: number }; status?: { observedGeneration?: number; replicas?: number; availableReplicas?: number; updatedReplicas?: number } }>("GET", objectPath(d));
      const st = r.json?.status ?? {}, want = r.json?.spec?.replicas ?? 1;
      // Every pod is the new template's and available, and no old one is left (an old pod still serving is not this rollout).
      if (!(st.observedGeneration === r.json?.metadata?.generation && st.updatedReplicas === want && st.availableReplicas === want && st.replicas === want)) waiting.push(d.metadata.name);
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
  // A rollback to a named generation (the Fleet Steward's `--generation <n>`) has no hosted form yet: refused, never a silent apply of main.
  if (args.includes("--generation")) { console.error("refusing: a hosted instance can't roll back to a named generation yet; move the instance's main (or the chart's images) instead"); say("failed"); process.exitCode = 1; return; }
  const kube = kubeClient();
  const staticKeys = JSON.parse(env("AIDENHQ_STATIC_KEYS", "[]")) as string[];
  const sync = () => syncRuntime({ kube, namespace: ns, name: env("AIDENHQ_RUNTIME_SECRET"), dir: env("AIDENHQ_SECRETS_DIR"), staticKeys });
  // The instance's main as it is now.
  execFileSync("git", ["-C", instanceDir, "fetch", "--quiet", "origin", "main"]);
  execFileSync("git", ["-C", instanceDir, "checkout", "--quiet", "--detach", "FETCH_HEAD"]);
  const instance = execFileSync("git", ["-C", instanceDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const product = env("AIDENHQ_PRODUCT_SHA");
  const images = createHash("sha256").update(env("AIDENHQ_IMAGES", "{}")).update(env("AIDENHQ_CORE_NODE_SELECTOR", "{}")).update(env("AIDENHQ_CORE_TOLERATIONS", "[]")).digest("hex").slice(0, 16);
  // A generation from before `policies` was recorded ran with the chart's default (on). The handover (on -> off) then never
  // matches it, so the apply runs once and its prune removes the module policies; a flag-on apply still matches, as before.
  const policies = env("AIDENHQ_CILIUM_POLICIES") ? "on" : "off";
  const same = (g: Gen) => g.product === product && g.instance === instance && g.images === images && (g.policies ?? "on") === policies;
  // What runs is the newest good generation (a failed one put it back): only that one makes this a no-op.
  const active = gens().filter((g) => g.health === "good").at(-1);
  if (active && same(active) && !force) { console.log(`generation ${active.n} already runs instance ${instance.slice(0, 9)}`); say("done"); return; }
  const last = gens().filter((g) => !g.revert_of && same(g) && g.health === "failed" && g.n > (active?.n ?? 0)).at(-1);
  if (last && !force) { console.log(`held: generation ${last.n} failed on this pair; it applies again once the instance's main moves (or --force)`); say("failed", { held: last.n }); return; }
  const n = gens().reduce((m, g) => Math.max(m, g.n), 0) + 1;
  appendFileSync(genFile, JSON.stringify({ n, at: new Date().toISOString(), product, instance, images, policies, health: "pending", ...(unit ? { log: join(stateDir, "units", `${unit}.log`) } : {}) } satisfies Gen) + "\n");
  console.log(`generation ${n}: instance ${instance.slice(0, 9)}, product ${product.slice(0, 9)}`);
  let objects: KubeObject[] = [];
  try {
    run("node", ["scripts/compile.ts", "--stage"], { AIDENHQ_RUNTIME: "kubernetes" });
  } catch (e) {
    mark(n, { health: "refused", reason: (e as Error).message });
    say("failed");
    process.exitCode = 1;
    return;
  }
  try {
    run("node", ["scripts/compile.ts"], { AIDENHQ_RUNTIME: "kubernetes" });
    await sync();
    const built = await buildImages(instance);
    objects = render(YAML.parse(readFileSync(join(repo, "compose.modules.yaml"), "utf8")), {
      cilium: Boolean(env("AIDENHQ_CILIUM_POLICIES")),
      stamp: (subPath) => stampOf(join(env("AIDENHQ_VOLUME", "/data"), subPath)),
      ns, instance: env("AIDENHQ_INSTANCE", ns), images: JSON.parse(env("AIDENHQ_IMAGES", "{}")), built, labels: JSON.parse(env("AIDENHQ_KUBE_LABELS", "{}")), reserved: JSON.parse(env("AIDENHQ_RESERVED", "[]")),
      secrets: { static: env("AIDENHQ_STATIC_SECRET"), staticKeys, runtime: env("AIDENHQ_RUNTIME_SECRET") }, stateModules: stateModulesOf(JSON.parse(readFileSync(join(repo, "config", "kernel", "modules.json"), "utf8")).modules), claim: env("AIDENHQ_CLAIM", "data"),
      placement: { nodeSelector: JSON.parse(env("AIDENHQ_CORE_NODE_SELECTOR", "{}")), tolerations: JSON.parse(env("AIDENHQ_CORE_TOLERATIONS", "[]")) },
    });
    // Each folder a service mounts from the volume, made as this user first (the kubelet would make a missing one as root).
    for (const o of objects) for (const c of (o as any).spec?.template?.spec?.containers ?? []) for (const m of c.volumeMounts ?? []) {
      if (m.name === "data" && m.subPath && !/\.json$/.test(m.subPath)) mkdirSync(join(env("AIDENHQ_VOLUME", "/data"), m.subPath), { recursive: true });
      // The mountpoint of a module's state Secret inside its state folder, made here: a read-only parent (slack-live's) can't have the runtime make it.
      if (m.name === "state-secret") {
        const parent = (c.volumeMounts as { name: string; mountPath: string; subPath?: string }[]).find((x) => x.name === "data" && m.mountPath === `${x.mountPath}/${STATE_SECRET_DIR}`);
        if (parent?.subPath) mkdirSync(join(env("AIDENHQ_VOLUME", "/data"), parent.subPath, STATE_SECRET_DIR), { recursive: true });
      }
    }
    mkdirSync(join(stateDir, "gens", String(n)), { recursive: true });
    // The generation keeps what it wants; what is applied honours the platform's pause as it stands now.
    writeFileSync(join(stateDir, "gens", String(n), "kube.json"), JSON.stringify(objects));
    const applied = forPause(objects);
    await applyAll(kube, applied);
    await available(kube, applied);
    const settings = (YAML.parse(readFileSync(join(instanceDir, "instance.yaml"), "utf8"))?.settings ?? {}) as Record<string, string>;
    run("node", ["scripts/paperclip-setup.ts"], { PAPERCLIP_URL: env("PAPERCLIP_URL", "http://paperclip:3100"), PAPERCLIP_NAME: String(settings.owner_name ?? "Owner") });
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
      try { await applyAll(kube, forPause(forPolicies(JSON.parse(readFileSync(join(stateDir, "gens", String(lkg.n), "kube.json"), "utf8"))))); console.error(`generation ${lkg.n}'s services applied again`); } catch (r) { console.error(`the revert failed too: ${(r as Error).message}`); }
    }
    say("failed");
    process.exitCode = 1;
  }
}
await main().catch((e) => { console.error(`hosted apply: ${(e as Error).message}`); process.exitCode = 1; });
