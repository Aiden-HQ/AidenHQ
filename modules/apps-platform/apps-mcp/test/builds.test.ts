// The build record: created by the App builder, moved through its stages by the designer and builder, read back by app_list;
// one builder per name, and a finished build leaves the list after 7 days.
import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/mcp.js";
import { mergeBuild } from "../src/builds.js";
import { openStore } from "../src/store.js";

const store = openStore(join(mkdtempSync(join(tmpdir(), "apps-builds-")), "apps.sqlite"));
const p = { store, gateTestUser: () => false, apps: () => [], find: () => { throw new Error("no such app"); }, listing: async () => [] };

async function as(key: string, name: string, args: Record<string, unknown>, roles: string[] = []) {
  const server = buildServer(p as never, { id: `id-${key}`, key, name: key, roles });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  await client.close();
  return { error: r.isError, json: r.isError ? r.content[0]!.text : JSON.parse(r.content[0]!.text) };
}

describe("app_build_update", () => {
  it("moves a build through its stages and returns it from app_list", async () => {
    const start = { name: "velocity", title: "Velocity tracker", task: "WOR-7", builder: "fleet" };
    expect((await as("app-maintainer", "app_build_update", start)).json).toMatchObject({ stage: "plan" });
    await as("app-maintainer", "app_build_update", { name: "velocity", plan_url: "https://primer.example/d/1" });
    const designs = [{ name: "Board", does: "Columns by stage", image: "a.png" }, { name: "List", does: "One dense list", image: "b.png" }];
    await as("ui-designer", "app_build_update", { name: "velocity", stage: "design", designs, design_task: "WOR-8" });
    await as("ui-designer", "app_build_update", { name: "velocity", picked: "List" });
    await as("app-maintainer", "app_build_update", { name: "velocity", stage: "build", pr: "https://github.com/acme/velocity/pull/1", checks: { code: true } });
    await as("app-maintainer", "app_build_update", { name: "velocity", checks: { review: true } });
    const listed = (await as("someone", "app_list", {})).json;
    expect(listed.builds).toHaveLength(1);
    expect(listed.builds[0]).toMatchObject({
      name: "velocity", title: "Velocity tracker", task: "WOR-7", builder: "fleet", stage: "build", plan_url: "https://primer.example/d/1",
      designs, design_task: "WOR-8", picked: "List", pr: "https://github.com/acme/velocity/pull/1",
      checks: { code: true, review: true, setup: false, live: false },
    });

    // One builder per name; a pick must be one of the designs; others can't write; the first update names its builder.
    expect((await as("app-maintainer", "app_build_update", { ...start, builder: "claude" })).json).toMatch(/one builder per app/);
    expect((await as("ui-designer", "app_build_update", { name: "velocity", picked: "Nope" })).json).toMatch(/not one of the designs/);
    expect((await as("app-maintainer", "app_build_update", { ...start, task: "WOR-99" })).json).toMatch(/one active build per app/);
    expect((await as("intruder", "app_build_update", { name: "velocity", stage: "live" })).error).toBe(true);
    expect((await as("app-maintainer", "app_build_update", { name: "fresh", title: "Fresh" })).json).toMatch(/task is required/);

    // Live stays listed for 7 days from its last update, then drops out.
    await as("app-maintainer", "app_build_update", { name: "velocity", stage: "live" });
    const live = store.build("velocity")!;
    expect(store.builds(live.updated_at + 6 * 24 * 3600_000).map((b) => b.name)).toEqual(["velocity"]);
    expect(store.builds(live.updated_at + 8 * 24 * 3600_000)).toEqual([]);
    // A later request for the same app (another task, even by another builder) starts a fresh record.
    expect((await as("app-maintainer", "app_build_update", { ...start, task: "WOR-9", builder: "claude" })).json).toMatchObject({ stage: "plan", builder: "claude", task: "WOR-9" });
    expect(store.build("velocity")!.pr).toBeUndefined();
    // An abandoned build (a week without an update) no longer holds the app against another task.
    const idle = store.build("velocity")!;
    expect(mergeBuild(idle, { ...start, task: "WOR-10" }, idle.updated_at + 8 * 24 * 3600_000)).toMatchObject({ task: "WOR-10", stage: "plan" });
  });

  it("records a new teammate from plan to live beside an app of the same name", async () => {
    await as("app-maintainer", "app_build_update", { name: "velocity", title: "Velocity tracker", task: "WOR-30", builder: "fleet" });
    const start = { kind: "teammate", name: "velocity", title: "Velocity coach", task: "WOR-20", builder: "fleet" };
    expect((await as("architect", "app_build_update", start, ["kernel.architect"])).json).toMatchObject({ kind: "teammate", stage: "plan" });
    await as("architect", "app_build_update", { kind: "teammate", name: "velocity", plan_url: "https://primer.example/d/9" }, ["kernel.architect"]);
    await as("architect", "app_build_update", { kind: "teammate", name: "velocity", stage: "live" }, ["kernel.architect"]);
    const listed = (await as("someone", "app_list", {})).json;
    expect(listed.builds.find((b: { kind: string; name: string }) => b.kind === "teammate" && b.name === "velocity")).toMatchObject({ title: "Velocity coach", stage: "live", plan_url: "https://primer.example/d/9" });
    // The app build of the same name is a separate record, and only the Architect writes a teammate's.
    expect(store.build("velocity")!.title).toBe("Velocity tracker");
    // An agent key of 3pm-brief is a valid teammate name (not an app name); a review may outlast a week and the same task resumes.
    expect((await as("architect", "app_build_update", { kind: "teammate", name: "3pm-brief", title: "3pm brief", task: "WOR-21", builder: "fleet" }, ["kernel.architect"])).json).toMatchObject({ stage: "plan" });
    expect((await as("app-maintainer", "app_build_update", { name: "3pm-brief", title: "x", task: "WOR-1", builder: "fleet" })).json).toMatch(/not an app name/);
    const idle = store.build("3pm-brief", "teammate")!;
    expect(mergeBuild(idle, { kind: "teammate", name: "3pm-brief", stage: "build" }, idle.updated_at + 9 * 24 * 3600_000)).toMatchObject({ stage: "build", task: "WOR-21" });
    expect(store.build("velocity", "teammate")!.stage).toBe("live");
    expect((await as("app-maintainer", "app_build_update", { kind: "teammate", name: "velocity", stage: "plan" })).error).toBe(true);
  });
});
