// Report a problem (Settings › Privacy): the note, then the exact bundle the kernel holds, then Send, which names only that held
// bundle; and the Board's action timings, counted by the catalogue's names only.
import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { SettingsView } from "../src/Settings";
import { bucketOf, resetBoardHealthForTest, takeCounts } from "../src/board-health";
import { api } from "../src/kernel";
import { answer, fakeEvents, mountNode, settle, stubApi } from "./render";

const REPORT = {
  v: 1, id: "b".repeat(32), install_id: "0b9f6f0e-2a2c-4d6b-9d52-1f3e0a7a7c11", release: "core-2026.12.13", sent_at: "2026-12-13T08:00:00.000Z",
  env: { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 27, host_kind: "server", exposure: "tailscale", install_age_days: 30, tz_offset_min: 240 },
  telemetry: "on", connections: [{ connection: "slack", module: "slack", status: "problem", reason: "timeout" }],
  update: { running: "core-2026.12.13", phase: "good", failed_step: null, failed_release: null, auto_update: true },
  liveness: { uptime_s: 5321, runs_running: 2, wake_wait_s: null }, note: "Slack keeps showing Reconnect.",
};
const ROW = { key: "setting:telemetry", subject: { kind: "setting", key: "telemetry" }, value: "on", default: "on", rev: 1, overridden: false, active: true, decl: { title: "Product telemetry", doc: "Send counts.", values: ["on", "off"] } };

afterEach(() => resetBoardHealthForTest());

async function mount(sendStatus = 200) {
  location.hash = "#/settings/privacy?report";
  const sent = stubApi((path, method) => {
    if (path.startsWith("/api/settings?")) return answer({ rows: [ROW], revisions: [] });
    if (path === "/api/settings/telemetry") return answer({ on: true, off_reason: null, last: null, preview: null });
    if (path === "/api/settings/telemetry/report/preview" && method === "POST") return answer({ id: REPORT.id, report: REPORT });
    if (path === "/api/settings/telemetry/report" && method === "POST") return sendStatus === 200 ? answer({ ok: true }) : answer({ code: "send_failed", why: "The AidenHQ team's server didn't answer. Try again in a moment." }, sendStatus);
    if (path === "/api/session") return answer({ user: "u1", name: "Alex", role: "owner", ready: true, login: "password" });
    if (path === "/api/board") return answer({ assignees: [], timezone: "UTC" });
    return undefined;
  });
  fakeEvents();
  const el = await mountNode(createElement(SettingsView, { cat: "privacy" }));
  await settle();
  return { el, sent };
}
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
const click = (label: string) => act(async () => button(label)!.click());

describe("Report a problem", () => {
  it("shows the note, then the exact held report, and sends only its id", async () => {
    const { el, sent } = await mount();
    expect(el.textContent).toContain("Report a problem");
    const note = document.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Slack keeps showing Reconnect.");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Review report");
    await settle();
    expect(sent.find((s) => s.path.endsWith("/report/preview"))?.body).toEqual({ note: "Slack keeps showing Reconnect." });
    expect(document.querySelector("pre[aria-label='The report']")?.textContent).toBe(JSON.stringify(REPORT, null, 2));
    await click("Send report");
    await settle();
    expect(sent.find((s) => s.path === "/api/settings/telemetry/report")?.body).toEqual({ id: REPORT.id });
    expect(document.body.textContent).toContain("Thanks. The team reads every report.");
  });

  it("says why a send failed and keeps the review open", async () => {
    await mount(422);
    await click("Review report");
    await settle();
    await click("Send report");
    await settle();
    expect(document.querySelector("[role=alert]")?.textContent).toBe("The AidenHQ team's server didn't answer. Try again in a moment.");
    expect(button("Send report")).toBeDefined();
  });
});

describe("Board health", () => {
  it("buckets latency by the contract's bounds", () => {
    expect([0, 100, 101, 999, 10_000, 10_001].map(bucketOf)).toEqual([0, 0, 1, 3, 6, 7]);
  });

  it("times catalogued routes by outcome and leaves every other route alone", async () => {
    stubApi((path, method) => {
      if (path === "/api/home") return answer({});
      if (path === "/api/decisions/d1/decide" && method === "POST") return answer({ code: "already_decided", why: "Already decided." }, 409);
      if (path === "/api/agents/aiden/chat" && method === "POST") return answer({ code: "boom", why: "x" }, 500);
      if (path === "/api/tasks/t1/close" && method === "POST") return new Response("<html>bad gateway</html>", { status: 502 });
      if (path === "/api/fleet") return answer({});
      return undefined;
    });
    await api("GET /api/home");
    await api("POST /api/decisions/:id/decide", { params: { id: "d1" }, input: { verdict: "approve" } } as never).catch(() => undefined);
    await api("POST /api/agents/:key/chat", { params: { key: "aiden" }, input: { text: "Fire Bob" } } as never).catch(() => undefined);
    // A gateway's 5xx on a write: the person is told it may have landed; telemetry counts it as failed.
    await api("POST /api/tasks/:id/close", { params: { id: "t1" }, input: {} } as never).catch(() => undefined);
    const c = takeCounts();
    expect(c?.actions.map((a) => [a.action, a.outcomes])).toEqual([
      ["home.load", { ok: 1 }],
      ["approval.decide", { refused: 1 }],
      ["chat.send", { failed: 1 }],
      ["task.close", { failed: 1 }],
    ]);
    expect(c?.age_s).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(c)).not.toContain("Fire Bob");
    expect(JSON.stringify(c)).not.toContain("d1");
    expect(takeCounts()).toBeNull();
  });
});
