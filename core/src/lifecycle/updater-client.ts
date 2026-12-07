// The kernel's side of the updater socket (plan p7 Task 5): the client the settings' host apply pushes through, and the loop that
// finds updates, has the installed reviewer read each one and asks the updater to run only an approved one. The updater never calls
// the kernel; the kernel never runs a host command.
import { z } from "zod";
import { inNightWindow } from "../updater/index.ts";
import { HostResult, type HostConfig, type UpdaterClient } from "../settings/index.ts";
import { reviewUpdate, type OwnerNotice, type Refusals, type UpdateReviewer } from "./review.ts";

const Available = z.object({ release: z.string(), kernel: z.string(), manifest_sha256: z.string(), upgrade: z.enum(["auto", "manual"]), notes: z.array(z.string()), manifest: z.record(z.string(), z.unknown()) });
const Alert = z.object({ id: z.string(), text: z.string(), at: z.string() });
export const UpdaterStatus = z.object({
  running: z.string().nullable(),
  running_kernel: z.string().nullable(),
  good: z.string().nullable(),
  previous: z.string().nullable(),
  available: Available.nullable(),
  config: HostResult.nullable(),
  phase: z.string(),
  last_run: z.object({ phases: z.record(z.string(), z.number()), error: z.string().optional() }),
  disk: z.object({ free: z.number(), reserve: z.number() }),
  alerts: z.array(Alert),
});
export type UpdaterStatus = z.infer<typeof UpdaterStatus>;

export type FullClient = UpdaterClient & {
  state(): Promise<UpdaterStatus>;
  check(): Promise<UpdaterStatus>;
  update(o: { release?: string; force?: boolean; review: { manifest_sha256: string; verdict: "approved" } }): Promise<{ started: string } | { refused: string }>;
  ack(ids: string[]): Promise<void>;
};

/** The client over the socket; `fetcher` is Bun's `fetch` with the socket path (tests pass a handler instead). */
export function updaterClient(call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>): FullClient {
  const must = async (method: string, path: string, body?: unknown) => {
    const r = await call(method, path, body);
    if (r.status >= 500) throw new Error(`the updater answered ${r.status} to ${method} ${path}`);
    return r;
  };
  const state = async () => UpdaterStatus.parse((await must("GET", "/status")).body);
  return {
    state,
    async status() {
      const s = await state();
      return s.config ? { config: s.config } : {};
    },
    async config(body: HostConfig): Promise<HostResult> {
      const { revision, auto_update, timezone, exposure, domain, board_hostname, app_front, app_hosts, deadman_url, foreign_enabled, foreign_env, module_services } = body;
      // Module services go as identifiers only: what they run is never named over the socket.
      const r = await must("PUT", "/config", { revision, auto_update, timezone, exposure, domain, board_hostname, app_front, app_hosts, deadman_url, foreign_enabled, foreign_env, module_services: module_services.map((s) => ({ module: s.module, service: s.service })) });
      // Busy (an update is running): the revision stays pending and the next pass pushes it again.
      if (r.status === 409) throw new Error("the updater is busy with an update; the settings are pushed again at the next pass");
      const parsed = HostResult.safeParse(r.body);
      if (parsed.success) return parsed.data;
      // Accepted but unreadable: the updater may have applied it, so the revision stays pending for the status check.
      if (r.status < 300) throw new Error(`the updater's answer to ${revision} can't be read; its status decides it at the next pass`);
      return { revision, state: "failed", detail: `the updater refused the settings (${r.status})` };
    },
    async check() {
      return UpdaterStatus.parse((await must("POST", "/check")).body);
    },
    async update(o) {
      const r = await must("POST", "/update", o);
      const b = z.object({ started: z.string() }).safeParse(r.body);
      if (b.success) return b.data;
      const why = z.object({ why: z.string().optional(), error: z.string() }).safeParse(r.body);
      return { refused: why.success ? (why.data.why ?? why.data.error) : `status ${r.status}` };
    },
    async ack(ids) {
      await must("POST", "/alerts/ack", { ids });
    },
  };
}

