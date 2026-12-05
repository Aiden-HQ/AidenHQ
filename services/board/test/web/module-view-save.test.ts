import { afterEach, expect, test, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ModuleView } from "../../web/src/ModuleView";
import type { PageRow } from "../../web/src/types";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  unstubAllGlobals();
});

const page: PageRow = { id: "m-test", title: "Maintainer", icon: "modules", order: 0, module: "maintainer", write_tools: ["maintainer_configure"] };
const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const change = (value: number) => ({ structuredContent: { _aidenhq: { settings_change: [{ kind: "setting", key: `acme|no_reply_days`, value }] } } });

/** Mount ModuleView with a fake frame window that the board's posts arrive at and which posts back as the frame. */
async function mountView() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModuleView, { page, onSignIn: () => {} })));
  const frame = el.querySelector("iframe") as HTMLIFrameElement;
  const fake = fakeFrame();
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => fake.win });
  const fromFrame = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: fake.win as unknown as Window }));
  return { el, fake, fromFrame };
}

/** Let the component's pending promises, fetch answers and (real) timers run. */
const settle = async () => { for (let i = 0; i < 20; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 1)))); };

/** A stand-in for the page's frame: the board's posts arrive here, and this side posts back as the frame (source: the fake window). */
function fakeFrame() {
  const posts: any[] = [];
  const win = { postMessage: (m: any) => { posts.push(m); onPost?.(m); } };
  let onPost: ((m: any) => void) | undefined;
  return { win, posts, on: (fn: (m: any) => void) => (onPost = fn) };
}

test("Save flushes the page first and saves the newest proposal, not the last one the board saw", async () => {
  const saved: { kind: string; key: string; value: unknown }[][] = [];
  const calls: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    if (path === "/api/pages/m-test/call") {
      const body = JSON.parse(init!.body!) as { arguments: { value: number } };
      calls.push(`call ${body.arguments.value}`);
      return ok({ result: change(body.arguments.value) });
    }
    if (path === "/api/pages/m-test/save") {
      const body = JSON.parse(init!.body!) as { changes: { kind: string; key: string; value: unknown }[] };
      calls.push(`save ${body.changes[0]!.value}`);
      saved.push(body.changes);
      return ok({ identifier: "chg-1" });
    }
    throw new Error(`unexpected ${path}`);
  }));

  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModuleView, { page, onSignIn: () => {} })));

  const frame = el.querySelector("iframe") as HTMLIFrameElement;
  const fake = fakeFrame();
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => fake.win });
  const fromFrame = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: fake.win as unknown as Window }));

  // The page initialises, then proposes 1 (what the board has already accepted).
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { flush: true } } }));
  await settle();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 1 } } }));
  await settle();
  expect(calls).toEqual(["call 1"]);
  expect(el.textContent).toContain("Save");

  // Typing 14 is still behind the page's debounce: nothing has been posted. Save must ask the page to flush before reading the draft,
  // and the flushed proposal (14) is posted while the flush is unanswered.
  fake.on(async (m: any) => {
    if (m.method !== "ui/flush") return;
    calls.push("flush");
    fromFrame({ jsonrpc: "2.0", id: "t2", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 14 } } });
    // The board answers that call before the page can say the flush is done.
    while (!calls.includes("call 14")) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 5));
    expect(saved).toHaveLength(0);
    fromFrame({ jsonrpc: "2.0", id: m.id, result: {} });
  });

  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => save.click());
  await settle();
  expect(calls).toEqual(["call 1", "flush", "call 14", "save 14"]);
  expect(saved[0]![0]).toEqual({ kind: "setting", key: "acme|no_reply_days", value: 14 });
});

