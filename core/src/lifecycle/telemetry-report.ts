// Report a problem (Settings › Privacy): a diagnostic bundle the owner sends by hand. `prepare` builds it from typed state only (the
// contract's `Report`: shipped names, enums and counts, plus the owner's note) and holds it; the Board shows it whole; `send` sends
// exactly that held bundle, never one rebuilt or one the browser returns. Sent whether or not telemetry is on (the owner asked), but
// only from a server whose updater gives it an install id.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type WorkspaceId, refuse, type Refusal } from "../kinds/index.ts";
import { InFlightPhase, NOTE_MAX, Phase, Reason, Report, Status, type TelemetryHost, contactEmail, eventId, sendReport, wireRelease } from "../kinds/telemetry.ts";
import { telemetryConsent, type SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import { officialNames } from "./telemetry.ts";

/** A prepared report is held this long for its Send. */
const HOLD_MS = 15 * 60_000;
const HELD_MOST = 20;
const MAX_CONNECTIONS = 200;
const REVERT = new Set(["rollback", "restored", "reverting"]);
const MAX_SECONDS = 86_400 * 366;
const Exposure = z.enum(["public", "tailscale", "local", "gateway"]);
const Updater = z.object({ running: z.string().nullable(), phase: z.string(), failed: z.string().nullable(), last_run: z.object({ phases: z.record(z.string(), z.number()) }) });

type Deps = {
  store: Store;
  ws: WorkspaceId;
  view: Pick<SettingsView, "get">;
  /** The updater's telemetry block (install id, host facts, its opt-out); null without one. */
  host(): Promise<z.infer<typeof TelemetryHost> | null>;
  /** The updater's status, read for the last update's phase only (never its text). */
  updater(): Promise<unknown>;
  release: string;
  fetch: typeof fetch;
  url?: string;
  now?(): number;
  uptime?(): number;
};

const seconds = (s: number) => Math.min(MAX_SECONDS, Math.max(0, Math.round(s)));

export function reportProblems(d: Deps) {
  const now = d.now ?? Date.now;
  const held = new Map<string, { report: Report; at: number }>();

  async function connections(): Promise<Report["connections"]> {
    const db = d.store.pool;
    const n = await officialNames(db, d.ws);
    const rows = (await db.query("select name, module, status from core.connections where workspace_id = $1 order by module, name", [d.ws])).rows;
    // Why each last moved: the status writer's own literal on its latest transition (modhost/status.ts), never its text.
    const why = new Map(
      (
        await db.query(
          `select distinct on (body->>'connection') body->>'connection' as name, body->>'status' as status, body->>'reason' as reason from events.log
           where workspace_id = $1 and kind = 'connection.status' and source = 'connections' and body ? 'from' and body->>'from' <> body->>'status'
             and coalesce(body->>'scope', 'connection') = 'connection'
           order by body->>'connection', position desc`,
          [d.ws],
        )
      ).rows.map((r) => [String(r.name), { status: r.status, reason: r.reason }]),
    );
    const all = rows.flatMap((r) => {
      const status = Status.safeParse(r.status);
      if (!status.success) return [];
      // The reason of the transition into the state it is in now (a later details-only write is not a transition).
      const last = why.get(String(r.name));
      const reason = Reason.safeParse(last?.reason);
      const known = status.data !== "connected" && last?.status === status.data && reason.success ? reason.data : null;
      return [{ connection: n.connection(String(r.module), String(r.name)), module: n.module(String(r.module)), status: status.data, reason: known }];
    });
    // Within the contract's bound, the ones not connected first.
    return [...all.filter((c) => c.status !== "connected"), ...all.filter((c) => c.status === "connected")].slice(0, MAX_CONNECTIONS);
  }

  async function update(): Promise<Report["update"]> {
    const auto_update = d.view.get(d.ws, "auto_update") !== false && d.view.get(d.ws, "auto_update") !== "off";
    // ignore: an updater that doesn't answer leaves the update part unknown, never the report unsent.
    const s = Updater.safeParse(await d.updater().catch(() => null));
    if (!s.success) return { running: null, phase: null, failed_step: null, failed_release: null, auto_update };
    const phase = Phase.safeParse(s.data.phase);
    const failed = phase.success && phase.data.startsWith("failed");
    // The step whose failure ended the run, in the order the updater recorded them: a run that reverted records the revert
    // last, so the step before the revert (as the updater's own `failed_step` reads it).
    const reached = Object.keys(s.data.last_run.phases).filter((k) => InFlightPhase.safeParse(k).success);
    const back = reached.findIndex((p) => REVERT.has(p));
    const step = failed ? InFlightPhase.safeParse(back > 0 ? reached[back - 1] : reached.at(-1)) : null;
    return { running: wireRelease(s.data.running), phase: phase.success ? phase.data : null, failed_step: step?.success ? step.data : null, failed_release: wireRelease(s.data.failed), auto_update };
  }

  async function liveness(): Promise<Report["liveness"]> {
    const db = d.store.pool;
    const at = new Date(now());
    const [runs, wake] = await Promise.all([
      db.query("select count(*)::int as n from core.attempts where workspace_id = $1 and state in ('launching', 'running')", [d.ws]),
      db.query("select extract(epoch from ($2::timestamptz - min(due_at)))::float8 as s from core.wakes where workspace_id = $1 and due_at <= $2", [d.ws, at]),
    ]);
    const waited = wake.rows[0]?.s;
    return { uptime_s: seconds(d.uptime ? d.uptime() : process.uptime()), runs_running: z.number().int().min(0).catch(0).parse(runs.rows[0]?.n), wake_wait_s: typeof waited === "number" ? seconds(waited) : null };
  }

  return {
    /** The bundle as it would be sent, held for `send`; or why it can't be. */
    async prepare(note: string): Promise<{ id: string; report: Report } | Refusal> {
      // ignore: an updater that doesn't answer is refused below, like none.
      const host = await d.host().catch(() => null);
      if (!host) return refuse("not_wired", "Reports need the server's updater, which this install doesn't run.");
      const [conns, upd, live, consent] = await Promise.all([connections(), update(), liveness(), telemetryConsent(d.store.pool, d.ws)]);
      const exposure = Exposure.safeParse(d.view.get(d.ws, "exposure"));
      const email = contactEmail(d.view.get(d.ws, "owner_email"));
      const at = new Date(now()).toISOString();
      const report = Report.parse({
        v: 1,
        id: eventId(["report", host.install_id, at, randomUUID()]),
        install_id: host.install_id,
        release: wireRelease(d.release),
        sent_at: at,
        env: { ...host.env, exposure: exposure.success ? exposure.data : host.env.exposure },
        ...(email ? { contact_email: email } : {}),
        telemetry: host.off || !consent.on ? "off" : "on",
        connections: conns,
        update: upd,
        liveness: live,
        note: note.trim().slice(0, NOTE_MAX),
      });
      for (const [id, h] of held) if (now() - h.at > HOLD_MS) held.delete(id);
      if (held.size >= HELD_MOST) held.delete(held.keys().next().value ?? "");
      held.set(report.id, { report, at: now() });
      return { id: report.id, report };
    },
    /** Sends the held bundle `id` exactly as it was shown. */
    async send(id: string): Promise<{ ok: true } | Refusal> {
      const h = held.get(id);
      if (!h || now() - h.at > HOLD_MS) return refuse("stale", "This report expired. Review it again, then send.");
      const r = await sendReport(h.report, { fetch: d.fetch, ...(d.url ? { url: d.url } : {}) });
      if (!r.ok) return refuse("send_failed", r.retry ? "The AidenHQ team's server didn't answer. Try again in a moment." : "The report was refused.");
      held.delete(id);
      return { ok: true };
    },
  };
}
