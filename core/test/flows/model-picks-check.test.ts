import { afterEach, expect, test } from "bun:test";
import type { Change } from "../../src/settings/index.ts";
import { settingsWorld, type SettingsWorld } from "../settings-fixture.ts";

let w: SettingsWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const set = (value: unknown, base: number): Change => ({ subject: { kind: "setting", key: "model_picks" }, value, base });

test("model_picks takes only what the gateway reads: a malformed pick is refused before it can stop every role", async () => {
  const x = (w = await settingsWorld());
  const save = async (value: unknown) => {
    const base = Number((await x.s.read(x.ws, [{ kind: "setting", key: "model_picks" }]))[0]?.rev ?? 0);
    return x.s.ownerSave(x.ws, x.ownerId, [set(value, base)], "board");
  };
  expect(await save({ openrouter: { chat: "my-model" } })).toMatchObject({ kind: "refused", code: "invalid" });
  expect(await save({ openrouter: { reviewer: { model: "m", effort: "" } } })).toMatchObject({ kind: "refused", code: "invalid" });
  expect(await save({ openrouter: { checker: { model: "custom/or-pick", effort: "low" } } })).toMatchObject({ revision: expect.any(String) });
});
