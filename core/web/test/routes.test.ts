// Every address this port moved lands on its new door once (App.tsx MOVED), the addresses agents link never move, closing
// an overlay goes back to the page under it, and the Agents door's sidebar lists the module pages after its own.
import { describe, expect, it } from "bun:test";
import { act } from "react";
import { MOVED, movedTo, openPendingAsk, parseRoute, type Route } from "../src/App";
import { resetAskForTest } from "../src/AskAiden";
import { sidebarOf } from "../src/Shell";
import { answer, home, key, mountApp, settle } from "./app-fixture";

// [old address, where it lands, the page it opens]
const CASES: [string, string, Route["kind"]][] = [
  ["team/agents/fleet-steward/handbook", "agents/all/fleet-steward/handbook", "agent"],
  ["team/agents", "agents/all", "agents"],
  ["team", "agents", "teammates"],
  ["team/open-loops/c/WOR-12?text=hi", "agents/t/open-loops/c/WOR-12?text=hi", "teammate"],
  ["agents/flow-bot/c/WOR-12", "agents/t/flow-bot/c/WOR-12", "teammate"],
  ["team/modules/maintainer/settings", "agents/modules/maintainer/settings", "module"],
  ["team/m/code-review/runs", "agents/m/code-review/runs", "page"],
  ["reviews", "agents/m/code-review", "page"],
  ["reviews/runs?repo=acme", "agents/m/code-review/runs?repo=acme", "page"],
  ["insight/costs?range=7d", "agents/costs?range=7d", "costs"],
  ["insight/flow/timeline", "agents/flow/timeline", "flow"],
  ["insight/decisions", "agents/decisions", "decisions"],
  ["tasks/decisions", "agents/decisions", "decisions"],
  ["fleet/library?entry=pr-digest", "agents/library?entry=pr-digest", "library"],
  ["settings/connections", "connections", "connections"],
  ["settings/connections/add?name=Linear", "connections/add?name=Linear", "connections"],
  ["settings/modules", "agents/modules", "modules"],
  ["setup/google?return=scheduled", "connections/setup/google?return=scheduled", "setup"],
  ["tasks/sessions/WOR-3?new=1", "agents", "teammates"],
  ["tasks/sessions", "agents", "teammates"],
  ["apps/roadmap-keeper", "agents/m/apps/roadmap-keeper", "page"],
  ["apps", "agents/m/apps", "page"],
  ["apps/roadmap-keeper/extra", "agents", "teammates"],
  ["team/hire/security-reviewer", "agents/m/apps/hire/security-reviewer", "page"],
  ["c/WOR-7", "t/WOR-7", "task"],
  ["settings/agents", "agents/all", "agents"],
  ["board?view=all", "tasks?view=all", "tasks"],
  ["costs?range=7d", "agents/costs?range=7d", "costs"],
  ["flow/timeline", "agents/flow/timeline", "flow"],
  ["sessions/WOR-3", "agents", "teammates"],
  ["connect/google?error=denied", "connections?connect=google&error=denied", "connections"],
  ["c/?text=hello", "", "home"],
  ["c/?to=open-loops", "agents", "teammates"],
  ["c/lane:open-loops", "agents", "teammates"],
];

describe("routes", () => {
  it("every old address lands on its new door", () => {
    // Every row of the table is exercised.
    for (const row of MOVED) expect(CASES.some(([from]) => row.from.test(from.split("?")[0]!))).toBe(true);
    for (const [from, to, kind] of CASES) {
      expect(movedTo(from)).toBe(to);
      location.hash = `#/${from}`;
      expect(parseRoute().kind).toBe(kind);
      expect(location.hash).toBe(`#/${to}`);
    }
  });

  it("opens Planning and All by their own addresses", () => {
    location.hash = "#/tasks?view=planning";
    expect(parseRoute()).toEqual({ kind: "tasks", view: "planning" });
    location.hash = "#/tasks?view=all";
    expect(parseRoute()).toEqual({ kind: "tasks", view: "all" });
  });
});

describe("hire?install", () => {
  it("opens that module's install in the Library", () => {
    expect(movedTo("team/hire?install=pr-digest")).toBe("agents/hire?install=pr-digest");
    location.hash = "#/agents/hire?install=pr-digest";
    expect(parseRoute()).toEqual({ kind: "library", entry: "pr-digest" });
    expect(location.hash).toBe("#/agents/library?entry=pr-digest");
    location.hash = "#/agents/hire?setup=a:b";
    expect(parseRoute().kind).toBe("hire");
  });
});

describe("the old Ask link", () => {
  it("#/c/?text=… opens Ask Aiden with that text; ?to=… does not", () => {
    const asked: unknown[] = [];
    const on = (e: Event) => asked.push((e as CustomEvent).detail);
    window.addEventListener("aidenhq:ask", on);
    try {
      location.hash = "#/c/?text=what%20is%20due";
      parseRoute();
      openPendingAsk();
      location.hash = "#/c/?to=open-loops";
      parseRoute();
      openPendingAsk();
    } finally {
      window.removeEventListener("aidenhq:ask", on);
      resetAskForTest();
    }
    expect(asked).toEqual([{ text: "what is due" }]);
  });
});

describe("sidebar", () => {
  const page = (id: string, title: string, order: number) => ({ id, title, icon: id === "code-review" ? "reviews" : "not-an-icon", order, module: id });
  it("a door's sidebar lists module pages after its own", () => {
    const groups = sidebarOf("teammates", [page("ship", "Ship", 20), page("code-review", "Code review", 10)])!;
    expect(groups.map((g) => g.label)).toEqual([undefined, "Add to your team", "How it's going", "Features"]);
    expect(groups.flatMap((g) => g.links.map((l) => l.name))).toEqual(["Teammates", "All agents", "Hire", "Modules", "Library", "Costs", "Flow", "Decisions", "Code review", "Ship"]);
    // An icon the kit doesn't draw falls back; the open module page is marked.
    expect(sidebarOf("page", [page("ship", "Ship", 20)], "ship")!.at(-1)!.links[0]).toMatchObject({ href: "#/agents/m/ship", icon: "modules", on: true });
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
