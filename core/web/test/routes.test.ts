// Every address this port moved lands on its new door once (App.tsx MOVED), the addresses agents link never move, closing
// an overlay goes back to the page under it, and the Agents door's sidebar lists the set-up features after its own.
import { describe, expect, it } from "bun:test";
import { act } from "react";
import { MOVED, movedTo, parseRoute, type Route } from "../src/pages";
import { sidebarOf } from "../src/Shell";
import { answer, home, key, mountApp, settle } from "./app-fixture";

// [old address, where it lands, the page it opens]
const CASES: [string, string, Route["kind"]][] = [
  ["fleet/library?entry=pr-digest", "agents/add?entry=pr-digest", "add"],
  ["agents/library", "agents/add", "add"],
  ["agents/library?entry=pr-digest", "agents/add?entry=pr-digest", "add"],
  ["agents/hire", "agents/add", "add"],
  ["agents/hire?setup=a:b", "agents/add?setup=a:b", "add"],
  ["agents/modules", "agents/add?view=installed", "add"],
  ["agents/all", "agents", "teammates"],
  ["settings/connections", "connections", "connections"],
  ["settings/connections/add?name=Linear", "connections/add?name=Linear", "connections"],
  ["setup/google?return=scheduled", "connections/setup/google?return=scheduled", "setup"],
  ["c/WOR-7", "t/WOR-7", "task"],
];

describe("routes", () => {
  it("every moved address still linked lands on its new door; a retired one is not rewritten", () => {
    // Every row of the table is exercised.
    for (const row of MOVED) expect(CASES.some(([from]) => row.from.test(from.split("?")[0]!))).toBe(true);
    for (const [from, to, kind] of CASES) {
      expect(movedTo(from)).toBe(to);
      location.hash = `#/${from}`;
      expect(parseRoute().kind).toBe(kind);
      expect(location.hash).toBe(`#/${to}`);
    }
    for (const old of ["team/agents", "reviews", "board", "c/?text=hello", "apps/roadmap-keeper"]) expect(movedTo(old)).toBeNull();
  });

  it("opens Planning and All by their own addresses", () => {
    location.hash = "#/tasks?view=planning";
    expect(parseRoute()).toEqual({ kind: "tasks", view: "planning" });
    location.hash = "#/tasks?view=all";
    expect(parseRoute()).toEqual({ kind: "tasks", view: "all" });
  });
});

