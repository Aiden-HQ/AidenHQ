import { afterEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtures, hostWorld, probe, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

let h: HostWorld | undefined;
const extra: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of extra.splice(0)) await c.close();
  await h?.close();
  h = undefined;
});

// The probe module (a worker and its tools) with a subscriber, alone in its folder.
function probeDir(): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-toggle-"));
  cpSync(join(fixtures, "official", "probe"), join(root, "probe"), { recursive: true });
  appendFileSync(join(root, "probe", "manifest.yaml"), `subscribes:\n  probe: { handler: on_note, filter: { resource: "*", kind: [note] } }\n`);
  return root;
}

test("the owner turns a running module off and on again, and its code, tools and subscriptions follow without a restart", async () => {
  h = await hostWorld({ dirs: { official: probeDir() } });
  const w = h;
  const save = async (on: boolean) => {
    const subject = { kind: "module" as const, module: "probe" };
    const cur = (await w.core.settings.read(w.ws, [subject]))[0];
    const r = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on }, base: cur?.rev ?? 0 }], "board");
    if ("code" in r) throw new Error(`${r.code}: ${r.why}`);
  };
  const state = async () => ({
    loaded: w.host.registry.modules.has("probe"),
    worker: w.host.workers.workerOf("probe") ?? null,
    tools: (await w.q("select count(*)::int as n from core.tools where workspace_id = $1 and connection = 'probe'", [w.ws]))[0]?.n,
    subs: (await w.q("select handler from core.subscriptions where workspace_id = $1 and module = 'probe'", [w.ws])).map((r) => r.handler),
  });
  const on = { loaded: true, worker: "official", subs: ["on_note"] };
  expect(await state()).toMatchObject(on);
  expect((await state()).tools).toBeGreaterThan(0);

  await save(false);
  await until("the module stops", async () => {
    const s = await state();
    return !s.loaded && s.worker === null && s.tools === 0 && s.subs.length === 0;
  });
  expect(await probe(w, [])).toMatchObject({ error: "refused" });

  await save(true);
  await until("the module starts again", async () => {
    const s = await state();
    return s.loaded && s.worker === "official" && s.tools > 0 && s.subs.length === 1;
  });
  expect(await probe(w, [])).toMatchObject({ ok: true });
}, 60_000);

test("a module off at start starts when the owner turns it on", async () => {
  // The restart's liveness too: a cold worker start may take longer than the restart's default second.
  h = await hostWorld({ dirs: { official: probeDir() }, livenessMs: 30_000 });
  const w = h;
  const subject = { kind: "module" as const, module: "probe" };
  const cur = (await w.core.settings.read(w.ws, [subject]))[0];
  await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on: false }, base: cur?.rev ?? 0 }], "board");
  await until("the module stops", async () => !w.host.registry.modules.has("probe"));
  // The next start finds it off: its code is never read into the registry.
  const second = await w.restart();
  extra.push(second);
  const host = second.modules;
  if (!host) throw new Error("the module host did not start");
  expect(host.registry.modules.has("probe")).toBe(false);
  const now = (await second.settings.read(w.ws, [subject]))[0];
  await second.settings.ownerSave(w.ws, w.ownerId, [{ subject, value: { on: true }, base: now?.rev ?? 0 }], "board");
  const subs = async () => (await w.q("select handler from core.subscriptions where workspace_id = $1 and module = 'probe'", [w.ws])).map((x) => x.handler);
  await until("the module starts", async () => host.workers.workerOf("probe") === "official" && host.registry.modules.has("probe") && (await subs()).length === 1);
  const r = await host.workers.invoke("probe", "tool:probe.run", { steps: [] }, 10_000, { bound: { connection: "probe", account: "default" } });
  expect(r).toMatchObject({ ok: true });
  expect(await subs()).toEqual(["on_note"]);
}, 60_000);
