import { expect, it } from "bun:test";
import { matching, openBuilds, shownStages } from "../../web/src/apps-model";
import type { BuildRow } from "../../web/src/types";

const hire = (name: string, title: string, stage: BuildRow["stage"]) => ({ name, title, task: "WOR-880", builder: "fleet", stage, updated_at: 0 }) as BuildRow;

it("the team bar opens a teammate or a hire under way by its text, and a finished hire is the teammate's own tile", () => {
  const mates = [{ name: "reviewer-manager", title: "Max · PR reviewer" }, { name: "meetings", title: "Nora · Meeting notes" }];
  const builds = [hire("security-reviewer", "Security reviewer", "design"), hire("meetings", "Meeting notes", "live")];
  expect(matching("reviewer", mates, openBuilds(mates, builds)).map((m) => m.name)).toEqual(["security-reviewer", "reviewer-manager"]);
  expect(matching("a bot that watches our cloud bill", mates, openBuilds(mates, builds))).toEqual([]);
  expect(openBuilds(mates, builds).map((b) => b.name)).toEqual(["security-reviewer"]);
});

it("a hire shows Design and Build only when the Agent Architect used them; an app always shows all four", () => {
  expect(shownStages("teammate", hire("a", "A", "live"))).toEqual(["plan", "live"]);
  expect(shownStages("teammate", { ...hire("a", "A", "live"), designs: [{ name: "x", does: "", image: "" }], picked: "x", pr: "https://github.com/x/y/pull/1" })).toEqual(["plan", "design", "build", "live"]);
  expect(shownStages("teammate", hire("a", "A", "design"))).toEqual(["plan", "design", "live"]);
  expect(shownStages("app", hire("a", "A", "live"))).toEqual(["plan", "design", "build", "live"]);
});
