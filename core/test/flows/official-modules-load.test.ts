import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { AgentId } from "../../src/kinds/index.ts";
import { z } from "zod";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// Every official module is loaded the way the live loader loads it (the real folders, the real publish with its
// declaration checks), so a manifest that names a skill, grant or connection of a module that is off refuses here, not
// on an install: one module off must never refuse another.

const official = new URL("../../modules/", import.meta.url).pathname;
const Man = z.looseObject({ requires: z.array(z.string()).optional(), kind: z.string().optional(), needs: z.array(z.string()).optional() });
const SOURCES = ["slack", "google", "telegram", "whatsapp", "microsoft", "notion", "linear", "primer", "glean"];

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

// What may refuse because a module it hard-depends on is off: the modules that `requires` it (transitively), and the recipes that
// `need` a connection only it provides. Everything else is refused by a bug.
function dependents(off: string[]): Set<string> {
  const man = new Map(readdirSync(official).filter((n) => !n.includes(".")).map((n) => [n, Man.parse(Bun.YAML.parse(readFileSync(join(official, n, "manifest.yaml"), "utf8")))]));
  const out = new Set(off);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [n, m] of man) if (!out.has(n) && ((m.requires ?? []).some((r) => out.has(r)) || (m.kind === "recipe" && (m.needs ?? []).some((c) => !c.endsWith("?") && out.has(c))))) grew = !!out.add(n);
  }
  return out;
}

async function loadWithout(off: string[]) {
  const root = mkdtempSync(join(tmpdir(), "ahq-official-"));
  for (const n of readdirSync(official)) if (!n.endsWith(".md") && !n.endsWith(".json") && !off.includes(n)) cpSync(join(official, n), join(root, n), { recursive: true });
  h = await hostWorld({ dirs: { official: root } });
  return { refused: Object.fromEntries(h.host.registry.refused), loaded: new Set(h.host.registry.modules.keys()) };
}

test("every official module loads with the whole set on", async () => {
  const { refused, loaded } = await loadWithout([]);
  expect(refused).toEqual({});
  expect(loaded.has("microsoft") && loaded.has("intake") && loaded.has("chief-of-staff")).toBe(true);
}, 300_000);

for (const off of [["microsoft"], SOURCES]) {
  test(`no module is refused with ${off.length === 1 ? off[0] : "every source"} off, and Intake and the chief of staff run`, async () => {
    const { refused, loaded } = await loadWithout(off);
    const allowed = dependents(off);
    expect(Object.fromEntries(Object.entries(refused).filter(([n]) => !allowed.has(n)))).toEqual({});
    for (const m of ["intake", "chief-of-staff"]) expect(loaded.has(m)).toBe(true);
    // The agent that would have held the off module's skill holds the rest.
    const skills = (await h!.db.owner.pool.query("select skills from core.agents where key = 'assistant'")).rows[0]?.skills as string[];
    expect(skills.includes("microsoft.outlook-writes")).toBe(off.includes("microsoft") ? false : true);
  }, 300_000);
}

test("a grant the owner saved never refuses the module whose skill needs the tool", async () => {
  const { refused } = await loadWithout([]);
  expect(refused).toEqual({});
  const w = h!;
  const agent = AgentId.parse((await w.db.owner.pool.query("select id from core.agents where key = 'inbox-agent'")).rows[0]?.id);
  // The owner's saved list for Intake's connection lacks intake_rule_learn (one that predates the tool), then the module loads again.
  const subject = { kind: "grant" as const, agent, connection: "intake" };
  const cur = (await w.core.settings.read(w.ws, [subject]))[0];
  const saved = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: ["intake_items", "intake_decide"], base: cur?.rev ?? 0 }], "board");
  if ("code" in saved) throw new Error(`${saved.code}: ${saved.why}`);
  expect(await w.host.publish(w.host.registry.modules.get("intake")!)).toEqual({ ok: true });
}, 300_000);

test("a module refused and then loaded again runs its agents again", async () => {
  await loadWithout([]);
  const w = h!;
  const enabled = async () => (await w.db.owner.pool.query("select enabled from core.agents where key = 'inbox-agent'")).rows[0]?.enabled;
  expect(await enabled()).toBe(true);
  // What a refusal leaves: the module's agents stopped.
  await w.db.owner.pool.query("update core.agents set enabled = false where module = 'intake'");
  expect(await w.host.publish(w.host.registry.modules.get("intake")!)).toEqual({ ok: true });
  expect(await enabled()).toBe(true);
}, 300_000);
