// The module world refuses a stand-in that declares what the real modules do not, so a renamed or reclassed tool fails the
// module's suite instead of leaving its stand-in green.
import { expect, test } from "bun:test";
import { moduleRoot, stubDrift } from "../module-world.ts";

const github = (tools: string) => `connections:\n  github:\n    transport: { kind: worker }\n    tools: ${tools}\nworker: { entry: src/main.ts }`;

test("a stand-in that matches the real connection passes", () => {
  expect(stubDrift("github", github("{ read: [pr_state], destructive: [pr_merge] }"))).toEqual([]);
  expect(stubDrift("board", "")).toEqual([]);
});

test("a tool the real connection lacks, one in another class, and an unknown connection are each named", () => {
  expect(stubDrift("github", github("{ read: [pr_state_renamed] }"))).toEqual(["github: github.pr_state_renamed is not a tool of github's github"]);
  expect(stubDrift("github", github("{ read: [pr_merge] }"))).toEqual(["github: github.pr_merge is read here but destructive in github"]);
  expect(stubDrift("vendor", "connections:\n  no_such_vendor:\n    tools: { read: [x] }")).toEqual(["vendor: no real module declares the connection no_such_vendor"]);
});

test("the world will not boot beside a drifted stand-in", () => {
  expect(() => moduleRoot({ module: "grading", stubs: { github: { manifest: github("{ read: [pr_merge] }") } } })).toThrow("github.pr_merge is read here but destructive in github");
});