// What each address parses to, spelled out: the page table (pages.tsx) must read every address as the hand-written parser did.
const SAMPLE = "a1b2c3d4e5f6a7b8";
const UUID = "0b9f2c1e-1111-4222-8333-444455556666";
const PARSED: [string, Route][] = [
  ["", { kind: "home" }],
  ["nothing/here", { kind: "home" }],
  [`approvals/k-${SAMPLE}`, { kind: "home", card: `k-${SAMPLE}` }],
  [`approvals/${UUID}`, { kind: "home", card: UUID }],
  ["approvals/nope", { kind: "home" }],
  ["tasks", { kind: "tasks" }],
  ["tasks?view=mine", { kind: "tasks", view: "mine" }],
  ["tasks?view=delegated", { kind: "tasks", view: "delegated" }],
  ["tasks?view=bogus", { kind: "tasks" }],
  ["tasks?show=waiting", { kind: "tasks", show: "waiting" }],
  ["tasks?view=all&show=waiting", { kind: "tasks", view: "all", show: "waiting" }],
  ["tasks/scheduled", { kind: "scheduled" }],
  ["agents", { kind: "teammates" }],
  ["agents/t/open-loops", { kind: "teammate", key: "open-loops" }],
  ["agents/t/open-loops/c/WOR-12", { kind: "teammate", key: "open-loops", chat: "WOR-12" }],
  ["agents/t/open-loops?text=hi%20there", { kind: "teammate", key: "open-loops", text: "hi there" }],
  ["agents/all/fleet-steward", { kind: "agent", key: "fleet-steward", tab: "overview" }],
  ["agents/all/fleet-steward/handbook", { kind: "agent", key: "fleet-steward", tab: "handbook" }],
  ["agents/all/fleet-steward/nope", { kind: "home" }],
  ["agents/add", { kind: "add" }],
  ["agents/add?view=installed", { kind: "add", view: "installed" }],
  ["agents/add?view=installed&show=features", { kind: "add", view: "installed", show: "features" }],
  ["agents/add?setup=a:b", { kind: "add", setup: "a:b" }],
  ["agents/add?setup=a@m:b", { kind: "add", setup: "a@m:b" }],
  ["agents/add?setup=BAD", { kind: "add" }],
  ["agents/add?entry=pr-digest", { kind: "add", entry: "pr-digest" }],
  ["agents/add?entry=BAD!", { kind: "add" }],
  ["agents/add?install=pr-digest", { kind: "add", entry: "pr-digest" }],
  // A link already sent carries its parameters to the new address.
  ["agents/hire?install=pr-digest", { kind: "add", entry: "pr-digest" }],
  ["agents/hire?setup=a:b&install=pr-digest", { kind: "add", setup: "a:b", entry: "pr-digest" }],
  ["agents/modules/maintainer", { kind: "module", name: "maintainer", tab: "overview" }],
  ["agents/modules/maintainer/settings", { kind: "module", name: "maintainer", tab: "settings" }],
  ["agents/modules/maintainer@official/changes", { kind: "module", name: "maintainer@official", tab: "changes" }],
  ["agents/costs", { kind: "costs" }],
  ["agents/costs?range=7d", { kind: "costs" }],
  ["agents/flow/timeline", { kind: "flow" }],
  ["agents/decisions", { kind: "decisions" }],
  ["agents/m/code-review", { kind: "page", id: "code-review" }],
  ["agents/m/code-review/runs/r-1.json", { kind: "page", id: "code-review", sub: "runs/r-1.json" }],
  ["agents/m/apps/hire/security-reviewer", { kind: "page", id: "apps", sub: "hire/security-reviewer" }],
  ["connections", { kind: "connections" }],
  ["connections?connect=google", { kind: "connections" }],
  ["connections/add?name=Linear", { kind: "connections", add: true }],
  ["connections/setup/google", { kind: "setup", module: "google" }],
  ["connections/setup/google?return=scheduled", { kind: "setup", module: "google", back: "#/tasks/scheduled" }],
  ["connections/setup/google?return=library:pr-digest", { kind: "setup", module: "google", back: "#/agents/add?entry=pr-digest" }],
  ["connections/setup/google?return=junk", { kind: "setup", module: "google" }],
  ["settings", { kind: "settings", cat: null }],
  ["settings/accounts", { kind: "settings", cat: "accounts" }],
  ["settings/system", { kind: "settings", cat: "system" }],
  ["settings/nope", { kind: "settings", cat: null }],
  ["sign-in", { kind: "sign-in" }],
  ["consent", { kind: "consent" }],
  ["invite/ahqi_abc.def", { kind: "invite", code: "ahqi_abc.def" }],
  ["invite/bad", { kind: "home" }],
  ["reset/ahqi_abc.def", { kind: "reset", code: "ahqi_abc.def" }],
  ["brief", { kind: "brief" }],
  ["help", { kind: "help" }],
  ["design", { kind: "design" }],
  ["t/WOR-1", { kind: "task", ref: "WOR-1" }],
  ["t/WOR%2D1", { kind: "task", ref: "WOR-1" }],
  ["t/WOR-1/WOR-2", { kind: "task", ref: "WOR-1", focus: "WOR-2" }],
  [`r/j-${SAMPLE}`, { kind: "run", id: `j-${SAMPLE}` }],
  [`r/${UUID}`, { kind: "run", id: UUID }],
  ["r/nope", { kind: "home" }],
];

describe("the page table reads every address", () => {
  it("each address parses to its route", () => {
    for (const [address, route] of PARSED) {
      location.hash = `#/${address}`;
      expect({ address, route: parseRoute() }).toEqual({ address, route });
    }
  });

  it("a moved address parses as the address it moved to", () => {
    for (const [from, to] of CASES) {
      location.hash = `#/${to}`;
      const target = parseRoute();
      location.hash = `#/${from}`;
      expect({ from, route: parseRoute() }).toEqual({ from, route: target });
    }
  });
});

describe("pages that read their own address", () => {
  const press = async (el: Element, name: string) => {
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name)!.click());
    await settle();
  };

  it("Costs keeps a custom range's days when a preset is picked and Custom again", async () => {
    const { el } = await mountApp("#/agents/costs?range=custom&from=2026-01-01&to=2026-01-05");
    await press(el, "7 days");
    expect(location.hash).toContain("range=7d");
    await press(el, "Custom");
    expect(new URLSearchParams(location.hash.split("?")[1]).get("range")).toBe("custom");
    expect(new URLSearchParams(location.hash.split("?")[1]).get("from")).toBe("2026-01-01");
    expect(new URLSearchParams(location.hash.split("?")[1]).get("to")).toBe("2026-01-05");
  });

  it("Connections opens a second connect link followed while it is open, slash or not", async () => {
    const tile = (name: string) => ({ name, module: name, title: name[0]!.toUpperCase() + name.slice(1), kind: "connection", view: { state: "connected", label: "Connected" }, account: null, lines: null, accounts: null, connectedAt: null, lastOkAt: null, signin: { id: name, mode: "redirect", offer: false }, setup: null, bulkIngest: false, tools: { read: 0, write: 0 }, usedBy: [] });
    const list = { tiles: [tile("github"), tile("notion")], added: [], organisations: [], organisation: { chosen: null, suggested: null }, model: { active: "openrouter", providers: [] } };
    const { el } = await mountApp("#/connections?connect=github", (path) => (path === "/api/connections" ? answer(list) : undefined));
    const shown = () => el.querySelector(".ui-dialog-head h2")?.textContent ?? "";
    expect(shown()).toContain("Github");
    await act(async () => void (location.hash = "#connections?connect=notion"));
    await settle();
    expect(shown()).toContain("Notion");
  });
});

