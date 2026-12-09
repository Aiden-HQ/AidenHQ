import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { TELEGRAM_DB } from "../src/legacy-import.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";

const here = new URL("..", import.meta.url).pathname;
let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  await h?.close();
  h = undefined;
});

test("legacy state imports and re-imports idempotently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-tg-"));
  cpSync(here, join(dir, "channel-telegram"), { recursive: true, filter: (p) => !p.includes("/test") });
  mkdirSync(join(dir, "board"));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: board\ntitle: board\ndescription: A stand-in for the board module.\n");
  h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  if (!h.host.registry.modules.has("channel-telegram")) throw new Error(`channel-telegram did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  const mini = buildLegacyMini({ stores: [TELEGRAM_DB] });
  close = () => mini.close();
  const at = Date.now();
  mini.insert(TELEGRAM_DB, "kv", { k: "owner_chat", v: "5550001" });
  mini.insert(TELEGRAM_DB, "kv", { k: "tg_offset", v: "812" });
  mini.insert(TELEGRAM_DB, "pair_code", { hash: "h", expires: at });
  mini.insert(TELEGRAM_DB, "thread", { channel: "telegram", chat_id: "5550001", message_id: "9", issue_id: "i1" });
  mini.insert(TELEGRAM_DB, "notify_sent", { task: "t", agent: "a", at });
  mini.insert(TELEGRAM_DB, "urgent_dms", { channel_id: "5550001", thread_key: "k", posted_at: at });
  const run = () => legacyInvoke(h!, "channel-telegram", mini.root, [TELEGRAM_DB]);
  for (let i = 0; i < 2; i++) {
    const r = await run();
    expect(r).toMatchObject({ ok: true, value: { counts: {}, dropped: [{ table: "events" }, { table: "kv" }, { table: "notify_sent" }, { table: "pair_code" }, { table: "thread" }, { table: "urgent_dms" }] } });
    expect((r as { value: { dropped: { table: string }[] } }).value.dropped.map((d) => d.table).sort()).toEqual(["events", "kv", "notify_sent", "pair_code", "thread", "urgent_dms"]);
  }
});
