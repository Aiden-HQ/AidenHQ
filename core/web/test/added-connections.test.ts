// Add connection and an added connection's detail (web/src/AddConnection.tsx, ListedConnections.tsx) against the kernel's
// `/api/connections/added*` shapes: a key goes in a request body once, and who uses it saves as grants on each agent's revision.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AddConnection } from "../src/AddConnection";
import { ConnectionsView } from "../src/Connections";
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
      return reply(200, r(body));
    } catch (e) {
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
const tools = (granted: string[]) => ["search", "post", "wipe"].map((n) => ({ name: n, class: n === "search" ? "read" : n === "post" ? "write" : "destructive", granted: granted.includes(n) }));
const page = (grants: unknown) => ({ grants });
const tile = { tiles: [], added: [], organisations: [], organisation: { chosen: null, suggested: null }, model: { active: "openrouter", providers: [] } };

describe("Add connection", () => {
  it("tests and saves a key in request bodies only, then saves who uses it on each agent's fresh revision", async () => {
    const { el, sent } = await mount(createElement(AddConnection, { prefill: new URLSearchParams("name=notes&url=https%3A%2F%2Fmcp.example.com%2Fmcp&header=X-Api-Key&value=" + KEY), onDone: () => {}, onCancel: () => {}, onSignIn: () => {} }), {
      "GET /api/agents": () => roster,
      "GET /api/connections": () => tile,
      "POST /api/connections/added/try": () => ({ ok: true, tools: [{ name: "search", description: "find", proposed: "read" }, { name: "post", description: "send", proposed: "write" }] }),
      "POST /api/connections/added": () => ({ revision: 3 }),
      "GET /api/agents/iris": () => page([{ id: "notes", rev: 4, tools: tools([]) }]),
      "GET /api/agents/milo": () => page([{ id: "notes", rev: 0, tools: tools([]) }]),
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
        { subject: { kind: "grant", agent: "a1", connection: "notes" }, value: ["post", "search"], base: 4 },
        { subject: { kind: "grant", agent: "a2", connection: "notes" }, value: ["search"], base: 0 },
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
      "GET /api/agents/iris": () => page([{ id: "notes", rev: 0, tools: tools([]) }]),
      "GET /api/agents/milo": () => page([{ id: "notes", rev: 0, tools: tools([]) }]),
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
  const def = { label: "Notes", kind: "mcp", url: "https://mcp.example.com/mcp", auth: { mode: "header", header: "Authorization" }, tools: [{ name: "search", class: "read", on: true }, { name: "post", class: "write", on: true }], guide: null, reviewAll: false, testPath: null, revision: 5 };
  const added = { name: "notes", module: "added", title: "Notes", kind: "connection", view: { state: "connected", label: "Connected" }, account: null, lines: null, accounts: null, connectedAt: null, lastOkAt: null, signin: null, setup: null, bulkIngest: false, usedBy: [], def };

  it("shows who holds what, saves a tool change on its revision without any key, files the grants, and removes on a confirm", async () => {
    let held = ["search"];
    location.hash = "#/connections";
    const { el, sent } = await mount(createElement(ConnectionsView, { onSignIn: () => {} }), {
      "GET /api/connections": () => ({ ...tile, added: [added] }),
      "GET /api/agents": () => roster,
      "GET /api/agents/iris": () => page([{ id: "notes", rev: 2, tools: tools(held) }]),
      "GET /api/agents/milo": () => page([{ id: "notes", rev: 0, tools: tools([]) }]),
      "POST /api/connections/added": () => ({ revision: 6 }),
      "POST /api/settings": (b) => {
        held = (b as { changes: { value: string[] }[] }).changes[0]!.value;
        return { revision: "r2" };
      },
      "POST /api/connections/added/notes/remove": () => ({ ok: true }),
      "POST /api/connections/added/notes/refresh": () => ({ revision: 5, tools: [{ name: "search", description: "find", proposed: "read", known: true }, { name: "post", description: "", proposed: "write", known: true }, { name: "archive", description: "move away", proposed: "destructive", known: false }] }),
    });
    await act(async () => button(el, "Notes").click());
    await settle();
    const selects = [...document.querySelectorAll<HTMLSelectElement>(".lc-who select")];
    expect(selects.map((s) => s.value)).toEqual(["read", "off"]);
    // Refresh brings a new tool in, off and marked New.
    await act(async () => button(document.body, "Refresh tools").click());
    await settle();
    expect(document.body.textContent).toContain("1 new tool found");
    // Milo reads and writes now.
    await act(async () => { selects[1]!.value = "write"; selects[1]!.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(document.body, "Save changes").click());
    await settle();
    const replace = sent.find((s) => s.path === "/api/connections/added")?.body as Record<string, unknown>;
    expect(replace).toMatchObject({ name: "notes", revision: 5, auth: { mode: "header", header: "Authorization" } });
    expect(replace).not.toHaveProperty("value");
    expect(replace).not.toHaveProperty("clientSecret");
    expect(sent.find((s) => s.path === "/api/settings")?.body).toEqual({ changes: [{ subject: { kind: "grant", agent: "a2", connection: "notes" }, value: ["post", "search"], base: 0 }] });
    // Remove asks first, then names the revision it read.
    await act(async () => button(document.body, "Remove").click());
    expect(sent.some((s) => s.path.endsWith("/remove"))).toBe(false);
    await act(async () => button(document.body, "Remove Notes").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/connections/added/notes/remove")?.body).toEqual({ revision: 5 });
  });
});
