// Module pages and Agents › Modules on the kernel's Board API: a page's proposal shows in a bar outside the frame and Save sends only
// its keys; the frame is bridged for its own document only; a module switch is live with Undo; Sign-ins set and clear one key.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearCache } from "../src/cache";
import { ModulePage } from "../src/ModulePage";
import { ModuleView } from "../src/ModuleView";
import { ModuleSettings } from "../src/module-settings";
import { ModulesView } from "../src/Modules";
import { LibraryView } from "../src/Library";
import { SecretMaps } from "../src/SecretMaps";
import type { PageRow } from "../src/kernel-modules";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  clearCache();
  unstubAllGlobals();
  settingsNow = settingsRead;
});

type Sent = { path: string; method: string; body: any };
/** A raw response with a status; a route that returns a plain value answers 200 with it as the body. */
class Raw {
  constructor(readonly status: number, readonly body: unknown) {}
}
const answer = (body: unknown, status = 200) => new Raw(status, body);
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 5))));
};
/** Stubs fetch: `route` answers first (undefined falls through to an empty 404), every call is recorded. */
function kernel(route: (path: string, method: string, body: any) => unknown): Sent[] {
  const sent: Sent[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    sent.push({ path, method, body });
    const r = route(path, method, body);
    const raw = r === undefined ? new Raw(404, { code: "not_found", why: `unexpected ${method} ${path}` }) : r instanceof Raw ? r : new Raw(200, r);
    return { ok: raw.status < 400, status: raw.status, text: async () => JSON.stringify(raw.body) };
  }));
  return sent;
}
async function mount(node: ReturnType<typeof createElement>) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(node));
  return el;
}
const button = (el: Element, word: string, nth = 0) => [...el.querySelectorAll("button")].filter((b) => b.textContent === word)[nth] as HTMLButtonElement;

// ------------------------------------------------------------------ the frame, its bar and Save

const page: PageRow = { id: "m-test", title: "Maintainer", icon: "modules", order: 0, module: "maintainer" };
const row = (key: string, rev: number, title: string) => ({ subject: { kind: "setting", key }, key: `setting:${key}`, value: 1, rev, overridden: true, active: true, decl: { title } });
const settingsRead = { rows: [row("acme|no_reply_days", 4, "Days without a reply"), row("other", 9, "Other")], revisions: [] };
const proposed = (value: number) => ({ result: { content: [], structuredContent: { _aidenhq: { settings_change: [{ kind: "setting", key: "acme|no_reply_days", value }] } } }, proposal: [{ kind: "setting", key: "acme|no_reply_days", value }] });

function fakeFrame() {
  const posts: any[] = [];
  let onPost: ((m: any) => void) | undefined;
  const win = { postMessage: (m: any) => { posts.push(m); onPost?.(m); } };
  return { win, posts, on: (fn: (m: any) => void) => (onPost = fn) };
}
let settingsNow = settingsRead;
async function mountView(route: (path: string, method: string, body: any) => unknown, props: { sub?: string } = {}) {
  const sent = kernel((p, m, b) => {
    if (p === "/api/agents") return { roster: [], attention: { failed: [], idle: [], behind: [] } };
    if (p.startsWith("/api/settings?")) return settingsNow;
    if (p === "/api/pages/m-test/secret-maps") return { maps: [] };
    return route(p, m, b);
  });
  const el = await mount(createElement(ModuleView, { page, onSignIn: () => {}, ...props }));
  const frame = el.querySelector("iframe") as HTMLIFrameElement;
  const fake = fakeFrame();
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => fake.win });
  const fromFrame = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: fake.win as unknown as Window }));
  return { el, frame, fake, fromFrame, sent };
}
const call = (id: string, value: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "maintainer_configure", arguments: { value } } });

