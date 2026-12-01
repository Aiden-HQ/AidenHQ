// The standing session box: one container holding many sessions' leases (a job box is one container per job). A session ends by stopping its own process group (images/session/session-stop), never by restarting the shared box. Free of launcher globals so it is testable with a fake Docker.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { compatKey, tokenHash } from "./lib.ts";
import type { Box, Jobs, LeaseEnv } from "./lib.ts";

export type Docker = (args: string[], opts?: { timeoutMs?: number }) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

export const SESSION_STOP = "/opt/aidenhq/bin/session-stop";
export const STANDING_AGENT = "sessions";
/** How long a session must have written nothing before its box may move to a newer image. */
export const STALE_QUIET_MS = 30 * 60_000;
const fail = (status: number, msg: string) => Object.assign(new Error(msg), { status });

export const standingOut = (envDir: string) => path.join(envDir, "standing");
export const leaseEnvFile = (envDir: string, container: string, lease: string) => path.join(envDir, `${container}.${lease}.env`);

export function dropStandingFiles(envDir: string, container: string, leases: { lease: string }[]) {
  for (const l of leases) rmSync(leaseEnvFile(envDir, container, l.lease), { force: true });
  for (const l of leases) rmSync(path.join(standingOut(envDir), l.lease), { recursive: true, force: true });
}

export interface StandingDeps {
  jobs: Jobs;
  boxes: Map<string, Box>;
  docker: Docker;
  save: () => void;
  log: (...a: unknown[]) => void;
  envDir: string;
  newName: () => string;
  jobState: (name: string) => Promise<string>;
  retire: (name: string, why: string) => Promise<boolean>;
  destroy: (name: string, why: string) => Promise<boolean>;
  draining: () => boolean;
}

export interface LeaseRequest {
  agentId: string; job?: string; issueId: string; identifier: string; workspace: string; token: string; roles: string[];
  runArgs: (name: string) => string[];
  stateIn: string;
  env: (lease: LeaseEnv) => string;
}

export class Standing {
  #d: StandingDeps;
  #tail: Promise<unknown> = Promise.resolve();
  #stopping = new Map<string, Promise<boolean>>();
  constructor(deps: StandingDeps) { this.#d = deps; }

  /** One start at a time: two first sessions never start two boxes. */
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#tail.then(fn);
    this.#tail = p.then(() => {}, () => {});
    return p;
  }

  lease(req: LeaseRequest) { return this.#serial(() => this.#lease(req)); }

  async #lease(req: LeaseRequest) {
    const d = this.#d;
    if (d.draining()) throw fail(503, "the launcher is restarting; ask the next one");
    let box = d.jobs.standingBox();
    if (box?.retired) {
      await d.destroy(box.container, "retired standing box");
      box = d.jobs.standingBox();
      if (box) throw fail(409, `the standing box ${box.container} is still being removed`);
    }
    if (box) {
      const key = (() => { try { return compatKey(req.runArgs(box.container)); } catch { return undefined; } })();
      // A different image, limit or mount source is a different box (its sessions end; dispatch's retry resumes them). Replace only a box that is really gone/exited/dead: a transient state (restarting, paused, unanswered inspect) must never end every session.
      const state = await d.jobState(box.container);
      if (state === "created" || state === "restarting" || state === "paused" || state === "removing" || state === "unknown") throw fail(503, `the standing box ${box.container} is ${state}; ask again`);
      if (key === undefined || box.compat !== key || state !== "running") {
        for (const l of d.jobs.leases(box.container)) await this.stop(box.container, l.lease);
        if (!(await d.retire(box.container, "the standing box no longer fits"))) throw fail(409, `the standing box ${box.container} is still being removed`);
        box = undefined;
      }
    }
    if (!box) box = await this.#start(req);
    const container = box.container;
    const earlier = d.jobs.leaseOf(req.issueId);
    if (earlier && !(await this.stop(earlier.container, earlier.lease))) throw fail(409, `the task's earlier session ${earlier.lease} is still stopping; ask again`);
    // The launcher may have begun draining meanwhile: commit nothing the next one doesn't know.
    if (d.draining()) throw fail(503, "the launcher is restarting; ask the next one");
    const taken = new Set(d.jobs.leases(container).flatMap((l) => [l.lease, l.ports.serve]));
    let lease = "";
    do lease = `l-${randomBytes(4).toString("hex")}`; while (taken.has(lease));
    let n = 0;
    while (taken.has(20000 + 2 * n)) n++;
    const ports = { serve: 20000 + 2 * n, term: 20001 + 2 * n };
    const secrets = { serve: randomBytes(32).toString("base64url"), term: randomBytes(32).toString("base64url") };
    const outDir = path.join(standingOut(d.envDir), lease);
    mkdirSync(outDir, { mode: 0o700 });
    const envFile = leaseEnvFile(d.envDir, container, lease);
    writeFileSync(`${envFile}.tmp`, req.env({ workdir: `/sessions/${req.identifier}`, stateIn: req.stateIn, ports, secrets }), { mode: 0o600 });
    renameSync(`${envFile}.tmp`, envFile);
    d.jobs.addLease(container, { lease, agentId: req.agentId, ...(req.job ? { job: req.job } : {}), issueId: req.issueId, identifier: req.identifier, workspace: req.workspace, tokenHash: tokenHash(req.token), roles: req.roles, ports, secrets });
    d.save();
    const b = d.boxes.get(container);
    if (b) b.lastUsed = Date.now();
    d.log("session lease", lease, req.identifier, `ports ${ports.serve}/${ports.term}`);
    return { container, envFile, outDir, gen: 1, lease, boxOut: `/aidenhq-out/${lease}`, workdir: `/sessions/${req.identifier}`, stateIn: req.stateIn };
  }

