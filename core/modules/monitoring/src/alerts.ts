import { clip, isMap } from "@aidenhq/core-sdk";
// Prometheus's firing alerts, as rows of the `alerts` source and as the filing a firing alert owes. Pure: no I/O.
export type Alert = { fingerprint: string; starts_at: string; ends_at: string | null; status: "firing"; alertname: string; severity: string; summary: string; labels: Record<string, string> };

const strings = (v: unknown): Record<string, string> => (isMap(v) ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (typeof x === "string" ? [[k, x]] : []))) : {});

/**
 * The alerts in a `/api/v1/alerts` answer (its `data`): `firing` the ones that fired, `held` the fingerprint of every alert
 * Prometheus holds (pending included). An entry whose labels are not all strings is counted in `skipped`, never guessed.
 */
export function parseAlerts(data: unknown): { firing: Alert[]; held: Set<string>; skipped: number } {
  const entries = isMap(data) && Array.isArray(data.alerts) ? data.alerts : undefined;
  if (!entries) throw new Error("prometheus's alerts answer is not a list");
  const firing: Alert[] = [];
  const held = new Set<string>();
  let skipped = 0;
  for (const raw of entries) {
    const labels = isMap(raw) ? strings(raw.labels) : {};
    const startsAt = isMap(raw) && typeof raw.activeAt === "string" ? Date.parse(raw.activeAt) : NaN;
    if (!isMap(raw) || !isMap(raw.labels) || Object.keys(labels).length !== Object.keys(raw.labels).length || !Number.isFinite(startsAt)) {
      skipped++;
      continue;
    }
    const fingerprint = fingerprintOf(labels);
    held.add(fingerprint);
    if (raw.state !== "firing") continue;
    firing.push({ fingerprint, starts_at: new Date(startsAt).toISOString(), ends_at: null, status: "firing", alertname: labels.alertname ?? "alert", severity: labels.severity ?? "warning", summary: strings(raw.annotations).summary ?? "", labels });
  }
  return { firing, held, skipped };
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
 * Prometheus's fingerprint of a label set (`model.LabelSet.Fingerprint`, as `%016x`, the one Alertmanager gave an alert): FNV-1a 64 over the names in
 * order, each name and value followed by a 0xff byte. The identity of an alert's incident.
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
