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

test("the image carries the template's whole supply-chain folder for a check box", () => {
  const docker = readFileSync(join(root, "core/image/Dockerfile"), "utf8");
  const line = docker.split("\n").find((l) => l.startsWith("COPY") && l.endsWith("/opt/aidenhq/supply-chain")) ?? "";
  expect(line).toBe("COPY core/modules/ci/template/.github/supply-chain /opt/aidenhq/supply-chain");
  expect(readFileSync(join(root, "core/image/Dockerfile.dockerignore"), "utf8")).toContain("!core/modules/ci/template/.github/supply-chain");
  // What codehost-local's check runs from it.
  const tests = readFileSync(join(root, "core/modules/codehost-local/checks/tests.sh"), "utf8");
  for (const f of tests.match(/\/opt\/aidenhq\/supply-chain\/[a-z-]+\.ts/g) ?? []) expect(existsSync(join(template, ".github/supply-chain", f.split("/").pop() ?? ""))).toBe(true);
});
