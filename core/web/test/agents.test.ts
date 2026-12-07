// The Agents door's people pages on the kernel's Board API: Teammates (Rename and Pause live, with Undo), All agents (Pause every
// agent in one save, Resync on a subscription that fell behind) and Hire (add what is listed, then connect).
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { CrewView } from "../src/Agents";
import { clearCache } from "../src/cache";
import { Hire } from "../src/Hire";
import { TeamView } from "../src/Team";
import { TeammateView } from "../src/Teammate";
import { answer as raw, mountApp, unmountApp } from "./app-fixture";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  clearCache();
  unstubAllGlobals();
});

type Sent = { path: string; method: string; body: any };
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 5))));
};
const agent = (key: string, name: string, over: Record<string, unknown> = {}) => ({
  id: `id-${key}`, key, name, model: "openai/gpt-luna-latest", reportsTo: null, state: "idle", running: 0, queued: 0, workingSince: null, maxParallel: 2, schedules: [], lastRunAt: null, lastRunStatus: null, hasChat: false, ...over,
});
const none = { failed: [], idle: [], behind: [] };
const home = { asOf: "2026-12-07T08:00:00Z", greeting: { needs: 0 }, needs: { total: 0, rows: [] }, waiting: { total: 0, rows: [] }, since: { position: "0", from: "0", clamped: false, total: 0, items: [] }, team: [] };
/** An agent's own page: its fields with the revisions a save is based on. */
const page = (a: ReturnType<typeof agent>, revs: Record<string, number> = {}) => ({
  profile: a, handbook: "", rules: null, grants: [], activity: [], tasks: [], behind: [], chatTask: null,
  settings: ["name", "models", "enabled", "handbook", "rules", "max_parallel"].map((field) => ({ subject: { kind: "agent", agent: a.id, field }, key: `agent:${a.id}:${field}`, value: field === "enabled" ? a.state !== "paused" : a.name, rev: revs[field] ?? 0, overridden: false, active: true })),
});

function kernel(route: (path: string, method: string, body: any) => unknown): Sent[] {
  const sent: Sent[] = [];
  stubGlobal("EventSource", class { addEventListener() {} close() {} });
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    sent.push({ path, method, body });
    const r = route(path, method, body);
    const status = r === undefined ? 404 : 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(r === undefined ? { code: "not_found", why: `unexpected ${method} ${path}` } : r) };
  }));
  return sent;
}
async function mount(node: ReturnType<typeof createElement>) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(node));
  await settle();
  return el;
}
const button = (el: Element, word: string, nth = 0) => [...el.querySelectorAll("button")].filter((b) => b.textContent === word)[nth] as HTMLButtonElement;
const posts = (sent: Sent[], path: string) => sent.filter((s) => s.path === path && s.method === "POST");

