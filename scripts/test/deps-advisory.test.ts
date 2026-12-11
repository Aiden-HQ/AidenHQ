// The advisory report's lockfile and go.mod readers (scripts/lint/deps-advisory.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { goRequires, lockPackages } from "../lint/deps-advisory.ts";

test("the advisory report reads the packages of a bun.lock and the requirements of a go.mod", () => {
  const lock = { lockfileVersion: 1, workspaces: { "": { name: "app" } }, packages: { "tiny-dep": ["tiny-dep@1.0.0", "", {}, "sha512-x"], w: ["w@workspace:packages/w"] } };
  assert.deepEqual(lockPackages(JSON.stringify(lock)), ["tiny-dep@1.0.0"]);
  assert.deepEqual(goRequires("module example.com/m\n\ngo 1.24\n\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgolang.org/x/net v0.4.0 // indirect\n)\nrequire example.org/c v2.0.0+incompatible\n"),
    [{ module: "github.com/a/b", version: "v1.2.3" }, { module: "golang.org/x/net", version: "v0.4.0" }, { module: "example.org/c", version: "v2.0.0+incompatible" }]);
});
