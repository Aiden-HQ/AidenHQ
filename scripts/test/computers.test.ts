// Agent computers: what the launcher is told about the one image, and the retired `image:`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile, defaultComputersMax, grantEntry } from "../modules.ts";
import { COMPUTER_CONTEXTS, COMPUTER_DIR, CONTEXT_SKIP, computersConfig, imageTag, retireImages, validateImages } from "../computers.ts";
import { BUNDLE } from "./bundle.ts";

const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
function inst(overrides, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE], settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "o@x", product_repo: "acme/aidenhq", ...extra }, overrides }));
  mkdirSync(join(dir, "agents"));
  return dir;
}

test("the launcher learns the one image's tag and the connections it may reach; computer: true is a crew agent's switch", () => {
  const r = compile(product, inst({ agents: { assistant: { computer: true } } }));
  assert.equal(r.paperclip.agents.assistant.computer, true);
  const c = computersConfig(r.paperclip, product);
  // One image, always named: every box runs it, the claude box too, and apps-mcp renders in it.
  assert.match(c.image, /^aidenhq\/computer:[0-9a-f]{12}$/);
  assert.equal(computersConfig(compile(product, inst({})).paperclip, product).image, c.image);
  assert.deepEqual(Object.keys(c.contexts).sort(), ["app-starter", "code-review-recipe", "design-eval", "design-system"]);
  // Agent jobs' computers (`max`) and check jobs' own (`checks`, a constant 32): the kernel admits each kind against its own, the launcher keeps both.
  assert.equal(r.computersMax, defaultComputersMax());
  assert.deepEqual([computersConfig(r.paperclip, product, r.computersMax, r.checkComputersMax).max, r.checkComputersMax], [r.computersMax, 32]);
  // Unset, the pool follows the smaller of one box per 1.5 GB of RAM and the host's usable vCPUs (4 to 64); a setting wins.
  const GB = 2 ** 30;
  assert.deepEqual([1, 8, 16, 32, 64, 128].map((g) => defaultComputersMax(g * GB, 64)), [4, 5, 10, 21, 42, 64]);
  assert.deepEqual([8, 16, 23, 64].map((g) => defaultComputersMax(g * GB, 8)), [5, 8, 8, 8]);
  assert.equal(compile(product, inst({}, { computers_max: 7 })).computersMax, 7);
  // A profile is compiled into the grants entry the kernel freezes into each job (crew unless the agent says otherwise).
  assert.equal(grantEntry("assistant", r.paperclip.agents.assistant, r.paperclip.routines).profile, "crew");
  const eng = compile(product, inst({}));
  eng.paperclip.agents.assistant.profile = "engineer";
  assert.equal(grantEntry("assistant", eng.paperclip.agents.assistant, eng.paperclip.routines).profile, "engineer");
  // The retired `image:` upgrades in place with a warning naming the edit: a crew agent's is `computer: true`, an Engineer's goes.
  const old = compile(product, inst({ agents: { assistant: { image: "agent-base" } } }));
  assert.equal(old.paperclip.agents.assistant.computer, true);
  assert.equal(old.paperclip.agents.assistant.image, undefined);
  assert.ok(old.warnings.some((w: string) => /agents\.assistant\.image is retired.*computer: true/.test(w)), old.warnings.join("\n"));
  const agents = { e: { image: "engineer", profile: "engineer" } as Record<string, unknown> }, warned: string[] = [];
  retireImages(agents, (w) => warned.push(w));
  assert.deepEqual([agents.e, warned.length], [{ profile: "engineer" }, 1]);
  assert.match(warned[0]!, /delete the line/);
  // An explicit `computer:` (an override's) wins over a module's old `image:`; an override's `image: null` (it switched the section
  // off) turns off a module's `computer: true`.
  const kept = { d: { image: "agent-base", computer: false } as Record<string, unknown> };
  retireImages(kept, () => {});
  assert.deepEqual(kept.d, { computer: false });
  assert.equal(compile(product, inst({ agents: { "ui-designer": { image: null } } })).paperclip.agents["ui-designer"].computer, false);
  // `computer:` is a crew agent's alone.
  assert.throws(() => validateImages({ x: { computer: true, profile: "engineer" } }), /computer: true is for a crew agent/);
  // No URL or secret reaches the launcher: every connection goes through the kernel's proxy, tasks included.
  assert.deepEqual(c.connections.apps, { tool_timeout_sec: 600 });
  assert.deepEqual(c.connections.paperclip_tasks, { tool_timeout_sec: 300 });
});

test("an image tag hashes a context's pinned source, not a contributor's local install or build output", (t) => {
  // A scratch product checkout holding the image folder and its named contexts. The starter's `.dockerignore` lists exactly
  // `CONTEXT_SKIP`, so a tested checkout (`bun install`, `bun run build`, screenshots) builds the same image and tag as a
  // clean one: the image carries the pinned source, never the local artifacts.
  const dir = mkdtempSync(join(tmpdir(), "product-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (p: string, text: string) => { const f = join(dir, p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
  for (const ctx of Object.values(COMPUTER_CONTEXTS)) put(`${ctx}/source.ts`, `export const ctx = "${ctx}";\n`);
  put(`${COMPUTER_DIR}/Dockerfile`, "FROM scratch\n");
  const clean = imageTag(dir);
  // The starter's `.dockerignore` and `CONTEXT_SKIP` name the same files (at any depth), so the build and the tag agree on them.
  const ignore = readFileSync(join(product, "modules/apps-platform/starter/.dockerignore"), "utf8").split("\n").filter((l) => l && !l.startsWith("#")).sort();
  assert.deepEqual([...CONTEXT_SKIP].sort(), ignore);
  for (const n of CONTEXT_SKIP) put(`modules/apps-platform/starter/${n}/artifact`, "built here\n");
  assert.equal(imageTag(dir), clean);
  // A source change still moves the tag (the starter and the design system share the skip list).
  put("modules/apps-platform/starter/source.ts", 'export const changed = true;\n');
  assert.notEqual(imageTag(dir), clean);
});
