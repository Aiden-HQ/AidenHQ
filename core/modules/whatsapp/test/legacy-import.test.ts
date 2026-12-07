import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { WHATSAPP_DB as DB } from "../src/legacy-import.ts";

let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  await h?.close();
  h = undefined;
});

// The real whatsapp module beside a stand-in for the board it requires.
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-whatsapp-"));
  cpSync(new URL("..", import.meta.url).pathname, join(dir, "whatsapp"), { recursive: true, filter: (p) => !p.includes("/test") && !p.includes("/adapter") });
  mkdirSync(join(dir, "board"));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nname: board\ntitle: board\ndescription: A stand-in for the board module.\n");
  return dir;
}

function legacy() {
  const mini = buildLegacyMini({ stores: [DB] });
  close = () => mini.close();
  const at = Date.parse("2026-12-01T10:00:00Z");
  mini.insert(DB, "chat", { jid: "1@s.whatsapp.net", name: "Dana", kind: "dm" });
  mini.insert(DB, "message", { chat: "1@s.whatsapp.net", id: "m1", sender: "1@s.whatsapp.net", from_me: 0, ts: at, text: "hi" });
  mini.insert(DB, "outbox", { target: "owner", payload: "{}", created_at: at, dead: 0 });
  mini.insert(DB, "outbox", { target: "kernel", payload: "{}", created_at: at, dead: 1 });
  mini.insert(DB, "writes", { id: "a", state: "sending", chat: "1@s.whatsapp.net", at });
  mini.insert(DB, "writes", { id: "b", state: "failed", chat: "1@s.whatsapp.net", at });
  return mini;
}

type Out = { ok: boolean; value: { counts: Record<string, number>; cursors?: unknown[]; dropped: { table: string }[]; obligations: { state: string; key: string }[] } };
const run = (x: HostWorld, rootDir: string) =>
  x.host.workers.invoke("whatsapp", "legacy_import:whatsapp", { files: [{ rel: DB, path: join(rootDir, DB) }], idmap: { tasks: {}, agents: {} } }, 20_000) as Promise<Out>;

test("legacy state imports and re-imports idempotently", async () => {
  h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000 });
  if (h.host.registry.refused.size) throw new Error(`whatsapp did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  const mini = legacy();
  const first = await run(h, mini.root);
  expect(first.ok).toBe(true);
  // Nothing is carried (the new module has no table of its own); the owed work is reported once, keyed.
  expect(first.value.counts).toEqual({});
  expect(first.value.obligations.map((o) => o.state).sort()).toEqual(["outbox.owner", "writes.sending"]);
  expect(new Set(first.value.obligations.map((o) => o.key)).size).toBe(first.value.obligations.length);
  // Every owned table is dropped with a reason.
  expect(first.value.dropped.length).toBeGreaterThan(0);
  expect(await run(h, mini.root)).toEqual(first);
});
