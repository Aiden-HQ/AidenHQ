// Aiden's chat guide and the setup page read one text: the steps in the module's own module.yaml.
import { readFileSync } from "node:fs";
import { expect, it } from "bun:test";
import { parse } from "yaml";
import { flowGuide, type SetupFlowPoint } from "../src/setup-flows.js";

it("the google steps Aiden relays are the module's own, with their markers filled", () => {
  const yaml = parse(readFileSync(new URL("../../../modules/google/module.yaml", import.meta.url), "utf8"));
  const flow = { module: "google", ...yaml.contributes["board.setup_flows"][0] } as SetupFlowPoint;
  const guide = flowGuide(flow);
  expect(guide.page).toBe("#/setup/google");
  const create = guide.ways.find((w) => w.id === "create")!;
  const source = flow.ways!.find((w) => w.id === "create")!.steps!;
  const enable = /\[Turn on the six APIs\]\(([^)]+)\)/.exec(source)![1]!;
  expect(create.steps).toContain(enable);
  expect(create.steps).toContain("https://www.googleapis.com/auth/gmail.modify");
  expect(guide.ways.find((w) => w.id === "personal")!.steps).toContain("**Publish app**");
  for (const w of guide.ways) expect(w.steps ?? "").not.toMatch(/\{[#a-z_]+\}/);
});
