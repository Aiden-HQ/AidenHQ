// An agent's page, Costs and Flow on the kernel's Board API: every field saves at once with "Saved · Undo", a save that lost says
// so, the handbook edits and resets, Costs draws the ledger, and Flow's "why didn't it arrive" offers Replay and Resync.
import { describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { AgentPage } from "../src/AgentPage";
import { clearCache } from "../src/cache";
import { CostsView } from "../src/Costs";
import { setTimeFormat } from "../src/time-format";
import { refetchMounted } from "../src/events";
import { FlowView } from "../src/Flow";
import { button, fakeEvents, mountNode, type Sent, settle, stubKernel, typeInto } from "./render";

async function mount(node: ReturnType<typeof createElement>) {
  fakeEvents();
  const el = await mountNode(node);
  await settle();
  return el;
}
const posts = (sent: Sent[], path: string) => sent.filter((s) => s.path === path && s.method === "POST");

// ------------------------------------------------------------------ the agent page

const profile = { id: "id-iris", key: "iris", name: "Iris", model: "openai/gpt-luna-latest", reportsTo: null, state: "idle", running: 0, queued: 0, workingSince: null, maxParallel: 2, schedules: [], lastRunAt: null, lastRunStatus: null, hasChat: true, module: null, own: true, title: "", description: "", now: [], lastTask: null };
const field = (name: string, value: unknown, rev: number) => ({ subject: { kind: "agent", agent: "id-iris", field: name }, key: `agent:id-iris:${name}`, value, rev, overridden: false, active: true });
const agentPage = (over: Record<string, unknown> = {}) => ({
  profile, handbook: "How Iris works", rules: "Be brief", grants: [], runs: [], tasks: [], needs: { total: 0, rows: [] }, behind: [], chatTask: "t-chat",
  settings: [field("name", "Iris", 1), field("models", { openrouter: { model: "deepseek-flash", effort: "high" } }, 3), field("enabled", true, 2), field("handbook", "How Iris works", 5), field("rules", "Be brief", 6), field("max_parallel", 2, 4)],
  ...over,
});
const catalog = { provider: "chatgpt", models: [{ id: "openai/gpt-6.2-sol", name: "OpenAI: GPT-6.2 Sol", in: 1, cachedIn: 0.1, out: 8, output: 32000, context: 1_000_000, created: "2026-11-20T00:00:00.000Z", tools: true, reasoning: true }] };
const agentRoutes = (extra: (p: string, m: string, b: any) => unknown = () => undefined) => (p: string, m: string, b: any) =>
  extra(p, m, b) ??
  (p === "/api/models" ? catalog : p === "/api/agents/iris" ? agentPage() : p === "/api/agents" ? { roster: [profile], attention: { failed: [], idle: [], behind: [] } } : p === "/api/settings" && m === "POST" ? { revision: "rev-1", rev: {} } : p === "/api/settings/undo" ? { revision: "rev-2", rev: {} } : undefined);

describe("agent page", () => {
  it("lists a board need its task list does not carry, and links a card to its own page", async () => {
    const now = new Date().toISOString();
    const decision = { id: "w-1", decision: { id: "d-1", state: "pending", digest: "sha", expiresAt: now, stale: false }, task: null, agent: null, connection: "slack", tool: "post_message", state: "awaiting_decision", decidedBy: null, via: null, reason: null, outcome: null, createdAt: now };
    const needs = { total: 1, rows: [{ kind: "approval", title: "Post message?", why: "waiting for your approval", id: "d-1", since: now, task: { id: "t-chat", identifier: "WOR-7", title: "Chat with Iris" }, agent: { key: "iris", name: "Iris" }, decision }] };
    stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ needs }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview" }));
    expect(el.textContent).toContain("Needs you");
    expect(el.textContent).toContain("Post message?");
    // #/approvals/ reads the card's write, not its decision id.
    expect(el.querySelector<HTMLAnchorElement>("a[href='#/approvals/w-1']")).not.toBeNull();
    // The chat task is not also listed as a task of its own.
    expect(el.querySelector("a[href='#/t/t-chat']")).toBeNull();
  });

  it("shows no Needs you section when the board attributes nothing to the agent", async () => {
    stubKernel(agentRoutes());
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview" }));
    expect(el.textContent).not.toContain("Needs you");
    expect(el.querySelector("a[href^='#/approvals/']")).toBeNull();
  });

  it("shows a task waiting on the owner as Needs you, the word Home uses, and not as an approval", async () => {
    const now = new Date().toISOString();
    const tasks = [{ task: { id: "t-wait", identifier: "WOR-8", title: "Reply from Sam" }, status: "waiting_owner", updatedAt: now }];
    stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ tasks }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview" }));
    expect(el.querySelector("a[href='#/t/t-wait']")?.closest("li, [role=listitem], .ui-row, a")?.parentElement?.textContent).toContain("Needs you");
    expect(el.querySelector<HTMLAnchorElement>("a[href='#/t/t-wait']")?.textContent).toContain("Reply from Sam");
  });

  it("saves a field at once on its revision, and Undo restores it", async () => {
    const sent = stubKernel(agentRoutes());
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings" }));
    await typeInto(el.querySelector("input[aria-label='Parallel jobs']") as HTMLInputElement, "5");
    await act(async () => button(el, "Save", 1).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ subject: { kind: "agent", agent: "id-iris", field: "max_parallel" }, value: 5, base: 4 }] });
    expect(el.textContent).toContain("Saved");
    await act(async () => button(el, "Undo").click());
    await settle();
    expect(posts(sent, "/api/settings/undo")[0]!.body).toEqual({ revision: "rev-1" });
  });

  const services = {
    rev: 3,
    saved: { other: { x: { on: false } }, iris: { scheduling: { uses: { "cal.gone": "off" } } } },
    rows: [
      { offer: "scheduling", title: "Scheduling", what: "Find a time with the owner.", ceiling: "anyone", on: true, to: "anyone", caps: [{ tool: "cal.slots", label: "Open slots in the owner's calendar.", ceiling: "anyone", cell: "anyone" }, { tool: "cal.book", label: "A booking confirmation.", ceiling: "team", cell: "team" }] },
      { offer: "notes", title: "Notes", what: "Share notes.", ceiling: "team", on: false, to: "team", caps: [] },
    ],
  };
  it("shows the Services card and saves only what was narrowed, on the setting's revision", async () => {
    const sent = stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ services }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview" }));
    expect(el.textContent).toContain("Services");
    expect(el.textContent).toContain("Open slots in the owner's calendar.");
    // A service whose module allows Team at most offers no Anyone.
    const notes = el.querySelector("[aria-label='Notes: who may use it']") as HTMLElement;
    expect([...notes.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Off", "Team"]);
    expect(button(el, "Save services").disabled).toBe(true);
    await act(async () => button(el.querySelector("[aria-label='Scheduling: who may use it']") as HTMLElement, "Team").click());
    await act(async () => button(el.querySelector("[aria-label='Notes: who may use it']") as HTMLElement, "Team").click());
    await act(async () => button(el, "Save services").click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ subject: { kind: "setting", key: "agent_offers" }, value: { other: { x: { on: false } }, iris: { scheduling: { to: "team", uses: { "cal.gone": "off" } } } }, base: 3 }] });
  });

  it("shows no Services card for an agent that offers nothing", async () => {
    stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ services: null }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview" }));
    expect(el.textContent).not.toContain("Save services");
  });

  it("Activity lists each run with how it ended, how long it took, what it cost, its error and its writes, and links to the run", async () => {
    const now = new Date().toISOString();
    const runs = [
      { id: "r-2", task: { id: "t-2", identifier: "WOR-2", title: "Reply to Dana" }, state: "failed", startedAt: now, endedAt: now, durationMs: 4200, usd: 0.0312, why: { text: "slack refused the post", untrusted: true }, writes: [{ id: "w-1", connection: "slack", tool: "post_message", state: "failed" }] },
      { id: "r-1", task: { id: "t-1", identifier: "WOR-1", title: "Digest" }, state: "done", startedAt: now, endedAt: now, durationMs: 185_000, usd: 0.4, why: null, writes: [] },
    ];
    stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ runs }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "activity" }));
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
    stubKernel((p) => (p.startsWith("/api/flow") ? { journeys: [], lifecycles } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, {}));
    expect(el.textContent).toContain("1 in progress · 2 finished · typically 40m to finish");
    const rows = [...el.querySelectorAll(".flow-list li")].map((li) => li.textContent);
    expect(rows[0]).toContain("acme/api#3: Fix the export");
    expect(rows[0]).toContain("In progress for 3h");
    expect(rows[1]).toContain("Finished in 1h");
    expect(el.querySelector<HTMLAnchorElement>(".flow-list a")?.getAttribute("href")).toBe("https://github.com/acme/api/pull/3");
  });

  it("Flow's Overview shows code churn: lines added, the share rewritten within 30 days, and the hot lines", async () => {
    stubKernel((p) => (p.startsWith("/api/flow") ? { journeys: [], lifecycles: [], churn: { added: 1200, rewritten: 90, share30d: 0.15, hotLines: 36 } } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, {}));
    expect(el.textContent).toContain("Code churn");
    expect(el.textContent).toContain("1,200");
    expect(el.textContent).toContain("15%");
    expect(el.textContent).toContain("Lines rewritten from PRs touched by 3+ later PRs");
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
    stubKernel((p) => (p.startsWith("/api/flow") ? { journeys: [], lifecycles } : undefined));
    location.hash = "#/agents/flow";
    const el = await mount(createElement(FlowView, {}));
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

  it("edits the rules and resets them, each live with Undo; the handbook is not forked, updated or diffed", async () => {
    const sent = stubKernel(agentRoutes());
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "handbook" }));
    await typeInto(el.querySelector("textarea[aria-label='Your rules']") as HTMLTextAreaElement, "Be brief. Never guess.");
    await act(async () => button(el, "Save", 0).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ subject: { kind: "agent", agent: "id-iris", field: "rules" }, value: "Be brief. Never guess.", base: 6 }] });
    await act(async () => button(el, "Reset", 0).click());
    await settle();
    expect(posts(sent, "/api/settings")[1]!.body).toMatchObject({ changes: [{ value: null }] });
    for (const word of ["Fork", "Update", "Diff", "Compiled"]) expect(el.textContent).not.toContain(word);
  });

  it("keeps an unsaved rules edit and its revision when the page changes elsewhere, and Keep mine saves it on the new revision", async () => {
    const state = { rules: "Be brief", rev: 6 };
    const sent = stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ rules: state.rules, settings: [...agentPage().settings.filter((r) => r.subject.field !== "rules"), field("rules", state.rules, state.rev)] }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "handbook" }));
    const box = () => el.querySelector("textarea[aria-label='Your rules']") as HTMLTextAreaElement;
    await typeInto(box(), "Be brief. Never guess.");
    // Another tab changes the rules: a live settings event reads the page again.
    state.rules = "Be brief. Ask first.";
    state.rev = 7;
    await act(async () => refetchMounted());
    await settle();
    expect(box().value).toBe("Be brief. Never guess.");
    expect(el.textContent).toContain("Changed elsewhere");
    expect(posts(sent, "/api/settings")).toHaveLength(0);
    await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Keep mine")!.click());
    await act(async () => button(el, "Save", 0).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ value: "Be brief. Never guess.", base: 7 }] });
  });

  it("shows the rules text read with the revision it saves on, not the page's separately read text", async () => {
    // The page text was read before another tab saved: the settings row holds the newer text and revision together.
    const sent = stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ rules: "Be brief", settings: [...agentPage().settings.filter((r) => r.subject.field !== "rules"), field("rules", "Be brief. Ask first.", 7)] }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "handbook" }));
    const box = el.querySelector("textarea[aria-label='Your rules']") as HTMLTextAreaElement;
    expect(box.value).toBe("Be brief. Ask first.");
    await typeInto(box, "Be brief. Ask first. Never guess.");
    await act(async () => button(el, "Save", 0).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ value: "Be brief. Ask first. Never guess.", base: 7 }] });
  });

  it("keeps an unsaved title when the page changes elsewhere, and refreshes the untouched description", async () => {
    const state = { title: "Billing triager", description: "Module routing text.", rev: 8 };
    const described = () => [{ ...field("title", state.title, state.rev), overridden: true, default: "Module role" }, { ...field("description", state.description, state.rev + 1), default: "Module routing text." }];
    stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ settings: [...agentPage().settings, ...described()] }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings" }));
    await typeInto(el.querySelector("input[aria-label='Title']") as HTMLInputElement, "Billing lead");
    state.title = "Invoice triager";
    state.description = "Routes invoices.";
    state.rev = 9;
    await act(async () => refetchMounted());
    await settle();
    expect((el.querySelector("input[aria-label='Title']") as HTMLInputElement).value).toBe("Billing lead");
    expect((el.querySelector("textarea[aria-label='Description']") as HTMLTextAreaElement).value).toBe("Routes invoices.");
    expect(el.textContent).toContain("Changed elsewhere");
  });

  it("describes the agent in the instance's words: one Save for what changed, the module's text shown, Reset per field", async () => {
    const described = [{ ...field("title", "Billing triager", 8), overridden: true, default: "Module role" }, { ...field("description", "Module routing text.", 9), default: "Module routing text." }];
    const sent = stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ settings: [...agentPage().settings, ...described] }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings" }));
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
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ subject: { kind: "agent", agent: "id-iris", field: "description" }, value: "Routes billing mail.", base: 9 }] });
    // Reset is only offered on what the instance overrides, and clears the override on its revision.
    expect(el.querySelectorAll(".agp-described-note button")).toHaveLength(1);
    await act(async () => (el.querySelector(".agp-described-note button") as HTMLButtonElement).click());
    await settle();
    expect(posts(sent, "/api/settings")[1]!.body).toMatchObject({ changes: [{ subject: { kind: "agent", agent: "id-iris", field: "title" }, value: null, base: 8 }] });
  });

  it("saves one grant revision with the tools ticked, and says what a refused tool is above", async () => {
    const grants = [{ id: "github", rev: 7, defaults: ["get_pr"], tools: [{ name: "get_pr", class: "read", granted: true }, { name: "merge_pr", class: "write", granted: false }] }];
    const sent = stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ grants }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings" }));
    await act(async () => (el.querySelector(".agp-grant summary, .agp-grant button") as HTMLElement).click());
    expect([...el.querySelectorAll(".agp-grant-bulk button")].map((b) => b.textContent)).toEqual(["Read all", "Write all", "Read and Write all", "Deselect all"]);
    await act(async () => (el.querySelector("input[type=checkbox]:not(:checked)") as HTMLInputElement).click());
    await act(async () => button(el, "Save", 2).click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ subject: { kind: "grant", agent: "id-iris", connection: "github" }, value: ["get_pr", "merge_pr"], base: 7 }] });
  });

  it("marks the tools its module granted and Reset to default saves a null on the grant's revision", async () => {
    const grants = [{ id: "github", rev: 7, defaults: ["get_pr", "merge_pr"], tools: [{ name: "get_pr", class: "read", granted: true }, { name: "merge_pr", class: "write", granted: false }] }];
    const sent = stubKernel(agentRoutes((p) => (p === "/api/agents/iris" ? agentPage({ grants }) : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings" }));
    await act(async () => (el.querySelector(".agp-grant summary, .agp-grant button") as HTMLElement).click());
    expect(el.querySelectorAll(".agp-tools .ui-tag, .agp-tools [class*=tag]").length).toBeGreaterThan(0);
    expect(el.textContent).toContain("module default");
    await act(async () => button(el, "Reset to default").click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ subject: { kind: "grant", agent: "id-iris", connection: "github" }, value: null, base: 7 }] });
  });

  it("selects a connection's tools in bulk, saves only on Save, and discards back to what is held", async () => {
    const tools = [
      { name: "get_pr", class: "read" },
      { name: "post_review", class: "write" },
      { name: "delete_branch", class: "destructive" },
    ];
    let held = ["get_pr", "post_review"];
    const grants = () => [{ id: "github", rev: 7, defaults: null, tools: tools.map((t) => ({ ...t, granted: held.includes(t.name) })) }];
    const sent = stubKernel(agentRoutes((p, m, b) => {
      if (p === "/api/agents/iris") return agentPage({ grants: grants() });
      if (p === "/api/settings" && m === "POST") {
        held = b.changes[0].value;
        return { revision: "rev-1", rev: {} };
      }
      return undefined;
    }));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "settings" }));
    await act(async () => (el.querySelector(".agp-grant summary, .agp-grant button") as HTMLElement).click());
    const ticked = () => [...el.querySelectorAll<HTMLInputElement>(".agp-tools input[type=checkbox]")].filter((i) => i.checked).map((i) => i.closest("label")!.textContent!.trim());
    const bulk = (label: string) => act(async () => button(el, label).click());
    const save = async () => {
      await act(async () => el.querySelector<HTMLButtonElement>(".agp-grant-actions .btn.primary")!.click());
      await settle();
    };

    expect([...el.querySelectorAll(".agp-grant-bulk button")].map((b) => b.textContent)).toEqual([
      "Read all",
      "Write all (includes destructive)",
      "Read and Write all (includes destructive)",
      "Deselect all",
    ]);
    expect(ticked()).toEqual(["get_pr", "post_review"]);
    await bulk("Read all");
    expect(ticked()).toEqual(["get_pr"]);
    expect(posts(sent, "/api/settings")).toHaveLength(0);
    await save();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ subject: { kind: "grant", agent: "id-iris", connection: "github" }, value: ["get_pr"], base: 7 }] });

    await bulk("Write all (includes destructive)");
    expect(ticked()).toEqual(["post_review", "delete_branch"]);
    expect(posts(sent, "/api/settings")).toHaveLength(1);
    await save();
    expect(posts(sent, "/api/settings")[1]!.body).toMatchObject({ changes: [{ value: ["delete_branch", "post_review"] }] });

    await bulk("Read and Write all (includes destructive)");
    expect(ticked()).toEqual(["get_pr", "post_review", "delete_branch"]);
    expect(posts(sent, "/api/settings")).toHaveLength(2);
    await save();
    expect(posts(sent, "/api/settings")[2]!.body).toMatchObject({ changes: [{ value: ["delete_branch", "get_pr", "post_review"] }] });

    await bulk("Deselect all");
    expect(ticked()).toEqual([]);
    expect(posts(sent, "/api/settings")).toHaveLength(3);
    await act(async () => button(el, "Discard").click());
    expect(ticked()).toEqual(["get_pr", "post_review", "delete_branch"]);
    expect(posts(sent, "/api/settings")).toHaveLength(3);
    await bulk("Deselect all");
    expect(ticked()).toEqual([]);
    await save();
    expect(posts(sent, "/api/settings")[3]!.body).toMatchObject({ changes: [{ value: [] }] });
  });

});

