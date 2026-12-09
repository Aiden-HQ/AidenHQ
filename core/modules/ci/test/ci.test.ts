import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { plan } from "../src/plan.ts";

// The ci module through the production settings binding: the real module, a stand-in github (its `requires`), settings
// saved as the owner saves them, and the plan read as the kernel's runner reconciler reads it (`runners:plan`).
const here = new URL("..", import.meta.url).pathname;

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-ci-"));
  cpSync(here, join(dir, "ci"), { recursive: true, filter: (p) => !p.includes("/test") });
  mkdirSync(join(dir, "github"), { recursive: true });
  writeFileSync(join(dir, "github", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: github\ntitle: github\ndescription: A stand-in for the github module.\n");
  return dir;
}

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function set(w: HostWorld, key: string, value: unknown) {
  const [cur] = await w.core.settings.read(w.ws, [{ kind: "setting", key }]);
  const r = await w.core.settings.save(w.ws, { changes: [{ subject: { kind: "setting", key }, value, base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "board" });
  if ("kind" in r) throw new Error(`saving ${key}: ${r.why}`);
}
async function planOf(w: HostWorld) {
  const r = await w.host.workers.invoke("ci", "runners:plan", {}, 20_000);
  if (!("ok" in r)) throw new Error(`runners:plan failed: ${r.why}`);
  return r.value;
}

test("the plan is the owner's settings, read through the production binding", async () => {
  h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000 });
  if (!h.host.registry.modules.has("ci")) throw new Error(`ci did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  // A fresh install runs no runner.
  expect(await planOf(h)).toEqual({ runners: [], group: "", repos: ["Aiden-HQ/AidenHQ", "Aiden-HQ/aidenhq-distro"] });
  await set(h, "ci_runners", "aidenhq-alpha:4 Aiden-HQ:1 other:0");
  await set(h, "ci_org_runner_group", "ex44");
  await set(h, "ci_runner_repos", "Aiden-HQ/AidenHQ");
  expect(await planOf(h)).toEqual({ runners: [{ org: "aidenhq-alpha", slots: 4 }, { org: "Aiden-HQ", slots: 1 }], group: "ex44", repos: ["Aiden-HQ/AidenHQ"] });
  // A value the setting's pattern refuses never lands.
  const [cur] = await h.core.settings.read(h.ws, [{ kind: "setting", key: "ci_runners" }]);
  const bad = await h.core.settings.save(h.ws, { changes: [{ subject: { kind: "setting", key: "ci_runners" }, value: "org:4; rm -rf /", base: cur?.rev ?? 0 }], by: { kind: "system" }, authority: "owner", via: "board" });
  expect("kind" in bad).toBe(true);
});

test("plan: last entry per org wins, zero asks for none, malformed entries and repos are skipped", () => {
  expect(plan({ runners: "a:1 B:2 a:3 c:0 bad", repos: "o/r nope x/y", group: " g " })).toEqual({ runners: [{ org: "a", slots: 3 }, { org: "B", slots: 2 }], group: "g", repos: ["o/r", "x/y"] });
});
