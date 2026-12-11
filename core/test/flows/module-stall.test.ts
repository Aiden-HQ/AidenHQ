import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtures, hostWorld, probe } from "../modhost-world.ts";

// The start stages every module's code in one worker per slot: one revision whose import never returns holds that whole worker
// up, so each failing revision is tried beside the others alone and only its own code refuses it.
test("a module whose code never finishes loading is refused at start, and the modules sharing its worker still load", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-stall-"));
  cpSync(join(fixtures, "official", "probe"), join(root, "probe"), { recursive: true });
  mkdirSync(join(root, "stall", "src"), { recursive: true });
  writeFileSync(join(root, "stall", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: stall\ntitle: Stall\ndescription: Its code never finishes loading.\nworker: { entry: src/main.ts }\nconnections:\n  stall:\n    transport: { kind: worker }\n    tools: { read: [hello] }\n");
  writeFileSync(join(root, "stall", "src", "main.ts"), "await new Promise(() => undefined);\nexport default {};\n");
  const h = await hostWorld({ dirs: { official: root }, livenessMs: 2_000 });
  expect(h.host.registry.modules.has("probe")).toBe(true);
  expect(h.host.registry.refused.get("stall")).toContain("did not answer");
  expect(await probe(h, [])).toEqual({ ok: true, value: [] });
  await h.close();
}, 60_000);