describe("sidebar", () => {
  const page = (id: string, title: string, order: number, ready = true) => ({ id, title, icon: id === "code-review" ? "reviews" : "not-an-icon", order, module: id, ready });
  const mate = (key: string, module: string) => ({ key, module, teammate: { job: "x", sample: "", face: null, staff: [] } }) as never;
  const names = (groups: ReturnType<typeof sidebarOf>) => groups!.flatMap((g) => g.links.map((l) => l.name));

  it("lists Team, Add, Manage, the apps that are set up and then More apps", () => {
    const pages = [page("intake", "Intake", 20), page("apps", "Apps", 10), page("slack", "Slack", 1, false)];
    const groups = sidebarOf("teammates", pages)!;
    expect(names(groups)).toEqual(["Team", "Add", "Manage", "Your apps", "Intake", "More apps"]);
    expect(groups.at(-1)!.links[0]!.href).toBe("#/agents/add?view=installed&show=features");
    // Manage opens into its pages while you are on one of them.
    expect(names(sidebarOf("flow", pages))).toEqual(["Team", "Add", "Costs", "Flow", "Decisions", "Your apps", "Intake", "More apps"]);
    // An icon the kit doesn't draw falls back; the open app is marked.
    expect(sidebarOf("page", [page("intake", "Intake", 20)], "intake")!.at(-2)!.links[0]).toMatchObject({ href: "#/agents/m/intake", icon: "modules", on: true });
  });

  it("leaves a page about one agent out of Apps and lights Team on it", () => {
    const roster = [mate("ship", "ship"), mate("app-maintainer", "apps")];
    const groups = sidebarOf("page", [page("ship", "Ship", 20), page("apps", "Apps", 10)], "ship", roster);
    expect(names(groups)).toEqual(["Team", "Add", "Manage", "Your apps", "More apps"]);
    expect(groups![0]!.links[0]).toMatchObject({ name: "Team", on: true });
  });
});

describe("today's brief", () => {
  const brief = { task: "b1", identifier: "WOR-77" };
  const task = { id: "b1", identifier: "WOR-77", title: "Daily brief", description: "# Your brief\n\nThree things need you.", status: "open", priority: "none", labels: [], comments: [], files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null };
  const withBrief = (path: string, method: string) => {
    if (path === "/api/home" && method === "GET") return answer({ ...home, brief });
    if (path === "/api/tasks/b1" && method === "GET") return answer(task);
    if (path === "/api/tasks/b1/close" && method === "POST") return answer({ ok: true });
    return undefined;
  };

  it("opens on b, shows the brief task's words, and Mark read closes the task as done", async () => {
    const { el, sent } = await mountApp("#/", withBrief);
    await key("b");
    expect(location.hash).toBe("#/brief");
    const drawer = el.querySelector(".drawer.brief")!;
    expect(drawer.textContent).toContain("WOR-77");
    expect(drawer.querySelector(".brief-md")?.textContent).toContain("Your brief");
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark read")!.click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/tasks/b1/close" && s.method === "POST").map((s) => s.body)).toEqual([{ as: "done" }]);
    expect(el.querySelector(".drawer.brief")).toBeNull();
    expect(sent.some((s) => s.path.startsWith("/api/issues/"))).toBe(false);
  });
});

describe("a layer over the board takes the keys", () => {
  const dialog = () => {
    const d = document.createElement("dialog");
    d.open = true;
    d.innerHTML = "<button>OK</button>";
    document.body.append(d);
    d.querySelector("button")!.focus();
    return d;
  };

  it("Escape in a dialog over the task page leaves the task page open; then it closes the task page", async () => {
    await mountApp("#/t/WOR-1");
    const d = dialog();
    await key("Escape");
    expect(location.hash).toBe("#/t/WOR-1");
    d.remove();
    await key("Escape");
    expect(location.hash).toBe("#/");
  });

  it("Escape over the task page closes the palette first, wherever focus is, then the task page", async () => {
    await mountApp("#/t/WOR-1");
    await key("k", { metaKey: true });
    (document.activeElement as HTMLElement).blur();
    await key("Escape");
    expect(document.querySelector(".palette")).toBeNull();
    expect(location.hash).toBe("#/t/WOR-1");
    await key("Escape");
    expect(location.hash).toBe("#/");
  });

  it("? does nothing while the palette or a dialog is up", async () => {
    await mountApp("#/");
    await key("k", { metaKey: true });
    expect(document.querySelector(".palette")).not.toBeNull();
    (document.activeElement as HTMLElement).blur();
    await key("?");
    expect(location.hash).toBe("#/");
    await key("Escape");
    expect(document.querySelector(".palette")).toBeNull();
    const d = dialog();
    await key("?");
    expect(location.hash).toBe("#/");
    await key("k", { metaKey: true });
    expect(document.querySelector(".palette")).toBeNull();
    d.remove();
    await key("?");
    expect(location.hash).toBe("#/help");
  });
});
