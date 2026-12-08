// Tasks (web/src/Tasks.tsx) on the kernel's contract shapes: Mine's sections and drag, Delegated's lanes, assigning with a
// confirm and Undo, the quick add that hands a failed title back, and the one key map Mine, Delegated and All share.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearCache } from "../src/cache";
import { TaskPage } from "../src/Drawer";
import type { Board, Card, WorkCard } from "../src/kernel-tasks";
import { cardsOf, delegatedOf, upcomingGroups } from "../src/own-tasks";
import { KEYS, keyOf } from "../src/task-keys";
import { TasksPage, restoreFailedAdd, type TasksTab } from "../src/Tasks";
import { useTasks } from "../src/tasks-state";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
class FakeEventSource {
  static readonly CLOSED = 2;
  readyState = 0;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  addEventListener() {}
  close() {}
}

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
  clearCache();
  localStorage.clear();
});
const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 25))));
};
/** A key press where a person's would land: on what holds focus. */
const key = async (k: string, shiftKey = false) => (await act(async () => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true, cancelable: true }))), await settle(3));
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await settle(3);
};

function Page({ view, toast }: { view: TasksTab | "task"; toast: (t: string, a?: { label: string; run: () => void }) => void }) {
  const t = useTasks(toast, () => {});
  if (!t.board) return null;
  // "task": the task page (#/t/<id>) on the first card.
  return view === "task" ? createElement(TaskPage, { refId: uuid(1), t, onClose: () => {}, onSignIn: () => {}, toast, mobile: false }) : createElement(TasksPage, { t, mobile: false, toast, view });
}

