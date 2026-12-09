import { expect, test } from "bun:test";
import { withDefaults } from "../service/src/config.ts";
import { proposeMachines } from "../src/draft.ts";

const one = withDefaults({ name: "vm-one", address: "vm-one.test", user: "ops", key: "vm-one-key" });

test("a draft that adds, edits and removes servers comes back as one settings change", () => {
  const added = proposeMachines([{ name: "vm-one", address: "vm-one.test", user: "ops", key: "vm-one-key" }, { name: "vm-two", address: "vm-two.test", user: "ops", key: "k2" }], [one]);
  expect(added.changes).toEqual(["vm-two added"]);
  expect(added._aidenhq).toEqual({ settings_change: [{ kind: "setting", key: "servers_machines", value: expect.any(Array) }] });
  expect(proposeMachines([{ name: "vm-one", address: "vm-one.test", user: "deploy", key: "vm-one-key" }], [one]).changes).toEqual(["vm-one changed"]);
  expect(proposeMachines([], [one]).changes).toEqual(["vm-one removed"]);
});

test("a draft equal to what is saved proposes nothing, and a draft the module refuses comes back with its problems", () => {
  expect(proposeMachines([{ name: "vm-one", address: "vm-one.test", user: "ops", key: "vm-one-key" }], [one])._aidenhq).toEqual({ settings_change: [] });
  const bad = proposeMachines([{ name: "Bad Name", address: "x", user: "ops", key: "k" }], [one]);
  expect(bad.changes).toEqual([]);
  expect((bad.problems as { field: string }[])[0]?.field).toContain("servers_machines[0]");
  expect(bad._aidenhq).toBeUndefined();
});

test("an entry the validator refuses can be removed or fixed from the page, and its removal is named", () => {
  const stale = { name: "old-box", address: "Bad Address", user: "ops", key: "k" };
  expect(proposeMachines([], [stale]).changes).toEqual(["old-box removed"]);
  expect(proposeMachines([{ name: "old-box", address: "old-box.test", user: "ops", key: "k" }], [stale]).changes).toEqual(["old-box changed"]);
  expect(proposeMachines([{ name: "vm-one", address: "vm-one.test", user: "ops", key: "vm-one-key" }], [{ ...one }, { user: "ops" }]).changes).toEqual(["entry 2 removed"]);
});