describe("module page", () => {
  it("a page's proposal shows in the bar outside the frame and Save sends only its keys", async () => {
    const { el, fromFrame, sent } = await mountView((p, m) => (p === "/api/pages/m-test/tools/maintainer_configure" ? proposed(14) : p === "/api/settings" && m === "POST" ? { revision: "r1", rev: {} } : undefined));
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }));
    await settle();
    await act(async () => fromFrame(call("t1", 14)));
    await settle();
    // The bar is the board's own, outside the frame, and names the setting by its title.
    const bar = el.querySelector(".mv-proposal")!;
    expect(bar.contains(el.querySelector("iframe"))).toBe(false);
    expect(bar.textContent).toContain("Days without a reply");
    expect(bar.textContent).toContain("14");
    expect(bar.textContent).not.toContain("acme|no_reply_days");
    await act(async () => button(el, "Save").click());
    await settle();
    const save = sent.find((s) => s.path === "/api/settings" && s.method === "POST")!;
    // Only the proposal's key, on the revision the page showed, scoped to this page.
    expect(save.body).toEqual({ changes: [{ subject: { kind: "setting", key: "acme|no_reply_days" }, value: 14, base: 4 }], page: "m-test" });
    expect(el.textContent).toContain("Saved");
    expect(el.querySelector(".mv-proposal")).toBeNull();
  });

  it("saves on the revision the page loaded with, so a change made elsewhere since is refused as stale", async () => {
    const { el, fromFrame, sent } = await mountView((p, m) => (p === "/api/pages/m-test/tools/maintainer_configure" ? proposed(14) : p === "/api/settings" && m === "POST" ? answer({ code: "stale_base", why: "changed", subject: "setting:acme|no_reply_days", value: 30, rev: 5 }, 409) : undefined));
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }));
    await settle();
    // Another tab saves the setting after the page loaded: the kernel's row is now at revision 5.
    settingsNow = { ...settingsRead, rows: [row("acme|no_reply_days", 5, "Days without a reply"), row("other", 9, "Other")] };
    await act(async () => fromFrame(call("t1", 14)));
    await settle();
    await act(async () => button(el, "Save").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/settings" && s.method === "POST")!.body.changes[0].base).toBe(4);
    expect(el.textContent).toContain("Changed elsewhere");
  });

  it("answers the frame's tool call as the MCP result its kit reads: the kernel's structured answer as structuredContent", async () => {
    const { fake, fromFrame } = await mountView((p) => (p === "/api/pages/m-test/tools/maintainer_config" ? { result: { repos: [{ repo: "acme/api" }] } } : p === "/api/pages/m-test/tools/note" ? { result: "plain words" } : p === "/api/pages/m-test/tools/notes" ? { result: { content: [] } } : undefined));
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }));
    await settle();
    await act(async () => fromFrame({ jsonrpc: "2.0", id: "r1", method: "tools/call", params: { name: "maintainer_config", arguments: {} } }));
    await act(async () => fromFrame({ jsonrpc: "2.0", id: "r2", method: "tools/call", params: { name: "note", arguments: {} } }));
    await settle();
    const answer = (id: string) => (fake.posts.find((m) => m.id === id) as { result: Record<string, unknown> }).result;
    expect(answer("r1")).toEqual({ content: [{ type: "text", text: JSON.stringify({ repos: [{ repo: "acme/api" }] }, null, 2) }], structuredContent: { repos: [{ repo: "acme/api" }] } });
    expect(answer("r2")).toEqual({ content: [{ type: "text", text: "plain words" }] });
    // A tool's own data with a `content` field is data, not an MCP envelope.
    await act(async () => fromFrame({ jsonrpc: "2.0", id: "r3", method: "tools/call", params: { name: "notes", arguments: {} } }));
    await settle();
    expect(answer("r3").structuredContent).toEqual({ content: [] });
  });

  it("hands a view's message to Ask Aiden as its own words only (the composer appends it to the draft)", async () => {
    localStorage.setItem("draft:first:chief-of-staff", "unsent words");
    const asked: unknown[] = [];
    const on = (e: Event) => asked.push((e as CustomEvent).detail);
    window.addEventListener("aidenhq:ask", on);
    try {
      const { fromFrame } = await mountView(() => undefined);
      await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }));
      await settle();
      await act(async () => fromFrame({ jsonrpc: "2.0", id: 2, method: "ui/message", params: { content: [{ type: "text", text: "From the module" }] } }));
      expect(asked).toEqual([{ text: "From the module" }]);
    } finally {
      window.removeEventListener("aidenhq:ask", on);
      localStorage.clear();
    }
  });

  it("Save asks the page to flush first and saves its newest proposal", async () => {
    const { el, fake, fromFrame, sent } = await mountView((p, m, b) => (p === "/api/pages/m-test/tools/maintainer_configure" ? proposed(b.arguments.value) : p === "/api/settings" && m === "POST" ? { revision: "r1", rev: {} } : undefined));
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { flush: true } } }));
    await settle();
    await act(async () => fromFrame(call("t1", 1)));
    await settle();
    // The page's debounced edit lands during the flush: the proposal it posts is the one saved.
    fake.on((m: any) => {
      if (m.method !== "ui/flush") return;
      fromFrame(call("t2", 14));
      setTimeout(() => fromFrame({ jsonrpc: "2.0", id: m.id, result: {} }), 20);
    });
    await act(async () => button(el, "Save").click());
    await settle(12);
    const save = sent.find((s) => s.path === "/api/settings" && s.method === "POST")!;
    expect(save.body.changes[0].value).toBe(14);
  });

  it("Save sends nothing when the page's newest edit was refused", async () => {
    let n = 0;
    const { el, fromFrame, sent } = await mountView((p) => {
      if (p !== "/api/pages/m-test/tools/maintainer_configure") return undefined;
      return ++n === 1 ? proposed(1) : answer({ code: "page_failed", why: "refused" }, 502);
    });
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }));
    await settle();
    await act(async () => fromFrame(call("t1", 1)));
    await settle();
    await act(async () => fromFrame(call("t2", 99)));
    await settle();
    await act(async () => button(el, "Save").click());
    await settle();
    expect(sent.some((s) => s.path === "/api/settings" && s.method === "POST")).toBe(false);
    expect(el.textContent).toContain("refused");
  });

  it("second document not bridged: a page that leaves its own view is stopped and its messages are ignored", async () => {
    const { el, frame, fromFrame, sent } = await mountView((p) => (p === "/api/pages/m-test/tools/maintainer_configure" ? proposed(5) : undefined));
    await act(async () => frame.dispatchEvent(new Event("load")));
    await act(async () => frame.dispatchEvent(new Event("load")));
    await settle();
    expect(el.textContent).toContain("left its own view");
    await act(async () => fromFrame(call("t1", 5)));
    await settle();
    expect(sent.some((s) => s.path.includes("/tools/"))).toBe(false);
    expect(el.querySelector(".mv-proposal")).toBeNull();
  });

  it("a navigating page is told of a route change in place and moves the address with ui/navigate", async () => {
    const { el, frame, fake, fromFrame } = await mountView(() => undefined, { sub: "repos" });
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { navigate: true } } }));
    await settle();
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 2, method: "ui/navigate", params: { route: "repos/acme/web" } }));
    expect(window.location.hash).toBe("#/agents/m/m-test/repos/acme/web");
    await act(async () => root!.render(createElement(ModuleView, { page, sub: "prs", onSignIn: () => {} })));
    expect(el.querySelector("iframe")).toBe(frame);
    expect(fake.posts.some((m) => m.method === "ui/notifications/host-context-changed" && m.params.route === "prs")).toBe(true);
  });
});

