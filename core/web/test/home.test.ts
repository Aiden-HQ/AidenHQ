// Home (web/src/Home.tsx) on the kernel's contract shapes: the greeting counts what needs the owner, Needs-you rows are acted
// on from the keyboard (J, K, E, S) with Later and Undo, the approval drawer approves or rejects with a reason, and the
// team shows by name, job and state.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { resetAskForTest } from "../src/AskAiden";
import { HomeView } from "../src/Home";
import { laterRef } from "../src/needs";
import { clearCache, load, readAgain } from "../src/cache";
import { QUERIES } from "../src/queries";
import type { Home } from "../src/kernel-home";
import { stubGlobal } from "./stubs";
import { readFileSync } from "node:fs";
import { until } from "../../test/until";
import { mountNode, settle, toastAction, toastTexts, typeInto, unmount } from "./render";

afterEach(resetAskForTest);

const task = (n: number, title: string) => ({ id: `t${n}`, identifier: `WOR-${n}`, title });
const agent = { key: "iris", name: "Iris" };
const decisionRow = { id: "w1", decision: { id: "d1", state: "pending" as const, digest: "sha256:9f2c", expiresAt: "2026-12-09T00:00:00Z", stale: false }, task: task(818, "Invoices"), agent, connection: "github", tool: "merge_pull_request", state: "awaiting_decision" as const, decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-07T06:00:00Z" };
const ask = { closes: false, group: "ask" as const, link: null };
const todo = { closes: true, kind: "open" as const, group: "todo" as const, link: null, why: "yours to do", agent: null };
const mergeCard = { layout: "action" as const, title: "Merge pull request?", action: "Merge pull request", waits: "waiting for your approval", check: "Did it go through?", fields: [{ label: "Repo", value: "acme/app" }], body: null, more: 0, complete: true };
const approvalRow = { ...ask, kind: "approval" as const, title: "Merge pull request?", why: "waiting for your approval", id: "d1", since: "2026-12-07T06:00:00Z", task: decisionRow.task, agent, decision: decisionRow, card: { ...mergeCard, action: "Approve", complete: false }, note: null };
const base: Home = {
  asOf: "2026-12-07T08:00:00.000Z",
  greeting: { needs: 2 },
  needs: {
    total: 3,
    asks: 2,
    rows: [
      { ...ask, kind: "answer", title: "Which week?", why: "asked you a question", id: "t2", wait: "w-t2", since: "2026-12-07T07:00:00Z", task: task(2, "Digest"), agent: { key: "rhea", name: "Rhea" }, question: { text: "Which week?", untrusted: true }, options: [], questions: [{ question: "Which week?", options: [] }] },
      approvalRow,
      { ...todo, title: "Reply to Sam", id: "t1", since: "2026-12-07T07:30:00Z", task: task(1, "Reply to Sam") },
    ],
  },
  waiting: { total: 0, rows: [] },
  team: [{ agent, job: "App builder", face: null, state: "idle" }],
};

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
type Sent = { path: string; method: string; body: unknown };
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
    if (path.startsWith("/api/tasks/") && method === "GET") return answer({ description: "", parentRef: null, lines: [], labels: [], createdAt: "2026-12-01T00:00:00Z", assigneeName: "Iris", identifier: "WOR-1" });
    if (path.startsWith("/api/writes/") && method === "GET") return answer({ id: "w1", card: { layout: "action", title: "Merge pull request?", action: "Approve", waits: "waiting for your approval", check: "Did it go through?", fields: [{ label: "Repo", value: "acme/app" }], body: null, more: 0, complete: false }, sentence: "Merge the PR", summary: { why: "You must decide whether your agent may add finished work to the shared main copy.", what: "It adds the work to the main copy.", needed: "The work is ready and waiting to join." }, decider: { kind: "pending-owner", words: "You decide" }, path: [], review: null, ownerReason: null, asked: null, request: { connection: "github", tool: "merge_pull_request", account: null, args: { text: "{}", untrusted: true }, rendered: null, partial: false }, digest: "sha256:9f2c", outcome: null, row: decisionRow });
    if (method === "POST") return answer({ ok: true });
    return answer({ code: "not_found", why: "no route" }, 404);
  }));
  const el = await mountNode(createElement(HomeView, { name: "Alex", timezone: "UTC", front: true, ...extra }));
  await settle();
  return { el, sent };
}
const post = (sent: Sent[], path: string) => sent.filter((s) => s.path === path && s.method === "POST");

/** The team's tiles: where each opens, name, job, and its state when it says one. */
const tiles = (el: HTMLElement) => [...el.querySelectorAll(".home-team .ui-tile")].map((t) => [t.querySelector("a")?.getAttribute("href"), t.querySelector("h3")?.textContent, t.querySelector(".ui-tile-desc")?.textContent, t.querySelector(".ui-status")?.textContent]);

