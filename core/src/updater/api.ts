// The updater's socket (plan p7 Task 5): HTTP over a Unix socket in a `root:10001` 0750 directory that only the kernel container mounts.
// Seven verbs and nothing else: no shell, no file reads. The kernel asks for verified releases and exposure modes, and for a restart of
// a service this host can restart by its compose name; it never names a path, an image or a command. An update starts only with the
// kernel's review of exactly the manifest the updater verified.
import { chmodSync, chownSync } from "node:fs";
import { z } from "zod";
import type { CoreManifest, UpdaterState } from "./decide.ts";
import { chainOf, compareCore, isDev, lastRun, night, runningOf, settled } from "./decide.ts";
import { ModuleServiceSpec } from "../kinds/index.ts";
import { RateLimited, Refused, SelfUpdateRequired } from "./manifest.ts";
import type { PendingSelfUpdate, PendingSelfUpdateStore } from "./pending.ts";
import { Restart, SelfUpdated } from "./run.ts";
import { Busy, type Alert, type ChainStore, type StateStore } from "./state.ts";
import { errText } from "../kinds/index.ts";
import type { TelemetryHost } from "../kinds/telemetry.ts";

export type Available = { release: string; kernel: string; manifest_sha256: string; upgrade: "auto" | "manual"; notes: string[]; /** The verified manifest itself, for the update review (an image or a foreign service can change with no kernel diff). */ manifest: Record<string, unknown> };
/** What the owner's settings ask of the host (`HostConfig` in core/src/settings, as the kernel pushes it). */
export const Config = z.strictObject({
  revision: z.string(),
  auto_update: z.unknown(),
  timezone: z.unknown(),
  exposure: z.unknown(),
  // Sent by the previous release's kernel (the retired tunnel's domain and app hostnames): accepted and ignored, so a push from a kernel the updater is ahead of is not refused.
  domain: z.unknown().optional(),
  app_hosts: z.unknown().optional(),
  telemetry: z.boolean().optional(),
  // The owner's latest telemetry change (an opaque token): sent with `telemetry`, so an off and on again between two pushes is still a boundary.
  telemetry_cut: z.string().max(100).optional(),
  app_front: z.unknown().optional(),
  deadman_url: z.unknown().optional(),
  foreign_enabled: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,40}$/)),
  foreign_env: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  module_door: z.boolean().optional(),
  // The local and third-party modules' own containers, each the kernel's closed `ModuleServiceSpec`: no mount, socket, secret or network
  // is named, the updater derives them and checks the spec again.
  module_services: z.array(ModuleServiceSpec).optional(),
  // Enabled modules the kernel has not loaded: what the updater runs of them stays (see HostConfig.foreign_hold).
  foreign_hold: z.array(z.string()).optional(),
});
export type Config = z.infer<typeof Config>;
export type ConfigResult = { revision: string; state: "applied" | "failed"; detail?: string };

const UpdateBody = z.strictObject({
  release: z.string().optional(),
  force: z.boolean().optional(),
  /** The kernel's night filing (`true`) or the owner's Update now (`false`). */
  nightly: z.boolean(),
  /** The owner's Update now, which goes on to the newest release (a Retry names only its release): sent to an updater listing `chain`. */
  chain: z.boolean().optional(),
  review: z.strictObject({ manifest_sha256: z.string().regex(/^[0-9a-f]{64}$/), verdict: z.literal("approved") }),
});
const AckBody = z.strictObject({ ids: z.array(z.string()).max(200) });
// The Fleet Steward's restart: one service this host can restart by its compose name, as GET /services lists it.
/** A restart cut off by its deadline: the service may have been recreated, so the answer is "unknown", never "refused". */
export class RestartUnknown extends Error {}
const RestartBody = z.strictObject({ service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/) });

