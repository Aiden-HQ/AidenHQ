import { defineModule, str, type HostApi } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import { alertKey, isCritical, noticeFor, parseAlerts, taskFor, type Alert } from "./alerts.ts";

// The monitoring module's worker: the `alerts` source (Alertmanager polled through the module's own service), the
// subscriber that files one task per alert for the fleet's operator (the Fleet Steward while a module provides fleet_ops,
// else Aiden), and the three read tools. It holds no credential.
const AGENT = "chief-of-staff";
const SOURCE = "alerts";
const SCOPE = "alertmanager";
const EVERY_MS = 60_000;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const DECL = {
  name: SOURCE,
  tables: [
    {
      name: "alert",
      key: ["source", "fingerprint", "starts_at"],
      cols: { source: "text", fingerprint: "text", starts_at: "timestamptz", ends_at: "timestamptz", status: "text", alertname: "text", severity: "text", summary: "text", labels: "jsonb" },
      tracked: ["status"],
      announce: { kind: "monitoring.alert", resource: "alertname" },
      requiredBy: ["monitoring"],
    },
  ],
  cursor: "time",
  historyDays: 0,
  everyMs: EVERY_MS,
};

async function active(ctx: HostApi): Promise<Alert[]> {
  const res = await ctx.services.call("alertmanager", { path: "/api/v2/alerts?active=true&silenced=false&inhibited=false&unprocessed=false" });
  if (res.status !== 200) throw new Error(`alertmanager answered ${res.status}`);
  return parseAlerts(JSON.parse(res.body));
}

const row = (a: Alert) => ({ source: SCOPE, fingerprint: a.fingerprint, starts_at: a.starts_at, ends_at: a.ends_at, status: a.status, alertname: a.alertname, severity: a.severity, summary: a.summary, labels: a.labels });

// A complete list each pass: every alert still firing, and a `replace` that retires the rows of alerts that cleared.
async function fetchAlerts(ctx: HostApi) {
  const now = new Date().toISOString();
  const alerts = await active(ctx);
  const items = alerts.map((a) => ({ at: now, table: "alert", row: row(a) }));
  return {
    page: {
      items: [...items, { at: now, replace: { table: "alert", where: { source: SCOPE }, keys: alerts.map((a) => ({ source: SCOPE, fingerprint: a.fingerprint, starts_at: a.starts_at })) } }],
      done: true,
      next: { kind: "time", high: now },
    },
  };
}

const source = (rest: string, input: unknown, ctx: HostApi): unknown => {
  const op = rest.slice(rest.indexOf(".") + 1);
  if (op === "decl") return { decl: DECL, listen: false };
  if (op === "scopes") return [{ scope: SCOPE, retire: "keep", requiredBy: ["monitoring"] }];
  if (op === "start") {
    const since = isMap(input) && typeof input.since === "string" && input.since !== "now" ? input.since : new Date().toISOString();
    return { kind: "time", high: since };
  }
  if (op === "fetch") return fetchAlerts(ctx);
  throw new Error(`monitoring has no source op ${op}`);
};

type Delivered = { position: string; body: unknown };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string";


function alertOf(e: Delivered): Alert | undefined {
  const body = isMap(e.body) ? e.body : {};
  const d = isMap(body.data) ? body.data : {};
  const fingerprint = str(d.fingerprint);
  const startsAt = str(d.starts_at);
  const alertname = str(d.alertname);
  const severity = str(d.severity);
  if (!fingerprint || !startsAt || !alertname || !severity || (d.status !== "firing" && d.status !== "suppressed")) return undefined;
  const labels = isMap(d.labels) ? Object.fromEntries(Object.entries(d.labels).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : []))) : {};
  return { fingerprint, starts_at: startsAt, ends_at: str(d.ends_at) ?? null, status: d.status, alertname, severity, summary: typeof d.summary === "string" ? d.summary : "", labels };
}

