// Every address this port moved lands on its new door once (App.tsx MOVED), the addresses agents link never move, closing
// an overlay goes back to the page under it, and the Agents door's sidebar lists the module pages after its own.
import { afterEach, describe, expect, it } from "bun:test";
import { MOVED, movedTo, parseRoute, type Route } from "../src/App";
import { sidebarOf } from "../src/Shell";
import { key, mountApp, settle, unmountApp } from "./app-fixture";

afterEach(unmountApp);

// [old address, where it lands, the page it opens]
const CASES: [string, string, Route["kind"]][] = [
  ["team/agents/fleet-steward/handbook", "agents/all/fleet-steward/handbook", "agent"],
  ["team/agents", "agents/all", "agents"],
  ["team", "agents", "teammates"],
  ["team/open-loops/c/WOR-12?text=hi", "agents/t/open-loops/c/WOR-12?text=hi", "teammate"],
  ["agents/flow-bot/c/WOR-12", "agents/t/flow-bot/c/WOR-12", "teammate"],
  ["team/hire?install=pr-digest", "agents/hire?install=pr-digest", "hire"],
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
  ["settings/skills", "agents/library", "library"],
  ["setup/google?return=scheduled", "connections/setup/google?return=scheduled", "setup"],
  ["tasks/sessions/WOR-3?new=1", "agents", "teammates"],
  ["tasks/sessions", "agents", "teammates"],
  ["apps/roadmap-keeper", "agents/m/apps/roadmap-keeper", "page"],
  ["apps", "agents/m/apps", "page"],
  ["apps/roadmap-keeper/extra", "agents", "teammates"],
  ["team/hire/security-reviewer", "agents/m/apps/hire/security-reviewer", "page"],
  ["c/WOR-7", "t/WOR-7", "task"],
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
  it("opens an invitation's own page, signed out", () => {
    location.hash = "#/invite/ahqi_eyJlIjoxfQ.abc-_123";
    expect(parseRoute()).toEqual({ kind: "invite", code: "ahqi_eyJlIjoxfQ.abc-_123" });
    location.hash = "#/invite/not-a-code";
    expect(parseRoute().kind).toBe("home");
  });
  it("never moves the addresses agents link, or the new doors", () => {
    for (const h of ["t/WOR-7", "approvals/k-00000000000000a1", "r/j-0123456789abcdef", "agents", "agents/all", "connections", "tasks?view=mine", "settings/spend"]) expect(movedTo(h)).toBeNull();
  });
  it("keeps a teammate's key off the Agents door's own pages", () => {
    location.hash = "#/agents/library";
    expect(parseRoute().kind).toBe("library");
    location.hash = "#/agents/t/nora";
    expect(parseRoute()).toEqual({ kind: "teammate", key: "nora" });
    // A teammate whose key is a page's name still opens its own page.
    location.hash = "#/agents/t/flow";
    expect(parseRoute()).toEqual({ kind: "teammate", key: "flow" });
    location.hash = "#/agents/flow";
    expect(parseRoute().kind).toBe("flow");
  });
  it("closes a task opened from Agents back to Agents, not Home", async () => {
    await mountApp("#/agents");
    location.hash = "#/t/WOR-7";
    await settle();
    await key("Escape");
    await settle();
    expect(location.hash).toBe("#/agents");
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
  it("lists only a door's own pages elsewhere, and none for a door of one page", () => {
    expect(sidebarOf("scheduled", [page("ship", "Ship", 1)])).toBeNull();
    for (const v of ["home", "connections", "settings"]) expect(sidebarOf(v, [page("ship", "Ship", 1)])).toBeNull();
  });
});
