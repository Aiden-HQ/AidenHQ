// Module pages and Add › Installed on the kernel's Board API: a page's proposal shows in a bar outside the frame and Save sends only
// its keys; the frame is bridged for its own document only; a module switch is live with Undo; Sign-ins set and clear one key.
import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { clearCache } from "../src/cache";
import { ModulePage } from "../src/ModulePage";
import { ModuleView } from "../src/ModuleView";
import { ModuleSettings } from "../src/module-settings";
import { AddView } from "../src/Add";
import { AddInstalled } from "../src/AddInstalled";
import type { PageRow } from "../src/kernel-modules";
import { answer, button, mountNode, type Sent, settle, stubApi, stubKernel, typeInto } from "./render";

afterEach(() => {
  settingsNow = settingsRead;
});

async function mount(node: ReturnType<typeof createElement>) {
  const el = await mountNode(node);
  return el;
}

// ------------------------------------------------------------------ the frame, its bar and Save

const page: PageRow = { id: "m-test", title: "Maintainer", icon: "modules", order: 0, module: "maintainer", ready: true };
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
  const sent = stubKernel((p, m, b) => {
    if (p === "/api/agents") return { roster: [], attention: { failed: [], idle: [], behind: [] } };
    if (p.startsWith("/api/settings?")) return settingsNow;
    if (p === "/api/pages/m-test/secret-maps") return { maps: [] };
    return route(p, m, b);
  });
  const el = await mount(createElement(ModuleView, { page, ...props }));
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

  it("reads the settings revisions again at Save when the read made at the start failed", async () => {
    const { el, fromFrame, sent } = await mountView((p, m) => (p === "/api/pages/m-test/tools/maintainer_configure" ? proposed(14) : p === "/api/settings" && m === "POST" ? { revision: "r1", rev: {} } : undefined));
    // The read the page makes when it starts is refused; the one at Save answers.
    settingsNow = answer({ code: "boom", why: "down" }, 500) as never;
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }));
    await settle();
    settingsNow = settingsRead;
    await act(async () => fromFrame(call("t1", 14)));
    await settle();
    await act(async () => button(el, "Save").click());
    await settle(12);
    expect(sent.find((s) => s.path === "/api/settings" && s.method === "POST")?.body).toMatchObject({ changes: [{ value: 14, base: 4 }] });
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

  it("answers a page's model catalog request with the board's own catalog read, and an empty list when it can't be read", async () => {
    const mute = { id: "acme/no-tools", name: "Acme: No tools", in: 1, cachedIn: 0, out: 4, output: 1000, context: null, created: null, tools: false, reasoning: false };
    const luna = { id: "~openai/gpt-luna-latest", name: "OpenAI: GPT Luna", in: 1, cachedIn: 0, out: 4, output: 1000, context: 400000, created: null, tools: true, reasoning: true };
    let ok = true, answerProvider = "openrouter";
    const { fake, fromFrame, sent } = await mountView((p) => (p === "/api/models" ? (ok ? { provider: answerProvider, models: [luna, mute] } : answer({ code: "not_ready", why: "loading" }, 503)) : undefined));
    await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }));
    await settle();
    await act(async () => fromFrame({ jsonrpc: "2.0", id: "c1", method: "aidenhq/models", params: {} }));
    await settle();
    expect((fake.posts.find((m) => m.id === "c1") as { result: unknown }).result).toEqual({ models: [luna] }); // a model that cannot call tools is left out
    expect(sent.filter((s) => s.path === "/api/models").length).toBe(1); 
    ok = false;
    await act(async () => fromFrame({ jsonrpc: "2.0", id: "c2", method: "aidenhq/models", params: {} }));
    await settle();
    expect((fake.posts.find((m) => m.id === "c2") as { result: unknown }).result).toEqual({ models: [] });
    // Module model ids are OpenRouter's: another active provider's models are never offered.
    ok = true;
    answerProvider = "chatgpt";
    await act(async () => fromFrame({ jsonrpc: "2.0", id: "c3", method: "aidenhq/models", params: {} }));
    await settle();
    expect((fake.posts.find((m) => m.id === "c3") as { result: unknown }).result).toEqual({ models: [] });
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
    expect(save.body).toMatchObject({ changes: [{ value: 14 }] });
  });

});

// ------------------------------------------------------------------ Modules

const mod = (name: string, over: Record<string, unknown> = {}) => ({ name, title: name.toUpperCase(), description: `${name} module`, tier: "official", on: true, running: true, why: null, source: null, rev: 3, requires: [], neededBy: [], advisories: [], newer: null, brings: "agents", ...over });

