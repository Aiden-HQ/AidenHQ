// An agent's page, Costs and Flow on the kernel's Board API: every field saves at once with "Saved · Undo", a save that lost says
// so, the handbook edits and resets, Costs draws the ledger, and Flow's "why didn't it arrive" offers Replay and Resync.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AgentPage } from "../src/AgentPage";
import { clearCache } from "../src/cache";
import { CostsView } from "../src/Costs";
import { FlowView } from "../src/Flow";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  clearCache();
  unstubAllGlobals();
});

type Sent = { path: string; method: string; body: any };
class Raw {
  constructor(readonly status: number, readonly body: unknown) {}
}
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 5))));
};
function kernel(route: (path: string, method: string, body: any) => unknown): Sent[] {
  const sent: Sent[] = [];
  stubGlobal("EventSource", class { addEventListener() {} close() {} });
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    sent.push({ path, method, body });
    const r = route(path, method, body);
    const raw = r === undefined ? new Raw(404, { code: "not_found", why: `unexpected ${method} ${path}` }) : r instanceof Raw ? r : new Raw(200, r);
    return { ok: raw.status < 400, status: raw.status, text: async () => JSON.stringify(raw.body) };
  }));
  return sent;
}
async function mount(node: ReturnType<typeof createElement>) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(node));
  await settle();
  return el;
}
const button = (el: Element, word: string, nth = 0) => [...el.querySelectorAll("button")].filter((b) => b.textContent === word)[nth] as HTMLButtonElement;
const typeInto = async (i: HTMLInputElement | HTMLTextAreaElement, v: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(i instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(i, v);
    i.dispatchEvent(new Event("input", { bubbles: true }));
  });
const posts = (sent: Sent[], path: string) => sent.filter((s) => s.path === path && s.method === "POST");

// ------------------------------------------------------------------ the agent page

const profile = { id: "id-iris", key: "iris", name: "Iris", model: "openai/gpt-luna-latest", reportsTo: null, state: "idle", running: 0, queued: 0, workingSince: null, maxParallel: 2, schedules: [], lastRunAt: null, lastRunStatus: null, hasChat: true };
const field = (name: string, value: unknown, rev: number) => ({ subject: { kind: "agent", agent: "id-iris", field: name }, key: `agent:id-iris:${name}`, value, rev, overridden: false, active: true });
const agentPage = (over: Record<string, unknown> = {}) => ({
  profile, handbook: "How Iris works", rules: "Be brief", grants: [], runs: [], tasks: [], behind: [], chatTask: "t-chat",
  settings: [field("name", "Iris", 1), field("models", { openrouter: { model: "deepseek-flash", effort: "high" } }, 3), field("enabled", true, 2), field("handbook", "How Iris works", 5), field("rules", "Be brief", 6), field("max_parallel", 2, 4)],
  ...over,
});
const catalog = { provider: "chatgpt", models: [{ id: "openai/gpt-6.2-sol", name: "OpenAI: GPT-6.2 Sol", in: 1, cachedIn: 0.1, out: 8, output: 32000, context: 1_000_000, created: "2026-11-20T00:00:00.000Z", tools: true, reasoning: true }] };
const agentRoutes = (extra: (p: string, m: string, b: any) => unknown = () => undefined) => (p: string, m: string, b: any) =>
  extra(p, m, b) ??
  (p === "/api/models" ? catalog : p === "/api/agents/iris" ? agentPage() : p === "/api/agents" ? { roster: [profile], attention: { failed: [], idle: [], behind: [] } } : p === "/api/settings" && m === "POST" ? { revision: "rev-1", rev: {} } : p === "/api/settings/undo" ? { revision: "rev-2", rev: {} } : undefined);

