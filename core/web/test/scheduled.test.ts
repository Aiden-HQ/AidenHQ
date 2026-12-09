// Tasks › Scheduled (web/src/Scheduled.tsx): Run now makes one request id per press and resends it on a retry, so a dropped
// answer never starts a second task; Pause is a live save of the schedule's `paused` field on its own revision.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ScheduledView } from "../src/Scheduled";
import type { ScheduledRow } from "../src/kernel-ops";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static readonly CLOSED = 2;
  static last: FakeEventSource | undefined;
  readyState = 0;
  onerror: (() => void) | null = null;
  private on = new Map<string, ((e: { data: string }) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(name: string, h: (e: { data: string }) => void) {
    this.on.set(name, [...(this.on.get(name) ?? []), h]);
  }
  emit(name: string) {
    for (const h of this.on.get(name) ?? []) h({ data: "{}" });
  }
  close() {}
}

const row: ScheduledRow = {
  id: "11111111-1111-4111-8111-111111111111",
  agent: { key: "aiden", name: "Aiden" },
  title: "Daily brief",
  cron: "0 8 * * 1-5",
  tz: "UTC",
  nextRunAt: "2026-12-08T08:00:00Z",
  lastRunAt: null,
  last: null,
  paused: false,
  waiting: [],
  task: null,
  model: null,
  modelDefault: null,
  revs: { paused: 3, cron: 0, tz: 0, model: 0 },
};
const board = { buckets: { triage: [], today: [], tomorrow: [], later: [], backlog: [] }, work: [], done: [], schedules: [row], assignees: [], labels: [], projects: [], asOf: "2026-12-07T08:00:00Z", timezone: "UTC", timeFormat: "24h", appHosts: {}, agentsActive: 0, spend: null };
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

async function mount(post: (path: string, body: unknown) => ReturnType<typeof reply>, rows: ScheduledRow[] = [row], current: { rows: ScheduledRow[] } = { rows }) {
  const posts: { path: string; body: unknown }[] = [];
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") return path === "/api/board" ? reply(200, { ...board, schedules: current.rows }) : reply(404, { code: "not_found", why: path });
    const body: unknown = JSON.parse(String(init.body));
    posts.push({ path, body });
    return post(path, body);
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ScheduledView, { onSignIn: () => {} })));
  await settle();
  return { el, posts };
}
const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
};
const button = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!;
const requestOf = (b: unknown) => (typeof b === "object" && b !== null && "request" in b ? b.request : undefined);

describe("Scheduled", () => {
  it("Run now resends the same request id after a failed answer, and a new press gets a new one", async () => {
    let fail = true;
    const { el, posts } = await mount(() => (fail ? reply(502, {}) : reply(200, { task: "t1" })));
    await act(async () => button(el, "Run now").click());
    await settle();
    expect(el.textContent).toContain("answered 502");
    fail = false;
    await act(async () => button(el, "Run now").click());
    await settle();
    expect(el.textContent).toContain("Started.");
    await act(async () => button(el, "Run now").click());
    await settle();
    const ids = posts.filter((p) => p.path.endsWith("/run")).map((p) => requestOf(p.body));
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("a schedule whose connection is missing says which, with the link to connect it", async () => {
    const { el } = await mount(() => reply(200, {}), [{ ...row, waiting: ["google_calendar"] }]);
    expect(el.textContent).toContain("Waiting for Google calendar");
    expect(el.querySelector('a[href="#/connections"]')?.textContent).toBe("Connect");
  });

  it("Change time on a task's schedule saves the cron field on the revision the row showed", async () => {
    const tasked = { ...row, task: "22222222-2222-4222-8222-222222222222", revs: { ...row.revs, cron: 7 } };
    const { el, posts } = await mount(() => reply(200, { revision: "r2", rev: { [`schedule:${row.id}:cron`]: 8 } }), [tasked]);
    await act(async () => button(el, "Change time").click());
    const box = el.querySelector<HTMLInputElement>(".sched-change input, .sched-change textarea")!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, "0 9 * * *");
    await act(async () => box.dispatchEvent(new Event("input", { bubbles: true })));
    await act(async () => button(el, "Save").click());
    await settle();
    expect(posts.some((p) => p.path.endsWith("/recurring"))).toBe(false);
    expect(posts).toEqual([{ path: "/api/settings", body: { changes: [{ subject: { kind: "schedule", schedule: row.id, field: "cron" }, value: "0 9 * * *", base: 7 }] } }]);
  });

  it("reads plain English into the one cron line it saves, and refuses what it can't read with examples that work", async () => {
    const { el, posts } = await mount(() => reply(400, { code: "invalid", why: "not a cron expression" }));
    await act(async () => button(el, "Change time").click());
    const box = el.querySelector<HTMLInputElement>(".sched-change input")!;
    expect(box.value).toBe(row.cron);
    const type = async (v: string) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, v);
      await act(async () => box.dispatchEvent(new Event("input", { bubbles: true })));
    };
    await type("blorp o'clock");
    expect(el.querySelector(".sched-preview")?.textContent).toContain("Try");
    expect(button(el, "Save").disabled).toBe(true);
    await type("every weekday at 9am");
    expect(el.querySelector(".sched-preview")?.textContent).toContain("next:");
    await act(async () => button(el, "Save").click());
    await settle();
    // What is saved is the parsed line, never the typed words; the server's refusal still shows.
    expect(posts.map((p) => (p.body as { changes: { value: string }[] }).changes[0]!.value)).toEqual(["0 9 * * 1-5"]);
    expect(el.textContent).toContain("not a cron expression");
    await type("0  8 * * 1-5");
    expect(el.querySelector(".sched-preview")?.textContent).toContain("next:");
    // The kernel's own aliases still save, as the line they stand for.
    await type("@daily");
    expect(button(el, "Save").disabled).toBe(false);
  });
});
