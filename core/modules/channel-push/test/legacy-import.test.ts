import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { PUSH_DB } from "../src/legacy-import.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";

const here = new URL("..", import.meta.url).pathname;
let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  await h?.close();
  h = undefined;
});

async function world() {
  const dir = mkdtempSync(join(tmpdir(), "ahq-push-"));
  cpSync(here, join(dir, "channel-push"), { recursive: true, filter: (p) => !p.includes("/test") });
  mkdirSync(join(dir, "board"));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nname: board\ntitle: board\ndescription: A stand-in for the board module.\n");
  h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  if (!h.host.registry.modules.has("channel-push")) throw new Error(`channel-push did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  return h;
}

test("enrolled devices are reported dropped with the reason, every run, and carried nowhere", async () => {
  const w = await world();
  const mini = buildLegacyMini({ stores: [PUSH_DB] });
  close = () => mini.close();
  mini.insert(PUSH_DB, "device", { id: "d1", endpoint: "https://push.example/1", p256dh: "k", auth: "a", label: "Phone", created: "2026-11-01T00:00:00Z", last_ok: null });
  for (let i = 0; i < 2; i++) {
    expect(await legacyInvoke(w, "channel-push", mini.root, [PUSH_DB])).toMatchObject({ ok: true, value: { counts: {}, dropped: [{ table: "device", why: expect.stringContaining("enroll it again") }] } });
  }
});

test("an install that never enrolled a device reports nothing dropped", async () => {
  const w = await world();
  const mini = buildLegacyMini({ stores: [PUSH_DB] });
  close = () => mini.close();
  const r = await legacyInvoke(w, "channel-push", mini.root, [PUSH_DB]);
  expect(r).toMatchObject({ ok: true, value: { counts: {} } });
  expect((r as { value: { dropped?: unknown[] } }).value.dropped ?? []).toEqual([]);
});
