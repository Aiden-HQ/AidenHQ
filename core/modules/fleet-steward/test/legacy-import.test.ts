import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { STATE_FILE } from "../src/legacy-import.ts";

// Only the module and the ones it names: the import runs in the Steward's own worker slot, whatever else is installed.
const modules = new URL("../../", import.meta.url).pathname;
const real = mkdtempSync(join(tmpdir(), "ahq-steward-"));
for (const name of ["fleet-steward", "chief-of-staff", "tasks"]) cpSync(join(modules, name), join(real, name), { recursive: true, filter: (p) => !p.includes("/test") });

// Each test imports from its own folder into the one booted host and stages the same worker slot, so they run one at a time.
let h: HostWorld | undefined;
beforeAll(async () => {
  h = await hostWorld({ dirs: { official: real } });
  if (!h.host.registry.modules.has("fleet-steward")) throw new Error(`fleet-steward did not load: ${JSON.stringify([...h.host.registry.refused])}`);
}, 120_000);
afterAll(async () => {
  await h?.close();
});

test.serial("the legacy Steward's state reports each record dropped with why, the same on a re-import", async () => {
  if (!h) throw new Error("no world");
  const root = mkdtempSync(join(tmpdir(), "legacy-steward-"));
  mkdirSync(dirname(join(root, STATE_FILE)), { recursive: true });
  writeFileSync(join(root, STATE_FILE), JSON.stringify({ detector: { "stuck:#12": {} }, alerts: [], hasOwnProperty: 1 }));
  for (let i = 0; i < 2; i++) {
    const r = await legacyInvoke(h, "fleet-steward", root, [STATE_FILE]);
    expect(r).toMatchObject({
      ok: true,
      value: { counts: {}, dropped: [{ table: "alerts", why: expect.stringContaining("monitoring") }, { table: "detector", why: expect.stringContaining("fleet_status") }, { table: "hasOwnProperty", why: "a record the new Steward does not read" }] },
    });
  }
});

test.serial("a Steward state that is not a record stops the import instead of reading as empty", async () => {
  if (!h) throw new Error("no world");
  const root = mkdtempSync(join(tmpdir(), "legacy-steward-"));
  mkdirSync(dirname(join(root, STATE_FILE)), { recursive: true });
  writeFileSync(join(root, STATE_FILE), "[1]");
  expect(await legacyInvoke(h, "fleet-steward", root, [STATE_FILE])).toMatchObject({ error: "failed", why: expect.stringContaining("not a JSON object") });
});
