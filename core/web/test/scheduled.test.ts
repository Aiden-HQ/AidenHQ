// Tasks › Scheduled (web/src/Scheduled.tsx): Run now makes one request id per press and resends it on a retry, so a dropped
// answer never starts a second task; Pause is a live save of the schedule's `paused` field on its own revision.
import { describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { ScheduledView } from "../src/Scheduled";
import type { ScheduledRow } from "../src/kernel-ops";
import { stubGlobal } from "./stubs";
import { fakeEvents, mountNode, settle, typeInto, unmount } from "./render";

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
  maintenance: false,
};
const board = { buckets: { triage: [], today: [], tomorrow: [], later: [], backlog: [] }, work: [], done: [], schedules: [row], assignees: [], labels: [], projects: [], asOf: "2026-12-07T08:00:00Z", timezone: "UTC", timeFormat: "24h", appHosts: {}, agentsActive: 0, spend: null };
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

async function mount(post: (path: string, body: unknown) => ReturnType<typeof reply>, rows: ScheduledRow[] = [row], current: { rows: ScheduledRow[] } = { rows }) {
  const posts: { path: string; body: unknown }[] = [];
  fakeEvents();
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") return path === "/api/board" ? reply(200, { ...board, schedules: current.rows }) : reply(404, { code: "not_found", why: path });
    const body: unknown = JSON.parse(String(init.body));
    posts.push({ path, body });
    return post(path, body);
  }));
  const el = await mountNode(createElement(ScheduledView, {}));
  await settle();
  return { el, posts };
}
const button = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!;
const requestOf = (b: unknown) => (typeof b === "object" && b !== null && "request" in b ? b.request : undefined);

describe("Scheduled", () => {
  it("Run now resends the same request id after a failed answer, and a new press gets a new one", async () => {
    let fail = true;
    const { el, posts } = await mount(() => (fail ? reply(502, {}) : reply(200, { task: "t1" })));
    await act(async () => button(el, "Run now").click());
    await settle();
    expect(el.textContent).toContain("Couldn't confirm");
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

  it("keeps the unconfirmed Run now request id when the view is left and opened again", async () => {
    let fail = true;
    const { el, posts } = await mount(() => (fail ? reply(502, {}) : reply(200, { task: "t1" })));
    await act(async () => button(el, "Run now").click());
    await settle();
    unmount();
    fail = false;
    const again = await mountNode(createElement(ScheduledView, {}));
    await settle();
    await act(async () => button(again, "Run now").click());
    await settle();
    const ids = posts.filter((p) => p.path.endsWith("/run")).map((p) => requestOf(p.body));
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it("a schedule whose connection is missing says which, with the link to connect it", async () => {
    const { el } = await mount(() => reply(200, {}), [{ ...row, waiting: ["google_calendar"] }]);
    expect(el.textContent).toContain("Waiting for Google calendar");
    expect(el.querySelector('a[href="#/connections"]')?.textContent).toBe("Connect");
  });

  it("Change time on a task's schedule saves the cron field on the revision the row showed", async () => {
    const tasked = { ...row, task: "22222222-2222-4222-8222-222222222222", revs: { ...row.revs, cron: 7 } };
    const { el, posts } = await mount(() => reply(200, { revision: "r2", rev: { [`schedule:${row.id}:cron`]: 8 } }), [tasked]);
    await act(async () => button(el, "Change").click());
    const box = el.querySelector<HTMLInputElement>(".sched-change input, .sched-change textarea")!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, "0 9 * * *");
    await act(async () => box.dispatchEvent(new Event("input", { bubbles: true })));
    await act(async () => button(el, "Save").click());
    await settle();
    expect(posts.some((p) => p.path.endsWith("/recurring"))).toBe(false);
    expect(posts).toEqual([{ path: "/api/settings", body: { changes: [{ subject: { kind: "schedule", schedule: row.id, field: "cron" }, value: "0 9 * * *", base: 7 }] } }]);
  });

  it("holds the time field while its save is out, so the closing save never hides a newer edit", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { el } = await mount(() => gate.then(() => reply(200, { revision: "r2", rev: {} })) as never);
    await act(async () => button(el, "Change").click());
    const box = () => el.querySelector<HTMLInputElement>(".sched-change input")!;
    await typeInto(box(), "every day at 9am");
    await act(async () => button(el, "Save").click());
    expect(box().disabled).toBe(true);
    await act(async () => (release(), await settle()));
    expect(el.querySelector(".sched-change")).toBeNull();
  });

  it("reads plain English into the one cron line it saves, and refuses what it can't read with examples that work", async () => {
    const { el, posts } = await mount(() => reply(400, { code: "invalid", why: "not a cron expression" }));
    await act(async () => button(el, "Change").click());
    const box = el.querySelector<HTMLInputElement>(".sched-change input")!;
    expect(box.value).toBe(row.cron);
    await typeInto(box, "blorp o'clock");
    expect(el.querySelector(".sched-preview")?.textContent).toContain("Try");
    expect(button(el, "Save").disabled).toBe(true);
    await typeInto(box, "every weekday at 9am");
    expect(el.querySelector(".sched-preview")?.textContent).toContain("next:");
    await act(async () => button(el, "Save").click());
    await settle();
    // What is saved is the parsed line, never the typed words; the server's refusal still shows.
    expect(posts.map((p) => (p.body as { changes: { value: string }[] }).changes[0]!.value)).toEqual(["0 9 * * 1-5"]);
    expect(el.textContent).toContain("not a cron expression");
    await typeInto(box, "0  8 * * 1-5");
    expect(el.querySelector(".sched-preview")?.textContent).toContain("next:");
    // The kernel's own aliases still save, as the line they stand for.
    await typeInto(box, "@daily");
    expect(button(el, "Save").disabled).toBe(false);
  });
});
