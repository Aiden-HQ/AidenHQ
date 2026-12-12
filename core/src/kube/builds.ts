// Image builds on Kubernetes go to the platform's build broker (aidenhq-provisioner): the host shows its projected
// ServiceAccount token (audience aidenhq-builds), uploads the context as a gzip tar, submits it with the same Dockerfile, target
// and build-arg options a server's build takes, and reads the pushed image back (`<repo>/<tenant>/<service>@sha256:…`). A lost
// answer is simply asked again: a second identical build only costs its minutes. Two users: app images (the launcher's
// /app-builds, `kubeAppBuilds`) and the `build` kind's repo images (`kubeRepoBuilds`), each keeping a small record beside its
// context so a host restart picks a running build up again.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { securityRefresh } from "../../launcher/appbuild.ts";
import { BuildId, containerName, type AppBuildOptions, type AppBuildView } from "../../launcher/protocol.ts";
import type { AppBuilder, Box } from "../../launcher/runtime.ts";
import { dnsLabel } from "./names.ts";
import { boxImage } from "./pods.ts";
import { errText, log as kernelLog } from "../kinds/index.ts";

/** Where the chart projects the host's build token (audience aidenhq-builds); the kubelet rotates it, so it is read per call. */
const BUILD_TOKEN_FILE = "/var/run/secrets/aidenhq-builds/token";
const BROKER_DOWN_MS = 5 * 60_000;
const BUILD_MS = 35 * 60_000;
const IMAGE = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const DONE = ["SUCCESS", "FAILURE", "TIMEOUT", "INTERNAL_ERROR", "CANCELLED", "EXPIRED"];

const Upload = z.object({ object: z.string().min(1), url: z.url(), headers: z.record(z.string(), z.string()).default({}) });
const Submitted = z.object({ id: z.string().min(1) });
const State = z.object({ status: z.string(), detail: z.string().optional(), image: z.string().optional(), digest: z.string().optional() });
export type BuildState = z.infer<typeof State>;

/** Refused by the broker (a 4xx): the same on every try. */
export class BrokerRefused extends Error {}

export type Broker = {
  /** Uploads the folder as a gzip tar and submits its build; answers the broker's build id. */
  submit(folder: string, service: string, o: AppBuildOptions, at: number): Promise<string>;
  get(id: string): Promise<BuildState>;
};

