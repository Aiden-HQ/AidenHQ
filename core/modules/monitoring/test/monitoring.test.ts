import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { validateDecl } from "../../../src/sources/index.ts";
import { monitoringWorld, type MonitoringWorld } from "./world.ts";

let h: MonitoringWorld | undefined;
afterEach(async () => {
  h?.stop();
  await h?.close();
  h = undefined;
});

const amAlert = (fingerprint: string, severity: string, over: Record<string, unknown> = {}) => ({
  fingerprint,
  startsAt: "2026-12-06T10:00:00.000Z",
  endsAt: "0001-01-01T00:00:00.000Z",
  status: { state: "active", silencedBy: [], inhibitedBy: [] },
  labels: { alertname: `Alert${fingerprint}`, severity, job: "node" },
  annotations: { summary: `thing ${fingerprint} is wrong` },
  ...over,
});
const call = async (x: MonitoringWorld, op: string, input: unknown, bound = true) => {
  const r = await x.host.workers.invoke("monitoring", op, input, 20_000, bound ? { bound: { connection: "monitoring", account: "default" } } : {});
  if (!("ok" in r)) throw new Error(`${op} failed: ${r.why}`);
  return r.value;
};

let pos = 500;
const announced = (a: Record<string, unknown>) => ({ position: String(pos++), source: "monitoring", connection: "monitoring", kind: "monitoring.alert", actor: { kind: "connector", connection: "monitoring", externalId: "", attestedOwner: false }, body: { resource: String(a.alertname), kind: "monitoring.alert", data: a } });
const firing = (fingerprint: string, severity: string, status = "firing") => ({ source: "alertmanager", fingerprint, starts_at: "2026-12-06T10:00:00.000Z", ends_at: null, status, alertname: `Alert${fingerprint}`, severity, summary: `thing ${fingerprint} is wrong`, labels: { job: "node" } });

test("an alert files one task and a critical one notifies once", async () => {
  h = await monitoringWorld();
  const warn = announced(firing("w1", "warning"));
  const crit = announced(firing("c1", "critical"));
  const first = (await call(h, "subscriber:monitoring.on_alert", { events: [warn, crit] }, false)) as Record<string, unknown>[];
  expect(first.map((e) => e.kind)).toEqual(["create_task", "create_task", "notify"]);
  expect(first[0]).toMatchObject({ position: warn.position, agent: "chief-of-staff", prefer: "fleet_ops", markers: ["alert:w1:2026-12-06T10:00:00.000Z"] });
  expect(first[1]).toMatchObject({ position: crit.position, markers: ["alert:c1:2026-12-06T10:00:00.000Z"] });
  expect(first[2]).toMatchObject({ position: crit.position, kind: "notify", notice: { kind: "alert" } });
  // The same batch delivered again (a crash before the checkpoint) returns the same effects, so a claimed alert never loses its task.
  expect(await call(h, "subscriber:monitoring.on_alert", { events: [warn, crit] }, false)).toEqual(first);
  // Alertmanager repeating the alert (a second announcement, a changed row, a re-delivered batch) files and notifies nothing.
  const again = [announced(firing("w1", "warning")), announced(firing("c1", "critical")), announced(firing("c1", "critical"))];
  expect(await call(h, "subscriber:monitoring.on_alert", { events: again }, false)).toEqual([]);
  // A silenced alert is the owner's choice to hear nothing, and a malformed one is skipped.
  const quiet = [announced(firing("s1", "critical", "suppressed")), { position: String(pos++), body: { data: { nonsense: true } } }];
  expect(await call(h, "subscriber:monitoring.on_alert", { events: quiet }, false)).toEqual([]);
  // A refire with a new start is a new alert.
  const refire = announced({ ...firing("c1", "critical"), starts_at: "2026-12-06T12:00:00.000Z" });
  expect(((await call(h, "subscriber:monitoring.on_alert", { events: [refire] }, false)) as unknown[]).length).toBe(2);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_monitoring.filed")).rows[0]).toEqual({ n: 3 });
});

