import { text, clip, isMap } from "@aidenhq/core-sdk";
// Alertmanager's active alerts, as rows of the `alerts` source and as the filing a delivered alert owes. Pure: no I/O.
export type Alert = { fingerprint: string; starts_at: string; ends_at: string | null; status: "firing" | "suppressed"; alertname: string; severity: string; summary: string; labels: Record<string, string> };

const strings = (v: unknown): Record<string, string> => (isMap(v) ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (typeof x === "string" ? [[k, x]] : []))) : {});
const iso = (v: unknown): string | null => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  // Alertmanager writes 0001-01-01 for "no end yet".
  return Number.isFinite(t) && t > Date.parse("2000-01-01") ? new Date(t).toISOString() : null;
};

/** The alerts in an `/api/v2/alerts` answer; an entry with no fingerprint or start is skipped (counted), never guessed. */
export function parseAlerts(body: unknown): { alerts: Alert[]; skipped: number } {
  if (!Array.isArray(body)) throw new Error("alertmanager's alerts answer is not a list");
  const alerts = body.flatMap((raw): Alert[] => {
    if (!isMap(raw)) return [];
    const labels = strings(raw.labels);
    const startsAt = iso(raw.startsAt);
    const fingerprint = text(raw.fingerprint);
    if (!fingerprint || !startsAt) return [];
    const state = isMap(raw.status) ? text(raw.status.state) : "active";
    return [{ fingerprint, starts_at: startsAt, ends_at: iso(raw.endsAt), status: state === "active" ? "firing" : "suppressed", alertname: labels.alertname ?? "alert", severity: labels.severity ?? "warning", summary: strings(raw.annotations).summary ?? "", labels }];
  });
  return { alerts, skipped: body.length - alerts.length };
}

/** The incident's words: what fires, where, and the first step. */
export function taskFor(a: Alert): { title: string; body: string } {
  // A summary and label values are unbounded: hold them to the incident's limits (title 200, body 4000), or one long alert refuses every poll.
  const what = clip(a.summary || a.alertname, 1_000);
  const labels = clip(Object.entries(a.labels).filter(([k]) => k !== "alertname" && k !== "severity").map(([k, v]) => `${k}=${v}`).join(", "), 1_500);
  const body = clip([what, `Alert ${clip(a.alertname, 200)}, severity ${clip(a.severity, 40)}, firing since ${a.starts_at}.`, labels ? `Labels: ${labels}.` : "", "Find the cause with the host's metrics (prometheus_query), fix it or hand it to the agent that owns it."].filter(Boolean).join("\n\n"), 4_000);
  return { title: clip(`Alert (${a.severity}): ${what}`, 200), body };
}


/**
 * Alertmanager's fingerprint of a label set (Prometheus `model.LabelSet.Fingerprint`, as `%016x`): FNV-1a 64 over the names in
 * order, each name and value followed by a 0xff byte. The identity an alert has in Alertmanager and in Prometheus alike.
 */
export function fingerprintOf(labels: Record<string, string>): string {
  const prime = 1099511628211n;
  const mask = (1n << 64n) - 1n;
  let h = 14695981039346656037n;
  const add = (bytes: Uint8Array) => {
    for (const b of bytes) h = ((h ^ BigInt(b)) * prime) & mask;
  };
  const sep = new Uint8Array([255]);
  const enc = new TextEncoder();
  for (const name of Object.keys(labels).sort()) {
    add(enc.encode(name));
    add(sep);
    add(enc.encode(labels[name] ?? ""));
    add(sep);
  }
  return h.toString(16).padStart(16, "0");
}
