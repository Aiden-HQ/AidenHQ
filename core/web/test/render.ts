// The one way a board test mounts a view in happy-dom: `renderView` renders an element against a stubbed API and records every
// request, `settle` lets effects and queries land, `fakeEvents` stands in for the live-updates stream. Importing this file
// registers the afterEach that unmounts, restores the globals and clears the board's caches; `app-fixture.ts`'s `mountApp`
// builds the whole App on it.
import { afterEach, vi } from "bun:test";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearCache } from "../src/cache";
import { dropDraftFiles } from "../src/drafts";
import { listen, resetEventsForTest } from "../src/events";
import { resetSignedOutForTest } from "../src/kernel";
import { dismissToast, toastsNow } from "../src/toast";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export type Sent = { path: string; method: string; body: unknown; signal?: AbortSignal };
/** A JSON body at `status`, in the shape `fetch` gives back. */
class Answer {
  readonly ok: boolean;
  constructor(readonly status: number, readonly body: unknown) {
    this.ok = status < 400;
  }
  text = async () => JSON.stringify(this.body);
}
export const answer = (body: unknown, status = 200) => new Answer(status, body);
export type Routes = (path: string, method: string, body: unknown, init?: RequestInit) => unknown;

let root: Root | undefined;

export const settle = async (n = 6, ms = 10) => {
  for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, ms))));
};

/** Stubs `fetch` with `routes` (first to answer wins; return undefined to fall through) and records each request into `sent`. */
export function stubApi(routes: Routes, fallback: Routes = (path) => answer({ error: `no route ${path}` }, 404)) {
  const sent: Sent[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ path, method, body, signal: init?.signal ?? undefined });
    return routes(path, method, body, init) ?? fallback(path, method, body, init);
  }));
  return sent;
}

/** Mounts `element` into a fresh container and returns it; `renderView` adds a stubbed API. */
export async function mountNode(element: ReactElement) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(element));
  return el;
}
/** `stubApi` for a kernel route table: a plain value answers 200, an `answer(body, status)` keeps its status, and an unhandled request is a 404 that names it. */
export function stubKernel(route: (path: string, method: string, body: any) => unknown) {
  return stubApi((path, method, body) => {
    const r = route(path, method, body);
    return r === undefined ? answer({ code: "not_found", why: `unexpected ${method} ${path}` }, 404) : r instanceof Answer ? r : answer(r);
  });
}
/** Renders `element` against `routes` (see `stubApi`), waits for the first load and returns the container and the requests. */
export async function renderView(element: ReactElement, routes: Routes, o: { fallback?: Routes; settles?: number } = {}) {
  const sent = stubApi(routes, o.fallback);
  const el = await mountNode(element);
  await settle(o.settles ?? 4);
  return { el, sent };
}
/** Types `value` into a field the way a person would: through the native setter, so React sees an input event. */
export const typeInto = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
/** The nth button in `el` whose text is exactly `word`. */
export const button = (el: ParentNode, word: string, nth = 0) => [...el.querySelectorAll("button")].filter((b) => b.textContent === word)[nth] as HTMLButtonElement;
/** Re-renders into the mounted root (a new route, a changed prop). */
export const rerender = (element: ReactElement) => act(async () => root!.render(element));
/** The words of the toasts on screen now, oldest first. */
export const toastTexts = () => toastsNow().map((t) => t.text);
/** The newest toast's action (Undo). */
export const toastAction = () => toastsNow().findLast((t) => t.action)?.action;
/** Unmounts the view now (a remount inside one test); the afterEach also restores the globals and caches. */
export function unmount() {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
}

class FakeEventSource {
  static readonly CLOSED = 2;
  static last: FakeEventSource | undefined;
  readyState = 0;
  onerror: (() => void) | null = null;
  private on = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(name: string, h: (e: MessageEvent) => void) {
    this.on.set(name, [...(this.on.get(name) ?? []), h]);
  }
  emit(name: string, data: string) {
    for (const h of this.on.get(name) ?? []) h(new MessageEvent(name, { data }));
  }
  close() {}
}
/** Replaces EventSource and opens the stream (App's frame opens it on the board); `emit` pushes a named event down it. */
export function fakeEvents() {
  stubGlobal("EventSource", FakeEventSource);
  listen();
  return { emit: (name: string, data: unknown = {}) => act(async () => FakeEventSource.last!.emit(name, JSON.stringify(data))) };
}

function reset() {
  unmount();
  location.hash = "";
  unstubAllGlobals();
  resetEventsForTest();
  resetSignedOutForTest();
  for (const t of toastsNow()) dismissToast(t.id);
  clearCache();
  dropDraftFiles();
  localStorage.clear();
}
afterEach(reset);
