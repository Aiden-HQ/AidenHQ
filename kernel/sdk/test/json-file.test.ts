import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonFile } from "../src/json-file.ts";

test("jsonFile: empty when missing, atomic writes, update; a corrupt file throws unless it is a cache", () => {
  const path = join(mkdtempSync(join(tmpdir(), "json-file-")), "sub", "state.json");
  const f = jsonFile<Record<string, number>>(path, {});
  assert.deepEqual(f.read(), {});
  f.update((v) => { v.a = 1; });
  assert.deepEqual(f.update((v) => ({ ...v, b: 2 })), { a: 1, b: 2 });
  assert.deepEqual(jsonFile(path, {}).read(), { a: 1, b: 2 });
  writeFileSync(path, "{not json");
  assert.throws(() => f.read(), /not valid JSON/);
  const warned: string[] = [];
  assert.deepEqual(jsonFile(path, { n: 0 }, { corrupt: "reset", warn: (m) => warned.push(m) }).read(), { n: 0 });
  assert.equal(warned.length, 1);
});