describe("agent page: memory, the week, Pause and stop now", () => {
  it("Pause and stop now pauses on the enabled revision, offers Undo and says what stopped", async () => {
    const sent = stubKernel(agentRoutes((p, m) => (p === "/api/agents/iris/stop" && m === "POST" ? { revision: "rev-s", stopped: 2 } : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview" }));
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
    stubKernel(agentRoutes((p) => (p === "/api/agents/iris/scorecard" ? card : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "overview" }));
    expect(el.textContent).toContain("This week");
    expect(el.textContent).toContain("1 the week before");
    expect(el.textContent).toContain("per finished task");
  });

  it("lists what the agent remembers on the Handbook tab, read-only", async () => {
    stubKernel(agentRoutes((p) => (p === "/api/agents/iris/memory" ? { facts: [{ date: "2026-12-01", src: "WOR-1", fact: "Mudit prefers short replies" }], updated: null } : undefined)));
    const el = await mount(createElement(AgentPage, { agentKey: "iris", tab: "handbook" }));
    expect(el.textContent).toContain("Mudit prefers short replies");
    expect(el.textContent).toContain("2026-12-01 · WOR-1");
  });
});

// ------------------------------------------------------------------ Costs and Flow

const metrics = (usd: number) => ({ usd, calls: 10, input: 100, cached: 50, output: 20 });
const ledger = {
  from: "2026-11-30T00:00:00Z", to: "2026-12-07T00:00:00Z", bucket: "day" as const, zone: "UTC", span: { from: "2026-12-01", to: "2026-12-06" },
  overview: { today: { usd: 1.5, calls: 3, prev: 3 }, week: { usd: 12, calls: 40, prev: 6 }, month: { usd: 50, calls: 200, prev: null }, limits: { day: { spent: 1.5, billed: 1.5, cap: 100 }, month: { spent: 50, cap: 100 } }, todayByAgent: [] },
  totals: metrics(12), models: [{ ...metrics(12), model: "openai/gpt-luna-latest" }],
  agents: [{ ...metrics(12), agentId: "id-iris", name: "Iris", model: "openai/gpt-luna-latest", today: 1.5 }],
  features: [{ feature: "agents", usd: 9, calls: 40, input: 1000, cached: 500, output: 200 }], tasks: [{ task: { id: "t-9", identifier: "WOR-9", title: "Rebuild the digest" }, usd: 7.25, calls: 31 }], series: [{ t: "2026-12-05", model: "openai/gpt-luna-latest", usd: 5, calls: 4 }, { t: "2026-12-06", model: "openai/gpt-luna-latest", usd: 7, calls: 6 }],
};

describe("Costs", () => {
  it("draws the overview, the limits, spend by day and by agent from the ledger, without the cut cards", async () => {
    const sent = stubKernel((p) => (p.startsWith("/api/costs") ? ledger : undefined));
    const el = await mount(createElement(CostsView, {}));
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
    for (const cut of ["department", "Wasted", "Insight"]) expect(el.textContent).not.toContain(cut);
    // The Features card: which part of the system spent it.
    expect(el.querySelector("[aria-label='Spend by feature']")?.textContent).toContain("Agents");
    // The range follows the address and asks again.
    await act(async () => ([...el.querySelectorAll("[role=radio], button")].find((b) => b.textContent === "30 days") as HTMLButtonElement).click());
    await settle();
    expect(sent.at(-1)!.path).toBe("/api/costs?days=30");
  });

  it("Costs times follow the owner's 24-hour setting", async () => {
    const top = { total: metrics(12), split: [], tasks: [], runs: [{ run: "run-1", agent: "Iris", first: "2026-12-05T20:00:00Z", usd: 4, calls: 9 }], noTask: 0 };
    location.hash = "#/agents/costs";
    stubKernel((p) => (p.startsWith("/api/costs/top") ? top : p.startsWith("/api/costs") ? ledger : undefined));
    setTimeFormat("24h");
    try {
      const el = await mount(createElement(CostsView, {}));
      await act(async () => (el.querySelector("[role=row][aria-label^='Iris']") as HTMLButtonElement).click());
      await settle();
      expect(el.querySelector("a[href='#/r/run-1']")?.textContent).toMatch(/\d{2}:\d{2}$/);
      expect(el.querySelector("a[href='#/r/run-1']")?.textContent).not.toMatch(/AM|PM/);
    } finally {
      setTimeFormat("12h");
    }
  });

  it("an agent or a model picked shows where its money went: by model or agent, top tasks and runs", async () => {
    const top = { total: metrics(12), split: [{ ...metrics(9), key: "openai/gpt-luna-latest", name: "openai/gpt-luna-latest" }], tasks: [{ task: { id: "t-9", identifier: "WOR-9", title: "Rebuild the digest" }, agent: "Iris", usd: 7.25, calls: 31 }], runs: [{ run: "run-1", agent: "Iris", first: "2026-12-05T08:00:00Z", usd: 4, calls: 9 }], noTask: 2 };
    location.hash = "#/agents/costs";
    const sent = stubKernel((p) => (p.startsWith("/api/costs/top") ? top : p.startsWith("/api/costs") ? ledger : undefined));
    const el = await mount(createElement(CostsView, {}));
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
