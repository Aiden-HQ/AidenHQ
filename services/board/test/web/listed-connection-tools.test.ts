// A form OAuth connection is saved before its sign-in, so its tools are empty until the kernel asks the server. Opening its
// dialog after signing in runs that ask once, and the tools it finds stay off until the owner saves them.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ListedDialog, lapsedListed, toolWords, wordOf } from "../../web/src/ListedConnections";
import type { ListedConnection } from "../../src/listed-connections";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 8; i++) await act(async () => void (await Promise.resolve()));
};
const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const connection = (extra: Partial<ListedConnection> = {}): ListedConnection => ({
  name: "aianalytics", label: "AI analytics", kind: "mcp", url: "https://mcp.aianalytics.example/mcp",
  auth: { mode: "oauth" }, origin: "form", revision: 3, tools: [], grants: { a1: { access: "read" } }, ...extra,
});
const signedIn = { state: "ok", configured: true, since: "2026-12-05T00:00:00.000Z" };

describe("a signed-in form connection with no tools", () => {
  it("reads as needing the owner, not merely Connected, and says no tools are on", () => {
    expect(wordOf(connection(), signedIn)).toEqual({ tone: "needs", word: "Connected, no tools on" });
    expect(toolWords(connection())).toBe("No tools on");
    // A connection with a confirmed tool on is simply Connected; a non-OAuth one has no sign-in to wait for.
    const on = connection({ tools: [{ name: "whoami", class: "read", on: true }] });
    expect(wordOf(on, signedIn)).toEqual({ tone: "ok", word: "Connected" });
    expect(toolWords(on)).toBe("1 tool on");
    expect(wordOf(connection({ auth: { mode: "none" } }), undefined)).toEqual({ tone: "ok", word: "Ready" });
  });

  it("offers the server's tools, off and marked New, when its dialog opens after sign-in", async () => {
    const sent: { path: string; body: unknown }[] = [];
    stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      sent.push({ path, body });
      if (path === "/api/connections/refresh") return ok({ ok: true, revision: 3, new_tools: 2, tools: [
        { name: "whoami", description: "Who am I", proposed: "read", known: false },
        { name: "get_spend", description: "Spend by team", proposed: "read", known: false },
      ] });
      if (path === "/api/connections/save") return ok({ identifier: "k-1", revision: 5 });
      throw new Error(`unexpected ${path}`);
    }));
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ListedDialog, { c: connection(), agents: [{ id: "a1", name: "Aiden", default: "read" }], signIn: signedIn, can: { signIn: true }, onClose: () => {}, onChanged: () => {} })));
    await flush();

    // One ask, for this connection, as soon as the dialog opens.
    expect(sent.filter((s) => s.path === "/api/connections/refresh")).toEqual([{ path: "/api/connections/refresh", body: { name: "aianalytics" } }]);
    expect(el.textContent).toContain("whoami");
    expect(el.textContent).toContain("get_spend");
    expect(el.textContent).toContain("New");

    // The owner saves without switching anything on: the tools are listed, off, so nothing is enabled behind their back.
    const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save changes")!;
    expect((save as HTMLButtonElement).disabled).toBe(false);
    await act(async () => save.click());
    await flush();
    const saved = sent.find((s) => s.path === "/api/connections/save")!;
    expect(saved.body).toMatchObject({ name: "aianalytics", revision: 3, tools: [
      { name: "whoami", class: "read", on: false },
      { name: "get_spend", class: "read", on: false },
    ] });
  });

  it("keeps the draft's revision when another session saves while the automatic refresh is in flight", async () => {
    const sent: { path: string; body: unknown }[] = [];
    let answer!: (r: unknown) => void;
    const inFlight = new Promise((resolve) => (answer = resolve));
    stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      sent.push({ path, body });
      if (path === "/api/connections/refresh") return inFlight;
      if (path === "/api/connections/save") return ok({ identifier: "k-1", revision: 5 });
      throw new Error(`unexpected ${path}`);
    }));
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    const agents = [{ id: "a1", name: "Aiden", default: "read" }, { id: "a2", name: "Rhea", default: null }] as const;
    const c = connection({ grants: { a1: { access: "read" }, a2: { access: "read" } } });
    await act(async () => root!.render(createElement(ListedDialog, { c, agents: [...agents], signIn: signedIn, can: { signIn: true }, onClose: () => {}, onChanged: () => {} })));
    await flush();

    // The owner edits a grant while the automatic refresh is still asking the server.
    const pick = [...el.querySelectorAll("select")][1] as HTMLSelectElement;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(pick, "off");
    await act(async () => pick.dispatchEvent(new Event("change", { bubbles: true })));
    await flush();

    // The refresh answers with the revision the other session's save left: the draft keeps its own.
    answer(ok({ ok: true, revision: 4, new_tools: 1, tools: [{ name: "whoami", description: "Who am I", proposed: "read", known: false }] }));
    await flush();
    const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save changes")!;
    expect((save as HTMLButtonElement).disabled).toBe(false);
    await act(async () => save.click());
    await flush();
    const saved = sent.find((s) => s.path === "/api/connections/save")!;
    expect(saved.body).toMatchObject({ name: "aianalytics", revision: 3, grants: { a1: { access: "read" } }, tools: [{ name: "whoami", class: "read", on: false }] });
  });
});

describe("a form connection's banner selection", () => {
  const view = (states: Record<string, string>) => ({
    ready: true,
    agents: [],
    connections: [connection({ name: "expired" }), connection({ name: "never" }), connection({ name: "key", auth: { mode: "header" } })],
    signIns: Object.fromEntries(Object.entries(states).map(([n, state]) => [n, { state, configured: true, since: "2026-12-05T00:00:00.000Z" }])),
  });
  it("banners an expired sign-in, never one that was never done or needs no sign-in", () => {
    expect(lapsedListed(view({ expired: "expired", never: "missing", key: "missing" }) as never).map((c) => c.name)).toEqual(["expired"]);
    expect(lapsedListed(view({ expired: "missing", never: "missing" }) as never)).toEqual([]);
  });
});