  async #start(req: LeaseRequest) {
    const d = this.#d;
    const name = d.newName();
    d.boxes.set(name, { agentId: STANDING_AGENT, lastUsed: Date.now(), busy: 1 });
    d.jobs.addStanding({ container: name, agentId: STANDING_AGENT }); d.save();
    try {
      const args = req.runArgs(name);
      d.jobs.get(name)!.compat = compatKey(args); d.save();
      const r = await d.docker(args);
      if (r.exitCode !== 0) throw fail(500, `docker run failed: ${r.stderr.trim()}`);
      if (d.draining()) throw fail(503, "the launcher is restarting; ask the next one");
    } catch (e) {
      await d.destroy(name, "standing box failed to start");
      throw e;
    }
    d.boxes.get(name)!.busy = 0;
    d.log("standing box started", name);
    return d.jobs.get(name)!;
  }

  /** Ends a session: token revoked, processes stopped by process group (never a restart of the shared box), then lease and out folder go. A failing session-stop leaves the lease revoked for the reaper to retry. Idempotent; true when this call (or the one in flight) ended a lease. */
  stop(container: string, lease: string): Promise<boolean> {
    const key = `${container}/${lease}`;
    let p = this.#stopping.get(key);
    if (!p) {
      p = this.#stop(container, lease).finally(() => this.#stopping.delete(key));
      this.#stopping.set(key, p);
    }
    return p;
  }

  async #stop(container: string, lease: string) {
    const d = this.#d;
    if (!d.jobs.revokeLease(container, lease)) return false;
    d.save();
    const r = await d.docker(["exec", container, SESSION_STOP, lease], { timeoutMs: 30_000 });
    // A box Docker confirms missing, exited or dead holds no process (a paused one does).
    const gone = r.exitCode !== 0 && ["missing", "exited", "dead"].includes(await d.jobState(container));
    // A failed stop stays revoked and lapsed (leaseUntil 0): the reaper retries and its ports stay reserved.
    if (r.exitCode !== 0 && !gone) { d.log("session-stop failed; the lease stays to be retried", container, lease, r.stderr.trim() || `exit ${r.exitCode}`); return false; }
    d.jobs.releaseLease(container, lease);
    d.save();
    rmSync(leaseEnvFile(d.envDir, container, lease), { force: true });
    await rm(path.join(standingOut(d.envDir), lease), { recursive: true, force: true }).catch(() => {});
    d.log("session lease ended", lease);
    return true;
  }

  /**
   * A box on a superseded image moves to the current one once every session in it has been quiet (no turn running, nothing
   * written to its event log) for `quietMs`: each lease is stopped and dispatch's retry resumes the session on the next
   * lease, which starts a box on the current image. One busy session keeps the whole box, so no turn is ever cut off.
   */
  async refresh(currentImage: string, quietMs: number, now = Date.now()) {
    const d = this.#d, box = d.jobs.standingBox();
    if (!box || box.retired || d.draining()) return;
    const leases = d.jobs.leases(box.container);
    if (!leases.length || !leases.every((l) => this.#quiet(l.lease, quietMs, now))) return;
    const r = await d.docker(["inspect", "-f", "{{.Image}}", box.container], { timeoutMs: 15_000 });
    if (r.exitCode !== 0 || !currentImage || r.stdout.trim() === currentImage) return;
    d.log("standing box image is stale; ending its quiet sessions", box.container);
    for (const l of leases) await this.stop(box.container, l.lease);
  }

  /** The session's engine log (images/session, engine-opencode events): its last turn event says idle and nothing was written for `quietMs`. */
  #quiet(lease: string, quietMs: number, now: number) {
    const f = path.join(standingOut(this.#d.envDir), lease, "job/events.jsonl");
    try {
      if (now - statSync(f).mtimeMs < quietMs) return false;
      const lines = readFileSync(f, "utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"t":"turn"')) continue;
        return JSON.parse(lines[i]).busy === false;
      }
      return true;
    } catch { return false; }
  }

  reap(lapsed: { container: string; lease?: string }[]) {
    for (const l of lapsed) if (l.lease) void this.stop(l.container, l.lease);
  }
}

/** The claude box (lib.ts CLAUDE_BOX): up while the provider is `claude` or on demand for the model step's sign-in (POST /claude/start, kept up for ON_DEMAND_MS). Holds no pool slot or job record, so eviction, reaping and the startup sweep never touch it. Removal keeps its host login folder. */
export const ON_DEMAND_MS = 30 * 60_000;
export class ClaudeBox {
  #docker: Docker;
  #runArgs: () => Promise<string[]>;
  #log: (...a: unknown[]) => void;
  #name: string;
  #until = 0;
  #tail: Promise<unknown> = Promise.resolve();
  constructor(o: { docker: Docker; name: string; runArgs: () => Promise<string[]>; log: (...a: unknown[]) => void }) {
    this.#docker = o.docker; this.#runArgs = o.runArgs; this.#log = o.log; this.#name = o.name;
  }
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#tail.then(fn);
    this.#tail = p.then(() => {}, () => {});
    return p;
  }
  async #state() {
    const r = await this.#docker(["inspect", "-f", "{{.State.Status}}", this.#name], { timeoutMs: 15_000 });
    return r.exitCode === 0 ? r.stdout.trim() : /no such (object|container)/i.test(r.stderr) ? "missing" : "unknown";
  }
  async #imageIds() {
    const [cur, want] = await Promise.all([
      this.#docker(["inspect", "-f", "{{.Image}}", this.#name], { timeoutMs: 15_000 }),
      this.#runArgs().then(async (args) => {
        const image = args[args.length - 3];
        if (!image) return "";
        const r = await this.#docker(["image", "inspect", "-f", "{{.Id}}", image], { timeoutMs: 15_000 });
        return r.exitCode === 0 ? r.stdout.trim() : "";
      }),
    ]);
    return { cur: cur.exitCode === 0 ? cur.stdout.trim() : "", want };
  }
  ensure(now?: number) {
    if (now !== undefined) this.#until = now + ON_DEMAND_MS;
    return this.#serial(async () => {
      const state = await this.#state();
      if (state === "running") {
        // A release that rebuilds agent-base tags a new image: replace the box when its image isn't the one now named (the login folder is a host mount, so it survives).
        const { cur, want } = await this.#imageIds();
        if (!want || !cur || cur === want) return { box: this.#name, state };
        this.#log("claude box image changed; replacing it", this.#name);
        await this.#docker(["rm", "-f", this.#name], { timeoutMs: 30_000 });
        const r = await this.#docker(await this.#runArgs());
        if (r.exitCode !== 0) throw Object.assign(new Error(`docker run failed: ${r.stderr.trim()}`), { status: 500 });
        return { box: this.#name, state: "started" };
      }
      if (state === "unknown") throw Object.assign(new Error(`the claude box's state is unknown; ask again`), { status: 503 });
      if (state !== "missing") await this.#docker(["rm", "-f", this.#name], { timeoutMs: 30_000 });
      const r = await this.#docker(await this.#runArgs());
      if (r.exitCode !== 0) throw Object.assign(new Error(`docker run failed: ${r.stderr.trim()}`), { status: 500 });
      this.#log("claude box started", this.#name);
      return { box: this.#name, state: "started" };
    });
  }
  async tick(provider: string | undefined, now: number) {
    if (provider === "claude" || now < this.#until) return void (await this.ensure());
    await this.#serial(async () => {
      if ((await this.#state()) === "missing") return;
      const r = await this.#docker(["rm", "-f", this.#name], { timeoutMs: 30_000 });
      if (r.exitCode === 0) this.#log("claude box removed (the provider isn't claude)", this.#name);
    });
  }
}
