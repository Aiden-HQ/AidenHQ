import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { TELEGRAM_DB as DB } from "../src/legacy-import.ts";

let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  await h?.close();
  h = undefined;
});

// The real telegram module beside a stand-in for the board it requires.
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-telegram-"));
  cpSync(new URL("..", import.meta.url).pathname, join(dir, "telegram"), { recursive: true, filter: (p) => !p.includes("/test") && !p.includes("/adapter") });
  mkdirSync(join(dir, "board"));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nname: board\ntitle: board\ndescription: A stand-in for the board module.\n");
  return dir;
}

function legacy() {
  const mini = buildLegacyMini({ stores: [DB] });
  close = () => mini.close();
  const at = Date.parse("2026-12-01T10:00:00Z");
  mini.insert(DB, "agent_pending", { chat_id: 7, temp_message_id: -1, write_id: "w1" });
  mini.insert(DB, "agent_pending", { chat_id: 7, temp_message_id: -2, write_id: "w2", final_message_id: 55 });
  mini.insert(DB, "checkpoint", { chat_id: 7, last_message_id: 10 });
  mini.insert(DB, "ingested", { chat_id: 7, message_id: 10, outgoing: 0 });
  mini.insert(DB, "outbox", { target: "warehouse", payload: "{}", created_at: at, dead: 0 });
  mini.insert(DB, "outbox", { target: "kernel", payload: "{}", created_at: at, dead: 1 });
  mini.insert(DB, "writes", { id: "a", state: "sending", chat_id: 7, at });
  mini.insert(DB, "writes", { id: "b", state: "done", chat_id: 7, message_id: 9, at });
  mini.insert(DB, "writes", { id: "c", state: "unknown", chat_id: 7, at });
  return mini;
}

type Out = { ok: boolean; value: { counts: Record<string, number>; cursors?: unknown[]; dropped: { table: string }[]; obligations: { state: string; key: string }[] } };
const run = (x: HostWorld, rootDir: string) =>
  x.host.workers.invoke("telegram", "legacy_import:telegram", { files: [{ rel: DB, path: join(rootDir, DB) }], idmap: { tasks: {}, agents: {} } }, 20_000) as Promise<Out>;

test("legacy state imports and re-imports idempotently", async () => {
  h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000 });
  if (h.host.registry.refused.size) throw new Error(`telegram did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  const mini = legacy();
  const first = await run(h, mini.root);
  expect(first.ok).toBe(true);
  // Nothing is carried (the new module has no table of its own); the owed work is reported once, keyed.
  expect(first.value.counts).toEqual({});
  expect(first.value.obligations.map((o) => o.state).sort()).toEqual(["agent_pending.open", "outbox.warehouse", "writes.sending", "writes.unknown"]);
  expect(new Set(first.value.obligations.map((o) => o.key)).size).toBe(first.value.obligations.length);
  // Every owned table is dropped with a reason.
  expect(first.value.dropped.length).toBeGreaterThan(0);
  expect(await run(h, mini.root)).toEqual(first);
});
