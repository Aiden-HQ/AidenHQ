import { afterEach, expect, test } from "bun:test";
import { fakeVault, OWN, orgPorts, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

let x: SettingsWorld | undefined;
afterEach(async () => {
  await x?.close();
  x = undefined;
});

async function open() {
  const vault = fakeVault();
  x = await settingsWorld({ ports: orgPorts(vault) });
  return { x, vault };
}

test("a generic save of the organisation swaps the sign-in clients, and a switch back restores the originals", async () => {
  const { x: w, vault } = await open();
  const rev = async () => (await w.s.read(w.ws, [{ kind: "setting", key: "organisation" }]))[0]?.rev ?? 0;
  const go = async (value: unknown) => w.s.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "organisation" }, value, base: await rev() }], "board");

  expect(await go("acme")).not.toHaveProperty("kind");
  expect(vault.values).toEqual({ glean_client_id: "acme-glean", jira_client_id: "acme-jira" });
  // acme to beta: beta's glean replaces acme's, and jira (not replaced) gives way to the owner's own.
  expect(await go("beta")).not.toHaveProperty("kind");
  expect(vault.values).toEqual({ glean_client_id: "beta-glean", jira_client_id: "own-jira" });
  // Back to your own apps, by a save of the empty value.
  expect(await go("")).not.toHaveProperty("kind");
  expect(vault.values).toEqual(OWN);
  // And by a reset to the default.
  await go("acme");
  expect(await go(null)).not.toHaveProperty("kind");
  expect(vault.values).toEqual(OWN);
  // An organisation the catalogue lacks is refused and changes nothing.
  expect(await go("nobody")).toMatchObject({ kind: "refused", code: "not_found" });
  expect(vault.values).toEqual(OWN);
});

test("a batch another change refuses leaves the sign-in clients alone", async () => {
  const { x: w, vault } = await open();
  const r = await w.s.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "organisation" }, value: "acme", base: 0 }, { subject: { kind: "setting", key: "model_provider" }, value: "chatgpt", base: 0 }], "board");
  expect(r).toMatchObject({ kind: "refused", code: "not_connected" });
  expect(vault.values).toEqual(OWN);
});
