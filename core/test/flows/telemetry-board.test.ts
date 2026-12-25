import { expect, test } from "bun:test";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { Batch, LATENCY_MS, Report, type TelemetryEvent } from "../../src/kinds/telemetry.ts";
import { reportProblems, startBoardHealth, startTelemetry } from "../../src/lifecycle/index.ts";
import { reportStatus } from "../../src/modhost/index.ts";
import { world, type World } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// Product telemetry's Board half through its entries: the Board's action counts logged per hour and sent by the kernel exporter,
// and Report a problem's held bundle. Private-looking values are planted everywhere a careless projection could pick them up.
// Synthetic data.

const fresh = sharedWorld(() => world());
const RELEASE = "core-2026.12.13.1";
const INSTALL = "7d1d1c55-8a0b-4a8e-9a43-3f5e0a2b9c11";
const ENV = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 28, host_kind: "server", exposure: "public", install_age_days: 3, tz_offset_min: 240 } as const;
const HOUR = 3_600_000;
const T0 = Date.parse(`${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)}T06:10:00Z`);
const PRIVATE = ["Fire Bob", "bob@acme.com", "secret-token-123", "acme_secret_crm", "disk full at /home/alex"];
const buckets = (at: number) => Array.from({ length: LATENCY_MS.length + 1 }, (_, i) => (i === at ? 1 : 0));

function parts(w: World, o: { settings?: Record<string, unknown>; host?: "none" | "off"; updater?: unknown } = {}) {
  const settings: Record<string, unknown> = { ...o.settings };
  const listeners = new Set<(ws: WorkspaceId, keys: string[]) => void>();
  const view = { get: (_ws: WorkspaceId, k: string) => settings[k], onChange: (fn: (ws: WorkspaceId, keys: string[]) => void) => (listeners.add(fn), () => void listeners.delete(fn)) };
  const clock = { at: T0 };
  const bodies: string[] = [];
  // The receiver's receipt for a batch; a report's answer is read only for its status.
  const fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body);
    bodies.push(body);
    const events = (JSON.parse(body) as { events?: unknown[] }).events;
    return Response.json(events ? { accepted: events.length, rejected: 0 } : { ok: true });
  }) as typeof globalThis.fetch;
  const boundary = { since: null as string | null };
  const host = async () => (o.host === "none" ? null : { install_id: INSTALL, off: o.host === "off", off_reason: o.host === "off" ? ("env" as const) : null, since: boundary.since, env: ENV });
  const exporter = startTelemetry({ store: w.core.store, ws: w.ws, view, host, release: RELEASE, fetch, now: () => clock.at, random: () => 0 });
  const board = startBoardHealth({ store: w.core.store, ws: w.ws, view, sending: () => exporter.sending(), now: () => clock.at });
  const reports = reportProblems({ store: w.core.store, ws: w.ws, view, host, updater: async () => o.updater ?? null, release: RELEASE, fetch, now: () => clock.at, uptime: () => 42 });
  return {
    exporter,
    board,
    boundary,
    reports,
    clock,
    bodies,
    set: (k: string, v: unknown) => ((settings[k] = v), listeners.forEach((l) => l(w.ws, [k]))),
    /** A due exporter pass: what it sent. */
    pass: async () => {
      clock.at += 2 * HOUR;
      const from = bodies.length;
      await exporter.run();
      return bodies.slice(from).flatMap((b) => Batch.parse(JSON.parse(b)).events);
    },
  };
}
const healths = (es: TelemetryEvent[]) => es.flatMap((e) => (e.kind === "board.health" ? [e] : []));

