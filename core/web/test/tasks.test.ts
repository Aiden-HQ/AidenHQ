// Tasks (web/src/Tasks.tsx) on the kernel's contract shapes: Mine's sections and drag, Delegated's lanes, assigning with a
// confirm and Undo, the quick add that hands a failed title back, and the one key map Mine, Delegated and All share.
import { describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { clearCache } from "../src/cache";
import { TaskPage } from "../src/Drawer";
import type { Board, Card, WorkCard } from "../src/kernel-tasks";
import { cardsOf, delegatedOf, upcomingGroups } from "../src/own-tasks";
import { TasksPage, type TasksTab } from "../src/Tasks";
import { useTasks } from "../src/tasks-state";
import { stubGlobal } from "./stubs";
import { refetchMounted } from "../src/events";
import { fakeEvents, mountNode, settle as wait, toastAction, toastTexts, typeInto } from "./render";

const TODAY = new Date().toISOString().slice(0, 10);
const plus = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const card = (n: number, title: string, over: Partial<Card> = {}): Card => ({
  id: uuid(n), identifier: `WOR-${n}`, title, status: "open", priority: "none", labels: [], assignee: "me", assigneeName: "You", filedBy: null,
  unread: false, createdAt: "2026-12-01T00:00:00Z", activityAt: "2026-12-06T00:00:00Z", projectId: null, parent: null, ...over,
});
const work = (n: number, title: string, lane: WorkCard["lane"], over: Partial<WorkCard> = {}): WorkCard => ({
  ...card(n, title, { assignee: "iris", assigneeName: "Iris" }), lane, failed: false, openChildren: 0, closedAt: null, ...over,
});
const board = (): Board => ({
  buckets: {
    triage: [card(1, "Triage the inbox")],
    today: [card(2, "Write the plan", { carried: 2 })],
    tomorrow: [card(3, "Call Sam", { scheduled: { date: plus(1), bucket: "tomorrow" } })],
    later: [card(4, "Book flights")],
    backlog: [card(5, "Read the paper"), card(6, "Renew passport", { scheduled: { date: plus(30), bucket: "backlog" } })],
  },
  work: [work(10, "Ship invoices", "working"), work(11, "Pick a week", "needs_you"), work(12, "Fix the build", "blocked", { failed: true }), work(13, "Draft notes", "queued"), work(14, "Sort labels", "done_today", { status: "done", closedAt: "2026-12-07T06:00:00Z" })],
  done: [], schedules: [],
  assignees: [{ key: "me", kind: "me", name: "Alex" }, { key: "iris", kind: "agent", name: "Iris" }],
  labels: [], projects: [], asOf: "2026-12-07T08:00:00Z", timezone: "UTC", timeFormat: "24h", appHosts: {}, agentsActive: 1, spend: null,
});

type Sent = { path: string; method: string; body: unknown };
const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
/** A response the test resolves when it wants the request to finish. */
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

/** A key press where a person's would land: on what holds focus. */
/** These views need 25 ms steps: at 10 ms the first reads are still half applied. */
const settle = (n = 6) => wait(n, 25);
const key = async (k: string, shiftKey = false) => (await act(async () => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true, cancelable: true }))), await settle(3));
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await settle(3);
};

/** How often the task page asked to close. */
let closes = 0;
function Page({ view }: { view: TasksTab | "task" }) {
  const t = useTasks();
  if (!t.board) return null;
  // "task": the task page (#/t/<id>) on the first card.
  return view === "task" ? createElement(TaskPage, { refId: uuid(1), t, onClose: () => closes++ }) : createElement(TasksPage, { t, view });
}

/** Mounts Tasks on a view against a stub kernel; `route` answers first (return undefined to fall through). */
async function mount(view: TasksTab | "task", route: (path: string, method: string, body: unknown, init?: RequestInit) => unknown = () => undefined) {
  const sent: Sent[] = [];
  fakeEvents();
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ path, method, body });
    const own = route(path, method, body, init);
    if (own !== undefined) return own;
    if (path === "/api/board") return answer(board());
    if (path.endsWith("/assign")) return answer({ ok: true, undo: { to: "me", plan: { bucket: "triage", planOn: null, rank: null, labels: [], priority: "none", since: null } } });
    if (path.endsWith("/plan")) return answer({ undo: { bucket: "triage", planOn: null, rank: null, labels: [], priority: "none", since: null } });
    if (path === "/api/tasks" && method === "POST") return answer({ id: uuid(99), identifier: "WOR-99" });
    if (method === "POST") return answer({ ok: true });
    return answer({ code: "not_found", why: "no route" }, 404);
  }));
  location.hash = "#/tasks";
  const el = await mountNode(createElement(Page, { view }));
  await settle();
  return { el, sent };
}
const posts = (sent: Sent[]) => sent.filter((s) => s.method === "POST").map((s) => ({ path: s.path, body: s.body }));
const section = (el: Element, name: string) => [...el.querySelectorAll<HTMLElement>(".tk-grp, .aw-lane")].find((s) => (s.querySelector(".tk-sh b, .aw-lane-h h2")?.textContent ?? "") === name)!;
const titles = (s: Element) => [...s.querySelectorAll(".ui-digest-open, .aw-title")].map((x) => x.textContent);
type DragEventWith = Event & { dataTransfer: unknown; clientY: number };
const dragEvent = (type: "dragover" | "drop", id: string, y: number): DragEventWith => {
  const e = new Event(type, { bubbles: true, cancelable: true }) as DragEventWith;
  Object.defineProperty(e, "dataTransfer", { value: { getData: () => id } });
  Object.defineProperty(e, "clientY", { value: y });
  return e;
};
const dropOn = async (target: Element, id: string, y: number) => {
  await act(async () => void (target.dispatchEvent(dragEvent("dragover", id, y)), target.dispatchEvent(dragEvent("drop", id, y))));
  await settle();
};
const dragOver = async (target: Element, y: number) => {
  await act(async () => void target.dispatchEvent(dragEvent("dragover", "", y)));
  await settle(2);
};
const dropAt = async (target: Element, id: string, y: number) => {
  await act(async () => void target.dispatchEvent(dragEvent("drop", id, y)));
  await settle();
};

