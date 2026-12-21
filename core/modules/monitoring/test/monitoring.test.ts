import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { validateDecl } from "../../../src/sources/index.ts";
import { until } from "../../../test/until.ts";
import { fingerprintOf, taskFor, type Alert } from "../src/alerts.ts";
import { monitoringWorld, type MonitoringWorld } from "./world.ts";

let h: MonitoringWorld | undefined;
afterEach(async () => {
  h?.stop();
  await h?.close();
  h = undefined;
});

// One entry of Prometheus's `/api/v1/alerts`; its incident cause is the fingerprint of its labels.
const pAlert = (name: string, severity: string, over: Record<string, unknown> = {}) => ({
  labels: { alertname: name, severity, job: "node" },
  annotations: { summary: `thing ${name} is wrong` },
  state: "firing",
  activeAt: "2026-12-06T10:00:00.000Z",
  value: "1",
  ...over,
});
const causeOf = (name: string, severity = "warning") => `alert:${fingerprintOf({ alertname: name, severity, job: "node" })}`;
const call = async (x: MonitoringWorld, op: string, input: unknown, bound = true) => {
  const r = await x.host.workers.invoke("monitoring", op, input, 20_000, bound ? { bound: { connection: "monitoring", account: "default" } } : {});
  if (!("ok" in r)) throw new Error(`${op} failed: ${r.why}`);
  return r.value;
};

// The alerts scope's persisted module state: what a replaced worker starts with, as the kernel passes it in the fetch input.
const scopeState = async (x: MonitoringWorld) =>
  ((await x.q("select module_state from core.source_scopes where workspace_id = $1 and source = 'alerts' and scope = 'alertmanager'", [x.ws]))[0]?.module_state ?? {}) as Record<string, unknown>;
// One poll, passing the scope state and saving what the page returns, as the kernel's source pass does.
const poll = async (x: MonitoringWorld, now = new Date().toISOString()) => {
  const state = await scopeState(x);
  const out = await call(x, "source:alerts.fetch", { account: "default", scope: "alertmanager", from: { since: "2026-12-06T09:00:00.000Z" }, mode: "live", now, state });
  const page = (out as { page?: { state?: { set?: Record<string, unknown>; del?: string[] } } } | undefined)?.page;
  if (page?.state) {
    const merged: Record<string, unknown> = { ...state, ...page.state.set };
    for (const k of page.state.del ?? []) delete merged[k];
    await x.q("update core.source_scopes set module_state = $2::jsonb where workspace_id = $1 and source = 'alerts' and scope = 'alertmanager'", [x.ws, JSON.stringify(merged)]);
  }
  return out;
};
// The incident tasks for one alert's fingerprint (or the pipeline), oldest first.
const tasks = async (x: MonitoringWorld, cause: string) =>
  (await x.db.owner.pool.query("select t.status, a.key as agent from core.tasks t join core.task_markers m on m.task_id = t.id left join core.agents a on a.id = t.assignee_agent_id where m.marker = $1 order by t.number", [`incident:monitoring|${cause}`])).rows;
const pages = async (x: MonitoringWorld) => (await x.db.owner.pool.query("select count(*)::int as n from events.log where kind = 'notice.owner' and body->>'kind' = 'alert'")).rows[0]?.n;

