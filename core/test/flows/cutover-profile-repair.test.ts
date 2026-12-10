import { afterEach, expect, test } from "bun:test";
import { repairOwnerProfile } from "../../src/cutover/index.ts";
import { settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

// An install that crossed before the import carried the owner's profile: its next start merges the instance repository's profile
// into the core's `owner_profile`, per decision line, behind what was recorded since, once.

let w: SettingsWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const INSTANCE = "Host notes.\n\n## Owner decisions\n\n- Ship on Fridays only. (2026-11-01)\n- Releases wait for the owner. (2026-11-02)\n- No new vendors. (2026-11-03)\n";
const SINCE = "## Owner decisions\n\n- Kernel updates need no ask. (2026-12-09)\n";

async function open(held: string, crossed = true) {
  w = await settingsWorld();
  const world = w;
  if (crossed) await world.q("insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition) values ($1, 'import:cutover-gate', 'core', 'cutover-gate', 'imported')", [world.ws]);
  if (held) {
    const [cur] = await world.s.read(world.ws, [{ kind: "setting", key: "owner_profile" }]);
    await world.s.save(world.ws, { changes: [{ subject: { kind: "setting", key: "owner_profile" }, value: held, base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "board" });
  }
  const logs: string[] = [];
  const run = (instanceProfile: () => Promise<string> = async () => INSTANCE) => repairOwnerProfile({ store: world.core.store, settings: world.s, ws: world.ws, instanceProfile, log: (m) => logs.push(m) });
  return { world, run, logs, profile: async () => String(await world.value("owner_profile")) };
}

test("the instance's decisions are merged behind the one recorded since, once, and a later change is never undone", async () => {
  const x = await open(SINCE);
  expect(await x.run()).toBe("added");
  const lines = (await x.profile()).split("\n").filter((l) => l.startsWith("- "));
  expect(lines).toEqual(["- Ship on Fridays only. (2026-11-01)", "- Releases wait for the owner. (2026-11-02)", "- No new vendors. (2026-11-03)", "- Kernel updates need no ask. (2026-12-09)"]);
  expect(await x.profile()).toContain("Host notes.");
  expect((await x.world.q("select via from core.revisions order by seq desc limit 1"))[0].via).toBe("import");
  // The owner replaces one: the repair has run, and does not bring the old line back.
  const [cur] = await x.world.s.read(x.world.ws, [{ kind: "setting", key: "owner_profile" }]);
  const replaced = String(cur?.value).replace("- No new vendors. (2026-11-03)\n", "");
  await x.world.s.save(x.world.ws, { changes: [{ subject: { kind: "setting", key: "owner_profile" }, value: replaced, base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "board" });
  expect(await x.run()).toBe("done");
  expect(await x.profile()).toBe(replaced);
});

test("a decision already there, dated or not, is not added again, and nothing is written when nothing is missing", async () => {
  const x = await open("Mine.\n\n## Owner decisions\n\n- Releases wait for the owner.\n- Ship on Fridays only. (2026-11-01)\n- No new vendors. (2026-11-03)\n");
  const rev = await x.world.rev("setting:owner_profile");
  expect(await x.run()).toBe("done");
  expect(await x.world.rev("setting:owner_profile")).toBe(rev);
  expect(await x.profile()).not.toContain("Host notes.");
});

test("an unreachable instance repository is tried again at the next start, and a refused merge is told in the report", async () => {
  const x = await open(SINCE);
  expect(await x.run(async () => Promise.reject(new Error("offline")))).toBe("unreachable");
  expect(x.logs.join(" ")).toContain("offline");
  expect(await x.profile()).toBe(SINCE);
  const big = `## Owner decisions\n\n${Array.from({ length: 400 }, (_, i) => `- Decision number ${i} ${"x".repeat(60)}`).join("\n")}\n`;
  expect(await x.run(async () => big)).toBe("refused");
  expect((await x.world.q("select why from cutover.report where kind = 'setting' and ref = 'owner_profile'"))[0].why).toContain("repair refused");
  // Not marked done: the next start tries again, and a good profile then clears the row.
  expect(await x.run()).toBe("added");
  expect(await x.world.q("select 1 from cutover.report where kind = 'setting' and ref = 'owner_profile'")).toEqual([]);
});

test("an install that never crossed, and an instance with no profile, are left alone", async () => {
  const fresh = await open(SINCE, false);
  expect(await fresh.run()).toBe("not_cutover");
  expect(await fresh.profile()).toBe(SINCE);
  await w?.close();
  const bare = await open(SINCE);
  expect(await bare.run(async () => "")).toBe("done");
  expect(await bare.profile()).toBe(SINCE);
});

test("an empty core profile takes the instance's whole profile", async () => {
  const x = await open("");
  expect(await x.run()).toBe("added");
  expect(await x.profile()).toBe(INSTANCE);
});
