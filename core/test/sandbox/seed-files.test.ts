import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { seedFiles } from "../../src/runtime/index.ts";

// A new fleet repository's first commit is read from the module folders as they ship: all text, and what each folder's
// .gitattributes marks export-ignore (the starter's catalog, the CI template's own readme) is left out.

const folder = (name: string) => new URL(`../../modules/${name}/`, import.meta.url).pathname;

test("the app starter and the CI template come out as plain text, minus what export-ignore leaves out", () => {
  const starter = seedFiles(folder("apps-platform/starter")).map((f) => f.path);
  expect(starter).toContain("README.md");
  expect(starter).toContain("package.json");
  expect(starter).not.toContain("catalog.html");
  expect(starter).not.toContain(".gitattributes");
  expect(starter.some((p) => p.startsWith("src/catalog/"))).toBe(false);
  expect(starter.some((p) => p.includes("node_modules") || p.startsWith("dist/") || p.startsWith("test-results/"))).toBe(false);
  const ci = seedFiles(folder("ci/template")).map((f) => f.path);
  expect(ci).toContain(".github/workflows/ci.yml");
  expect(ci).not.toContain("README.md");
  expect(ci).toContain(".github/supply-chain/best-version.ts");
});

test("a working copy's build output and ignored files are never seeded", () => {
  const dir = mkdtempSync(join(tmpdir(), "seed-"));
  for (const [p, t] of Object.entries({ "a.ts": "a", "dist/out.js": "x", "src/gen/c.ts": "c", "src/keep.ts": "k", "deep/node_modules/m.js": "m", ".gitignore": "dist/\nnode_modules/\nsrc/gen/\n*.log\n", "x.log": "l", "src/dist": "a regular file called dist" })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), t);
  }
  expect(seedFiles(dir).map((f) => f.path).sort()).toEqual([".gitignore", "a.ts", "src/dist", "src/keep.ts"]);
});
