// Add connection and an added connection's detail (web/src/AddConnection.tsx, ListedConnections.tsx) against the kernel's
// `/api/connections/added*` shapes: a key goes in a request body once, and who uses it saves as grants on each agent's revision.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AddConnection } from "../src/AddConnection";
import { ConnectionsView } from "../src/Connections";
import { SetupFlow } from "../src/SetupFlow";
import { resetEventsForTest } from "../src/events";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  addEventListener() {}
  close() {}
}
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const KEY = "sk-live-NEVER-IN-A-URL";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
  resetEventsForTest();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
};
type Sent = { path: string; method: string; body: unknown };
async function mount(node: React.ReactElement, routes: Record<string, (body: unknown) => unknown>) {
  const sent: Sent[] = [];
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ path, method, body });
    const r = routes[`${method} ${path.split("?")[0]}`];
    if (!r) return reply(404, { code: "not_found", why: path });
    try {
      return reply(200, await r(body));
    } catch (e) {
      // "lost": the answer never came back (a dropped connection), as distinct from a refusal.
      if ((e as Error).message === "lost") throw new TypeError("network");
      return reply(409, { code: "changed_since", why: (e as Error).message });
    }
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(node));
  await settle();
  return { el, sent };
}
const button = (el: ParentNode, word: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === word) as HTMLButtonElement;
const typeInto = async (i: HTMLInputElement | HTMLTextAreaElement, v: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(i, v);
    i.dispatchEvent(new Event("input", { bubbles: true }));
  });
const input = (el: ParentNode, label: string) => {
  const l = [...el.querySelectorAll("label")].find((x) => x.textContent?.startsWith(label));
  return (l?.querySelector("input,textarea") ?? el.querySelector(`#${l?.getAttribute("for")}`)) as HTMLInputElement;
};

const agent = (id: string, key: string, name: string) => ({ id, key, name, teammate: { job: "Researcher" } });
const roster = { roster: [agent("a1", "iris", "Iris"), agent("a2", "milo", "Milo")], attention: { failed: [], idle: [], behind: [] } };
const CLASS: Record<string, string> = { search: "read", export: "read", post: "write", wipe: "destructive" };
const tools = (granted: string[]) => Object.keys(CLASS).map((n) => ({ name: n, class: CLASS[n], granted: granted.includes(n) }));
// The kernel's one read of a connection's tools per agent: `held` is what each agent holds, `revs` its grant revisions.
const access = (held: Record<string, string[]>, revs: Record<string, number> = {}) => ({
  agents: [["a1", "iris", "Iris"], ["a2", "milo", "Milo"]].map(([id, key, name]) => ({ id: id!, key: key!, name: name!, job: "Researcher", rev: revs[id!] ?? 0, tools: tools(held[id!] ?? []) })),
});
const tile = { tiles: [], added: [], organisations: [], organisation: { chosen: null, suggested: null }, model: { active: "openrouter", providers: [] } };

