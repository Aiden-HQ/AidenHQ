import { text, clip, isMap } from "@aidenhq/core-sdk";
// Alertmanager's active alerts, as rows of the `alerts` source and as the filing a delivered alert owes. Pure: no I/O.
export type Alert = { fingerprint: string; starts_at: string; ends_at: string | null; status: "firing" | "suppressed"; alertname: string; severity: string; summary: string; labels: Record<string, string> };

const strings = (v: unknown): Record<string, string> => (isMap(v) ? Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (typeof x === "string" ? [[k, x]] : []))) : {});
const iso = (v: unknown): string | null => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  // Alertmanager writes 0001-01-01 for "no end yet".
  return Number.isFinite(t) && t > Date.parse("2000-01-01") ? new Date(t).toISOString() : null;
};

/** The alerts in an `/api/v2/alerts` answer; an entry with no fingerprint or start is skipped, never guessed. */
export function parseAlerts(body: unknown): Alert[] {
  if (!Array.isArray(body)) throw new Error("alertmanager's alerts answer is not a list");
  return body.flatMap((raw) => {
    if (!isMap(raw)) return [];
    const labels = strings(raw.labels);
    const startsAt = iso(raw.startsAt);
    const fingerprint = text(raw.fingerprint);
    if (!fingerprint || !startsAt) return [];
    const state = isMap(raw.status) ? text(raw.status.state) : "active";
    return [{ fingerprint, starts_at: startsAt, ends_at: iso(raw.endsAt), status: state === "active" ? "firing" : "suppressed", alertname: labels.alertname ?? "alert", severity: labels.severity ?? "warning", summary: strings(raw.annotations).summary ?? "", labels }];
  });
}

/** The key a task and the `filed` row share: one alert instance (a refire has a new start). */
export const alertKey = (a: Pick<Alert, "fingerprint" | "starts_at">): string => `${a.fingerprint}:${a.starts_at}`;

export const isCritical = (a: Pick<Alert, "severity">): boolean => a.severity === "critical";


/** `resolves`: Alertmanager's own alert, whose task closes itself when it resolves (an updater alert's does not). */
export function taskFor(a: Alert, resolves: boolean): { title: string; body: string } {
  const what = a.summary || a.alertname;
  const labels = Object.entries(a.labels).filter(([k]) => k !== "alertname" && k !== "severity").map(([k, v]) => `${k}=${v}`).join(", ");
  return {
    title: clip(`Alert (${a.severity}): ${what}`, 200),
    body: [`${what}`, `Alert ${a.alertname}, severity ${a.severity}, firing since ${a.starts_at}.`, labels ? `Labels: ${labels}.` : "", `Find the cause with the host's metrics (prometheus_query), fix it or hand it to the agent that owns it. ${resolves ? "This task closes itself when Alertmanager reports the alert resolved: do not wait on it or check back." : "Close this task once it has cleared."}`].filter(Boolean).join("\n\n"),
  };
}

export const noticeFor = (a: Alert): string => clip(`${a.summary || a.alertname} (${a.alertname}, critical). A task is open for it.`, 400);
