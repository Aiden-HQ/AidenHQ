import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, probe, type HostWorld } from "../modhost-world.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

// A renewable call (a source's listen) never ends by itself: a replaced worker cancels it, so its lease keeper starts it
// again on the new worker, and the old worker can retire.
test("a renewable call on a replaced worker is cancelled, so it can start again on the new one", async () => {
  h = await hostWorld();
  const m = h.host.registry.modules.get("probe");
  if (!m) throw new Error("probe did not load");
  const listening = probe(h, [{ wait: "abort" }], { deadlineMs: 500, ref: { renew: { everyMs: 150, extendMs: 500, holds: () => true } } });
  await Bun.sleep(700);
  const dir = mkdtempSync(join(tmpdir(), "ahq-rev-"));
  writeFileSync(join(dir, "changed.js"), "export default { tools: { probe: { peek: () => ({ revision: 2 }) } } };\n");
  expect(await h.host.publish({ ...m, digest: "changed", bundle: join(dir, "changed.js") })).toEqual({ ok: true });
  expect(await listening).toEqual({ error: "cancelled", why: "its worker was replaced" });
}, 30_000);
