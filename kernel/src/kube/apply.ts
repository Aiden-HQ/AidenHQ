// Hosted seams (AIDENHQ_RUNTIME=kubernetes): the apply host (apply.ts ApplyHost), the resolver (net.ts), a module service's
// restart (module-secrets.ts recreate) and readiness. The code host, the generations file and the instance checkout are the
// self-hosted host's own (hostApply); only how an apply runs, is followed and restarts a service differs.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { alive } from "../jobs.ts";
import type { ApplyHost, Generation } from "../apply.ts";
import type { Resolver } from "../net.ts";
import type { Kube } from "./client.ts";
import type { RuntimeOps, Workload } from "../ops.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

/** Cluster DNS: a URL's host is its Service's name, used as it is. */
export const dnsResolver: Resolver = {
  resolve: async (u: string) => { const url = new URL(u); return { host: url.hostname, port: Number(url.port || 80), path: `${url.pathname}${url.search}` }; },
  forget: () => {},
};

type UnitFile = { state: "queued" | "running" | "done" | "failed"; host?: string; pid?: number };
/** The apply host: an apply is scripts/hosted-apply.ts under the apply lock, detached, its state and log under <state>/units. */
export function kubeApply({ base, stateDir, dataDir, env = process.env }: { base: ApplyHost; stateDir: string; dataDir: string; env?: NodeJS.ProcessEnv }): ApplyHost & { applying(): Promise<boolean> } {
  const units = join(stateDir, "units");
  const read = (u: string): UnitFile | undefined => { try { return JSON.parse(readFileSync(join(units, `${u}.json`), "utf8")); } catch { return undefined; } };
  /** Still running only in this pod's process tree: a kernel restart ends every apply it started, which is then over. */
  const live = (f?: UnitFile) => (f?.state === "queued" || f?.state === "running") && f.host === env.HOSTNAME && typeof f.pid === "number" && alive(f.pid);
  return {
    ...base,
    async launch(unit, args = []) {
      if (!/^[\w.-]{1,100}$/.test(unit)) throw new Error(`not a unit name: ${unit}`);
      mkdirSync(units, { recursive: true });
      const out = openSync(join(units, `${unit}.log`), "a");
      const child = spawn("flock", [join(dataDir, "apply.lock"), process.execPath, join(repoRoot, "scripts/hosted-apply.ts"), "--unit", unit, ...args], { cwd: repoRoot, env, detached: true, stdio: ["ignore", out, out] });
      closeSync(out);
      child.unref();
      // Queued from here (flock's own process waits for the lock, then runs the apply): the follower never reads it as over.
      writeFileSync(join(units, `${unit}.json`), JSON.stringify({ state: "queued", host: env.HOSTNAME, pid: child.pid }));
    },
    async unit(u) {
      const f = read(u);
      if (!f) return { loaded: false, active: "inactive", sub: "dead", result: "" };
      if (live(f)) return { loaded: true, active: "active", sub: "running", result: "" };
      return { loaded: false, active: "inactive", sub: "dead", result: f.state === "done" ? "success" : "failed" };
    },
    tail: async (u) => { try { return readFileSync(join(units, `${u}.log`), "utf8").split("\n").slice(-40).join("\n"); } catch { return ""; } },
    applying: async () => {
      if (!existsSync(units)) return false;
      const { readdirSync } = await import("node:fs");
      return readdirSync(units).filter((f) => f.endsWith(".json")).some((f) => live(read(f.slice(0, -5))));
    },
  };
}

/** A module service started again on its pod template, stamped with the secrets' committed version (module-secrets.ts), after
 * its saved secret reached the runtime Secret (`sync`). */
/** `serving`: resolves only once every Deployment's new pods serve (module-secrets.ts: Connect waits on it), else once patched. */
export function kubeRestart({ kube, namespace, sync, serving = false }: { kube: Kube; namespace: string; sync: () => Promise<unknown>; serving?: boolean }) {
  return async (services: string[], locked: () => void = () => {}, version: () => string = () => new Date().toISOString()) => {
    await sync();
    locked();
    for (const s of services) {
      const r = await kube.request("PATCH", `/apis/apps/v1/namespaces/${namespace}/deployments/${encodeURIComponent(s)}`, { spec: { template: { metadata: { annotations: { "aidenhq.ai/secrets-version": version() } } } } }, "application/strategic-merge-patch+json");
      if (r.status >= 300 && r.status !== 404) throw new Error(`restarting ${s}: ${r.status}`);
    }
    // An old pod still answers on the old values until the rollout ends.
    const until = Date.now() + 300_000;
    for (const s of serving ? services : []) {
      for (;;) {
        const r = await kube.request<{ metadata?: { generation?: number }; spec?: { replicas?: number }; status?: { observedGeneration?: number; replicas?: number; updatedReplicas?: number; availableReplicas?: number } }>("GET", `/apis/apps/v1/namespaces/${namespace}/deployments/${encodeURIComponent(s)}`);
        const st = r.json?.status ?? {}, want = r.json?.spec?.replicas ?? 1;
        if (r.status === 404 || ((st.observedGeneration ?? 0) >= (r.json?.metadata?.generation ?? 0) && (st.updatedReplicas ?? 0) >= want && (st.availableReplicas ?? 0) >= want && (st.replicas ?? 0) <= want)) break;
        if (Date.now() > until) throw new Error(`restarting ${s}: its new pods aren't all serving after 5 minutes`);
        await new Promise((res) => setTimeout(res, 2000));
      }
    }
  };
}

