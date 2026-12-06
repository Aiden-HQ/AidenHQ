// A phone's task drawer (web/src/App.tsx, Drawer.tsx): the bottom tab bar painted over the drawer's composer and
// the header wrapped Done onto a second row. The drawer's route takes the whole screen, so no bottom bar is drawn over it.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "../src/App";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const board = {
  buckets: { triage: [], today: [], tomorrow: [], later: [], backlog: [] },
  work: [], done: [], schedules: [], assignees: [{ key: "me", kind: "me", name: "Mudit" }], labels: [], projects: [],
  asOf: "2026-11-26T00:00:00Z", timezone: "UTC", timeFormat: "24h", agentsActive: 0, spend: null,
};

const ID = "00000000-0000-4000-8000-000000000790";
const issue = {
  id: ID, identifier: "WOR-790", title: "Ship the invoices app's export", status: "open", priority: "medium", labels: [], assignee: "me", assigneeName: "You",
  filedBy: null, unread: false, createdAt: "2026-11-20T00:00:00Z", activityAt: "2026-11-25T00:00:00Z", projectId: null, parent: null,
  description: "", bucket: "today", lane: null, comments: [], files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null,
};

const run = {
  id: "j-0123456789abcdef", agent: { key: "engineer", name: "Engineer" }, task: { id: "i-790", identifier: "WOR-790", title: "Ship the invoices app's export" },
  state: "done", why: null, startedAt: "2026-11-26T00:00:00Z", endedAt: "2026-11-26T00:09:00Z", durationMs: 540000, outputs: [], writes: [], usd: 0, ledger: [],
};

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

const fetchFor = (failIssue = false) =>
  vi.fn(async (path: string) => {
    if (path === "/api/session") return answer({ mode: "lan", account: { id: "u1", email: "m@example.com", name: "Mudit", role: "admin", owner: true } });
    if (path === "/api/board") return answer(board);
    if (path.startsWith("/api/search")) return answer({ rows: [{ id: ID, identifier: "WOR-790", title: issue.title, status: "open" }], semantic: true });
    if (path === `/api/tasks/${ID}`) return failIssue ? answer({ code: "unavailable", why: "the kernel didn't answer" }, 502) : answer(issue);
    if (path === `/api/tasks/${ID}/read`) return answer({ ok: true });
    if (path === "/api/needs-you") return answer({ approvals: 0, items: [], counts: { needs_you: 0, failed: 0, unexplained_idle: 0 } });
    if (path === "/api/apps") return answer({ apps: [] });
    if (path === "/api/pages") return answer({ pages: [] });
    if (path === "/api/sessions") return answer({ enabled: false, agent: null, sessions: [] });
    if (path === "/api/views") return answer({ views: [] });
    if (path === "/api/attempts/j-0123456789abcdef") return answer(run);
    return answer({ error: `no route ${path}` }, 404);
  });

let root: Root | undefined;
const mount = async (hash: string, failIssue = false) => {
  location.hash = hash;
  stubGlobal("fetch", fetchFor(failIssue));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(App)));
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 25))));
  return el;
};

beforeEach(() => {
  // A 390×844 phone: the board is mobile below 860 wide.
  window.innerWidth = 390;
  window.innerHeight = 844;
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

describe("a phone's task drawer", () => {
  it("draws no bottom tab bar over the open task", async () => {
    const el = await mount("#/t/WOR-790");
    expect(el.querySelector(".drawer")).not.toBeNull();
    expect(el.querySelector(".bottombar")).toBeNull();
  });

  // With the bar hidden, a failed read used to leave the whole screen with no way back to the board.
  it("keeps a close control when the task fails to load, and it returns to the board", async () => {
    const el = await mount("#/t/WOR-790", true);
    expect(el.textContent).toContain("the kernel didn't answer");
    expect(el.querySelector(".bottombar")).toBeNull();
    const close = el.querySelector<HTMLButtonElement>('.drawer-head button[aria-label="Close"]');
    expect(close).not.toBeNull();
    await act(async () => close!.click());
    for (let i = 0; i < 4; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 25))));
    expect(el.querySelector(".drawer")).toBeNull();
    expect(location.hash).toBe("#/");
  });

  // The phone header rules are the task drawer's: a run's head names its task and must keep it.
  it("leaves a run's own header label alone on a narrow phone", async () => {
    const el = await mount("#/r/j-0123456789abcdef");
    expect(el.querySelector(".task-drawer")).toBeNull();
    expect(el.querySelector(".run-page")).not.toBeNull();
    expect(el.querySelector(".run-page .drawer-head .ident")?.textContent).toBe("Ship the invoices app's export");
    // happy-dom applies no stylesheet: test/phone-header-scope.test.ts holds the rules themselves to the task drawer.
  });

  it("keeps the bottom tab bar on the board itself", async () => {
    const el = await mount("#/board");
    expect(el.querySelector(".drawer")).toBeNull();
    expect(el.querySelector(".bottombar")).not.toBeNull();
  });
});