test("a firing alert is one incident for the fleet, a critical one pages once, and polling again files nothing more", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("W1", "warning"), pAlert("C1", "critical"), pAlert("P1", "critical", { state: "pending" })];
  await poll(h);
  await poll(h);
  expect(await tasks(h, causeOf("W1"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, causeOf("C1", "critical"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  // Pending has not fired yet: no incident.
  expect(await tasks(h, causeOf("P1", "critical"))).toEqual([]);
  expect(await pages(h)).toBe(1);
});

test("an alert that went away while Prometheus cannot vouch for it stays open; once it can, the alert closes", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("G1", "warning")];
  await poll(h);
  // Gone from the list because a scrape target died, not because it cleared: nothing closes, and the pipeline is its own incident.
  h.fakes.alerts = [];
  h.fakes.healthy = false;
  await poll(h);
  await poll(h);
  expect(await tasks(h, causeOf("G1"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  // Scraping and evaluating again, Prometheus vouches: the pipeline and the alert both close on that evidence.
  h.fakes.healthy = true;
  await poll(h);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  expect(await tasks(h, causeOf("G1"))).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  // Firing again is a new incident, not the closed one.
  h.fakes.alerts = [pAlert("G1", "warning")];
  await poll(h);
  expect((await tasks(h, causeOf("G1"))).map((t) => t.status)).toEqual(["done", "open"]);
});

test("an open alert closes only once a rule evaluation has seen the fresh textfiles, not on a stale-era evaluation that is still recent", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("F1", "warning")];
  await poll(h);
  // The textfile became fresh 30 s ago; the rules last evaluated 100 s ago, when it was stale and the unit rule fell silent.
  h.fakes.alerts = [];
  h.fakes.freshSinceMs = Date.now() - 30_000;
  h.fakes.evalAgeMs = 100_000;
  await poll(h);
  expect(await tasks(h, causeOf("F1"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  h.fakes.evalAgeMs = 5_000;
  await poll(h);
  expect(await tasks(h, causeOf("F1"))).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "done", agent: "chief-of-staff" }]);
});

test("an open alert stays open when a later rule group evaluated while the textfile was stale, though the oldest group saw it fresh", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("L1", "warning")];
  await poll(h);
  h.fakes.alerts = [];
  h.fakes.evalAgeMs = 110_000;
  h.fakes.laterEvalAgeMs = 40_000;
  h.fakes.staleFromMs = Date.now() - 80_000;
  h.fakes.freshSinceMs = Date.now() - 20_000;
  await poll(h);
  expect(await tasks(h, causeOf("L1"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  h.fakes.laterEvalAgeMs = 5_000;
  await poll(h);
  expect(await tasks(h, causeOf("L1"))).toEqual([{ status: "done", agent: "chief-of-staff" }]);
});

test("a malformed entry keeps the pipeline incident open and the stored alert rows", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("R1", "warning"), pAlert("R2", "warning")];
  await poll(h);
  h.fakes.alerts = [pAlert("R1", "warning"), { labels: { alertname: 7 } }];
  const got = (await poll(h)) as { page: { items: Record<string, unknown>[] } };
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, causeOf("R2"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(got.page.items.some((i) => i.replace)).toBe(false);
  // Whole again: the pipeline closes and the replacement is the full list.
  h.fakes.alerts = [pAlert("R1", "warning")];
  const whole = (await poll(h)) as { page: { items: Record<string, unknown>[] } };
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  expect(whole.page.items.some((i) => i.replace)).toBe(true);
});

test("an alerts list that cannot be read files the pipeline incident, closes nothing and keeps the stored rows", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("D1", "warning")];
  await poll(h);
  h.fakes.alertsDown = true;
  await expect(poll(h)).rejects.toThrow(/prometheus answered 500/);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, causeOf("D1"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("a prometheus that is still starting answers within the poll's grace, so the first poll raises no pipeline incident", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("S1", "warning")];
  // The first service call is refused, as on a restart before prometheus resolves; the next is answered.
  h.fakes.failNext = 1;
  await poll(h);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  expect(await tasks(h, causeOf("S1"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("a prometheus that answers only after the backoff still counts, so the first poll raises no pipeline incident", { timeout: 30_000 }, async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("S2", "warning")];
  // The health check's four backoff attempts are refused, as when prometheus starts late in the grace; the next is answered.
  h.fakes.failNext = 4;
  await poll(h);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  expect(await tasks(h, causeOf("S2"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("a prometheus that never answers opens one bounded startup window and raises the pipeline incident at its deadline", { timeout: 30_000 }, async () => {
  h = await monitoringWorld();
  h.fakes.failNext = Number.POSITIVE_INFINITY;
  const t0 = Date.now();
  // The first failed poll opens the window and answers an unread page, leaving the incident deferred.
  const first = (await poll(h, new Date(t0).toISOString())) as { page: { unread?: boolean } };
  expect(first.page.unread).toBe(true);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  // Past the hard deadline with Prometheus still silent, the poll fails and the pipeline incident raises.
  await expect(poll(h, new Date(t0 + 5 * 60_000).toISOString())).rejects.toThrow(/prometheus did not answer/);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("a recently started Prometheus defers the pipeline incident until its startup deadline; alerts stay open meanwhile and resolve on fresh evidence", async () => {
  const promStartedAt = Date.now();
  // Prometheus is still coming up, so its first poll sees a scrape target down.
  h = await monitoringWorld({ healthy: false, alerts: [pAlert("G2", "warning")], promStartedAt });
  expect(await tasks(h, causeOf("G2"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  expect(await scopeState(h)).toMatchObject({ startup: { at: promStartedAt, passed: false } });
  // The alert goes away while Prometheus still cannot vouch: it stays open and the pipeline incident stays deferred.
  h.fakes.alerts = [];
  const t0 = Date.now();
  await poll(h, new Date(t0 + 1_000).toISOString());
  expect(await tasks(h, causeOf("G2"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  // Past the hard deadline with the checks still failing, the pipeline incident raises.
  await poll(h, new Date(t0 + 5 * 60_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, causeOf("G2"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  // Once Prometheus vouches again, the pipeline and the alert close on that fresh evidence as before.
  h.fakes.healthy = true;
  await poll(h, new Date(t0 + 5 * 60_000 + 1_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  expect(await tasks(h, causeOf("G2"))).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  expect(await scopeState(h)).toMatchObject({ startup: { at: promStartedAt, passed: true } });
});

test("a startup poll that cannot read Prometheus's alert list stays on cadence and still raises the pipeline incident at the deadline", async () => {
  const promStartedAt = Date.now();
  h = await monitoringWorld({ alertsDown: true, promStartedAt });
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  expect(await scopeState(h)).toMatchObject({ startup: { at: promStartedAt, passed: false } });
  const t0 = Date.now();
  await poll(h, new Date(t0 + 1_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  await expect(poll(h, new Date(t0 + 5 * 60_000).toISOString())).rejects.toThrow(/prometheus answered 500/);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("a replaced worker opens no startup window for a long-running Prometheus", async () => {
  h = await monitoringWorld();
  h.fakes.healthy = false;
  // A fresh worker receives an empty state: nothing anchors a grace for a Prometheus that started long ago.
  await h.q("update core.source_scopes set module_state = '{}'::jsonb where workspace_id = $1 and source = 'alerts' and scope = 'alertmanager'", [h.ws]);
  await poll(h);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("the kernel passes the alerts scope's stored startup state into a pass and persists the anchor it keeps", { timeout: 30_000 }, async () => {
  h = await monitoringWorld({ healthy: false, runtimeInfoDown: true });
  const x = h;
  // The kernel's own start-up poll ran with an empty state and persisted the fallback window it opened.
  expect(await scopeState(x)).toMatchObject({ startup: { passed: false } });
  // Move the persisted anchor to an expired deadline and let the real kernel run the next pass. Reading `input.state` makes
  // the pass raise at once and keep the anchor; an absent state would open a fresh window and defer instead.
  await x.q(
    `update core.source_scopes set module_state = '{"startup":{"at":0,"passed":false}}'::jsonb, next_at = now() - interval '1 second'
       where workspace_id = $1 and source = 'alerts' and scope = 'alertmanager'`,
    [x.ws],
  );
  const before = Number((await x.q("select runs from core.source_scopes where workspace_id = $1 and source = 'alerts' and scope = 'alertmanager'", [x.ws]))[0]?.runs ?? 0);
  await x.core.sources?.due();
  await until("the kernel pass ran the alerts source", async () => {
    const r = await x.q("select runs, live_run from core.source_scopes where workspace_id = $1 and source = 'alerts' and scope = 'alertmanager'", [x.ws]);
    return Number(r[0]?.runs) > before && r[0]?.live_run === null;
  }, 20_000);
  expect(await tasks(x, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await scopeState(x)).toMatchObject({ startup: { at: 0, passed: false } });
});

test("a passing poll ends the startup window, so a later failure before the deadline raises the pipeline incident at once", async () => {
  const promStartedAt = Date.now();
  h = await monitoringWorld({ healthy: false, promStartedAt });
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  h.fakes.healthy = true;
  await poll(h, new Date(promStartedAt + 30_000).toISOString());
  expect(await scopeState(h)).toMatchObject({ startup: { at: promStartedAt, passed: true } });
  h.fakes.healthy = false;
  await poll(h, new Date(promStartedAt + 40_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("an open startup window keeps its deadline across worker and Prometheus restarts; only a healthy poll lets a later restart open a new one", async () => {
  const promStartedAt = Date.now();
  h = await monitoringWorld({ healthy: false, alerts: [pAlert("W3", "warning")], promStartedAt });
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  expect(await scopeState(h)).toMatchObject({ startup: { at: promStartedAt, passed: false } });
  // Prometheus restarts again while still unhealthy: the open window keeps its original deadline instead of renewing.
  h.fakes.promStartedAt = promStartedAt + 60_000;
  await poll(h, new Date(promStartedAt + 120_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  expect(await scopeState(h)).toMatchObject({ startup: { at: promStartedAt, passed: false } });
  await poll(h, new Date(promStartedAt + 200_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  // A healthy poll ends the episode; a later Prometheus restart then opens a fresh bounded window.
  h.fakes.healthy = true;
  await poll(h, new Date(promStartedAt + 210_000).toISOString());
  expect(await scopeState(h)).toMatchObject({ startup: { passed: true } });
  h.fakes.promStartedAt = promStartedAt + 300_000;
  h.fakes.healthy = false;
  await poll(h, new Date(promStartedAt + 310_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  expect(await scopeState(h)).toMatchObject({ startup: { at: promStartedAt + 300_000, passed: false } });
  await poll(h, new Date(promStartedAt + 500_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "done", agent: "chief-of-staff" }, { status: "open", agent: "chief-of-staff" }]);
});

test("an unreachable runtimeinfo keeps a live startup deadline and opens no new window", async () => {
  const promStartedAt = Date.now();
  h = await monitoringWorld({ healthy: false, promStartedAt });
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  h.fakes.runtimeInfoDown = true;
  await poll(h, new Date(promStartedAt + 60_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  await poll(h, new Date(promStartedAt + 200_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("an unreachable runtimeinfo opens one bounded startup window from the first failing poll, and a replaced worker keeps its deadline", async () => {
  h = await monitoringWorld({ healthy: false, runtimeInfoDown: true });
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  const openedAt = (await scopeState(h)).startup as { at: number; passed: boolean };
  expect(openedAt.passed).toBe(false);
  await poll(h, new Date(openedAt.at + 60_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  expect(await scopeState(h)).toMatchObject({ startup: { at: openedAt.at, passed: false } });
  await poll(h, new Date(openedAt.at + 200_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("a healthy episode ends the window even when runtimeinfo is down, and a later failure opens one fresh bounded window", async () => {
  h = await monitoringWorld({ runtimeInfoDown: true });
  h.fakes.healthy = false;
  const t0 = Date.now();
  await poll(h, new Date(t0 + 10_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  expect(await scopeState(h)).toMatchObject({ startup: { at: t0 + 10_000, passed: false } });
  await poll(h, new Date(t0 + 100_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([]);
  await poll(h, new Date(t0 + 200_000).toISOString());
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
});

test("an open pipeline incident needs no fallback window when runtimeinfo is down, so the failed poll still fails", async () => {
  h = await monitoringWorld();
  h.fakes.healthy = false;
  await poll(h);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  h.fakes.runtimeInfoDown = true;
  h.fakes.alertsDown = true;
  await expect(poll(h)).rejects.toThrow(/prometheus answered 500/);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await scopeState(h)).toMatchObject({ startup: { passed: true } });
});

test("an alert that dropped back to pending stays open; a list with a malformed entry closes nothing", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("Q1", "warning"), pAlert("Q2", "warning")];
  await poll(h);
  // Q1 is pending again (still held); Q2 is gone but the answer was not whole.
  h.fakes.alerts = [pAlert("Q1", "warning", { state: "pending" }), { labels: { alertname: 7 } }];
  await poll(h);
  expect(await tasks(h, causeOf("Q1"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, causeOf("Q2"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  h.fakes.alerts = [pAlert("Q1", "warning", { state: "pending" })];
  await poll(h);
  expect(await tasks(h, causeOf("Q1"))).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, causeOf("Q2"))).toEqual([{ status: "done", agent: "chief-of-staff" }]);
});

test("the alerts source declares a valid table and lists prometheus's firing alerts, retiring the cleared ones", async () => {
  h = await monitoringWorld();
  const decl = (await call(h, "source:alerts.decl", {}, false)) as { decl: unknown };
  expect(validateDecl(decl.decl)).toMatchObject({ name: "alerts", tables: [{ name: "alert", requiredBy: ["monitoring"], announce: { kind: "monitoring.alert" } }] });
  expect(await call(h, "source:alerts.scopes", { account: "default" })).toEqual([{ scope: "alertmanager", retire: "keep", requiredBy: ["monitoring"] }]);
  h.fakes.alerts = [pAlert("A1", "critical"), pAlert("A2", "warning", { state: "pending" })];
  const got = (await poll(h)) as { page: { items: Record<string, unknown>[]; done: boolean; next: { kind: string } } };
  expect(got.page.done).toBe(true);
  expect(got.page.next.kind).toBe("time");
  const rows = got.page.items.flatMap((i) => (i.row ? [i.row] : []));
  expect(rows).toMatchObject([{ fingerprint: causeOf("A1", "critical").slice(6), status: "firing", severity: "critical", alertname: "A1", ends_at: null, starts_at: "2026-12-06T10:00:00.000Z" }]);
  const replace = got.page.items.find((i) => i.replace)?.replace;
  expect(replace).toEqual({ table: "alert", where: { source: "alertmanager" }, keys: [expect.objectContaining({ fingerprint: causeOf("A1", "critical").slice(6) })] });
  // Nothing firing: every earlier row retires.
  h.fakes.alerts = [];
  const quiet = (await poll(h)) as { page: { items: Record<string, unknown>[] } };
  expect(quiet.page.items).toEqual([expect.objectContaining({ replace: expect.objectContaining({ keys: [] }) })]);
});

test("an alert's fingerprint is Prometheus's own for its label set, the one its incident already carries", () => {
  // Prometheus's `model.LabelSet.Fingerprint()` of these labels (github.com/prometheus/common v0.62.0), what Alertmanager named it.
  expect(fingerprintOf({ alertname: "Alertr1", severity: "warning", job: "node" })).toBe("c4d6cddef7413b51");
  // No labels hash to FNV-1a's offset basis, as Prometheus's emptyLabelSignature; the names' order does not matter.
  expect(fingerprintOf({})).toBe("cbf29ce484222325");
  expect(fingerprintOf({ b: "2", a: "1" })).toBe(fingerprintOf({ a: "1", b: "2" }));
});

test("the read tools reach only the module's own services", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [pAlert("A1", "warning")];
  expect(await call(h, "tool:monitoring.alerts", {})).toMatchObject([{ alertname: "A1", severity: "warning", since: "2026-12-06T10:00:00.000Z" }]);
  expect(await call(h, "tool:monitoring.prometheus_query", { query: "up == 0" })).toMatchObject({ status: "success" });
  expect(h.fakes.asked.at(-1)).toBe("/api/v1/query?query=up%20%3D%3D%200");
});

test("mcp_grafana_url's default host is the one the release lets mcp-grafana serve (--allowed-hosts)", () => {
  const manifest = Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")) as { settings: { mcp_grafana_url: { default: string } } };
  const pins = JSON.parse(readFileSync(new URL("../../../release-pins.json", import.meta.url), "utf8")) as { foreign: { monitoring: { services: { "mcp-grafana": { entrypoint: string[] } } } } };
  const argv = pins.foreign.monitoring.services["mcp-grafana"].entrypoint;
  const allowed = argv[argv.indexOf("--allowed-hosts") + 1];
  expect(new URL(manifest.settings.mcp_grafana_url.default).host).toBe(allowed ?? "");
});

const alert = (over: Partial<Alert> = {}): Alert => ({
  fingerprint: "f1",
  starts_at: "2026-12-10T00:00:00Z",
  ends_at: null,
  status: "firing",
  alertname: "HostDown",
  severity: "warning",
  summary: "the host is down",
  labels: { alertname: "HostDown", severity: "warning", job: "node" },
  ...over,
});

test("an alert's summary and labels are bounded, so its incident raise never exceeds the body limit", () => {
  const labels = Object.fromEntries([["alertname", "HostDown"], ...Array.from({ length: 100 }, (_, i) => [`label-${i}`, "v".repeat(200)] as [string, string])]);
  const t = taskFor(alert({ summary: "s".repeat(20_000), labels }));
  expect(t.title.length).toBeLessThanOrEqual(200);
  expect(t.body.length).toBeLessThanOrEqual(4_000);
  // The first step survives the cut.
  expect(t.body.endsWith("fix it or hand it to the agent that owns it.")).toBe(true);
});