describe("Teammates", () => {
  const roster = [agent("chief-of-staff", "Aiden", { hasChat: true }), agent("scout", "Scout", { reportsTo: "id-chief-of-staff" }), agent("rhea", "Rhea", { hasChat: true, state: "paused" })];
  const base = (extra: (p: string, m: string, b: any) => unknown = () => undefined) => (p: string, m: string, b: any) =>
    extra(p, m, b) ??
    (p === "/api/agents" ? { roster, attention: none } : p === "/api/home" ? home : p.startsWith("/api/agents/") ? page(roster.find((a) => `/api/agents/${a.key}` === p) ?? roster[0]!, { name: 7, enabled: 2 }) : undefined);

  it("lists the agents you can talk to, with Hire a teammate as the one primary action", async () => {
    kernel(base());
    const el = await mount(createElement(TeamView, { onSignIn: () => {} }));
    expect(el.textContent).toContain("Aiden");
    expect(el.textContent).toContain("Rhea");
    expect(el.textContent).not.toContain("Scout, ");
    expect(el.textContent).toContain("Behind the scenes: Scout");
    expect(el.textContent).toContain("Paused");
    const primary = el.querySelectorAll("a.btn.primary, button.btn.primary");
    expect([...primary].map((b) => b.textContent)).toEqual(["Hire a teammate"]);
  });

  it("renames at once as an agent subject on the revision its page showed, with Undo", async () => {
    const sent = kernel(base((p, m) => (p === "/api/settings" && m === "POST" ? { revision: "rev-1", rev: {} } : p === "/api/settings/undo" ? { revision: "rev-2", rev: {} } : undefined)));
    const el = await mount(createElement(TeamView, { onSignIn: () => {} }));
    await act(async () => (el.querySelector("[aria-label='Aiden: more']") as HTMLButtonElement).click());
    await act(async () => ([...document.querySelectorAll("[role=menuitem]")].find((b) => b.textContent === "Rename") as HTMLButtonElement).click());
    const input = document.querySelector("dialog input") as HTMLInputElement;
    expect(input.maxLength).toBe(24);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Alfred");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(document.body as unknown as Element, "Rename").click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body.changes).toEqual([{ subject: { kind: "agent", agent: "id-chief-of-staff", field: "name" }, value: "Alfred", base: 7 }]);
    expect(el.textContent).toContain("Saved");
    await act(async () => button(el, "Undo").click());
    await settle();
    expect(posts(sent, "/api/settings/undo")[0]!.body).toEqual({ revision: "rev-1" });
  });

  it("shows its own Slack app on the How to reach card with the module's word on it, and where to put it right", async () => {
    const sent = kernel(
      base((p) => {
        if (p === "/api/agents/chief-of-staff") return { ...page(roster[0]!), chatTask: null };
        if (p === "/api/agents/chief-of-staff/chats") return { current: null, currentRow: null, earlier: [], more: false };
        if (p === "/api/teammates/chief-of-staff/reach")
          return { rows: [{ id: "slack:slack_app", label: "Own Slack app", kind: "app", state: "needs", detail: "the bot token and the app-level token are from different apps", manage: { module: "slack", page: "slack" } }], address: false, bot: false };
        return undefined;
      }),
    );
    const el = await mount(createElement(TeammateView, { agentKey: "chief-of-staff", go: () => {}, onSignIn: () => {}, toast: () => {}, mobile: false }));
    await settle();
    expect(sent.some((r) => r.path === "/api/teammates/chief-of-staff/reach")).toBe(true);
    const card = [...el.querySelectorAll(".reach-row")].find((r) => r.textContent?.includes("Own Slack app"));
    expect(card?.textContent).toContain("from different apps");
    expect(card?.textContent).toContain("Needs you");
    expect(card?.querySelector<HTMLAnchorElement>("a")?.getAttribute("href")).toBe("#/agents/modules/slack");
    expect(el.textContent).not.toContain("Coming with the next update");
  });

  it("opens a teammate's chat on its chat task, posts a message to that chat, and lists its chats with New chat, the finished ones settled", async () => {
    const thread = {
      id: "t-chat", identifier: "WOR-1", title: "Chat with Aiden", status: "open", priority: "none", labels: [], assignee: "id-chief-of-staff", assigneeName: "Aiden", description: "", bucket: null, lane: null, files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null,
      comments: [{ id: "c2", body: "Good morning", kind: "comment", author: { kind: "agent", name: "Aiden" }, untrusted: false, createdAt: "2026-12-07T07:01:00Z" }],
    };
    const sent = kernel(
      base((p, m) => {
        if (p === "/api/agents/chief-of-staff") return { ...page(roster[0]!), chatTask: "t-chat" };
        if (p === "/api/tasks/t-chat") return thread;
        if (p === "/api/agents/chief-of-staff/chats")
          return {
            current: "t-chat",
            currentRow: { task: { id: "t-chat", identifier: "WOR-1", title: "Chat with Aiden" }, open: true, settled: false, current: true, updatedAt: "2026-12-07T07:01:00Z", link: null },
            earlier: [
              { task: { id: "t-new", identifier: "WOR-4", title: "Offsite plans" }, open: true, settled: false, current: false, updatedAt: "2026-12-06T00:00:00Z", link: "https://example.slack.com/archives/C1/p2" },
              { task: { id: "t-old", identifier: "WOR-3", title: "Last week" }, open: true, settled: true, current: false, updatedAt: "2026-12-01T00:00:00Z", link: null },
            ],
            more: false,
          };
        if (p === "/api/tasks/t-chat/comments" && m === "POST") return { task: "t-chat", comment: "c3" };
        return undefined;
      }),
    );
    const el = await mount(createElement(TeammateView, { agentKey: "chief-of-staff", go: () => {}, onSignIn: () => {}, toast: () => {}, mobile: false }));
    expect(el.textContent).toContain("Good morning");
    // Its chats: the channel chat and the other active one are listed, the settled one is folded under Settled; New chat opens an empty one.
    const lists = [...el.querySelectorAll(".mate-side ul.ask-list")];
    expect(lists[0]?.textContent).toContain("Offsite plans");
    expect(lists[0]?.textContent).not.toContain("Last week");
    expect(lists[0]?.querySelector<HTMLAnchorElement>("a[href='https://example.slack.com/archives/C1/p2']")?.textContent).toBe("Open in Slack");
    expect(el.querySelector(".mate-side .ui-disc-btn")?.textContent).toContain("Settled (1)");
    expect(el.querySelector<HTMLAnchorElement>("a[href='#/agents/t/chief-of-staff/c/t-old']")).not.toBeNull();
    expect(el.querySelector<HTMLAnchorElement>("a.btn[href='#/agents/t/chief-of-staff/c/new']")?.textContent).toBe("New chat");
    const box = el.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "What's next?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await settle();
    expect(posts(sent, "/api/tasks/t-chat/comments")[0]!.body).toEqual({ body: "What's next?", request: expect.any(String) });
  });
});

