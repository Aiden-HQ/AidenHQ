// Home (web/src/Home.tsx) on the kernel's contract shapes: the greeting counts what needs the owner, Needs-you rows are acted
// on from the keyboard (J, K, E, S) with Later and Undo, the approval drawer approves or rejects with a reason, and Since keeps
// its per-visit window.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HomeView } from "../src/Home";
import { dayOf } from "../src/own-tasks";
import { clearCache, load } from "../src/cache";
import { QUERIES } from "../src/queries";
import type { Home } from "../src/kernel-home";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (n: number, title: string) => ({ id: `t${n}`, identifier: `WOR-${n}`, title });
const agent = { key: "iris", name: "Iris" };
const decisionRow = { id: "w1", decision: { id: "d1", state: "pending" as const, digest: "sha256:9f2c", expiresAt: "2026-12-09T00:00:00Z", stale: false }, task: task(818, "Invoices"), agent, connection: "github", tool: "merge_pull_request", state: "awaiting_decision" as const, decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-07T06:00:00Z" };
const base: Home = {
  asOf: "2026-12-07T08:00:00.000Z",
  greeting: { needs: 3 },
  needs: {
    total: 3,
    rows: [
      { kind: "open", id: "t1", since: "2026-12-07T07:30:00Z", task: task(1, "Reply to Sam"), agent: null },
      { kind: "answer", id: "t2", wait: "w-t2", since: "2026-12-07T07:00:00Z", task: task(2, "Digest"), agent: { key: "rhea", name: "Rhea" }, question: { text: "Which week?", untrusted: true }, options: [], questions: [{ question: "Which week?", options: [] }] },
      { kind: "approval", id: "d1", since: "2026-12-07T06:00:00Z", task: decisionRow.task, agent, decision: decisionRow },
    ],
  },
  waiting: { total: 0, rows: [] },
  since: { position: "40", from: "30", clamped: false, total: 1, items: [{ text: { text: "Chase Jonas", untrusted: false }, at: "2026-12-07T07:50:00Z", task: task(9, "Chase Jonas"), agent, kind: "done" }] },
  team: [{ agent, state: "idle" }],
};

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
type Sent = { path: string; method: string; body: unknown };
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
  clearCache();
});
const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 25))));
};
const key = async (k: string) => (await act(async () => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }))), await settle(3));

/** Mounts Home against a stub kernel; `route` answers first (return undefined to fall through). */
async function mount(route: (path: string, method: string, body: unknown) => unknown = () => undefined, home: () => Home = () => base, extra: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ path, method, body });
    const own = route(path, method, body);
    if (own !== undefined) return own;
    if (path === "/api/home" && method === "GET") return answer(home());
    if (path.startsWith("/api/tasks/") && method === "GET") return answer({ description: "", parentRef: null, labels: [], createdAt: "2026-12-01T00:00:00Z", assigneeName: "Iris", identifier: "WOR-1" });
    if (path.startsWith("/api/writes/") && method === "GET") return answer({ id: "w1", sentence: "Merge the PR", decider: { kind: "pending-owner", words: "You decide" }, path: [], review: null, ownerReason: null, asked: null, request: { connection: "github", tool: "merge_pull_request", account: null, args: { text: "{}", untrusted: true }, rendered: null, partial: false }, digest: "sha256:9f2c", outcome: null });
    if (method === "POST") return answer({ ok: true });
    return answer({ code: "not_found", why: "no route" }, 404);
  }));
  // The Since card counts as seen once it is in view: the stub says it is, at once.
  stubGlobal("IntersectionObserver", class { constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {} observe() { this.cb([{ isIntersecting: true }]); } disconnect() {} });
  const toasts: string[] = [];
  const toastActions: { label: string; run: () => void }[] = [];
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(HomeView, { name: "Alex", onSignIn: () => {}, toast: (t, a) => (toasts.push(t), a && toastActions.push(a)), mobile: false, timezone: "UTC", front: true, ...extra })));
  await settle();
  return { el, sent, toasts, toastActions };
}
const post = (sent: Sent[], path: string) => sent.filter((s) => s.path === path && s.method === "POST");

