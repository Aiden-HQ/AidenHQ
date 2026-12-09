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
  revs: { paused: 3, cron: 0, tz: 0 },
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

  it("Pause saves the schedule's paused field on its revision", async () => {
    const { el, posts } = await mount(() => reply(200, { revision: "r1", rev: { [`schedule:${row.id}:paused`]: 4 } }));
    await act(async () => button(el, "Pause").click());
    await settle();
    expect(posts).toEqual([{ path: "/api/settings", body: { changes: [{ subject: { kind: "schedule", schedule: row.id, field: "paused" }, value: true, base: 3 } ] } }]);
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

  it("previews what the SDK can read, says so when it can't, and leaves the decision to the server", async () => {
    const { el, posts } = await mount(() => reply(400, { code: "invalid", why: "not a cron expression" }));
    await act(async () => button(el, "Change time").click());
    const box = el.querySelector<HTMLInputElement>(".sched-change input")!;
    expect(box.value).toBe(row.cron);
    const type = async (v: string) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, v);
      await act(async () => box.dispatchEvent(new Event("input", { bubbles: true })));
    };
    await type("every day at 9am");
    expect(el.querySelector(".sched-preview")?.textContent).toContain("No preview for this line");
    await act(async () => button(el, "Save").click());
    await settle();
    expect(posts.map((p) => (p.body as { changes: { value: string }[] }).changes[0]!.value)).toEqual(["every day at 9am"]);
    expect(el.textContent).toContain("not a cron expression");
    await type("0  8 * * 1-5");
    expect(el.querySelector(".sched-preview")?.textContent).toContain("next:");
    await type("0 0 29 2 *");
    expect(el.querySelector(".sched-preview")?.textContent).not.toContain("No preview");
  });

  it("names the schedule's own time zone for the next run, and shows a step that restarts each hour as its line", async () => {
    const { el } = await mount(() => reply(200, { revision: "r3", rev: {} }), [{ ...row, tz: "Pacific/Kiritimati", nextRunAt: "2026-12-08T04:00:00Z", cron: "*/45 * * * *" }, { ...row, id: "s9", title: "Odd zone", tz: "Not/AZone", nextRunAt: "2026-12-08T04:00:00Z" }]);
    expect(el.querySelector(".sched-next")?.textContent).toContain("6:00");
    expect(el.textContent).toContain("4:00");
    expect(el.querySelector(".sched-when")?.textContent).toContain("*/45 * * * *");
  });

  it("saves a change on the revision the draft began with, even after another tab's save refreshed the row", async () => {
    const current = { rows: [row] };
    const { el, posts } = await mount(() => reply(409, { code: "stale_base", why: "changed" }), [row], current);
    await act(async () => button(el, "Change time").click());
    const box = el.querySelector<HTMLInputElement>(".sched-change input, .sched-change textarea")!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, "0 9 * * *");
    await act(async () => box.dispatchEvent(new Event("input", { bubbles: true })));
    current.rows = [{ ...row, revs: { ...row.revs, cron: 5 } }];
    await act(async () => {
      FakeEventSource.last!.emit("settings");
      await new Promise((r) => setTimeout(r, 300));
    });
    await act(async () => button(el, "Save").click());
    await settle();
    expect(posts[0]!.body).toMatchObject({ changes: [{ base: 0 }] });
    expect(el.textContent).toContain("changed elsewhere");
  });

  it("labels the last slot as due, not as a run", async () => {
    const { el } = await mount(() => reply(200, {}), [{ ...row, lastRunAt: "2026-12-06T08:00:00Z" }]);
    expect(el.textContent).toContain("Last due");
    expect(el.textContent).not.toContain("Last ran");
  });
});
