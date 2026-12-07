import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Paths, Refused, dockerHost, mirrorSource, mirroredManifest, type Exec } from "../../src/updater/index.ts";
import { manifest, sha256 } from "./world.ts";

function mirror(m = manifest()) {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  const text = JSON.stringify(m);
  writeFileSync(join(dir, `${m.release}.json`), text);
  return { dir, sha: sha256(text), release: m.release };
}

test("the mirror's manifest is accepted only at the baked sha256", () => {
  const m = mirror();
  expect(mirroredManifest({ dir: m.dir, release: m.release, sha256: m.sha, running: null }).manifest.release).toBe(m.release);
  expect(() => mirroredManifest({ dir: m.dir, release: m.release, sha256: "0".repeat(64), running: null })).toThrow(Refused);
  expect(() => mirroredManifest({ dir: m.dir, release: m.release, sha256: "", running: null })).toThrow(/built for/);
  expect(() => mirroredManifest({ dir: m.dir, release: "core-2026.12.99", sha256: m.sha, running: null })).toThrow(/has no core-2026.12.99.json/);
});

test("an offline install is a fresh host, the same release or a newer one, never a downgrade", () => {
  const m = mirror();
  expect(() => mirroredManifest({ dir: m.dir, release: m.release, sha256: m.sha, running: m.release })).not.toThrow();
  expect(() => mirroredManifest({ dir: m.dir, release: m.release, sha256: m.sha, running: "core-2026.11.1" })).not.toThrow();
  expect(() => mirroredManifest({ dir: m.dir, release: m.release, sha256: m.sha, running: "core-2026.12.21" })).toThrow(/older than the running/);
});

test("the mirror source serves its files and refuses every check that needs GitHub", async () => {
  const m = mirror();
  writeFileSync(join(m.dir, "aidenhq-updater-linux-amd64"), "bin");
  const s = mirrorSource(m.dir);
  expect(new TextDecoder().decode(await s.asset(m.release, "aidenhq-updater-linux-amd64"))).toBe("bin");
  await expect(s.asset(m.release, "../x")).rejects.toThrow(/not a file name/);
  await expect(s.asset(m.release, "missing")).rejects.toThrow(/no missing/);
  await expect(s.tagCommit(m.release)).rejects.toThrow(/needs GitHub/);
  await expect(s.graduated()).rejects.toThrow(/needs GitHub/);
});

const tagged = (name: string) => JSON.stringify({ manifests: [{ annotations: { "io.containerd.image.name": name } }] });
function hostWith(dir: string, run: Exec) {
  return dockerHost({ paths: { ...Paths, opt: dir, data: dir }, exec: run, mirror: dir, mirrorReserve: 0, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
}

test("an offline pull loads the mirror's archives and never pulls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  mkdirSync(join(dir, "images"));
  writeFileSync(join(dir, "images", "a.tar"), "x");
  const calls: string[] = [];
  const have = new Set<string>();
  const run: Exec = async (argv) => {
    calls.push(argv.join(" "));
    if (argv[0] === "tar") return { code: 0, out: tagged("ghcr.io/aiden-hq/aidenhq:mirror"), err: "" };
    if (argv[1] === "image") return { code: have.has(argv[3] ?? "") ? 0 : 1, out: "", err: "" };
    if (argv[1] === "load") Object.values(manifest().images).forEach((i) => have.add(i));
    return { code: 0, out: "", err: "" };
  };
  await hostWith(dir, run).pull(Object.values(manifest().images));
  expect(calls.some((c) => c.startsWith("docker load -i") && c.endsWith("a.tar"))).toBe(true);
  expect(calls.some((c) => c.includes("pull"))).toBe(false);
});

test("an archive that carries a tag other than <repository>:mirror is never loaded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  mkdirSync(join(dir, "images"));
  writeFileSync(join(dir, "images", "a.tar"), "x");
  const calls: string[] = [];
  const run: Exec = async (argv) => {
    calls.push(argv.join(" "));
    if (argv[0] === "tar") return { code: 0, out: tagged("docker.io/library/nginx:latest"), err: "" };
    return { code: argv[1] === "image" ? 1 : 0, out: "", err: "" };
  };
  await expect(hostWith(dir, run).pull(Object.values(manifest().images))).rejects.toThrow(/only <repository>:mirror tags/);
  expect(calls.some((c) => c.startsWith("docker load"))).toBe(false);
});

test("an offline pull names an image the mirror lacks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  const run: Exec = async (argv) => ({ code: argv[1] === "image" ? 1 : 0, out: "", err: "" });
  await expect(hostWith(dir, run).pull(Object.values(manifest().images))).rejects.toThrow(/lacks 4 images/);
});
