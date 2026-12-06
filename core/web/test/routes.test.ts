// Old addresses land on their new homes once (App.tsx redirectOld), and closing an overlay goes back to the page under it.
import { afterEach, describe, expect, it } from "bun:test";
import { answer, key, mountApp, settle, unmountApp } from "./app-fixture";

afterEach(unmountApp);

describe("routes", () => {
  it("sends an old chat link to the task drawer", async () => {
    await mountApp("#/c/WOR-7");
    expect(location.hash).toBe("#/t/WOR-7");
  });
  it("sends a Fleet page to its module page under Team", async () => {
    await mountApp("#/fleet/code-review");
    expect(location.hash).toBe("#/team/m/code-review");
  });
  it("keeps #/fleet/library as the Library, not a module page, and opens the entry a link names", async () => {
    const { el } = await mountApp("#/fleet/library?entry=pr-digest", (path) => (path.startsWith("/api/modules/browse") ? answer({ modules: [{ name: "pr-digest", id: "pr-digest", browse: false, description: "PRs waiting on you.", marketplace: "aidenhq", tier: "official", installed: false, kind: "recipe", needs: [] }] }) : path.startsWith("/api/library/plan") ? answer({ entry: "pr-digest", digest: "d", tuple: { url: "aidenhq", path: "modules/pr-digest", sha: "" }, authority: { lines: [], agents: [], services: [], secrets: [], writes: [], routines: [] }, settingsNeeded: [] }) : undefined));
    expect(location.hash).toBe("#/fleet/library?entry=pr-digest");
    expect(el.querySelector("h1")?.textContent).toBe("Library");
    expect(document.querySelector("dialog")?.getAttribute("aria-label")).toBe("Install PR digest");
  });
  it("sends the old board to Tasks", async () => {
    await mountApp("#/board");
    expect(location.hash).toBe("#/tasks");
  });
  it("closes a task opened from Team back to Team, not Home", async () => {
    await mountApp("#/team");
    location.hash = "#/t/WOR-7";
    await settle();
    await key("Escape");
    await settle();
    expect(location.hash).toBe("#/team");
  });
});
