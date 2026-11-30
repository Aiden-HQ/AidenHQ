// Agent computers: what the launcher is told and which agents may name an image.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile, defaultComputersMax, grantEntry } from "../modules.ts";
import { CONTEXT_SKIP, computersConfig, imageTags, validateImages } from "../computers.ts";
import { BUNDLE } from "./bundle.ts";

const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
function inst(overrides, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE], settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "o@x", product_repo: "acme/aidenhq", ...extra }, overrides }));
  mkdirSync(join(dir, "agents"));
  return dir;
}

test("the instance switches one agent on; the launcher learns the image tag and the connections it may reach", () => {
  const r = compile(product, inst({ agents: { assistant: { image: "agent-base" } } }));
  assert.equal(r.paperclip.agents.assistant.image, "agent-base");
  const c = computersConfig(r.paperclip, product);
  assert.match(c.images["agent-base"], /^aidenhq\/computer-agent-base:[0-9a-f]{12}$/);
  // The browser image is always built (apps-mcp renders in it), and agents can't name it.
  assert.match(c.images.browser, /^aidenhq\/computer-browser:[0-9a-f]{12}$/);
  assert.match(computersConfig(compile(product, inst({})).paperclip, product).images.browser, /^aidenhq\/computer-browser:/);
  // The claude box runs the pinned `claude` from agent-base: a fresh install with models-claude enabled builds it though no agent
  // names a computer image (otherwise "Sign in with Claude" fails with "no computer image agent-base").
  const claude = compile(product, inst({}));
  assert.match(computersConfig(claude.paperclip, product, claude.computersMax, claude.checkComputersMax, Object.keys(claude.providers)).images["agent-base"], /^aidenhq\/computer-agent-base:/);
  // With no agent naming an image and Claude off, agent-base is not built: the provider is what pulls it in.
  const bare = { agents: { assistant: {} }, mcp_servers: {} };
  assert.equal(computersConfig(bare, product, 12, 32, ["openrouter"]).images["agent-base"], undefined);
  assert.match(computersConfig(bare, product, 12, 32, ["claude"]).images["agent-base"], /^aidenhq\/computer-agent-base:/);
  // Agent jobs' computers (`max`) and check jobs' own (`checks`, a constant 32): the kernel admits each kind against its own, the launcher keeps both.
  assert.equal(r.computersMax, defaultComputersMax());
  assert.deepEqual([computersConfig(r.paperclip, product, r.computersMax, r.checkComputersMax).max, r.checkComputersMax], [r.computersMax, 32]);
  // Unset, the pool follows the host's RAM (one box per 1.5 GB, 4 to 64); a setting wins.
  const GB = 2 ** 30;
  assert.deepEqual([1, 8, 16, 32, 64, 128].map((g) => defaultComputersMax(g * GB)), [4, 5, 10, 21, 42, 64]);
  assert.equal(compile(product, inst({}, { computers_max: 7 })).computersMax, 7);
  // A profile is compiled into the grants entry the kernel freezes into each job (crew unless the agent says otherwise).
  assert.equal(grantEntry("assistant", r.paperclip.agents.assistant, r.paperclip.routines).profile, "crew");
  const eng = compile(product, inst({ agents: { assistant: { image: "agent-base" } } }));
  eng.paperclip.agents.assistant.profile = "engineer";
  assert.equal(grantEntry("assistant", eng.paperclip.agents.assistant, eng.paperclip.routines).profile, "engineer");
  assert.throws(() => validateImages({ x: { image: "browser" } }), /image must be one of agent-base, engineer/);
  // No URL or secret reaches the launcher: every connection goes through the kernel's proxy, tasks included.
  assert.deepEqual(c.connections.apps, { tool_timeout_sec: 600 });
  assert.deepEqual(c.connections.paperclip_tasks, { tool_timeout_sec: 300 });
});

test("an image tag hashes a context's pinned source, not a contributor's local install or build output", (t) => {
  // A scratch product checkout holding agent-base and its three named contexts. The starter's `.dockerignore` lists exactly
  // `CONTEXT_SKIP`, so a tested checkout (`bun install`, `bun run build`, screenshots) builds the same image and tag as a
  // clean one: the image carries the pinned source, never the local artifacts.
  const dir = mkdtempSync(join(tmpdir(), "product-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (p: string, text: string) => { const f = join(dir, p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
  for (const ctx of ["modules/apps-platform/design-system", "modules/apps-platform/starter", "modules/design/eval"]) put(`${ctx}/source.ts`, `export const ctx = "${ctx}";\n`);
  put("services/computer/images/browser/Dockerfile", "FROM scratch\n");
  put("services/computer/images/agent-base/Dockerfile", "FROM scratch\n");
  const clean = imageTags(dir, ["agent-base"])["agent-base"];
  // The starter's `.dockerignore` and `CONTEXT_SKIP` name the same files (at any depth), so the build and the tag agree on them.
  const ignore = readFileSync(join(product, "modules/apps-platform/starter/.dockerignore"), "utf8").split("\n").filter((l) => l && !l.startsWith("#")).sort();
  assert.deepEqual([...CONTEXT_SKIP].sort(), ignore);
  for (const n of CONTEXT_SKIP) put(`modules/apps-platform/starter/${n}/artifact`, "built here\n");
  assert.equal(imageTags(dir, ["agent-base"])["agent-base"], clean);
  // A source change still moves the tag (the starter and the design system share the skip list).
  put("modules/apps-platform/starter/source.ts", 'export const changed = true;\n');
  assert.notEqual(imageTags(dir, ["agent-base"])["agent-base"], clean);
});
