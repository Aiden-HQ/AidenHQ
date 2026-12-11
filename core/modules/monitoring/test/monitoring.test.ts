import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { validateDecl } from "../../../src/sources/index.ts";
import { fingerprintOf, taskFor, type Alert } from "../src/alerts.ts";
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

const poll = (x: MonitoringWorld) => call(x, "source:alerts.fetch", { account: "default", scope: "alertmanager", from: { since: "2026-12-06T09:00:00.000Z" }, mode: "live" });
// The incident tasks for one alert's fingerprint (or the pipeline), oldest first.
const tasks = async (x: MonitoringWorld, cause: string) =>
  (await x.db.owner.pool.query("select t.status, a.key as agent from core.tasks t join core.task_markers m on m.task_id = t.id left join core.agents a on a.id = t.assignee_agent_id where m.marker = $1 order by t.number", [`incident:monitoring|${cause}`])).rows;
const pages = async (x: MonitoringWorld) => (await x.db.owner.pool.query("select count(*)::int as n from events.log where kind = 'notice.owner' and body->>'kind' = 'alert'")).rows[0]?.n;

test("a firing alert is one incident for the fleet, a critical one pages once, and polling again files nothing more", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [amAlert("w1", "warning"), amAlert("c1", "critical"), amAlert("s1", "critical", { status: { state: "suppressed", silencedBy: ["x"], inhibitedBy: [] } })];
  await poll(h);
  await poll(h);
  expect(await tasks(h, "alert:w1")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, "alert:c1")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  // A silenced alert is the owner's choice to hear nothing.
  expect(await tasks(h, "alert:s1")).toEqual([]);
  expect(await pages(h)).toBe(1);
});

test("an alert that went away while Prometheus cannot vouch for it stays open; once it can, the alert closes", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [amAlert("g1", "warning")];
  await poll(h);
  // Gone from Alertmanager because a scrape target died, not because it cleared: nothing closes, and the pipeline is its own incident.
  h.fakes.alerts = [];
  h.fakes.healthy = false;
  await poll(h);
  await poll(h);
  expect(await tasks(h, "alert:g1")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  // Scraping and evaluating again, Prometheus vouches: the pipeline and the alert both close on that evidence.
  h.fakes.healthy = true;
  await poll(h);
  expect(await tasks(h, "monitoring:pipeline")).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  expect(await tasks(h, "alert:g1")).toEqual([{ status: "done", agent: "chief-of-staff" }]);
  // Firing again is a new incident, not the closed one.
  h.fakes.alerts = [amAlert("g1", "warning")];
  await poll(h);
  expect((await tasks(h, "alert:g1")).map((t) => t.status)).toEqual(["done", "open"]);
});

test("an alert Alertmanager lost while Prometheus still fires it stays open", async () => {
  h = await monitoringWorld();
  const labels = { alertname: "Alertr1", severity: "warning", job: "node" };
  // Prometheus's own `model.LabelSet.Fingerprint()` of these labels (github.com/prometheus/common v0.62.0), what Alertmanager names it.
  expect(fingerprintOf(labels)).toBe("c4d6cddef7413b51");
  h.fakes.alerts = [amAlert("c4d6cddef7413b51", "warning", { labels })];
  await poll(h);
  // Alertmanager restarted and holds nothing yet; Prometheus still fires the rule with the same labels.
  h.fakes.alerts = [];
  h.fakes.firing = [{ alertname: "Alertr1", severity: "warning", job: "node" }];
  await poll(h);
  expect(await tasks(h, `alert:${fingerprintOf(labels)}`)).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  // Another rule firing is not this alert.
  h.fakes.firing = [{ alertname: "Other", severity: "warning", job: "node" }];
  await poll(h);
  expect(await tasks(h, `alert:${fingerprintOf(labels)}`)).toEqual([{ status: "done", agent: "chief-of-staff" }]);
});

test("an alert still held silenced, or a list Alertmanager answered with a malformed entry, closes nothing", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [amAlert("q1", "warning"), amAlert("q2", "warning")];
  await poll(h);
  // q1 silenced after it fired is still active, only unheard; q2 is gone but the answer was not whole.
  h.fakes.alerts = [amAlert("q1", "warning", { status: { state: "suppressed", silencedBy: ["x"], inhibitedBy: [] } }), { nonsense: true }];
  await poll(h);
  expect(await tasks(h, "alert:q1")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, "alert:q2")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  h.fakes.alerts = [amAlert("q1", "warning", { status: { state: "suppressed", silencedBy: ["x"], inhibitedBy: [] } })];
  await poll(h);
  expect(await tasks(h, "alert:q1")).toEqual([{ status: "open", agent: "chief-of-staff" }]);
  expect(await tasks(h, "alert:q2")).toEqual([{ status: "done", agent: "chief-of-staff" }]);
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

test("an alert's fingerprint is Alertmanager's own for its label set", () => {
  // No labels hash to FNV-1a's offset basis, as Prometheus's emptyLabelSignature; the names' order does not matter.
  expect(fingerprintOf({})).toBe("cbf29ce484222325");
  expect(fingerprintOf({ b: "2", a: "1" })).toBe(fingerprintOf({ a: "1", b: "2" }));
});

test("the read tools reach only the module's own services", async () => {
  h = await monitoringWorld();
  h.fakes.alerts = [amAlert("a1", "warning")];
  expect(await call(h, "tool:monitoring.alerts", {})).toMatchObject([{ alertname: "Alerta1", severity: "warning", since: "2026-12-06T10:00:00.000Z" }]);
  expect(await call(h, "tool:monitoring.prometheus_query", { query: "up == 0" })).toMatchObject({ status: "success" });
  expect(h.fakes.asked.at(-1)).toBe("/api/v1/query?query=up%20%3D%3D%200");
});

test("mcp_grafana_url's default host is the one the release lets mcp-grafana serve (--allowed-hosts)", () => {
  const manifest = parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")) as { settings: { mcp_grafana_url: { default: string } } };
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