describe("Home", () => {
  it("shows each teammate after setup by name, job and what they are doing, opening that teammate", async () => {
    const { el } = await mount((path) => (path === "/api/teammates" ? answer({ rows: [], first: null }) : undefined), () => ({ ...base, team: [{ agent, job: "App builder", face: null, state: "working" as const }, { agent: { key: "max", name: "Max" }, job: "PR reviewer", face: null, state: "waiting" as const }, { agent: { key: "zoe", name: "Zoe" }, job: "Researcher", face: null, state: "idle" as const }] }));
    expect(tiles(el)).toEqual([["#/agents/t/iris", "Iris", "App builder", "Needs you"], ["#/agents/t/max", "Max", "PR reviewer", "Waiting"], ["#/agents/t/zoe", "Zoe", "Researcher", undefined]]);
    expect(el.querySelector(".home-team a[href='#/agents']")?.textContent).toBe("See your team");
  });

  it("a lost calendar sign-in names the product and links to Connect, never the connection's id", async () => {
    const { el } = await mount(undefined, () => ({ ...base, todayRead: { at: null, error: null, lost: "google_workspace" } }));
    expect(el.textContent).toContain("Google workspace isn't connected.");
    expect(el.textContent).not.toContain("google_workspace");
    expect(el.querySelector(".home-note a[href='#/connections']")?.textContent).toBe("Connect");
  });

  it("greets the owner and leaves out an empty Today; each Needs you row has its question, who asks and one button", async () => {
    const { el } = await mount();
    expect(el.querySelector("h1")?.textContent).toMatch(/^Good \w+, Alex\.$/);
    expect(el.textContent).not.toContain("Today");
    const row = el.querySelector("#need-answer-t2")!;
    expect(row.querySelector(".hl-title")?.textContent).toBe("Which week?");
    expect(row.querySelector(".hl-why")?.textContent).toBe("Rhea · asked you a question");
    expect([...el.querySelectorAll(".home-list button.primary")]).toHaveLength(1);
    // Two groups in one card: what agents ask, counted; then the owner's to-dos, checked off in place.
    expect([...el.querySelectorAll(".home-list h2")].map((h) => h.textContent)).toEqual(["Your agents are asking", "Your to-dos"]);
    expect(el.querySelector(".home-list .ui-badge")?.textContent).toBe("2");
    expect(el.querySelector("[aria-label='Your to-dos'] #need-open-t1 [role=checkbox]")).not.toBeNull();
  });

  for (const [what, html] of [["a dialog", "<dialog open><button>OK</button></dialog>"], ["the palette", '<div class="palette-backdrop"><div class="palette"></div></div>']] as const)
    it(`J, K and E do nothing on Needs you while ${what} is up`, async () => {
      const { sent } = await mount();
      const layer = document.createElement("div");
      layer.innerHTML = html;
      document.body.append(layer);
      for (const k of ["j", "k", "e"]) await key(k);
      expect(post(sent, "/api/tasks/t1/close")).toEqual([]);
      expect(document.querySelector('[role="option"][aria-selected="true"]')).toBeNull();
      layer.remove();
      for (const k of ["j", "j", "j"]) await key(k);
      await key("e");
      expect(post(sent, "/api/tasks/t1/close")[0]?.body).toEqual({ as: "done" });
    });

  const byText = (root: ParentNode, label: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;
  const stopped = { ...ask, kind: "open" as const, title: "Morning brief: stopped before finishing", why: "nothing will restart it. Tell it to carry on, or close it", id: "t9", since: "2026-12-07T07:30:00Z", task: task(9, "Morning brief"), agent };
  const only = (...rows: Home["needs"]["rows"]) => (): Home => ({ ...base, needs: { total: rows.length, asks: rows.filter((r) => r.group === "ask").length, rows } });

  it("carries stopped work on with one tap, or with the owner's own words", async () => {
    const { el, sent } = await mount(undefined, only(stopped));
    await act(async () => byText(el.querySelector("#need-open-t9")!, "Carry on").click());
    await settle();
    expect(post(sent, "/api/tasks/t9/comments")[0]?.body).toEqual({ body: "Carry on" });
    expect(el.querySelector("#need-open-t9")?.textContent).toContain("Told to carry on");
    unmount();
    clearCache();
    // E is the row's main button: stopped work carries on, it is not closed.
    const keyed = await mount(undefined, only(stopped));
    await key("j");
    await key("e");
    await settle();
    expect(post(keyed.sent, "/api/tasks/t9/comments")[0]?.body).toEqual({ body: "Carry on" });
    expect(post(keyed.sent, "/api/tasks/t9/close")).toEqual([]);
    unmount();
    clearCache();
    const again = await mount(undefined, only(stopped));
    await act(async () => byText(again.el.querySelector("#need-open-t9")!, "Comment").click());
    await typeInto(again.el.querySelector<HTMLInputElement>(".hl-reason input")!, "Send it at nine");
    await act(async () => byText(again.el.querySelector("#need-open-t9")!, "Send").click());
    await settle();
    expect(post(again.sent, "/api/tasks/t9/comments")[0]?.body).toEqual({ body: "Send it at nine" });
  });

  it("tries failed work again, and settles an unconfirmed send, each on its row", async () => {
    const failed = { ...ask, kind: "failed" as const, id: "t7", since: "2026-12-07T07:00:00Z", task: task(7, "Digest"), agent, title: "Digest failed", why: "the AI model service had a problem. Try again, or comment with what to change", detail: null };
    const sentRow = { ...ask, kind: "delivery" as const, id: "w9", since: "2026-12-07T06:00:00Z", task: null, agent, write: "w9", connection: "slack", tool: "post", title: "Did your message arrive?", why: "the send was not confirmed" };
    const { el, sent } = await mount(undefined, only(failed, sentRow));
    await act(async () => byText(el.querySelector("#need-failed-t7")!, "Try again").click());
    await act(async () => byText(el.querySelector("#need-delivery-w9")!, "It didn't arrive").click());
    await settle();
    expect(post(sent, "/api/tasks/t7/retry")).toHaveLength(1);
    expect(post(sent, "/api/writes/w9/resolve")[0]?.body).toEqual({ outcome: "failed" });
  });

  it("dismisses failed work, a question and a to-do, each closing its task with Undo; a row whose task can't close has no Dismiss", async () => {
    const failed = { ...ask, closes: true, kind: "failed" as const, id: "t7", since: "2026-12-07T07:00:00Z", task: task(7, "Digest"), agent, title: "Digest failed", why: "try again", detail: null };
    const question = { ...ask, closes: true, kind: "answer" as const, title: "Which week?", why: "asked you a question", id: "t2", wait: "w", since: "2026-12-07T07:00:00Z", task: task(2, "Plan"), agent, question: { text: "Which week?", untrusted: true as const }, options: [], questions: [{ question: "Which week?", options: [] }] };
    const mine = { ...todo, title: "Reply to Sam", id: "t1", since: "2026-12-07T07:30:00Z", task: task(1, "Reply to Sam") };
    const { el, sent } = await mount(undefined, only(failed, question, approvalRow, mine));
    expect(byText(el.querySelector("#need-approval-d1")!, "Dismiss")).toBeUndefined();
    await act(async () => byText(el.querySelector("#need-failed-t7")!, "Dismiss").click());
    await act(async () => byText(el.querySelector("#need-answer-t2")!, "Dismiss").click());
    expect(toastAction()!.label).toBe("Reopen");
    await act(async () => el.querySelector<HTMLButtonElement>("[aria-label='Dismiss: Reply to Sam']")!.click());
    await settle();
    for (const t of ["t7", "t2", "t1"]) expect(post(sent, `/api/tasks/${t}/close`)[0]?.body).toEqual({ as: "cancelled" });
    expect(toastTexts().at(-1)).toBe("Reply to Sam · dismissed");
    await act(async () => toastAction()!.run());
    await settle();
    expect(post(sent, "/api/tasks/t1/reopen")).toHaveLength(1);
  });

  it("a dismissed row leaves before the kernel answers, and comes back with the drawer's draft when it refuses", async () => {
    const question = { ...ask, closes: true, kind: "answer" as const, title: "Which week?", why: "asked you a question", id: "t2", wait: "w", since: "2026-12-07T07:00:00Z", task: task(2, "Plan"), agent, question: { text: "Which week?", untrusted: true as const }, options: [], questions: [{ question: "Which week?", options: [] }] };
    let refuse = (): void => {};
    const { el, sent } = await mount((path) => (path === "/api/tasks/t2/close" ? new Promise((r) => (refuse = () => r(answer({ code: "conflict", why: "it changed" }, 409)))) : undefined), only(question));
    const shows = (what: string, ok: () => boolean) => until(what, async () => (await act(async () => {}), ok()));
    const draft = () => el.querySelector<HTMLTextAreaElement>(".home-drawer textarea, .home-drawer input");
    await act(async () => byText(el.querySelector("#need-answer-t2")!, "Answer").click());
    await shows("the drawer's form", () => !!draft());
    await typeInto(draft()!, "The second one");
    await act(async () => byText(el.querySelector(".home-drawer")!, "Dismiss").click());
    expect(el.querySelector("#need-answer-t2")).toBeNull();
    await act(async () => byText(el.querySelector(".home-drawer")!, "Send answer").click());
    await shows("the answer refused", () => el.querySelector(".home-drawer")!.textContent!.includes("Not sent: this is being closed"));
    await act(async () => refuse());
    await shows("the row back", () => !!el.querySelector("#need-answer-t2"));
    expect(draft()!.value).toBe("The second one");
    expect(sent.filter((s) => s.method === "POST").map((s) => s.path)).toEqual(["/api/tasks/t2/close"]);
    expect(toastTexts().at(-1)).toBe("Already handled, or it changed");
  });

  it("folds finished meetings away, one tap from view", async () => {
    const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
    const events = [{ id: "e1", start: at(-90), end: at(-60), title: "Standup", all_day: false }, { id: "e2", start: at(-20), end: at(10), title: "Design review", all_day: false }, { id: "e3", start: at(60), title: "Budget", all_day: false }];
    const { el } = await mount(undefined, () => ({ ...base, today: { timezone: "UTC", events } }));
    expect(el.textContent).not.toContain("Standup");
    expect(el.textContent).toContain("Design review");
    await act(async () => byText(el, "Show 1 earlier").click());
    expect(el.textContent).toContain("Standup");
  });

  it("shows work stopped for one cause as one row, with its fix, a link to each task and Try again only where it is needed", async () => {
    const tasks = [{ ...task(7, "Digest"), agent: "iris", retry: false }, { ...task(8, "Brief"), agent: "iris", retry: true }];
    const row = { kind: "stopped" as const, closes: false, group: "ask" as const, id: "credit:openrouter", since: "2026-12-07T07:00:00Z", task: null, agent: null, link: null, title: "Your OpenRouter account is out of credit", why: "2 tasks are waiting. Those without Try again continue by themselves once fixed.", fix: "credit" as const, connection: null, tasks };
    const { el, sent } = await mount(undefined, only(row));
    const shown = el.querySelector("[id='need-stopped-credit:openrouter']")!;
    expect([...shown.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["Digest", "Brief", "Add credit"]);
    expect(shown.querySelector("a")?.getAttribute("href")).toBe("#/t/WOR-7");
    expect([...shown.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Try again: Brief"]);
    await act(async () => byText(shown, "Try again").click());
    await settle();
    expect(post(sent, "/api/tasks/t8/retry")).toHaveLength(1);
  });

  it("approves a card on its row only when the row shows all of it; otherwise it is read first", async () => {
    const { el, sent } = await mount(undefined, only({ ...approvalRow, card: mergeCard, note: { note: "Touches billing.", concern: true } }));
    const row = el.querySelector("#need-approval-d1")!;
    expect(row.textContent).toContain("acme/app");
    expect(row.textContent).toContain("AI reviewer: Touches billing.");
    await act(async () => byText(row, "Merge pull request").click());
    await settle();
    expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "approve" });
    unmount();
    clearCache();
    const long = await mount(undefined, only({ ...approvalRow, card: { ...mergeCard, complete: false } }));
    const cut = long.el.querySelector("#need-approval-d1")!;
    expect(byText(cut, "Merge pull request")).toBeUndefined();
    expect(byText(cut, "Don't merge")).not.toBeUndefined();
    await act(async () => byText(cut, "Read and merge pull request").click());
    await settle();
    expect(long.el.querySelector(".home-drawer")).not.toBeNull();
    expect(post(long.sent, "/api/decisions/d1/decide")).toEqual([]);
  });

  it("answers a module's question with its own buttons, beside what it quotes; past its deadline they are gone", async () => {
    const q = (expiresAt: string) => ({ ...ask, kind: "question" as const, id: "q1", since: "2026-12-07T07:00:00Z", task: task(3, "Call"), agent, title: "Say this in the call?", why: "needs your answer", question: { id: "q1", text: "Say this in the call?", quote: { text: "The pilot starts in January.", untrusted: true }, options: ["Share it", "Don't share"], state: "open" as const, answer: null, expiresAt } });
    const { el, sent } = await mount(undefined, only(q(new Date(Date.now() + 600_000).toISOString())));
    const row = el.querySelector("#need-question-q1")!;
    expect(row.textContent).toContain("The pilot starts in January.");
    expect(row.textContent).toContain("10 min left");
    await act(async () => byText(row, "Don't share").click());
    await settle();
    expect(post(sent, "/api/questions/q1/answer")[0]?.body).toEqual({ option: 1 });
    unmount();
    clearCache();
    const late = await mount(undefined, only(q(new Date(Date.now() - 1000).toISOString())));
    expect(late.el.querySelector("#need-question-q1")?.textContent).toContain("Expired: not answered in time");
    expect(byText(late.el.querySelector("#need-question-q1")!, "Share it")).toBeUndefined();
  });

  it("the next to-do takes a dismissed one's place at the click, before the kernel answers, so the list keeps its height", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ ...todo, title: `Thing ${i}`, id: `p${i}`, since: "2026-12-07T07:00:00Z", task: task(200 + i, `Thing ${i}`) }));
    const { el } = await mount((path) => (path.endsWith("/close") ? new Promise(() => {}) : undefined), only(...many));
    const titles = () => [...el.querySelectorAll(".hl-todo-title")].map((t) => t.textContent);
    expect(titles()).toEqual(many.slice(0, 10).map((r) => r.title));
    await act(async () => el.querySelector<HTMLButtonElement>("[aria-label='Dismiss: Thing 3']")!.click());
    expect(titles()).toEqual(many.filter((_, i) => i !== 3 && i < 11).map((r) => r.title));
    expect(byText(el, "Show 1 more")).not.toBeUndefined();
  });

  it("ticks a to-do off with Undo, and shows ten before Show more", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ ...todo, title: `Thing ${i}`, id: `p${i}`, since: "2026-12-07T07:00:00Z", task: task(200 + i, `Thing ${i}`), link: i === 0 ? { url: "https://example.com/x", connection: "slack" } : null }));
    const { el, sent } = await mount(undefined, () => ({ ...base, needs: { total: 12, asks: 0, rows: many.slice(0, 10) } }));
    expect(el.querySelector("[aria-label='Your agents are asking']")).toBeNull();
    expect(el.querySelector("#need-open-p0 a.hl-src")?.textContent).toContain("Open in Slack");
    expect(el.querySelector("#need-open-p0 .hl-todo-title")?.getAttribute("href")).toBe("#/t/WOR-200");
    // On a touch screen this opens the drawer, which has Later and Dismiss.
    await act(async () => el.querySelector<HTMLButtonElement>("#need-open-p0 .hl-touch")!.click());
    expect([...el.querySelectorAll(".home-drawer button")].map((b) => b.textContent)).toEqual(expect.arrayContaining(["Later", "Dismiss"]));
    await act(async () => byText(el.querySelector(".home-drawer")!, "Close").click());
    await settle();
    expect(byText(el, "Show 2 more")).not.toBeUndefined();
    await act(async () => el.querySelector<HTMLButtonElement>("#need-open-p0 [role=checkbox]")!.click());
    await settle();
    expect(post(sent, "/api/tasks/t200/close")[0]?.body).toEqual({ as: "done" });
    expect(toastTexts().at(-1)).toBe("Thing 0 · done");
    await act(async () => toastAction()!.run());
    await settle();
    expect(post(sent, "/api/tasks/t200/reopen")).toHaveLength(1);
  });

  it("opens a card's drawer on J, J, J, E instead of approving; Approve there sends the digest and the receipt carries no Undo", async () => {
    const { el, sent } = await mount();
    for (const k of ["j", "j"]) await key(k);
    await key("e");
    await settle();
    expect(post(sent, "/api/decisions/d1/decide")).toEqual([]);
    expect(sent.some((s) => s.path === "/api/writes/w1?full=true")).toBe(true);
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const details = drawer.querySelector<HTMLDetailsElement>("details.approval-full")!;
    expect(details.open).toBe(false);
    await act(async () => details.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve")!.click());
    await settle();
    expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "approve" });
    const row = el.querySelector("#need-approval-d1")!;
    expect(row.textContent).toContain("Approved");
    expect(row.textContent).not.toContain("Undo");
  });

  it("puts a row off on S until 08:00 tomorrow, and Undo in the toast brings it back", async () => {
    const hidden = new Set<string>();
    const { el, sent } = await mount(
      (path, method, body) => {
        if (path === "/api/home/snooze") {
          const b = body as { ref: string; until: string | null };
          if (b.until) hidden.add(b.ref);
          else hidden.delete(b.ref);
          return answer({ ok: true });
        }
        return undefined;
      },
      () => ({ ...base, needs: { ...base.needs, rows: base.needs.rows.filter((r) => r.kind === "stopped" || !hidden.has(laterRef(r))) } }),
    );
    await key("j");
    await key("s");
    await settle();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(post(sent, "/api/home/snooze")[0]?.body).toEqual({ ref: "task:t2", until: `${tomorrow}T08:00:00.000Z` });
    expect(el.querySelector("#need-answer-t2")).toBeNull();
    expect(toastTexts().at(-1)).toBe("Hidden until tomorrow");
    await act(async () => toastAction()!.run());
    await settle();
    expect(post(sent, "/api/home/snooze").at(-1)?.body).toEqual({ ref: "task:t2", until: null });
    expect(el.querySelector("#need-answer-t2")).not.toBeNull();
  });

  it("Rejects from the drawer with a reason, and holds Later while the request is in flight", async () => {
    let release!: (v: unknown) => void;
    const { el, sent } = await mount((path, method) => (path === "/api/decisions/d1/decide" && method === "POST" ? new Promise((r) => (release = r)) : undefined));
    await act(async () => el.querySelector<HTMLElement>("#need-approval-d1 .hl-title")!.click());
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const btn = (t: string) => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === t)!;
    expect(drawer.textContent).toContain("You must decide whether your agent may add finished work to the shared main copy.");
    await act(async () => btn("Reject…").click());
    const reason = drawer.querySelector<HTMLInputElement>("input.decide-reason")!;
    await typeInto(reason, "wrong branch");
    await act(async () => btn("Reject").click());
    expect(btn("Later").disabled).toBe(true);
    await act(async () => release(answer({ id: "d1", state: "rejected" })));
    await settle();
    expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "reject", reason: "wrong branch" });
    expect(drawer.textContent).toContain("Rejected");
  });

  it("Approves from the drawer, and a refused card comes back with why", async () => {
    const { el } = await mount((path) => (path === "/api/decisions/d1/decide" ? answer({ code: "stale", why: "the card changed" }, 409) : undefined));
    await act(async () => el.querySelector<HTMLElement>("#need-approval-d1 .hl-title")!.click());
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    const details = drawer.querySelector<HTMLDetailsElement>("details.approval-full")!;
    await act(async () => details.querySelector("summary")!.click());
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve")!.click());
    await settle();
    expect(drawer.textContent).toContain("the card changed");
    expect([...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Approve")!.disabled).toBe(false);
  });

  /** Opens the ask row's drawer and types `text` into its own-answer field. */
  const typeAnswer = async (el: HTMLElement, text: string) => {
    await act(async () => el.querySelector<HTMLElement>("#need-answer-t2 .hl-title")!.click());
    await settle();
    const drawer = el.querySelector<HTMLElement>(".home-drawer")!;
    await typeInto(drawer.querySelector<HTMLInputElement>("input.q-own")!, text);
    return drawer;
  };
  const sendAnswer = (drawer: HTMLElement) => act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send answer")!.click());

  it("answers an ask from the drawer as a comment on its task", async () => {
    const { el, sent } = await mount();
    const drawer = await typeAnswer(el, "Last week");
    await sendAnswer(drawer);
    await settle();
    expect(post(sent, "/api/tasks/t2/comments")[0]?.body).toEqual({ body: "Last week", wait: "w-t2" });
  });

  it("answers a single-choice ask on its row with one tap, the first option being the agent's recommendation", async () => {
    const asks: Home = { ...base, needs: { total: 1, asks: 1, rows: [{ ...ask, kind: "answer", title: "Which week?", why: "asked you a question", id: "t2", wait: "w-t2", since: "2026-12-07T07:00:00Z", task: task(2, "Digest"), agent: { key: "rhea", name: "Rhea" }, question: { text: "Which week?", untrusted: true }, options: ["This week", "Next week", "Skip it", "A fourth"], questions: [{ question: "Which week?", options: ["This week", "Next week", "Skip it", "A fourth"] }] }] } };
    const { el, sent } = await mount(() => undefined, () => asks);
    const row = el.querySelector<HTMLElement>("#need-answer-t2")!;
    const buttons = [...row.querySelectorAll<HTMLButtonElement>(".hl-acts button")].map((b) => b.textContent);
    // The first three options, then "Other…" for the drawer; the first is the one filled button.
    expect(buttons.slice(0, 4)).toEqual(["This week", "Next week", "Skip it", "Other…"]);
    expect(row.querySelector(".hl-acts .btn.primary")?.textContent).toBe("This week");
    await act(async () => [...row.querySelectorAll<HTMLButtonElement>(".hl-acts button")].find((b) => b.textContent === "Next week")!.click());
    await settle();
    expect(post(sent, "/api/tasks/t2/comments")[0]?.body).toEqual({ body: "Next week", wait: "w-t2" });
  });

  it("shows what an agent said around its question beside the options, and asks for the drawer when that is too long", async () => {
    const q = (text: string): Home => ({ ...base, needs: { total: 1, asks: 1, rows: [{ ...ask, kind: "answer", title: "Which week?", why: "Two quotes are in.", id: "t2", wait: "w-t2", since: "2026-12-07T07:00:00Z", task: task(2, "Digest"), agent: { key: "rhea", name: "Rhea" }, question: { text, untrusted: true }, options: ["This week"], questions: [{ question: "Which week?", options: ["This week"] }] }] } });
    const { el } = await mount(undefined, () => q("Two quotes are in.\nThe cheaper one ends on Friday."));
    expect(el.querySelector("#need-answer-t2 .home-draft")?.textContent).toContain("ends on Friday");
    expect(byText(el.querySelector("#need-answer-t2")!, "This week")).not.toBeUndefined();
    unmount();
    clearCache();
    const long = await mount(undefined, () => q("A long account. ".repeat(60)));
    expect(byText(long.el.querySelector("#need-answer-t2")!, "This week")).toBeUndefined();
    expect(byText(long.el.querySelector("#need-answer-t2")!, "Answer")).not.toBeUndefined();
  });

  it("says a replaced question changed and reads Home again, keeping the typed answer", async () => {
    const { el, sent } = await mount((path, method) => (path === "/api/tasks/t2/comments" && method === "POST" ? answer({ code: "stale", why: "the task no longer waits on that" }, 409) : undefined));
    const drawer = await typeAnswer(el, "Last week");
    const reads = sent.filter((s) => s.path === "/api/home").length;
    await sendAnswer(drawer);
    await settle();
    expect(toastTexts()).toContain("This question changed: read the new one");
    expect(sent.filter((s) => s.path === "/api/home").length).toBeGreaterThan(reads);
  });

  it("shows a follow-up question on an answered task again, with its own form", async () => {
    let asked = base;
    const { el } = await mount(undefined, () => asked);
    const drawer = await typeAnswer(el, "Last week");
    await sendAnswer(drawer);
    await settle();
    expect(el.querySelector("#need-answer-t2")?.textContent).toContain("Sent: Last week");
    // Rhea asks again on the same task: a newer wait.
    asked = { ...base, needs: { ...base.needs, rows: base.needs.rows.map((r) => (r.kind === "answer" ? { ...r, title: "Which day?", since: "2026-12-07T08:05:00Z", question: { text: "Which day?", untrusted: true } } : r)) } };
    await act(async () => void (await readAgain(QUERIES.home.key)));
    await settle();
    const row = el.querySelector("#need-answer-t2")!;
    expect(row.textContent).not.toContain("Sent: Last week");
    expect(row.textContent).toContain("Which day?");
  });

  it("shows Get started while setup is open, with Finish setup posting once", async () => {
    const gs = { phase: "open" as const, steps: [{ id: "model" as const, state: "todo" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: false, state: "ready" as const }, teammate: null, reach: { set: false, transports: [], channels: [] }, represent: true, tips: { hidden: false, dismissed: [] as string[] } };
    const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    expect([...el.querySelectorAll(".gs-title")].map((t) => t.textContent)).toEqual(["Connect a model", "See what needs your reply", "Choose where Aiden reaches you"]);
    expect(el.querySelector(".gs-count")?.textContent).toBe("Step 1 of 3");
    expect(el.querySelector("h1")?.textContent).toContain("First, give your team a model to think with.");
    // Day one: the whole roster, no team line, Today or Tips.
    expect(el.querySelector(".home-roster a[href='#/agents/t/iris']")?.textContent).toContain("App builder");
    expect(el.querySelector(".home-team-grid, [aria-label=Tips]")).toBeNull();
    expect(el.querySelector(".gs-now .gs-actions")?.innerHTML).toContain("Connect a model");
    // The step's button stays on a phone: there is no layout here, so this holds the rule that collapsed the card at 390.
    expect(readFileSync(new URL("../src/get-started.css", import.meta.url), "utf8")).not.toMatch(/\.gs-hero[^}]*overflow: hidden/);
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".gs-card button")].find((b) => b.textContent === "Finish setup")!.click());
    expect(post(sent, "/api/get-started")).toHaveLength(1);
  });

  it("after setup, says once that nothing can reach the owner, with one way to set it up", async () => {
    const gs = { phase: "done" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "done" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: true, state: "ready" as const }, teammate: null, reach: { set: false, transports: [] as string[], channels: [] }, represent: true, tips: { hidden: true, dismissed: [] as string[] } };
    const { el } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    expect(el.textContent).toContain("Aiden can't reach you away from this board, so alerts and reports are waiting.");
    expect([...el.querySelectorAll(".ui-banner a")].map((x) => x.textContent)).toEqual(["Set up"]);
    expect(el.querySelector("[aria-label='Get started']")).toBeNull();
  });

  it("offers Let Aiden answer for you only while the setting is off", async () => {
    const gs = { phase: "done" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "done" as const }, { id: "reach" as const, state: "done" as const }], model: { ready: true, state: "ready" as const }, teammate: null, reach: { set: true, transports: [] as string[], channels: [] }, represent: true, tips: { hidden: false, dismissed: [] as string[] } };
    const { el } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    const names = [...el.querySelectorAll("[aria-label=Tips] .gs-tip-text b")].map((b) => b.textContent);
    expect(names).toContain("cc an agent");
    expect(names).not.toContain("Let Aiden answer for you");
  });

  it("shows the six Tips, dismisses one at once and hides them all, each as the owner's own choice", async () => {
    const gs = { phase: "done" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "done" as const }, { id: "reach" as const, state: "done" as const }], model: { ready: true, state: "ready" as const }, teammate: { key: "rhea", name: "Rhea", look: "done" as const }, reach: { set: true, transports: ["channel-telegram"], channels: [{ connection: "channel-telegram", title: "channel-telegram" }] }, represent: false, tips: { hidden: false, dismissed: ["hire"] } };
    const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    const tips = el.querySelector("[aria-label=Tips]")!;
    expect([...tips.querySelectorAll(".gs-tip-text b")].map((b) => b.textContent)).toEqual(["Talk to Aiden", "cc an agent", "Others can reach your agents too", "Let Aiden answer for you", "Decide from your phone"]);
    // The top-bar button always opens Ask Aiden; a browser extension can claim the chord before the page does.
    const talk = [...tips.querySelectorAll(".gs-tip")].find((tip) => tip.querySelector("b")?.textContent === "Talk to Aiden")!;
    expect(talk.textContent).toContain("Ask Aiden");
    expect(talk.textContent).not.toContain("on any page");
    // Only a channel the owner chose is named, and the teammate is named in the cc tip.
    expect(tips.textContent).toContain("message them on Telegram");
    expect(tips.textContent).toContain("cc Rhea");
    // The represent tip points at its setting while it is off, and is gone once it is on.
    expect([...tips.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["Turn on"]);
    await act(async () => (tips.querySelector("[aria-label='Dismiss: cc an agent']") as HTMLButtonElement).click());
    expect(post(sent, "/api/get-started/tips").at(-1)?.body).toEqual({ dismiss: "cc" });
    await act(async () => [...tips.querySelectorAll("button")].find((b) => b.textContent === "Hide tips")!.click());
    expect(post(sent, "/api/get-started/tips").at(-1)?.body).toEqual({ hidden: true });
  });

  it("keeps a model pause on Home after setup, with where to fix it, until the cause is fixed", async () => {
    const done = (model: { ready: boolean; state: "ready" | "quota" | "auth" }) => ({ phase: "done" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "done" as const }, { id: "reach" as const, state: "done" as const }], model, teammate: null, reach: { set: true, transports: ["slack"], channels: [{ connection: "slack", title: "slack" }] }, represent: true, tips: { hidden: false, dismissed: [] as string[] } });
    const paused = await mount(undefined, () => ({ ...base, getStarted: done({ ready: true, state: "quota" }) }));
    const card = paused.el.querySelector(".gs-pause")!;
    expect(card.textContent).toContain("Paused:");
    expect(card.textContent).toContain("usage or credit limit is reached");
    expect(card.querySelector("a")?.textContent).toBe("Settings › Model and provider");
    unmount();
    // A ready model shows no pause; Get started is done and stays off Home.
    const ready = await mount(undefined, () => ({ ...base, getStarted: done({ ready: true, state: "ready" }) }));
    expect(ready.el.querySelector(".gs-pause")).toBeNull();
    // Setup is finished: its summary stays until dismissed (here, in this browser).
    expect(ready.el.querySelector(".gs-done")?.textContent).toContain("You're set up");
    await act(async () => [...ready.el.querySelectorAll<HTMLButtonElement>(".gs-done button")].find((b) => b.textContent === "Dismiss")!.click());
    expect(ready.el.querySelector(".gs-card")).toBeNull();
  });

  it("setup with a step left says which, with no tick and one button that takes the skip back", async () => {
    localStorage.removeItem("aidenhq.gs-dismissed");
    const gs = { phase: "done" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "skipped" as const }, { id: "reach" as const, state: "done" as const }], model: { ready: true, state: "ready" as const }, teammate: null, reach: { set: true, transports: [] as string[], channels: [] }, represent: true, tips: { hidden: false, dismissed: [] as string[] } };
    const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: gs }));
    expect(el.querySelector(".gs-done b")?.textContent).toBe("See which messages need your reply");
    expect(el.querySelector(".gs-done-mark")).toBeNull();
    expect(el.querySelectorAll(".gs-done-act button")).toHaveLength(1);
    await act(async () => el.querySelector<HTMLButtonElement>(".gs-done-act button")!.click());
    await settle();
    expect(post(sent, "/api/get-started/skip").at(-1)?.body).toEqual({ step: "teammate", skipped: false });
    expect(el.querySelector(".gs-done")).toBeNull();
    expect(el.querySelector(".gs-items")).not.toBeNull();
  });

  it("says who is not set up: everyone without a model, else the ones whose connections are missing", async () => {
    const team = [{ agent, job: "App builder", face: null, state: "idle" as const }, { agent: { key: "rhea", name: "Rhea" }, job: "Researcher", face: null, state: "idle" as const }];
    const gs = (ready: boolean) => ({ phase: "done" as const, steps: [{ id: "model" as const, state: ready ? ("done" as const) : ("todo" as const) }], model: { ready, state: "ready" as const }, teammate: null, reach: { set: true, transports: [] as string[], channels: [] }, represent: true, tips: { hidden: true, dismissed: [] as string[] } });
    const home = async (ready: boolean, rows: unknown[] = []) => {
      clearCache();
      const { el } = await mount((path) => (path === "/api/teammates" ? answer({ rows, first: null }) : undefined), () => ({ ...base, needs: { total: 0, asks: 0, rows: [] }, team, getStarted: gs(ready) }));
      return el;
    };
    const off = await home(false);
    expect(tiles(off).map((t) => t[3])).toEqual(["Not set up", "Not set up"]);
    expect(off.querySelector(".gs-done b")?.textContent).toBe("Connect a model to start your team");
    unmount();
    const some = await home(true, [{ ref: "r:rhea", key: "rhea", name: "Rhea", job: "Researcher", does: "", sample: "", module: "r", onTeam: true, connections: ["gmail"], face: null, staff: [] }]);
    expect(tiles(some).map((t) => [t[1], t[3]])).toEqual([["Iris", undefined], ["Rhea", "Not set up"]]);
  });

  it("clears the phone's delivered notifications and badge when Home is open, and asks about notifications until chosen", async () => {
    localStorage.removeItem("aidenhq.notify-ask");
    const closed: string[] = [];
    const nav = navigator as unknown as Record<string, unknown>;
    const had = { clear: nav.clearAppBadge, sw: nav.serviceWorker };
    nav.clearAppBadge = async () => void closed.push("badge");
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { getRegistration: async () => ({ getNotifications: async () => [{ close: () => closed.push("note") }] }) } });
    stubGlobal("PushManager", class {});
    stubGlobal("Notification", class {});
    try {
      const { el } = await mount();
      expect(closed).toEqual(["badge", "note"]);
      const banner = el.querySelector(".ui-banner")!;
      expect(banner.textContent).toContain("Get a notification on this device");
      expect(banner.querySelector("a")?.textContent).toBe("Set up");
      await act(async () => [...banner.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Not now")!.click());
      expect(el.querySelector(".ui-banner")).toBeNull();
      expect(localStorage.getItem("aidenhq.notify-ask")).toBe("no");
    } finally {
      nav.clearAppBadge = had.clear;
      if (had.sw) Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: had.sw });
      else delete nav.serviceWorker;
      localStorage.removeItem("aidenhq.notify-ask");
    }
  });

  it("with nothing connected, the one primary step starts a chat with Aiden and opens it in the chat box; with no model yet it waits", async () => {
    const steps = [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }];
    const gs = (ready: boolean) => ({ phase: "open" as const, steps, model: { ready, state: "ready" as const }, teammate: null, reach: { set: false, transports: [], channels: [] }, represent: true, tips: { hidden: false, dismissed: [] as string[] } });
    const waiting = await mount(undefined, () => ({ ...base, getStarted: gs(false) }));
    expect(waiting.el.textContent).toContain("Connect a model first");
    expect([...waiting.el.querySelectorAll<HTMLButtonElement>(".gs-body button")].find((b) => b.textContent === "Show me which messages need my reply")?.disabled).toBe(true);
    unmount();
    const chat = { id: "task-77", identifier: "WOR-77", title: "Show me which messages need my reply", status: "open", labels: [], comments: [], files: [], children: [], waiting: null, decisions: [], attempts: [], modelPaused: null, chat: { agent: { key: "chief-of-staff", name: "Aiden" }, standing: false } };
    const { el, sent } = await mount((path, method) => (path === "/api/chats" && method === "POST" ? answer({ identifier: "WOR-77", task: "task-77", comment: "c-1" }) : path === "/api/tasks/task-77" ? answer(chat) : undefined), () => ({ ...base, getStarted: gs(true) }));
    expect(el.querySelectorAll(".gs-body button.primary")).toHaveLength(1);
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".gs-body button")].find((b) => b.textContent === "Show me which messages need my reply")!.click());
    await settle();
    expect(post(sent, "/api/chats")[0]?.body).toMatchObject({ agent: "chief-of-staff", text: "Show me which messages need my reply" });
    expect(el.querySelector(".home-chat.open h2")?.textContent).toBe("Show me which messages need my reply");
  });

  it("when Aiden's chat can't start, the error shows and Open Connections becomes the one primary action", async () => {
    const gs = { phase: "open" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: true, state: "ready" as const }, teammate: null, reach: { set: false, transports: [], channels: [] }, represent: true, tips: { hidden: false, dismissed: [] as string[] } };
    const { el } = await mount((path, method) => (path === "/api/chats" && method === "POST" ? answer({ code: "not_found", why: "no such teammate" }, 404) : undefined), () => ({ ...base, getStarted: gs }));
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".gs-body button")].find((b) => b.textContent === "Show me which messages need my reply")!.click());
    await settle();
    expect(el.querySelector(".gs-error")?.textContent).toContain("no such teammate");
    expect([...el.querySelectorAll(".gs-body:not([hidden]) .primary")].map((b) => b.textContent)).toEqual(["Open Connections"]);
  });

  it("shows Today with its events and Prep ready on the ones with prep", async () => {
    const today = { timezone: "UTC", events: [{ id: "e1", start: "2026-12-07T10:00:00Z", title: "Leadership sync", all_day: false, prep: "WOR-70" }, { id: "e2", start: "2026-12-07T14:00:00Z", title: "1:1 Priya", all_day: false }] };
    (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL("http://localhost/");
    const { el } = await mount(undefined, () => ({ ...base, today }));
    const card = [...el.querySelectorAll(".ui-sc")].find((c) => c.querySelector("h2")?.textContent === "Today")!;
    expect(card.textContent).toContain("2 events");
    expect(card.textContent).toContain("Leadership sync");
    expect(card.textContent).toContain("1:1 Priya");
    const prep = [...card.querySelectorAll("a")].filter((a) => a.textContent === "Prep ready");
    expect(prep.map((a) => a.getAttribute("href"))).toEqual(["#/t/WOR-70"]);
  });

  describe("Today's calendar read", () => {
    const today = { timezone: "UTC", events: [{ id: "e1", start: "2026-12-07T10:00:00Z", title: "Leadership sync", all_day: false }] };
    const card = (el: HTMLElement) => [...el.querySelectorAll(".ui-sc")].find((c) => c.querySelector("h2")?.textContent === "Today");
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    it("says nothing of the age while the read is fresh", async () => {
      const { el } = await mount(undefined, () => ({ ...base, today, todayRead: { at: ago(60_000), error: null } }));
      expect(card(el)?.textContent).toContain("Leadership sync");
      expect(card(el)?.querySelector(".home-note")).toBeNull();
    });
    it("names the age once the read is old, and a failed read keeps the events with the reason", async () => {
      const old = await mount(undefined, () => ({ ...base, today, todayRead: { at: ago(30 * 60_000), error: null } }));
      expect(card(old.el)?.querySelector(".home-note")?.textContent).toMatch(/^Calendar read at /);
      unmount();
      clearCache();
      const failed = await mount(undefined, () => ({ ...base, today, todayRead: { at: ago(30 * 60_000), error: "Google didn't answer" } }));
      expect(card(failed.el)?.textContent).toContain("Leadership sync");
      expect(card(failed.el)?.querySelector(".home-note-warn")?.textContent).toContain("Google didn't answer");
    });
    it("shows a calendar not yet read as waiting, never as an empty day, and a real empty day as no card", async () => {
      const waiting = await mount(undefined, () => ({ ...base, todayRead: { at: null, error: null } }));
      expect(card(waiting.el)?.textContent).toContain("Reading your calendar…");
      unmount();
      clearCache();
      const empty = await mount(undefined, () => ({ ...base, todayRead: { at: ago(60_000), error: null } }));
      expect(card(empty.el)).toBeUndefined();
    });
  });

  it("paints a device's kept Home at once (count, team) with no row and no action, until the live read lands", async () => {
    const { paintedOf } = await import("../src/queries");
    const kept = paintedOf(base);
    expect(Object.keys(kept).sort()).toEqual(["asOf", "greeting", "painted", "team"]);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    // The kept entry is what the device holds before the first read.
    await load({ ...QUERIES.home, fetch: async () => kept, persist: false });
    const { el } = await mount((path) => (path === "/api/home" ? gate.then(() => answer(base)) : undefined));
    expect(el.querySelector("h1")?.textContent).toContain("Alex");
    expect(el.textContent).toContain("Showing what this device last saw");
    expect(el.querySelector(".home-list")).toBeNull();
    expect(el.querySelector(".approval-actions, .approval-decide")).toBeNull();
    release();
    await settle();
    expect(el.textContent).not.toContain("Showing what this device last saw");
    expect(el.textContent).toContain("Reply to Sam");
  });

  describe("Select", () => {
    const second = { ...decisionRow, id: "w2", decision: { id: "d2", state: "pending" as const, digest: "sha256:aaaa", expiresAt: "2026-12-09T00:00:00Z", stale: false }, tool: "delete_thread", connection: "gmail" };
    const two = (): Home => ({ ...base, needs: { total: 4, asks: 3, rows: [...base.needs.rows, { ...ask, kind: "approval", card: { ...mergeCard, action: "Approve", complete: false }, note: null, title: "Delete branch?", why: "waiting for your approval", id: "d2", since: "2026-12-07T05:00:00Z", task: null, agent, decision: second }] } });
    const whole = (path: string, method: string) => {
      const m = /^\/api\/writes\/(w\d)\?full=true$/.exec(path);
      if (!m || method !== "GET") return undefined;
      const digest = m[1] === "w1" ? "sha256:9f2c" : "sha256:aaaa";
      return answer({ id: m[1], card: { layout: "action", title: "Do it?", action: "Approve", waits: "waiting for your approval", check: "Did it go through?", fields: [], body: null, more: 0, complete: false }, sentence: "Do it", decider: { kind: "pending-owner", words: "You decide" }, path: [], review: null, ownerReason: null, asked: null, request: { connection: "x", tool: "t", account: null, args: { text: "{}", untrusted: true }, rendered: null, partial: false }, digest, outcome: null, row: m[1] === "w1" ? decisionRow : second });
    };
    const button = (el: ParentNode, label: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith(label))!;
    const pickBoth = async (el: HTMLElement) => {
      await act(async () => button(el, "Select").click());
      const boxes = [...el.querySelectorAll<HTMLInputElement>(".home-pick")];
      expect(boxes).toHaveLength(2);
      for (const b of boxes) await act(async () => b.click());
    };

    it("rejects the ticked cards, one decision each, with one reason for all of them", async () => {
      const { el, sent } = await mount(whole, two);
      await pickBoth(el);
      await act(async () => button(el, "Reject 2…").click());
      const why = el.querySelector<HTMLInputElement>(".home-batch-reject input")!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(why), "value")!.set!.call(why, "Not this week");
      await act(async () => void why.dispatchEvent(new Event("input", { bubbles: true })));
      await act(async () => button(el, "Reject 2").click());
      await settle();
      expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "reject", reason: "Not this week" });
      expect(post(sent, "/api/decisions/d2/decide")[0]?.body).toEqual({ digest: "sha256:aaaa", decision: "reject", reason: "Not this week" });
    });

    it("rejects without a reason when none is typed", async () => {
      const { el, sent } = await mount(whole, two);
      await pickBoth(el);
      await act(async () => button(el, "Reject 2…").click());
      await act(async () => button(el, "Reject 2").click());
      await settle();
      expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "reject" });
    });

    it("approves all only after every request has loaded and each one not shown whole is opened", async () => {
      let hold: ((v: unknown) => void) | undefined;
      const gate = (path: string, method: string) => (path === "/api/writes/w2?full=true" && method === "GET" ? new Promise((r) => (hold = r)).then(() => whole(path, method)) : whole(path, method));
      const { el, sent } = await mount(gate, two);
      await pickBoth(el);
      await act(async () => button(el, "Review 2").click());
      await settle();
      const dialog = document.querySelector("dialog[open]")!;
      expect(button(dialog, "Approve all").disabled).toBe(true);
      await act(async () => hold!(undefined));
      await settle();
      const details = [...dialog.querySelectorAll<HTMLDetailsElement>("details.approval-full")];
      expect(details).toHaveLength(2);
      expect(details.every((d) => !d.open)).toBe(true);
      expect(button(dialog, "Approve all").disabled).toBe(true);
      for (const d of details) await act(async () => d.querySelector("summary")!.click());
      expect(button(dialog, "Approve all").disabled).toBe(false);
      await act(async () => button(dialog, "Approve all").click());
      await settle();
      expect(post(sent, "/api/decisions/d1/decide")[0]?.body).toEqual({ digest: "sha256:9f2c", decision: "approve" });
      expect(post(sent, "/api/decisions/d2/decide")[0]?.body).toEqual({ digest: "sha256:aaaa", decision: "approve" });
    });

  });

  describe("Board API G", () => {
    const withAsk = (extra: object): (() => Home) => () => ({ ...base, needs: { ...base.needs, rows: base.needs.rows.map((r) => (r.kind === "answer" ? { ...r, ...extra } : r)) } });
    const openAsk = async (el: HTMLElement) => {
      await act(async () => el.querySelector<HTMLElement>("#need-answer-t2 .hl-title")!.click());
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
      await act(async () => buttons(drawer).find((b) => b.textContent === "Send: This week")!.click());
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
      await typeInto(drawer.querySelectorAll<HTMLInputElement>("input.q-own")[1]!, "and DMs");
      await act(async () => buttons(drawer).find((b) => b.textContent === "Send answers")!.click());
      await settle();
      expect(post(sent, "/api/tasks/t2/comments")[0]?.body).toEqual({ body: "**Which week?**\nLast week\n\n**Which channels?**\nSlack, Email, and DMs", wait: "w-t2" });
    });

    describe("View all", () => {
      const open = (n: number, since: (n: number) => string) => ({ ...todo, title: `Page task ${n}`, id: `p${n}`, since: since(n), task: task(100 + n, `Page task ${n}`) });
      const stamp = (n: number) => new Date(Date.UTC(2026, 11, 6, 0, 0, 0) - n * 60_000).toISOString();
      const total = 130;
      const page = (path: string) => {
        const u = new URL(path, "http://x");
        const offset = Number(u.searchParams.get("offset"));
        const limit = Number(u.searchParams.get("limit"));
        const rows = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => open(offset + i, stamp));
        return answer({ total, asks: 0, rows });
      };
      const route = (path: string, method: string) => (path.startsWith("/api/home/needs") && method === "GET" ? page(path) : undefined);
      const bigHome = () => ({ ...base, needs: { total, asks: 0, rows: base.needs.rows } });

      it("opens the whole list from the paged route, and Show more reads the next page", async () => {
        const { el, sent } = await mount(route, bigHome);
        expect(el.textContent).not.toContain("Newest 3 of");
        const link = buttons(el).find((b) => b.textContent?.startsWith("Show 127 more"))!;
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
        await act(async () => buttons(el).find((b) => b.textContent === "Show fewer")!.click());
        expect(el.querySelector("#need-open-p0")).toBeNull();
      });

    });

    describe("Get started", () => {
      const gs = (o: object = {}) => ({ phase: "open" as const, steps: [{ id: "model" as const, state: "done" as const }, { id: "teammate" as const, state: "todo" as const }, { id: "reach" as const, state: "todo" as const }], model: { ready: true, state: "ready" as const }, teammate: { key: "rhea", name: "Rhea", look: "none" as const }, reach: { set: false, transports: [], channels: [] }, represent: true, tips: { hidden: false, dismissed: [] as string[] }, ...o });

      it("skips the teammate step and says it is skipped, and Set it up takes the skip back", async () => {
        let state = gs();
        const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: state }));
        await act(async () => buttons(el.querySelector(".gs-card")!).find((b) => b.textContent === "Skip this step")!.click());
        await settle();
        expect(post(sent, "/api/get-started/skip")[0]?.body).toEqual({ step: "teammate", skipped: true });
        state = gs({ steps: [{ id: "model", state: "done" }, { id: "teammate", state: "skipped" }, { id: "reach", state: "todo" }] });
        await act(async () => void (await readAgain(QUERIES.home.key)));
        await settle();
        const items = [...el.querySelectorAll(".gs-item")];
        expect(items[1]!.querySelector(".gs-state")?.textContent).toBe("Skipped");
        // The next step is on screen now; the skipped one opens from the list.
        expect(el.querySelector(".gs-count")?.textContent).toBe("Step 3 of 3");
        await act(async () => items[1]!.querySelector("button")!.click());
        await act(async () => buttons(el.querySelector(".gs-card")!).find((b) => b.textContent === "Set it up")!.click());
        await settle();
        expect(post(sent, "/api/get-started/skip")[1]?.body).toEqual({ step: "teammate", skipped: false });
      });

      it("asks for the finish as the one primary action once every step is done or skipped", async () => {
        const { el, sent } = await mount(undefined, () => ({ ...base, getStarted: gs({ steps: [{ id: "model", state: "done" }, { id: "teammate", state: "skipped" }, { id: "reach", state: "done" }] }) }));
        expect(el.querySelector("h1")?.textContent).toContain("Finish setup to start your team's first runs.");
        const finish = el.querySelector<HTMLButtonElement>(".gs-card .btn.primary")!;
        expect(finish.textContent).toBe("Finish setup");
        await act(async () => finish.click());
        expect(post(sent, "/api/get-started")).toHaveLength(1);
      });

      it.each([
        ["running", "is taking a first look"],
        ["done", "has taken a first look"],
        ["failed", "first look didn't finish"],
      ] as const)("says where the teammate's first look is: %s", async (look, words) => {
        const { el } = await mount(undefined, () => ({ ...base, getStarted: gs({ teammate: { key: "rhea", name: "Rhea", look } }) }));
        expect(el.querySelector(".gs-body")?.textContent).toContain(words);
      });
    });
  });
});
