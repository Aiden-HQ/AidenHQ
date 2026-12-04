// The Servers page as the board reads it: the page proposes only its own module's setting, the Sign-ins panel's keys come from each
// machine's `key`, and the page's actions file typed kinds only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appliedValues, mapKeys, mayPropose, type PagePoint } from "../../../services/board/src/module-views.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
// yaml is the scripts package's dependency (the compiler's own parser), resolved from there; the module service has none of its own.
const YAML = createRequire(join(root, "../../scripts/package.json"))("yaml") as { parse: (s: string) => any };
const def = YAML.parse(readFileSync(join(root, "module.yaml"), "utf8"));
const page = { ...def.contributes["board.pages"][0], module: "server-manager" } as PagePoint;
const html = readFileSync(join(root, "service/src/page.html"), "utf8");

test("the page proposes servers_machines and nothing else", () => {
  assert.equal(mayPropose(page, "servers_machines", ["server-manager"]), true);
  assert.equal(mayPropose(page, "maintainer_repos", ["github"]), false);
  assert.deepEqual(page.settings, ["servers_machines"]);
});

test("the Sign-ins panel's keys come from each machine's key, once each, valid names only", () => {
  const settings = appliedValues({ servers_machines: { set: true, value: [{ name: "vm-one", key: "vm-one-key" }, { name: "vm-two", key: "vm-one-key" }, { name: "vm-three", key: "Not A Key" }, { name: "vm-four" }] } });
  const map = page.secret_maps![0]!;
  assert.equal(map.secret, "servers_keys");
  assert.deepEqual(map.fields, [{ name: "private_key", label: "Private key", kind: "key", maxLength: 4096 }]);
  assert.deepEqual(mapKeys(map.keys_from, settings), ["vm-one-key"]);
});




test("pending removals are kept by name, so removing two servers removes both", () => {
  // One `removing` value would let a second Remove replace the first, and the first server would come back on Save.
  assert.match(html, /removing = new Set\(\)/, "removals are a set of names");
  assert.ok(!/removing = name\b/.test(html), "a removal never replaces another by assignment");
  for (const op of ["removing.add(name)", "removing.delete(name)", "!removing.has(m.name)", "removing.has(name)"]) assert.ok(html.includes(op), `the page uses ${op}`);
});

test("the page keeps the last draft the module accepted, and never proposes a value the module would refuse", () => {
  // A refused draft (local rule or the module's own problems) drops back to the last accepted one, so the bar's Save is what the
  // screen shows; the page checks the entry rules itself before it proposes anything.
  assert.match(html, /const local = problemsOf\(list\)/);
  assert.match(html, /drafts = structuredClone\(lastGood.drafts\)/);
  assert.match(html, /The last good draft is what Save carries/);
  // A saved entry the module could not read is reported, not silently dropped by an unrelated edit.
  assert.match(html, /isn't listed/);
});