describe("Add › Installed", () => {
  it("turns a module on at once with Undo, and asks before turning one off", async () => {
    const sent = stubKernel((p, m, b) => {
      if (p === "/api/modules") return { modules: [mod("github"), mod("slack", { on: false, running: false })], library: [], problems: [] };
      if (p === "/api/settings" && m === "POST") return { revision: "rev-1", rev: {} };
      if (p === "/api/settings/undo") return { revision: "rev-2", rev: {} };
      void b;
      return undefined;
    });
    const el = await mount(createElement(AddView, { view: "installed" }));
    await settle();
    expect(el.textContent).toContain("GITHUB");
    // Turning on files at once, on the revision the row carried.
    const slack = el.querySelector("[aria-label='SLACK: off']") as HTMLButtonElement;
    await act(async () => slack.click());
    await settle();
    const on = sent.find((s) => s.path === "/api/settings" && s.method === "POST")!;
    expect(on.body).toMatchObject({ changes: [{ subject: { kind: "module", module: "slack" }, value: { on: true }, base: 3 }] });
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

  it("Browse asks with the module's note before Add turns it on", async () => {
    const sent = stubKernel((p, m) => {
      if (p === "/api/modules") return { modules: [mod("browser", { brings: "apps", on: false, running: false, turnOnNote: "About 0.5 GB to download." })], library: [], problems: [] };
      if (p === "/api/settings" && m === "POST") return { revision: "rev-1", rev: {} };
      if (p === "/api/marketplaces") return { marketplaces: [] };
      if (p === "/api/connections") return { tiles: [], added: [], groups: [] };
      return undefined;
    });
    const el = await mount(createElement(AddView, {}));
    await settle();
    await act(async () => button(el, "Add").click());
    await settle();
    expect(document.body.textContent).toContain("About 0.5 GB to download.");
    expect(sent.filter((s) => s.path === "/api/settings" && s.method === "POST")).toHaveLength(0);
    await act(async () => button(document.body, "Turn on").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/settings" && s.method === "POST")!.body).toMatchObject({ changes: [{ subject: { kind: "module", module: "browser" }, value: { on: true }, base: 3 }] });
  });

});

describe("Add: what is listed", () => {
  const modules = [mod("helpdesk"), mod("kanban", { brings: "apps", on: false, running: false }), mod("digest", { brings: "repeats", on: false, running: false }), mod("inbox_link", { brings: "connections", on: false, running: false }), mod("memory", { brings: "system" })];
  const routes = (p: string) => (p === "/api/modules" ? { modules, library: [], problems: [] } : p === "/api/marketplaces" ? { marketplaces: [] } : p === "/api/connections" ? { tiles: [], added: [], groups: [] } : undefined);

  it("names what each thing is, and leaves connections and system parts out", async () => {
    stubKernel(routes);
    const el = await mount(createElement(AddView, {}));
    await settle();
    const text = el.textContent ?? "";
    expect(text).toContain("KANBAN");
    expect(text).toContain("DIGEST");
    expect(text).toContain("Repeating tasks");
    expect(text).not.toContain("INBOX_LINK");
    expect(text).not.toContain("MEMORY");
  });

  it("keeps a system part off Installed and lists it under Settings, where it still turns off", async () => {
    stubKernel(routes);
    const installed = await mount(createElement(AddView, { view: "installed" }));
    await settle();
    expect(installed.querySelector("[aria-label='MEMORY: on']")).toBeNull();
    const system = await mount(createElement(AddInstalled, { system: true }));
    await settle();
    expect(system.querySelector("[aria-label='MEMORY: on']")).not.toBeNull();
    expect(system.textContent).not.toContain("HELPDESK");
  });
});

describe("Add: readiness", () => {
  it("counts a connection the owner added as connected", async () => {
    const sha = "a".repeat(40);
    const listing = { name: "recipe", marketplace: "acme", title: "Recipe", description: "d", sha, from: { url: "https://github.com/acme/m", path: "recipe" }, consent: { lines: [], needs: ["mine"], settings: [], sample: "", recipe: true, brings: "repeats" } };
    const tile = { name: "mine", module: "local", title: "Mine", view: { state: "connected" } };
    stubKernel((p) => (p === "/api/modules" ? { modules: [], library: [listing], problems: [] } : p === "/api/marketplaces" ? { marketplaces: [] } : p === "/api/connections" ? { tiles: [], added: [tile], groups: [] } : undefined));
    const el = await mount(createElement(AddView, { entry: "recipe" }));
    await settle();
    // The card names what it needs, and the added connection settles it: nothing is left to connect.
    expect(el.textContent).toContain("Needs Mine");
    expect(document.body.textContent).not.toContain("Needs Mine connected.");
  });
});

describe("Add: install", () => {
  it("says adding it runs its code, shows what it hands out here, and adds it with exactly that", async () => {
    const sha = "a".repeat(40);
    const listing = { name: "chaser", marketplace: "acme", title: "Chaser", description: "d", sha, from: { url: "https://github.com/acme/m", path: "chaser" }, consent: { lines: [{ text: "Chaser can read and change slack", class: "serious" }], needs: [], settings: [], sample: "", recipe: false, brings: "agents" } };
    const effective = { chaser: ["slack.slack_read_channel:read"] };
    const sent = stubKernel((p, m) => {
      if (p === "/api/modules") return { modules: [], library: [listing], problems: [] };
      if (p === "/api/marketplaces") return { marketplaces: [] };
      if (p === "/api/connections") return { tiles: [], added: [], groups: [] };
      if (p === "/api/library/consent" && m === "POST") return { consent: { lines: [{ text: "Chaser can read slack", class: "notable" }], needs: [], settings: [], sample: "", recipe: false, brings: "agents" }, effective, added: [] };
      if (p === "/api/library/install" && m === "POST") return { revision: "rev-i", rev: {} };
      return undefined;
    });
    const el = await mount(createElement(AddView, { entry: "chaser" }));
    await settle();
    expect(sent.find((s) => s.path === "/api/library/consent")!.body).toEqual({ marketplace: "acme", name: "chaser", pin: { url: listing.from.url, path: "chaser", sha } });
    expect(document.body.textContent).toContain("Adding it runs its code on this server");
    expect(document.body.textContent).toContain("Chaser can read slack");
    expect(document.body.textContent).not.toContain("Chaser can read and change slack");
    await act(async () => button(document.querySelector<HTMLElement>("dialog")!, "Add").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/library/install")!.body).toEqual({ marketplace: "acme", name: "chaser", pin: { url: listing.from.url, path: "chaser", sha }, consent: effective, also: [] });
  });
});

describe("Add: sources", () => {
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
    await typeInto(i, v);
  };

  it("lists the saved sources with what runs from them, and adds one on the revision the kernel names for it", async () => {
    const sent = stubKernel(route([market]));
    const el = await mount(createElement(AddView, {}));
    await settle();
    await act(async () => button(el, "Manage sources").click());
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

});

describe("Add: sources, Cancel", () => {
  it("drops a lookup that is cancelled, so its answer saves nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sent = stubApi((p, m) => {
      if (p === "/api/modules") return answer({ modules: [], library: [], problems: [] });
      if (p === "/api/marketplaces" && m === "GET") return answer({ marketplaces: [] });
      if (p === "/api/marketplaces/resolve") return gate.then(() => answer({ sha: "b".repeat(40), date: "2026-12-01T00:00:00Z", rev: 3 }));
      if (p === "/api/settings") return answer({ revision: "rev-3", rev: {} });
      return undefined;
    });
    const el = await mount(createElement(AddView, {}));
    await settle();
    await act(async () => button(el, "Manage sources").click());
    await act(async () => button(el, "Add a source").click());
    const fill = (label: string, v: string) => typeInto(el.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement, v);
    await fill("Source name", "other");
    await fill("Source address", "https://github.com/acme/other");
    await act(async () => button(el, "Add source").click());
    await act(async () => button(el, "Cancel").click());
    await act(async () => button(el, "Add a source").click());
    await fill("Source name", "second");
    await act(async () => (release(), await settle()));
    expect(sent.some((s) => s.path === "/api/settings" && s.method === "POST")).toBe(false);
    expect((el.querySelector('input[aria-label="Source name"]') as HTMLInputElement).value).toBe("second");
  });
});

describe("module page Contents", () => {
  it("lists its connections and README, and pauses a routine on its revision", async () => {
    const routine = { id: "s-1", key: "digest", title: "Morning digest", agent: { key: "iris", name: "Iris" }, cron: "0 8 * * *", tz: "Asia/Dubai", paused: false, nextRunAt: null, waiting: [], revs: { paused: 5, cron: 1, tz: 1 } };
    const sent = stubKernel((p, m) => {
      if (p === "/api/modules") return { modules: [mod("github")], library: [], problems: [] };
      if (p === "/api/pages") return { pages: [] };
      if (p === "/api/modules/github/contents") return { connections: [{ name: "github", status: "needs_connect", problem: null }], routines: [routine], agents: [{ key: "watcher", name: "Watcher", on: true }], readme: "# GitHub\nWatches your repos." };
      if (p === "/api/settings" && m === "POST") return { revision: "rev-r", rev: {} };
      return undefined;
    });
    const el = await mount(createElement(ModulePage, { name: "github", tab: "contents" }));
    expect(el.textContent).toContain("Not connected");
    expect(el.textContent).toContain("Watches your repos.");
    await act(async () => button(el, "Pause").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/settings" && s.method === "POST")!.body).toMatchObject({ changes: [{ subject: { kind: "schedule", schedule: "s-1", field: "paused" }, value: true, base: 5 }] });
  });
});

describe("module page update", () => {
  it("reads what the update hands out on this server, marks what is new, and updates with exactly that; a moved listing is read again", async () => {
    const from = { marketplace: "acme", url: "https://github.com/acme/mods", path: "gadget", sha: "a".repeat(40) };
    const newer = { url: from.url, path: from.path, sha: "b".repeat(40) };
    const effective = { gadget: ["slack.post:write"] };
    let calls = 0;
    const sent = stubKernel((p, m) => {
      if (p === "/api/modules") return { modules: [mod("gadget", { tier: "third-party", source: from, newer })], library: [], problems: [] };
      if (p === "/api/pages") return { pages: [] };
      if (p === "/api/modules/gadget/consent" && m === "POST")
        return calls++ === 0
          ? answer({ code: "moved", why: "gadget changed while you were reading: its marketplace now lists another version. Read the update again." }, 409)
          : { consent: { lines: [{ text: "Gadget can read and change slack", class: "serious" }], needs: [], settings: [], sample: "", recipe: false, brings: "agents" }, effective, added: ["Gadget can read and change slack"] };
      if (p === "/api/modules/gadget/update" && m === "POST") return { revision: "rev-u", rev: {} };
      return undefined;
    });
    const el = await mount(createElement(ModulePage, { name: "gadget", tab: "overview" }));
    expect(el.textContent).toContain(`at commit ${"b".repeat(10)}`);
    await act(async () => button(el, "Update").click());
    await settle();
    expect(sent.find((s) => s.path === "/api/modules/gadget/consent")!.body).toEqual({ pin: newer });
    expect(el.textContent).toContain("changed while you were reading");
    expect(sent.some((s) => s.path === "/api/modules/gadget/update")).toBe(false);
    await act(async () => button(el, "Update").click());
    await settle();
    expect(el.textContent).toContain("Gadget can read and change slack");
    expect(el.textContent).toContain("New");
    const confirm = [...el.querySelectorAll("dialog button")].find((b) => b.textContent === "Update") as HTMLButtonElement;
    await act(async () => confirm.click());
    await settle();
    expect(sent.find((s) => s.path === "/api/modules/gadget/update")!.body).toEqual({ pin: newer, consent: effective });
  });
});

// ------------------------------------------------------------------ a module's settings

describe("module settings", () => {
  const rows = (over: Record<string, unknown> = {}) => ({
    rows: [{ subject: { kind: "setting", key: "days" }, key: "setting:days", value: 3, rev: 5, overridden: false, active: true, decl: { title: "Days", type: "number", min: 1, max: 30, whole: true, ...over } }],
    revisions: [],
  });
  const type = (el: Element, value: string) => typeInto(el.querySelector("input")!, value);

  it("checks a number's bounds before Save, saves on the shown revision, and offers Undo", async () => {
    const sent = stubKernel((p, m) => (p.startsWith("/api/settings?") ? rows() : p === "/api/settings" && m === "POST" ? { revision: "rev-4", rev: {} } : undefined));
    const el = await mount(createElement(ModuleSettings, { scope: "acme" }));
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

  it("edits a map as JSON, refuses before Save what the kernel refuses, and saves the parsed map", async () => {
    const row = { subject: { kind: "setting", key: "limits" }, key: "setting:limits", value: { a: 1 }, rev: 2, overridden: false, active: true, decl: { title: "Limits", type: "object" } };
    const sent = stubKernel((p, m) => (p.startsWith("/api/settings?") ? { rows: [row], revisions: [] } : p === "/api/settings" && m === "POST" ? { revision: "rev-5", rev: {} } : undefined));
    const el = await mount(createElement(ModuleSettings, { scope: "acme" }));
    await settle();
    const area = () => el.querySelector("textarea")!;
    await typeInto(area(), '{ "bad key": 1 }');
    expect(el.textContent).toContain("Needs bad key isn't a key");
    expect(button(el, "Save").disabled).toBe(true);
    await typeInto(area(), '{ "a": 2, "b": [true] }');
    await act(async () => button(el, "Save").click());
    await settle();
    expect(sent.find((s) => s.method === "POST")!.body).toEqual({ changes: [{ subject: { kind: "setting", key: "limits" }, value: { a: 2, b: [true] }, base: 2 }] });
  });
});

// ------------------------------------------------------------------ Sign-ins
