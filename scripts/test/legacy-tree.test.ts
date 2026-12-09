import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { legacyPaths, verdict } from "../../.github/ci/legacy-tree.ts";

const script = join(import.meta.dirname, "../../.github/ci/legacy-tree.ts");

test("only the retired tree counts: kernel/, modules/ and services/, never core/ or shared tooling", () => {
  expect(legacyPaths(["core/modules/slack/src/source.ts", "docs/adr/0017.md", ".github/ci/areas.json", "scripts/test/x.ts", "kernel/src/proxy.ts", "modules/google/module.yaml", "services/board/src/a.ts"]))
    .toEqual(["kernel/src/proxy.ts", "modules/google/module.yaml", "services/board/src/a.ts"]);
});

test("shared sources CI and sync-shared still read are not legacy edits", () => {
  expect(legacyPaths(["modules/ci/template/.github/supply-chain/pins.ts", "kernel/sdk/src/judge.ts", "kernel/src/a.ts"])).toEqual(["kernel/src/a.ts"]);
});

test("the legacy copies of the Whisper and Primer database Dockerfiles are legacy edits; the live ones are under core/", () => {
  expect(legacyPaths(["modules/voice/whisper/Dockerfile", "modules/primer/db/Dockerfile", "core/modules/voice/whisper/Dockerfile", "core/modules/primer/db/Dockerfile"])).toEqual(["modules/voice/whisper/Dockerfile", "modules/primer/db/Dockerfile"]);
});

test("a legacy edit passes only with the legacy label; a core-only change needs nothing", () => {
  expect(verdict(["core/src/a.ts"], [])).toEqual({ ok: true, paths: [] });
  expect(verdict(["kernel/src/a.ts"], ["ship"]).ok).toBe(false);
  expect(verdict(["kernel/src/a.ts", "core/src/a.ts"], ["ship", "legacy"]).ok).toBe(true);
});

test("a filename with a newline stays one path", () => {
  expect(verdict(["core/a\nmodules/x.ts"], []).ok).toBe(true);
});

test("the CLI exits 1 naming the legacy paths, and 0 once the label is there", () => {
  const run = (labels: string[]) => spawnSync("node", [script], { input: JSON.stringify(["core/a.ts", "modules/slack/x.ts"]), env: { ...process.env, LABELS: JSON.stringify(labels) }, encoding: "utf8" });
  const bad = run([]);
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("modules/slack/x.ts");
  expect(run(["legacy"]).status).toBe(0);
});
