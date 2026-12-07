import { expect, test } from "bun:test";
import { consentOf } from "../../src/modhost/index.ts";

test("a manifest's consent lists what it can change first, its connections and the settings it asks for", () => {
  const c = consentOf({
    agents: { scout: { name: "Scout", connections: { github: "write", slack: "read", jira: ["jira_update"] } } },
    services: { poller: {} },
    default_grants: [{ tools: ["github.merge_pull_request", "github.read"] }],
    http: { hosts: ["api.example.com"] },
    secrets: { token: {} },
    requires: ["github"],
    routines: { daily: { title: "Daily scan", schedules: [{ schedule: "every day at 6:00" }] } },
    connections: { example: {} },
    settings: { repo: { title: "Repository" }, depth: { title: "Depth", default: 3 }, optional: { title: "Optional", required: false } },
  });
  expect(c.lines.map((l) => l.class)).toEqual(["serious", "serious", "serious", "serious", "notable", "notable", "notable", "notable", "plain"]);
  expect(c.lines.map((l) => l.text)).toContain("Agents are granted github.merge_pull_request, github.read");
  expect(c.lines[0]?.text).toBe("Scout can read and change github");
  expect(c.lines.map((l) => l.text)).toContain("Scout can use jira: jira_update");
  expect(c.lines.at(-1)?.text).toBe("Runs on its own: every day at 6:00 (Daily scan)");
  expect(c.needs).toEqual(["example"]);
  // Only a setting with no default that the module marks required is asked for.
  expect(c.settings).toEqual([]);
});

test("a grant of many tools lists every one, so a write after the eighth is still read", () => {
  const tools = Array.from({ length: 9 }, (_, i) => `read_${i}`).concat("delete_everything");
  const c = consentOf({ agents: { scout: { name: "Scout", connections: { vendor: tools } } } });
  expect(c.lines[0]?.text).toContain("delete_everything");
});

test("a recipe lists its tools and web search, and its settings that must be filled", () => {
  const c = consentOf({ kind: "recipe", uses: { gmail: "read" }, web_search: true, needs: ["gmail", "calendar?"], sample: "Three things.\u0000", settings: { who: { title: "Who", required: true } } });
  expect(c).toEqual({ lines: [{ text: "It can read gmail", class: "notable" }, { text: "It searches the public web", class: "notable" }], needs: ["gmail", "calendar"], settings: [{ key: "who", title: "Who" }], sample: "Three things.", recipe: true });
  // A malformed manifest never throws.
  expect(consentOf({ agents: 5, services: [], http: "x", routines: [1], settings: { a: 1 } }).lines).toEqual([]);
});
