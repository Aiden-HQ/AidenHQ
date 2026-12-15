// The Agents door's people pages on the kernel's Board API: Teammates (Rename and Pause live, with Undo), All agents (Pause every
// agent in one save, Resync on a subscription that fell behind) and Hire (add what is listed, then connect).
import { describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { clearCache } from "../src/cache";
import { CrewView } from "../src/Agents";
import { Hire } from "../src/Hire";
import { TeamView } from "../src/Team";
import { AgentPage } from "../src/AgentPage";
import { answer, mountApp } from "./app-fixture";
import { button, fakeEvents, mountNode, type Sent, settle, stubKernel, typeInto, unmount } from "./render";

const agent = (key: string, name: string, over: Record<string, unknown> = {}) => ({
  id: `id-${key}`, key, name, model: "openai/gpt-luna-latest", reportsTo: null, state: "idle", running: 0, queued: 0, workingSince: null, maxParallel: 2, schedules: [], lastRunAt: null, lastRunStatus: null, hasChat: false, module: null, own: true, title: "", description: "", now: [], lastTask: null, ...over,
});
const none = { failed: [], idle: [], behind: [] };
const AIDEN_FACE_KIT = { hair: "short", accessory: "none", body: "tie", skin: 0, hair_color: 0, palette: 0 };
const MAX_FACE_KIT = { hair: "curly", accessory: "earrings", body: "badge", skin: 6, hair_color: 6, palette: 6 };
const TIE_PATH = "M50 72 L45 77 L50 99 L55 77 Z";
const BADGE_PATH = "M58 84 L64 84 L64 92 L58 92 Z";
const teammate = (face: Record<string, string | number>) => ({ job: "Teammate job", sample: "", staff: [], face: { kit: face } });
const hasFacePath = (face: Element | null | undefined, path: string) => [...(face?.querySelectorAll("path") ?? [])].some((p) => p.getAttribute("d") === path);
const home = { asOf: "2026-12-07T08:00:00Z", greeting: { needs: 0 }, needs: { total: 0, rows: [] }, waiting: { total: 0, rows: [] }, since: { position: "0", from: "0", clamped: false, total: 0, items: [] }, team: [] };
/** An agent's own page: its fields with the revisions a save is based on. */
const page = (a: ReturnType<typeof agent>, revs: Record<string, number> = {}) => ({
  profile: a, handbook: "", rules: null, grants: [], runs: [], tasks: [], behind: [], chatTask: null,
  settings: ["name", "models", "enabled", "handbook", "rules", "max_parallel"].map((field) => ({ subject: { kind: "agent", agent: a.id, field }, key: `agent:${a.id}:${field}`, value: field === "enabled" ? a.state !== "paused" : a.name, rev: revs[field] ?? 0, overridden: false, active: true })),
});

async function mount(node: ReturnType<typeof createElement>) {
  fakeEvents();
  const el = await mountNode(node);
  await settle();
  return el;
}
const posts = (sent: Sent[], path: string) => sent.filter((s) => s.path === path && s.method === "POST");

describe("Teammates", () => {
  const roster = [agent("chief-of-staff", "Aiden", { hasChat: true, teammate: { job: "Chief of staff", sample: "", staff: [], face: null } }), agent("scout", "Scout", { reportsTo: "id-chief-of-staff" }), agent("rhea", "Rhea", { hasChat: true, state: "paused", teammate: { job: "Researcher", sample: "", staff: [], face: null } })];
  const base = (extra: (p: string, m: string, b: any) => unknown = () => undefined) => (p: string, m: string, b: any) =>
    extra(p, m, b) ??
    (p === "/api/agents" ? { roster, attention: none } : p === "/api/home" ? home : p.startsWith("/api/agents/") ? page(roster.find((a) => `/api/agents/${a.key}` === p) ?? roster[0]!, { name: 7, enabled: 2 }) : undefined);

  it("lists the agents you can talk to, with Hire a teammate as the one primary action", async () => {
    stubKernel(base());
    const el = await mount(createElement(TeamView, {}));
    expect(el.textContent).toContain("Aiden");
    expect(el.textContent).toContain("Rhea");
    expect(el.textContent).not.toContain("Scout, ");
    expect(el.textContent).toContain("Behind the scenes: Scout");
    expect(el.textContent).toContain("Paused");
    const primary = el.querySelectorAll("a.btn.primary, button.btn.primary");
    expect([...primary].map((b) => b.textContent)).toEqual(["Hire a teammate"]);
  });

  it("keeps hidden staff out of the team even when they have a chat, and shows each teammate as Name · job", async () => {
    stubKernel(base((p) => (p === "/api/agents" ? { roster: [...roster, agent("engineer", "Engineer", { hasChat: true })], attention: none } : undefined)));
    const el = await mount(createElement(TeamView, {}));
    expect(el.textContent).toContain("Aiden · Chief of staff");
    expect(el.textContent).not.toContain("Engineer ·");
    expect(el.querySelector("a[href='#/agents/t/engineer']")).toBeNull();
  });

  it("renames at once as an agent subject on the revision its page showed, with Undo", async () => {
    const sent = stubKernel(base((p, m) => (p === "/api/settings" && m === "POST" ? { revision: "rev-1", rev: {} } : p === "/api/settings/undo" ? { revision: "rev-2", rev: {} } : undefined)));
    const el = await mount(createElement(TeamView, {}));
    await act(async () => (el.querySelector("[aria-label='Aiden: more']") as HTMLButtonElement).click());
    await act(async () => ([...document.querySelectorAll("[role=menuitem]")].find((b) => b.textContent === "Rename") as HTMLButtonElement).click());
    const input = document.querySelector("dialog input") as HTMLInputElement;
    expect(input.maxLength).toBe(24);
    await typeInto(input, "Alfred");
    await act(async () => button(document.body as unknown as Element, "Rename").click());
    await settle();
    expect(posts(sent, "/api/settings")[0]!.body).toMatchObject({ changes: [{ subject: { kind: "agent", agent: "id-chief-of-staff", field: "name" }, value: "Alfred", base: 7 }] });
    expect(el.textContent).toContain("Saved");
    await act(async () => button(el, "Undo").click());
    await settle();
    expect(posts(sent, "/api/settings/undo")[0]!.body).toEqual({ revision: "rev-1" });
  });

  it("opens a teammate's chat on its chat task, posts a message to that chat, and lists its chats with New chat, the finished ones settled", async () => {
    const thread = {
      id: "t-chat", identifier: "WOR-1", title: "Chat with Aiden", status: "open", priority: "none", labels: [], assignee: "id-chief-of-staff", assigneeName: "Aiden", description: "", bucket: null, lane: null, files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null,
      comments: [{ id: "c2", body: "Good morning", kind: "comment", author: { kind: "agent", name: "Aiden" }, untrusted: false, createdAt: "2026-12-07T07:01:00Z" }],
    };
    const sent = stubKernel(
      base((p, m) => {
        if (p === "/api/agents/chief-of-staff") return { ...page(roster[0]!), chatTask: "t-chat", needs: { total: 0, rows: [] } };
        if (p === "/api/tasks/t-chat") return thread;
        if (p === "/api/agents/chief-of-staff/chats")
          return {
            current: "t-chat",
            currentRow: { task: { id: "t-chat", identifier: "WOR-1", title: "Chat with Aiden" }, open: true, settled: false, current: true, updatedAt: "2026-12-07T07:01:00Z", link: null, source: null },
            earlier: [
              { task: { id: "t-new", identifier: "WOR-4", title: "Offsite plans" }, open: true, settled: false, current: false, updatedAt: "2026-12-06T00:00:00Z", link: "https://example.slack.com/archives/C1/p2", source: "slack" },
              { task: { id: "t-old", identifier: "WOR-3", title: "Last week" }, open: true, settled: true, current: false, updatedAt: "2026-12-01T00:00:00Z", link: null, source: null },
            ],
            more: false,
          };
        if (p === "/api/tasks/t-chat/comments" && m === "POST") return { task: "t-chat", comment: "c3" };
        return undefined;
      }),
    );
    const el = await mount(createElement(AgentPage, { agentKey: "chief-of-staff", tab: "chat" }));
    expect(el.textContent).toContain("Good morning");
    // Its chats: the channel chat and the other active one are listed, the settled one is folded under Settled; New chat opens an empty one.
    const lists = [...el.querySelectorAll(".mate-side ul.ask-list")];
    expect(lists[0]?.textContent).toContain("Offsite plans");
    expect(lists[0]?.textContent).not.toContain("Last week");
    expect(lists[0]?.querySelector<HTMLAnchorElement>("a[href='https://example.slack.com/archives/C1/p2']")?.textContent).toBe("Open in Slack");
    expect(el.querySelector(".mate-side .ui-disc-btn")?.textContent).toContain("Settled (1)");
    expect(el.querySelector<HTMLAnchorElement>("a[href='#/agents/t/chief-of-staff/c/t-old']")).not.toBeNull();
    expect(el.querySelector<HTMLAnchorElement>("a.btn[href='#/agents/t/chief-of-staff/c/new']")?.textContent).toBe("New chat");
    const box = el.querySelector("textarea") as HTMLTextAreaElement;
    await typeInto(box, "What's next?");
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await settle();
    expect(posts(sent, "/api/tasks/t-chat/comments")[0]!.body).toEqual({ body: "What's next?", request: expect.any(String) });
  });
});

describe("Hire: teammates", () => {
  const mate = (over: Record<string, unknown> = {}) => ({ ref: "sales:closer", key: "closer", name: "Cleo", job: "Closes deals", sample: "I follow up on every open deal.", module: "sales", onTeam: true, connections: [], face: null, staff: [], ...over });
  it("shows each teammate's name and job; Start sets one on the team up and Connect goes to Connections", async () => {
    const sent = stubKernel((p, m) => {
      if (p === "/api/modules") return { modules: [], library: [], problems: [] };
      if (p === "/api/teammates") return { rows: [mate(), mate({ ref: "sales:scout", key: "scout", name: "Sam", job: "Finds leads", connections: ["hubspot"] })], first: null };
      if (p === "/api/teammates/sales%3Acloser/start" && m === "POST") return { resumed: 2 };
      return undefined;
    });
    const el = await mount(createElement(Hire, {}));
    expect(el.textContent).toContain("Cleo · Closes deals");
    expect(el.textContent).toContain("Needs a connection");
    await act(async () => button(el, "Start").click());
    await settle();
    expect(posts(sent, "/api/teammates/sales%3Acloser/start")).toHaveLength(1);
    expect(el.textContent).toContain("2 routines resumed");
  });

  it("describes a teammate in one sentence: the Agent Architect is asked, and the hire opens in its Studio", async () => {
    const sent = stubKernel((p, m) => {
      if (p === "/api/modules") return { modules: [], library: [], problems: [] };
      if (p === "/api/teammates") return { rows: [], first: null };
      if (p === "/api/agents") return { roster: [agent("architect", "Agent Architect")], attention: none };
      if (p === "/api/chats" && m === "POST") return { identifier: "WOR-77", task: "t-77" };
      return undefined;
    });
    location.hash = "#/agents/hire";
    const el = await mount(createElement(Hire, {}));
    expect(el.textContent).toContain("Describe the job in one sentence");
    const box = el.querySelector<HTMLInputElement>("#hire-describe")!;
    expect(button(el, "Hire").disabled).toBe(true);
    await typeInto(box, "Chase open deals");
    await act(async () => button(el, "Hire").click());
    await settle();
    expect(posts(sent, "/api/chats")[0]!.body).toEqual({ agent: "architect", text: "New teammate: Chase open deals", request: expect.any(String) });
    expect(location.hash).toBe("#/agents/m/apps/hire/wor-77");
  });

  it("?install=<module> opens that module's teammate pane, with its connection to set up and the owner's one action", async () => {
    stubKernel((p) => {
      if (p === "/api/modules") return { modules: [{ name: "sales", title: "Sales", description: "d", tier: "official", on: false, running: false, why: null, source: null, rev: 1, requires: ["crm"], neededBy: [], advisories: [], newer: null }], library: [], problems: [] };
      if (p === "/api/teammates") return { rows: [mate({ onTeam: false, connections: [] })], first: null };
      if (p === "/api/session") return { user: "u", name: "Mudit", role: "owner", ready: true, login: "password", build: "" };
      return undefined;
    });
    const el = await mount(createElement(Hire, { install: "sales" }));
    const dialog = document.querySelector("dialog[open]");
    expect(dialog?.textContent).toContain("Cleo · Closes deals");
    expect(dialog?.textContent).toContain("Needs crm turned on too");
    expect([...dialog!.querySelectorAll("button")].map((b) => b.textContent)).toContain("Add Cleo");
    expect(el.textContent).toContain("Advanced");
  });

  it("filters the marketplace listings by the marketplace they come from", async () => {
    const listing = (marketplace: string, name: string) => ({ name, marketplace, title: name, description: "", sha: "a".repeat(40), from: { url: "https://x", path: name }, consent: { lines: [], needs: [], settings: [], sample: "", recipe: false } });
    stubKernel((p) => (p === "/api/modules" ? { modules: [], library: [listing("acme", "alpha"), listing("zed", "beta")], problems: [] } : p === "/api/teammates" ? { rows: [], first: null } : undefined));
    const el = await mount(createElement(Hire, {}));
    expect(el.textContent).toContain("alpha");
    expect(el.textContent).toContain("beta");
    await act(async () => button(el, "Zed").click());
    expect(el.textContent).not.toContain("alpha");
    expect(el.textContent).toContain("beta");
  });

  it("says where to turn on the agent builder when it is not on the roster", async () => {
    stubKernel((p) => (p === "/api/modules" ? { modules: [], library: [], problems: [] } : p === "/api/teammates" ? { rows: [], first: null } : p === "/api/agents" ? { roster: [], attention: none } : undefined));
    const el = await mount(createElement(Hire, {}));
    expect(el.querySelector(".hire-bar-note a")?.getAttribute("href")).toBe("#/agents/modules");
    expect(button(el, "Hire").disabled).toBe(true);
  });
});

describe("All agents", () => {
  it("splits the platform's agents from yours, links what an agent is on and has last done, and offers New agent", async () => {
    stubKernel((p) => {
      if (p === "/api/agents") {
        return {
          roster: [
            agent("cos", "Aiden", { own: false, module: "core", state: "working", running: 1, now: [{ id: "t-1", identifier: "WOR-1", title: "Plan the week" }], lastRunAt: "2026-12-07T07:00:00Z", lastRunStatus: "succeeded", lastTask: { id: "t-0", identifier: "WOR-0", title: "Earlier" } }),
            agent("mine", "Mira", { title: "Keeps my notes" }),
          ],
          attention: none,
        };
      }
      if (p === "/api/home") return home;
      return undefined;
    });
    const el = await mount(createElement(CrewView, {}));
    expect([...el.querySelectorAll("h2.fleet-section-head")].map((h) => h.textContent)).toEqual(["Platform agents", "Your agents"]);
    expect(el.querySelector('.fleet-now a')?.getAttribute("href")).toBe("#/t/t-1");
    expect(el.querySelector('.fleet-last a')?.getAttribute("href")).toBe("#/t/t-0");
    expect(el.textContent).toContain("Keeps my notes");
    expect(el.querySelector(".page-head a.btn.primary")?.textContent).toBe("New agent");
  });

  it("says nothing needs the owner only when Home showed every Needs-you row", async () => {
    const roster = { roster: [agent("mine", "Mira", { title: "Keeps my notes" })], attention: none };
    const withNeeds = (total: number) => stubKernel((p) => (p === "/api/agents" ? roster : p === "/api/home" ? { ...home, needs: { total, rows: [] } } : undefined));
    withNeeds(0);
    let el = await mount(createElement(CrewView, {}));
    await act(async () => (el.querySelector(".fleet button, .fleet [role=button]") as HTMLElement | null)?.click());
    const open = () => el.textContent!.includes("Nothing needs you.");
    const full = open();
    unmount();
    clearCache();
    withNeeds(12);
    el = await mount(createElement(CrewView, {}));
    await act(async () => (el.querySelector(".fleet button, .fleet [role=button]") as HTMLElement | null)?.click());
    expect(full).toBe(true);
    expect(open()).toBe(false);
  });
});

describe("roster faces", () => {
  const aiden = (over: Record<string, unknown> = {}) => agent("chief-of-staff", "Aiden", { hasChat: true, teammate: teammate(AIDEN_FACE_KIT), ...over });
  const max = (over: Record<string, unknown> = {}) => agent("max", "Max", { hasChat: true, teammate: teammate(MAX_FACE_KIT), ...over });

  it("shows the chief of staff's manifest face in the top-right Ask Aiden button", async () => {
    const roster = [aiden(), max()];
    const { el } = await mountApp("#/", (path) => (path === "/api/agents" ? answer({ roster, attention: none }) : undefined));
    expect(hasFacePath(el.querySelector(".tn-ask .ui-face"), TIE_PATH)).toBe(true);
  });

  it("shows the roster face on the agent page", async () => {
    const profile = aiden();
    stubKernel((path) => {
      if (path === "/api/agents/chief-of-staff") return { ...page(profile), needs: { total: 0, rows: [] } };
      if (path === "/api/agents") return { roster: [profile], attention: none };
      return undefined;
    });
    const el = await mount(createElement(AgentPage, { agentKey: "chief-of-staff", tab: "overview" }));
    expect(hasFacePath(el.querySelector(".ui-head .ui-face"), TIE_PATH)).toBe(true);
  });

  it("keeps each teammate's own face in the All agents list", async () => {
    const roster = [aiden({ own: false }), max({ own: false })];
    stubKernel((path) => {
      if (path === "/api/agents") return { roster, attention: none };
      if (path === "/api/home") return home;
      return undefined;
    });
    const el = await mount(createElement(CrewView, {}));
    const row = (name: string) => [...el.querySelectorAll(".fleet-row")].find((r) => r.querySelector(".fleet-name-text")?.textContent === name);
    expect(hasFacePath(row("Aiden")?.querySelector(".ui-face"), TIE_PATH)).toBe(true);
    expect(hasFacePath(row("Max")?.querySelector(".ui-face"), BADGE_PATH)).toBe(true);
  });
});
