import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadBuild } from "../../launcher/api.ts";
import type { Box } from "../../launcher/docker.ts";
import { loadedMarker, outDir } from "../../launcher/kinds.ts";

// A build's out folder is the builder's to write: nothing it leaves there makes the launcher call its tag ready. None of
// these reach Docker; importing a real image is covered by the sandbox suite.
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const world = () => {
  const state = mkdtempSync(join(tmpdir(), "ahq-build-"));
  dirs.push(state);
  const b: Box = { name: "aidenhq-sbx-b1-g1", cid: "c1", id: "b1", gen: 1, kind: "build", deadline: null, tag: "aidenhq-repo/x:1", state: "exited", exitCode: 0, oom: false, restarts: 0, startedAt: null, finishedAt: null, config: null, image: null, service: null, policy: "" };
  const out = outDir(state, b.id, b.gen);
  mkdirSync(out, { recursive: true });
  return { state, b, out };
};

test("a marker the builder plants in its out folder does not report its tag ready", async () => {
  const { state, b, out } = world();
  writeFileSync(join(out, "loaded"), "");
  expect(await loadBuild(state, b)).toEqual({ tag: null, why: "the build left no image" });
});

test("an image archive that is a link is never handed to Docker", async () => {
  const { state, b, out } = world();
  const elsewhere = join(state, "elsewhere.tar");
  writeFileSync(elsewhere, "not the build's");
  symlinkSync(elsewhere, join(out, "image.tar"));
  writeFileSync(join(out, "loaded"), "");
  expect(await loadBuild(state, b)).toEqual({ tag: null, why: "the build left no image" });
  expect(existsSync(elsewhere)).toBe(true);
});

test("the launcher's own marker reports the imported tag and drops the archive", async () => {
  const { state, b, out } = world();
  writeFileSync(join(out, "image.tar"), "already imported");
  const marker = loadedMarker(state, b.id, b.gen);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, "");
  expect(await loadBuild(state, b)).toEqual({ tag: "aidenhq-repo/x:1" });
  expect(existsSync(join(out, "image.tar"))).toBe(false);
});
