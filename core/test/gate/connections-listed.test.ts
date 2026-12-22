import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { declsOf } from "../../src/board/index.ts";

// A row on the Connections page says what the connection is for in its own short words, never a setup sentence cut off.
const MODULES = join(import.meta.dirname, "..", "..", "modules");
const modules = readdirSync(MODULES).sort().flatMap((name) => {
  const file = join(MODULES, name, "manifest.yaml");
  if (!existsSync(file)) return [];
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "official");
  if (!parsed.ok) throw new Error(`${name}: ${JSON.stringify(parsed.errors)}`);
  return [{ name, manifest: parsed.manifest }];
});

test("every official connection the board lists has its short line", () => {
  const listed = declsOf(modules, undefined).filter((c) => !c.internal);
  expect(listed.length).toBeGreaterThan(0);
  expect(listed.filter((c) => !c.about).map((c) => c.name)).toEqual([]);
});