// A view that advertised ui/flush but doesn't answer: Save files nothing (a stale proposal would be the earlier draft), and a
// late answer to the timed-out flush doesn't resume it. The 3 s deadline runs on a fake clock, so the test doesn't wait it out.
test("Save saves nothing when a flush-supporting view doesn't answer, even if it answers late", async () => {
  const calls: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    if (path === "/api/pages/m-test/call") return ok({ result: change(1) });
    if (path === "/api/pages/m-test/save") { calls.push("save"); return ok({ identifier: "chg-1" }); }
    throw new Error(`unexpected ${path}`);
  }));

  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModuleView, { page, onSignIn: () => {} })));
  const frame = el.querySelector("iframe") as HTMLIFrameElement;
  const fake = fakeFrame();
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => fake.win });
  const fromFrame = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: fake.win as unknown as Window }));
  const flushRequest = () => fake.posts.find((m) => m.method === "ui/flush");
  // Fake time from here on: every settle step advances the clock, so the flush deadline can be crossed without wall-clock time.
  const tick = async (ms = 1) => { for (let i = 0; i < 20; i++) await act(async () => { vi.advanceTimersByTime(ms); await Promise.resolve(); }); };

  vi.useFakeTimers({ now: Date.now() });
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { flush: true } } }));
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "maintainer_configure", arguments: {} } }));
  await tick();
  expect(el.textContent).toContain("Save");

  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => void save.click());
  await tick();
  expect(flushRequest()).toBeDefined();
  // The deadline passes with no answer: nothing is filed, and the bar says so.
  await tick(200);
  expect(calls).toEqual([]);
  expect(el.textContent).toContain("Not saved");

  // The answer arrives after the timeout: it changes nothing.
  await act(async () => fromFrame({ jsonrpc: "2.0", id: flushRequest()!.id, result: {} }));
  await tick();
  expect(calls).toEqual([]);
});

// A view on an older kit (no flush capability at initialize) keeps the old Save path: no request, and no wait to time out.
test("an older view is not asked to flush and saves as before", async () => {
  const calls: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    if (path === "/api/pages/m-test/call") return ok({ result: change(3) });
    if (path === "/api/pages/m-test/save") { calls.push("save 3"); return ok({ identifier: "chg-1" }); }
    throw new Error(`unexpected ${path}`);
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModuleView, { page, onSignIn: () => {} })));
  const frame = el.querySelector("iframe") as HTMLIFrameElement;
  const fake = fakeFrame();
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => fake.win });
  const fromFrame = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: fake.win as unknown as Window }));
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }));
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "maintainer_configure", arguments: {} } }));
  await settle();
  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => save.click());
  await settle();
  expect(fake.posts.some((m) => m.method === "ui/flush")).toBe(false);
  expect(calls).toEqual(["save 3"]);
});

// The page's latest edit was refused: flush drained the queue, but the newest proposal is the earlier one. Save must not file it
// (that would lose the refused edit's intent silently); the bar says the page's change was refused.
test("Save saves nothing when the page's newest proposal was refused", async () => {
  const calls: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    if (path === "/api/pages/m-test/call") {
      const body = JSON.parse(init!.body!) as { arguments: { value: number } };
      calls.push(`call ${body.arguments.value}`);
      // The module's own refusal, as the kernel forwards it: a result with isError, not a JSON-RPC error (kernel/sdk/src/module-mcp.ts).
      return body.arguments.value === 14 ? ok({ result: { isError: true, content: [{ type: "text", text: "Refused: not a fix label" }] } }) : ok({ result: change(body.arguments.value) });
    }
    if (path === "/api/pages/m-test/save") { calls.push("save"); return ok({ identifier: "chg-1" }); }
    throw new Error(`unexpected ${path}`);
  }));

  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModuleView, { page, onSignIn: () => {} })));
  const frame = el.querySelector("iframe") as HTMLIFrameElement;
  const fake = fakeFrame();
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => fake.win });
  const fromFrame = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: fake.win as unknown as Window }));
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { flush: true } } }));
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t0", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 1 } } }));
  await settle();
  // The page posts its new draft (14) on the flush, and the board answers it refused before the flush completes.
  let flushed = false;
  fake.on((m: any) => {
    if (m.method !== "ui/flush" || flushed) return;
    flushed = true;
    fromFrame({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 14 } } });
    fromFrame({ jsonrpc: "2.0", id: m.id, result: {} });
  });
  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => save.click());
  for (let i = 0; i < 40; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 2))));
  expect(calls).toEqual(["call 1", "call 14"]);
  expect(el.textContent).toContain("refused");
});

