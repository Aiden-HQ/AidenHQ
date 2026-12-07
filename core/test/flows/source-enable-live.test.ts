import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
const extra: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of extra.splice(0)) await c.close();
  await h?.close();
  h = undefined;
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
  const second = await w.restart();
  extra.push(second);
  // The next start finds it off. Its first run's `local` account is forgotten, so only a live enable can connect it again.
  await w.q("delete from core.source_accounts where source = 'pushed'");

  await save(second, true);
  await until("the source is connected under local", async () => (await w.q("select account from core.source_accounts where source = 'pushed'")).length === 1);
  await until("its first push commits", async () => {
    await second.sources?.keep();
    return (await w.q("select ts from src_pushed.message")).length === 1;
  });
}, 60_000);