describe("Tasks › Mine", () => {
  it("lists the owner's tasks by section: New, Today, Upcoming by date, and Later without a date", async () => {
    const b = board();
    expect(cardsOf(b.buckets, "upcoming").map((c) => c.title)).toEqual(["Call Sam", "Book flights", "Renew passport"]);
    expect(upcomingGroups(b.buckets, TODAY).map((g) => g.cards.map((c) => c.title))).toEqual([["Call Sam"], ["Renew passport"], ["Book flights"]]);
    const { el } = await mount("mine");
    expect(titles(section(el, "New"))).toEqual(["Triage the inbox"]);
    expect(titles(section(el, "Today"))).toEqual(["Write the plan"]);
    expect(titles(section(el, "Upcoming"))).toEqual(["Call Sam", "Renew passport", "Book flights"]);
    expect(titles(section(el, "Later"))).toEqual(["Read the paper"]);
    // The task's reference is a tooltip, never a column.
    expect(el.textContent).not.toContain("WOR-1");
  });

  it("makes open owner rows draggable in the list and leaves finished ones read-only", async () => {
    const b = board();
    b.buckets.triage = [card(1, "Triage the inbox"), card(20, "Closed task", { status: "done" })];
    const { el } = await mount("mine", (path) => (path === "/api/board" ? answer(b) : undefined));
    const rows = [...section(el, "New").querySelectorAll<HTMLElement>("[data-row]")];
    expect(rows.map((r) => r.getAttribute("draggable"))).toEqual(["true", "false"]);
    const data: Record<string, string> = {};
    const transfer = { setData: (k: string, v: string) => (data[k] = v), effectAllowed: "" };
    await act(async () => {
      const start = new Event("dragstart", { bubbles: true });
      Object.defineProperty(start, "dataTransfer", { value: transfer });
      rows[0]!.dispatchEvent(start);
    });
    expect(data["text/plain"]).toBe(uuid(1));
    expect(transfer.effectAllowed).toBe("move");
  });

  it("marks the row under the pointer and inserts a dragged task there", async () => {
    const b = board();
    b.buckets.today = [card(2, "Write the plan"), card(7, "Pay rent"), card(8, "Book the venue")];
    const { el, sent } = await mount("mine", (path) => (path === "/api/board" ? answer(b) : undefined));
    const today = section(el, "Today");
    const rows = [...today.querySelectorAll<HTMLElement>("[data-row]")];
    rows.forEach((r, i) => (r.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80 }) as DOMRect));
    await dragOver(today, 300);
    expect(today.querySelector<HTMLElement>(".ui-digest")!.lastElementChild?.classList.contains("aw-gap")).toBe(true);
    await dragOver(today, 90);
    expect(today.classList.contains("over")).toBe(true);
    const gap = today.querySelector(".aw-gap")!;
    expect(gap.nextElementSibling?.getAttribute("data-row")).toBe(uuid(7));
    await dropAt(gap, uuid(1), 90);
    expect(today.classList.contains("over")).toBe(false);
    expect(today.querySelector(".aw-gap")).toBeNull();
    expect(sent.find((s) => s.path === "/api/board/order")?.body).toEqual({ ids: [uuid(2), uuid(1), uuid(7), uuid(8)], move: { task: uuid(1), bucket: "today", planOn: null } });
    expect(posts(sent).some((p) => p.path.endsWith("/plan"))).toBe(false);
  });

  it("moves a dated Today task into Later in one ranked write, clearing its date, and Undo restores it", async () => {
    const b = board();
    b.buckets.today = [card(2, "Write the plan", { scheduled: { date: TODAY, bucket: "today" } })];
    const undo = { bucket: "today", planOn: TODAY, rank: null, labels: [], priority: "none", since: null };
    const { el, sent } = await mount("mine", (path) => (path === "/api/board/order" ? answer({ undo }) : path === "/api/board" ? answer(b) : undefined));
    const orders = () => sent.filter((s) => s.path === "/api/board/order");
    await dropOn(section(el, "Later"), uuid(2), 0);
    expect(orders()).toHaveLength(1);
    expect(orders()[0]?.body).toEqual({ ids: [uuid(5), uuid(2)], move: { task: uuid(2), bucket: "backlog", planOn: null } });
    expect(posts(sent).some((p) => p.path.endsWith("/plan"))).toBe(false);
    await act(async () => toastAction()!.run());
    await settle();
    expect(orders()).toHaveLength(2);
    expect(orders()[1]?.body).toEqual({ ids: [uuid(2)], move: { task: uuid(2), bucket: "today", planOn: TODAY, since: null } });
  });

  it("opens the day picker when a task drops on Upcoming, writing only once a day is picked", async () => {
    const { el, sent } = await mount("mine");
    await dropOn(section(el, "Upcoming"), uuid(2), 0);
    const labels = () => [...document.querySelectorAll(".popover [role=menuitem]")].map((b) => b.querySelector("span")?.textContent);
    expect(labels()).toEqual(["Today", "Tomorrow", "Next week", "Pick a date…"]);
    expect(posts(sent)).toEqual([]);
    await click([...document.querySelectorAll<HTMLButtonElement>(".popover [role=menuitem]")].find((b) => b.textContent?.startsWith("Tomorrow")));
    expect(posts(sent)).toEqual([{ path: `/api/tasks/${uuid(2)}/plan`, body: { bucket: "tomorrow", planOn: plus(1) } }]);
  });

  it("sends nothing when a task drops on its own place", async () => {
    const { el, sent } = await mount("mine");
    const today = section(el, "Today");
    const row = today.querySelector<HTMLElement>(`[data-row="${uuid(2)}"]`)!;
    row.getBoundingClientRect = () => ({ top: 0, height: 80, bottom: 80 }) as DOMRect;
    await dropOn(today, uuid(2), 10);
    expect(posts(sent)).toEqual([]);
  });

  it("plans a card dropped on a column there, and Undo plans it back", async () => {
    localStorage.setItem("aidenhq.tasks.mine", "board");
    const { el, sent } = await mount("mine", (path) => (path === "/api/board/order" ? answer({ undo: { bucket: "triage", planOn: null, rank: null, labels: [], priority: "none", since: null } }) : undefined));
    const drop = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(drop, "dataTransfer", { value: { getData: () => uuid(1) } });
    await act(async () => void section(el, "Today").dispatchEvent(drop));
    await settle();
    // Dropped on the column among its other card: it lands last, in the one write that also plans it there.
    expect(sent.find((s) => s.path === "/api/board/order")?.body).toEqual({ ids: [uuid(2), uuid(1)], move: { task: uuid(1), bucket: "today", planOn: null } });
    await act(async () => toastAction()!.run());
    await settle();
    // Undo is one write: the task back in its bucket and day, at the place it held among the cards it left.
    expect(posts(sent).at(-1)).toEqual({ path: "/api/board/order", body: { ids: [uuid(1)], move: { task: uuid(1), bucket: "triage", planOn: null, since: null } } });
  });
});