// ------------------------------------------------------------------ Modules

const mod = (name: string, over: Record<string, unknown> = {}) => ({ name, title: name.toUpperCase(), description: `${name} module`, tier: "official", on: true, running: true, why: null, source: null, rev: 3, requires: [], neededBy: [], advisories: [], newer: null, ...over });
const listing = { name: "extra", marketplace: "acme-market", title: "Extra", description: "An extra module", sha: "0123456789abcdef0123456789abcdef01234567", from: { url: "https://github.com/acme/mods", path: "extra" }, consent: { lines: [{ text: "Extra can read and change github", class: "serious" }], needs: ["github"], settings: [], sample: "", recipe: false } };

describe("Agents › Modules", () => {
  it("turns a module on at once with Undo, and asks before turning one off", async () => {
    const sent = kernel((p, m, b) => {
      if (p === "/api/modules") return { modules: [mod("github"), mod("slack", { on: false, running: false })], library: [], problems: [] };
      if (p === "/api/settings" && m === "POST") return { revision: "rev-1", rev: {} };
      if (p === "/api/settings/undo") return { revision: "rev-2", rev: {} };
      void b;
      return undefined;
    });
    const el = await mount(createElement(ModulesView, { onSignIn: () => {} }));
    await settle();
    expect(el.textContent).toContain("GITHUB");
    // Turning on files at once, on the revision the row carried.
    const slack = el.querySelector("[aria-label='SLACK: off']") as HTMLButtonElement;
    await act(async () => slack.click());
    await settle();
    const on = sent.find((s) => s.path === "/api/settings" && s.method === "POST")!;
    expect(on.body.changes).toEqual([{ subject: { kind: "module", module: "slack" }, value: { on: true }, base: 3 }]);
    expect(el.textContent).toContain("Saved");
    await act(async () => button(el, "Undo").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/settings/undo")!.body).toEqual({ revision: "rev-1" });
    // Turning off asks first.
    const before = sent.filter((s) => s.path === "/api/settings" && s.method === "POST").length;
    await act(async () => (el.querySelector("[aria-label='GITHUB: on']") as HTMLButtonElement).click());
    expect(sent.filter((s) => s.path === "/api/settings" && s.method === "POST").length).toBe(before);
    expect(document.body.textContent).toContain("Turn off GITHUB?");
  });

  it("Library installs a listing with Undo", async () => {
    const sent = kernel((p) => {
      if (p === "/api/modules") return { modules: [], library: [listing], problems: [] };
      if (p === "/api/library/install") return { revision: "rev-9", rev: {} };
      return undefined;
    });
    const el = await mount(createElement(LibraryView, { onSignIn: () => {}, entry: "extra@acme-market" }));
    await settle();
    expect(document.body.textContent).toContain("Install Extra");
    // The consent: what it can do (serious first), what it needs, the source to read; a source the owner added asks for a tick.
    expect(document.body.textContent).toContain("Extra can read and change github");
    expect(document.body.textContent).toContain("Serious");
    expect(document.body.textContent).toContain("From a source you added");
    expect(document.body.querySelector("a[href='https://github.com/acme/mods/tree/0123456789abcdef0123456789abcdef01234567/extra']")).not.toBeNull();
    const install = button(document.body as unknown as Element, "Install and turn on") as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    await act(async () => document.body.querySelector<HTMLInputElement>(".lib-understand input")!.click());
    expect(install.disabled).toBe(false);
    await act(async () => install.click());
    await settle();
    expect(sent.find((s) => s.path === "/api/library/install")!.body).toEqual({ marketplace: "acme-market", name: "extra", pin: { url: "https://github.com/acme/mods", path: "extra", sha: "0123456789abcdef0123456789abcdef01234567" } });
    expect(el.textContent).toContain("Saved");
  });
});

describe("Library sources", () => {
  const sha = "a".repeat(40);
  const market = { name: "acme-market", url: "https://github.com/acme/mods", sha, rev: 3, usedBy: ["extra"] };
  const route = (marketplaces: unknown[]) => (p: string) => {
    if (p === "/api/modules") return { modules: [], library: [], problems: [] };
    if (p === "/api/marketplaces") return { marketplaces };
    if (p === "/api/settings") return { revision: "rev-3", rev: {} };
    if (p === "/api/marketplaces/resolve") return { sha: "b".repeat(40), date: "2026-12-01T00:00:00Z", rev: 3 };
    return undefined;
  };
  const fill = async (el: Element, label: string, v: string) => {
    const i = el.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(i, v); i.dispatchEvent(new Event("input", { bubbles: true })); });
  };

  it("lists the saved sources with what runs from them, and adds one on the revision the kernel names for it", async () => {
    const sent = kernel(route([market]));
    const el = await mount(createElement(LibraryView, { onSignIn: () => {} }));
    await settle();
    expect(el.textContent).toContain("github.com/acme/mods");
    expect(el.textContent).toContain("aaaaaaaaaa");
    expect(el.textContent).toContain("In use by extra");
    expect(el.textContent).not.toContain("Coming with the next update");
    await act(async () => button(el, "Add a source").click());
    await fill(el, "Source name", "other");
    expect(button(el, "Add source").disabled).toBe(true);
    await fill(el, "Source address", "https://github.com/acme/other");
    await fill(el, "Source branch or tag", "v2");
    await act(async () => button(el, "Add source").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/marketplaces/resolve")!.body).toEqual({ url: "https://github.com/acme/other", ref: "v2", name: "other" });
    expect(sent.find((s) => s.path === "/api/settings")!.body).toEqual({ changes: [{ subject: { kind: "marketplace", name: "other" }, value: { url: "https://github.com/acme/other", sha: "b".repeat(40) }, base: 3 }] });
    expect(el.textContent).toContain("Saved");
    expect(sent.filter((s) => s.path === "/api/marketplaces").length).toBeGreaterThan(1);
  });

  it("moves a source on its revision and removes it with null, naming a refusal plainly", async () => {
    let refuse = true;
    const sent = kernel((p, m, b) => {
      if (p === "/api/settings" && m === "POST" && b.changes[0].value === null && refuse) return answer({ code: "in_use", why: "extra runs from acme-market: turn it off before removing the marketplace" }, 409);
      return route([market])(p);
    });
    const el = await mount(createElement(LibraryView, { onSignIn: () => {} }));
    await settle();
    await act(async () => button(el, "Move").click());
    await act(async () => button(el, "Move").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/marketplaces/resolve")!.body).toEqual({ url: market.url });
    expect(sent.find((s) => s.path === "/api/settings")!.body.changes[0]).toEqual({ subject: { kind: "marketplace", name: "acme-market" }, value: { url: market.url, sha: "b".repeat(40) }, base: 3 });
    await act(async () => button(el, "Remove").click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/settings").at(-1)!.body.changes[0]).toMatchObject({ value: null, base: 3 });
    expect(el.textContent).toContain("extra runs from acme-market: turn it off before removing the marketplace");
    expect(sent.filter((s) => s.path === "/api/settings")).toHaveLength(2);
  });
});

describe("Library sources: a refused address", () => {
  it("says why plainly and saves nothing", async () => {
    const sent = kernel((p) => {
      if (p === "/api/modules") return { modules: [], library: [], problems: [] };
      if (p === "/api/marketplaces") return { marketplaces: [] };
      if (p === "/api/marketplaces/resolve") return answer({ code: "fetch_refused", why: "could not read github.com/acme/none" }, 422);
      return undefined;
    });
    const el = await mount(createElement(LibraryView, { onSignIn: () => {} }));
    await settle();
    await act(async () => button(el, "Add a source").click());
    const set = async (label: string, v: string) => { const i = el.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement; await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(i, v); i.dispatchEvent(new Event("input", { bubbles: true })); }); };
    await set("Source name", "other");
    await set("Source address", "https://github.com/acme/none");
    await act(async () => button(el, "Add source").click());
    await settle();
    expect(el.textContent).toContain("could not read github.com/acme/none");
    expect(sent.some((s) => s.path === "/api/settings")).toBe(false);
  });
});