test("the alerts source declares a valid table and lists alertmanager's firing alerts, retiring the cleared ones", async () => {
  h = await monitoringWorld();
  const decl = (await call(h, "source:alerts.decl", {}, false)) as { decl: unknown };
  expect(validateDecl(decl.decl)).toMatchObject({ name: "alerts", tables: [{ name: "alert", requiredBy: ["monitoring"], announce: { kind: "monitoring.alert" } }] });
  expect(await call(h, "source:alerts.scopes", { account: "default" })).toEqual([{ scope: "alertmanager", retire: "keep", requiredBy: ["monitoring"] }]);
  h.fakes.alerts = [amAlert("a1", "critical"), amAlert("a2", "warning", { status: { state: "suppressed", silencedBy: ["x"], inhibitedBy: [] } }), { nonsense: true }];
  const got = (await call(h, "source:alerts.fetch", { account: "default", scope: "alertmanager", from: { since: "2026-12-06T09:00:00.000Z" }, mode: "live" })) as { page: { items: Record<string, unknown>[]; done: boolean; next: { kind: string } } };
  expect(got.page.done).toBe(true);
  expect(got.page.next.kind).toBe("time");
  const rows = got.page.items.flatMap((i) => (i.row ? [i.row] : []));
  expect(rows).toMatchObject([
    { fingerprint: "a1", status: "firing", severity: "critical", alertname: "Alerta1", ends_at: null },
    { fingerprint: "a2", status: "suppressed" },
  ]);
  const replace = got.page.items.find((i) => i.replace)?.replace;
  expect(replace).toEqual({ table: "alert", where: { source: "alertmanager" }, keys: [expect.objectContaining({ fingerprint: "a1" }), expect.objectContaining({ fingerprint: "a2" })] });
  // Nothing firing: every earlier row retires.
  h.fakes.alerts = [];
  const quiet = (await call(h, "source:alerts.fetch", { account: "default", scope: "alertmanager", from: { since: "2026-12-06T09:00:00.000Z" }, mode: "live" })) as { page: { items: Record<string, unknown>[] } };
  expect(quiet.page.items).toEqual([expect.objectContaining({ replace: expect.objectContaining({ keys: [] }) })]);
});

test("a filed alert that stayed gone five minutes closes its task once; one that came back does not", async () => {
  h = await monitoringWorld();
  const fetch = async () => (await call(h!, "source:alerts.fetch", { account: "default", scope: "alertmanager", from: { since: "2026-12-06T09:00:00.000Z" }, mode: "live" })) as { page: { items: { events?: { kind: string; data: { key: string } }[] }[] } };
  const resolved = async () => (await fetch()).page.items.flatMap((i) => i.events ?? []).map((e) => e.data.key);
  const since = async () => (await fetch()).page.items.flatMap((i) => i.events ?? []).map((e) => (e.data as unknown as { since: string }).since)[0] ?? "";
  const a = announced(firing("g1", "warning"));
  await call(h, "subscriber:monitoring.on_alert", { events: [a, announced(firing("g2", "warning"))] }, false);
  const key = (f: string) => `${f}:2026-12-06T10:00:00.000Z`;
  h.fakes.alerts = [amAlert("g1", "warning")];
  // g1 is listed and g2 has just gone: nothing has resolved yet.
  expect(await resolved()).toEqual([]);
  // g2 has been gone for six minutes; g1 went and came back, so its clock restarted.
  await h.db.owner.pool.query("update mod_monitoring.filed set gone_at = now() - interval '6 minutes' where alert = $1", [key("g2")]);
  const gone = await since();
  expect(await resolved()).toEqual([key("g2")]);
  const event = (at: string) => ({ position: String(pos++), body: { kind: "monitoring.alert_resolved", data: { key: key("g2"), since: at } } });
  // An event cut before the alert came back and went again names an older absence: it closes nothing.
  expect(await call(h, "subscriber:monitoring.on_alert", { events: [event("2026-01-01T00:00:00.000000Z")] }, false)).toEqual([]);
  const closing = (await call(h, "subscriber:monitoring.on_alert", { events: [event(gone)] }, false)) as Record<string, unknown>[];
  expect(closing).toMatchObject([{ kind: "close_marked", markers: [`alert:${key("g2")}`] }]);
  // Resolved once: the filing is done with, and a repeat delivery closes nothing more.
  expect(await call(h, "subscriber:monitoring.on_alert", { events: [event(gone)] }, false)).toEqual([]);
  expect(await resolved()).toEqual([]);
});

test("a polling gap restarts the absence clock instead of resolving an alert nobody listed through it", async () => {
  h = await monitoringWorld();
  const fetch = async () => (await call(h!, "source:alerts.fetch", { account: "default", scope: "alertmanager", from: { since: "2026-12-06T09:00:00.000Z" }, mode: "live" })) as { page: { items: { events?: { kind: string; data: { key: string } }[] }[] } };
  const resolved = async () => (await fetch()).page.items.flatMap((i) => i.events ?? []).map((e) => e.data.key);
  const key = "gap1:2026-12-06T10:00:00.000Z";
  await call(h, "subscriber:monitoring.on_alert", { events: [announced(firing("gap1", "warning"))] }, false);
  h.fakes.alerts = [];
  expect(await resolved()).toEqual([]);
  await h.db.owner.pool.query("update mod_monitoring.filed set gone_at = now() - interval '6 minutes' where alert = $1", [key]);
  // The source missed two polls: the absence before the gap is not trusted, so the alert does not resolve yet.
  await h.db.owner.pool.query("update mod_monitoring.polled set at = now() - interval '10 minutes' where id = 1");
  expect(await resolved()).toEqual([]);
  // Observed again across consecutive polls, the absence counts.
  await h.db.owner.pool.query("update mod_monitoring.filed set gone_at = now() - interval '6 minutes' where alert = $1", [key]);
  expect(await resolved()).toEqual([key]);
});