describe("Add connection", () => {
  it("tests and saves a key in request bodies only, then saves who uses it on each agent's fresh revision", async () => {
    const { el, sent } = await mount(createElement(AddConnection, { prefill: new URLSearchParams("name=notes&url=https%3A%2F%2Fmcp.example.com%2Fmcp&header=X-Api-Key&value=" + KEY), onDone: () => {}, onCancel: () => {}, onSignIn: () => {} }), {
      "GET /api/agents": () => roster,
      "GET /api/connections": () => tile,
      "POST /api/connections/added/try": () => ({ ok: true, tools: [{ name: "search", description: "find", proposed: "read" }, { name: "post", description: "send", proposed: "write" }] }),
      "POST /api/connections/added": () => ({ revision: 3 }),
      "GET /api/connections/added/notes/access": () => access({}, { a1: 4 }),
      "POST /api/settings": () => ({ revision: "r1" }),
    });
    // A link never carries the secret: the form ignores a `value` it was handed, and the key field is masked.
    expect(input(el, "Value").type).toBe("password");
    expect(input(el, "Value").value).toBe("");
    await act(async () => button(el, "Key or token").click());
    expect(input(el, "Header name").value).toBe("X-Api-Key");
    await typeInto(input(el, "Value"), KEY);
    await act(async () => button(el, "Test").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/connections/added/try")?.body).toEqual({ kind: "mcp", url: "https://mcp.example.com/mcp", auth: { mode: "header", header: "X-Api-Key" }, value: KEY });
    // The first agent reads and writes; the second reads.
    const selects = [...el.querySelectorAll<HTMLSelectElement>(".lc-who select")];
    await act(async () => { selects[0]!.value = "write"; selects[0]!.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { selects[1]!.value = "read"; selects[1]!.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(el, "Save").click());
    await settle();
    const saved = sent.find((s) => s.path === "/api/connections/added")?.body as { value?: string; tools: unknown[] };
    expect(saved).toMatchObject({ name: "notes", kind: "mcp", auth: { mode: "header", header: "X-Api-Key" }, value: KEY, tools: [{ name: "search", class: "read", on: true }, { name: "post", class: "write", on: true }] });
    // Grants are read after the save and sent on each agent's own revision, in one batch.
    expect(sent.find((s) => s.path === "/api/settings")?.body).toEqual({
      changes: [
        { subject: { kind: "grant", agent: "a1", connection: "notes" }, value: ["export", "post", "search"], base: 4 },
        { subject: { kind: "grant", agent: "a2", connection: "notes" }, value: ["export", "search"], base: 0 },
      ],
    });
    // Nothing was ever sent in an address, and no read of the connection returns it.
    expect(sent.every((s) => !s.path.includes(KEY))).toBe(true);
    expect(el.textContent).not.toContain(KEY);
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it("keeps a connection whose grants failed to save from being added twice, and says so", async () => {
    const { el } = await mount(createElement(AddConnection, { prefill: new URLSearchParams("name=notes&url=https%3A%2F%2Fmcp.example.com%2Fmcp"), onDone: () => {}, onCancel: () => {}, onSignIn: () => {} }), {
      "GET /api/agents": () => roster,
      "GET /api/connections": () => tile,
      "POST /api/connections/added/try": () => ({ ok: true, tools: [{ name: "search", description: "find", proposed: "read" }] }),
      "POST /api/connections/added": () => ({ revision: 3 }),
      "GET /api/connections/added/notes/access": () => access({}),
      "POST /api/settings": () => {
        throw new Error("above its ceiling");
      },
    });
    await act(async () => button(el, "None").click());
    await act(async () => button(el, "Test").click());
    await settle();
    const select = el.querySelector<HTMLSelectElement>(".lc-who select")!;
    await act(async () => { select.value = "read"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(el, "Save").click());
    await settle();
    expect(el.textContent).toContain("notes is saved, but who uses it wasn't");
    expect(button(el, "Save").disabled).toBe(true);
    expect(button(el, "Done")).toBeDefined();
  });

  it("drops a test answer for an address the owner has since changed", async () => {
    let answer: (v: unknown) => void = () => {};
    const { el } = await mount(createElement(AddConnection, { prefill: new URLSearchParams("name=notes&url=https%3A%2F%2Fa.example.com%2Fmcp"), onDone: () => {}, onCancel: () => {}, onSignIn: () => {} }), {
      "GET /api/agents": () => roster,
      "GET /api/connections": () => tile,
      "POST /api/connections/added/try": () => new Promise((r) => (answer = r)),
    });
    await act(async () => button(el, "None").click());
    await act(async () => button(el, "Test").click());
    await typeInto(input(el, "MCP server address"), "https://b.example.com/mcp");
    await act(async () => answer({ ok: true, tools: [{ name: "search", description: "a's tool", proposed: "read" }] }));
    await settle();
    expect(el.textContent).not.toContain("a's tool");
    expect(el.textContent).not.toContain("It works");
  });

  it("holds back a draft the kernel would refuse: a bad header name, an over-long address", async () => {
    const { el } = await mount(createElement(AddConnection, { prefill: new URLSearchParams("name=notes&url=https%3A%2F%2Fmcp.example.com%2Fmcp"), onDone: () => {}, onCancel: () => {}, onSignIn: () => {} }), { "GET /api/agents": () => roster, "GET /api/connections": () => tile });
    await act(async () => button(el, "Key or token").click());
    await typeInto(input(el, "Header name"), "bad header!");
    await typeInto(input(el, "Value"), "secret-value-1234");
    expect(button(el, "Test").disabled).toBe(true);
    await typeInto(input(el, "Header name"), "Authorization");
    expect(button(el, "Test").disabled).toBe(false);
    await typeInto(input(el, "MCP server address"), "https://example.com/" + "a".repeat(600));
    expect(button(el, "Test").disabled).toBe(true);
  });
});

describe("An added connection's detail", () => {
  const def = { label: "Notes", kind: "mcp", url: "https://mcp.example.com/mcp", auth: { mode: "header", header: "Authorization" }, tools: [{ name: "search", class: "read", on: true }, { name: "post", class: "write", on: true }, { name: "wipe", class: "destructive", on: true }], guide: null, reviewAll: false, testPath: null, revision: 5 };
  const added = { name: "notes", module: "added", title: "Notes", kind: "connection", view: { state: "connected", label: "Connected" }, account: null, lines: null, accounts: null, connectedAt: null, lastOkAt: null, signin: null, setup: null, bulkIngest: false, usedBy: [], def };

  const routesFor = (state: { held: Record<string, string[]>; revs: Record<string, number> }) => ({
    "GET /api/connections": () => ({ ...tile, added: [added] }),
    "GET /api/agents": () => roster,
    "GET /api/connections/added/notes/access": () => access(state.held, state.revs),
    // The kernel takes the grants of a tool the replace stops serving or serves in another class, and moves each agent's revision.
    "POST /api/connections/added": (b: unknown) => {
      const sent = (b as { tools: { name: string; class: string; on: boolean }[] }).tools;
      for (const [agent, held] of Object.entries(state.held)) {
        const keep = held.filter((n) => sent.some((t) => t.name === n && t.on && t.class === CLASS[n]));
        if (keep.length !== held.length) ((state.held[agent] = keep), (state.revs[agent] = (state.revs[agent] ?? 0) + 1));
      }
      return { revision: 6 };
    },
    "POST /api/settings": (b: unknown) => {
      for (const c of (b as { changes: { subject: { agent: string }; value: string[]; base: number }[] }).changes) {
        if (c.base !== (state.revs[c.subject.agent] ?? 0)) throw new Error("changed since it was read");
        state.held[c.subject.agent] = c.value;
        state.revs[c.subject.agent] = c.base + 1;
      }
      return { revision: "r2" };
    },
    "POST /api/connections/added/notes/remove": () => ({ ok: true }),
    "POST /api/connections/added/notes/refresh": () => ({ revision: 5, tools: [{ name: "search", description: "find", proposed: "read", known: true }, { name: "post", description: "", proposed: "write", known: true }, { name: "archive", description: "move away", proposed: "destructive", known: false }] }),
  });
  const open = async (state: Parameters<typeof routesFor>[0]) => {
    location.hash = "#/connections";
    const m = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), routesFor(state));
    await act(async () => button(m.el, "Notes").click());
    await settle();
    return m;
  };
  const choose = async (select: HTMLSelectElement, v: string) => act(async () => { select.value = v; select.dispatchEvent(new Event("change", { bubbles: true })); });

  it("saves only the agent the owner changed, on the revision it showed, and keeps every other agent's exact tools", async () => {
    // Iris holds one of two read tools: a group choice would read it as "Reads" and grant both.
    const state = { held: { a1: ["search"] } as Record<string, string[]>, revs: { a1: 2 } as Record<string, number> };
    const { sent } = await open(state);
    const selects = [...document.querySelectorAll<HTMLSelectElement>(".lc-who select")];
    expect(selects.map((s) => s.value)).toEqual(["read", "off"]);
    await act(async () => button(document.body, "Refresh tools").click());
    await settle();
    expect(document.body.textContent).toContain("1 new tool found");
    await choose(selects[1]!, "write");
    await act(async () => button(document.body, "Save changes").click());
    await settle();
    const replace = sent.find((s) => s.path === "/api/connections/added")?.body as Record<string, unknown>;
    expect(replace).toMatchObject({ name: "notes", revision: 5, auth: { mode: "header", header: "Authorization" } });
    expect(replace).not.toHaveProperty("value");
    expect(replace).not.toHaveProperty("clientSecret");
    expect(sent.filter((s) => s.path === "/api/settings").map((s) => s.body)).toEqual([{ changes: [{ subject: { kind: "grant", agent: "a2", connection: "notes" }, value: ["export", "post", "search"], base: 0 }] }]);
    expect(state.held.a1).toEqual(["search"]);
  });

  it("edits what agents know about it after adding, saves it with the connection, and holds back a guide over the limit", async () => {
    const state = { held: {} as Record<string, string[]>, revs: {} as Record<string, number> };
    const { sent } = await open(state);
    const guide = document.querySelector<HTMLTextAreaElement>("textarea.lc-docs")!;
    expect(button(document.body, "Save changes").disabled).toBe(true);
    const type = async (v: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(guide, v); guide.dispatchEvent(new Event("input", { bubbles: true })); });
    await type("x".repeat(20_001));
    expect(document.body.textContent).toContain("over 20,000 characters");
    expect(button(document.body, "Save changes").disabled).toBe(true);
    await type("Our notes service: search it for meeting notes.");
    await act(async () => button(document.body, "Save changes").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/connections/added")?.body).toMatchObject({ name: "notes", guide: "Our notes service: search it for meeting notes." });
  });

  it("leaves a reclassified tool's grants to the kernel's replace, and refuses a change another tab made", async () => {
    const state = { held: { a1: ["post", "search"] } as Record<string, string[]>, revs: { a1: 2 } as Record<string, number> };
    const { sent } = await open(state);
    // `post` becomes destructive: the replace alone takes it from its holders (no browser-side revoke is sent).
    const classes = [...document.querySelectorAll<HTMLSelectElement>(".lc-tool-class")];
    await choose(classes[1]!, "destructive");
    await act(async () => button(document.body, "Save changes").click());
    await settle();
    const order = sent.filter((s) => s.method === "POST").map((s) => s.path);
    expect(order).toEqual(["/api/connections/added"]);
    expect(state.held.a1).toEqual(["search"]);
    // Another tab changes Iris's grants while this dialog is open; saving an edit of hers is refused, not applied over it.
    const stale = { held: { a1: ["search"] } as Record<string, string[]>, revs: { a1: 2 } as Record<string, number> };
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const again = await open(stale);
    stale.held.a1 = [];
    stale.revs.a1 = 3;
    await choose([...document.querySelectorAll<HTMLSelectElement>(".lc-who select")][0]!, "write");
    await act(async () => button(document.body, "Save changes").click());
    await settle();
    expect(document.body.textContent).toContain("changed since it was read");
    expect(stale.held.a1).toEqual([]);
    expect(again.sent.filter((s) => s.path === "/api/settings").map((s) => (s.body as { changes: { base: number }[] }).changes[0]!.base)).toEqual([2]);
  });

  it("keeps an agent's exact reads when only a by-name destructive tool is ticked", async () => {
    const state = { held: { a1: ["search"] } as Record<string, string[]>, revs: { a1: 2 } as Record<string, number> };
    const { sent } = await open(state);
    const box = document.querySelector<HTMLInputElement>(".lc-who-destructive input[type=checkbox]")!;
    await act(async () => box.click());
    await act(async () => button(document.body, "Save changes").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/settings")?.body).toEqual({ changes: [{ subject: { kind: "grant", agent: "a1", connection: "notes" }, value: ["search", "wipe"], base: 2 }] });
  });

  it("lets one save both reclassify a tool and change the same agent's access", async () => {
    const state = { held: { a1: ["post", "search"] } as Record<string, string[]>, revs: { a1: 2 } as Record<string, number> };
    const { sent } = await open(state);
    await choose([...document.querySelectorAll<HTMLSelectElement>(".lc-tool-class")][1]!, "destructive");
    await choose([...document.querySelectorAll<HTMLSelectElement>(".lc-who select")][0]!, "off");
    await act(async () => button(document.body, "Save changes").click());
    await settle();
    expect(state.held.a1).toEqual([]);
    expect(sent.filter((s) => s.method === "POST").map((s) => s.path)).toEqual(["/api/connections/added", "/api/settings"]);
  });

  it("removes only after a confirm, naming the revision it read", async () => {
    const { sent } = await open({ held: {}, revs: {} });
    await act(async () => button(document.body, "Remove").click());
    expect(sent.some((s) => s.path.endsWith("/remove"))).toBe(false);
    await act(async () => button(document.body, "Remove Notes").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/connections/added/notes/remove")?.body).toEqual({ revision: 5 });
  });
});

describe("A setup action press", () => {
  const flows = { module: "slack", flows: [{ id: "slack", label: "Slack", steps: [{ id: "create_app", kind: "action" }] }] };
  it("keeps its id when the answer is lost, so a retry runs once, and takes a new one after a refusal", async () => {
    const answers = ["lost", "refused", "ok"];
    const { el, sent } = await mount(createElement(SetupFlow, { module: "slack", onDone: () => {}, onSignIn: () => {} }), {
      "GET /api/connections": () => tile,
      "GET /api/connections/setup/slack": () => flows,
      "POST /api/connections/setup/slack": () => {
        const a = answers.shift();
        if (a !== "ok") throw new Error(a);
        return { result: { ok: true } };
      },
    });
    for (let i = 0; i < 3; i++) {
      await act(async () => button(el, "Create app").click());
      await settle();
    }
    const ids = sent.filter((s) => s.method === "POST").map((s) => (s.body as { request?: string }).request);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[1]);
  });
});