describe("Tasks › ranking", () => {
  // Today holds three tasks, so a card can go up, down and between.
  const ranked = () => {
    const b = board();
    b.buckets.today = [card(2, "Write the plan"), card(7, "Pay rent"), card(8, "Book the venue")];
    return b;
  };
  const orders = (sent: Sent[]) => sent.filter((s) => s.path === "/api/board/order").map((s) => (s.body as { ids: string[] }).ids);
  const moves = (sent: Sent[]) => sent.filter((s) => s.path === "/api/board/order").map((s) => (s.body as { move?: unknown }).move);
  const route = (path: string) => (path === "/api/board" ? answer(ranked()) : undefined);

  it("Shift+J and Shift+K rank the selected task one place down or up its column, and Undo puts the order back", async () => {
    localStorage.setItem("aidenhq.tasks.mine", "list");
    const { sent } = await mount("mine", route);
    await key("j");
    await key("j");
    expect(document.querySelector(".ui-digest-open:focus")?.textContent).toBe("Write the plan");
    await key("J", true);
    expect(orders(sent)).toEqual([[uuid(7), uuid(2), uuid(8)]]);
    await act(async () => toastAction()!.run());
    await settle();
    expect(orders(sent).at(-1)).toEqual([uuid(2), uuid(7), uuid(8)]);
    // The top task cannot go higher: nothing is sent.
    await key("K", true);
    expect(orders(sent).length).toBe(2);
  });

  it("a card from another column is moved there and ranked among its cards in one write, and Undo plans it back", async () => {
    const { el, sent } = await mount("planning", route);
    const cards = [...section(el, "Today").querySelectorAll<HTMLElement>("[data-row]")];
    cards.forEach((c, i) => (c.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80 }) as DOMRect));
    await dropOn(cards[0]!, uuid(1), 10);
    expect(orders(sent)).toEqual([[uuid(1), uuid(2), uuid(7), uuid(8)]]);
    expect(moves(sent)).toEqual([{ task: uuid(1), bucket: "today", planOn: null }]);
    expect(sent.some((s) => s.path.endsWith("/plan"))).toBe(false);
  });

  it("the arrow keys hop to the next column's task, O opens its page, D shows Done", async () => {
    await mount("planning", route);
    await key("j");
    expect(document.querySelector("[data-row]:focus-within, .active")?.getAttribute("data-row")).toBe(uuid(1));
    await key("ArrowRight");
    expect(document.querySelector(".aw-card.active")?.getAttribute("data-row")).toBe(uuid(2));
    await key("ArrowLeft");
    expect(document.querySelector(".aw-card.active")?.getAttribute("data-row")).toBe(uuid(1));
    await key("d");
    expect([...document.querySelectorAll(".aw-lane-h h2")].map((h) => h.textContent)).toContain("Done");
    await key("o");
    expect(location.hash).toBe("#/t/WOR-1");
  });

  it("a number key on a card already in its Planning column changes nothing", async () => {
    const { sent } = await mount("planning", route);
    for (let i = 0; i < 6; i++) await key("j");
    await key("4");
    expect(sent.some((s) => s.method === "POST" && (s.path.endsWith("/plan") || s.path === "/api/board/order"))).toBe(false);
  });
});

