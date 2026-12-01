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

/** A module service started again on its pod template (its saved secret first reaches the runtime Secret: `sync`). */
export function kubeRestart({ kube, namespace, sync }: { kube: Kube; namespace: string; sync: () => Promise<unknown> }) {
  return async (services: string[], locked: () => void = () => {}) => {
    await sync();
    locked();
    for (const s of services) {
      const r = await kube.request("PATCH", `/apis/apps/v1/namespaces/${namespace}/deployments/${encodeURIComponent(s)}`, { spec: { template: { metadata: { annotations: { "aidenhq.ai/restarted-at": new Date().toISOString() } } } } }, "application/strategic-merge-patch+json");
      if (r.status >= 300 && r.status !== 404) throw new Error(`restarting ${s}: ${r.status}`);
    }
  };
}

/** /readyz: bootstrap finished and a generation was good (its Paperclip setup ran: hosted-apply marks it after). */
export const ready = (secretsDir: string, generations: () => Generation[]) => () => existsSync(join(secretsDir, "bootstrap_done")) && generations().some((g) => g.health === "good");
