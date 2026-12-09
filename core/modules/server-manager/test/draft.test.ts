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

test("a saved entry the module refuses is kept unless the owner chooses to remove it, and removing it is named", () => {
  const keep = { name: "vm-one", address: "vm-one.test", user: "ops", key: "vm-one-key" };
  const stale = { name: "old-box", address: "Bad Address", user: "ops", key: "k" };
  const refused = proposeMachines([{ ...keep, user: "deploy" }], [keep, stale]);
  expect(refused.changes).toEqual([]);
  expect((refused.problems as { field: string }[])[0]?.field).toContain("servers_machines[1]");
  expect(proposeMachines([keep], [keep, stale], true).changes).toEqual(["old-box removed (it was refused)"]);
  expect(proposeMachines([keep], [keep, null, stale], true).changes).toEqual(["entry 2 removed (it was refused)", "old-box removed (it was refused)"]);
});

test("a saved value that is no list is refused whole until the owner chooses to remove it", () => {
  const keep = { name: "vm-one", address: "vm-one.test", user: "ops", key: "vm-one-key" };
  expect(proposeMachines([keep], { oops: true }).changes).toEqual([]);
  expect(proposeMachines([keep], { oops: true }, true).changes).toEqual(["vm-one added", "the saved list removed (it was refused)"]);
  expect(proposeMachines([], "nonsense", true).changes).toEqual(["the saved list removed (it was refused)"]);
});
