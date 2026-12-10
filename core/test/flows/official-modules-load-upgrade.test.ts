import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HostWorld } from "../modhost-world.ts";
import { hostWorld } from "../modhost-world.ts";
import { officialOnly } from "../official-load.ts";

// A load reads every module's new revision before any publishes, but the stored rows of a connection belong to its
// previous revision until its owner publishes. An upgrade must still honour a tool the new manifest adds.

// The two modules' agents list skills of engineering and tasks. These stubs carry only those skills, so the load shows
// the real apps-platform/chief-of-staff publish order without every other module's worker.
function skillStubs(): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-skills-"));
  const modules = { engineering: ["engineering-standards", "supply-chain", "write-code"], tasks: ["delegate-work", "look-first", "owner-triage"] };
  for (const [name, skills] of Object.entries(modules)) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "manifest.yaml"), ["protocol: 2", "version: 1.0.0", "core: ^1.0.0", `name: ${name}`, `title: ${name}`, `description: ${name} skills for a load test.`, ""].join("\n"));
    for (const skill of skills) {
      mkdirSync(join(root, name, "skills", skill), { recursive: true });
      writeFileSync(join(root, name, "skills", skill, "SKILL.md"), `---\ndescription: ${name} ${skill} for a load test.\n---\n`);
    }
  }
  return root;
}

let h: HostWorld;
beforeAll(async () => {
  h = await hostWorld({ dirs: { official: officialOnly(["apps-platform", "chief-of-staff"]), local: skillStubs() } });
}, 180_000);
afterAll(async () => {
  await h?.close();
}, 30_000);

test("an upgrade loads chief-of-staff when the apps connection's new revision adds source_export", async () => {
  const [chief] = await h.q("select id from core.agents where key = 'chief-of-staff'");
  if (!chief) throw new Error("no chief-of-staff agent");
  const agent = String(chief.id);
  // What the previous revision carried: no source_export tool or grant for it.
  expect(await h.q("select tool from core.tools where connection = 'apps' and tool = 'source_export'")).toEqual([{ tool: "source_export" }]);
  await h.q("delete from core.tools where connection = 'apps' and tool = 'source_export'");
  await h.q("delete from core.grants where connection = 'apps' and tool = 'source_export'");
  await h.q("update core.grant_seeds set tools = array_remove(tools, 'source_export') where connection = 'apps'");

  const again = await h.restart();
  try {
    expect(Object.fromEntries(again.modules?.registry.refused ?? [])).toEqual({});
    expect(again.modules?.registry.modules.has("chief-of-staff")).toBe(true);
    // The agent holds the tool the new manifest adds, seeded while apps-platform publishes after it.
    expect(await h.q("select tool from core.grants where agent_id = $1 and connection = 'apps'", [agent])).toContainEqual({ tool: "source_export" });
  } finally {
    await again.close();
  }
}, 60_000);

test("a consumer whose required connection's provider fails after it publishes is refused once admission is final", async () => {
  const official = officialOnly([]);
  const local = officialOnly([]);
  const write = (module: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(local, module, dirname(path)), { recursive: true });
      writeFileSync(join(local, module, path), text);
    }
  };
  const header = (name: string, extra: string[]) => ["protocol: 2", "version: 1.0.0", "core: ^1.0.0", `name: ${name}`, `title: ${name}`, `description: ${name} test module.`, ...extra, ""].join("\n");
  // A cycle: alpha requires zeta's connection, while zeta's agent reports to alpha's. Alpha publishes first and reads
  // zeta's prospective manifest; zeta then fails its own publish, so alpha's required connection is left unmade.
  write("alpha", {
    "manifest.yaml": header("alpha", ["agents:", "  alpha-bot:", "    name: Alpha", "    connections:", "      vendor: [echo]"]),
    "agents/alpha-bot/AGENTS.md": "You test a required connection.\n",
  });
  write("zeta", {
    "manifest.yaml": header("zeta", [
      "connections:",
      "  vendor:",
      "    transport: { kind: http, base: \"https://example.com/api\", auth: none }",
      "    tools:",
      "      read: [echo]",
      "agents:",
      "  zeta-bot:",
      "    name: Zeta",
      "    reports_to: alpha-bot",
    ]),
  });
  const consumerWorld = await hostWorld({ dirs: { official, local } });
  try {
    expect(consumerWorld.host.registry.refused.get("zeta")).toContain("agent zeta-bot's handbook: add agents/zeta-bot/AGENTS.md");
    expect(consumerWorld.host.registry.refused.get("alpha")).toContain("agent alpha-bot is granted vendor, which no loaded module declares");
    expect(consumerWorld.host.registry.modules.has("alpha")).toBe(false);
  } finally {
    await consumerWorld.close();
  }
}, 60_000);