/** One task per firing alert, and one owner notice for a critical one, each keyed to the event that announced it. */
async function onAlert(input: unknown, ctx: HostApi) {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  return ctx.db.tx(async ({ query }) => {
    const out: Record<string, unknown>[] = [];
    for (const e of events) {
      // A position already delivered returns the effects it returned before (rows and effects commit together).
      const prior = (await query("select effects from deliveries where position = $1", [e.position])).rows[0];
      if (prior) {
        out.push(...(Array.isArray(prior.effects) ? prior.effects.filter(isMap) : []));
        continue;
      }
      const mine: Record<string, unknown>[] = [];
      const a = alertOf(e);
      // A suppressed (silenced or inhibited) alert is the owner's own choice to hear nothing.
      if (a && a.status === "firing") {
        const key = alertKey(a);
        const claimed = await query("insert into filed (alert, critical) values ($1, $2) on conflict (alert) do nothing returning alert", [key, isCritical(a)]);
        if (claimed.rowCount) {
          const t = taskFor(a);
          mine.push({ position: e.position, kind: "create_task", agent: AGENT, prefer: "fleet_ops", title: t.title, body: t.body, markers: [`alert:${key}`] });
          if (isCritical(a)) mine.push({ position: e.position, kind: "call", connection: "core", tool: "notify", args: { text: noticeFor(a), urgency: "high" } });
        }
      }
      await query("insert into deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(mine)]);
      out.push(...mine);
    }
    return out;
  });
}

/** One task for the fleet's operator per stopped host service (the kernel's `host.alert`), and an owner notice for a core service. */
async function onHostAlert(input: unknown, ctx: HostApi) {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  return ctx.db.tx(async ({ query }) => {
    const out: Record<string, unknown>[] = [];
    for (const e of events) {
      const prior = (await query("select effects from deliveries where position = $1", [e.position])).rows[0];
      if (prior) {
        out.push(...(Array.isArray(prior.effects) ? prior.effects.filter(isMap) : []));
        continue;
      }
      const mine: Record<string, unknown>[] = [];
      const body = isMap(e.body) ? e.body : {};
      const id = str(body.id);
      const text = str(body.text);
      const at = str(body.at) ?? e.position;
      if (id && text) {
        const a: Alert = { fingerprint: id, starts_at: at, ends_at: null, status: "firing", alertname: "HostServiceDown", severity: body.severity === "critical" ? "critical" : "warning", summary: text, labels: {} };
        const key = `host:${alertKey(a)}`;
        const claimed = await query("insert into filed (alert, critical) values ($1, $2) on conflict (alert) do nothing returning alert", [key, isCritical(a)]);
        if (claimed.rowCount) {
          const t = taskFor(a);
          mine.push({ position: e.position, kind: "create_task", agent: AGENT, prefer: "fleet_ops", title: t.title, body: t.body, markers: [`alert:${key}`] });
          if (isCritical(a)) mine.push({ position: e.position, kind: "call", connection: "core", tool: "notify", args: { text: noticeFor(a), urgency: "high" } });
        }
      }
      await query("insert into deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(mine)]);
      out.push(...mine);
    }
    return out;
  });
}

export default defineModule({
  tools: {
    monitoring: {
      alerts: async (_input, ctx) => (await active(ctx)).map((a) => ({ alertname: a.alertname, severity: a.severity, since: a.starts_at, summary: a.summary, labels: a.labels })),
      prometheus_query: async (input, ctx) => {
        const query = isMap(input) && typeof input.query === "string" ? input.query : "";
        if (!query || query.length > 2000) throw new Error("query is a PromQL expression of at most 2000 characters");
        const res = await ctx.services.call("prometheus", { path: `/api/v1/query?query=${encodeURIComponent(query)}` });
        if (res.status !== 200) throw new Error(`prometheus answered ${res.status}: ${res.body.slice(0, 300)}`);
        return JSON.parse(res.body);
      },
    },
  },
  ops: {
    legacy_import: legacyImport,
    source,
    subscriber: (rest, input, ctx) => {
      if (rest === "monitoring.on_host_alert") return onHostAlert(input, ctx);
      if (rest !== "monitoring.on_alert") throw new Error(`monitoring has no subscriber ${rest}`);
      return onAlert(input, ctx);
    },
  },
});
