import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { NOTION_DB } from "../src/legacy-import.ts";

const here = new URL("..", import.meta.url).pathname;
let h: HostWorld | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  await h?.close();
  h = undefined;
});

test("legacy state imports and re-imports idempotently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-notion-"));
  cpSync(here, join(dir, "notion"), { recursive: true, filter: (p) => !p.includes("/test") });
  h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  if (!h.host.registry.modules.has("notion")) throw new Error(`notion did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  const mini = buildLegacyMini({ stores: [NOTION_DB] });
  close = () => mini.close();
  const at = Date.now();
  mini.insert(NOTION_DB, "outbox", { target: "kernel", payload: "{}", created_at: at, dead: 0 });
  mini.insert(NOTION_DB, "outbox", { target: "kernel", payload: "{}", created_at: at, dead: 1 });
  const run = () => h!.host.workers.invoke("notion", "legacy_import:notion", { files: [{ rel: NOTION_DB, path: join(mini.root, NOTION_DB) }], idmap: { tasks: {}, agents: {} } }, 20_000);
  for (let i = 0; i < 2; i++) {
    const r = await run();
    expect(r).toMatchObject({ ok: true, value: { counts: {}, dropped: [{ table: "outbox" }] } });
    expect((r as { value: { obligations: { legacyRef: string; key: string; state: string; file: string }[] } }).value.obligations).toEqual([{ legacyRef: "1", key: "outbox:1", state: "outbox.kernel", file: NOTION_DB }]);
  }
});