export function broker(o: { url: string; token?: () => string; fetch?: typeof fetch; pollMs?: number }): Broker {
  const f = o.fetch ?? fetch;
  const token = o.token ?? (() => readFileSync(BUILD_TOKEN_FILE, "utf8").trim());
  const base = o.url.replace(/\/+$/, "");
  // A broker that is down or restarting (no answer, a 5xx) is waited out for five minutes; a 4xx is final.
  async function api(path: string, init: RequestInit = {}): Promise<unknown> {
    for (const since = Date.now(); ; await Bun.sleep(o.pollMs ?? 5000)) {
      try {
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${token()}`);
        const r = await f(`${base}${path}`, { ...init, signal: AbortSignal.timeout(60_000), headers });
        if (r.ok) return await r.json();
        const msg = `the build broker answered ${r.status}: ${(await r.text()).slice(0, 300)}`;
        if (r.status < 500) throw new BrokerRefused(msg);
        if (Date.now() - since > BROKER_DOWN_MS) throw new Error(msg);
      } catch (e) {
        if (e instanceof BrokerRefused || Date.now() - since > BROKER_DOWN_MS) throw e;
      }
    }
  }
  return {
    async submit(folder, service, opts, at) {
      const up = Upload.parse(await api("/v1/builds/uploads", { method: "POST" }));
      // Staged as a file and streamed: a context never sits in the host's memory.
      const tmp = mkdtempSync(join(tmpdir(), "ahq-ctx-")), tgz = join(tmp, "ctx.tgz");
      try {
        await tar(folder, tgz);
        const r = await f(up.url, { method: "PUT", signal: AbortSignal.timeout(15 * 60_000), headers: { ...up.headers, "content-length": String(statSync(tgz).size) }, body: Bun.file(tgz) });
        if (!r.ok) throw new Error(`the context upload answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      // The platform's SECURITY_REFRESH comes last, so an app's own args cannot pin it (as a server's build).
      const body = { object: up.object, service, ...(opts.dockerfile ? { dockerfile: opts.dockerfile } : {}), ...(opts.target ? { target: opts.target } : {}), args: { ...opts.args, SECURITY_REFRESH: securityRefresh(at) } };
      return Submitted.parse(await api("/v1/builds", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).id;
    },
    get: async (id) => State.parse(await api(`/v1/builds/${encodeURIComponent(id)}`)),
  };
}

function tar(folder: string, out: string): Promise<void> {
  return new Promise((done, no) => {
    const t = spawn("tar", ["-czf", out, "-C", folder, "."], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    t.stderr.on("data", (c: Buffer) => (err += c.toString()));
    t.on("error", no);
    t.on("close", (code) => (code === 0 ? done() : no(new Error(`tar exited ${code}: ${err.slice(-200)}`))));
  });
}

/** A finished build's image, or why there is none. */
function outcome(s: BuildState): { image: string } | { log: string; deterministic: boolean } {
  if (s.status === "SUCCESS") return s.image && IMAGE.test(s.image) && (!s.digest || s.image.endsWith(`@${s.digest}`)) ? { image: s.image } : { log: `the build pushed no pinned image (${s.image ?? "none"})`, deterministic: false };
  // FAILURE is a step of the commit's own build; a timeout, an internal error, a cancel or an expiry may pass on another try.
  return { log: `the build ended ${s.status.toLowerCase()}: ${s.detail ?? ""}`, deterministic: s.status === "FAILURE" };
}

/** Polls a submitted build to its end (or the deadline). */
async function finish(b: Broker, id: string, pollMs: number): Promise<BuildState> {
  for (const end = Date.now() + BUILD_MS; ; await Bun.sleep(pollMs)) {
    const s = await b.get(id);
    if (DONE.includes(s.status)) return s;
    if (Date.now() > end) return { status: "TIMEOUT", detail: `build ${id} did not end in time` };
  }
}

const Record_ = z.object({ build: z.string().optional(), image: z.string().optional(), failed: z.object({ log: z.string(), deterministic: z.boolean() }).optional() });
type Rec = z.infer<typeof Record_>;
const readRec = (file: string): Rec | undefined => {
  try {
    return Record_.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
};

/** The launcher's /app-builds on Kubernetes: the context it unpacked goes to the broker; `ready` names the pushed image. */
export function kubeAppBuilds(o: { state: string; broker: Broker; held?: () => Promise<boolean>; now?: () => number; pollMs?: number; log?: (m: string, e?: unknown) => void }): AppBuilder & { settled(): Promise<unknown> } {
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m: string, e?: unknown) => kernelLog("error", "kube", m, e ?? ""));
  const root = join(o.state, "app-builds");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const running = new Map<string, { since: number; done: Promise<void> }>();
  const dir = (id: string) => join(root, BuildId.parse(id));
  const recFile = (id: string) => join(dir(id), "broker.json");
  const write = (id: string, r: Rec) => writeFileSync(recFile(id), JSON.stringify(r));

  // Submits (unless a build id is recorded) and waits for the end; its outcome is the record.
  function track(app: string, id: string, opts: AppBuildOptions | null) {
    const since = now();
    const done = (async () => {
      let build = readRec(recFile(id))?.build;
      if (!build) {
        if (!opts || !existsSync(join(dir(id), "ctx"))) throw new Error("the build's context is gone: build it again");
        try {
          build = await o.broker.submit(join(dir(id), "ctx"), dnsLabel(app), opts, now());
        } finally {
          rmSync(join(dir(id), "ctx"), { recursive: true, force: true });
        }
        write(id, { build });
      }
      const r = outcome(await finish(o.broker, build, o.pollMs ?? 5000));
      write(id, "image" in r ? { build, image: r.image } : { build, failed: r });
    })()
      .catch((e: unknown) => {
        log(`launcher: app build ${id} failed to run`, e);
        write(id, { failed: { log: `the build could not run: ${errText(e)}`, deterministic: e instanceof BrokerRefused } });
      })
      .finally(() => running.delete(id));
    running.set(id, { since, done });
    return { state: "building" as const, since };
  }

  return {
    dir,
    context: (id) => join(dir(id), "ctx"),
    held: o.held,
    async status(app, id): Promise<AppBuildView> {
      const r = running.get(id);
      if (r) return { state: "building", since: r.since };
      const rec = readRec(recFile(id));
      if (rec?.image) return { state: "ready", image: rec.image };
      if (rec?.failed) return { state: "failed", log: rec.failed.log, deterministic: rec.failed.deterministic };
      // Submitted before this host restarted: its end is read again.
      if (rec?.build) return track(app, id, null);
      return { state: "missing" };
    },
    start(app, id, opts) {
      rmSync(recFile(id), { force: true });
      return track(app, id, opts);
    },
    // The images live in the platform's registry, which the platform keeps.
    prune: async () => [],
    settled: () => Promise.all([...running.values()].map((r) => r.done)),
  };
}

/** The `build` kind (a repo image on the computer image) through the broker. Each run's record is its box. */
export function kubeRepoBuilds(o: { state: string; broker: Broker; registry: string; now?: () => number; pollMs?: number }) {
  const now = o.now ?? Date.now;
  const root = join(o.state, "broker-builds");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const Rec = z.object({ name: z.string(), id: z.string(), gen: z.number(), tag: z.string(), base: z.string().optional(), build: z.string().optional(), image: z.string().optional(), exitCode: z.number().nullable().optional(), log: z.string().default(""), startedAt: z.string(), finishedAt: z.string().optional(), context: z.string() });
  type R = z.infer<typeof Rec>;
  const file = (name: string) => join(root, `${dnsLabel(name)}.json`);
  const read = (name: string): R | undefined => {
    try {
      return Rec.parse(JSON.parse(readFileSync(file(name), "utf8")));
    } catch {
      return undefined;
    }
  };
  const save = (r: R) => writeFileSync(file(r.name), JSON.stringify(r));
  const tracking = new Set<string>();

  function track(r: R) {
    if (tracking.has(r.name)) return;
    tracking.add(r.name);
    void (async () => {
      let build = r.build;
      if (!build) {
        // The kernel's Dockerfile starts `FROM base` (a server gives it the computer image as a named context): here the base is
        // named outright, as the registry holds it.
        const ctx = mkdtempSync(join(tmpdir(), "ahq-bld-"));
        try {
          cpSync(r.context, ctx, { recursive: true });
          const df = join(ctx, "Dockerfile");
          if (r.base) writeFileSync(df, readFileSync(df, "utf8").replace(/^FROM base\b/m, `FROM ${boxImage(r.base, o.registry)}`));
          build = await o.broker.submit(ctx, `repo-${dnsLabel(r.tag.split("/").pop()?.split(":")[0] ?? "image").slice(0, 40)}`, { args: {} }, now());
        } finally {
          rmSync(ctx, { recursive: true, force: true });
        }
        // A run removed meanwhile stays removed.
        const live = read(r.name);
        if (!live) return;
        save({ ...live, build });
      }
      const out = outcome(await finish(o.broker, build, o.pollMs ?? 5000));
      const cur = read(r.name);
      if (cur) save({ ...cur, build, exitCode: "image" in out ? 0 : 1, ...("image" in out ? { image: out.image } : { log: out.log }), finishedAt: new Date(now()).toISOString() });
    })()
      // A build that never ran (the broker unreachable or refusing) is no verdict on the repo's setup: its run is gone, so the
      // reconciler starts it again rather than marking the cache key failed.
      .catch((e: unknown) => {
        kernelLog("error", "host", `repo build ${r.name} could not run:`, errText(e));
        rmSync(file(r.name), { force: true });
      })
      .finally(() => tracking.delete(r.name));
  }

  const boxOf = (r: R): Box => ({
    name: r.name, cid: `build-${r.name}`, id: r.id, gen: r.gen, kind: "build", deadline: null,
    // The tag is the pushed image once the build succeeded (the run's result names it).
    tag: r.image ?? null, config: null, image: null, service: null,
    state: r.exitCode === undefined ? "running" : "exited", exitCode: r.exitCode ?? null, oom: false, restarts: 0, startedAt: r.startedAt, finishedAt: r.finishedAt ?? null,
  });

  return {
    async start(id: string, gen: number, x: { context: string; tag: string; base?: string }) {
      const r: R = { name: containerName(id, gen), id, gen, tag: x.tag, ...(x.base ? { base: x.base } : {}), log: "", startedAt: new Date(now()).toISOString(), context: x.context };
      save(r);
      track(r);
    },
    /** Every build as a box; a build a restarted host left running is picked up again. */
    boxes(sandbox?: string): Box[] {
      const list = readdirSync(root).filter((f) => f.endsWith(".json")).flatMap((f) => {
        try {
          return [Rec.parse(JSON.parse(readFileSync(join(root, f), "utf8")))];
        } catch {
          return [];
        }
      });
      for (const r of list) if (r.exitCode === undefined) track(r);
      return list.filter((r) => !sandbox || r.id === sandbox).map(boxOf);
    },
    has: (name: string) => existsSync(file(name)),
    log: (name: string) => read(name)?.log ?? "",
    remove: (name: string) => rmSync(file(name), { force: true }),
  };
}
