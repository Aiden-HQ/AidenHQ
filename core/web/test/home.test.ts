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
const decisionRow = { id: "w1", decision: { id: "d1", state: "pending" as const, digest: "sha256:9f2c", expiresAt: "2026-12-09T00:00:00Z" }, task: task(818, "Invoices"), agent, connection: "github", tool: "merge_pull_request", state: "awaiting_decision" as const, decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-07T06:00:00Z" };
const base: Home = {
  asOf: "2026-12-07T08:00:00.000Z",
  greeting: { needs: 3 },
  needs: {
    total: 3,
    rows: [
      { kind: "open", id: "t1", since: "2026-12-07T07:30:00Z", task: task(1, "Reply to Sam"), agent: null },
      { kind: "answer", id: "t2", since: "2026-12-07T07:00:00Z", task: task(2, "Digest"), agent: { key: "rhea", name: "Rhea" }, question: { text: "Which week?", untrusted: true } },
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
    expect(post(sent, "/api/tasks/t2/comments")[0]?.body).toEqual({ body: "Last week" });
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

  it("sorts You're waiting on as the kernel sends it (longest quiet first) and shows task titles", async () => {
    const { el } = await mount(undefined, () => ({ ...base, waiting: { total: 2, rows: [{ id: "a", task: task(5, "Contract from Jonas"), ageDays: 9, quietDays: 5 }, { id: "b", task: task(6, "Quote from Ana"), ageDays: 2, quietDays: 0 }] } }));
    const rows = [...el.querySelectorAll('[data-row^="waiting:"]')].map((r) => r.textContent);
    expect(rows[0]).toContain("Contract from Jonas");
    expect(rows[0]).toContain("5d quiet");
    expect(rows[1]).toContain("Quote from Ana");
    expect(el.textContent).not.toContain("WOR-5");
  });

  it("shows Get started while setup is open, with Finish setup posting once", async () => {
    const gs = { phase: "open" as const, steps: [{ id: "model" as const, state: "todo" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: false, state: "ready" as const }, teammate: null, reach: { set: false, transports: [] } };
    const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    expect([...el.querySelectorAll(".gs-title")].map((t) => t.textContent)).toEqual(["Connect a model", "Connect your mail and calendar", "Choose where we reach you"]);
    expect(el.querySelector(".gs-count")?.textContent).toBe("0 of 3 done");
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".gs-card button")].find((b) => b.textContent === "Finish setup")!.click());
    expect(post(sent, "/api/get-started")).toHaveLength(1);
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
    const second = { ...decisionRow, id: "w2", decision: { id: "d2", state: "pending" as const, digest: "sha256:aaaa", expiresAt: "2026-12-09T00:00:00Z" }, tool: "delete_thread", connection: "gmail" };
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
});