describe("Tasks › Delegated", () => {
  it("keeps its list non-draggable and takes no drops", async () => {
    localStorage.setItem("aidenhq.tasks.delegated", "list");
    const { el, sent } = await mount("delegated");
    const working = section(el, "Working");
    const row = working.querySelector<HTMLElement>(`[data-row="${uuid(10)}"]`)!;
    expect(row.getAttribute("draggable")).toBe("false");
    await dropOn(working, uuid(10), 0);
    expect(working.classList.contains("over")).toBe(false);
    expect(working.querySelector(".aw-gap")).toBeNull();
    expect(posts(sent)).toEqual([]);
  });

  it("puts each agent task in its kernel lane, and a failed one offers Try again", async () => {
    expect(Object.fromEntries(Object.entries(delegatedOf(board().work)).map(([k, v]) => [k, v.map((c) => c.title)]))).toEqual({
      working: ["Ship invoices"], needs_you: ["Pick a week"], blocked: ["Fix the build"], queued: ["Draft notes"], done_today: ["Sort labels"],
    });
    const { el, sent } = await mount("delegated");
    expect(titles(section(el, "Waiting on you"))).toEqual(["Pick a week"]);
    expect(section(el, "Blocked").textContent).toContain("Stopped on an error");
    await click([...section(el, "Blocked").querySelectorAll("button")].find((b) => b.textContent === "Try again"));
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(12)}/retry`, body: {} });
  });
});

describe("Tasks › All", () => {
  it("puts Waiting on you before Blocked in Needs attention, and highlights the wait", async () => {
    const { el } = await mount("all");
    const attention = section(el, "Needs attention");
    expect(titles(attention)).toEqual(["Pick a week", "Fix the build"]);
    const cards = [...attention.querySelectorAll<HTMLElement>(".aw-card")];
    expect(cards[0]?.classList.contains("wait")).toBe(true);
    expect(cards[1]?.classList.contains("wait")).toBe(false);
    // Needs attention takes no quick add.
    expect(attention.querySelector("input")).toBeNull();
  });

  it("keeps the owner's plan first in Today, then the agents' working and queued work, the queued one badged", async () => {
    const { el } = await mount("all");
    const today = section(el, "Today");
    expect(titles(today)).toEqual(["Write the plan", "Ship invoices", "Draft notes"]);
    const queued = today.querySelector<HTMLElement>(`[data-row="${uuid(13)}"]`)!;
    expect(queued.querySelector(".aw-status")?.textContent).toContain("Queued");
    expect(queued.querySelector(".ui-tag")?.textContent).toBe("Queued");
    expect(today.querySelector<HTMLElement>(`[data-row="${uuid(10)}"]`)?.querySelector(".ui-tag")).toBeNull();
  });

  it("shows the owner's done today and the agents' done today in Done when the toggle is on", async () => {
    const b = board();
    b.done = [card(9, "File the receipts", { status: "done" })];
    const { el } = await mount("all", (path) => (path === "/api/board" ? answer(b) : undefined));
    await key("d");
    expect(titles(section(el, "Done"))).toEqual(["File the receipts", "Sort labels"]);
  });

  it("offers quick add only in the owner's planning columns", async () => {
    const { el } = await mount("all");
    for (const name of ["New", "Today", "Tomorrow", "This week", "Backlog"]) expect(section(el, name).querySelector("input")?.getAttribute("aria-label")).toBe(`Add a task to ${name}`);
    expect(section(el, "Needs attention").querySelector("input")).toBeNull();
    await key("d");
    expect(section(el, "Done").querySelector("input")).toBeNull();
  });

  it("takes a drop in the owner's planning columns only", async () => {
    const { el, sent } = await mount("all");
    const drop = (target: Element) => {
      const e = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
      Object.defineProperty(e, "dataTransfer", { value: { getData: () => uuid(1) } });
      return act(async () => void target.dispatchEvent(e));
    };
    await drop(section(el, "Needs attention"));
    expect(sent.some((s) => s.path === "/api/board/order")).toBe(false);
    await drop(section(el, "Today"));
    expect(sent.find((s) => s.path === "/api/board/order")?.body).toEqual({ ids: [uuid(2), uuid(1)], move: { task: uuid(1), bucket: "today", planOn: null } });
  });

  it("keeps hidden owner cards in place when a card drops at the end of Today", async () => {
    const b = board();
    b.buckets.today = [card(2, "Write the plan"), card(7, "Pay rent"), card(8, "Book the venue")];
    const { el, sent } = await mount("all", (path) => {
      if (path === "/api/board") return answer(b);
      if (path.startsWith("/api/search")) return answer({ rows: [uuid(1), uuid(2), uuid(10)].map((id) => ({ id, identifier: "WOR-0", title: "hit", status: "open" })), semantic: true });
      return undefined;
    });
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
    await typeInto(input, "x");
    await settle(14);
    const drop = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(drop, "dataTransfer", { value: { getData: () => uuid(1) } });
    await act(async () => void section(el, "Today").dispatchEvent(drop));
    await settle();
    expect(sent.find((s) => s.path === "/api/board/order")?.body).toEqual({ ids: [uuid(2), uuid(1), uuid(7), uuid(8)], move: { task: uuid(1), bucket: "today", planOn: null } });
  });

  it("does not rank an owner card past an agent's card", async () => {
    const { el, sent } = await mount("all", (path) => (path.startsWith("/api/search") ? answer({ rows: [uuid(2), uuid(10)].map((id) => ({ id, identifier: "WOR-0", title: "hit", status: "open" })), semantic: true }) : undefined));
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
    await typeInto(input, "x");
    await settle(14);
    await key("j");
    await key("J", true);
    expect(sent.some((s) => s.path === "/api/board/order")).toBe(false);
  });

  it("filters the union: an agent's filter keeps the agent's cards, and You keeps the owner's", async () => {
    const { el } = await mount("all");
    await click([...el.querySelectorAll<HTMLElement>(".tf-add")].find((b) => b.textContent === "+ Filter"));
    await click([...document.querySelectorAll<HTMLElement>(".popover [role=menuitem]")].find((b) => b.textContent === "Agent"));
    const iris = [...document.querySelectorAll<HTMLElement>(".popover [role=menuitemcheckbox]")].find((b) => b.textContent?.includes("Iris"))!;
    // Done is off, so the agent's done today is not counted among the cards the filter shows.
    expect(iris.querySelector(".menu-hint")?.textContent).toBe("4");
    await click(iris);
    expect(titles(section(el, "Today"))).toEqual(["Ship invoices", "Draft notes"]);
    expect(titles(section(el, "New"))).toEqual([]);
    expect(section(el, "New").textContent).toContain("No matches.");
    await key("Escape");
    await click(el.querySelector(".tf-chip-x"));
    await click([...el.querySelectorAll<HTMLElement>(".tf-add")].find((b) => b.textContent === "+ Filter"));
    await click([...document.querySelectorAll<HTMLElement>(".popover [role=menuitem]")].find((b) => b.textContent === "Agent"));
    await click([...document.querySelectorAll<HTMLElement>(".popover [role=menuitemcheckbox]")].find((b) => b.textContent?.includes("You")));
    expect(titles(section(el, "New"))).toEqual(["Triage the inbox"]);
    expect(titles(section(el, "Today"))).toEqual(["Write the plan"]);
    expect(titles(section(el, "Needs attention"))).toEqual([]);
  });

  it("searches the union: one query finds the owner's task and the agent's", async () => {
    const { el } = await mount("all", (path) => (path.startsWith("/api/search") ? answer({ rows: [uuid(2), uuid(10)].map((id) => ({ id, identifier: "WOR-0", title: "hit", status: "open" })), semantic: true }) : undefined));
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
    await typeInto(input, "plan");
    await settle(14);
    expect(titles(section(el, "Today"))).toEqual(["Write the plan", "Ship invoices"]);
    expect(titles(section(el, "New"))).toEqual([]);
  });

  it("lists an agent's done today under Older matches while Done is off", async () => {
    const { el } = await mount("all", (path) => (path.startsWith("/api/search") ? answer({ rows: [{ id: uuid(14), identifier: "WOR-14", title: "Sort labels", status: "done" }], semantic: true }) : undefined));
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
    await typeInto(input, "sort");
    await settle(14);
    expect(el.querySelector(".tk-elsewhere")?.textContent).toContain("Sort labels");
  });
});

describe("assigning a task", () => {
  it("hands one of yours to an agent with a note after a confirm, and Undo hands it back into its bucket", async () => {
    const { el, sent } = await mount("mine");
    await click(section(el, "Today").querySelector('button[aria-label="Assign Write the plan"]'));
    await click([...document.querySelectorAll<HTMLElement>(".ap-opt")].find((b) => b.textContent?.includes("Iris")));
    // A task of yours handed to an agent asks first, with a note.
    const note = document.querySelector<HTMLTextAreaElement>(".ap-confirm textarea")!;
    await typeInto(note, "Start with the outline");
    await click([...document.querySelectorAll<HTMLElement>(".ap-btns button")].find((b) => b.textContent === "Assign"));
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(2)}/assign`, body: { to: "iris", note: "Start with the outline" } });
    // Nothing is read first: the hand-over's own answer carries the place it cleared, so Undo can put it all back.
    expect(posts(sent).filter((p) => p.path.endsWith("/plan"))).toEqual([]);
    expect(toastTexts().at(-1)).toBe("Write the plan · handed to Iris");
    await act(async () => toastAction()!.run());
    await settle();
    expect(posts(sent).slice(-2)).toEqual([
      { path: `/api/tasks/${uuid(2)}/assign`, body: { to: "me" } },
      { path: `/api/tasks/${uuid(2)}/plan`, body: { bucket: "triage", planOn: null, rank: null, since: null } },
    ]);
  });

  it("warns that a working task's run stops, and stops it on confirm", async () => {
    const { el, sent } = await mount("delegated", (path) => (path === "/api/board" ? answer({ ...board(), work: [work(10, "Ship invoices", "working", { working: { agent: "Iris", since: "2026-12-07T07:00:00Z", queued: false } })] }) : undefined));
    await click(el.querySelector('[aria-label^="Reassign Ship invoices"]'));
    await click([...document.querySelectorAll<HTMLElement>(".ap-opt")].find((b) => b.textContent?.includes("You")));
    expect(document.querySelector(".ap-warn")?.textContent).toContain("Reassigning stops that run");
    await click([...document.querySelectorAll<HTMLElement>(".ap-btns button")].find((b) => b.textContent === "Stop and reassign"));
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(10)}/assign`, body: { to: "me" } });
  });
});

describe("a task that repeats", () => {
  it("shows its next run in the schedule's own zone, and Run now shares the schedule's request id", async () => {
    const sid = "11111111-1111-4111-8111-111111111111";
    const recurring = { schedule: sid, cron: "0 9 * * *", tz: "Asia/Dubai", paused: false, nextRunAt: "2026-12-08T05:00:00Z", definition: true };
    const sched = { id: sid, agent: { key: "iris", name: "Iris" }, title: "Daily", cron: "0 9 * * *", tz: "Asia/Dubai", nextRunAt: "2026-12-08T05:00:00Z", lastRunAt: null, last: null, paused: false, waiting: [], task: uuid(1), model: null, modelDefault: null, revs: { paused: 1, cron: 1, tz: 1, model: 1 } };
    const issue = { ...card(1, "Triage the inbox"), description: "", bucket: "triage", lane: null, failed: false, files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null, chat: null, aside: null, asideOf: null, lines: [], comments: [], recurring };
    let fail = true;
    const { el, sent } = await mount("task", (path, method) => {
      if (path === "/api/board") return answer({ ...board(), schedules: [sched] });
      if (method === "GET" && path === `/api/tasks/${uuid(1)}`) return answer(issue);
      if (method === "POST" && path === `/api/schedules/${sid}/run`) return fail ? answer({ code: "bad_gateway", why: "gateway" }, 502) : answer({ task: "t1" });
      return undefined;
    });
    expect(el.textContent).toMatch(/next Tue, Dec 8,? (at )?9:00 AM/);
    const run = () => click([...el.querySelectorAll("button")].find((b) => b.textContent === "Run now"));
    await run();
    fail = false;
    await run();
    const ids = sent.filter((s) => s.path === `/api/schedules/${sid}/run`).map((s) => (s.body as { request: string }).request);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]!);
  });
});

describe("assigning a task that began running", () => {
  it("asks before stopping a run that started while the picker was open", async () => {
    const state = { running: false };
    const { el, sent } = await mount("delegated", (path) => (path === "/api/board" ? answer({ ...board(), work: [work(13, "Draft notes", state.running ? "working" : "queued", state.running ? { working: { agent: "Iris", since: "2026-12-07T07:00:00Z", queued: false } } : { working: { agent: "Iris", since: "2026-12-07T07:00:00Z", queued: true } })] }) : undefined));
    await click(el.querySelector('[aria-label^="Reassign Draft notes"]'));
    state.running = true;
    await act(async () => refetchMounted());
    await settle();
    await click([...document.querySelectorAll<HTMLElement>(".ap-opt")].find((b) => b.textContent?.includes("You")));
    expect(document.querySelector(".ap-warn")?.textContent).toContain("Reassigning stops that run");
    expect(posts(sent).some((p) => p.path.endsWith("/assign"))).toBe(false);
  });
});

describe("quick add", () => {
  it("adds to Planning's column, and a failed add hands the title back", async () => {
    let fail = true;
    const { el, sent } = await mount("planning", (path, method) => (path === "/api/tasks" && method === "POST" && fail ? answer({ code: "invalid", why: "no" }, 400) : undefined));
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Add a task to Today"]')!;
    const type = (v: string) => typeInto(input, v);
    await type("Buy milk");
    await act(async () => void input.form!.requestSubmit());
    await settle();
    expect(posts(sent)).toContainEqual({ path: "/api/tasks", body: { title: "Buy milk", assignee: "me", bucket: "today" } });
    expect(input.value).toBe("Buy milk");
    fail = false;
    await act(async () => void input.form!.requestSubmit());
    await settle();
    expect(input.value).toBe("");
  });
});

describe("the one key map", () => {
  // Each view: J picks its first row, then E, X and A do the same thing to it; a number key moves it to that column of the view.
  const views: [TasksTab, string][] = [["mine", uuid(1)], ["delegated", uuid(10)], ["planning", uuid(1)], ["all", uuid(11)]];
  for (const [view, id] of views) {
    it(`${view}: J, E, X and A act on the row the keys are on`, async () => {
      if (view === "mine") localStorage.setItem("aidenhq.tasks.mine", "list");
      const { sent } = await mount(view);
      await key("j");
      await key("e");
      expect(posts(sent).at(-1)).toEqual({ path: `/api/tasks/${id}/close`, body: { as: "done" } });
      await key("j");
      await key("x");
      expect(posts(sent).at(-1)).toMatchObject({ path: expect.stringMatching(/\/close$/), body: { as: "cancelled" } });
      await key("j");
      await key("a");
      expect(document.querySelector(".ap")).not.toBeNull();
      await key("Escape");
      // K steps back, Enter opens the drawer on the row, L offers Later only on the owner's own rows.
      await key("k");
      await key("Enter");
      expect(document.querySelector(".tasks-drawer")).not.toBeNull();
      await key("Escape");
      await key("l");
      expect(!!document.querySelector(".popover")).toBe(view === "mine" || view === "planning");
    });
  }

});

describe("Later", () => {
  const items = () => [...document.querySelectorAll<HTMLButtonElement>(".popover [role=menuitem]")];
  const openLater = async (el: Element) => click([...section(el, "New").querySelectorAll("button")].find((b) => b.textContent?.includes("Later")));

  it("offers Today first, and picking it moves the task to Today", async () => {
    const { el, sent } = await mount("mine");
    await openLater(el);
    expect(items()[0]?.textContent).toContain("Today");
    await click(items()[0]);
    expect(posts(sent).at(-1)).toEqual({ path: `/api/tasks/${uuid(1)}/plan`, body: { bucket: "today", planOn: null } });
  });

});

describe("the task drawer", () => {
  const issue = (over: object = {}) => ({
    ...card(1, "Triage the inbox"), description: "", bucket: "triage", lane: null, failed: false, files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null, chat: null, aside: null, asideOf: null, lines: [],
    comments: [{ id: "c1", body: "See https://example.com/a/path\n\n1. one\n2. two", kind: "comment", author: { kind: "agent", name: "Iris" }, untrusted: true, createdAt: "2026-12-06T00:00:00Z" }, { id: "c2", body: "Moved to Today", kind: "notice", author: { kind: "system", name: "Board" }, untrusted: false, createdAt: "2026-12-06T01:00:00Z" }],
    ...over,
  });
  const routes = (path: string, method: string) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue()) : undefined);

  it("Escape leaves the task page open while a dialog is up, and blurs a field being typed in (contenteditable too) instead of closing", async () => {
    closes = 0;
    await mount("task", routes);
    const dialog = document.createElement("dialog");
    dialog.open = true;
    document.body.append(dialog);
    await key("Escape");
    expect(closes).toBe(0);
    dialog.remove();
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    editable.tabIndex = 0;
    document.querySelector(".tp-page")!.append(editable);
    editable.focus();
    await key("Escape");
    expect(closes).toBe(0);
    expect(document.activeElement).not.toBe(editable);
    await key("Escape");
    expect(closes).toBe(1);
  });

  it("edits the title and description on the task page with one Save, sending only what changed", async () => {
    const { sent } = await mount("task", routes);
    await click([...document.querySelectorAll<HTMLButtonElement>(".drawer-head button")].find((b) => b.textContent === "Edit"));
    const title = document.querySelector<HTMLInputElement>(".tk-edit input")!;
    const save = [...document.querySelectorAll<HTMLButtonElement>(".tk-edit button")].find((b) => b.textContent === "Save")!;
    expect(save.disabled).toBe(true);
    await typeInto(title, "Triage the shared inbox");
    await click(save);
    expect(posts(sent).find((p) => p.path.endsWith("/edit"))).toEqual({ path: `/api/tasks/${uuid(1)}/edit`, body: { title: "Triage the shared inbox" } });
  });

  it("answers a held ask on a tap from the task page, naming the wait it answers", async () => {
    const waiting = { kind: "reply", wait: "w-1", since: "2026-12-07T07:00:00Z", toOwner: true, questions: [{ question: "Which vendor?", options: ["Northwind", "Globex"] }] };
    const { sent } = await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ status: "waiting_owner", waiting })) : undefined));
    expect(document.querySelector(".qform")?.textContent).toContain("Which vendor?");
    await click([...document.querySelectorAll<HTMLButtonElement>(".qform .q-opt")].find((b) => b.textContent?.startsWith("Northwind")));
    expect(posts(sent).find((p) => p.path.endsWith("/comments"))).toEqual({ path: `/api/tasks/${uuid(1)}/comments`, body: { body: "Northwind", wait: "w-1" } });
  });

  it("offers Try again on a failed chat task, which the board's work list leaves out", async () => {
    const chat = { agent: { key: "iris", name: "Iris" }, settled: false };
    const attempts = [{ id: "run-1", agent: "Iris", state: "failed", startedAt: "2026-12-06T08:00:00Z", endedAt: "2026-12-06T08:01:00Z", why: "boom" }];
    const { sent } = await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ assignee: "agent-1", assigneeName: "Iris", failed: true, chat, attempts })) : undefined));
    await click([...document.querySelectorAll<HTMLButtonElement>(".drawer-head button")].find((b) => b.textContent === "Try again"));
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(1)}/retry`, body: {} });
  });

  it("stops a working agent task from its page", async () => {
    const { sent } = await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ lane: "working", assignee: "agent-1", assigneeName: "Iris", attempts: [{ id: "run-1", agent: "Iris", state: "running", startedAt: "2026-12-06T08:00:00Z", endedAt: null, why: null }] })) : undefined));
    await click([...document.querySelectorAll<HTMLButtonElement>(".drawer-head button")].find((b) => b.textContent === "Stop"));
    // The Stop names the run the page showed, so a newer run is never stopped by it.
    expect(posts(sent).find((p) => p.path.endsWith("/stop"))).toEqual({ path: `/api/tasks/${uuid(1)}/stop`, body: { run: "run-1" } });
  });

  it("lists the same facts in the slide-over as on the page: the parent and labels too, each once", async () => {
    const fuller = issue({ labels: [{ name: "taxes", color: "#fff" }], parentRef: { id: uuid(7), identifier: "WOR-7", title: "Year end" } });
    const { el } = await mount("mine", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(fuller) : undefined));
    await click(section(el, "New").querySelector(".ui-digest-open"));
    const facts = () => [...document.querySelectorAll(".tk-fields dt")].map((d) => d.textContent);
    expect(facts()).toEqual(expect.arrayContaining(["Assignee", "Created", "Part of", "Labels", "Task"]));
    expect(document.querySelector(".tasks-drawer")!.textContent?.match(/Part of/g)).toHaveLength(1);
  });

  it("grows the comment box with its text and shrinks it back, and sends a comment", async () => {
    const { el, sent } = await mount("mine", routes);
    await click(section(el, "New").querySelector(".ui-digest-open"));
    const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Write a comment"]')!;
    expect(Number(box.rows)).toBeGreaterThan(1);
    let scrollHeight = 120;
    Object.defineProperty(box, "scrollHeight", { get: () => scrollHeight, configurable: true });
    const type = (v: string) => typeInto(box, v);
    await type("one\ntwo\nthree\nfour\nfive\nsix");
    expect(box.style.height).toBe("120px");
    scrollHeight = 40;
    await type("one\ntwo");
    expect(box.style.height).toBe("40px");
    await act(async () => void box.form!.requestSubmit());
    await settle();
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(1)}/comments`, body: { body: "one\ntwo", request: expect.any(String) } });
    expect(box.style.height).toBe("");
  });

  it("retries an unconfirmed comment under one request id, and a repeat after success gets a new one", async () => {
    let calls = 0;
    const { el, sent } = await mount("mine", (path, method) => (method === "POST" && path === `/api/tasks/${uuid(1)}/comments` && ++calls === 1 ? answer({ code: "bad_gateway", why: "gateway" }, 502) : routes(path, method)));
    await click(section(el, "New").querySelector(".ui-digest-open"));
    const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Write a comment"]')!;
    const submit = async () => {
      await act(async () => void box.form!.requestSubmit());
      await settle();
    };
    await typeInto(box, "pay the invoice");
    await submit();
    await submit();
    await typeInto(box, "pay the invoice");
    await submit();
    const ids = sent.filter((s) => s.method === "POST" && s.path === `/api/tasks/${uuid(1)}/comments`).map((s) => (s.body as { request: string }).request);
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]!);
    expect(ids[2]).not.toBe(ids[0]!);
  });

  it("clamps long activity items to five lines with Show more, leaves short ones alone, and folds back on Show less", async () => {
    const observers: { el: Element; run: () => void }[] = [];
    stubGlobal("ResizeObserver", class {
      constructor(private readonly run: () => void) {}
      observe(el: Element) { observers.push({ el, run: this.run }); }
      disconnect() {}
    });
    const long = { id: "c-long", body: "one\ntwo\nthree\nfour\nfive\nsix\nseven", kind: "comment", author: { kind: "agent", name: "Iris" }, untrusted: false, createdAt: "2026-12-06T02:00:00Z" };
    const short = { id: "c-short", body: "one\ntwo", kind: "notice", author: { kind: "system", name: "Board" }, untrusted: false, createdAt: "2026-12-06T03:00:00Z" };
    await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ comments: [long, short] })) : undefined));
    const [longText, shortText] = [...document.querySelectorAll<HTMLElement>(".tk-etext")];
    const control = (el: HTMLElement) => el.parentElement!.querySelector<HTMLButtonElement>(".tk-expand");
    const watches = observers.filter((o) => o.el.classList.contains("tk-etext"));
    expect(watches.length).toBe(2);
    expect(control(longText!)).toBeNull();
    expect(control(shortText!)).toBeNull();
    // Five lines of the long comment against all two of the short one: only the first is cut off.
    Object.defineProperty(longText!, "scrollHeight", { get: () => 200, configurable: true });
    Object.defineProperty(longText!, "clientHeight", { get: () => 100, configurable: true });
    Object.defineProperty(shortText!, "scrollHeight", { get: () => 100, configurable: true });
    Object.defineProperty(shortText!, "clientHeight", { get: () => 100, configurable: true });
    await act(async () => watches.forEach(({ run }) => run()));
    await settle(2);
    expect(control(longText!)?.textContent).toBe("Show more");
    expect(control(shortText!)).toBeNull();
    await click(control(longText!));
    expect(longText!.className).toContain("open");
    expect(control(longText!)?.getAttribute("aria-expanded")).toBe("true");
    expect(control(longText!)?.textContent).toBe("Show less");
    await click(control(longText!));
    expect(longText!.className).not.toContain("open");
    expect(control(longText!)?.textContent).toBe("Show more");
  });

  // The side chat on the task page: `onAside` answers a post to the aside route; once `state.aside` is set the task reports its chat.
  const chatId = uuid(50);
  const state = { aside: null as object | null };
  const asideThread = { ...issue({ id: chatId, identifier: "WOR-50", title: "About WOR-1: Triage the inbox" }), assignee: "chief-of-staff", assigneeName: "Aiden", chat: { agent: { key: "chief-of-staff", name: "Aiden" }, settled: false }, asideOf: { id: uuid(1), identifier: "WOR-1", title: "Triage the inbox" }, comments: [{ id: "q1", body: "why is it stuck?", kind: "comment", author: { kind: "me", name: "You" }, untrusted: false, createdAt: "2026-12-07T08:00:00Z" }] };
  const accepted = () => ((state.aside = { id: chatId, identifier: "WOR-50", title: asideThread.title }), answer({ task: chatId, identifier: "WOR-50", comment: "q1" }));
  const refused = () => answer({ code: "refused", why: "not right now" }, 409);
  const lost = () => Promise.reject(new TypeError("Failed to fetch"));
  const asideRoutes = (onAside: () => unknown) => (path: string, method: string) => {
    if (method === "GET" && path === `/api/tasks/${uuid(1)}`) return answer(issue({ chat: null, asideOf: null, aside: state.aside }));
    if (method === "GET" && path === `/api/tasks/${chatId}`) return answer(asideThread);
    if (method === "POST" && path === `/api/tasks/${uuid(1)}/aside`) return onAside();
    return undefined;
  };
  const side = () => document.querySelector(".side-chat")!;
  const retry = () => click([...document.querySelectorAll<HTMLButtonElement>(".side-chat .msg.owner.pending.failed button")].find((b) => b.textContent === "Retry"));
  const noRetry = () => [...document.querySelectorAll<HTMLButtonElement>(".side-chat button")].some((b) => b.textContent === "Retry");
  /** Mounts the task, opens the side chat's composer and presses Enter on the question; `settled: false` stops before the answer lands. */
  const ask = async (onAside: () => unknown, o: { settled?: boolean } = {}) => {
    state.aside = null;
    const mounted = await mount("task", asideRoutes(onAside));
    await click([...side().querySelectorAll("button")].find((b) => b.textContent?.startsWith("Ask")));
    const box = side().querySelector<HTMLTextAreaElement>("textarea")!;
    await typeInto(box, "why is it stuck?");
    await act(async () => void box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    if (o.settled !== false) await settle();
    return { ...mounted, box };
  };

  it("asks about the task in its side chat: the question goes to the aside route, not the task's thread, and the chat then shows beside it", async () => {
    state.aside = null;
    const { sent } = await mount("task", asideRoutes(accepted));
    expect(side().textContent).toContain("isn't woken");
    await click([...side().querySelectorAll("button")].find((b) => b.textContent?.startsWith("Ask")));
    await typeInto(side().querySelector<HTMLTextAreaElement>("textarea")!, "why is it stuck?");
    await act(async () => void side().querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await settle();
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(1)}/aside`, body: { text: "why is it stuck?", agent: "chief-of-staff" } });
    // Nothing went to the task's own comments, and the side chat now shows its thread.
    expect(posts(sent).some((p) => p.path === `/api/tasks/${uuid(1)}/comments`)).toBe(false);
    expect(side().textContent).toContain("why is it stuck?");
  });

  it("shows the side chat question at once, then its thread replaces it", async () => {
    const reply = deferred<ReturnType<typeof answer>>();
    const { box } = await ask(() => reply.promise, { settled: false });
    // The aside route hasn't answered: the question is already a row, with the composer read-only behind it.
    const pending = document.querySelector(".side-chat .msg.owner.pending.sending")!;
    expect(pending.textContent).toContain("why is it stuck?");
    expect(pending.textContent).toContain("Sending…");
    expect(box.readOnly || box.disabled).toBe(true);
    await act(async () => reply.resolve(accepted()));
    await settle();
    expect(document.querySelector(".side-chat .msg.owner.pending")).toBeNull();
    expect(side().textContent).toContain("why is it stuck?");
  });

  it("keeps a refused side chat question as Not sent, and Retry asks it again", async () => {
    let calls = 0;
    const { sent } = await ask(() => (++calls === 1 ? refused() : accepted()));
    expect(document.querySelector(".side-chat .msg.owner.pending.failed")!.textContent).toContain("Not sent");
    await retry();
    const asks = posts(sent).filter((p) => p.path === `/api/tasks/${uuid(1)}/aside`);
    expect(asks).toHaveLength(2);
    expect(asks[1]).toEqual(asks[0]);
    expect(document.querySelector(".side-chat .msg.owner.pending")).toBeNull();
    expect(side().textContent).toContain("why is it stuck?");
    expect(localStorage.getItem(`draft:aside:${uuid(1)}`)).toBeNull();
  });

  // A lost answer or a 502 may have landed: the question stays in the composer, said to be unconfirmed, with no Retry.
  it.each([
    ["whose answer was lost", lost],
    ["when the gateway fails after it may have landed", () => answer({ code: "http_error", why: "the board answered 502" }, 502)],
  ])("keeps a side chat question %s in the composer, saying it could not be confirmed, with no Retry", async (_name, onAside) => {
    await ask(onAside);
    expect(document.querySelector(".side-chat .msg.owner.pending")).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>(".side-chat textarea")!.value).toBe("why is it stuck?");
    expect(side().textContent).toContain("Couldn't confirm");
    expect(noRetry()).toBe(false);
  });

  it("clears a side chat question Retry sent when the page still can't show the aside", async () => {
    let calls = 0;
    await ask(() => (++calls === 1 ? refused() : answer({ task: chatId, identifier: "WOR-50", comment: "q1" })));
    await retry();
    await settle();
    // Retry sent the question, but the refresh still shows no aside: the composer drops the accepted words so a second send
    // can't post them twice.
    expect(document.querySelector(".side-chat .msg.owner.pending")).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>(".side-chat textarea")!.value).toBe("");
    expect(side().textContent).toContain("Your question was sent.");
    expect(localStorage.getItem(`draft:aside:${uuid(1)}`)).toBeNull();
  });

  it("keeps a retried side chat question when its answer is lost, beside the newer draft", async () => {
    let calls = 0;
    const { box } = await ask(() => (++calls === 1 ? refused() : lost()));
    // The owner writes a different question before Retry: the refused one then has no other copy.
    await typeInto(box, "what changed?");
    await retry();
    await settle();
    const pending = document.querySelector(".side-chat .msg.owner.pending.unconfirmed")!;
    expect(pending.textContent).toContain("why is it stuck?");
    expect(pending.textContent).toContain("Couldn't confirm");
    expect([...pending.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent === "Retry")).toBe(false);
    expect(side().textContent).toContain("Couldn't confirm");
    expect(document.querySelector<HTMLTextAreaElement>(".side-chat textarea")!.value).toBe("what changed?");
  });

  it("shows each line a module adds to the task, in its tone", async () => {
    await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ lines: [{ id: "grading.grade", label: "Check", text: "Not met: the report says the migration was skipped.", tone: "bad" }, { id: "other.note", label: "Note", text: "Plain." }] })) : undefined));
    const rows = [...document.querySelectorAll(".tk-fields > div")].map((r) => [r.querySelector("dt")?.textContent, r.querySelector("dd")?.textContent, r.querySelector("dd")?.className]);
    expect(rows).toContainEqual(["Check", "Not met: the report says the migration was skipped.", "tk-line bad"]);
    expect(rows).toContainEqual(["Note", "Plain.", ""]);
  });

});