/** Mounts Tasks on a view against a stub kernel; `route` answers first (return undefined to fall through). */
async function mount(view: TasksTab | "task", route: (path: string, method: string, body: unknown, init?: RequestInit) => unknown = () => undefined) {
  const sent: Sent[] = [];
  stubGlobal("EventSource", FakeEventSource);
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
  const toasts: string[] = [];
  const actions: { label: string; run: () => void }[] = [];
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  location.hash = "#/tasks";
  await act(async () => root!.render(createElement(Page, { view, toast: (t, a) => (toasts.push(t), a && actions.push(a)) })));
  await settle();
  return { el, sent, toasts, actions };
}
const posts = (sent: Sent[]) => sent.filter((s) => s.method === "POST").map((s) => ({ path: s.path, body: s.body }));
const section = (el: Element, name: string) => [...el.querySelectorAll<HTMLElement>(".tk-grp, .aw-lane")].find((s) => (s.querySelector(".tk-sh b, .aw-lane-h h2")?.textContent ?? "") === name)!;
const titles = (s: Element) => [...s.querySelectorAll(".ui-digest-open, .aw-title")].map((x) => x.textContent);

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

  it("plans a card dropped on a column there, and Undo plans it back", async () => {
    localStorage.setItem("aidenhq.tasks.mine", "board");
    const { el, sent, actions } = await mount("mine", (path) => (path === "/api/board/order" ? answer({ undo: { bucket: "triage", planOn: null, rank: null, labels: [], priority: "none", since: null } }) : undefined));
    const drop = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(drop, "dataTransfer", { value: { getData: () => uuid(1) } });
    await act(async () => void section(el, "Today").dispatchEvent(drop));
    await settle();
    // Dropped on the column among its other card: it lands last, in the one write that also plans it there.
    expect(sent.find((s) => s.path === "/api/board/order")?.body).toEqual({ ids: [uuid(2), uuid(1)], move: { task: uuid(1), bucket: "today", planOn: null } });
    await act(async () => actions.at(-1)!.run());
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
  const dropOn = async (target: Element, id: string, y: number) => {
    const over = new Event("dragover", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown; clientY: number };
    Object.defineProperty(over, "clientY", { value: y });
    const drop = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown; clientY: number };
    Object.defineProperty(drop, "dataTransfer", { value: { getData: () => id } });
    Object.defineProperty(drop, "clientY", { value: y });
    await act(async () => void (target.dispatchEvent(over), target.dispatchEvent(drop)));
    await settle();
  };

  it("Shift+J and Shift+K rank the selected task one place down or up its column, and Undo puts the order back", async () => {
    localStorage.setItem("aidenhq.tasks.mine", "list");
    const { sent, actions } = await mount("mine", route);
    await key("j");
    await key("j");
    expect(document.querySelector(".ui-digest-open:focus")?.textContent).toBe("Write the plan");
    await key("J", true);
    expect(orders(sent)).toEqual([[uuid(7), uuid(2), uuid(8)]]);
    await act(async () => actions.at(-1)!.run());
    await settle();
    expect(orders(sent).at(-1)).toEqual([uuid(2), uuid(7), uuid(8)]);
    // The top task cannot go higher: nothing is sent.
    await key("K", true);
    expect(orders(sent).length).toBe(2);
  });

  it("a capital J without Shift (Caps Lock) only moves the selection", async () => {
    localStorage.setItem("aidenhq.tasks.mine", "list");
    const { sent } = await mount("mine", route);
    await key("j");
    await key("J");
    expect(orders(sent)).toEqual([]);
    expect(document.querySelector(".ui-digest-open:focus")?.textContent).toBe("Write the plan");
  });

  it("a card dropped between two cards of its column ranks there; dropped below the last one it goes last", async () => {
    localStorage.setItem("aidenhq.tasks.all", "board");
    const { el, sent } = await mount("all", route);
    const cards = [...section(el, "Today").querySelectorAll<HTMLElement>("[data-row]")];
    cards.forEach((c, i) => (c.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80 }) as DOMRect));
    // Top half of "Pay rent": before it. Task 8 moves above task 7.
    await dropOn(cards[1]!, uuid(8), 110);
    expect(orders(sent)).toEqual([[uuid(2), uuid(8), uuid(7)]]);
    // Bottom half of the last card: last.
    await dropOn(cards[2]!, uuid(2), 290);
    expect(orders(sent).at(-1)).toEqual([uuid(7), uuid(8), uuid(2)]);
  });

  it("a card from another column is moved there and ranked among its cards in one write, and Undo plans it back", async () => {
    localStorage.setItem("aidenhq.tasks.all", "board");
    const { el, sent } = await mount("all", route);
    const cards = [...section(el, "Today").querySelectorAll<HTMLElement>("[data-row]")];
    cards.forEach((c, i) => (c.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80 }) as DOMRect));
    await dropOn(cards[0]!, uuid(1), 10);
    expect(orders(sent)).toEqual([[uuid(1), uuid(2), uuid(7), uuid(8)]]);
    expect(moves(sent)).toEqual([{ task: uuid(1), bucket: "today", planOn: null }]);
    expect(sent.some((s) => s.path.endsWith("/plan"))).toBe(false);
  });

  it("Undo of a move whose neighbour has closed since still puts the task back, with the place it held", async () => {
    localStorage.setItem("aidenhq.tasks.mine", "board");
    let orders = 0;
    const undone = { bucket: "triage", planOn: null, rank: 3, labels: [], priority: "none", since: null };
    const { el, sent, actions } = await mount("mine", (path) => (path === "/api/board/order" ? (orders++ === 0 ? answer({ undo: undone }) : answer({ code: "bad_order", why: "closed" }, 422)) : undefined));
    const drop = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(drop, "dataTransfer", { value: { getData: () => uuid(1) } });
    await act(async () => void section(el, "Today").dispatchEvent(drop));
    await settle();
    await act(async () => actions.at(-1)!.run());
    await settle();
    expect(posts(sent).at(-1)).toEqual({ path: `/api/tasks/${uuid(1)}/plan`, body: { bucket: "triage", planOn: null, rank: 3, since: null } });
  });

  it("a drop in the gap between two cards lands there, not last", async () => {
    localStorage.setItem("aidenhq.tasks.all", "board");
    const { el, sent } = await mount("all", route);
    const lane = section(el, "Today");
    const cards = [...lane.querySelectorAll<HTMLElement>("[data-row]")];
    cards.forEach((c, i) => (c.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80 }) as DOMRect));
    // Pointer at y = 90: past the first card's end, in the gap before the second.
    await dropOn(lane.querySelector(".aw-cards")!, uuid(8), 90);
    expect(orders(sent)).toEqual([[uuid(2), uuid(8), uuid(7)]]);
  });

  it("a dated card dropped into Mine's Later loses its day, in the one write that ranks it", async () => {
    localStorage.setItem("aidenhq.tasks.mine", "board");
    const b = board();
    b.buckets.backlog = [card(5, "Read the paper"), card(6, "Renew passport", { scheduled: { date: plus(30), bucket: "backlog" } })];
    const { el, sent } = await mount("mine", (path) => (path === "/api/board" ? answer(b) : undefined));
    const later = section(el, "Later");
    const cards = [...later.querySelectorAll<HTMLElement>("[data-row]")];
    cards.forEach((c, i) => (c.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80 }) as DOMRect));
    await dropOn(cards[0]!, uuid(6), 10);
    expect(sent.find((s) => s.path === "/api/board/order")?.body).toEqual({ ids: [uuid(6), uuid(5)], move: { task: uuid(6), bucket: "backlog", planOn: null } });
  });

  it("a card dropped on its own place stays", async () => {
    localStorage.setItem("aidenhq.tasks.all", "board");
    const { el, sent } = await mount("all", route);
    const cards = [...section(el, "Today").querySelectorAll<HTMLElement>("[data-row]")];
    cards.forEach((c, i) => (c.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80 }) as DOMRect));
    await dropOn(cards[1]!, uuid(7), 110);
    expect(orders(sent)).toEqual([]);
  });

  it("the arrow keys hop to the next column's task, O opens its page, D shows Done", async () => {
    localStorage.setItem("aidenhq.tasks.all", "board");
    await mount("all", route);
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
});

