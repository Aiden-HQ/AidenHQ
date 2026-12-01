// The one capability rule (scripts/compiler/capabilities.ts): the control-plane powers are the pinned product's modules'
// own; every other module (a marketplace's, a local one, a fork) gets the same manifest without them, and every endpoint a
// module declares is one of its own services.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { checkCapabilities } from "../compiler/capabilities.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const mods = join(repo, "scripts/test/fixtures/mods");
const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();
const DIGEST = `x@sha256:${"a".repeat(64)}`;

/** A throwaway marketplace holding the twin, its module.yaml changed by `change`; the instance that installs it. */
function withTwin(change: (def: any) => void, modules: string[] = [], files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mkt-"));
  cpSync(join(repo, "fixtures/twin"), join(dir, "twin"), { recursive: true });
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, "twin", f, ".."), { recursive: true }); writeFileSync(join(dir, "twin", f), text); }
  const def = YAML.parse(readFileSync(join(dir, "twin/module.yaml"), "utf8"));
  change(def);
  writeFileSync(join(dir, "twin/module.yaml"), YAML.stringify(def));
  writeFileSync(join(dir, "marketplace.json"), JSON.stringify({ name: "acme", owner: { name: "Acme" }, plugins: [{ name: "twin", source: "./twin" }] }));
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "twin");
  const inst = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core", ...modules, "twin@acme"], marketplaces: [{ name: "acme", source: { source: "url", url: dir }, sha: git(dir, "rev-parse", "HEAD") }], settings: { timezone: "UTC", owner_name: "Sam", owner_email: "me@example.com" } }));
  mkdirSync(join(inst, "agents"));
  return { inst, fetch: { cacheDir: mkdtempSync(join(tmpdir(), "sources-")), parse: (t: string) => YAML.parse(t) } };
}
const compileTwin = (change: (def: any) => void, modules?: string[], product = mods, files?: Record<string, string>) => {
  const t = withTwin(change, modules, files);
  return compile(product, t.inst, { fetch: t.fetch });
};