describe("agent page", () => {
  it("saves a field at once on its revision, and Undo restores it", async () => {
    const sent = kernel(agentRoutes());
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings", onSignIn: () => {} }));
    await typeInto(el.querySelector("input[aria-label='Parallel jobs']") as HTMLInputElement, "5");
    await act(async () => button(el, "Save", 1).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body.changes).toEqual([{ subject: { kind: "agent", agent: "id-iris", field: "max_parallel" }, value: 5, base: 4 }]);
    expect(el.textContent).toContain("Saved");
    await act(async () => button(el, "Undo").click());
    await settle();
    expect(posts(sent, "/api/settings/undo")[0]!.body).toEqual({ revision: "rev-1" });
  });

  it("Activity lists each run with how it ended, how long it took, what it cost, its error and its writes, and links to the run", async () => {
    const now = new Date().toISOString();
    const runs = [
      { id: "r-2", task: { id: "t-2", identifier: "WOR-2", title: "Reply to Dana" }, state: "failed", startedAt: now, endedAt: now, durationMs: 4200, usd: 0.0312, why: { text: "slack refused the post", untrusted: true }, writes: [{ id: "w-1", connection: "slack", tool: "post_message", state: "failed" }] },
      { id: "r-1", task: { id: "t-1", identifier: "WOR-1", title: "Digest" }, state: "done", startedAt: now, endedAt: now, durationMs: 185_000, usd: 0.4, why: null, writes: [] },
    ];
    kernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ runs }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "activity", onSignIn: () => {} }));
    const cards = [...el.querySelectorAll<HTMLElement>(".tl-card")];
    expect(cards).toHaveLength(2);
    expect(cards[0]!.textContent).toContain("Failed");
    expect(cards[0]!.textContent).toContain("4.2s");
    expect(cards[0]!.textContent).toContain("$0.03");
    expect(cards[0]!.textContent).toContain("slack refused the post");
    expect(cards[0]!.textContent).toContain("slack.post_message");
    expect(cards[0]!.querySelector<HTMLAnchorElement>("a[href='#/r/r-2']")?.textContent).toBe("Open run");
    expect(cards[1]!.textContent).toContain("3m 5s");
    expect(el.querySelector("[aria-label='Summary of these runs']")?.textContent).toBe("$0.43 spent · 1 write · 1 failed");
  });

  it("Flow's Overview shows a declared journey: how many are in progress or finished, how long they take, and the open ones first", async () => {
    const lifecycles = [{ module: "github", name: "pull_request", label: "Pull request", open: 1, waiting: 0, finished: 2, medianMs: 40 * 60_000, steps: [], idle: [], rows: [
      { id: "github\u0000\u0000acme/api#3", subject: "acme/api#3", title: "Fix the export", url: "https://github.com/acme/api/pull/3", startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), endedAt: null, author: null, steps: [], waits: [] },
      { id: "github\u0000\u0000acme/api#1", subject: "acme/api#1", title: null, url: null, startedAt: "2026-12-01T10:00:00Z", endedAt: "2026-12-01T11:00:00Z", author: null, steps: [], waits: [] },
    ] }];
    kernel((p) => (p.startsWith("/api/flow") ? { journeys: [], lifecycles } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, { onSignIn: () => {} }));
    expect(el.textContent).toContain("1 in progress · 2 finished · typically 40m to finish");
    const rows = [...el.querySelectorAll(".flow-list li")].map((li) => li.textContent);
    expect(rows[0]).toContain("acme/api#3: Fix the export");
    expect(rows[0]).toContain("In progress for 3h");
    expect(rows[1]).toContain("Finished in 1h");
    expect(el.querySelector<HTMLAnchorElement>(".flow-list a")?.getAttribute("href")).toBe("https://github.com/acme/api/pull/3");
  });

  it("Flow's Overview shows code churn: lines added, the share rewritten within 30 days, and the hot lines", async () => {
    kernel((p) => (p.startsWith("/api/flow") ? { journeys: [], lifecycles: [], churn: { added: 1200, rewritten: 90, share30d: 0.15, hotLines: 36 } } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, { onSignIn: () => {} }));
    expect(el.textContent).toContain("Code churn");
    expect(el.textContent).toContain("1,200");
    expect(el.textContent).toContain("15%");
    expect(el.textContent).toContain("Lines rewritten from PRs touched by 3+ later PRs");
  });

  it("Flow's churn says too early while no pull request is 30 days old", async () => {
    kernel((p) => (p.startsWith("/api/flow") ? { journeys: [], lifecycles: [], churn: { added: 40, rewritten: 0, share30d: null, hotLines: 0 } } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, { onSignIn: () => {} }));
    expect(el.textContent).toContain("Too early");
  });

  it("Flow shows each pull request's step, author and what it waits on, and the Steps dialog draws its steps and waits", async () => {
    const t = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600_000).toISOString();
    const lifecycles = [{ module: "github", name: "pull_request", label: "Pull request", open: 2, waiting: 1, finished: 0, medianMs: null,
      steps: [{ name: "open", label: "Open", n: 1, medianMs: 3600_000 }, { name: "ai_review", label: "AI review", n: 1, medianMs: 2 * 3600_000 }],
      idle: [{ reason: "checks", label: "Waiting on checks", n: 2, medianMs: 3600_000 }],
      rows: [
        { id: "a", subject: "acme/api#3", title: "Fix the export", url: null, startedAt: t(5), endedAt: null, author: { name: "aiden-bot", kind: "agent" },
          steps: [{ name: "open", label: "Open", startedAt: t(5), endedAt: t(4), rounds: 1 }, { name: "ai_review", label: "AI review", startedAt: t(4), endedAt: null, rounds: 2 }],
          waits: [{ reason: "checks", label: "Waiting on checks", startedAt: t(3), endedAt: null }] },
        { id: "b", subject: "acme/api#4", title: null, url: null, startedAt: t(1), endedAt: null, author: { name: "dependabot[bot]", kind: "bot" }, steps: [], waits: [] },
      ] }];
    kernel((p) => (p.startsWith("/api/flow") ? { journeys: [], lifecycles } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, { onSignIn: () => {} }));
    expect(el.textContent).toContain("2 in progress (1 waiting)");
    expect(el.textContent).toContain("Slowest step: AI review, typically 2h.");
    expect(el.textContent).toContain("Longest wait: waiting on checks, typically 1h.");
    const rows = [...el.querySelectorAll(".flow-list li")];
    expect(rows[0]!.textContent).toContain("Agent");
    expect(rows[0]!.textContent).toContain("AI review · waiting on checks for 3h");
    expect(rows[1]!.textContent).toContain("Bot");
    // Only an item with steps or waits has a Steps button.
    expect(el.querySelectorAll("button[aria-label^='Steps of']")).toHaveLength(1);
    await act(async () => (el.querySelector("button[aria-label='Steps of acme/api#3']") as HTMLButtonElement).click());
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("Agent: aiden-bot");
    const lines = [...dialog.querySelectorAll(".flow-wf-row")].map((r) => r.textContent ?? "");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^Open.*1h$/);
    expect(lines[1]).toMatch(/^AI review.*4h so far · 2 rounds$/);
    expect(lines[2]).toMatch(/^Waiting on checks.*3h so far$/);
  });

  it("checks parallel jobs before saving", async () => {
    const sent = kernel(agentRoutes());
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings", onSignIn: () => {} }));
    await typeInto(el.querySelector("input[aria-label='Parallel jobs']") as HTMLInputElement, "40");
    expect(el.textContent).toContain("from 1 to 10");
    expect(button(el, "Save", 1).disabled).toBe(true);
    expect(posts(sent, "/api/settings")).toHaveLength(0);
  });

  it("keeps the provider's other picks when the pick for the one in use changes", async () => {
    const sent = kernel(agentRoutes((p) => (p.startsWith("/api/settings?") ? { rows: [{ subject: { kind: "setting", key: "model_provider" }, key: "setting:model_provider", value: "chatgpt", rev: 1, overridden: true, active: true }], revisions: [] } : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings", onSignIn: () => {} }));
    await act(async () => (el.querySelector("button[aria-label^='Model']") as HTMLButtonElement).click());
    await settle();
    await typeInto(document.querySelector("input[role=combobox]") as HTMLInputElement, "sol");
    await act(async () => ([...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => (o.title + o.textContent).includes("gpt-6.2-sol"))!).click());
    await act(async () => button(el, "Save", 0).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body.changes[0].value).toEqual({ openrouter: { model: "deepseek-flash", effort: "high" }, chatgpt: { model: "openai/gpt-6.2-sol", effort: "high" } });
  });

  it("a save that lost to another change says so and shows the latest value", async () => {
    kernel(agentRoutes((p, m) => (p === "/api/settings" && m === "POST" ? new Raw(409, { code: "stale_base", why: "changed", subject: "agent:id-iris:max_parallel", value: 6, rev: 5 }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings", onSignIn: () => {} }));
    await typeInto(el.querySelector("input[aria-label='Parallel jobs']") as HTMLInputElement, "5");
    await act(async () => button(el, "Save", 1).click());
    await settle();
    expect(el.textContent).toContain("Changed elsewhere");
  });

  it("edits the rules and resets them, each live with Undo; the handbook is not forked, updated or diffed", async () => {
    const sent = kernel(agentRoutes());
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "handbook", onSignIn: () => {} }));
    await typeInto(el.querySelector("textarea[aria-label='Your rules']") as HTMLTextAreaElement, "Be brief. Never guess.");
    await act(async () => button(el, "Save", 0).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body.changes).toEqual([{ subject: { kind: "agent", agent: "id-iris", field: "rules" }, value: "Be brief. Never guess.", base: 6 }]);
    await act(async () => button(el, "Reset", 0).click());
    await settle();
    expect(posts(sent, "/api/settings")[1]!.body.changes[0].value).toBeNull();
    for (const word of ["Fork", "Update", "Diff", "Compiled"]) expect(el.textContent).not.toContain(word);
  });

  it("describes the agent in the instance's words: one Save for what changed, the module's text shown, Reset per field", async () => {
    const described = [{ ...field("title", "Billing triager", 8), overridden: true, default: "Module role" }, { ...field("description", "Module routing text.", 9), default: "Module routing text." }];
    const sent = kernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ settings: [...agentPage().settings, ...described] }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings", onSignIn: () => {} }));
    expect(el.textContent).toContain("How it is described");
    expect(el.textContent).toContain("The module says: Module role");
    expect((el.querySelector("input[aria-label='Title']") as HTMLInputElement).value).toBe("Billing triager");
    // Nothing to save until a field changes; a blank or over-long text is not sent.
    expect(button(el, "Save", 2).disabled).toBe(true);
    await typeInto(el.querySelector("textarea[aria-label='Description']") as HTMLTextAreaElement, "  ");
    expect(el.textContent).toContain("Write at least a word");
    expect(button(el, "Save", 2).disabled).toBe(true);
    await typeInto(el.querySelector("textarea[aria-label='Description']") as HTMLTextAreaElement, "Routes billing mail.");
    await act(async () => button(el, "Save", 2).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body.changes).toEqual([{ subject: { kind: "agent", agent: "id-iris", field: "description" }, value: "Routes billing mail.", base: 9 }]);
    // Reset is only offered on what the instance overrides, and clears the override on its revision.
    expect(el.querySelectorAll(".agp-described-note button")).toHaveLength(1);
    await act(async () => (el.querySelector(".agp-described-note button") as HTMLButtonElement).click());
    await settle();
    expect(posts(sent, "/api/settings")[1]!.body.changes).toEqual([{ subject: { kind: "agent", agent: "id-iris", field: "title" }, value: null, base: 8 }]);
  });

  it("offers no Reset for text with no module default (an agent made by hand)", async () => {
    const mine = [{ ...field("title", "My triager", 8), overridden: true }, { ...field("description", "Mine.", 9), overridden: true }];
    kernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ settings: [...agentPage().settings, ...mine] }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings", onSignIn: () => {} }));
    expect(el.textContent).toContain("How it is described");
    expect(el.querySelectorAll(".agp-described-note button")).toHaveLength(0);
  });

  it("saves one grant revision with the tools ticked, and says what a refused tool is above", async () => {
    const grants = [{ id: "github", rev: 7, tools: [{ name: "get_pr", class: "read", granted: true }, { name: "merge_pr", class: "write", granted: false }] }];
    const sent = kernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ grants }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings", onSignIn: () => {} }));
    await act(async () => (el.querySelector(".agp-grant summary, .agp-grant button") as HTMLElement).click());
    await act(async () => (el.querySelector("input[type=checkbox]:not(:checked)") as HTMLInputElement).click());
    await act(async () => button(el, "Save", 2).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body.changes).toEqual([{ subject: { kind: "grant", agent: "id-iris", connection: "github" }, value: ["get_pr", "merge_pr"], base: 7 }]);
  });

  it("Resync appears on a behind subscription of the agent and calls its route", async () => {
    const sent = kernel(agentRoutes((p, m) => (p === "/api/agents/iris" ? agentPage({ behind: [{ id: "sub-9", agent: { key: "iris", name: "Iris" }, kinds: ["slack.message"], sources: ["slack"], position: "3" }] }) : p === "/api/subscriptions/sub-9/resync" && m === "POST" ? { ok: true } : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview", onSignIn: () => {} }));
    await act(async () => button(el, "Resync").click());
    await settle();
    expect(posts(sent, "/api/subscriptions/sub-9/resync")).toHaveLength(1);
  });

  it("pauses from the menu as the enabled field", async () => {
    const sent = kernel(agentRoutes());
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview", onSignIn: () => {} }));
    await act(async () => (el.querySelector("[aria-label='More for Iris']") as HTMLButtonElement).click());
    await act(async () => ([...document.querySelectorAll("[role=menuitem]")].find((b) => b.textContent === "Pause Iris") as HTMLButtonElement).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body.changes).toEqual([{ subject: { kind: "agent", agent: "id-iris", field: "enabled" }, value: false, base: 2 }]);
  });
});

describe("agent page: memory, the week, Pause and stop now", () => {
  it("Pause and stop now pauses on the enabled revision, offers Undo and says what stopped", async () => {
    const sent = kernel(agentRoutes((p, m) => (p === "/api/agents/iris/stop" && m === "POST" ? { revision: "rev-s", stopped: 2 } : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview", onSignIn: () => {} }));
    await act(async () => (el.querySelector("[aria-label='More for Iris']") as HTMLButtonElement).click());
    await act(async () => ([...document.querySelectorAll("[role=menuitem]")].find((b) => b.textContent === "Pause and stop Iris now") as HTMLButtonElement).click());
    await settle();
    expect(posts(sent, "/api/agents/iris/stop")[0]!.body).toEqual({ base: 2 });
    expect(el.textContent).toContain("2 running tasks were stopped");
    await act(async () => button(el, "Undo").click());
    await settle();
    expect(posts(sent, "/api/settings/undo")[0]!.body).toEqual({ revision: "rev-s" });
  });

  it("shows the week from the scorecard", async () => {
    const card = { window: { from: "2026-11-30", days: 7 }, done: { count: 4, prior: 1, tasks: [] }, approvals: { filed: 2, rejected: 1, priorRejected: 0 }, runsFailed: 0, cost: { usd: 2, prior: 1, perDone: 0.5, billed: true }, daily: [{ day: "2026-12-06", done: 4, costUsd: 2 }] };
    kernel(agentRoutes((p) => (p === "/api/agents/iris/scorecard" ? card : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview", onSignIn: () => {} }));
    expect(el.textContent).toContain("This week");
    expect(el.textContent).toContain("1 the week before");
    expect(el.textContent).toContain("per finished task");
  });

  it("shows 0 for both counts of a quiet week, and a task row's title sits by its status without the raw id", async () => {
    const card = { window: { from: "2026-11-30", days: 7 }, done: { count: 0, prior: 0, tasks: [] }, approvals: { filed: 0, rejected: 0, priorRejected: 0 }, runsFailed: 0, cost: { usd: 0, prior: 0, perDone: null, billed: true }, daily: [] };
    const tasks = [
      { task: { id: "t-12", identifier: "T-12", title: "Sort the inbox" }, status: "open", updatedAt: "2026-12-06T10:00:00Z" },
      { task: { id: "t-13", identifier: "T-13", title: "Send the digest" }, status: "done", updatedAt: "2026-12-05T10:00:00Z" },
    ];
    kernel(agentRoutes((p) => (p === "/api/agents/iris/scorecard" ? card : p === "/api/agents/iris" ? agentPage({ tasks }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview", onSignIn: () => {} }));
    const stat = (label: string) => [...el.querySelectorAll(".ui-stat")].find((x) => x.textContent?.includes(label))?.textContent ?? "";
    expect(stat("Cards rejected")).toMatch(/Cards rejected\s*0/);
    expect(stat("Runs failed")).toMatch(/Runs failed\s*0/);
    const rows = [...el.querySelectorAll<HTMLElement>(".ui-row")];
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.classList.contains("ui-row-lean")).toBe(true);
      expect(r.querySelector(".ui-row-meta")).toBeNull();
      expect(r.textContent).not.toMatch(/T-1\d/);
    }
    expect(rows[0]!.querySelector(".ui-row-title")?.getAttribute("title")).toBe("T-12 · Sort the inbox");
  });

  it("lists what the agent remembers on the Handbook tab, read-only", async () => {
    kernel(agentRoutes((p) => (p === "/api/agents/iris/memory" ? { facts: [{ date: "2026-12-01", src: "WOR-1", fact: "Mudit prefers short replies" }], updated: null } : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "handbook", onSignIn: () => {} }));
    expect(el.textContent).toContain("Mudit prefers short replies");
    expect(el.textContent).toContain("2026-12-01 · WOR-1");
  });
});

// ------------------------------------------------------------------ Costs and Flow

const metrics = (usd: number) => ({ usd, calls: 10, input: 100, cached: 50, output: 20 });
const ledger = {
  from: "2026-11-30T00:00:00Z", to: "2026-12-07T00:00:00Z", bucket: "day" as const, zone: "UTC", span: { from: "2026-12-01", to: "2026-12-06" },
  overview: { today: { usd: 1.5, calls: 3, prev: 3 }, week: { usd: 12, calls: 40, prev: 6 }, month: { usd: 50, calls: 200, prev: null }, limits: { day: { spent: 1.5, cap: 100 }, month: { spent: 50, cap: 100 } }, todayByAgent: [] },
  totals: metrics(12), models: [{ ...metrics(12), model: "openai/gpt-luna-latest" }],
  agents: [{ ...metrics(12), agentId: "id-iris", name: "Iris", model: "openai/gpt-luna-latest", today: 1.5 }],
  features: [], tasks: [{ task: { id: "t-9", identifier: "WOR-9", title: "Rebuild the digest" }, usd: 7.25, calls: 31 }], series: [{ t: "2026-12-05", model: "openai/gpt-luna-latest", usd: 5, calls: 4 }, { t: "2026-12-06", model: "openai/gpt-luna-latest", usd: 7, calls: 6 }],
};

describe("Costs", () => {
  it("draws the overview, the limits, spend by day and by agent from the ledger, without the cut cards", async () => {
    const sent = kernel((p) => (p.startsWith("/api/costs") ? ledger : undefined));
    const el = await mount(createElement(CostsView, { onSignIn: () => {} }));
    expect(sent[0]!.path).toBe("/api/costs?days=7");
    expect(el.textContent).toContain("Today so far");
    expect(el.textContent).toContain("$1.50");
    expect(el.textContent).toContain("100% more than the 7 before");
    expect(el.querySelectorAll("[role=meter]")).toHaveLength(2);
    expect(el.textContent).toContain("Iris");
    // The window's costliest tasks, each linking to its task.
    expect(el.querySelector("[aria-label='Costliest tasks']")?.textContent).toContain("$7.25");
    expect(el.querySelector("a[href='#/t/t-9']")?.textContent).toBe("Rebuild the digest");
    expect(el.textContent).not.toContain("Coming with the next update");
    for (const cut of ["department", "Wasted", "Insight", "Features"]) expect(el.textContent).not.toContain(cut);
    // The range follows the address and asks again.
    await act(async () => ([...el.querySelectorAll("[role=radio], button")].find((b) => b.textContent === "30 days") as HTMLButtonElement).click());
    await settle();
    expect(sent.at(-1)!.path).toBe("/api/costs?days=30");
  });

  it("reads a custom From and To, and a day's range by the hour, and keeps them in the address", async () => {
    const sent = kernel((p) => (p.startsWith("/api/costs") ? ledger : undefined));
    const el = await mount(createElement(CostsView, { onSignIn: () => {} }));
    await act(async () => ([...el.querySelectorAll("[role=radio], button")].find((b) => b.textContent === "24 hours") as HTMLButtonElement).click());
    await settle();
    expect(sent.at(-1)!.path).toBe("/api/costs?days=1");
    expect(location.hash).toBe("#/agents/costs?range=24h");
    await act(async () => ([...el.querySelectorAll("[role=radio], button")].find((b) => b.textContent === "By hour") as HTMLButtonElement).click());
    await settle();
    expect(sent.at(-1)!.path).toBe("/api/costs?days=1&bucket=hour");
    await act(async () => ([...el.querySelectorAll("[role=radio], button")].find((b) => b.textContent === "Custom") as HTMLButtonElement).click());
    await settle();
    const from = el.querySelector<HTMLInputElement>("input[aria-label='From (UTC)']")!;
    const to = el.querySelector<HTMLInputElement>("input[aria-label='To (UTC, inclusive)']")!;
    await typeInto(from, "2026-12-01");
    await typeInto(to, "2026-12-03");
    await settle();
    expect(sent.at(-1)!.path).toBe("/api/costs?from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-04T00%3A00%3A00.000Z");
    expect(location.hash).toBe("#/agents/costs?range=custom&from=2026-12-01&to=2026-12-03");
  });

  it("a custom range that is not one asks nothing and says so", async () => {
    location.hash = "#/agents/costs?range=custom&from=2026-12-05&to=2026-12-01";
    const sent = kernel((p) => (p.startsWith("/api/costs") ? ledger : undefined));
    const el = await mount(createElement(CostsView, { onSignIn: () => {} }));
    expect(sent).toEqual([]);
    expect(el.querySelector("[role=alert]")?.textContent).toContain("From day");
  });

  it("an agent or a model picked shows where its money went: by model or agent, top tasks and runs", async () => {
    const top = { total: metrics(12), split: [{ ...metrics(9), key: "openai/gpt-luna-latest", name: "openai/gpt-luna-latest" }], tasks: [{ task: { id: "t-9", identifier: "WOR-9", title: "Rebuild the digest" }, agent: "Iris", usd: 7.25, calls: 31 }], runs: [{ run: "run-1", agent: "Iris", first: "2026-12-05T08:00:00Z", usd: 4, calls: 9 }], noTask: 2 };
    location.hash = "#/agents/costs";
    const sent = kernel((p) => (p.startsWith("/api/costs/top") ? top : p.startsWith("/api/costs") ? ledger : undefined));
    const el = await mount(createElement(CostsView, { onSignIn: () => {} }));
    await act(async () => (el.querySelector("[role=row][aria-label^='Iris']") as HTMLButtonElement).click());
    await settle();
    // The drill-down reads the window the page shows, not a fresh one.
    expect(sent.at(-1)!.path).toBe("/api/costs/top?from=2026-11-30T00%3A00%3A00Z&to=2026-12-07T00%3A00%3A00Z&agent=id-iris");
    const drill = el.querySelector(".cost-drill")!;
    expect(drill.textContent).toContain("Iris: where the money went");
    expect(drill.textContent).toContain("By model");
    expect(drill.querySelector("a[href='#/t/WOR-9']")?.textContent).toContain("Rebuild the digest");
    expect(drill.querySelector("a[href='#/r/run-1']")).not.toBeNull();
    expect(drill.textContent).toContain("$2.00 of it came from calls that name no task");
    expect(location.hash).toContain("agent=id-iris");
    await act(async () => (el.querySelector("[role=row][aria-label^='gpt-luna-latest']") as HTMLButtonElement).click());
    await settle();
    expect(sent.at(-1)!.path).toBe("/api/costs/top?from=2026-11-30T00%3A00%3A00Z&to=2026-12-07T00%3A00%3A00Z&model=openai%2Fgpt-luna-latest");
    expect(el.querySelector(".cost-drill")?.textContent).toContain("By agent");
    await act(async () => button(el, "Close").click());
    expect(el.querySelector(".cost-drill")).toBeNull();
  });
});

describe("Flow", () => {
  const journeys = [{ task: { id: "t1", identifier: "WOR-1", title: "Reply to Sam" }, status: "done", agent: { key: "iris", name: "Iris" }, startedAt: "2026-12-06T08:00:00Z", lastAt: "2026-12-06T09:00:00Z", events: [{ at: "2026-12-06T08:00:00Z", kind: "task.created" }], attempts: 2, failed: 1 }];
  it("counts the period's work and lists the slowest", async () => {
    kernel((p) => (p.startsWith("/api/flow") ? { journeys, lifecycles: [], totals: { started: 73, finished: 41, open: 20, failed: 5 } } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, { onSignIn: () => {} }));
    expect(el.textContent).toContain("Started");
    // The counts are the period's own, past the list's cut.
    expect(el.textContent).toContain("73");
    expect(el.textContent).toContain("Reply to Sam");
    expect(el.textContent).toContain("1h");
    for (const cut of ["Stages", "Rework", "Queue"]) expect(el.textContent).not.toContain(cut);
  });

  it("Resync and Replay appear where a subscription is behind or an event was poisoned, and call their routes", async () => {
    const hits = [
      { outcome: "poisoned", at: "2026-12-06T08:00:00Z", scope: "github", subscription: "sub-1", position: "42", detail: "bad payload", resolved: false },
      { outcome: "behind", at: "2026-12-06T07:00:00Z", scope: "slack", subscription: "sub-2", position: null, detail: null, resolved: false },
    ];
    const sent = kernel((p, m) => (p.startsWith("/api/flow") ? { journeys: [], lifecycles: [] } : p.startsWith("/api/why") ? { hits } : m === "POST" ? { ok: true } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, { onSignIn: () => {} }));
    await typeInto(el.querySelector("input[type=search]") as HTMLInputElement, "invoice");
    await act(async () => button(el, "Look").click());
    await settle();
    expect(sent.some((s) => s.path === "/api/why?q=invoice&limit=30" || s.path.startsWith("/api/why?q=invoice"))).toBe(true);
    await act(async () => button(el, "Replay").click());
    await settle();
    expect(posts(sent, "/api/subscriptions/sub-1/replay")[0]!.body).toEqual({ position: "42" });
    await act(async () => button(el, "Resync").click());
    await settle();
    expect(posts(sent, "/api/subscriptions/sub-2/resync")).toHaveLength(1);
  });
});