/** The client for a real socket path. */
export const socketCall = (path: string) => async (method: string, route: string, body?: unknown) => {
  const res = await fetch(`http://updater${route}`, { method, unix: path, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
};

const HOUR_MS = 3_600_000;
const POLL_MS = 60_000;

export type UpdateLoopDeps = {
  client: FullClient;
  review: UpdateReviewer;
  owner: OwnerNotice;
  /** A stopped service, told to the fleet's operator (the `host.alert` event the monitoring module files a task from); answers whether a subscriber will file it. */
  host: { alert(id: string, text: string, core: boolean): Promise<boolean> };
  refusals: Refusals;
  autoUpdate(): boolean;
  timezone(): string;
  now(): Date;
};

/**
 * Every poll delivers the updater's new alerts to the owner once and acknowledges them. Every hour it looks for an update; in the
 * night window with auto-update on (or on Update now) it has the reviewer read the update and asks for it only when approved. A
 * refused release is told once and not reviewed again.
 */
export function createUpdateLoop(d: UpdateLoopDeps) {
  const refused = new Set<string>();
  let lastCheck = Number.NEGATIVE_INFINITY;
  const link = (running: string | null, kernel: string) => (running ? `https://github.com/Aiden-HQ/AidenHQ/compare/${running}...${kernel}` : `https://github.com/Aiden-HQ/AidenHQ/commit/${kernel}`);

  async function alerts(s: UpdaterStatus) {
    for (const a of s.alerts) {
      // Told once (the notice id is the alert's), then acknowledged so the updater stops listing it.
      // A core service the owner hears of at once; any stopped service is also the operator's task, and one nobody files (no monitoring module) is the owner's too.
      const service = /^service:(core|module):/.exec(a.id);
      const filed = service ? await d.host.alert(a.id, a.text, service[1] === "core") : false;
      if (service?.[1] === "core" || !filed) await d.owner.once(`updater:${a.id}`, a.text);
      await d.client.ack([a.id]);
    }
  }

  async function consider(s: UpdaterStatus, now: boolean): Promise<string> {
    const a = s.available;
    if (!a) return "nothing available";
    if (a.upgrade === "manual") return `${a.release} needs the installer: run it again`;
    // A refusal is kept by digest in the database: a rejected release is never installed by forgetting.
    if (refused.has(a.manifest_sha256) || (await d.refusals.has(a.manifest_sha256))) return `${a.release} was refused by the review`;
    if (!now && !(d.autoUpdate() && inNightWindow(d.now(), d.timezone()))) return "waiting for the night window";
    const verdict = await reviewUpdate(d.review, d.owner, { release: a.release, manifestSha256: a.manifest_sha256, compareUrl: link(s.running_kernel, a.kernel), running: { release: s.running ?? "none", kernel: s.running_kernel ?? "none" }, kernel: a.kernel, manifest: a.manifest }, d.refusals);
    if (verdict !== "approved") {
      refused.add(a.manifest_sha256);
      return `${a.release} was refused: ${verdict.refused}`;
    }
    // The owner may have turned automatic updates off, or the night ended, while the review ran: only "Update now" bypasses them.
    if (!now && !(d.autoUpdate() && inNightWindow(d.now(), d.timezone()))) return "waiting for the night window";
    const r = await d.client.update({ release: a.release, review: { manifest_sha256: a.manifest_sha256, verdict: "approved" } });
    return "started" in r ? `updating to ${r.started}` : `the updater did not start ${a.release}: ${r.refused}`;
  }

  return {
    /** One poll (every minute): alerts, and the hourly check. */
    async tick(): Promise<void> {
      let s = await d.client.state();
      await alerts(s);
      const t = d.now().getTime();
      if (t - lastCheck >= HOUR_MS) {
        lastCheck = t;
        s = await d.client.check();
        await consider(s, false);
      }
    },
    /** Update now: check at once and take the newest approved update whatever the hour. */
    async updateNow(): Promise<string> {
      lastCheck = d.now().getTime();
      return consider(await d.client.check(), true);
    },
  };
}

/** Polls every minute; a failed poll (the updater restarting) is retried by the next one. */
export function startUpdateLoop(loop: ReturnType<typeof createUpdateLoop>, ms = POLL_MS): { stop(): void } {
  const timer = setInterval(() => void loop.tick().catch((e: unknown) => console.error("update loop: poll failed", e)), ms);
  return { stop: () => clearInterval(timer) };
}