test("every control-plane power is refused to a module outside the product and allowed to a product one", () => {
  const powers = [
    { privileged: ["reviewer"] },
    { codehost: { ops: ["merge"] } },
    { check_jobs: { x: {} } },
    { board_env: { A: "b" } },
    { checks: [{ id: "x", at: "write.filed", kinds: ["github.push"] }] },
    { providers: { reviewer: {} } },
    { providers: { models: [{}] } },
    { providers: { channel: {} } },
    { roles: { requests: ["kernel.apply"] } },
    { roles: { requests: ["kernel.fleet-admin?"] } },
    { connections: { c: { tools: { read: [], write: [], destructive: ["d"], unreviewed: ["d"] } } } },
    { connections: { c: { tools: { read: [], write: [], destructive: ["d"], owner: { d: "on" } } } } },
    { connections: { c: { returns: "trusted" } } },
    { writes: { k: { floor: 0 } } },
    { prompts: [{ id: "p", file: "prompts/p.md" }] },
    { prompts: [{ id: "p", file: "prompts/p.md", when: { fields: { module: "core" } } }] },
    { default_grants: [{ tools: ["c.t"] }] },
  ];
  for (const def of powers) {
    assert.throws(() => checkCapabilities("acme", def, false), /is the product's own/, JSON.stringify(def));
    assert.doesNotThrow(() => checkCapabilities("acme", def, true));
  }
});

test("ordinary powers stay open", () => {
  checkCapabilities("acme", {
    connections: { c: { returns: "untrusted", model_as_caller: true, tools: { read: ["r"], write: ["w"], destructive: ["d"], owner: { d: "off" } } } },
    services: { run: { api: { image: DIGEST } } },
    secrets: { generated: ["acme_key"] },
    settings: { mode: { title: "Mode", default: "a" } },
    providers: { engine: [{}], executor: {}, jobtools: {}, board: {} },
    writes: { k: { floor: 1 } },
    roles: { requests: ["kernel.tasks", "kernel.settings", "kernel.wake", "kernel.facts", "kernel.events", "kernel.owner-notice", "kernel.cp-read", "kernel.memory", "kernel.board-writer"] },
    prompts: [{ id: "p", file: "prompts/p.md", when: { fields: { module: "acme" } } }],
    default_grants: [{ when: { fields: { module: "acme" } }, tools: ["c.r"] }],
  }, false);
});

test("a marketplace module that requests a control-plane power fails compile, even trusted; the plain twin compiles", () => {
  assert.throws(() => compileTwin((d) => Object.assign(d, { isolation: "trusted", roles: { requests: ["kernel.apply"] } })), /module twin: roles.requests: kernel.apply is the product's own/);
  assert.equal(compileTwin(() => {}).engines.twin.module, "twin");
});

test("a power a setting would turn on: the manifest is checked as compiled, and what it hands out is literal", () => {
  // A literal own-module selector is open; the same through a setting is refused (its attach would read the raw text).
  const own = (d: any) => Object.assign(d, { prompts: [{ id: "p", file: "prompts/p.md", when: { fields: { module: "twin" } } }] });
  assert.ok(compileTwin(own, [], mods, { "prompts/p.md": "Be brief.\n" }));
  assert.throws(() => compileTwin((d) => Object.assign(d, { settings: { mode: { title: "Mode", default: "trusted" } }, isolation: "trusted", services: { run: { api: { image: DIGEST } } }, connections: { twin_c: { url: "http://api:1/mcp", auth: "twin_service_key", returns: "${settings.mode}", tools: { read: ["get"], write: [] } } } })), /connections.twin_c.returns: trusted is the product's own/);
  // A prompt kept on its own agents only while the setting names the module itself.
  const prompt = (who: string) => (d: any) => Object.assign(d, { settings: { who: { title: "Who", default: who } }, prompts: [{ id: "p", file: "prompts/p.md", when: { fields: { module: "${settings.who}" } } }] });
  const files = { "prompts/p.md": "Be brief.\n" };
  assert.throws(() => compileTwin(prompt("core"), [], mods, files), /module twin: what it hands out is literal outside the product/, "a selector is never a setting");
});

test("a local module that requests a control-plane power fails compile with the capability message", () => {
  const inst = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core"], settings: { timezone: "UTC", owner_name: "Sam", owner_email: "me@example.com" } }));
  mkdirSync(join(inst, "agents"));
  mkdirSync(join(inst, "modules/acme"), { recursive: true });
  writeFileSync(join(inst, "modules/acme/module.yaml"), YAML.stringify({ name: "acme", description: "x", privileged: ["git-credential"] }));
  assert.throws(() => compile(mods, inst), /module acme: privileged is the product's own/);
});

test("a module outside the product may not declare a role a product module declares", () => {
  assert.throws(() => compileTwin((d) => Object.assign(d, { roles: { declares: [{ id: "fx-role", description: "x" }] } })), /role fx-role is declared by the product's prodrole/);
});

test("a module's endpoints are its own services: never another module's, an address or localhost", () => {
  const twin = (url: string, extra: object = {}) => (d: any) => Object.assign(d, {
    isolation: "trusted", services: { run: { api: { image: DIGEST } } },
    connections: { twin_c: { url, auth: "twin_service_key", tools: { read: ["get"], write: [] } } }, ...extra,
  });
  for (const ok of ["http://api:8080/mcp", "http://twin-api:8080/mcp"]) assert.ok(compileTwin(twin(ok), ["a"]), ok);
  for (const bad of ["http://a-mcp:1/mcp", "http://127.0.0.1:3100/mcp", "http://localhost:3120/x", "https://api:8080/mcp"]) {
    assert.throws(() => compileTwin(twin(bad), ["a"]), /connection twin_c: url must be one of twin's own services/, bad);
  }
  const jobcap = { jobcaps: [{ id: "twin-read", connection: "twin_c", tools: "read", read_url: "http://a-mcp:1/mcp", read_secret: "twin_mcp_token" }] };
  assert.throws(() => compileTwin(twin("http://api:8080/mcp", jobcap), ["a"]), /jobcaps.twin-read.read_url must be one of twin's own services/);
  // A service named like another module's: the kernel resolves the name by label, so it would take that module's traffic.
  assert.throws(() => compileTwin((d) => Object.assign(d, { isolation: "trusted", services: { run: { "a-mcp": { image: DIGEST } } } }), ["a"]), /the service name a-mcp is already module a's/);
});

test("a service a module declares but doesn't run keeps its names: another module's running service can't answer to them", () => {
  assert.throws(() => compileTwin((d) => Object.assign(d, { isolation: "trusted", settings: { mode: { title: "Mode", default: "off" } }, services: { run: { "a-mcp": { image: DIGEST, when: { mode: "on" } } } } }), ["a"]), /the service name a-mcp is already module a's/);
});

test("outside the product, what a module hands its agents is literal: a setting can't widen a grant unseen", () => {
  const agent = (grant: string) => (d: any) => Object.assign(d, { settings: { level: { title: "Level", default: "read" } }, agents: { helper: { connections: { tasks: grant } } } });
  assert.throws(() => compileTwin(agent("${settings.level}")), /module twin: what it hands out is literal outside the product/);
});

test("one agent holds kernel.ops-key: a second holder fails compile", () => {
  const holders = (d: any) => Object.assign(d, { isolation: "trusted", roles: { requests: ["kernel.ops-key"] }, agents: { scan1: { name: "Scan1", description: "A scanner.", title: "Scanner", roles: ["kernel.ops-key"] }, scan2: { name: "Scan2", description: "A scanner.", title: "Scanner", roles: ["kernel.ops-key"] } } });
  const handbook = (n: string) => `${n} handbook\n`;
  assert.throws(() => compileTwin(holders, [], mods, { "agents/scan1/AGENTS.md": handbook("Scan1"), "agents/scan2/AGENTS.md": handbook("Scan2") }), /only one agent may hold kernel.ops-key/);
});