describe("New task", () => {
  const open = async (el: Element, title: string) => {
    await click(el.querySelector('button[aria-label="New task"]'));
    const input = document.querySelector<HTMLInputElement>(".new-title")!;
    await typeInto(input, title);
    return input;
  };
  const create = () => [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find((b) => b.textContent?.startsWith("Create"))!;

  it("hands Create back and says the create timed out, without a second request", async () => {
    const { el, sent } = await mount("mine", (path, method, _body, init) =>
      path === "/api/tasks" && method === "POST" ? new Promise((_ok, fail) => init?.signal?.addEventListener("abort", () => fail(new DOMException("The operation timed out.", "TimeoutError")))) : undefined);
    await open(el, "test");
    vi.useFakeTimers();
    try {
      await act(async () => create().click());
      expect(create().disabled).toBe(true);
      await act(async () => void vi.advanceTimersByTime(25_000));
      for (let i = 0; i < 10; i++) await act(async () => void (await Promise.resolve()));
    } finally {
      vi.useRealTimers();
    }
    await settle();
    expect(create().disabled).toBe(false);
    expect(document.querySelector("dialog .alert")?.textContent).toContain("took too long");
    expect(posts(sent).filter((s) => s.path === "/api/tasks")).toHaveLength(1);
  });

  it("creates for you, or starts an agent with instructions", async () => {
    const { el, sent } = await mount("mine");
    await open(el, "Plan the offsite");
    await click(create());
    expect(posts(sent)).toContainEqual({ path: "/api/tasks", body: { title: "Plan the offsite", assignee: "me" } });
    expect(toastTexts().at(-1)).toBe("Added Plan the offsite to New");
    expect(document.querySelector(".new-title")).toBeNull();
  });
});

describe("Tasks › a layer over the page takes the keys", () => {
  const layers: [string, string][] = [
    ["a dialog", "<dialog open><button>OK</button></dialog>"],
    ["the palette", '<div class="palette-backdrop"><div class="palette"></div></div>'],
  ];
  const cover = (html: string) => {
    const d = document.createElement("div");
    d.innerHTML = html;
    document.body.append(d);
    return () => d.remove();
  };
  const picked = () => document.querySelector("[data-row]:focus-within, .active")?.getAttribute("data-row") ?? null;

  for (const [what, html] of layers)
    it(`J, K and C do nothing on the page while ${what} is up`, async () => {
      await mount("planning");
      const off = cover(html);
      for (const k of ["j", "k", "c"]) await key(k);
      expect(picked()).toBeNull();
      expect(document.querySelector(".new-title")).toBeNull();
      off();
      await key("j");
      expect(picked()).toBe(uuid(1));
    });

});
