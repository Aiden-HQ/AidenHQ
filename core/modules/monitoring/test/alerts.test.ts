import { expect, test } from "bun:test";
import { taskFor, type Alert } from "../src/alerts.ts";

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