describe("Tasks › source", () => {
  it("says nothing for a board task and names any other source", async () => {
    const b = board();
    b.buckets.today = [card(2, "Write the plan"), card(7, "Reply to Sam", { labels: [{ name: "email", color: "#888" }] })];
    const { el } = await mount("mine", (path) => (path === "/api/board" ? answer(b) : undefined));
    const ctx = (title: string) => [...el.querySelectorAll<HTMLElement>(".ui-digest-row, [role=listitem], li")].find((r) => r.textContent?.includes(title))?.querySelector(".tk-ctx")?.textContent;
    expect(ctx("Write the plan")).toBe("");
    expect(ctx("Reply to Sam")).toBe("Email");
    expect([...el.querySelectorAll(".tk-ctx")].some((c) => c.textContent === "Board")).toBe(false);
  });
});

describe("Tasks › Delegated", () => {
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

describe("assigning a task", () => {
  it("hands one of yours to an agent with a note after a confirm, and Undo hands it back into its bucket", async () => {
    const { el, sent, toasts, actions } = await mount("mine");
    await click(section(el, "Today").querySelector('button[aria-label="Assign Write the plan"]'));
    await click([...document.querySelectorAll<HTMLElement>(".ap-opt")].find((b) => b.textContent?.includes("Iris")));
    // A task of yours handed to an agent asks first, with a note.
    const note = document.querySelector<HTMLTextAreaElement>(".ap-confirm textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Start with the outline");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click([...document.querySelectorAll<HTMLElement>(".ap-btns button")].find((b) => b.textContent === "Assign"));
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(2)}/assign`, body: { to: "iris", note: "Start with the outline" } });
    // Nothing is read first: the hand-over's own answer carries the place it cleared, so Undo can put it all back.
    expect(posts(sent).filter((p) => p.path.endsWith("/plan"))).toEqual([]);
    expect(toasts.at(-1)).toBe("Write the plan · handed to Iris");
    await act(async () => actions.at(-1)!.run());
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

describe("quick add", () => {
  it("restores a failed title only into an empty draft, never over one typed since", async () => {
    let draft = "";
    const set = (f: (cur: string) => string) => void (draft = f(draft));
    await restoreFailedAdd(async () => false, "Buy milk", () => draft, set);
    expect(draft).toBe("Buy milk");
    draft = "Something new";
    await restoreFailedAdd(async () => false, "Buy milk", () => draft, set);
    expect(draft).toBe("Something new");
    draft = "";
    await restoreFailedAdd(async () => true, "Buy milk", () => draft, set);
    expect(draft).toBe("");
  });

  it("adds to All's column, and a failed add hands the title back", async () => {
    let fail = true;
    const { el, sent } = await mount("all", (path, method) => (path === "/api/tasks" && method === "POST" && fail ? answer({ code: "invalid", why: "no" }, 400) : undefined));
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Add a task to Today"]')!;
    const type = (v: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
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

describe("review fixes", () => {
  it("Move to Tomorrow dates the carried tasks tomorrow in the board's zone", async () => {
    const { el, sent } = await mount("all");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Move to Tomorrow"));
    const plan = sent.find((s) => s.path === `/api/tasks/${uuid(2)}/plan`);
    expect(plan?.body).toEqual({ bucket: "tomorrow", planOn: plus(1) });
  });
  it("leaves the keys to Ask Aiden's panel", async () => {
    const { el, sent } = await mount("mine");
    await key("j");
    const panel = document.createElement("div");
    panel.id = "ask-aiden";
    const btn = document.createElement("button");
    panel.append(btn);
    document.body.append(panel);
    btn.focus();
    await key("x");
    expect(posts(sent)).toEqual([]);
    expect(el).toBeTruthy();
  });
  it("matches a filing agent by the name the board carries", async () => {
    const { el } = await mount("mine", (path) => (path === "/api/board" ? answer({ ...board(), buckets: { ...board().buckets, triage: [card(1, "Triage the inbox", { filedBy: "Iris" }), card(7, "Other thing")] } }) : undefined));
    const sel = el.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(sel, "iris");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(titles(section(el, "New"))).toEqual(["Triage the inbox"]);
  });
});

describe("the one key map", () => {
  it("binds each key to one action", () => {
    expect(KEYS).toEqual({ j: "down", ArrowDown: "down", k: "up", ArrowUp: "up", Enter: "open", o: "page", e: "done", x: "dismiss", a: "assign", l: "later", m: "merge", ArrowLeft: "left", ArrowRight: "right", d: "showDone" });
    expect(keyOf("3")).toEqual({ column: 3 });
    // Rank with Shift held; Caps Lock alone types a capital J and is only a move.
    expect(keyOf("J", true)).toEqual({ action: "rankDown" });
    expect(keyOf("k", true)).toEqual({ action: "rankUp" });
    expect(keyOf("J", false)).toEqual({ action: "down" });
    expect(keyOf("k")).toEqual({ action: "up" });
  });

  // Each view: J picks its first row, then E, X and A do the same thing to it; a number key moves it to that column of the view.
  const views: [TasksTab, string][] = [["mine", uuid(1)], ["delegated", uuid(10)], ["all", uuid(1)]];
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
      expect(!!document.querySelector(".popover")).toBe(view !== "delegated");
    });
  }

  it("follows focus: a row whose title was clicked, then J and E, acts on the next row", async () => {
    const { el, sent } = await mount("mine");
    const first = section(el, "New").querySelector<HTMLElement>(".ui-digest-open")!;
    await act(async () => first.focus());
    await key("j");
    expect(document.activeElement?.closest("[data-row]")?.getAttribute("data-row")).toBe(uuid(2));
    await key("e");
    expect(posts(sent).at(-1)).toEqual({ path: `/api/tasks/${uuid(2)}/close`, body: { as: "done" } });
  });

  it("leaves the keys to a layer over the page", async () => {
    const { sent } = await mount("mine");
    const layer = document.createElement("div");
    layer.className = "drawer-backdrop";
    document.body.append(layer);
    await key("j");
    await key("e");
    expect(posts(sent)).toEqual([]);
  });

  it("a number key moves a row to that column, counted left to right in each view", async () => {
    const mine = await mount("mine");
    await key("j");
    await key("2");
    expect(posts(mine.sent).at(-1)).toEqual({ path: `/api/tasks/${uuid(1)}/plan`, body: { bucket: "today", planOn: null } });
    act(() => root?.unmount());
    clearCache();
    const all = await mount("all");
    await key("j");
    // The board runs on UTC here and the page reads today from the clock.
    await key("3");
    expect(posts(all.sent).at(-1)).toEqual({ path: `/api/tasks/${uuid(1)}/plan`, body: { bucket: "tomorrow", planOn: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) } });
    // Delegated's columns are the kernel's lanes: nothing to move to.
    act(() => root?.unmount());
    clearCache();
    const del = await mount("delegated");
    await key("j");
    await key("2");
    expect(posts(del.sent)).toEqual([]);
  });

  it("L opens Later on an owner's row", async () => {
    await mount("mine");
    await key("j");
    await key("l");
    expect([...document.querySelectorAll(".popover [role=menuitem]")].map((b) => b.textContent)).toContain("Someday");
  });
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

  it("parks a later day by how far off it is, back in Today on the day; its date step takes today", async () => {
    const { el, sent } = await mount("mine");
    await openLater(el);
    await click(items().find((b) => b.textContent?.includes("Next week")));
    expect(posts(sent).at(-1)!.body).toMatchObject({ bucket: expect.stringMatching(/^(tomorrow|later)$/), planOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    await openLater(el);
    await click(items().at(-1));
    expect(document.querySelector<HTMLInputElement>('input[type="date"]')!.min).toBe(TODAY);
    await click(items().find((b) => b.textContent === "Someday"));
    expect(posts(sent).at(-1)).toEqual({ path: `/api/tasks/${uuid(1)}/plan`, body: { bucket: "backlog", planOn: null } });
  });
});

describe("the task drawer", () => {
  const issue = (over: object = {}) => ({
    ...card(1, "Triage the inbox"), description: "", bucket: "triage", lane: null, files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null, chat: null, aside: null, asideOf: null, lines: [],
    comments: [{ id: "c1", body: "See https://example.com/a/path\n\n1. one\n2. two", kind: "comment", author: { kind: "agent", name: "Iris" }, untrusted: true, createdAt: "2026-12-06T00:00:00Z" }, { id: "c2", body: "Moved to Today", kind: "notice", author: { kind: "system", name: "Board" }, untrusted: false, createdAt: "2026-12-06T01:00:00Z" }],
    ...over,
  });
  const routes = (path: string, method: string) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue()) : undefined);

  it("edits the title and description on the task page with one Save, sending only what changed", async () => {
    const { sent } = await mount("task", routes);
    await click([...document.querySelectorAll<HTMLButtonElement>(".drawer-head button")].find((b) => b.textContent === "Edit"));
    const title = document.querySelector<HTMLInputElement>(".tk-edit input")!;
    const save = [...document.querySelectorAll<HTMLButtonElement>(".tk-edit button")].find((b) => b.textContent === "Save")!;
    expect(save.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "Triage the shared inbox");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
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

  it("edits the project from the same form, and a field left alone keeps what the task held when editing began", async () => {
    const withProject = { ...board(), projects: [{ id: "p-1", name: "Launch" }, { id: "p-2", name: "Hiring" }] };
    const { sent } = await mount("task", (path, method) => (path === "/api/board" ? answer(withProject) : method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ projectId: "p-1" })) : undefined));
    await click([...document.querySelectorAll<HTMLButtonElement>(".drawer-head button")].find((b) => b.textContent === "Edit"));
    const select = document.querySelector<HTMLSelectElement>(".tk-edit select")!;
    expect(select.value).toBe("Launch");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "Hiring");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click([...document.querySelectorAll<HTMLButtonElement>(".tk-edit button")].find((b) => b.textContent === "Save"));
    expect(posts(sent).find((p) => p.path.endsWith("/edit"))?.body).toEqual({ project: "Hiring" });
  });

  it("keeps the model controls closed until the provider they are for is known, so a pick never applies to another provider", async () => {
    await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ assignee: "agent-1", assigneeName: "Iris" })) : undefined));
    await click([...document.querySelectorAll<HTMLButtonElement>(".drawer-head button")].find((b) => b.textContent === "Edit"));
    expect(document.querySelector<HTMLSelectElement>(".tk-edit select[aria-label='Effort']")?.disabled).toBe(true);
    expect(document.querySelector(".tk-edit")?.textContent).toContain("Reading which provider runs your agents");
  });

  it("stops a working agent task from its page", async () => {
    const { sent } = await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ lane: "working", assignee: "agent-1", assigneeName: "Iris" })) : undefined));
    await click([...document.querySelectorAll<HTMLButtonElement>(".drawer-head button")].find((b) => b.textContent === "Stop"));
    expect(posts(sent).find((p) => p.path.endsWith("/stop"))?.path).toBe(`/api/tasks/${uuid(1)}/stop`);
  });

  it("links a comment's URL, keeps a notice plain, and fences words that aren't the owner's", async () => {
    const { el } = await mount("mine", routes);
    await click(section(el, "New").querySelector(".ui-digest-open"));
    const activity = document.querySelector(".tk-act")!;
    expect([...activity.querySelectorAll("a")].find((a) => a.textContent?.includes("example.com"))?.getAttribute("href")).toBe("https://example.com/a/path");
    expect(activity.querySelectorAll(".tk-emd ol > li")).toHaveLength(2);
    expect(activity.querySelector(".fenced")).not.toBeNull();
    expect(activity.querySelector(".notice .tk-emd")).toBeNull();
  });

  it("grows the comment box with its text and shrinks it back, and sends a comment", async () => {
    const { el, sent } = await mount("mine", routes);
    await click(section(el, "New").querySelector(".ui-digest-open"));
    const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Write a comment"]')!;
    expect(Number(box.rows)).toBeGreaterThan(1);
    let scrollHeight = 120;
    Object.defineProperty(box, "scrollHeight", { get: () => scrollHeight, configurable: true });
    const type = (v: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, v);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type("one\ntwo\nthree\nfour\nfive\nsix");
    expect(box.style.height).toBe("120px");
    scrollHeight = 40;
    await type("one\ntwo");
    expect(box.style.height).toBe("40px");
    await act(async () => void box.form!.requestSubmit());
    await settle();
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(1)}/comments`, body: { body: "one\ntwo" } });
    expect(box.style.height).toBe("");
  });

  it("asks about the task in its side chat: the question goes to the aside route, not the task's thread, and the chat then shows beside it", async () => {
    const chat = uuid(50);
    const state: { aside: object | null } = { aside: null };
    const thread = { ...issue({ id: chat, identifier: "WOR-50", title: "About WOR-1: Triage the inbox" }), assignee: "chief-of-staff", assigneeName: "Aiden", chat: { agent: { key: "chief-of-staff", name: "Aiden" }, settled: false }, asideOf: { id: uuid(1), identifier: "WOR-1", title: "Triage the inbox" }, comments: [{ id: "q1", body: "why is it stuck?", kind: "comment", author: { kind: "me", name: "You" }, untrusted: false, createdAt: "2026-12-07T08:00:00Z" }] };
    const { sent } = await mount("task", (path, method) => {
      if (method === "GET" && path === `/api/tasks/${uuid(1)}`) return answer(issue({ chat: null, asideOf: null, aside: state.aside }));
      if (method === "GET" && path === `/api/tasks/${chat}`) return answer(thread);
      if (method === "POST" && path === `/api/tasks/${uuid(1)}/aside`) return (state.aside = { id: chat, identifier: "WOR-50", title: thread.title }, answer({ task: chat, identifier: "WOR-50", comment: "q1" }));
      return undefined;
    });
    const side = document.querySelector(".side-chat")!;
    expect(side.textContent).toContain("isn't woken");
    await click([...side.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Ask")));
    const box = side.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "why is it stuck?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await settle();
    expect(posts(sent)).toContainEqual({ path: `/api/tasks/${uuid(1)}/aside`, body: { text: "why is it stuck?", agent: "chief-of-staff" } });
    // Nothing went to the task's own comments, and the side chat now shows its thread.
    expect(posts(sent).some((p) => p.path === `/api/tasks/${uuid(1)}/comments`)).toBe(false);
    expect(document.querySelector(".side-chat")?.textContent).toContain("why is it stuck?");
  });

  it("says on a side chat's own page which task it is about, and offers no side chat of its own", async () => {
    await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ asideOf: { id: uuid(7), identifier: "WOR-7", title: "Ship the report" }, aside: null })) : undefined));
    expect(document.querySelector(".tk-dwait a")?.getAttribute("href")).toBe(`#/t/${uuid(7)}`);
    expect(document.querySelector(".side-chat")).toBeNull();
  });

  it("shows each line a module adds to the task, in its tone", async () => {
    await mount("task", (path, method) => (method === "GET" && path === `/api/tasks/${uuid(1)}` ? answer(issue({ lines: [{ id: "grading.grade", label: "Check", text: "Not met: the report says the migration was skipped.", tone: "bad" }, { id: "other.note", label: "Note", text: "Plain." }] })) : undefined));
    const rows = [...document.querySelectorAll(".tk-fields > div")].map((r) => [r.querySelector("dt")?.textContent, r.querySelector("dd")?.textContent, r.querySelector("dd")?.className]);
    expect(rows).toContainEqual(["Check", "Not met: the report says the migration was skipped.", "tk-line bad"]);
    expect(rows).toContainEqual(["Note", "Plain.", ""]);
  });

  it("shows a module's line in the quick drawer too", async () => {
    const { sent } = await mount("mine", (path, method) => (method === "GET" && /^\/api\/tasks\/[0-9a-f-]{36}$/.test(path) ? answer(issue({ lines: [{ id: "grading.grade", label: "Check", text: "Met: done.", tone: "ok" }] })) : undefined));
    await key("j");
    await key("Enter");
    await settle(12);
    expect(document.querySelector(".tasks-drawer dd.tk-line.ok")?.textContent).toBe("Met: done.");
  });

  it("keeps a sub-task's title when the add fails, and clears it once one is added", async () => {
    let fail = true;
    await mount("task", (path, method) => (path === "/api/tasks" && method === "POST" && fail ? answer({ code: "boom", why: "the board refused" }, 500) : routes(path, method)));
    const input = document.querySelector<HTMLInputElement>('input[aria-label^="Add a sub-task"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Call the vendor");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => void input.form!.requestSubmit());
    await settle();
    expect(input.value).toBe("Call the vendor");
    fail = false;
    await act(async () => void input.form!.requestSubmit());
    await settle();
    expect(input.value).toBe("");
  });
});

describe("New task", () => {
  const open = async (el: Element, title: string) => {
    await click(el.querySelector('button[aria-label="New task"]'));
    const input = document.querySelector<HTMLInputElement>(".new-title")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, title);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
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
    const { el, sent, toasts } = await mount("mine");
    await open(el, "Plan the offsite");
    await click(create());
    expect(posts(sent)).toContainEqual({ path: "/api/tasks", body: { title: "Plan the offsite", assignee: "me" } });
    expect(toasts.at(-1)).toBe("Added Plan the offsite to New");
    expect(document.querySelector(".new-title")).toBeNull();
  });
});
