// A setup page kept open while the flow changes elsewhere (the pairing completed in another tab, or a secret was saved):
// the page re-reads its flow on the server's `setup` event rather than showing the state it loaded with.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SetupFlow } from "../../web/src/SetupFlow";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The page's EventSource, so a test can send the server's `setup` event. */
class FakeEventSource {
  static last: FakeEventSource | undefined;
  static readonly CLOSED = 2;
  readyState = 0;
  onerror: (() => void) | null = null;
  readonly listeners = new Map<string, Set<(e: { data: string }) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(name: string, h: (e: { data: string }) => void) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name)!.add(h);
  }
  emit(name: string, data = "{}") {
    for (const h of this.listeners.get(name) ?? []) h({ data });
  }
  close() {}
  static reset() {
    const last = FakeEventSource.last;
    if (last) {
      last.readyState = 2;
      last.onerror?.();
    }
    FakeEventSource.last = undefined;
  }
}

const flow = (paired: boolean) => ({
  module: "channel-telegram", order: 10, title: "Telegram", why: "Aiden in Telegram.", effort: "a minute", steps: "Paste the token.",
  secrets: ["telegram_token"], fields: [], present: { telegram_token: true }, signedIn: true, paired, done: paired, dismissed: false,
  pair_url: "http://telegram:8090/pair",
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  FakeEventSource.reset();
  unstubAllGlobals();
  vi.restoreAllMocks();
});

// Timers are faked: `settle` moves the page's debounce, its pending wait and the reads behind them forward, letting the promises
// each timer resolves settle (bun's vi has no advanceTimersByTimeAsync).
const pump = async (ms: number) => {
  for (let i = 0; i < ms / 10; i++)
    await act(async () => {
      vi.advanceTimersByTime(10);
      for (let j = 0; j < 10; j++) await Promise.resolve();
    });
};
const settle = () => pump(50);

