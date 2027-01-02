// The kernel's side of the updater socket (plan p7 Task 5): the client the settings' host apply pushes through, and the loop that
// finds updates, has the installed reviewer read each one and asks the updater to run only an approved one. The updater never calls
// the kernel; the kernel never runs a host command.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { HostResult, type HostConfig, type UpdaterClient } from "../settings/index.ts";
import type { DeployPort } from "../loop/index.ts";
import type { FleetHost } from "../runtime/index.ts";
import type { NextReleaseCheck } from "./module-compat.ts";
import { reviewUpdate, type OwnerNotice, type RefusedUpdate, type Refusals, type UpdateReviewer } from "./review.ts";
import { compareCore, log } from "../kinds/index.ts";
import { ReviewRefusal, TelemetryHost, type UpdateBlock, wireRelease } from "../kinds/telemetry.ts";

const Available = z.object({ release: z.string(), kernel: z.string(), manifest_sha256: z.string(), upgrade: z.enum(["auto", "manual"]), notes: z.array(z.string()), manifest: z.record(z.string(), z.unknown()) });
// With `cause` and `episode` an entry is the fleet's incident (raised, or `resolved` on the recovery the updater saw); without, the owner's notice.
const Alert = z.object({ id: z.string(), text: z.string(), at: z.string(), kind: z.enum(["alert", "info", "resolved"]).default("alert"), cause: z.string().optional(), episode: z.string().optional(), severity: z.literal("critical").optional() });
const UpdaterStatus = z.object({
  running: z.string().nullable(),
  running_kernel: z.string().nullable(),
  // An updater from before these fields answers without them: unknown.
  started: z.string().nullable().default(null),
  settled: z.boolean().default(false),
  why: z.string().nullable().default(null),
  good: z.string().nullable(),
  previous: z.string().nullable(),
  available: Available.nullable(),
  config: HostResult.nullable(),
  phase: z.string(),
  // The release whose last run failed here, and the pre-stop retry the night re-files it by: absent from an older updater's answer.
  failed: z.string().nullable().default(null),
  retry: z.object({ release: z.string(), attempts: z.number(), after: z.string() }).nullable().default(null),
  // Whether the updater files the waiting release now, and why not (it judges the window, auto-update, the retry record and the
  // chain the last hop left open); `owner`: the next hop of the owner's Update now. Absent from an updater older than the kernel
  // (a dev build keeps the installed one): the night files nothing.
  night: z.object({ due: z.boolean(), why: z.string(), window: z.object({ from: z.number(), to: z.number() }), timezone: z.string(), owner: z.boolean().default(false), retry_requires_owner: z.boolean().optional(), off: z.boolean().optional() }).nullable().default(null),
  last_run: z.object({ phases: z.record(z.string(), z.number()), error: z.string().optional() }),
  disk: z.object({ free: z.number(), reserve: z.number(), used_by: z.string().nullable().default(null) }),
  alerts: z.array(Alert),
  // What this updater supports beyond the base contract; absent from an older one.
  capabilities: z.array(z.string()).default([]),
  // Product telemetry's install id, the server's opt-out and host facts (lifecycle/telemetry.ts); a shape this kernel can't read is
  // none, never a status that fails to parse.
  telemetry: TelemetryHost.nullable().catch(null).default(null),
});
type UpdaterStatus = z.infer<typeof UpdaterStatus>;

export type FullClient = UpdaterClient & {
  state(): Promise<UpdaterStatus>;
  check(): Promise<UpdaterStatus>;
  update(o: { release?: string; force?: boolean; nightly: boolean; chain?: boolean; review: { manifest_sha256: string; verdict: "approved" } }): Promise<{ started: string } | { refused: string }>;
  ack(ids: string[]): Promise<void>;
  /** The instance pause a platform's operator asks for: the host's `operator` hold (its private API), which stops the kernel once it answered. */
  hold(reason: string): Promise<{ revision: number } | { refused: string }>;
  /** Clears the `operator` hold; the host restarts what the pause stopped. */
  resume(): Promise<{ resumed: true } | { refused: string }>;
  /** The host's own `offboarded` mark (kept outside the database an upgrade might restore): no reopen or restart after it. */
  offboard(): Promise<{ ok: true } | { refused: string }>;
} & FleetHost;