describe("module page Contents", () => {
  it("lists its connections and README, and pauses a routine on its revision", async () => {
    const routine = { id: "s-1", key: "digest", title: "Morning digest", agent: { key: "iris", name: "Iris" }, cron: "0 8 * * *", tz: "Asia/Dubai", paused: false, nextRunAt: null, waiting: [], revs: { paused: 5, cron: 1, tz: 1 } };
    const sent = kernel((p, m) => {
      if (p === "/api/modules") return { modules: [mod("github")], library: [], problems: [] };
      if (p === "/api/pages") return { pages: [] };
      if (p === "/api/modules/github/contents") return { connections: [{ name: "github", status: "needs_connect", problem: null }], routines: [routine], readme: "# GitHub\nWatches your repos." };
      if (p === "/api/settings" && m === "POST") return { revision: "rev-r", rev: {} };
      return undefined;
    });
    const el = await mount(createElement(ModulePage, { name: "github", tab: "contents", onSignIn: () => {} }));
    expect(el.textContent).toContain("Needs connecting");
    expect(el.textContent).toContain("Watches your repos.");
    await act(async () => button(el, "Pause").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/settings" && s.method === "POST")!.body.changes).toEqual([{ subject: { kind: "schedule", schedule: "s-1", field: "paused" }, value: true, base: 5 }]);
  });
});

describe("module page update", () => {
  it("offers the update the marketplace lists, names the commit it shows, and says when the listing moved meanwhile", async () => {
    const from = { marketplace: "acme", url: "https://github.com/acme/mods", path: "gadget", sha: "a".repeat(40) };
    const newer = { url: from.url, path: from.path, sha: "b".repeat(40) };
    let calls = 0;
    const sent = kernel((p, m) => {
      if (p === "/api/modules") return { modules: [mod("gadget", { tier: "third-party", source: from, newer })], library: [], problems: [] };
      if (p === "/api/pages") return { pages: [] };
      if (p === "/api/modules/gadget/update" && m === "POST") return calls++ === 0 ? answer({ code: "moved", why: "gadget changed while you were reading: its marketplace now lists another version. Read the update again." }, 409) : { revision: "rev-u", rev: {} };
      return undefined;
    });
    const el = await mount(createElement(ModulePage, { name: "gadget", tab: "overview", onSignIn: () => {} }));
    expect(el.textContent).toContain(`at commit ${"b".repeat(10)}`);
    await act(async () => button(el, "Update").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/modules/gadget/update")!.body).toEqual({ pin: newer });
    expect(el.textContent).toContain("changed while you were reading");
    await act(async () => button(el, "Update").click());
    await settle();
    expect(sent.filter((s) => s.method === "POST").map((s) => s.path)).toEqual(["/api/modules/gadget/update", "/api/modules/gadget/update"]);
  });
});

// ------------------------------------------------------------------ a module's settings

describe("module settings", () => {
  const rows = (over: Record<string, unknown> = {}) => ({
    rows: [{ subject: { kind: "setting", key: "days" }, key: "setting:days", value: 3, rev: 5, overridden: false, active: true, decl: { title: "Days", type: "number", min: 1, max: 30, whole: true, ...over } }],
    revisions: [],
  });
  const type = async (el: Element, value: string) => act(async () => {
    const i = el.querySelector("input") as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(i, value);
    i.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("checks a number's bounds before Save, saves on the shown revision, and offers Undo", async () => {
    const sent = kernel((p, m) => (p.startsWith("/api/settings?") ? rows() : p === "/api/settings" && m === "POST" ? { revision: "rev-4", rev: {} } : undefined));
    const el = await mount(createElement(ModuleSettings, { scope: "acme", onSignIn: () => {} }));
    await settle();
    await type(el, "99");
    expect(el.textContent).toContain("1 to 30");
    expect(button(el, "Save").disabled).toBe(true);
    await type(el, "7");
    await act(async () => button(el, "Save").click());
    await settle();
    expect(sent.find((s) => s.method === "POST")!.body).toEqual({ changes: [{ subject: { kind: "setting", key: "days" }, value: 7, base: 5 }] });
    expect(el.textContent).toContain("Saved");
  });

  it("a stale save shows what the value is now and keeps the draft until one is chosen", async () => {
    kernel((p, m) => (p.startsWith("/api/settings?") ? rows() : p === "/api/settings" && m === "POST" ? answer({ code: "stale_base", why: "changed", subject: "setting:days", value: 12, rev: 6 }, 409) : undefined));
    const el = await mount(createElement(ModuleSettings, { scope: "acme", onSignIn: () => {} }));
    await settle();
    await type(el, "7");
    await act(async () => button(el, "Save").click());
    await settle();
    expect(el.textContent).toContain("Changed elsewhere: 12");
    expect(button(el, "Use 12")).toBeTruthy();
    expect(button(el, "Keep mine")).toBeTruthy();
    expect((el.querySelector("input") as HTMLInputElement).value).toBe("7");
  });

  it("edits an unset list as items and sends a list", async () => {
    const list = { rows: [{ subject: { kind: "setting", key: "topics" }, key: "setting:topics", value: null, default: null, rev: 2, overridden: false, active: true, decl: { title: "Topics", type: "array", entry: "topic" } }], revisions: [] };
    const sent = kernel((p, m) => (p.startsWith("/api/settings?") ? list : p === "/api/settings" && m === "POST" ? { revision: "rev-9", rev: {} } : undefined));
    const el = await mount(createElement(ModuleSettings, { scope: "acme", onSignIn: () => {} }));
    await settle();
    await act(async () => button(el, "Add topic").click());
    await type(el, "a, b");
    await act(async () => button(el, "Save").click());
    await settle();
    expect(sent.find((s) => s.method === "POST")!.body.changes[0].value).toEqual(["a, b"]);
  });

  it("edits an existing list of text without asking for an agent per entry", async () => {
    const list = { rows: [{ subject: { kind: "setting", key: "addresses" }, key: "setting:addresses", value: ["a@x.com"], rev: 2, overridden: false, active: true, decl: { title: "Addresses", type: "array", entry: "address", pattern: "^[^@]+@[^@]+$" } }], revisions: [] };
    const sent = kernel((p, m) => (p.startsWith("/api/settings?") ? list : p === "/api/settings" && m === "POST" ? { revision: "rev-8", rev: {} } : undefined));
    const el = await mount(createElement(ModuleSettings, { scope: "acme", onSignIn: () => {} }));
    await settle();
    await type(el, "b@x.com");
    expect(button(el, "Save").disabled).toBe(false);
    await act(async () => button(el, "Save").click());
    await settle();
    expect(sent.find((s) => s.method === "POST")!.body.changes[0].value).toEqual(["b@x.com"]);
  });

  it("keeps Save off for a blank new entry in a pattern-checked list", async () => {
    const list = { rows: [{ subject: { kind: "setting", key: "addresses" }, key: "setting:addresses", value: ["a@x.com"], rev: 2, overridden: false, active: true, decl: { title: "Addresses", type: "array", entry: "address", pattern: "^[^@]+@[^@]+$" } }], revisions: [] };
    kernel((p) => (p.startsWith("/api/settings?") ? list : undefined));
    const el = await mount(createElement(ModuleSettings, { scope: "acme", onSignIn: () => {} }));
    await settle();
    await act(async () => button(el, "Add address").click());
    expect(button(el, "Save").disabled).toBe(true);
  });

  it("shows a host setting as applying, and waiting when no updater is running", async () => {
    kernel((p) => (p.startsWith("/api/settings?") ? { rows: [{ ...rows({ apply: "host" }).rows[0], host: "waiting_updater" }], revisions: [] } : undefined));
    const el = await mount(createElement(ModuleSettings, { scope: "acme", onSignIn: () => {} }));
    await settle();
    expect(el.textContent).toContain("Applies when the updater is running");
  });
});

// ------------------------------------------------------------------ Sign-ins

describe("secret maps panel", () => {
  it("sets one key's entry, never shows a stored value, and clears it", async () => {
    let set = false;
    const sent = kernel((p, m, b) => {
      if (m === "POST") return ((set = b.values !== null), { ok: true });
      const fields = [{ name: "username", label: "Username", kind: "text" }, { name: "password", label: "Password", kind: "password" }];
      return p === "/api/pages/ui-testing/secret-maps" ? { maps: [{ secret: "ui_logins", fields, keys: [{ key: "acme", set, listed: true }] }] } : undefined;
    });
    const el = await mount(createElement(SecretMaps, { page: "ui-testing", reload: 0, onSignIn: () => {} }));
    await settle();
    expect(el.textContent).toContain("Not set");
    await act(async () => button(el, "Set").click());
    const type = async (name: string, v: string) => act(async () => {
      const i = el.querySelector<HTMLInputElement>(`input[name=${name}]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(i, v);
      i.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(el.querySelector<HTMLInputElement>("input[name=password]")!.type).toBe("password");
    await type("username", "tester");
    await type("password", "s3cret-pw");
    await act(async () => button(el, "Save").click());
    await settle();
    expect(sent.find((s) => s.method === "POST")!.body).toEqual({ secret: "ui_logins", key: "acme", values: { username: "tester", password: "s3cret-pw" } });
    expect(el.innerHTML).not.toContain("s3cret-pw");
    await act(async () => button(el, "Clear").click());
    await settle();
    expect(sent.filter((s) => s.method === "POST")[1]!.body).toEqual({ secret: "ui_logins", key: "acme", values: null });
  });
});