test("an alert that returns after its task was closed files a new task", async () => {
  h = await monitoringWorld();
  const key = "refire1:2026-12-06T10:00:00.000Z";
  const first = (await call(h, "subscriber:monitoring.on_alert", { events: [announced(firing("refire1", "critical"))] }, false)) as Record<string, unknown>[];
  expect(first.map((e) => e.kind)).toEqual(["create_task", "notify"]);
  await h.db.owner.pool.query("update mod_monitoring.filed set gone_at = now() - interval '6 minutes' where alert = $1", [key]);
  const since = String((await h.db.owner.pool.query("select to_char(gone_at at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') as gone from mod_monitoring.filed where alert = $1", [key])).rows[0]?.gone);
  const closed = (await call(h, "subscriber:monitoring.on_alert", { events: [{ position: String(pos++), body: { kind: "monitoring.alert_resolved", data: { key, since } } }] }, false)) as Record<string, unknown>[];
  expect(closed).toMatchObject([{ kind: "close_marked" }]);
  // Back while silenced: no announcement, and the poll must not spend the refire id the firing return needs.
  h.fakes.alerts = [amAlert("refire1", "critical", { status: { state: "suppressed", silencedBy: ["x"], inhibitedBy: [] } })];
  const muted = (await call(h, "source:alerts.fetch", { account: "default", scope: "alertmanager", from: { since: "2026-12-06T09:00:00.000Z" }, mode: "live" })) as { page: { items: { events?: { id: string }[] }[] } };
  expect(muted.page.items.flatMap((i) => i.events ?? []).filter((e) => e.id.startsWith("refire:"))).toEqual([]);
  // Firing again with the same starts_at: the row's derived event dedupes, so the source announces the new episode itself.
  h.fakes.alerts = [amAlert("refire1", "critical")];
  const page = (await call(h, "source:alerts.fetch", { account: "default", scope: "alertmanager", from: { since: "2026-12-06T09:00:00.000Z" }, mode: "live" })) as { page: { items: { events?: { id: string; kind: string; data: Record<string, unknown> }[] }[] } };
  const refire = page.page.items.flatMap((i) => i.events ?? []).find((e) => e.id.startsWith("refire:"));
  expect(refire).toMatchObject({ kind: "monitoring.alert", data: { fingerprint: "refire1", starts_at: "2026-12-06T10:00:00.000Z" } });
  const again = (await call(h, "subscriber:monitoring.on_alert", { events: [{ position: String(pos++), body: refire }] }, false)) as Record<string, unknown>[];
  expect(again.map((e) => e.kind)).toEqual(["create_task", "notify"]);
});

test("the read tools reach only the module's own services", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [amAlert("a1", "warning")];
  expect(await call(h, "tool:monitoring.alerts", {})).toMatchObject([{ alertname: "Alerta1", severity: "warning", since: "2026-12-06T10:00:00.000Z" }]);
  expect(await call(h, "tool:monitoring.prometheus_query", { query: "up == 0" })).toMatchObject({ status: "success" });
  expect(h.fakes.asked.at(-1)).toBe("/api/v1/query?query=up%20%3D%3D%200");
});

test("a host service that stayed stopped files one task for the operator (the kernel tells the owner of a core one)", async () => {
  h = await monitoringWorld();
  const host = (id: string, severity: string, at = "2026-12-07T10:00:00.000Z") => ({ position: String(pos++), source: "core", kind: "host.alert", actor: { kind: "system" }, body: { id, text: `The ${id} service has been stopped for over 5 minutes.`, severity, at } });
  const core = host("service:core:caddy:1", "critical");
  const module = host("service:module:prometheus:2", "warning");
  const first = (await call(h, "subscriber:monitoring.on_host_alert", { events: [core, module] }, false)) as Record<string, unknown>[];
  expect(first.map((e) => e.kind)).toEqual(["create_task", "create_task"]);
  expect(first[0]).toMatchObject({ position: core.position, agent: "chief-of-staff", prefer: "fleet_ops", title: expect.stringContaining("caddy") });
  expect(await call(h, "subscriber:monitoring.on_host_alert", { events: [core, module] }, false)).toEqual(first);
  expect(await call(h, "subscriber:monitoring.on_host_alert", { events: [host("service:core:caddy:1", "critical")] }, false)).toEqual([]);
});