describe("All agents", () => {
  const revs = (enabled: number) => ({ revs: { enabled, max_parallel: 0, models: 0 } });
  const roster = [agent("a1", "Engineer", { state: "working", running: 1, ...revs(4) }), agent("a2", "Reviewer", { reportsTo: "id-a1", ...revs(9) }), agent("a3", "Idle one", { state: "paused", ...revs(2) })];
  it("pauses every enabled agent in one save, each on the revision the roster showed, and Undo restores them", async () => {
    const sent = kernel((p, m) => {
      if (p === "/api/agents") return { roster, attention: none };
      if (p === "/api/settings" && m === "POST") return { revision: "rev-5", rev: {} };
      if (p === "/api/settings/undo") return { revision: "rev-6", rev: {} };
      return undefined;
    });
    const el = await mount(createElement(CrewView, { onSignIn: () => {} }));
    await act(async () => button(el, "Pause every agent").click());
    await act(async () => button(document.body as unknown as Element, "Pause every agent", 1).click());
    await settle();
    const save = posts(sent, "/api/settings");
    expect(save).toHaveLength(1);
    // The agent that was already paused is left alone.
    expect(save[0]!.body.changes).toEqual([
      { subject: { kind: "agent", agent: "id-a1", field: "enabled" }, value: false, base: 4 },
      { subject: { kind: "agent", agent: "id-a2", field: "enabled" }, value: false, base: 9 },
    ]);
    await act(async () => button(el, "Undo").click());
    await settle();
    expect(posts(sent, "/api/settings/undo")[0]!.body).toEqual({ revision: "rev-5" });
  });

  it("Resync appears on a subscription that fell behind and calls its route", async () => {
    const behind = [{ id: "sub-1", agent: { key: "a1", name: "Engineer" }, kinds: ["github.pr"], sources: ["github"], position: "12" }];
    const sent = kernel((p, m) => (p === "/api/agents" ? { roster, attention: { ...none, behind } } : p === "/api/subscriptions/sub-1/resync" && m === "POST" ? { ok: true } : undefined));
    const el = await mount(createElement(CrewView, { onSignIn: () => {} }));
    expect(el.textContent).toContain("fell behind");
    await act(async () => button(el, "Resync").click());
    await settle();
    expect(posts(sent, "/api/subscriptions/sub-1/resync")).toHaveLength(1);
  });
});

describe("Hire", () => {
  const mod = (name: string, over: Record<string, unknown> = {}) => ({ name, title: name.toUpperCase(), description: `${name} job`, tier: "official", on: false, running: false, why: null, source: null, rev: 2, ...over });
  it("adds a module that is off at once, then points to Connections", async () => {
    const sent = kernel((p, m) => {
      if (p === "/api/modules") return { modules: [mod("github", { on: true, running: true }), mod("slack")], library: [{ name: "extra", marketplace: "acme", title: "Extra", description: "Extra job", sha: "0".repeat(40) }], problems: [] };
      if (p === "/api/settings" && m === "POST") return { revision: "rev-7", rev: {} };
      return undefined;
    });
    const el = await mount(createElement(Hire, { onSignIn: () => {} }));
    expect(el.textContent).toContain("On your team");
    expect(el.textContent).toContain("Available to add");
    // A listed module is added from the Library's install dialog.
    expect(el.querySelector("a[href='#/agents/library?entry=extra%40acme']")).not.toBeNull();
    await act(async () => button(el, "Add").click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body.changes).toEqual([{ subject: { kind: "module", module: "slack" }, value: { on: true }, base: 2 }]);
    expect(el.querySelector("a[href='#/connections']")).not.toBeNull();
  });
});

describe("Hire: teammates", () => {
  const mate = (over: Record<string, unknown> = {}) => ({ ref: "sales:closer", key: "closer", name: "Cleo", job: "Closes deals", sample: "I follow up on every open deal.", module: "sales", onTeam: true, connections: [], face: null, staff: [], ...over });
  it("shows each teammate's name and job; Start sets one on the team up and Connect goes to Connections", async () => {
    const sent = kernel((p, m) => {
      if (p === "/api/modules") return { modules: [], library: [], problems: [] };
      if (p === "/api/teammates") return { rows: [mate(), mate({ ref: "sales:scout", key: "scout", name: "Sam", job: "Finds leads", connections: ["hubspot"] })], first: null };
      if (p === "/api/teammates/sales%3Acloser/start" && m === "POST") return { resumed: 2 };
      return undefined;
    });
    const el = await mount(createElement(Hire, { onSignIn: () => {} }));
    expect(el.textContent).toContain("Cleo · Closes deals");
    expect(el.textContent).toContain("Needs a connection");
    await act(async () => button(el, "Start").click());
    await settle();
    expect(posts(sent, "/api/teammates/sales%3Acloser/start")).toHaveLength(1);
    expect(el.textContent).toContain("2 routines resumed");
  });
});

describe("old addresses", () => {
  afterEach(unmountApp);
  it("old sessions links land on Agents without an error", async () => {
    const { el } = await mountApp("#/tasks/sessions/WOR-3?new=1", (path) => (path === "/api/agents" ? raw({ roster: [agent("chief-of-staff", "Aiden", { hasChat: true })], attention: none }) : undefined));
    expect(location.hash).toBe("#/agents");
    expect(el.textContent).toContain("Your team");
    expect(el.textContent).not.toContain("went wrong");
  });
});
