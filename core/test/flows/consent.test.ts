import { expect, test } from "bun:test";
import { parseManifest } from "@aidenhq/core-sdk";
import { consentOf } from "../../src/modhost/index.ts";

// The consent is read from a manifest the loader accepts as third-party, as the marketplace listing reads it.
const manifest = (over: Record<string, unknown>) => {
  const r = parseManifest({ protocol: 2, version: "1.0.0", core: "^2.0.0", name: "gadget", title: "Gadget", description: "A test module.", ...over }, "third-party");
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.manifest;
};
const service = { image: `ghcr.io/acme/poller@sha256:${"a".repeat(64)}`, port: 8080, limits: { memory: "256m", cpus: 1 } };
const worker = { transport: { kind: "worker" }, tools: { read: ["list"], write: [], destructive: [] } };

test("a manifest's consent lists what it can change first, its connections and the settings it asks for", () => {
  const c = consentOf(
    manifest({
      agents: { scout: { name: "Scout", connections: { github: "write", slack: "read", jira: ["jira_update"] } } },
      services: { poller: service },
      default_grants: [{ tools: ["github.merge_pull_request", "github.read"], when: { fields: { module: "gadget" } } }],
      http: { hosts: ["api.example.com"] },
      secrets: { token: { header: "authorization", hosts: ["api.example.com"] } },
      requires: ["github"],
      routines: { daily: { title: "Daily scan", agent: "scout", description: "Scans daily.", schedules: [{ schedule: "every day at 6:00" }] } },
      connections: { example: worker },
      settings: { repo: { title: "Repository" }, depth: { title: "Depth", default: 3 }, optional: { title: "Optional", required: false } },
    }),
  );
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
  const c = consentOf(manifest({ agents: { scout: { name: "Scout", connections: { vendor: tools } } } }));
  expect(c.lines[0]?.text).toContain("delete_everything");
});

test("a recipe lists its tools and web search, and its settings that must be filled; its text is plain data", () => {
  const c = consentOf(
    manifest({
      kind: "recipe",
      uses: { gmail: "read" },
      web_search: true,
      needs: ["gmail", "calendar?"],
      sample: "Three things.\u0000",
      settings: { who: { title: "Who", required: true } },
      routines: { brief: { title: "Brief", agent: "assistant", description: "Writes a brief." } },
    }),
  );
  expect(c).toEqual({
    lines: [
      { text: "It can read gmail", class: "notable" },
      { text: "It searches the public web", class: "notable" },
      { text: "Runs on its own (Brief)", class: "plain" },
    ],
    needs: ["gmail", "calendar"],
    settings: [{ key: "who", title: "Who" }],
    sample: "Three things.",
    recipe: true,
  });
});