// A refusal is recorded inside the call's own promise (not the `.finally()` continuation Save can outrun): a flushed draft that
// comes back as a JSON-RPC error must stop the Save, which otherwise sees only the earlier accepted proposal.
test("Save saves nothing when the flushed draft's call answers with a JSON-RPC error", async () => {
  const calls: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    if (path === "/api/pages/m-test/call") {
      const body = JSON.parse(init!.body!) as { arguments: { value: number } };
      calls.push(`call ${body.arguments.value}`);
      return body.arguments.value === 14 ? ok({ error: { code: -32000, message: "refused" } }) : ok({ result: change(body.arguments.value) });
    }
    if (path === "/api/pages/m-test/save") { calls.push("save"); return ok({ identifier: "chg-1" }); }
    throw new Error(`unexpected ${path}`);
  }));

  const { el, fake, fromFrame } = await mountView();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { flush: true } } }));
  await settle();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t0", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 1 } } }));
  await settle();
  // The page posts 14 on the flush and says the flush is done as soon as the board has answered the call with an error.
  fake.on((m: any) => {
    if (m.method !== "ui/flush") return;
    fromFrame({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 14 } } });
    fromFrame({ jsonrpc: "2.0", id: m.id, result: {} });
  });
  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => save.click());
  for (let i = 0; i < 40; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 2))));
  expect(calls).toEqual(["call 1", "call 14"]);
  expect(el.textContent).toContain("refused");
});

// A read that fails (a run's detail while the module restarts) is not a refused draft: Save must still carry the settings proposal
// the page made, or one 502 on an unrelated tool would block every Save until the owner edits a setting again.
test("a failed read does not block Save of an unrelated settings proposal", async () => {
  const calls: string[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    if (path === "/api/pages/m-test/call") {
      const body = JSON.parse(init!.body!) as { name: string; arguments: { value?: number } };
      calls.push(`call ${body.name}`);
      if (body.name === "code_review_run_detail") return { ok: false, status: 502, text: async () => JSON.stringify({ error: "code-review didn't answer" }) };
      return ok({ result: change(body.arguments.value!) });
    }
    if (path === "/api/pages/m-test/save") { calls.push("save"); return ok({ identifier: "chg-1" }); }
    throw new Error(`unexpected ${path}`);
  }));

  const { el, fake, fromFrame } = await mountView();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { flush: true } } }));
  await settle();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t0", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 1 } } }));
  await settle();
  // A page's detail read fails; no settings draft is refused.
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "code_review_run_detail", arguments: { id: "r1" } } }));
  await settle();
  fake.on((m: any) => { if (m.method === "ui/flush") fromFrame({ jsonrpc: "2.0", id: m.id, result: {} }); });
  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => save.click());
  await settle();
  expect(calls).toEqual(["call maintainer_configure", "call code_review_run_detail", "save"]);
});

// The settings tool's first answered call is the refused one, and it lands while an earlier call of the same tool is still in
// flight; that earlier call then reports the older proposal. Whether a tool is a draft's is therefore decided at Save, once every
// call has answered, not from a prior success: Save must file nothing, or it would save 1 while the field shows 14.
test("Save saves nothing when a settings tool's first answered call is the refusal", async () => {
  const calls: string[] = [];
  let release1: (() => void) | undefined;
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    if (path === "/api/pages/m-test/call") {
      const body = JSON.parse(init!.body!) as { arguments: { value: number } };
      calls.push(`call ${body.arguments.value}`);
      // 14 is refused at once, while 1 is held: 14's refusal lands before 1's older proposal ever does.
      if (body.arguments.value === 14) return ok({ result: { isError: true, content: [{ type: "text", text: "Refused: days are 1 or more" }] } });
      await new Promise<void>((r) => (release1 = r));
      return ok({ result: change(body.arguments.value) });
    }
    if (path === "/api/pages/m-test/save") { calls.push("save"); return ok({ identifier: "chg-1" }); }
    throw new Error(`unexpected ${path}`);
  }));

  const { el, fake, fromFrame } = await mountView();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { flush: true } } }));
  await settle();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t0", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 1 } } }));
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 14 } } }));
  // Nothing is debounced in this page stand-in: the flush finds the queue drained and answers at once.
  fake.on((m: any) => { if (m.method === "ui/flush") fromFrame({ jsonrpc: "2.0", id: m.id, result: {} }); });
  await settle();
  // 1 lands now and its (older) proposal is what the bar shows.
  release1?.();
  for (let i = 0; i < 40; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 2))));
  expect(calls).toEqual(["call 1", "call 14"]);
  expect(el.textContent).toContain("Save");
  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => save.click());
  await settle();
  expect(calls).toEqual(["call 1", "call 14"]);
  expect(el.textContent).toContain("refused");
});

