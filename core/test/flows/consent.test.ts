import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { browse } from "../../src/modhost/index.ts";

// What installing a module hands out is read from the manifest as the marketplace listing shows it: a git marketplace with one folder
// per module, browsed as the Library browses it.
const cleanups: string[] = [];
afterAll(() => cleanups.forEach((d) => rmSync(d, { recursive: true, force: true })));
const sh = (cwd: string, ...argv: string[]) => {
  const r = Bun.spawnSync(argv, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.test" } });
  if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
// One marketplace repository whose modules are named `modules`' keys, each with the extra manifest fields it maps to; the listings by name.
async function listed(modules: Record<string, Record<string, unknown>>) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-consent-"));
  cleanups.push(dir);
  sh(dir, "git", "init", "-q", "-b", "main");
  const files: Record<string, string> = { "marketplace.json": JSON.stringify({ plugins: Object.keys(modules).map((name) => ({ name, source: `./${name}` })) }) };
  for (const [name, over] of Object.entries(modules)) files[`${name}/manifest.yaml`] = JSON.stringify({ protocol: 2, version: "1.0.0", core: "^2.0.0", name, title: name, description: "A test module.", ...over });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  sh(dir, "git", "add", "-A");
  sh(dir, "git", "commit", "-q", "-m", "c");
  const sha = sh(dir, "git", "rev-parse", "HEAD");
  const cacheDir = mkdtempSync(join(tmpdir(), "ahq-consent-cache-"));
  cleanups.push(cacheDir);
  const { listings, problems } = await browse({ cacheDir }, [{ name: "acme", at: { url: dir, path: "", sha, owned: true } }], new Set());
  expect(problems).toEqual([]);
  return new Map(listings.map((l) => [l.name, l.consent]));
}
const service = { image: `ghcr.io/acme/poller@sha256:${"a".repeat(64)}`, port: 8080, limits: { memory: "256m", cpus: 1 } };
const worker = { transport: { kind: "worker" }, tools: { read: ["list"], write: [], destructive: [] } };

test("a manifest's consent lists what it can change first, its connections and the settings it asks for", async () => {
  const c = (await listed({
    gadget: {
      agents: { scout: { name: "Scout", connections: { github: "write", slack: "read", jira: ["jira_update"] } } },
      services: { poller: service },
      default_grants: [{ tools: ["github.merge_pull_request", "github.read"], when: { fields: { module: "gadget" } } }],
      http: { hosts: ["api.example.com"] },
      secrets: { token: { header: "authorization", hosts: ["api.example.com"] } },
      requires: ["github"],
      routines: { daily: { title: "Daily scan", agent: "scout", description: "Scans daily.", schedules: [{ schedule: "every day at 6:00" }] } },
      connections: { example: worker },
      settings: { repo: { title: "Repository" }, depth: { title: "Depth", default: 3 }, optional: { title: "Optional", required: false } },
    },
  })).get("gadget");
  if (!c) throw new Error("not listed");
  expect(c.lines.map((l) => l.class)).toEqual(["serious", "serious", "serious", "serious", "notable", "notable", "notable", "notable", "plain"]);
  expect(c.lines.map((l) => l.text)).toContain("Agents are granted github.merge_pull_request, github.read");
  expect(c.lines[0]?.text).toBe("Scout can read and change github");
  expect(c.lines.map((l) => l.text)).toContain("Scout can use jira: jira_update");
  expect(c.lines.at(-1)?.text).toBe("Runs on its own: every day at 6:00 (Daily scan)");
  expect(c.needs).toEqual(["example"]);
  // Only a setting with no default that the module marks required is asked for.
  expect(c.settings).toEqual([]);
});

test("a routine run as another module's agent says so, and a worker says what its host calls read", async () => {
  const c = (await listed({ gadget: { worker: { entry: "worker.ts" }, routines: { sweep: { title: "Sweep", agent: "assistant", description: "Sweeps." } } } })).get("gadget");
  expect(c?.lines.map((l) => l.text)).toEqual(["Runs its own code in the module host, which can read your tasks and your name, email and signature", "Runs on its own (Sweep) as assistant, with that agent's access"]);
});

test("a routine held to `uses` shows that scope, not the agent's whole access", async () => {
  const c = (await listed({ gadget: { routines: { sweep: { title: "Sweep", agent: "assistant", description: "Sweeps.", uses: { gmail: "read" } } } } })).get("gadget");
  expect(c?.lines.map((l) => l.text)).toEqual(["Runs on its own (Sweep) as assistant, held to gmail: read"]);
});

test("a grant of many tools lists every one, so a write after the eighth is still read", async () => {
  const tools = Array.from({ length: 9 }, (_, i) => `read_${i}`).concat("delete_everything");
  const c = (await listed({ gadget: { agents: { scout: { name: "Scout", connections: { vendor: tools } } } } })).get("gadget");
  expect(c?.lines[0]?.text).toContain("delete_everything");
});

test("a package is only a connection when it brings no agent a person gets", async () => {
  const connections = { vendor: { transport: { kind: "worker" }, tools: { read: ["list"] } } };
  const got = await listed({ plain: { connections }, worker: { connections, agents: { feed: { name: "Feed", internal: true } } }, keeper: { connections, agents: { keeper: { name: "Keeper" } } } });
  expect(["plain", "worker", "keeper"].map((n) => got.get(n)?.brings)).toEqual(["connections", "connections", "system"]);
});

test("a recipe lists its tools and web search, and its settings that must be filled; its text is plain data", async () => {
  const c = (await listed({
    gadget: {
      recipe: { uses: { gmail: "read" }, web_search: true, needs: ["gmail", "calendar?"], sample: "Three things.\u0000" },
      settings: { who: { title: "Who", required: true } },
      routines: { brief: { title: "Brief", agent: "assistant", description: "Writes a brief." } },
    },
  })).get("gadget");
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
    brings: "repeats",
  });
});
