// Adding a connection and its detail (web/src/AddConnection.tsx, ConfirmConnection.tsx, ListedConnections.tsx) against the kernel's
// `/api/connections/added*` shapes: a key goes in a request body once, and who uses it saves as grants on each agent's revision.
import { describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { ConnectionsView } from "../src/Connections";
import { refetchMounted, resetEventsForTest } from "../src/events";
import { stubGlobal } from "./stubs";
import { fakeEvents, mountNode, settle, typeInto, unmount } from "./render";

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const KEY = "sk-live-NEVER-IN-A-URL";

type Sent = { path: string; method: string; body: unknown };
async function mount(node: React.ReactElement, routes: Record<string, (body: unknown) => unknown>) {
  const sent: Sent[] = [];
  fakeEvents();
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
  const el = await mountNode(node);
  await settle();
  return { el, sent };
}
const button = (el: ParentNode, word: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === word) as HTMLButtonElement;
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

const PREFILL = "#/connections/add?name=notes&url=https%3A%2F%2Fmcp.example.com%2Fmcp";
const member = (id: string, key: string, name: string, more: object) => ({ ...agent(id, key, name), reportsTo: "a1", internal: false, state: "idle", module: "chief-of-staff", ...more });
const roster2 = { ...roster, roster: [member("a1", "chief-of-staff", "Aiden", { reportsTo: null }), member("a2", "assistant", "Rhea", {}), member("a3", "milo", "Milo", { module: null })] };
const users = (granted: Record<string, string[]>) => ({ agents: [["a1", "chief-of-staff", "Aiden"], ["a2", "assistant", "Rhea"]].map(([id, key, name]) => ({ id: id!, key: key!, name: name!, job: "Researcher", rev: 4, tools: tools(granted[id!] ?? []) })) });
const addedTile = (def: object, state = "connected") => ({ name: "notes", module: "added", title: "Notes", kind: "connection", view: { state, label: state === "connected" ? "Connected" : "Not connected" }, account: null, lines: null, accounts: null, connectedAt: null, lastOkAt: null, signin: state === "connected" ? null : { id: "notes", mode: "redirect", offer: false }, setup: null, bulkIngest: false, tools: { read: 0, write: 0 }, usedBy: [], def });
const found = { revision: 1, tools: [{ name: "search", description: "find", proposed: "read" }, { name: "post", description: "send", proposed: "write" }, { name: "wipe", description: "erase", proposed: "destructive" }] };

/** The kernel's added connection as the two steps see it: saved, then read back. */
function kernel(state = "connected") {
  let def: Record<string, unknown> | null = null;
  return {
    "GET /api/agents": () => roster2,
    "GET /api/connections": () => ({ ...tile, added: def ? [addedTile(def, state)] : [] }),
    "POST /api/connections/added/try": () => ({ ok: true, tools: [] }),
    "POST /api/connections/added": (b: unknown) => {
      const { name: _n, value: _v, ...rest } = b as Record<string, unknown>;
      def = { guide: null, reviewAll: false, testPath: null, ...rest, revision: 1 };
      return { revision: 1 };
    },
    "POST /api/connections/added/notes/refresh": () => found,
    "GET /api/connections/added/notes/access": () => users({}),
    "POST /api/settings": () => ({ revision: "r1" }),
    "POST /api/connections/notes/connect": () => ({ url: "https://id.example.com/authorize" }),
  };
}

describe("Adding a connection in two steps", () => {
  it("saves a key with no tools on, finds them by itself, and turns them on with one press", async () => {
    location.hash = `${PREFILL}&header=X-Api-Key&value=${KEY}`;
    const { el, sent } = await mount(createElement(ConnectionsView, { add: true }), kernel());
    // A link never carries the secret: the form ignores a `value` it was handed, and the key field is masked.
    expect(input(el, "Value").type).toBe("password");
    expect(input(el, "Value").value).toBe("");
    expect(input(el, "Header name").value).toBe("X-Api-Key");
    await typeInto(input(el, "Value"), KEY);
    await act(async () => button(el, "Save and continue").click());
    await settle();
    expect(sent.filter((s) => s.path.startsWith("/api/connections/added") && s.method === "POST").map((s) => s.path)).toEqual(["/api/connections/added/try", "/api/connections/added", "/api/connections/added/notes/refresh"]);
    expect(sent.find((s) => s.path === "/api/connections/added")?.body).toMatchObject({ name: "notes", label: "Notes", value: KEY, tools: [] });
    // Nothing is on yet, and no agent holds anything, until the owner says so.
    expect(sent.some((s) => s.path === "/api/settings")).toBe(false);
    expect(el.textContent).toContain("What agents can do");
    await act(async () => button(el, "Turn on Notes").click());
    await settle();
    const second = sent.filter((s) => s.path === "/api/connections/added").at(-1)?.body as Record<string, unknown>;
    expect(second).toMatchObject({ revision: 1, tools: [{ name: "search", class: "read", on: true }, { name: "post", class: "write", on: true }, { name: "wipe", class: "destructive", on: false }] });
    expect(second).not.toHaveProperty("value");
    // The chief of staff reads, the researcher reads and changes.
    expect(sent.find((s) => s.path === "/api/settings")?.body).toEqual({
      changes: [
        { subject: { kind: "grant", agent: "a1", connection: "notes" }, value: ["export", "search"], base: 4 },
        { subject: { kind: "grant", agent: "a2", connection: "notes" }, value: ["export", "post", "search"], base: 4 },
      ],
    });
    expect(sent.every((s) => !s.path.includes(KEY))).toBe(true);
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it("still says who uses it wasn't saved when the page is read again meanwhile", async () => {
    location.hash = `${PREFILL}&header=X-Api-Key`;
    const routes = kernel();
    let fail = () => {};
    const held = new Promise((_, reject) => (fail = () => reject(new Error("changed since it was read"))));
    const { el } = await mount(createElement(ConnectionsView, { add: true }), { ...routes, "GET /api/connections/added/notes/access": () => users({}), "POST /api/settings": () => held });
    await typeInto(input(el, "Value"), KEY);
    await act(async () => button(el, "Save and continue").click());
    await settle();
    await act(async () => button(el, "Turn on Notes").click());
    await settle();
    await act(async () => refetchMounted());
    await settle();
    await act(async () => fail());
    await settle();
    expect(el.textContent).toContain("who uses it wasn't saved");
  });

  it("says what to do when the key is refused, and saves nothing", async () => {
    location.hash = `${PREFILL}&header=X-Api-Key`;
    const { el, sent } = await mount(createElement(ConnectionsView, { add: true }), { ...kernel(), "POST /api/connections/added/try": () => ({ ok: false, error: "401 Unauthorized" }) });
    await typeInto(input(el, "Value"), KEY);
    await act(async () => button(el, "Save and continue").click());
    await settle();
    expect(el.textContent).toContain("401 Unauthorized. Check the address and the key, then try again.");
    expect(sent.some((s) => s.path === "/api/connections/added")).toBe(false);
  });

  it("saves and opens the service sign-in in one press, and waits there with nothing on", async () => {
    location.hash = PREFILL;
    const opened: unknown[] = [];
    stubGlobal("open", (...a: unknown[]) => (opened.push(a), { location: { href: "" }, close() {} }));
    const { el, sent } = await mount(createElement(ConnectionsView, { add: true }), kernel("not_connected"));
    await act(async () => button(el, "Save and sign in").click());
    await settle();
    expect(opened).toHaveLength(1);
    expect(sent.filter((s) => s.method === "POST").map((s) => s.path).slice(0, 2)).toEqual(["/api/connections/added", "/api/connections/notes/connect"]);
    expect(el.textContent).toContain("Not signed in yet");
    expect(sent.some((s) => s.path.endsWith("/refresh"))).toBe(false);
  });

  it("brings an unfinished one back under Needs you, and its link opens step 2", async () => {
    const def = { label: "Notes", kind: "mcp", url: "https://mcp.example.com/mcp", auth: { mode: "none" }, tools: [], guide: null, reviewAll: false, testPath: null, revision: 1 };
    const routes = { ...kernel(), "GET /api/connections": () => ({ ...tile, added: [addedTile(def)] }) };
    location.hash = "#/connections";
    const { el } = await mount(createElement(ConnectionsView, {}), routes);
    expect(el.textContent).toContain("Needs you");
    expect(el.querySelector('a[href="#/connections/add?saved=notes"]')?.textContent).toBe("Finish setting up");
    unmount();
    location.hash = "#/connections?connect=notes";
    await mount(createElement(ConnectionsView, {}), routes);
    expect(location.hash).toBe("#/connections/add?saved=notes");
  });

  it("offers a listed service once, and Connect saves it and opens its sign-in", async () => {
    location.hash = "#/connections";
    stubGlobal("open", () => ({ location: { href: "" }, close() {} }));
    const { el, sent } = await mount(createElement(ConnectionsView, {}), { ...kernel("not_connected"), "POST /api/connections/todoist/connect": () => ({ url: "https://id.example.com/authorize" }) });
    await typeInto(input(el, "Search services") ?? (el.querySelector('[aria-label="Search services"]') as HTMLInputElement), "todo");
    await act(async () => (el.querySelector('[aria-label="Connect Todoist"]') as HTMLButtonElement).click());
    await settle();
    expect(sent.find((s) => s.path === "/api/connections/added")?.body).toEqual({ name: "todoist", label: "Todoist", kind: "mcp", url: "https://ai.todoist.net/mcp", auth: { mode: "oauth" }, tools: [] });
    expect(sent.some((s) => s.path === "/api/connections/todoist/connect")).toBe(true);
  });
});

describe("An added connection's detail", () => {
  const def = { label: "Notes", kind: "mcp", url: "https://mcp.example.com/mcp", auth: { mode: "header", header: "Authorization" }, tools: [{ name: "search", class: "read", on: true }, { name: "post", class: "write", on: true }, { name: "wipe", class: "destructive", on: true }], guide: null, reviewAll: false, testPath: null, revision: 5 };
  const added = { name: "notes", module: "added", title: "Notes", kind: "connection", view: { state: "connected", label: "Connected" }, account: null, lines: null, accounts: null, connectedAt: null, lastOkAt: null, signin: null, setup: null, bulkIngest: false, tools: { read: 0, write: 0 }, usedBy: [], def };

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
    const m = await mount(createElement(ConnectionsView, {}), routesFor(state));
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
    unmount();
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

  it("keeps a grant the owner changed while a newer definition's access read was out", async () => {
    const state = { held: { a1: ["search"] } as Record<string, string[]>, revs: { a1: 2 } as Record<string, number>, revision: 5, gate: null as Promise<void> | null };
    const routes = routesFor(state);
    const { sent } = await mount(createElement(ConnectionsView, {}), {
      ...routes,
      "GET /api/connections": () => ({ ...tile, added: [{ ...added, def: { ...def, revision: state.revision, tools: state.revision === 5 ? def.tools : [def.tools[0]!, def.tools[1]!, { ...def.tools[2]!, on: false }] } }] }),
      "GET /api/connections/added/notes/access": async () => (state.gate && (await state.gate), access(state.held, state.revs)),
    });
    await act(async () => button(document.body, "Notes").click());
    await settle();
    // Another tab saves a newer definition: this clean dialog reads who uses it again, and that read is slow.
    let release!: () => void;
    state.gate = new Promise<void>((r) => (release = r));
    state.revision = 6;
    await act(async () => refetchMounted());
    await settle();
    await choose([...document.querySelectorAll<HTMLSelectElement>(".lc-who select")][1]!, "write");
    await act(async () => (release(), await settle()));
    expect([...document.querySelectorAll<HTMLSelectElement>(".lc-who select")].map((x) => x.value)).toEqual(["read", "write"]);
    expect(sent.filter((x) => x.path.endsWith("/access")).length).toBeGreaterThan(1);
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
