import { afterAll, beforeAll, expect, test } from "bun:test";
import { AgentId } from "../../src/kinds/index.ts";
import type { HostWorld } from "../modhost-world.ts";
import { loadWithout } from "../official-load.ts";

// Every official module is loaded the way the live loader loads it (the real folders, the real publish with its
// declaration checks), so a manifest that names a skill, grant or connection of a module that is off refuses here, not
// on an install. The runs with a module off are official-modules-load-microsoft-off and -sources-off: a load publishes
// some sixty modules in turn, so each file boots one and bun shards them.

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
  // The owner's saved list for Intake's connection lacks intake_rule_learn (one that predates the tool), then the module loads again.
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
