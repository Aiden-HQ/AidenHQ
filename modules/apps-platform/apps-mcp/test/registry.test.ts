import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRegistry, parseApp } from "../src/registry.js";

const dir = mkdtempSync(join(tmpdir(), "reg-"));
const write = (name: string, body: string) => (writeFileSync(join(dir, name), body), join(dir, name));

describe("the compiled registry", () => {
  it("loads every app; none before the first compile", () => {
    const reg = write("apps.modules.yaml", "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d }\n  - { name: warehouse, repo: example-org/aidenhq, path: modules/warehouse/apps/warehouse, owner: app-maintainer, description: d, module: warehouse }\n");
    expect(loadRegistry(reg).map((a) => a.name)).toEqual(["notes", "warehouse"]);
    expect(loadRegistry(join(dir, "absent.yaml"))).toEqual([]);
  });
  it("takes an app's sources, calls, actions and read paths, and refuses a bad action", () => {
    const app = parseApp({ name: "metrics", repo: "example-org/metrics", owner: "a", description: "d", health: { url: "http://app:8080/health" }, database: "warehouse", sources: ["github"], calls: { github_official: ["pull_request_read"] }, actions: [{ name: "nudge_reviewer", inputs: ["pr"], does: "Ping the reviewer" }], api: { callers: ["a"], paths: ["/api/agent"], reads: ["/api/agent"] } });
    expect([app.sources, app.calls, app.actions[0]!.name, app.api?.reads]).toEqual([["github"], { github_official: ["pull_request_read"] }, "nudge_reviewer", ["/api/agent"]]);
    expect(() => parseApp({ name: "metrics", repo: "example-org/metrics", owner: "a", description: "d", actions: [{ name: "Nudge!", does: "x" }] })).toThrow(/action name/);
  });
});

describe("share (shared access)", () => {
  const shared = (share: object) => parseApp({ name: "roadmap", repo: "example-org/roadmap", owner: "a", description: "d", port: 4100, share });
  it("no app may connect to a shared app (the gate is its only caller)", () => {
    const reg = write("shared.yaml", "apps:\n  - { name: roadmap, repo: example-org/roadmap, owner: a, description: d, port: 4100, share: { host: roadmap.example.com, aud: aud-roadmap-0001 } }\n  - { name: spy, repo: example-org/spy, owner: a, description: d, connects: [roadmap] }\n");
    expect(() => loadRegistry(reg)).toThrow("spy connects to roadmap, a shared app: shared apps are reached only through the gate");
    expect(shared({ host: "roadmap.example.com", aud: "aud-roadmap-0001" }).secrets).toEqual([]); // identity is the platform's (no per-app gate secret)
  });
});

describe("actions, reads and the gone feedback_to", () => {
  const base = { name: "tracker", repo: "example-org/tracker", owner: "a", description: "d", health: { url: "http://app:8080/health" } };
  it("accepts declared actions and api.reads", () => {
    const a = parseApp({ ...base, actions: [{ name: "refresh", inputs: ["repo"], does: "Re-reads the repo" }], api: { callers: ["a"], paths: ["/api/agent"], reads: ["/api/read"] } });
    expect(a.actions).toEqual([{ name: "refresh", inputs: ["repo"], does: "Re-reads the repo" }]);
    expect(a.api!.reads).toEqual(["/api/read"]);
    expect(() => parseApp({ ...base, actions: [{ name: "a", does: "x" }] })).toThrow();
    expect(() => parseApp({ ...base, actions: [{ name: "go", does: "x" }, { name: "go", does: "y" }] })).toThrow(/unique/);
  });
  it("refuses feedback_to with the way forward", () => {
    expect(() => parseApp({ ...base, feedback_to: "someone" })).toThrow(/app\.feedback event/);
  });
});
