// The release an update offers, through the stable channel (wire's `api.check`): the newest graduated release newer than the running
// one, a manual release reported as manual, and each stop's `min_from` hop in order. The state table and the resume table are the
// runs in resume.test.ts; the disk preflight is its "not enough disk" run.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { fileStore, wire } from "../../src/updater/index.ts";
import { manifest, source, state } from "./world.ts";

const offered = async (running: string, releases: Parameters<typeof manifest>[0][], newest: string, stops: string[] = []) => {
  const dir = mkdtempSync(join(tmpdir(), "choose-"));
  await fileStore(dir).write(state("good", { settled: true, to: manifest({ release: running }) }));
  const manifests = Object.fromEntries(releases.map((o) => [o!.release!, manifest(o)]));
  return (await wire({ source: source({ channel: { newest, stops }, manifests }), dir, say: () => {} }).api.check())?.release ?? null;
};
const r = (release: string, o: Parameters<typeof manifest>[0] = {}) => ({ release, ...o });

describe("the release an update offers", () => {
  test("the newest graduated release newer than the running one, or none", async () => {
    expect(await offered("core-2026.12.13", [r("core-2026.12.13"), r("core-2026.12.27")], "core-2026.12.27")).toBe("core-2026.12.27");
    expect(await offered("core-2026.12.13", [r("core-2026.12.13")], "core-2026.12.13")).toBeNull();
  });

  test("min_from: each stop's checkpoint is reached before the next release is offered", async () => {
    const all = [r("core-2026.12.20"), r("core-2026.12.27", { min_from: "core-2026.12.20" }), r("core-2027.1.3", { min_from: "core-2026.12.27" })];
    const stops = ["core-2026.12.20", "core-2026.12.27"];
    expect(await offered("core-2026.12.13", all, "core-2027.1.3", stops)).toBe("core-2026.12.20");
    expect(await offered("core-2026.12.20", all, "core-2027.1.3", stops)).toBe("core-2026.12.27");
    expect(await offered("core-2026.12.27", all, "core-2027.1.3", stops)).toBe("core-2027.1.3");
  });

  test("a manual release is reported, never run by the update", async () => {
    const dir = mkdtempSync(join(tmpdir(), "choose-"));
    await fileStore(dir).write(state("good", { settled: true, to: manifest({ release: "core-2026.12.13" }) }));
    const w = wire({ source: source({ channel: { newest: "core-2026.12.27", stops: [] }, manifests: { "core-2026.12.27": manifest({ release: "core-2026.12.27", upgrade: "manual" }) } }), dir, say: () => {} });
    expect(await w.api.check()).toMatchObject({ release: "core-2026.12.27", upgrade: "manual" });
  });
});
