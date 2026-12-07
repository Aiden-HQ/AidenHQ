import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The app CI template (the workflow and the supply-chain checks every app repo starts from) lives with the module, and the image bakes the checks from it.
const root = join(import.meta.dir, "..", "..", "..", "..");
const template = join(import.meta.dir, "..", "template");

test("the CI template carries the workflow and the supply-chain checks", () => {
  for (const f of [".github/workflows/ci.yml", ".github/supply-chain/best-version.ts", ".github/supply-chain/npm-age.ts", ".github/supply-chain/pins.ts", ".github/supply-chain/image-scan.ts"]) {
    expect(existsSync(join(template, f))).toBe(true);
  }
});

test("the image copies the checks from the template's own path", () => {
  const docker = readFileSync(join(root, "core/image/Dockerfile"), "utf8");
  const line = docker.split("\n").find((l) => l.includes("/opt/aidenhq/supply-chain/")) ?? "";
  const sources = line.replace(/^COPY\s+/, "").split(/\s+/).slice(0, -1);
  expect(sources.length).toBe(3);
  for (const s of sources) expect(existsSync(join(root, s))).toBe(true);
});
