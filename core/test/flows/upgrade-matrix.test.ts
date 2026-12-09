import { test } from "bun:test";
import { expectOnlyOwed, part, runPart } from "../upgrade-matrix.ts";

// The upgrade matrix's partial installs (test/upgrade-matrix.ts): the bundle in three parts, each booted with the modules it
// requires and nothing else, so every module loads and imports with most of the others off; the third with local modules.
// The whole bundle's part runs in real-modules-load.test.ts, on the boot it already makes.

for (const k of [0, 1, 2]) {
  test(`a legacy install of bundle part ${k + 1} of 3 moves to the core as it ran`, async () => {
    expectOnlyOwed(await runPart(part(k, 3), k === 2 ? { local: ["app-local", "app-local-api"] } : {}));
  }, 120_000);
}
