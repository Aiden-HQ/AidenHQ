// The one live stream (events.ts): a `reset` refetches every mounted view, both its cached queries and its own loaders,
// and an event reaches only the views that listen for it.
import { afterEach, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useCached } from "../src/cache";
import { resetEventsForTest, useLive } from "../src/events";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static last: FakeEventSource | undefined;
  static readonly CLOSED = 2;
  readyState = 1;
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
}

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  resetEventsForTest();
  unstubAllGlobals();
});
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

it("reset refetches mounted views", async () => {
  stubGlobal("EventSource", FakeEventSource);
  const cached = vi.fn(async () => ({ n: 1 }));
  const loader = vi.fn();
  function View() {
    useCached("live-test", cached, { persist: false });
    useLive(["fleet"], loader);
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(createElement(View)));
  await wait(10);
  expect(FakeEventSource.last?.url).toBe("/api/events");
  expect(cached).toHaveBeenCalledTimes(1);
  expect(loader).toHaveBeenCalledTimes(1);

  // An event the view doesn't listen for refetches nothing; its own does, after the burst pause.
  act(() => FakeEventSource.last!.emit("tasks", JSON.stringify({ task: "t1" })));
  await wait(300);
  expect(loader).toHaveBeenCalledTimes(1);
  act(() => FakeEventSource.last!.emit("fleet"));
  await wait(300);
  expect(loader).toHaveBeenCalledTimes(2);

  act(() => FakeEventSource.last!.emit("reset"));
  await wait(10);
  expect(cached).toHaveBeenCalledTimes(2);
  expect(loader).toHaveBeenCalledTimes(3);
});