/** What the verbs need from the machine; the service wires the real ones and the tests fake them. */
export type ApiDeps = {
  store: StateStore;
  /** The named release verified for an update, or the stable channel's pick; throws Refused with the reason. On the kernel's
   *  `/update` the verified manifest is the one `review.manifest_sha256` names; a newer-format release throws SelfUpdateRequired
   *  so the route runs its checks before `selfUpdate` changes the host. */
  verify(release: string | undefined, review?: { manifest_sha256: string }): Promise<{ manifest: CoreManifest; sha256: string }>;
  /** Replaces the updater binary for a verified newer-format release and restarts the service into it; never returns. */
  selfUpdate(release: string, sha256: string): Promise<never>;
  /** The durable record that carries this approved request across the restart `selfUpdate` causes; absent on a platform-managed host. */
  pendingSelfUpdate?: PendingSelfUpdateStore;
  /** The update chain the night or Update now opened (`chain.json`); absent on a platform-managed host, which files none. */
  chain?: ChainStore;
  /** Takes the updater's file lock for a run (null while an update or another updater command holds it); the run frees it when it settles. */
  lock(): Promise<(() => void) | null>;
  /** Runs the upgrade; the caller holds the lock. Resolves when the run settles. */
  upgrade(m: CoreManifest, o: { sha256: string; force: boolean; nightly: boolean }): Promise<UpdaterState>;
  /** Looks for a newer verified release and remembers it for `status`. */
  check(): Promise<Available | null>;
  available(): Available | null;
  /** Applies the owner's host settings; a failed exposure leaves the old mode and says why. */
  config(c: Config): Promise<ConfigResult>;
  disk(): Promise<{ free: number; reserve: number; total?: number }>;
  /** Where the used disk goes, as the health loop last measured it on a crowded disk (null while it is not, or when it could not be read). */
  usedBy?(): string | null;
  /** The services this host can restart in the compose file (every service but the kernel and launcher), by compose name. */
  moduleServices(): Promise<string[]>;
  /** Recreates one compose service (`up -d --force-recreate --no-deps`); the caller holds the lock. */
  restart(service: string): Promise<void>;
  /** The owner's auto-update and timezone as last pushed (config.json), which `/status.night` judges the night by. */
  settings(): Promise<{ auto_update: boolean; timezone: string }>;
  /** An update night this host slept through (night.ts) and what runs now; absent on a platform-managed host. */
  night?: { missed(): boolean; had(): void; busy(): Promise<number | undefined> };
  /** The clock the night reads; the real one unless a test passes its own. */
  now?(): Date;
  /** Where the last settings push and its result outlive this process (the hosted host keeps it in its ConfigMap); absent: memory only. */
  lastConfig?: { read(): Promise<ConfigResult | null>; write(r: ConfigResult): Promise<void> };
  /** Product telemetry on this host (a server's updater; absent on the hosted platform): `/status` lists the capability with it. */
  telemetry?: {
    /** The install id, the opt-out and the host facts the kernel sends with; null until telemetry.json exists. */
    host(): z.infer<typeof TelemetryHost> | null;
    /** The owner's setting from a push, recorded before the push is applied (an apply that fails would never store it). */
    consent(on: boolean, cut?: string): Promise<void>;
  };
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refuse = (status: number, error: string, extra: Record<string, unknown> = {}) => json({ error, ...extra }, status);

export function createApi(d: ApiDeps) {
  // The one run this process has going (a second POST /update while it runs is `busy`, before the file lock is even asked).
  let running: Promise<unknown> | undefined;
  // A request refused before it recorded an attempt (a hard failure waiting for its repair, an unfinished run): state.json still
  // describes the attempt before it, so the refusal is said here until the next request.
  let refused: string | null = null;
  // The last push of the owner's host settings and what became of it, so a kernel that lost the reply can read it.
  let lastConfig: ConfigResult | null = null;
  const clock = d.now ?? (() => new Date());
  const chain = async (s: UpdaterState | null) => chainOf((await d.chain?.read()) ?? null, s, clock());

  // Work is asked for only while a missed night waits to be made up for; a kernel that can't say is never idle.
  const missed = async () => (d.night?.missed() ? ((await d.night.busy().catch(() => undefined)) === 0 ? "idle" : "busy") : null);

  async function retry(s: UpdaterState | null) {
    // A dev build is not on the release line: nothing is offered or re-filed while it runs.
    if (s && isDev(runningOf(s)?.release ?? "")) return null;
    const all = await d.store.retries();
    const newest = Object.entries(all).filter(([r]) => !isDev(r)).sort(([a], [b]) => compareCore(b, a))[0];
    if (!newest) return null;
    const [release, r] = newest;
    if (s && compareCore(release, runningOf(s)?.release ?? "core-0") <= 0) return null;
    return { release, attempts: r.attempts, after: r.after };
  }

  // `incidents`: the kernel reads incident entries (a cause, or a recovery). A kernel from before them, polling an updater that
  // replaced itself mid-update, is never shown an entry it cannot parse: those wait for the kernel that asks.
  async function status(incidents = false) {
    const s = await d.store.read();
    const now = s ? runningOf(s) : null;
    const alerts: Alert[] = (await d.store.alerts()).filter((a) => !a.acked && (incidents || (!a.cause && a.kind !== "resolved")));
    const available = now && isDev(now.release) ? null : d.available();
    const failed = s && s.phase.startsWith("failed") ? s.to.release : null;
    const due = await retry(s);
    const cfg = await d.settings();
    return {
      running: now?.release ?? null,
      running_kernel: now?.kernel ?? null,
      // When the run that left this state began (the install of the running release, or the update now in flight), and why it failed.
      started: s?.attempt ?? null,
      why: s?.why ?? null,
      good: s && (s.phase === "good" || s.phase === "failed_forward") ? s.to.release : (s?.from?.release ?? null),
      previous: s?.from?.release ?? null,
      available,
      config: lastConfig ?? (await d.lastConfig?.read()) ?? null,
      phase: s ? (settled(s) ? s.phase : `${s.phase}`) : "none",
      settled: s ? settled(s) : false,
      // The release whose last run failed here, and the pre-stop retry record (its count and due time) the night re-files it by.
      failed,
      retry: due,
      // Whether the updater files the waiting release now (the kernel reviews it first), and why not; `owner`: as Update now.
      night: night({ auto: cfg.auto_update, timezone: cfg.timezone, now: clock(), available: available?.release ?? null, failed, retry: due, chain: await chain(s), missed: available && cfg.auto_update ? await missed() : null }),
      // How long each phase of the last run took and what a person saw of it (from state.json, so a restart mid-run loses nothing),
      // and what ended it.
      last_run: { ...lastRun(s), ...(refused ? { error: refused } : s?.phase.startsWith("failed") && s.why ? { error: s.why } : {}) },
      disk: { ...(await d.disk()), used_by: d.usedBy?.() ?? null },
      alerts,
      // What this updater takes in a settings push beyond the base shape: the kernel sends `telemetry` only to one that lists it.
      // `chain`: the kernel says which Update now opens a chain.
      capabilities: [...(d.telemetry ? ["telemetry"] : []), ...(d.chain ? ["chain"] : [])],
      telemetry: d.telemetry?.host() ?? null,
    };
  }

  /** Whether the night files `release` now, and why not (the judgement `/status.night` and a run make). */
  async function nightDue(release: string) {
    const cur = await d.store.read();
    const cfg = await d.settings();
    const rec = (await d.store.retries())[release];
    return night({ auto: cfg.auto_update, timezone: cfg.timezone, now: clock(), available: release, failed: cur?.phase.startsWith("failed") ? cur.to.release : null, retry: rec ? { release, ...rec } : null, chain: await chain(cur), missed: await missed() });
  }

  async function update(req: Request): Promise<Response> {
    const body = UpdateBody.safeParse(await req.json().catch(() => null));
    if (!body.success) return refuse(400, "bad_request", { why: body.error.issues[0]?.message ?? "unknown shape" });
    if (running) return refuse(409, "busy", { why: "an update is running" });
    // A forced request re-runs only the running release: check before verification, which may replace the updater for a newer
    // manifest format.
    if (body.data.force === true && body.data.release) {
      const cur = await d.store.read();
      if (!cur || runningOf(cur)?.release !== body.data.release) return refuse(409, "refused", { why: "force re-runs only the running release" });
    }
    // `withSettled`: an unfinished run is busy before anything is verified or replaced, and the run keeps the lock until it settles.
    const release = await d.lock();
    if (!release) return refuse(409, "busy", { why: "an update or another updater command is running" });
    /** A refusal while the lock is held frees it; the started run keeps it until it settles. */
    const stop = (res: Response): Response => (release(), res);
    try {
      let target: { manifest: CoreManifest; sha256: string } | undefined;
      let self: SelfUpdateRequired | undefined;
      try {
        target = await d.verify(body.data.release, body.data.review);
      } catch (e) {
        if (e instanceof Refused) return stop(refuse(409, "refused", { why: e.message }));
        if (e instanceof SelfUpdateRequired) self = e;
        else throw e;
      }
      // A newer-format manifest names only what a self-update needs; the rest of the request judges that release by name and digest.
      const name = self?.release ?? target?.manifest.release;
      const verified = self?.sha256 ?? target?.sha256;
      if (!name || !verified) return stop(refuse(500, "internal"));
      // The review must name the manifest the updater verified: a review of one release never starts another.
      if (body.data.review.manifest_sha256 !== verified) return stop(refuse(409, "review_mismatch", { why: `the review names ${body.data.review.manifest_sha256.slice(0, 12)}, the verified ${name} is ${verified.slice(0, 12)}` }));
      if (body.data.force === true) {
        const cur = await d.store.read();
        if (!cur || runningOf(cur)?.release !== name) return stop(refuse(409, "refused", { why: "force re-runs only the running release" }));
      }
      // The night's filing is judged again under the lock for the release verified: a failure since the kernel read /status (the
      // owner's own try) may have put it in backoff. Update now (`false`) always starts.
      if (body.data.nightly) {
        const n = await nightDue(name);
        if (!n.due) return stop(refuse(409, "not_due", { why: n.why }));
      }
      // The chain this request opens or goes on with: Update now's, the night's (an older kernel's hop of an open chain keeps its
      // kind), or none for a Retry or a forced run. Recorded before a self-update, so the restarted updater carries it on.
      const by = body.data.force === true ? null : body.data.chain === true ? "owner" : body.data.nightly ? ((await chain(await d.store.read())) ?? "night") : null;
      if (body.data.nightly) d.night?.had();
      await d.chain?.write(by ? { by, release: name, manifest_sha256: verified } : null);
      // A newer-format manifest is read only by its own updater: record the approved run, replace it once every request-level check
      // passed, then restart. The new updater carries the record on; a replacement that fails leaves nothing to resume.
      if (self) {
        const pending: PendingSelfUpdate = { release: name, manifest_sha256: verified, force: body.data.force === true, nightly: body.data.nightly };
        await d.pendingSelfUpdate?.write(pending);
        try {
          await d.selfUpdate(self.release, self.updater);
        } catch (e) {
          if (!(e instanceof SelfUpdated) && !(e instanceof Restart)) await d.pendingSelfUpdate?.clear();
          throw e;
        }
      }
      if (!target) return stop(refuse(500, "internal"));
      refused = null;
      const run = d
        .upgrade(target.manifest, { sha256: target.sha256, force: body.data.force === true, nightly: body.data.nightly })
        // The outcome is state.json's; a run that stopped short (a database not up yet) is resumed from it.
        .catch((e: unknown) => {
          if (e instanceof Refused || e instanceof Busy) refused = errText(e);
          console.error("updater: the update stopped:", errText(e));
        })
        .finally(() => {
          release();
          running = undefined;
        });
      running = run;
      return json({ started: target.manifest.release }, 202);
    } catch (e) {
      // A replacement (`SelfUpdated`) or any other throw still frees the lock before it propagates.
      release();
      throw e;
    }
  }

  async function config(req: Request): Promise<Response> {
    const body = Config.safeParse(await req.json().catch(() => null));
    if (!body.success) return refuse(400, "bad_request", { why: body.error.issues[0]?.message ?? "unknown shape" });
    // Consent first, outside the lock: a busy lock or a failed apply never leaves telemetry on after the owner turned it off.
    if (body.data.telemetry !== undefined) await d.telemetry?.consent(body.data.telemetry, body.data.telemetry_cut);
    // The same lock as an upgrade: a settings push never rewrites compose or Caddy while one is being rendered or started. The
    // kernel keeps the revision pending on a busy answer and pushes again.
    const release = await d.lock();
    if (!release) return refuse(409, "busy", { why: "an update or another updater command is running" });
    try {
      lastConfig = await d.config(body.data);
      await d.lastConfig?.write(lastConfig);
      // Automatic updates turned off end the night's chain: turned on again, the next release waits for its night.
      if (!(await d.settings()).auto_update && (await d.chain?.read())?.by === "night") await d.chain?.write(null);
    } finally {
      release();
    }
    return json(lastConfig);
  }

  // Under the updater's lock, like a settings push: never while an update renders or starts the services. Only a service this host can
  // restart, checked here against the compose file again, whatever the kernel checked.
  async function restart(req: Request): Promise<Response> {
    const body = RestartBody.safeParse(await req.json().catch(() => null));
    if (!body.success) return refuse(400, "bad_request", { why: body.error.issues[0]?.message ?? "unknown shape" });
    const release = await d.lock();
    if (!release) return refuse(409, "busy", { why: "an update or another updater command is running" });
    try {
      const services = await d.moduleServices();
      if (!services.includes(body.data.service)) return refuse(409, "refused", { why: `no service ${body.data.service} (a service this host can restart${services.length ? `: ${services.slice(0, 20).join(", ")}` : ""})` });
      await d.restart(body.data.service);
    } catch (e) {
      if (e instanceof Refused) return refuse(409, "refused", { why: e.message });
      if (e instanceof RestartUnknown) return refuse(409, "unknown", { why: e.message });
      throw e;
    } finally {
      release();
    }
    return json({ restarted: body.data.service });
  }

  return {
    /** Awaits the run a POST /update started (tests). */
    idle: async () => void (await running),
    async fetch(req: Request): Promise<Response> {
      const { pathname, searchParams } = new URL(req.url);
      const incidents = searchParams.get("incidents") === "1";
      try {
        if (req.method === "GET" && pathname === "/status") return json(await status(incidents));
        if (req.method === "POST" && pathname === "/check") {
          // Nothing waiting after a settled run: the chain reached the newest, and a release promoted later waits for its own night
          // or Update now. A check while a hop still runs reads that hop as running, so it ends nothing.
          if (!(await d.check())) {
            const cur = await d.store.read();
            if (!cur || settled(cur)) await d.chain?.write(null);
          }
          return json(await status(incidents));
        }
        if (req.method === "POST" && pathname === "/update") return await update(req);
        if (req.method === "PUT" && pathname === "/config") return await config(req);
        if (req.method === "GET" && pathname === "/services") return json({ services: await d.moduleServices() });
        if (req.method === "POST" && pathname === "/restart") return await restart(req);
        if (req.method === "POST" && pathname === "/alerts/ack") {
          const body = AckBody.safeParse(await req.json().catch(() => null));
          if (!body.success) return refuse(400, "bad_request", { why: body.error.issues[0]?.message ?? "unknown shape" });
          await d.store.ack(body.data.ids);
          return json({ ok: true });
        }
        return refuse(404, "not_found");
      } catch (e) {
        // The updater replaced its binary for this request: the service must restart into it, never answer 500.
        if (e instanceof SelfUpdated || e instanceof Restart) throw e;
        if (e instanceof Busy) return refuse(409, "busy", { why: e.message });
        if (e instanceof RateLimited) return refuse(429, "rate_limited", { why: e.message, retry_at: e.resetAt });
        console.error(`updater api: ${req.method} ${pathname} failed`, e);
        return refuse(500, "internal");
      }
    },
  };
}

/** Serves `fetch` on a Unix socket, group-writable only (the directory is `root:10001` 0750, so nothing else reaches it). A root
 * updater creates the socket as root:root, so `gid` (the kernel's group) is set explicitly. The idle timeout is Bun's maximum: a
 * route check waits up to 180 s inside one request. */
export function serveSocket(path: string, fetch: (req: Request) => Promise<Response>, o: { gid?: number } = {}): { stop(): void } {
  // development: false, so Bun registers no diagnostic route of its own ahead of these seven verbs; no idle cut on a request that
  // waits out a certificate.
  const server = Bun.serve({
    unix: path,
    development: false,
    fetch(req, srv) {
      srv.timeout(req, 0);
      return fetch(req);
    },
  });
  if (o.gid !== undefined) chownSync(path, process.getuid?.() ?? 0, o.gid);
  chmodSync(path, 0o660);
  return { stop: () => void server.stop(true) };
}
