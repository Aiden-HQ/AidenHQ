import { expect, test } from "bun:test";
import { callsTools } from "../../src/modhost/api3/calls.ts";

const OLD = `name: m
calls:
  as: bot
  paused_by: m_paused
  github: [pr_state, pr_merge]
  # The App's own review.
  github_approve:
    - pr_approve

  apps: [app_deploy] # deploys
# The next key's comment.
events:
  kinds: [m.due]
`;
const NEW = `name: m
calls:
  as: bot
  paused_by: m_paused
  tools:
    github: [pr_state, pr_merge]
    # The App's own review.
    github_approve:
      - pr_approve

    apps: [app_deploy] # deploys
# The next key's comment.
events:
  kinds: [m.due]
`;

test("calls' connection lists move under tools, comments and spacing kept; a second run changes nothing", () => {
  expect(callsTools.run(OLD)).toBe(NEW);
  expect(callsTools.run(NEW)).toBe(NEW);
});

test("a calls with no as gets only tools; one with only as is left as is", () => {
  expect(callsTools.run("calls:\n  voice: [transcribe]\nworker: { entry: src/main.ts }\n")).toBe("calls:\n  tools:\n    voice: [transcribe]\nworker: { entry: src/main.ts }\n");
  expect(callsTools.run("calls:\n  as: ui-reviewer\nsubscribes: {}\n")).toBe("calls:\n  as: ui-reviewer\nsubscribes: {}\n");
});

test("the scalars come first wherever they were written", () => {
  expect(callsTools.run("calls:\n  github: [a]\n  as: bot\n")).toBe("calls:\n  as: bot\n  tools:\n    github: [a]\n");
});

test("a flow calls is rewritten in flow form", () => {
  const out = callsTools.run("calls: { as: bot, probe: [run, peek] }\n");
  expect(out).toBe("calls: { as: bot, tools: { probe: [run, peek] } }\n");
  expect(callsTools.run(out)).toBe(out);
});
