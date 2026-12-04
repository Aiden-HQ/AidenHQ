// Settings > Updates' banner (web/src/Settings.tsx): a failed main-commit move is identified by its commit, never as the
// release the instance follows not installing — that release is installed, and the commit is what waits to be re-applied.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SettingsView } from "../../web/src/Settings";
import type { Session } from "../../web/src/api";
import type { SettingsData, UpdatesData } from "../../web/src/types";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static readonly CLOSED = 2;
  readyState = 0;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  addEventListener() {}
  close() {}
}

const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const admin: Session = { mode: "lan", account: { id: "u1", email: "alex@example.com", name: "Alex", role: "admin", owner: true } };

const RELEASE = "2026.11.29.4";
const PIN = "9f3c1a7e5b20d4c8a1f6e2b9d7c3a5e8f1b4d6c2";
const ROLLED_BACK = "c71d08b4e92f3a6c5d1e8b7f2a4c9d0e6b3f5a17";

const settingsWith = (updates: UpdatesData): SettingsData => ({
  compiled: true, owner: { name: "Alex" }, instance: { product: ROLLED_BACK, instance: null, lastChangeAt: null, boardTimezone: "UTC", node: "v22" },
  settings: [{ key: "auto_update", module: "kernel", value: "on", set: true, known: true }],
  agents: [], choices: { heartbeatHours: [], models: [] }, skills: { available: [], everyAgent: [] }, approvals: { pending: 0 }, updates, channels: [],
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

const mount = async (updates: UpdatesData) => {
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/settings") return json(settingsWith(updates));
    if (path.startsWith("/api/settings/changes")) return json({ changes: [] });
    if (path.startsWith("/api/settings/connections")) return json({ compiled: true, connections: [], sources: [], sourcesError: false });
    return json({ error: `no route ${path}` });
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(SettingsView, { cat: "updates", mobile: false, session: admin, go: () => {}, onSignIn: () => {}, can: { signIn: true } })));
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  return el;
};

describe("Settings > Updates' banner", () => {
  it("names a failed main-commit move by its commit, not as the release it moved from not installing", async () => {
    const el = await mount({
      current: { name: RELEASE, product: PIN }, running: { name: null, product: ROLLED_BACK, generation: 412 }, differs: true,
      auto: true, timezone: "Asia/Dubai", checkedAt: new Date().toISOString(), available: null, error: null,
      last: { release: PIN, outcome: "failed", why: "the health check failed", at: new Date().toISOString(), by: "owner" },
    });
    const banner = el.querySelector(".ui-banner-warn")!;
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain(`main commit ${PIN.slice(0, 12)} didn't install`);
    expect(banner.textContent).not.toContain(`${RELEASE} didn't install`);
    expect([...banner.querySelectorAll("a")].map((a) => a.textContent)).toContain(`Re-apply main commit ${PIN.slice(0, 12)}`);
  });

  it("still says the release didn't install when the release's own apply failed", async () => {
    const el = await mount({
      current: { name: RELEASE, product: PIN }, running: { name: null, product: ROLLED_BACK, generation: 412 }, differs: true,
      auto: true, timezone: "Asia/Dubai", checkedAt: new Date().toISOString(), available: null, error: null,
      last: { release: RELEASE, outcome: "failed", why: "the health check failed", at: new Date().toISOString(), by: "auto-update" },
    });
    const banner = el.querySelector(".ui-banner-warn")!;
    expect(banner.textContent).toContain(`${RELEASE} didn't install`);
  });
});
