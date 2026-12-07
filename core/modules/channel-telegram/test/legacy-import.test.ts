import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { TELEGRAM_DB } from "../src/legacy-import.ts";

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
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nname: board\ntitle: board\ndescription: A stand-in for the board module.\n");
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
  const run = () => h!.host.workers.invoke("channel-telegram", "legacy_import:channel-telegram", { files: [{ rel: TELEGRAM_DB, path: join(mini.root, TELEGRAM_DB) }], idmap: { tasks: {}, agents: {} } }, 20_000);
  for (let i = 0; i < 2; i++) {
    const r = await run();
    expect(r).toMatchObject({ ok: true, value: { counts: {}, obligations: [{ key: "pairing:telegram_bot", state: "pairing.owner", file: TELEGRAM_DB }] } });
    expect((r as { value: { dropped: { table: string }[] } }).value.dropped.map((d) => d.table).sort()).toEqual(["events", "kv", "notify_sent", "pair_code", "thread", "urgent_dms"]);
  }
});
