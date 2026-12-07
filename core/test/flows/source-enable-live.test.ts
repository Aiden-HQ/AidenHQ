import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropModuleRoles } from "../harness.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
const extra: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of extra.splice(0)) await c.close();
  // The test closes the first kernel itself, so the world's own close would close it twice: its database and roles go here.
  const world = h;
  h = undefined;
  if (world) {
    await world.db.drop();
    await dropModuleRoles(world.db.url);
  }
});

test("a built-in source enabled live connects under local and ingests with no restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-srcenable-"));
  cpSync(join(fixtures, "sources", "pusher"), join(root, "pusher"), { recursive: true });
  h = await hostWorld({ dirs: { official: root }, livenessMs: 30_000 });
  const w = h;
  const subject = { kind: "module" as const, module: "pusher" };
  const save = async (core: HostWorld["core"], on: boolean) => {
    const cur = (await core.settings.read(w.ws, [subject]))[0];
    const r = await core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on }, base: cur?.rev ?? 0 }], "board");
    if ("code" in r) throw new Error(`${r.code}: ${r.why}`);
  };
  await save(w.core, false);
  await until("the module stops", async () => !w.host.registry.modules.has("pusher"));
  // Only the restarted kernel runs from here on.
  await w.core.close();
  const second = await w.restart();
  extra.push(second);
  const q = async (sql: string) => (await second.store.pool.query(sql)).rows;
  // The next start finds it off. Its first run's `local` account is forgotten, so only a live enable can connect it again.
  await q("delete from core.source_accounts where source = 'pushed'");

  await save(second, true);
  await until("the source is connected under local", async () => (await q("select account from core.source_accounts where source = 'pushed'")).length === 1);
  await until("its first push commits", async () => {
    if (!second.sources) throw new Error("the restarted kernel has no source runner");
    await second.sources.keep();
    return (await q("select ts from src_pushed.message")).length === 1;
  });
}, 60_000);
