// The Modules list and a module's page (web/src/Modules.tsx, ModulePage.tsx): a connected module sign-in shows Reconnect in
// its action slot beside the on/off switch, and on its page, while the module still reads On; where its service
// offers scopes the control reads Change access.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ModulePage } from "../../web/src/ModulePage";
import { ModulesView } from "../../web/src/Modules";
import { forgetFlows } from "../../web/src/SetupButton";
import type { ConnectionsData } from "../../web/src/connections";
import type { ModuleDetail, ModuleRow } from "../../web/src/types";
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

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  forgetFlows();
  unstubAllGlobals();
  vi.restoreAllMocks();
});
const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
};
const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

const since = "2026-12-03T00:00:00.000Z";
const mod: ModuleRow = {
  name: "lightdash", id: "lightdash", title: "Lightdash", browse: false, description: "Dashboards and metrics.", agents: [], requires: [], marketplace: "official", tier: "official", state: "on",
  neededBy: [], connections: ["lightdash"], routines: [], apps: [], settings: {}, revision: null, pinned: null, builds: [], rebuilt: null, source: null, setup: null,
};
// A connected module sign-in still answering its health check (an `ok` sign-in, its probe ok): what Settings shows connected.
const connections = (offer?: boolean): ConnectionsData => ({
  compiled: true, sources: [], sourcesError: false,
  connections: [{ name: "lightdash", module: "lightdash", kind: "connection", transport: "http example.test", tools: { read: 1, write: 1 }, grants: [], setup: null, probe: { ok: true, checkedAt: since }, signIn: { id: "lightdash", state: "ok", configured: true, since, ...(offer ? { offer } : {}) } }],
});
const detail = (): ModuleDetail => ({ module: mod, agents: [], ongoing: [], authority: { connections: ["lightdash"], writes: [], secrets: [], prompts: [], readme: null }, neededBy: [], requires: [] });

async function mount(conns: ConnectionsData, page: "modules" | "module") {
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/modules") return json({ modules: [mod], advisories: [] });
    if (path.startsWith("/api/modules/browse")) return json({ modules: [] });
    if (path === "/api/settings/changes") return json({ changes: [] });
    if (path.startsWith("/api/settings/connections")) return json(conns);
    if (path === "/api/setup-flows") return json({ flows: [], board_url: "http://localhost:3121" });
    if (path === "/api/marketplaces") return json({ marketplaces: [] });
    if (path === "/api/modules/lightdash") return json(detail());
    return json({ error: `no route ${path}` });
  }));
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  const view = page === "modules" ? createElement(ModulesView, { onSignIn: () => {}, can: { signIn: true } }) : createElement(ModulePage, { name: "lightdash", tab: "overview", go: () => {}, onSignIn: () => {}, can: { signIn: true } });
  await act(async () => root!.render(view));
  await settle();
  return el;
}

const buttons = (el: HTMLElement) => [...el.querySelectorAll("button")].map((b) => b.textContent);
const switches = (el: HTMLElement) => [...el.querySelectorAll('[role="switch"]')];

describe("a connected module's Reconnect", () => {
  it("shows Reconnect on the Modules tile beside its on/off switch, and the module still reads On", async () => {
    const el = await mount(connections(), "modules");
    // The control sits beside the switch, not instead of it: both are offered, and the module reads On, not Not connected.
    expect(buttons(el)).toContain("Reconnect");
    expect(switches(el)).toHaveLength(1);
    expect(el.textContent).toContain("On");
    expect(el.textContent).not.toContain("Not connected");
  });

  it("labels it Change access where the service offers scopes", async () => {
    const el = await mount(connections(true), "modules");
    expect(buttons(el)).toContain("Change access");
    expect(buttons(el)).not.toContain("Reconnect");
    expect(switches(el)).toHaveLength(1);
    expect(el.textContent).toContain("On");
  });

  it("shows Reconnect on the module page's header action while its status stays On", async () => {
    const el = await mount(connections(), "module");
    expect(buttons(el)).toContain("Reconnect");
    expect(el.querySelector("h1")?.textContent).toBe("Lightdash");
    expect(el.textContent).toContain("On");
    expect(el.textContent).not.toContain("Not connected");
  });

  it("labels the module page's control Change access where the service offers scopes", async () => {
    const el = await mount(connections(true), "module");
    expect(buttons(el)).toContain("Change access");
    expect(el.textContent).toContain("On");
  });
});
