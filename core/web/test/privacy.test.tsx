// Settings › Privacy: the telemetry switch, the one state line for each way telemetry can be (sending, off here by the environment,
// off by the setting, not available) and the exact next batch under "What we send".
import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { SettingsView } from "../src/Settings";
import { stateLine } from "../src/Privacy";
import { answer, fakeEvents, mountNode, settle, stubApi } from "./render";

type State = { on: boolean; off_reason: "env" | "setting" | "no_updater" | null; last: { at: string; ok: boolean } | null; preview: unknown };
const BATCH = {
  v: 1, install_id: "0b9f6f0e-2a2c-4d6b-9d52-1f3e0a7a7c11", producer: "kernel", release: "core-2026.12.05", sent_at: "2026-12-12T08:00:00.000Z",
  env: { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 27, host_kind: "server", exposure: "tailscale", install_age_days: 30, tz_offset_min: 240 },
  events: [{ id: "a".repeat(32), at: "2026-12-12T07:00:00.000Z", kind: "connection.transition", connection: "slack", module: "slack", scope: "connection", from: "connected", to: "problem", reason: "unauthorized", down_s: null }],
};
const ROW = { key: "setting:telemetry", subject: { kind: "setting", key: "telemetry" }, value: "on", default: "on", rev: 1, overridden: false, active: true, decl: { title: "Product telemetry", doc: "Send counts.", values: ["on", "off"] } };

async function mount(state: State, value = "on") {
  stubApi((path) => {
    if (path.startsWith("/api/settings?")) return answer({ rows: [{ ...ROW, value }], revisions: [] });
    if (path === "/api/settings/telemetry") return answer(state);
    if (path === "/api/session") return answer({ user: "u1", name: "Alex", role: "owner", ready: true, login: "password" });
    if (path === "/api/board") return answer({ assignees: [], timezone: "UTC" });
    return undefined;
  });
  fakeEvents();
  const el = await mountNode(createElement(SettingsView, { cat: "privacy" }));
  await settle();
  return el;
}
const toggles = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>(".ui-seg button")];

describe("Settings › Privacy", () => {
  it("says it is sending, when it last did, and shows the next batch exactly as it would go", async () => {
    const el = await mount({ on: true, off_reason: null, last: { at: new Date(Date.now() - 5 * 60_000).toISOString(), ok: true }, preview: BATCH });
    expect(el.textContent).toContain("Sending. Last sent 5m ago.");
    expect(toggles(el).every((b) => !b.disabled)).toBe(true);
    expect(el.textContent).toContain("What we send");
    expect(el.querySelector("pre")?.textContent).toBe(JSON.stringify(BATCH, null, 2));
    expect(el.querySelector("pre")?.textContent).toContain("connection.transition");
  });

  it("is plain when nothing was sent, when the last send failed and when nothing is waiting", async () => {
    expect(stateLine({ on: true, off_reason: null, last: null, preview: null })).toBe("Sending. Nothing sent yet.");
    expect(stateLine({ on: true, off_reason: null, last: { at: "2026-12-12T08:00:00Z", ok: false }, preview: null })).toBe("Sending. The last send didn't go through; it retries by itself.");
    const el = await mount({ on: true, off_reason: null, last: null, preview: null });
    expect(el.textContent).toContain("Nothing is waiting to be sent.");
    expect(el.querySelector("pre")).toBeNull();
  });

  it("locks the switch and says why when the server's environment turns it off", async () => {
    const el = await mount({ on: false, off_reason: "env", last: null, preview: null });
    expect(el.textContent).toContain("Off on this server (DO_NOT_TRACK or AIDENHQ_TELEMETRY is set), so the setting has no effect.");
    expect(toggles(el).length).toBe(2);
    expect(toggles(el).every((b) => b.disabled)).toBe(true);
    expect(el.textContent).not.toContain("What we send");
  });

  it("says Off for the setting and Not available without an updater", async () => {
    const off = await mount({ on: false, off_reason: "setting", last: null, preview: null }, "off");
    expect(off.querySelector("[role=status]")?.textContent).toBe("Off.");
    expect(toggles(off).every((b) => !b.disabled)).toBe(true);
    expect(off.textContent).not.toContain("What we send");
    expect(stateLine({ on: false, off_reason: "no_updater", last: null, preview: null })).toBe("Not available on this install.");
  });
});