/** The live deploy for the agents' fleet read (`fleet_status`'s `deploy`), from the updater's own status: healthy only once an
 * update settled `good` (its route checked); while one runs or after one failed, `phase` and `last_error` say which. */
export function deployPort(client: Pick<FullClient, "state">): DeployPort {
  return async () => {
    const s = await client.state();
    const waiting = s.available && s.available.release !== s.running ? { release: s.available.release, product: s.available.kernel } : null;
    return { release: s.running, product: s.running_kernel, healthy: s.phase === "good" && s.settled, phase: s.phase, since: s.started, previous: s.previous, update_waiting: waiting, last_error: s.why ?? s.last_run.error ?? null, disk_used_by: s.disk.used_by };
  };
}

/** The updater could not check for updates because GitHub's rate limit is spent: not a failure of the update line, retried at `retryAt` (epoch ms). */
export class CheckDeferred extends Error {
  retryAt: number;
  constructor(message: string, retryAt: number) {
    super(message);
    this.retryAt = retryAt;
  }
}

const deferred = (body: unknown): never => {
  const b = z.object({ why: z.string(), retry_at: z.number() }).safeParse(body);
  throw new CheckDeferred(b.success ? b.data.why : "GitHub's rate limit is used up", b.success ? b.data.retry_at : Date.now() + 600_000);
};

// A refusal's own words, or `missing` for an updater that has no such route (404).
const refusal = (r: { status: number; body: unknown }, missing: string) => {
  if (r.status === 404) return missing;
  const why = z.object({ why: z.string().optional(), error: z.string() }).safeParse(r.body);
  return why.success ? (why.data.why ?? why.data.error) : `status ${r.status}`;
};

/** The client over the socket; `fetcher` is Bun's `fetch` with the socket path (tests pass a handler instead). */
export function updaterClient(call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>): FullClient {
  const must = async (method: string, path: string, body?: unknown) => {
    const r = await call(method, path, body);
    // The status rides on the error as a number too (product telemetry reads it, never the message).
    if (r.status >= 500) throw Object.assign(new Error(`the updater answered ${r.status} to ${method} ${path}`), { status: r.status });
    return r;
  };
  const state = async () => UpdaterStatus.parse((await must("GET", "/status?incidents=1")).body);
  return {
    state,
    async status() {
      const s = await state();
      return { ...(s.config ? { config: s.config } : {}), capabilities: s.capabilities };
    },
    async config(body: HostConfig): Promise<HostResult> {
      const { revision } = body;
      const r = await must("PUT", "/config", body);
      // Busy (an update is running): the revision stays pending and the next pass pushes it again.
      if (r.status === 409) throw new Error("the updater is busy with an update; the settings are pushed again at the next pass");
      const parsed = HostResult.safeParse(r.body);
      if (parsed.success) return parsed.data;
      // Accepted but unreadable: the updater may have applied it, so the revision stays pending for the status check.
      if (r.status < 300) throw new Error(`the updater's answer to ${revision} can't be read; its status decides it at the next pass`);
      return { revision, state: "failed", detail: `the updater refused the settings (${r.status})` };
    },
    async check() {
      const r = await must("POST", "/check?incidents=1");
      if (r.status === 429) deferred(r.body);
      return UpdaterStatus.parse(r.body);
    },
    async update(o) {
      const r = await must("POST", "/update", o);
      if (r.status === 429) deferred(r.body);
      const b = z.object({ started: z.string() }).safeParse(r.body);
      if (b.success) return b.data;
      const why = z.object({ why: z.string().optional(), error: z.string() }).safeParse(r.body);
      return { refused: why.success ? (why.data.why ?? why.data.error) : `status ${r.status}` };
    },
    async ack(ids) {
      await must("POST", "/alerts/ack", { ids });
    },
    async hold(reason) {
      const r = await must("POST", "/hold", { owner: "operator", reason });
      const ok = z.object({ revision: z.number().int() }).safeParse(r.body);
      return ok.success && r.status < 300 ? ok.data : { refused: refusal(r, "this host's updater has no instance pause") };
    },
    async resume() {
      const r = await must("POST", "/resume", { owner: "operator" });
      return r.status < 300 ? { resumed: true as const } : { refused: refusal(r, "this host's updater has no instance pause") };
    },
    async offboard() {
      const r = await must("POST", "/offboard", {});
      return r.status < 300 ? { ok: true as const } : { refused: refusal(r, "this host's updater has no offboarding mark") };
    },
    async services() {
      const r = await must("GET", "/services");
      return r.status === 404 ? null : z.object({ services: z.array(z.string()) }).parse(r.body).services;
    },
    async restart(service) {
      const r = await must("POST", "/restart", { service });
      if (r.status === 404) return { refused: "this host's updater has no restart yet: it comes with the next update" };
      const ok = z.object({ restarted: z.string() }).safeParse(r.body);
      if (ok.success) return ok.data;
      const why = z.object({ why: z.string().optional(), error: z.string() }).safeParse(r.body);
      if (why.success && why.data.error === "unknown") return { unknown: why.data.why ?? "the restart's outcome is not known" };
      return { refused: why.success ? (why.data.why ?? why.data.error) : `status ${r.status}` };
    },
  };
}

