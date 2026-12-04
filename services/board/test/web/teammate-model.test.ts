// A teammate's Model card (web/src/Teammate.tsx): its current model in short form, and a Change link to the existing
// Settings → Model editor; an agent without its own model says so rather than showing a blank.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TeammateView } from "../../web/src/Teammate";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sources: FakeEventSource[] = [];
class FakeEventSource {
  static readonly CLOSED = 2;
  readyState = 0;
  onerror: (() => void) | null = null;
  listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(readonly url: string) {
    sources.push(this);
  }
  addEventListener(name: string, h: (e: MessageEvent) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), h]);
  }
  close() {}
}

const settings = {
  compiled: true, owner: { name: "Alex" }, instance: { product: "p", lastChange: "x", boardTimezone: "UTC" },
  settings: [], agents: [], choices: { heartbeatHours: [], models: [] }, approvals: { pending: 0 }, updates: null,
};

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
let rosterFetches = 0;

/** Sends one server event to every open stream, as the board's /api/events would. */
const emit = async (name: string) => {
  for (const s of sources) for (const h of s.listeners.get(name) ?? []) h(new MessageEvent(name, { data: "{}" }));
  await act(async () => void (await new Promise((r) => setTimeout(r, 350))));
};

const mount = async (model: string | null) => {
  const roster = [
    {
      id: "a1", key: "iris", name: "Iris", title: "App builder", system: false,
      department: { id: "eng", name: "Engineering", order: 0 },
      teammate: { job: "App builder", sample: "Build me an app", staff: [], controls: [], face: null },
      model, reportsTo: null, state: "idle", running: 0, queued: 0, workingSince: null, schedules: [], lastRunAt: null, lastRunStatus: null,
    },
  ];
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/agents/roster") { rosterFetches++; return json({ roster }); }
    if (path === "/api/settings") return json(settings);
    if (path === "/api/pages") return json({ pages: [] });
    if (path === "/api/modules") return json({ modules: [], advisories: [] });
    if (path === "/api/home") return json({ as_of: "2026-11-27T00:00:00Z", greeting: {}, needs: [], team: [] });
    if (path === "/api/lane") return json({ agents: [] });
    if (path.startsWith("/api/chats")) return json({ chats: [], agents: [], more: false });
    if (path.startsWith("/api/agents/by-key/")) return json({ entries: [] });
    if (/^\/api\/teammates\/[^/]+\/reach$/.test(path)) return json({ rows: [], address: false, bot: false });
    return json({ error: `no route ${path}` });
  }));
  rosterFetches = 0;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(TeammateView, { agentKey: "iris", crew: [], faces: [], prefix: "WOR", go: () => {}, onSignIn: () => {}, toast: () => {}, mobile: true })));
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  return el;
};

const modelCard = (el: HTMLElement) => [...el.querySelectorAll("section")].find((s) => s.querySelector("h2")?.textContent === "Model")!;

describe("a teammate's Model card", () => {
  it("shows the model's short name and links to its settings editor", async () => {
    const el = await mount("openrouter/~deepseek/deepseek-flash-latest");
    const card = modelCard(el);
    expect(card).toBeTruthy();
    expect(card.textContent).toContain("deepseek-flash");
    const change = [...card.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent === "Change")!;
    expect(change).toBeTruthy();
    expect(change.getAttribute("href")).toBe("#/team/agents/iris/settings");
  });

  it("names the default when the agent has no model of its own, and still links to settings", async () => {
    const el = await mount(null);
    const card = modelCard(el);
    expect(card.textContent).toContain("the runner's default");
    const change = [...card.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent === "Change")!;
    expect(change.getAttribute("href")).toBe("#/team/agents/iris/settings");
  });

  it("reads the roster again when fleet state changes, so an applied model change shows", async () => {
    await mount("openrouter/~deepseek/deepseek-flash-latest");
    const before = rosterFetches;
    await emit("fleet");
    expect(rosterFetches).toBeGreaterThan(before);
  });
});