/** /readyz: bootstrap finished and a generation was good (its Paperclip setup ran: hosted-apply marks it after). */
export const ready = (secretsDir: string, generations: () => Generation[]) => () => existsSync(join(secretsDir, "bootstrap_done")) && generations().some((g) => g.health === "good");

/** The platform's pause (ops.ts RuntimeOps): the module services this kernel applies scaled to 0 and their CronJobs suspended. */
export function kubeRuntime({ kube, namespace, waitMs }: { kube: Kube; namespace: string; waitMs?: number }): RuntimeOps {
  const sel = `?labelSelector=${encodeURIComponent("aidenhq.ai/managed=modules")}`;
  const patch = async (kind: "deployments" | "cronjobs", name: string, body: unknown) => {
    const r = await kube.request("PATCH", `/apis/${kind === "deployments" ? "apps/v1" : "batch/v1"}/namespaces/${namespace}/${kind}/${encodeURIComponent(name)}`, body, "application/merge-patch+json");
    // The status says the API refused it (nothing changed); an error without one is a lost answer, which may have applied.
    if (r.status >= 300 && r.status !== 404) throw Object.assign(new Error(`${kind} ${name}: ${r.status}`), { status: r.status });
  };
  const start = async (changed: Workload[], opts: { ready?: boolean; waitMs?: number } = {}) => {
    for (const w of changed) await (w.kind === "deployment" ? patch("deployments", w.name, { spec: { replicas: w.replicas ?? 1 } }) : patch("cronjobs", w.name, { spec: { suspend: false } }));
    if (!opts.ready) return;
    // Bounded, and never a failure of its own: a service still down answers its caller's request with an error that is reported there.
    const until = Date.now() + (opts.waitMs ?? 90_000);
    for (const w of changed.filter((x) => x.kind === "deployment")) {
      while (Date.now() < until) {
        const r = await kube.request<{ metadata?: { generation?: number }; status?: { observedGeneration?: number; readyReplicas?: number } }>("GET", `/apis/apps/v1/namespaces/${namespace}/deployments/${encodeURIComponent(w.name)}`);
        // Counted only once the controller has seen the scale-up (a status from before it still shows the old pod).
        if (r.status !== 200 || ((r.json.status?.observedGeneration ?? 0) >= (r.json.metadata?.generation ?? 0) && (r.json.status?.readyReplicas ?? 0) >= (w.replicas ?? 1))) break;
        await new Promise((ok) => setTimeout(ok, 2_000));
      }
    }
  };
  return {
    async stopWorkloads() {
      const changed: Workload[] = [];
      // All or nothing: a patch that fails part way puts back what this pass already stopped, so no stopped workload goes unrecorded.
      try { return await stopAll(changed); } catch (e) {
        try { await start(changed); } catch (putBack) {
          const stopped = changed.map((w) => w.name).join(", ");
          const why = (x: unknown) => String((x as Error)?.message ?? x).slice(0, 300);
          // `stopped` is what resume must restore: the put-back left them at zero, or the API answered one with a status that
          // doesn't prove it stayed up (a 5xx), so they are restored either way.
          throw Object.assign(new Error(`stopping the module services failed (${why(e)}); putting them back failed (${why(putBack)}), so ${stopped} may be stopped`), { stopped: changed });
        }
        throw e;
      }
    },
    startWorkloads: (changed, opts) => start(changed, { ...opts, ...(waitMs === undefined ? {} : { waitMs }) }),
  };
  async function stopAll(changed: Workload[]): Promise<Workload[]> {
    // A 4xx is the API's definite refusal (nothing changed). A 5xx (a gateway timeout: the scale-down may have applied before the
    // answer failed) or a lost answer (no status) is kept, so the put-back restores it at its original scale: a no-op when it
    // never changed either.
    const patchOrKeep = async (w: Workload, run: () => Promise<unknown>) => {
      try { await run(); } catch (e) {
        const status = (e as { status?: unknown })?.status;
        if (typeof status !== "number" || status >= 500) changed.push(w);
        throw e;
      }
      changed.push(w);
    };
    {
      const deps = await kube.request<{ items?: { metadata: { name: string; labels?: Record<string, string> }; spec?: { replicas?: number } }[] }>("GET", `/apis/apps/v1/namespaces/${namespace}/deployments${sel}`);
      if (deps.status !== 200) throw new Error(`listing the module services: ${deps.status}`);
      for (const d of deps.json.items ?? []) if ((d.spec?.replicas ?? 1) > 0) {
        const w: Workload = { kind: "deployment", name: d.metadata.name, replicas: d.spec?.replicas ?? 1, ...(d.metadata.labels?.["aidenhq.ai/module"] ? { module: d.metadata.labels["aidenhq.ai/module"] } : {}) };
        await patchOrKeep(w, () => patch("deployments", w.name, { spec: { replicas: 0 } }));
      }
      const crons = await kube.request<{ items?: { metadata: { name: string }; spec?: { suspend?: boolean } }[] }>("GET", `/apis/batch/v1/namespaces/${namespace}/cronjobs${sel}`);
      if (crons.status !== 200) throw new Error(`listing the module CronJobs: ${crons.status}`);
      for (const c of crons.json.items ?? []) if (!c.spec?.suspend) { const w: Workload = { kind: "cronjob", name: c.metadata.name }; await patchOrKeep(w, () => patch("cronjobs", w.name, { spec: { suspend: true } })); }
      return changed;
    }
  }
}
