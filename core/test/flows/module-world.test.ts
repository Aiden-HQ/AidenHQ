// The module world refuses a stand-in that declares what the real modules do not, so a renamed or reclassed tool fails the
// module's suite instead of leaving its stand-in green.
import { expect, test } from "bun:test";
import { moduleRoot, stubDrift } from "../module-world.ts";
import * as aria from "../../modules/aria/test/world.ts";
import * as approvalCarry from "../../modules/approval-carry/test/world.ts";
import * as codeReview from "../../modules/code-review/test/world.ts";
import * as design from "../../modules/design/test/world.ts";
import * as intake from "../../modules/intake/test/world.ts";
import * as maintainer from "../../modules/maintainer/test/world.ts";
import * as meetings from "../../modules/meetings/test/world.ts";
import * as openLoops from "../../modules/open-loops/test/world.ts";
import * as security from "../../modules/security/test/world.ts";
import * as ship from "../../modules/ship/test/world.ts";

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

// Every module world's stand-ins, checked here without booting a world: a change to any real manifest runs this file (an
// upgrade guard in .github/ci/select.ts), so drift fails the PR that causes it, not main.
test("every module world's stand-ins match the real modules", () => {
  const worlds = {
    aria: aria.STUBS,
    "approval-carry": approvalCarry.STUBS,
    "code-review": codeReview.STUBS,
    design: design.STUBS,
    intake: intake.STUBS,
    maintainer: maintainer.STUBS(),
    meetings: meetings.STUBS,
    "open-loops": openLoops.STUBS,
    security: security.STUBS,
    ship: { ...ship.STUBS, "approval-carry": ship.CARRY_STUB },
  };

  const drift = Object.entries(worlds).flatMap(([world, stubs]) => Object.entries(stubs).flatMap(([name, s]) => stubDrift(name, s.manifest).map((d) => `${world} world: ${d}`)));
  expect(drift).toEqual([]);
});
