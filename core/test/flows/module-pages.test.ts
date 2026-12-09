import { afterEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";

let h: HostWorld | undefined;
const extra: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of extra.splice(0)) await c.close();
  await h?.close();
  h = undefined;
});

// A module that declares a board page: when its code is staged (turned on, or a new revision), the module host refuses it unless it
// serves `page:<id>`, so a page can't go live that 502s in its frame.
test("a module declaring a page nothing serves is refused when its code is staged; one that serves it stages", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-pages-"));
  cpSync(join(fixtures, "official", "probe"), join(root, "probe"), { recursive: true });
  appendFileSync(join(root, "probe", "manifest.yaml"), `pages:\n  probe: { title: Probe, icon: list, order: 10, connection: probe, tools: [peek] }\n`);
  h = await hostWorld({ dirs: { official: root }, livenessMs: 30_000 });
  const w = h;
  const m = w.host.registry.modules.get("probe");
  if (!m) throw new Error("the probe module did not load");
  // Turned off, then on again: its code staged as a publish stages it.
  const { bundle: _code, ...bare } = m;
  const off = await w.host.workers.stage(bare);
  if ("refused" in off) throw new Error(off.refused);
  off.commit();
  const staged = await w.host.workers.stage(m);
  expect(staged).toMatchObject({ refused: expect.stringContaining("serves no page:probe") });

  const main = join(root, "probe", "src", "main.ts");
  writeFileSync(main, readFileSync(main, "utf8").replace("ops: { source:", 'ops: { page: () => ({ contents: [{ uri: "ui://probe/page", mimeType: "text/html;profile=mcp-app", text: "<p>probe</p>" }] }), source:'));
  const fixed = await w.restart();
  extra.push(fixed);
  const host = fixed.modules;
  const fm = host?.registry.modules.get("probe");
  if (!host || !fm) throw new Error("the probe module did not load");
  const { bundle: _c, ...fixedBare } = fm;
  const down = await host.workers.stage(fixedBare);
  if ("refused" in down) throw new Error(down.refused);
  down.commit();
  const up = await host.workers.stage(fm);
  expect(up).not.toHaveProperty("refused");
  if ("abort" in up) await up.abort();
}, 90_000);
