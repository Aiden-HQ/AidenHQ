import { expect, mock, spyOn, test } from "bun:test";
import { Refused } from "../../src/updater/manifest.ts";
import * as real from "../../src/updater/wire.ts";

// `aidenhq-updater update <release>` for a release whose assets are not published yet: the owner reads why and the command exits non-zero.
mock.module("../../src/updater/wire.ts", () => ({
  ...real,
  wire: () => ({
    verified: async () => {
      throw new Refused("release not published yet: core-2026.12.30 has no asset core-2026.12.30.json (its publishing may still be running): try again shortly");
    },
  }),
}));

test("an unpublished release is named and the update command exits non-zero", async () => {
  const { ownerVerb } = await import("../../src/updater/verbs.ts");
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await ownerVerb("update", ["core-2026.12.30"])).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("release not published yet: core-2026.12.30");
  } finally {
    err.mockRestore();
  }
});