// A page may have more than one write tool. A refused edit from one whose first call is the refused one, while the bar still shows
// an earlier tool's proposal, must not be saved: the class comes from the page's write_tools, not from what has proposed so far.
test("Save saves nothing when a different write tool's first call is the refused edit", async () => {
  const two: PageRow = { ...page, write_tools: ["maintainer_configure", "maintainer_settings"] };
  const saved: unknown[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    if (path === "/api/pages/m-test/call") {
      const body = JSON.parse(init!.body!) as { name: string; arguments: { value?: number } };
      if (body.name === "maintainer_settings") return ok({ result: { isError: true, content: [{ type: "text", text: "Refused: not a setting" }] } });
      return ok({ result: change(body.arguments.value!) });
    }
    if (path === "/api/pages/m-test/save") { saved.push(1); return ok({ identifier: "chg-1" }); }
    throw new Error(`unexpected ${path}`);
  }));

  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModuleView, { page: two, onSignIn: () => {} })));
  const frame = el.querySelector("iframe") as HTMLIFrameElement;
  const fake = fakeFrame();
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => fake.win });
  const fromFrame = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: fake.win as unknown as Window }));
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { flush: true } } }));
  await settle();
  // maintainer_configure proposes 1 (accepted); then maintainer_settings' first call is refused, as the page's latest edit.
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t0", method: "tools/call", params: { name: "maintainer_configure", arguments: { value: 1 } } }));
  await settle();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "maintainer_settings", arguments: { value: 14 } } }));
  await settle();
  fake.on((m: any) => { if (m.method === "ui/flush") fromFrame({ jsonrpc: "2.0", id: m.id, result: {} }); });
  const save = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
  await act(async () => save.click());
  await settle();
  expect(saved).toEqual([]);
  expect(el.textContent).toContain("refused");
});

// A page that says it navigates keeps its frame when the route changes (the board tells it), and moves the address itself; any other page starts over.
test("a navigating page is told of a route change in place and moves the address with ui/navigate", async () => {
  stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/settings/changes") return ok({ changes: [] });
    if (path === "/api/agents/roster") return ok({ roster: [] });
    if (path.startsWith("/api/pages/m-test/secrets")) return ok({ maps: [] });
    throw new Error(`unexpected ${path}`);
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModuleView, { page, sub: "repos", onSignIn: () => {} })));
  const frame = el.querySelector("iframe") as HTMLIFrameElement;
  const fake = fakeFrame();
  Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => fake.win });
  const fromFrame = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, source: fake.win as unknown as Window }));
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appCapabilities: { navigate: true } } }));
  await settle();
  await act(async () => fromFrame({ jsonrpc: "2.0", id: 2, method: "ui/navigate", params: { route: "repos/acme/web" } }));
  expect(window.location.hash).toBe("#/team/m/m-test/repos/acme/web");
  await act(async () => root!.render(createElement(ModuleView, { page, sub: "prs", onSignIn: () => {} })));
  expect(el.querySelector("iframe")).toBe(frame);
  expect(fake.posts.some((m) => m.method === "ui/notifications/host-context-changed" && m.params.route === "prs")).toBe(true);
});