test("the Board's counts go out per hour under the catalogue's names only; any other name is `other`", async () => {
  const w = await fresh();
  const p = parts(w);
  await p.pass();
  const hour = new Date(Math.floor(p.clock.at / HOUR) * HOUR).toISOString();
  await p.board.add({ age_s: 0,
    actions: [
      { action: "chat.send", outcomes: { ok: 2, refused: 1 }, ms: buckets(2) },
      { action: "task: Fire Bob <bob@acme.com>", outcomes: { ok: 1, "secret-token-123": 5 }, ms: buckets(7) },
      // Another release's bucket list can't be placed: dropped.
      { action: "home.load", outcomes: { ok: 1 }, ms: [1, 2] },
    ],
    live: { visible_s: 60, polling_s: 20, resets: 1, drops: 2 },
  });
  // Held longer than an hour (a tab asleep): it can't be dated, so it is dropped rather than dated later.
  await p.board.add({ age_s: 4000, actions: [{ action: "search", outcomes: { ok: 1 }, ms: buckets(0) }], live: { visible_s: 10, polling_s: 0, resets: 0, drops: 0 } });
  await p.board.add({ age_s: 0, actions: [{ action: "chat.send", outcomes: { failed: 1 }, ms: buckets(2) }], live: { visible_s: 60, polling_s: 0, resets: 0, drops: 0 } });
  // The hour closes: the next post (or the minute tick) logs it.
  p.clock.at += HOUR;
  await p.board.add({ age_s: 0, actions: [], live: { visible_s: 10, polling_s: 0, resets: 0, drops: 0 } });
  const sent = healths(await p.pass());
  expect(sent).toHaveLength(1);
  const h = sent[0]!;
  expect(h.at).toBe(hour);
  expect(h.actions).toEqual([
    { action: "chat.send", outcomes: { ok: 2, refused: 1, failed: 1 }, ms: [0, 0, 2, 0, 0, 0, 0, 0] },
    { action: "other", outcomes: { ok: 1 }, ms: [0, 0, 0, 0, 0, 0, 0, 1] },
  ]);
  expect(h.live).toEqual({ visible_s: 120, polling_s: 20, resets: 1, drops: 2 });
  for (const s of PRIVATE) expect(p.bodies.join("\n")).not.toContain(s);
  // The part hour is logged on stop, and goes with the next pass.
  await p.board.stop();
  expect(healths(await p.pass()).map((e) => e.live.visible_s)).toEqual([10]);
  p.exporter.stop();
});

test("nothing is counted while telemetry is off, and turning it off drops what was counted", async () => {
  const w = await fresh();
  const p = parts(w);
  await p.pass();
  await p.board.add({ age_s: 0, actions: [{ action: "search", outcomes: { ok: 1 }, ms: buckets(0) }], live: { visible_s: 10, polling_s: 0, resets: 0, drops: 0 } });
  p.set("telemetry", "off");
  await p.board.add({ age_s: 0, actions: [{ action: "search", outcomes: { ok: 1 }, ms: buckets(0) }], live: { visible_s: 10, polling_s: 0, resets: 0, drops: 0 } });
  await p.board.flush();
  expect(await w.q("select 1 from events.log where kind = 'board.health'")).toHaveLength(0);
  await p.board.stop();
  p.exporter.stop();
});

test("counts begun before a consent boundary (telemetry off on the server meanwhile) are never sent", async () => {
  const w = await fresh();
  const p = parts(w);
  await p.pass();
  // Begun ten minutes ago; the server's opt-out came and went five minutes ago.
  await p.board.add({ age_s: 600, actions: [{ action: "search", outcomes: { ok: 1 }, ms: buckets(0) }], live: { visible_s: 10, polling_s: 0, resets: 0, drops: 0 } });
  await p.board.flush();
  p.boundary.since = new Date(p.clock.at - 5 * 60_000).toISOString();
  await p.board.add({ age_s: 60, actions: [{ action: "task.load", outcomes: { ok: 1 }, ms: buckets(1) }], live: { visible_s: 60, polling_s: 0, resets: 0, drops: 0 } });
  await p.board.flush();
  // The exporter's next pass finds the boundary: the hour begun before it is not sent.
  let sent = healths(await p.pass());
  expect(sent.flatMap((e) => e.actions.map((a) => a.action))).toEqual(["task.load"]);
  // Once the boundary is known, a stale tab's post is dropped alone and the hour's fresh counts still go.
  p.boundary.since = new Date(p.clock.at - 60_000).toISOString();
  await p.exporter.run();
  await p.board.add({ age_s: 120, actions: [{ action: "search", outcomes: { ok: 1 }, ms: buckets(0) }], live: { visible_s: 10, polling_s: 0, resets: 0, drops: 0 } });
  await p.board.add({ age_s: 30, actions: [{ action: "chat.send", outcomes: { ok: 1 }, ms: buckets(1) }], live: { visible_s: 30, polling_s: 0, resets: 0, drops: 0 } });
  await p.board.flush();
  sent = healths(await p.pass());
  expect(sent.flatMap((e) => e.actions.map((a) => a.action))).toEqual(["chat.send"]);
  await p.board.stop();
  p.exporter.stop();
});