/** The client for a real socket path. */
export const socketCall = (path: string) => async (method: string, route: string, body?: unknown) => {
  const res = await fetch(`http://updater${route}`, { method, unix: path, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
};

/**
 * The client over HTTP with a bearer key, where the updater is another machine's process (a hosted install's `host` pod): the key
 * file is read on every call, so a rotated key needs no restart.
 */
export const httpCall = (url: string, keyFile: string, fetchImpl: typeof fetch = fetch) => async (method: string, route: string, body?: unknown) => {
  const res = await fetchImpl(`${url.replace(/\/$/, "")}${route}`, {
    method,
    headers: { authorization: `Bearer ${readFileSync(keyFile, "utf8").trim()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`the updater refused the kernel's key (${res.status})`);
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
};

/** The repository the product is built and deployed from: the compare links the update review reads and the `deploy.settled` event's `repo`. */
export const PRODUCT_REPO = "Aiden-HQ/AidenHQ";

/** Every change from the running kernel to `kernel` (the commit itself when nothing runs yet). */
export const compareLink = (running: string | null, kernel: string) => (running ? `https://github.com/${PRODUCT_REPO}/compare/${running}...${kernel}` : `https://github.com/${PRODUCT_REPO}/commit/${kernel}`);
export type Deployed = { release: string; product: string; previous: string | null; at: Date; repo: string };

const HOUR_MS = 3_600_000;
const POLL_MS = 60_000;

type UpdateLoopDeps = {
  client: FullClient;
  review: UpdateReviewer;
  owner: OwnerNotice;
  /** An updater incident (a stopped service, a full disk, a model a release broke) raised for the fleet, or resolved on the recovery the updater saw. */
  incidents: { raise(a: { cause: string; episode: string; text: string; severity?: "critical" }): Promise<void>; resolve(a: { cause: string; episode: string; evidence: string }): Promise<boolean> };
  /** The host rebooted itself when idle: the fleet's `host.reboot` event, never the owner's notice. */
  rebooted(id: string, text: string, at: Date): Promise<void>;
  /** A release that is running, settled and healthy, told to the fleet as the `deploy.settled` event (once per release: a repeat is a no-op). */
  deployed(e: Deployed): Promise<void>;
  /** The kernel's own check of a healthy release in its first day (problems.ts): it runs beside the loop, never in its way. */
  problems?: { run(release: string, product: string): Promise<void> };
  /** The modules the install added that the waiting release (its module API) would refuse, raised for the fleet (module-compat.ts). */
  modules?: { check(a: NextReleaseCheck): Promise<void> };
  refusals: Refusals;
  /** A platform picks this install's release (`exposure: gateway`): the loop finds and files nothing, and keeps the status, alerts and incidents. */
  platform?(): boolean;
  now(): Date;
};

export const PLATFORM_MANAGED = "this install is updated by its platform";

// Telemetry's record of a waiting release the automatic update did not start (lifecycle/telemetry-health.ts).
type UpdateBlockObserver = (to: string, reason: UpdateBlock, refusedAs?: ReviewRefusal) => void;
let updateBlocked: UpdateBlockObserver | undefined;
export function observeUpdateBlocks(fn: UpdateBlockObserver | undefined): void {
  updateBlocked = fn;
}

/**
 * Every poll delivers the updater's new alerts to the owner once and acknowledges them. Every hour, and as soon as an update has
 * settled (the kernel it started checks first), it looks for an update; when the updater says it is due (the night, or the next
 * hop of a chain the last update left open) or on Update now it has the reviewer read the update and asks for it only when
 * approved. A refused release is raised for the fleet once and not reviewed again.
 */
export function createUpdateLoop(d: UpdateLoopDeps) {
  const refused = new Set<string>();
  let lastCheck = Number.NEGATIVE_INFINITY;
  const link = compareLink;
  // A spent GitHub budget is tried again when it resets, not an hour from now: the next hourly check falls due at the reset.
  const defer = (e: unknown): never => {
    if (e instanceof CheckDeferred) lastCheck = e.retryAt - HOUR_MS;
    throw e;
  };
  // Update now and Retry tell the owner when to try again instead of failing.
  const told = (e: unknown): string => {
    if (e instanceof CheckDeferred) return `${e.message}`;
    throw e;
  };
  // A refusal the running release already superseded is not offered again: retrying it would only be refused as a downgrade.
  const current = (r: RefusedUpdate | undefined, s: UpdaterStatus) => (r && s.running && compareCore(r.release, s.running) <= 0 ? undefined : r);

  async function alerts(s: UpdaterStatus) {
    for (const a of s.alerts) {
      // The host's own idle reboot (the updater's `reboot:<since>` id): the fleet's log, never the owner. A `reboot:kernel:`
      // id is not that: the reboot happened but the bootloader still selected the old kernel, which the owner must hear.
      if (a.id.startsWith("reboot:") && !a.id.startsWith("reboot:kernel:")) {
        await d.rebooted(a.id, a.text, new Date(a.at));
        await d.client.ack([a.id]);
        continue;
      }
      // Delivered once, then acknowledged so the updater stops listing it. An incident (`cause`) is the fleet's: a task for the agent
      // responsible that closes on the recovery the updater reports; it reaches the owner only when critical. Anything else (a
      // firewall that stopped the agents' computers, a host prerequisite) and news (`info`) are the owner's.
      if (a.cause && a.episode) {
        // A recovery that cannot close its task yet stays listed and comes again next poll.
        if (a.kind === "resolved") {
          if (!(await d.incidents.resolve({ cause: a.cause, episode: a.episode, evidence: a.text }))) continue;
        } else await d.incidents.raise({ cause: a.cause, episode: a.episode, text: a.text, ...(a.severity ? { severity: a.severity } : {}) });
      } else if (a.kind !== "resolved") await d.owner.once(`updater:${a.id}`, a.text, a.kind);
      await d.client.ack([a.id]);
    }
  }

  // A waiting release that names its module API is checked against the modules the install added (never a veto on the update).
  async function nextRelease(s: UpdaterStatus): Promise<void> {
    const a = s.available;
    const api = a?.manifest.module_api;
    const next = a !== null && s.running !== null && compareCore(a.release, s.running) > 0 && typeof api === "string" ? { release: a.release, api } : undefined;
    await d.modules?.check({ running: s.running, next }).catch((e: unknown) => log("error", "update loop", "the module check failed", e));
  }

  // What kept the automatic update from starting a release; the owner's own Update now and Retry are never counted.
  const blocked = (auto: boolean, release: string, reason: UpdateBlock, refusedAs?: ReviewRefusal) => {
    const to = wireRelease(release);
    if (auto && to) updateBlocked?.(to, reason, refusedAs);
  };
  // The code our own reviewer puts first in a refusal's reason (update-reviewer.ts); never its words.
  const codeOf = (reason: string | undefined) => ReviewRefusal.safeParse(reason?.split(":", 1)[0]).data;

  // `chain`: the owner's Update now, which goes on hop by hop to the newest release (a Retry stays on its one release).
  async function consider(s: UpdaterStatus, now: boolean, o: { retry?: RefusedUpdate | undefined; chain?: boolean } = {}): Promise<string> {
    const { retry } = o;
    const a = retry ?? s.available;
    if (!a) return "nothing available";
    // A retry or Update now names the release itself, so its upgrade mode is not what stands: the owner asked for it. A manual
    // release stays pending on the installer path (the updater refuses it with origin "kernel"), never "started".
    const asked = Boolean(retry);
    const auto = !now && !asked && !s.night?.off;
    if (!retry && "upgrade" in a && a.upgrade === "manual") {
      blocked(auto, a.release, "manual_upgrade");
      return `${a.release} is a manual upgrade and stays pending`;
    }
    const digest = retry ? retry.manifestSha256 : (a as { manifest_sha256: string }).manifest_sha256; // as: not a retry, `a` is the updater's Available
    const kernel = retry ? retry.kernel : (a as { kernel: string }).kernel; // as: not a retry, `a` is the updater's Available
    // A refusal is kept by digest in the database: a rejected release is never installed by forgetting. The owner's Retry
    // (or Update now) re-runs that refusal through the review with the owner's own attribution (never a bypass), and only that one.
    if (!asked && (refused.has(digest) || (await d.refusals.has(digest)))) {
      const kept = await d.refusals.latest();
      blocked(auto, a.release, "review_refused", kept?.manifestSha256 === digest ? codeOf(kept.reason) : undefined);
      return `${a.release} was refused by the review`;
    }
    // The night's own filing waits for the updater's word: the window, auto-update and a failed release's retry record are its.
    if (s.night?.retry_requires_owner) blocked(auto, a.release, "retry_requires_owner");
    if (!now && !asked && !s.night?.due) return s.night?.why ?? "waiting for the updater to judge the night";
    const verdict = await reviewUpdate(d.review, { release: a.release, manifestSha256: digest, compareUrl: link(s.running_kernel, kernel), running: { release: s.running ?? "none", kernel: s.running_kernel ?? "none" }, kernel, ...(a.manifest ? { manifest: a.manifest } : {}), ...(asked ? { ownerRequested: true } : {}) }, d.refusals);
    if (verdict !== "approved") {
      refused.add(digest);
      blocked(auto, a.release, "review_refused", codeOf(verdict.refused));
      return `${a.release} was refused: ${verdict.refused}`;
    }
    // The owner may have turned automatic updates off, or the night ended, while the review ran: only "Update now" bypasses them.
    if (!now && !asked) {
      const again = (await d.client.state()).night;
      if (!again?.due) return again?.why ?? "waiting for the updater to judge the night";
    }
    // `nightly`: the night's filing uses up a retry when it fails; Update now (`false`) never does.
    // An older updater refuses a body field it does not know: `chain` goes only to one that lists it.
    const chain = o.chain === true && s.capabilities.includes("chain");
    const r = await d.client.update({ release: a.release, nightly: !now && !asked, ...(chain ? { chain } : {}), review: { manifest_sha256: digest, verdict: "approved" } });
    // The owner's request settled the refusal: Settings offers no Retry for a release the updater has started.
    if ("started" in r) await d.refusals.clear?.(digest);
    else blocked(auto, a.release, "updater_refused");
    return "started" in r ? `updating to ${r.started}` : `the updater did not start ${a.release}: ${r.refused}`;
  }

  return {
    /** One poll (every minute): alerts, and the hourly check. */
    async tick(): Promise<void> {
      let s = await d.client.state();
      await alerts(s);
      // The same test `deployPort` calls healthy; a failed or still-starting update says nothing.
      if (s.phase === "good" && s.settled && s.running && s.running_kernel) {
        await d.deployed({ release: s.running, product: s.running_kernel, previous: s.previous, at: d.now(), repo: PRODUCT_REPO });
        void d.problems?.run(s.running, s.running_kernel);
        await d.refusals.passed?.(s.running);
      }
      const t = d.now().getTime();
      // While an update runs nothing can start: the check waits for it to settle, so the next hop of a chain is filed at once.
      const busy = s.phase !== "none" && !s.settled;
      if (!d.platform?.() && !busy && t - lastCheck >= HOUR_MS) {
        lastCheck = t;
        // A spent GitHub budget is tried again when it resets, not an hour from now.
        s = await d.client.check().catch(defer);
        // Only a check's answer names the waiting release for sure (the updater keeps it in memory, so a state read after its
        // restart says none): checked here, before the night can take it.
        await nextRelease(s);
        // The owner's Update now goes on to the newest release hop by hop, each hop reviewed on its own as Update now's is.
        const owner = s.night?.owner === true;
        await consider(s, owner, { chain: owner }).catch(defer);
      }
    },
    /**
     * Update now: check at once and take the newest approved update whatever the hour. A refused update that is still newer
     * than what runs is the owner's own request again, so Update now re-runs that one (the exact release and manifest) rather
     * than whatever is newest. A refusal the running release already superseded is not re-run: it would only be refused as a
     * downgrade, and would keep Update now stuck on it.
     */
    async updateNow(): Promise<string> {
      if (d.platform?.()) return PLATFORM_MANAGED;
      lastCheck = d.now().getTime();
      const refusedUpdate = await d.refusals.latest();
      return d.client.check().then(async (s) => (await nextRelease(s), consider(s, true, { retry: current(refusedUpdate, s), chain: true }))).catch(defer).catch(told);
    },
    /**
     * Retry a refused update: re-run that exact release and manifest through the review as the owner's own request, whatever
     * the hour and even with auto-updates off. `manifestSha256` is the refusal the owner saw; a stale one (another refusal was
     * recorded since) is refused rather than silently retrying the newer release. A failed (not refused) update has no retry.
     */
    async retryRefused(manifestSha256?: string): Promise<string> {
      if (d.platform?.()) return PLATFORM_MANAGED;
      lastCheck = d.now().getTime();
      const r = await d.refusals.latest();
      if (!r) return "nothing was refused";
      if (manifestSha256 && r.manifestSha256 !== manifestSha256) return "that refused update is no longer the newest; reload Settings › Updates and retry it again";
      const s = await d.client.state();
      if (!current(r, s)) return "nothing was refused";
      return consider(s, true, { retry: r }).catch(defer).catch(told);
    },
  };
}

/** Polls every minute; a failed poll (the updater restarting) is retried by the next one. */
export function startUpdateLoop(loop: ReturnType<typeof createUpdateLoop>, ms = POLL_MS): { stop(): void } {
  const timer = setInterval(() => void loop.tick().catch((e: unknown) => log("error", "update loop", "poll failed", e)), ms);
  return { stop: () => clearInterval(timer) };
}
