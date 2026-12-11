import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentId } from "../../src/kinds/index.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { expectLoadsWithout, loadWithout, officialOnly, SOURCES } from "../official-load.ts";

describe("the whole set on", () => {
  // Every official module is loaded the way the live loader loads it (the real folders, the real publish with its
  // declaration checks), so a manifest that names a skill, grant or connection of a module that is off refuses here, not
  // on an install. A load publishes some sixty modules in turn, so each world below boots one.

  let h: HostWorld;
  let refused: Record<string, string>;
  let loaded: Set<string>;
  beforeAll(async () => {
    ({ h, refused, loaded } = await loadWithout([]));
  }, 300_000);
  afterAll(async () => {
    await h.close();
  });

  test("every official module loads with the whole set on", () => {
    expect(refused).toEqual({});
    expect(loaded.has("microsoft") && loaded.has("intake") && loaded.has("chief-of-staff")).toBe(true);
  });

  test("a grant the owner saved never refuses the module whose skill needs the tool", async () => {
    const agent = AgentId.parse((await h.db.owner.pool.query("select id from core.agents where key = 'inbox-agent'")).rows[0]?.id);
    // The owner's saved list for Intake's connection lacks some of the tools its skill needs, then the module loads again.
    const subject = { kind: "grant" as const, agent, connection: "intake" };
    const cur = (await h.core.settings.read(h.ws, [subject]))[0];
    const saved = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value: ["intake_items", "intake_decide"], base: cur?.rev ?? 0 }], "board");
    if ("code" in saved) throw new Error(`${saved.code}: ${saved.why}`);
    expect(await h.host.publish(h.host.registry.modules.get("intake")!)).toEqual({ ok: true });
  });

  test("a module refused and then loaded again runs its agents again", async () => {
    const enabled = async () => (await h.db.owner.pool.query("select enabled from core.agents where key = 'inbox-agent'")).rows[0]?.enabled;
    expect(await enabled()).toBe(true);
    // What a refusal leaves: the module's agents stopped.
    await h.db.owner.pool.query("update core.agents set enabled = false where module = 'intake'");
    expect(await h.host.publish(h.host.registry.modules.get("intake")!)).toEqual({ ok: true });
    expect(await enabled()).toBe(true);
  });
});

// One module off must never refuse another: only what requires it, or needs a connection only it provides, may refuse.
test.each([
  ["microsoft", ["microsoft"]],
  ["every source", SOURCES],
])("no module is refused with %s off, and Intake and the chief of staff run", (_name, off) => expectLoadsWithout(off), 300_000);

describe("an upgrade", () => {
  // A load reads every module's new revision before any publishes, but the stored rows of a connection belong to its
  // previous revision until its owner publishes. An upgrade must still honour a tool the new manifest adds.

  // The two modules' agents list skills of engineering and tasks. These stubs carry only those skills, so the load shows
  // the real apps-platform/chief-of-staff publish order without every other module's worker.
  function skillStubs(): string {
    const root = mkdtempSync(join(tmpdir(), "ahq-skills-"));
    const modules = { engineering: ["engineering-standards", "supply-chain", "write-code"], tasks: ["delegate-work", "look-first", "owner-triage"] };
    for (const [name, skills] of Object.entries(modules)) {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, "manifest.yaml"), ["protocol: 2", "version: 1.0.0", "core: ^2.0.0", `name: ${name}`, `title: ${name}`, `description: ${name} skills for a load test.`, ""].join("\n"));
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
    const header = (name: string, extra: string[]) => ["protocol: 2", "version: 1.0.0", "core: ^2.0.0", `name: ${name}`, `title: ${name}`, `description: ${name} test module.`, ...extra, ""].join("\n");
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
});