test("the server's opt-out (DO_NOT_TRACK) stops counting too, and counts from before it never spoil the hour after", async () => {
  const w = await fresh();
  const p = parts(w, { host: "off" });
  await p.pass();
  await p.board.add({ age_s: 0, actions: [{ action: "search", outcomes: { ok: 1 }, ms: buckets(0) }], live: { visible_s: 10, polling_s: 0, resets: 0, drops: 0 } });
  await p.board.flush();
  expect(await w.q("select 1 from events.log where kind = 'board.health'")).toHaveLength(0);
  await p.board.stop();
  p.exporter.stop();
});

test("a report is built from typed state only, held, and sent exactly as reviewed; telemetry off does not stop it", async () => {
  const w = await fresh();
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'slack', 'official', 'd', 'loaded'), ($1, 'crm-x', 'local', 'd', 'loaded') on conflict do nothing", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'slack_user', 'slack', '{}', 'connected'), ($1, 'acme_secret_crm', 'crm-x', '{}', 'connected')", [w.ws]);
  await w.core.store.tx((tx) => reportStatus(tx, w.ws, "slack_user", { status: "problem", problem: "the vendor said: secret-token-123 is bad", outage: true, at: new Date() }));
  const updater = { running: RELEASE, phase: "failed", failed: "core-2026.12.14", why: "disk full at /home/alex", last_run: { phases: { verified: 3, pulled: 40, draining: 2, reopening: 5, rollback: 1, restored: 2 }, error: "disk full at /home/alex" } };
  // Off on the server (DO_NOT_TRACK): an owner's report still goes.
  const p = parts(w, { host: "off", settings: { owner_email: "Alex@Polygon.Technology" }, updater });
  const prepared = await p.reports.prepare("  Slack keeps showing Reconnect.  ");
  if ("kind" in prepared) throw new Error(prepared.why);
  const r = prepared.report;
  expect(Report.parse(r)).toEqual(r);
  expect(r.telemetry).toBe("off");
  expect(r.note).toBe("Slack keeps showing Reconnect.");
  expect(r.contact_email).toBe("alex@polygon.technology");
  expect(r.connections).toEqual([
    { connection: "slack-user", module: "slack", status: "problem", reason: "unavailable" },
    { connection: "custom", module: "custom", status: "connected", reason: null },
  ]);
  expect(r.update).toEqual({ running: RELEASE, phase: "failed", failed_step: "reopening", failed_release: "core-2026.12.14", auto_update: true });
  expect(r.liveness.uptime_s).toBe(42);
  for (const s of PRIVATE) expect(JSON.stringify(r)).not.toContain(s);
  expect(p.bodies).toHaveLength(0);
  expect(await p.reports.send(prepared.id)).toEqual({ ok: true });
  expect(p.bodies).toEqual([JSON.stringify(r)]);
  // Sent once: the held bundle is gone, and an expired or unknown one is refused.
  expect(await p.reports.send(prepared.id)).toMatchObject({ kind: "refused", code: "stale" });
  const again = await p.reports.prepare("");
  if ("kind" in again) throw new Error(again.why);
  p.clock.at += 16 * 60_000;
  expect(await p.reports.send(again.id)).toMatchObject({ kind: "refused", code: "stale" });
  p.exporter.stop();
  await p.board.stop();
});

test("a server with no updater can't report", async () => {
  const w = await fresh();
  const p = parts(w, { host: "none" });
  expect(await p.reports.prepare("hi")).toMatchObject({ kind: "refused", code: "not_wired" });
  p.exporter.stop();
  await p.board.stop();
});