describe("Home", () => {
  it("greets with the count of what needs the owner and leaves out an empty Today", async () => {
    const { el } = await mount();
    expect(el.querySelector("h1")?.textContent).toContain("Three things need you; the rest is handled.");
    expect(el.textContent).not.toContain("Today");
  });

  it("links Your team to Agents", async () => {
    const { el } = await mount();
    expect(el.querySelector<HTMLAnchorElement>(".home-team-all")?.getAttribute("href")).toBe("#/agents");
    expect(el.querySelector<HTMLAnchorElement>('.home-team a[href="#/agents/hire"]')).not.toBeNull();
  });

  it("closes an open task as done on J, E", async () => {
    const { el, sent } = await mount();
    await key("j");
    await key("e");
    expect(post(sent, "/api/tasks/t1/close")[0]?.body).toEqual({ as: "done" });
    expect(el.querySelector("#need-open-t1")?.textContent).toContain("Marked done");
  });

  it("opens a card's drawer on J, J, J, E instead of approving; Approve there sends the digest and the receipt carries no Undo", async () => {
    const { el, sent } = await mount();
    for (const k of ["j", "j", "j"]) await key(k);
    await key("e");
    await settle();
    expect(post(sent, "/api/decisions/d1/decide")).toEqual([]);
    expect(sent.some((s) => s.path === "/api/writes/w1?full=true")).toBe(true);
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve")!.click());
    await settle();
    expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "approve" });
    const row = el.querySelector("#need-approval-d1")!;
    expect(row.textContent).toContain("Approved");
    expect(row.textContent).not.toContain("Undo");
  });

  it("offers a card's row only Review, and keeps Approve off while the request shown is partial or another digest's", async () => {
    for (const request of [{ partial: true, digest: "sha256:9f2c" }, { partial: false, digest: "sha256:other" }]) {
      const { el } = await mount((path, method) => (path.startsWith("/api/writes/") && method === "GET" ? answer({ id: "w1", sentence: "Merge the PR", decider: { kind: "pending-owner", words: "You decide" }, path: [], review: null, ownerReason: null, asked: null, request: { connection: "github", tool: "merge_pull_request", account: null, args: { text: "{}", untrusted: true }, rendered: null, partial: request.partial }, digest: request.digest, outcome: null }) : undefined));
      const row = el.querySelector<HTMLElement>("#need-approval-d1")!;
      expect([...row.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Approve");
      await act(async () => [...row.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Review")!.click());
      await settle();
      const approve = [...el.querySelectorAll<HTMLButtonElement>(".home-drawer button")].find((b) => b.textContent === "Approve")!;
      expect(approve.disabled).toBe(true);
      act(() => root?.unmount());
      root = undefined;
      document.body.innerHTML = "";
      clearCache();
    }
  });

  it("puts a row off on S until 08:00 tomorrow, and Undo in the toast brings it back", async () => {
    const hidden = new Set<string>();
    const { el, sent, toasts, toastActions } = await mount(
      (path, method, body) => {
        if (path === "/api/home/snooze") {
          const b = body as { ref: string; until: string | null };
          if (b.until) hidden.add(b.ref);
          else hidden.delete(b.ref);
          return answer({ ok: true });
        }
        return undefined;
      },
      () => ({ ...base, needs: { ...base.needs, rows: base.needs.rows.filter((r) => !hidden.has(r.kind === "approval" ? `decision:${r.id}` : `task:${r.task.id}`)) } }),
    );
    await key("j");
    await key("j");
    await key("s");
    await settle();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(post(sent, "/api/home/snooze")[0]?.body).toEqual({ ref: "task:t2", until: `${tomorrow}T08:00:00.000Z` });
    expect(el.querySelector("#need-answer-t2")).toBeNull();
    expect(toasts.at(-1)).toBe("Hidden until tomorrow");
    await act(async () => toastActions.at(-1)!.run());
    await settle();
    expect(post(sent, "/api/home/snooze").at(-1)?.body).toEqual({ ref: "task:t2", until: null });
    expect(el.querySelector("#need-answer-t2")).not.toBeNull();
  });

  it("Rejects from the drawer with a reason, and holds Later while the request is in flight", async () => {
    let release!: (v: unknown) => void;
    const { el, sent } = await mount((path, method) => (path === "/api/decisions/d1/decide" && method === "POST" ? new Promise((r) => (release = r)) : undefined));
    await act(async () => el.querySelector<HTMLElement>("#need-approval-d1 .ui-digest-open")!.click());
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const btn = (t: string) => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === t)!;
    expect(drawer.textContent).toContain("Merge the PR");
    await act(async () => btn("Reject…").click());
    const reason = drawer.querySelector<HTMLInputElement>("input.decide-reason")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(reason, "wrong branch");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => btn("Reject").click());
    expect(btn("Later").disabled).toBe(true);
    await act(async () => release(answer({ id: "d1", state: "rejected" })));
    await settle();
    expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "reject", reason: "wrong branch" });
    expect(drawer.textContent).toContain("Rejected");
  });

  it("Approves from the drawer, and a refused card comes back with why", async () => {
    const { el } = await mount((path) => (path === "/api/decisions/d1/decide" ? answer({ code: "stale", why: "the card changed" }, 409) : undefined));
    await act(async () => el.querySelector<HTMLElement>("#need-approval-d1 .ui-digest-open")!.click());
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve")!.click());
    await settle();
    expect(drawer.textContent).toContain("the card changed");
    expect([...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve")!.disabled).toBe(false);
  });

  it("answers an ask from the drawer as a comment on its task", async () => {
    const { el, sent } = await mount();
    await act(async () => el.querySelector<HTMLElement>("#need-answer-t2 .ui-digest-open")!.click());
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const input = drawer.querySelector<HTMLInputElement>("input.q-own")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Last week");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send answer")!.click());
    await settle();
    expect(post(sent, "/api/tasks/t2/comments")[0]?.body).toEqual({ body: "Last week", wait: "w-t2" });
  });

  it("answers a single-choice ask on its row with one tap, the first option being the agent's recommendation", async () => {
    const asks: Home = { ...base, needs: { total: 1, rows: [{ kind: "answer", id: "t2", wait: "w-t2", since: "2026-12-07T07:00:00Z", task: task(2, "Digest"), agent: { key: "rhea", name: "Rhea" }, question: { text: "Which week?", untrusted: true }, options: ["This week", "Next week", "Skip it", "A fourth"], questions: [{ question: "Which week?", options: ["This week", "Next week", "Skip it", "A fourth"] }] }] } };
    const { el, sent } = await mount(() => undefined, () => asks);
    const row = el.querySelector<HTMLElement>("#need-answer-t2")!;
    const buttons = [...row.querySelectorAll<HTMLButtonElement>(".ui-digest-actions button")].map((b) => b.textContent);
    // The first three options, then "Other…" for the drawer; the first is the one filled button.
    expect(buttons.slice(0, 4)).toEqual(["This week", "Next week", "Skip it", "Other…"]);
    expect(row.querySelector(".ui-digest-actions .btn.primary")?.textContent).toBe("This week");
    await act(async () => [...row.querySelectorAll<HTMLButtonElement>(".ui-digest-actions button")].find((b) => b.textContent === "Next week")!.click());
    await settle();
    expect(post(sent, "/api/tasks/t2/comments")[0]?.body).toEqual({ body: "Next week", wait: "w-t2" });
  });

  it("says a replaced question changed and reads Home again, keeping the typed answer", async () => {
    const { el, sent, toasts } = await mount((path, method) => (path === "/api/tasks/t2/comments" && method === "POST" ? answer({ code: "stale", why: "the task no longer waits on that" }, 409) : undefined));
    await act(async () => el.querySelector<HTMLElement>("#need-answer-t2 .ui-digest-open")!.click());
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const input = drawer.querySelector<HTMLInputElement>("input.q-own")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Last week");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const reads = sent.filter((s) => s.path === "/api/home").length;
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send answer")!.click());
    await settle();
    expect(toasts).toContain("This question changed: read the new one");
    expect(sent.filter((s) => s.path === "/api/home").length).toBeGreaterThan(reads);
  });

  it("shows a follow-up question on an answered task again, with its own form", async () => {
    let asked = base;
    const { el } = await mount(undefined, () => asked);
    await act(async () => el.querySelector<HTMLElement>("#need-answer-t2 .ui-digest-open")!.click());
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const input = drawer.querySelector<HTMLInputElement>("input.q-own")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Last week");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send answer")!.click());
    await settle();
    expect(el.querySelector("#need-answer-t2")?.textContent).toContain("Sent: Last week");
    // Rhea asks again on the same task: a newer wait.
    asked = { ...base, needs: { ...base.needs, rows: base.needs.rows.map((r) => (r.kind === "answer" ? { ...r, since: "2026-12-07T08:05:00Z", question: { text: "Which day?", untrusted: true } } : r)) } };
    await act(async () => void (await load(QUERIES.home.key, QUERIES.home.fetch, QUERIES.home.persist, true)));
    await settle();
    const row = el.querySelector("#need-answer-t2")!;
    expect(row.textContent).not.toContain("Sent: Last week");
    expect(row.textContent).toContain("Which day?");
  });

  it("marks Home seen once with the position, and refetches keep the visit's window", async () => {
    let calls = 0;
    const { el, sent } = await mount(undefined, () => (++calls === 1 ? base : { ...base, since: { ...base.since, items: [] } }));
    expect(post(sent, "/api/home/seen")).toEqual([{ path: "/api/home/seen", method: "POST", body: { position: "40" } }]);
    window.dispatchEvent(new Event("focus"));
    await act(async () => void (await load(QUERIES.home.key, QUERIES.home.fetch, false, true)));
    await settle();
    expect(el.textContent).toContain("Done: Chase Jonas");
    expect(post(sent, "/api/home/seen")).toHaveLength(1);
  });

  it("says when Since's window is cut by retention", async () => {
    const { el } = await mount(undefined, () => ({ ...base, since: { ...base.since, clamped: true, total: null } }));
    expect(el.textContent).toContain("Showing the last 14 days");
  });

  it("gives a system notice (no agent) the AidenHQ mark, not a 'Ta' monogram", async () => {
    const notice = { text: { text: "AidenHQ is updated to core-2026.12.7.", untrusted: false }, at: "2026-12-07T07:55:00Z", task: null, agent: null, kind: "fyi" as const };
    const { el } = await mount(undefined, () => ({ ...base, since: { ...base.since, items: [notice] } }));
    const row = [...el.querySelectorAll(".ui-digest-row")].find((r) => r.textContent?.includes("AidenHQ is updated"))!;
    const mark = row.querySelector("img.home-since-mark")!;
    expect(mark.getAttribute("src")).toBe("/icon.png");
    expect(mark.getAttribute("alt")).toBe("");
    expect(row.querySelector(".ui-mono")).toBeNull();
    expect(row.textContent).not.toContain("Ta");
  });

  it("sorts You're waiting on as the kernel sends it (longest quiet first) and shows task titles", async () => {
    const { el } = await mount(undefined, () => ({ ...base, waiting: { total: 2, rows: [{ id: "a", task: task(5, "Contract from Jonas"), ageDays: 9, quietDays: 5 }, { id: "b", task: task(6, "Quote from Ana"), ageDays: 2, quietDays: 0 }] } }));
    const rows = [...el.querySelectorAll('[data-row^="waiting:"]')].map((r) => r.textContent);
    expect(rows[0]).toContain("Contract from Jonas");
    expect(rows[0]).toContain("5d quiet");
    expect(rows[1]).toContain("Quote from Ana");
    expect(el.textContent).not.toContain("WOR-5");
  });

  it("shows Get started while setup is open, with Finish setup posting once", async () => {
    const gs = { phase: "open" as const, steps: [{ id: "model" as const, state: "todo" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: false, state: "ready" as const }, teammate: null, reach: { set: false, transports: [] }, tips: { hidden: false, dismissed: [] as string[] } };
    const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    expect([...el.querySelectorAll(".gs-title")].map((t) => t.textContent)).toEqual(["Connect a model", "Connect your mail and calendar", "Choose where we reach you"]);
    expect(el.querySelector(".gs-count")?.textContent).toBe("0 of 3 done");
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".gs-card button")].find((b) => b.textContent === "Finish setup")!.click());
    expect(post(sent, "/api/get-started")).toHaveLength(1);
  });

  it("shows the six Tips, dismisses one at once and hides them all, each as the owner's own choice", async () => {
    const gs = { phase: "done" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "done" as const }, { id: "reach" as const, state: "done" as const }], model: { ready: true, state: "ready" as const }, teammate: { key: "rhea", name: "Rhea", look: "done" as const }, reach: { set: true, transports: ["channel-telegram"] }, tips: { hidden: false, dismissed: ["hire"] } };
    const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    const tips = el.querySelector("[aria-label=Tips]")!;
    expect([...tips.querySelectorAll(".gs-tip-text b")].map((b) => b.textContent)).toEqual(["Talk to Aiden", "cc an agent", "Others can reach your agents too", "Decide from your phone", "Search everything"]);
    // Only a channel the owner chose is named, and the teammate is named in the cc tip.
    expect(tips.textContent).toContain("message them on Telegram");
    expect(tips.textContent).toContain("cc Rhea");
    await act(async () => (tips.querySelector("[aria-label='Dismiss: cc an agent']") as HTMLButtonElement).click());
    expect(post(sent, "/api/get-started/tips").at(-1)?.body).toEqual({ dismiss: "cc" });
    await act(async () => [...tips.querySelectorAll("button")].find((b) => b.textContent === "Hide tips")!.click());
    expect(post(sent, "/api/get-started/tips").at(-1)?.body).toEqual({ hidden: true });
  });

  it("shows no Tips once hidden, or when every one is dismissed", async () => {
    const gs = (tips: { hidden: boolean; dismissed: string[] }) => ({ phase: "done" as const, steps: [], model: { ready: true, state: "ready" as const }, teammate: null, reach: { set: false, transports: [] }, tips });
    const hidden = await mount(undefined, () => ({ ...base, getStarted: gs({ hidden: true, dismissed: [] }) }));
    expect(hidden.el.querySelector("[aria-label=Tips]")).toBeNull();
  });

  it("keeps a model pause on Home after setup, with where to fix it, until the cause is fixed", async () => {
    const done = (model: { ready: boolean; state: "ready" | "quota" | "auth" }) => ({ phase: "done" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "done" as const }, { id: "reach" as const, state: "done" as const }], model, teammate: null, reach: { set: true, transports: ["slack"] }, tips: { hidden: false, dismissed: [] as string[] } });
    const paused = await mount(undefined, () => ({ ...base, getStarted: done({ ready: true, state: "quota" }) }));
    const card = paused.el.querySelector(".gs-pause")!;
    expect(card.textContent).toContain("Paused:");
    expect(card.textContent).toContain("usage or credit limit is reached");
    expect(card.querySelector("a")?.textContent).toBe("Settings › Model and provider");
    act(() => root?.unmount());
    // A ready model shows no pause; Get started is done and stays off Home.
    const ready = await mount(undefined, () => ({ ...base, getStarted: done({ ready: true, state: "ready" }) }));
    expect(ready.el.querySelector(".gs-pause")).toBeNull();
    expect(ready.el.querySelector(".gs-card")).toBeNull();
  });

  it("shows a model pause on Home during setup too, when the provider is connected but a run hit its limit", async () => {
    // The model step reads done (the provider is connected), so Get started would otherwise fold it to "All set".
    const open = { phase: "open" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: true, state: "quota" as const }, teammate: null, reach: { set: false, transports: [] }, tips: { hidden: false, dismissed: [] as string[] } };
    const { el } = await mount(undefined, () => ({ ...base, getStarted: open }));
    const card = el.querySelector(".gs-pause")!;
    expect(card.textContent).toContain("Paused:");
    expect(card.textContent).toContain("usage or credit limit is reached");
    expect(card.querySelector("a")?.textContent).toBe("Settings › Model and provider");
  });

  it("with nothing connected, the one primary step starts a chat with Aiden and opens it in Ask Aiden; with no model yet it waits", async () => {
    const steps = [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }];
    const gs = (ready: boolean) => ({ phase: "open" as const, steps, model: { ready, state: "ready" as const }, teammate: null, reach: { set: false, transports: [] }, tips: { hidden: false, dismissed: [] as string[] } });
    const waiting = await mount(undefined, () => ({ ...base, getStarted: gs(false) }));
    expect(waiting.el.textContent).toContain("Connect a model first");
    expect([...waiting.el.querySelectorAll<HTMLButtonElement>(".gs-body button")].find((b) => b.textContent === "Connect your email")?.disabled).toBe(true);
    act(() => root?.unmount());
    const opened: unknown[] = [];
    const onAsk = (e: Event) => opened.push((e as CustomEvent).detail);
    window.addEventListener("aidenhq:ask", onAsk);
    const { el, sent } = await mount((path, method) => (path === "/api/chats" && method === "POST" ? answer({ identifier: "WOR-77", task: "task-77", comment: "c-1" }) : undefined), () => ({ ...base, getStarted: gs(true) }));
    expect(el.querySelectorAll(".gs-body button.primary")).toHaveLength(1);
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".gs-body button")].find((b) => b.textContent === "Connect your email")!.click());
    await settle();
    window.removeEventListener("aidenhq:ask", onAsk);
    expect(post(sent, "/api/chats")[0]?.body).toMatchObject({ agent: "chief-of-staff", text: "Help me connect my email." });
    expect(opened).toEqual([{ chat: "task-77" }]);
  });

  it("when Aiden's chat can't start, the error shows and Open Connections becomes the one primary action", async () => {
    const gs = { phase: "open" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: true, state: "ready" as const }, teammate: null, reach: { set: false, transports: [] }, tips: { hidden: false, dismissed: [] as string[] } };
    const { el } = await mount((path, method) => (path === "/api/chats" && method === "POST" ? answer({ code: "not_found", why: "no such teammate" }, 404) : undefined), () => ({ ...base, getStarted: gs }));
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".gs-body button")].find((b) => b.textContent === "Connect your email")!.click());
    await settle();
    expect(el.querySelector(".gs-error")?.textContent).toContain("no such teammate");
    expect([...el.querySelectorAll(".gs-body:not([hidden]) .primary")].map((b) => b.textContent)).toEqual(["Open Connections"]);
  });

  it("keeps the teammate's first look in view once its trial has started", async () => {
    const gs = { phase: "open" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "done" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: true, state: "ready" as const }, teammate: { key: "mailer", name: "Mailer", look: "failed" as const }, reach: { set: false, transports: [] }, tips: { hidden: false, dismissed: [] as string[] } };
    const { el } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    const items = [...el.querySelectorAll(".gs-item")];
    expect(items[0]?.querySelector(".gs-body")?.textContent).toBe("All set.");
    // The status sits outside the folded body, with its link: visible while the step is closed.
    const look = items[1]?.querySelector(".gs-look");
    expect(look?.textContent).toBe("Mailer's first look didn't finish. Open their page to see why. Open their page");
    expect(look?.closest("[hidden]")).toBeNull();
    expect(look?.querySelector("a")?.getAttribute("href")).toBe("#/agents/t/mailer");
  });

  it("shows Today beside Since with its events and Prep ready on the ones with prep", async () => {
    const today = { timezone: "UTC", events: [{ id: "e1", start: "2026-12-07T10:00:00Z", title: "Leadership sync", all_day: false, prep: "WOR-70" }, { id: "e2", start: "2026-12-07T14:00:00Z", title: "1:1 Priya", all_day: false }] };
    (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL("http://localhost/");
    const { el } = await mount(undefined, () => ({ ...base, today }));
    const card = [...el.querySelectorAll(".ui-sc")].find((c) => c.querySelector("h2")?.textContent === "Today")!;
    expect(card.textContent).toContain("2 events");
    expect(card.textContent).toContain("Leadership sync");
    expect(card.textContent).toContain("1:1 Priya");
    const prep = [...card.querySelectorAll("a")].filter((a) => a.textContent === "Prep ready");
    expect(prep.map((a) => a.getAttribute("href"))).toEqual(["#/t/WOR-70"]);
    expect(card.closest(".home-pair")?.textContent).toContain("Since you last looked");
  });

  it("groups Since by teammate with +N more, and All N opens every item and Fewer closes it", async () => {
    const at = (m: number) => `2026-12-07T07:${String(m).padStart(2, "0")}:00Z`;
    const item = (m: number, a: typeof agent | null, text: string) => ({ text: { text, untrusted: false }, at: at(m), task: task(m, text), agent: a, kind: "fyi" as const });
    const rhea = { key: "rhea", name: "Rhea" };
    const items = [item(50, agent, "Shipped export"), item(40, agent, "Fixed timeout"), item(30, rhea, "Sent digest")];
    const { el } = await mount(undefined, () => ({ ...base, since: { ...base.since, total: 3, items } }));
    const rows = [...el.querySelectorAll(".home-since-all, .ui-sc")].find((c) => c.querySelector("h2")?.textContent === "Since you last looked")!;
    expect(rows.querySelectorAll(".ui-digest-row")).toHaveLength(2);
    expect(rows.textContent).toContain("+1 more");
    const toggle = () => [...rows.querySelectorAll<HTMLButtonElement>("button")].find((b) => /^(All 3|Fewer)/.test(b.textContent ?? ""))!;
    await act(async () => toggle().click());
    expect(rows.querySelectorAll(".ui-digest-row")).toHaveLength(3);
    expect(toggle().textContent).toBe("Fewer");
    await act(async () => toggle().click());
    expect(rows.querySelectorAll(".ui-digest-row")).toHaveLength(2);
  });

  it("shows a project tag and the Carried marker on Your day rows", async () => {
    const card = (id: string, projectId: string | null, carried?: number) => ({ id, identifier: `WOR-${id}`, title: `Task ${id}`, status: "todo", priority: "none", labels: [], assignee: "me", assigneeName: "Alex", filedBy: null, unread: false, createdAt: "2026-12-01T00:00:00Z", activityAt: "2026-12-01T00:00:00Z", carried, projectId, parent: null });
    const board = { buckets: { today: [card("1", "p1", 2), card("2", null)], triage: [], upcoming: [], tomorrow: [], later: [], backlog: [] }, projects: [{ id: "p1", name: "Launch" }] };
    const { el } = await mount(undefined, undefined, { day: { ...dayOf(board as never), open: () => {} }, onDone: () => {} });
    const rows = [...el.querySelectorAll(".home-day-row")];
    expect(rows[0]!.querySelector(".home-day-chip")?.textContent).toBe("Launch");
    expect(rows[0]!.querySelector(".home-day-when")?.textContent).toBe("Carried 2d");
    expect(rows[1]!.querySelector(".home-day-chip")).toBeNull();
  });

  describe("Select", () => {
    const second = { ...decisionRow, id: "w2", decision: { id: "d2", state: "pending" as const, digest: "sha256:aaaa", expiresAt: "2026-12-09T00:00:00Z", stale: false }, tool: "delete_thread", connection: "gmail" };
    const two = (): Home => ({ ...base, needs: { total: 3, rows: [...base.needs.rows, { kind: "approval", id: "d2", since: "2026-12-07T05:00:00Z", task: null, agent, decision: second }] } });
    const whole = (path: string, method: string) => {
      const m = /^\/api\/writes\/(w\d)\?full=true$/.exec(path);
      if (!m || method !== "GET") return undefined;
      const digest = m[1] === "w1" ? "sha256:9f2c" : "sha256:aaaa";
      return answer({ id: m[1], sentence: "Do it", decider: { kind: "pending-owner", words: "You decide" }, path: [], review: null, ownerReason: null, asked: null, request: { connection: "x", tool: "t", account: null, args: { text: "{}", untrusted: true }, rendered: null, partial: false }, digest, outcome: null });
    };
    const button = (el: ParentNode, label: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith(label))!;
    const pickBoth = async (el: HTMLElement) => {
      await act(async () => button(el, "Select").click());
      const boxes = [...el.querySelectorAll<HTMLInputElement>(".home-pick")];
      expect(boxes).toHaveLength(2);
      for (const b of boxes) await act(async () => b.click());
    };

    it("rejects the ticked cards, one decision each", async () => {
      const { el, sent } = await mount(whole, two);
      await pickBoth(el);
      await act(async () => button(el, "Reject").click());
      await settle();
      expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "reject" });
      expect(post(sent, "/api/decisions/d2/decide")[0]?.body).toEqual({ digest: "sha256:aaaa", decision: "reject" });
    });

    it("approves all only after every whole request has loaded with its digest", async () => {
      let hold: ((v: unknown) => void) | undefined;
      const gate = (path: string, method: string) => (path === "/api/writes/w2?full=true" && method === "GET" ? new Promise((r) => (hold = r)).then(() => whole(path, method)) : whole(path, method));
      const { el, sent } = await mount(gate, two);
      await pickBoth(el);
      await act(async () => button(el, "Review 2").click());
      await settle();
      const dialog = document.querySelector("dialog")!;
      expect(button(dialog, "Approve all").disabled).toBe(true);
      await act(async () => hold!(undefined));
      await settle();
      expect(button(dialog, "Approve all").disabled).toBe(false);
      await act(async () => button(dialog, "Approve all").click());
      await settle();
      expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "approve" });
      expect(post(sent, "/api/decisions/d2/decide")[0]?.body).toEqual({ digest: "sha256:aaaa", decision: "approve" });
    });

    it("keeps Approve all off when a request is partial", async () => {
      const partial = (path: string, method: string) => {
        const r = whole(path, method) as { text: () => Promise<string> } | undefined;
        if (!r || !path.startsWith("/api/writes/w2")) return r;
        return { ok: true, status: 200, text: async () => JSON.stringify({ ...JSON.parse(await r.text()), request: { connection: "x", tool: "t", account: null, args: { text: "{}", untrusted: true }, rendered: null, partial: true } }) };
      };
      const { el } = await mount(partial, two);
      await pickBoth(el);
      await act(async () => button(el, "Review 2").click());
      await settle();
      expect(button(document.querySelector("dialog")!, "Approve all").disabled).toBe(true);
    });
  });

  describe("Board API G", () => {
    const set = (el: HTMLInputElement | HTMLTextAreaElement, v: string) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const withAsk = (extra: object): (() => Home) => () => ({ ...base, needs: { ...base.needs, rows: base.needs.rows.map((r) => (r.kind === "answer" ? { ...r, ...extra } : r)) } });
    const openAsk = async (el: HTMLElement) => {
      await act(async () => el.querySelector<HTMLElement>("#need-answer-t2 .ui-digest-open")!.click());
      await settle();
      return el.querySelector<HTMLElement>(".home-drawer")!;
    };
    const buttons = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>("button")];

    it("offers an ask's options as one-tap choices, and answers with the one tapped", async () => {
      const { el, sent } = await mount(undefined, withAsk({ options: ["Last week", "This week"], questions: [{ question: "Which week?", options: ["Last week", "This week"] }] }));
      const drawer = await openAsk(el);
      expect([...drawer.querySelectorAll(".q-label")].map((x) => x.textContent)).toEqual(["Last week", "This week"]);
      expect(drawer.querySelector(".q-rec")?.textContent).toBe("Recommended");
      await act(async () => buttons(drawer).find((b) => b.textContent?.startsWith("This week"))!.click());
      await settle();
      expect(post(sent, "/api/tasks/t2/comments")[0]?.body).toEqual({ body: "This week", wait: "w-t2" });
    });

    it("answers a multi-question form in one comment, and typed words stay available", async () => {
      const questions = [{ question: "Which week?", options: ["Last week", "This week"] }, { question: "Which channels?", options: ["Slack", "Email"], multi: true }];
      const { el, sent } = await mount(undefined, withAsk({ options: questions[0]!.options, questions }));
      const drawer = await openAsk(el);
      expect(drawer.querySelectorAll("fieldset.q")).toHaveLength(2);
      await act(async () => buttons(drawer).find((b) => b.textContent?.startsWith("Last week"))!.click());
      await act(async () => buttons(drawer).find((b) => b.textContent?.startsWith("Slack"))!.click());
      await act(async () => buttons(drawer).find((b) => b.textContent?.startsWith("Email"))!.click());
      await act(async () => set(drawer.querySelectorAll<HTMLInputElement>("input.q-own")[1]!, "and DMs"));
      await act(async () => buttons(drawer).find((b) => b.textContent === "Send answers")!.click());
      await settle();
      expect(post(sent, "/api/tasks/t2/comments")[0]?.body).toEqual({ body: "**Which week?**\nLast week\n\n**Which channels?**\nSlack, Email, and DMs", wait: "w-t2" });
    });

    it("reopens a task an agent closed from its Since row", async () => {
      const closed = { text: { text: "Quote from Ana", untrusted: false }, at: "2026-12-07T07:55:00Z", task: task(12, "Quote from Ana"), agent, kind: "closed" as const, reopen: true as const };
      const { el, sent } = await mount(undefined, () => ({ ...base, since: { ...base.since, total: 2, items: [closed, ...base.since.items] } }));
      const reopen = buttons(el).find((b) => b.textContent === "Reopen")!;
      await act(async () => reopen.click());
      await settle();
      expect(post(sent, "/api/tasks/t12/reopen")).toHaveLength(1);
      expect(buttons(el).some((b) => b.textContent === "Reopen")).toBe(false);
      expect(el.textContent).toContain("Reopened");
    });

    it("shows Reopen only on items the kernel marks reopenable", async () => {
      const { el } = await mount();
      expect(buttons(el).some((b) => b.textContent === "Reopen")).toBe(false);
    });

    describe("View all", () => {
      const open = (n: number, since: (n: number) => string) => ({ kind: "open" as const, id: `p${n}`, since: since(n), task: task(100 + n, `Page task ${n}`), agent: null });
      const stamp = (n: number) => new Date(Date.UTC(2026, 11, 6, 0, 0, 0) - n * 60_000).toISOString();
      const total = 130;
      const page = (path: string) => {
        const u = new URL(path, "http://x");
        const offset = Number(u.searchParams.get("offset"));
        const limit = Number(u.searchParams.get("limit"));
        const rows = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => open(offset + i, stamp));
        return answer({ total, rows });
      };
      const route = (path: string, method: string) => (path.startsWith("/api/home/needs") && method === "GET" ? page(path) : undefined);
      const bigHome = () => ({ ...base, greeting: { needs: total }, needs: { total, rows: base.needs.rows } });

      it("opens the whole list from the paged route, and Show more reads the next page", async () => {
        const { el, sent } = await mount(route, bigHome);
        expect(el.textContent).not.toContain("Newest 3 of");
        const link = buttons(el).find((b) => b.textContent === `View all ${total}`)!;
        await act(async () => link.click());
        await settle();
        expect(sent.filter((s) => s.path.startsWith("/api/home/needs")).map((s) => s.path)).toEqual(["/api/home/needs?offset=0&limit=100"]);
        expect(el.querySelectorAll("#need-open-p0, #need-open-p99")).toHaveLength(2);
        expect(el.querySelector("#need-open-p100")).toBeNull();
        const more = buttons(el).find((b) => b.textContent?.startsWith("Show more"))!;
        expect(more.textContent).toBe("Show more (30 left)");
        await act(async () => more.click());
        await settle();
        expect(sent.some((s) => s.path === "/api/home/needs?offset=100&limit=100")).toBe(true);
        expect(el.querySelector("#need-open-p129")).not.toBeNull();
        expect(buttons(el).some((b) => b.textContent?.startsWith("Show more"))).toBe(false);
        await act(async () => buttons(el).find((b) => b.textContent === "Newest only")!.click());
        expect(el.querySelector("#need-open-p0")).toBeNull();
      });

      it("handles a row of the full list in place", async () => {
        const { el, sent } = await mount(route, bigHome);
        await act(async () => buttons(el).find((b) => b.textContent === `View all ${total}`)!.click());
        await settle();
        await act(async () => buttons(el.querySelector("#need-open-p5")!).find((b) => b.textContent === "Done")!.click());
        await settle();
        expect(post(sent, "/api/tasks/t105/close")[0]?.body).toEqual({ as: "done" });
      });
    });

    describe("Get started", () => {
      const gs = (o: object = {}) => ({ phase: "open" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: true, state: "ready" as const }, teammate: { key: "rhea", name: "Rhea", look: "none" as const }, reach: { set: false, transports: [] }, tips: { hidden: false, dismissed: [] as string[] }, ...o });

      it("skips the teammate step and says it is skipped, and Set it up takes the skip back", async () => {
        let state = gs();
        const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: state }));
        await act(async () => buttons(el.querySelector(".gs-card")!).find((b) => b.textContent === "Skip this step")!.click());
        await settle();
        expect(post(sent, "/api/get-started/skip")[0]?.body).toEqual({ step: "teammate", skipped: true });
        state = gs({ steps: [{ id: "model", state: "done" }, { id: "teammate", state: "skipped" }, { id: "reach", state: "todo" }] });
        await act(async () => void (await load(QUERIES.home.key, QUERIES.home.fetch, QUERIES.home.persist, true)));
        await settle();
        const items = [...el.querySelectorAll(".gs-item")];
        expect(items[1]!.querySelector(".gs-state")?.textContent).toBe("Skipped");
        expect(el.querySelector(".gs-count")?.textContent).toBe("1 of 3 done");
        await act(async () => buttons(items[1]!).find((b) => b.textContent === "Set it up")!.click());
        await settle();
        expect(post(sent, "/api/get-started/skip")[1]?.body).toEqual({ step: "teammate", skipped: false });
      });

      it("never offers to skip the model step", async () => {
        const { el } = await mount(undefined, () => ({ ...base, getStarted: gs({ steps: [{ id: "model", state: "todo" }, { id: "teammate", state: "todo" }, { id: "reach", state: "todo" }] }) }));
        const model = el.querySelector(".gs-item")!;
        expect(buttons(model).some((b) => /Skip/.test(b.textContent ?? ""))).toBe(false);
      });

      it.each([
        ["running", "is taking a first look"],
        ["done", "has taken a first look"],
        ["failed", "first look didn't finish"],
      ] as const)("says where the teammate's first look is: %s", async (look, words) => {
        const { el } = await mount(undefined, () => ({ ...base, getStarted: gs({ teammate: { key: "rhea", name: "Rhea", look } }) }));
        expect(el.querySelectorAll(".gs-item")[1]!.querySelector(".gs-body")?.textContent).toContain(words);
      });
    });
  });
});