describe("a setup page open while its flow changes", () => {
  it("re-reads the flow on a setup event, so a pairing made elsewhere shows without a reload", async () => {
    const state = { paired: false };
    const reads = { flows: 0 };
    const fetchMock = vi.fn(async (path: string) => {
      const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
      if (path === "/api/setup-flows") {
        reads.flows++;
        return json({ flows: [flow(state.paired)], board_url: "http://localhost:3121" });
      }
      if (path === "/api/organisations") return json({ organisations: [], suggested: null, chosen: null });
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `no route ${path}` }) };
    });
    stubGlobal("fetch", fetchMock);
    stubGlobal("EventSource", FakeEventSource);
    vi.useFakeTimers();

    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(SetupFlow, { module: "channel-telegram", onDone: () => {}, onSignIn: () => {} })));
    await settle();
    expect(reads.flows).toBe(1);
    expect(el.textContent).toContain("You can finish this later");

    // The pairing completes in another tab: the board announces the flow's change.
    state.paired = true;
    act(() => FakeEventSource.last!.emit("setup"));
    await pump(350); // the event's 250 ms debounce
    await settle();

    expect(reads.flows).toBe(2);
    expect(el.textContent).toContain("Telegram is set up.");
    expect(el.textContent).not.toContain("You can finish this later");
  });

  it("a connections event on a not-yet-signed-in flow shows Finishing connection, not the Connect prompt, until a read says signed in", async () => {
    // Any flow with a sign-in, not just Slack: a generic OAuth sign-in gives no Connect button on the page until its state is read.
    const signin = (signedIn: boolean) => ({
      module: "channel-hub", order: 20, title: "Hub", why: "A CRM.", effort: "a minute", steps: "Connect with your account.",
      secrets: ["hub_client_id"], fields: [], present: { hub_client_id: true }, signedIn, scopes: false, paired: false, done: signedIn, dismissed: false, signin: "hub",
    });
    const state = { signedIn: false };
    const reads = { flows: 0, fresh: [] as string[] };
    const fetchMock = vi.fn(async (path: string) => {
      const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
      if (path.startsWith("/api/setup-flows")) {
        reads.flows++;
        reads.fresh.push(new URL(path, "http://x").searchParams.get("fresh") ?? "");
        return json({ flows: [signin(state.signedIn)], board_url: "http://localhost:3121" });
      }
      if (path === "/api/organisations") return json({ organisations: [], suggested: null, chosen: null });
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `no route ${path}` }) };
    });
    stubGlobal("fetch", fetchMock);
    stubGlobal("EventSource", FakeEventSource);
    vi.useFakeTimers();

    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(SetupFlow, { module: "channel-hub", onDone: () => {}, onSignIn: () => {} })));
    await settle();
    // Not signed in yet: the Connect button is offered.
    const buttons = () => [...el.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons()).toContain("Connect");

    // A connections event for another flow, or an unnamed one (a test in another tab, a device code ending), refreshes but leaves
    // this page's Connect where it is: only one naming this flow means its sign-in just finished.
    for (const issue of ["other-module", undefined]) {
      act(() => FakeEventSource.last!.emit("connections", JSON.stringify(issue ? { issue } : {})));
      await pump(350);
      await settle();
      expect(buttons()).toContain("Connect");
      expect(el.textContent).not.toContain("Finishing connection…");
    }

    // The sign-in lands in the tab Connect opened. The read that follows still answers from before it settled: the page shows a
    // pending step instead of the Connect prompt, so it doesn't read as a failed sign-in or invite a second Connect.
    act(() => FakeEventSource.last!.emit("connections", JSON.stringify({ issue: "channel-hub" })));
    await pump(350); // the event's 250 ms debounce
    await settle();
    expect(el.textContent).toContain("Finishing connection…");
    expect(buttons()).not.toContain("Connect");
    // Its own event makes the read live for this flow, so the board doesn't answer from a cache a read before the sign-in wrote back.
    expect(reads.fresh.at(-1)).toBe("channel-hub");

    // The next read shows the sign-in: the pending step becomes Connected.
    state.signedIn = true;
    act(() => FakeEventSource.last!.emit("connections", JSON.stringify({ issue: "channel-hub" })));
    await pump(350);
    await settle();
    expect(el.textContent).toContain("Connected.");
    expect(el.textContent).not.toContain("Finishing connection…");
  });

  it("a two-path flow's Connect stage shows the same pending step, not a second Connect", async () => {
    const twoPath = (signedIn: boolean) => ({
      module: "channel-hub", order: 20, title: "Hub", why: "A CRM.", effort: "a minute", steps: "Sign in.", before_connect: "Press Allow.",
      secrets: ["hub_client_id"], fields: [], present: { hub_client_id: true }, signedIn, scopes: false, paired: false, done: signedIn, dismissed: false, signin: "hub",
      advanced: { title: "Hub bot", why: "A bot.", effort: "2 minutes", steps: "Make it.", capabilities: ["a bot"], secrets: [], fields: [], done: false },
    });
    const state = { signedIn: false };
    const fetchMock = vi.fn(async (path: string) => {
      const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
      if (path.startsWith("/api/setup-flows")) return json({ flows: [twoPath(state.signedIn)], board_url: "http://localhost:3121" });
      if (path === "/api/organisations") return json({ organisations: [], suggested: null, chosen: null });
      if (path === "/api/session") return json({ account: { email: "a@example.com" } });
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `no route ${path}` }) };
    });
    stubGlobal("fetch", fetchMock);
    stubGlobal("EventSource", FakeEventSource);
    vi.useFakeTimers();

    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(SetupFlow, { module: "channel-hub", onDone: () => {}, onSignIn: () => {} })));
    await settle();
    const buttons = () => [...el.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons()).toContain("Connect");

    act(() => FakeEventSource.last!.emit("connections", JSON.stringify({ issue: "channel-hub" })));
    await pump(350);
    await settle();
    expect(el.textContent).toContain("Finishing connection…");
    expect(buttons()).not.toContain("Connect");
  });

  it("the pending step falls back to the Connect prompt after 10 s, so a failed sign-in is still retryable", async () => {
    const signin = { module: "channel-hub", order: 20, title: "Hub", why: "A CRM.", effort: "a minute", steps: "Sign in.", secrets: ["hub_client_id"], fields: [], present: { hub_client_id: true }, signedIn: false, scopes: false, paired: false, done: false, dismissed: false, signin: "hub" };
    const fetchMock = vi.fn(async (path: string) => {
      const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
      if (path.startsWith("/api/setup-flows")) return json({ flows: [signin], board_url: "http://localhost:3121" });
      if (path === "/api/organisations") return json({ organisations: [], suggested: null, chosen: null });
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `no route ${path}` }) };
    });
    stubGlobal("fetch", fetchMock);
    stubGlobal("EventSource", FakeEventSource);
    vi.useFakeTimers();

    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(SetupFlow, { module: "channel-hub", onDone: () => {}, onSignIn: () => {} })));
    await pump(10);
    const buttons = () => [...el.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons()).toContain("Connect");

    // A sign-in lands but never shows as signed in (it failed or expired): after the wait the prompt is back.
    act(() => FakeEventSource.last!.emit("connections", JSON.stringify({ issue: "channel-hub" })));
    await pump(400); // the event's 250 ms debounce
    expect(el.textContent).toContain("Finishing connection…");
    expect(buttons()).not.toContain("Connect");

    await pump(10_000);
    expect(el.textContent).not.toContain("Finishing connection…");
    expect(buttons()).toContain("Connect");
  });
});
