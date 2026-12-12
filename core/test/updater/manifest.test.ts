// Release discovery and verification (security-critical, docs/design/core-releases.md): the distro's main is the trust root, so
// an install takes only what the stable channel names, reads each manifest from main, never moves to an older release, and takes
// images only from the official namespace or their pinned upstream. Each refusal has its own reason.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { CoreManifest, RateLimited, Refused, fetchPublished, fileStore, github, readChannel, rollbackManifests, verifyManifest, wire, type VerifyCtx } from "../../src/updater/index.ts";
import { h, manifest, sha256, source, state } from "./world.ts";

const ctx = (o: Partial<VerifyCtx> = {}): VerifyCtx => ({ assetSha256: h("8"), running: "core-2026.12.13", origin: "cli", review: null, ...o });
const refusal = (raw: unknown, o: Partial<VerifyCtx> = {}) => {
  try {
    verifyManifest(raw, ctx(o));
  } catch (e) {
    expect(e).toBeInstanceOf(Refused);
    return e instanceof Error ? e.message : "";
  }
  throw new Error("verified, expected a refusal");
};

describe("verifyManifest", () => {
  test("each failed check refuses with a distinct reason", () => {
    const reasons = [
      [/older than the running core-2026.12.21: downgrades are refused/, refusal(manifest(), { running: "core-2026.12.21" })],
      [/has no update review/, refusal(manifest(), { origin: "kernel" })],
      [/review names another manifest/, refusal(manifest(), { origin: "kernel", review: { manifestSha256: h("7") } })],
      [/images\.voice is outside ghcr\.io\/aiden-hq\//, refusal(manifest({ images: { ...manifest().images, voice: `docker.io/someone/whisper@sha256:${h("7")}` } }))],
      [/names no kernel or updater binaries/, refusal({ ...manifest(), updater: { "linux-amd64": `sha256:${h("d")}` } })],
      [/manifest is invalid/, refusal({ ...manifest(), schema: -1 })],
      [/does not name a core release/, refusal({ ...manifest(), release: "2026.12.20" })],
    ] as const;
    for (const [re, msg] of reasons) expect(msg).toMatch(re);
    expect(new Set(reasons.map(([, m]) => m)).size).toBe(reasons.length);
  });

  test("the running release again is a repair, a fresh host takes any, and the kernel's review must name these bytes", () => {
    expect(verifyManifest(manifest(), ctx({ running: "core-2026.12.20" }))).toMatchObject({ release: "core-2026.12.20" });
    expect(verifyManifest(manifest(), ctx({ running: null }))).toMatchObject({ release: "core-2026.12.20" });
    expect(verifyManifest(manifest(), ctx({ origin: "kernel", review: { manifestSha256: h("8") } }))).toMatchObject({ release: "core-2026.12.20" });
  });

  test("a newer format asks for a self-update, and only once its kernel and updater digests are named", () => {
    const next = { ...manifest(), format: 2, shape: "new" };
    expect(verifyManifest(next, ctx())).toEqual({ needsSelfUpdate: true, release: "core-2026.12.20", updater: manifest().updater });
    expect(refusal({ ...next, updater: {} })).toMatch(/names no kernel or updater/);
    expect(refusal({ ...next, release: "core-2026.12.1" })).toMatch(/downgrades are refused/);
  });

  test("an upstream image is accepted only from its key's own repository", () => {
    const withImages = (o: Record<string, string>) => manifest({ images: { ...manifest().images, ...o } });
    expect(refusal(withImages({ postgres: `docker.io/someone/postgres@sha256:${h("b")}` }))).toMatch(/images\.postgres is outside/);
    expect(verifyManifest(withImages({ postgres: `docker.io/library/postgres@sha256:${h("d")}` }), ctx())).toMatchObject({ release: "core-2026.12.20" });
    expect(refusal(withImages({ caddy: `docker.io/pgvector/pgvector@sha256:${h("c")}` }))).toMatch(/images\.caddy is outside/);
    expect(verifyManifest(withImages({ "voice-whisper": `ghcr.io/aiden-hq/voice-whisper@sha256:${h("7")}` }), ctx())).toMatchObject({ release: "core-2026.12.20" });
  });
});

describe("CoreManifest matches the distro's validateManifest", () => {
  const bad = (o: Record<string, unknown>) => CoreManifest.safeParse({ ...manifest(), ...o }).success;
  test("accepts a cut manifest and refuses what the distro refuses", () => {
    expect(CoreManifest.safeParse(manifest()).success).toBe(true);
    expect(bad({ release: "2026.12.20" })).toBe(false);
    expect(bad({ release: "core-2026.12" })).toBe(false);
    expect(bad({ kernel: "main" })).toBe(false);
    expect(bad({ format: 2 })).toBe(false);
    expect(bad({ images: { ...manifest().images, aidenhq: "ghcr.io/aiden-hq/aidenhq:latest" } })).toBe(false);
    expect(bad({ images: { ...manifest().images, aidenhq: `ghcr.io/other/aidenhq@sha256:${h("a")}` } })).toBe(false);
    expect(bad({ images: { ...manifest().images, voice: manifest().images.aidenhq } })).toBe(false);
    const { caddy: _c, ...noCaddy } = manifest().images;
    expect(bad({ images: noCaddy })).toBe(false);
    expect(bad({ updater: { "linux-amd64": `sha256:${h("d")}` } })).toBe(false);
    expect(bad({ updater: { ...manifest().updater, "linux-riscv64": `sha256:${h("f")}` } })).toBe(false);
    expect(bad({ min_from: "core-2026.12.20" })).toBe(false);
    expect(bad({ min_from: "core-2026.12.13" })).toBe(true);
    // An older release's `legacy` (the retired cutover's) is ignored, whatever it holds.
    expect(bad({ legacy: "a".repeat(40) })).toBe(true);
    expect(bad({ legacy: "main" })).toBe(true);
    expect(bad({ upgrade: "sometimes" })).toBe(false);
    expect(bad({ schema: -1 })).toBe(false);
    expect(bad({ notes: [1] })).toBe(false);
  });
});

describe("github(), the channel and fetchPublished", () => {
  const MAIN = "https://raw.githubusercontent.com/Aiden-HQ/aidenhq-distro/main/core";
  const seen: string[] = [];
  const get: typeof fetch = Object.assign(async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    if (url === `${MAIN}/stable.json`) return new Response('{"newest":"core-2026.12.20","stops":["core-2026.12.8.12"],"later":"ignored"}');
    if (url === `${MAIN}/releases/core-2026.12.20.json`) return new Response('{"release":"core-2026.12.20"}');
    if (url === `${MAIN}/releases/core-2026.12.21.json`) return new Response('{"release":"core-2026.12.20"}');
    if (url === `${MAIN}/releases/core-2026.12.22.json`) return new Response("slow down", { status: 429, headers: { "retry-after": "60" } });
    // Cut, but its publishing failed: the manifest is on main, the release has no assets.
    if (url === `${MAIN}/releases/core-2026.12.24.json`) return new Response('{"release":"core-2026.12.24"}');
    if (url === "https://github.com/Aiden-HQ/aidenhq-distro/releases/download/core-2026.12.20/core-2026.12.20.json") return new Response("{}");
    if (url === "https://github.com/Aiden-HQ/aidenhq-distro/releases/download/core-2026.12.20/aidenhq-updater-linux-amd64") return new Response("bin");
    return new Response("not found", { status: 404 });
  }, { preconnect: () => {} });

  test("reads the channel and each manifest from the distro's main, assets from the release, and never the API", async () => {
    const gh = github(get);
    expect(await readChannel(gh)).toEqual({ newest: "core-2026.12.20", stops: ["core-2026.12.8.12"] });
    const got = await fetchPublished(gh, "core-2026.12.20");
    expect(got).toEqual({ raw: { release: "core-2026.12.20" }, sha256: sha256('{"release":"core-2026.12.20"}') });
    expect(new TextDecoder().decode(await gh.asset("core-2026.12.20", "aidenhq-updater-linux-amd64"))).toBe("bin");
    expect(seen.some((u) => u.includes("api.github.com"))).toBe(false);
  });

  test("refuses a name that is not a core release, a manifest naming another release, a release never cut or never published, and a missing asset", async () => {
    const gh = github(get);
    await expect(fetchPublished(gh, "core-2026.12.24")).rejects.toThrow(/not published yet/);
    await expect(fetchPublished(gh, "../../evil")).rejects.toBeInstanceOf(Refused);
    await expect(fetchPublished(gh, "core-2026.12.21")).rejects.toThrow(/names another release/);
    await expect(fetchPublished(gh, "core-2026.12.23")).rejects.toThrow(/was never cut/);
    await expect(gh.asset("core-2026.12.23", "aidenhq-updater-linux-amd64")).rejects.toBeInstanceOf(Refused);
  });

  test("a rate limit is a wait, not a refusal; no channel file is an empty channel, a broken one is refused", async () => {
    await expect(fetchPublished(github(get), "core-2026.12.22")).rejects.toBeInstanceOf(RateLimited);
    expect(await readChannel(source())).toEqual({ newest: null, stops: [] });
    expect(await readChannel(source({ channel: { newest: null, stops: [] } }))).toEqual({ newest: null, stops: [] });
    expect(await readChannel(source({ channel: { newest: null, stops: ["core-2026.12.8.12"] } }))).toEqual({ newest: null, stops: [] });
    await expect(readChannel(source({ channel: { newest: "latest", stops: [] } }))).rejects.toBeInstanceOf(Refused);
  });
});

describe("discovery: the stable channel decides what an install takes", () => {
  const STOP = manifest({ release: "core-2026.12.15", schema: 18 });
  const NEWEST = manifest({ release: "core-2026.12.20", min_from: "core-2026.12.15", schema: 19 });
  const manifests = { [STOP.release]: STOP, [NEWEST.release]: NEWEST, "core-2026.12.21": manifest({ release: "core-2026.12.21" }) };
  const updater = (channel: unknown, running?: string, unpublished: string[] = []) => {
    const dir = mkdtempSync(join(tmpdir(), "channel-"));
    const w = wire({ source: source({ channel, manifests, unpublished }), dir, say: () => {} });
    return { w, ready: running ? fileStore(dir).write(state("good", { settled: true, to: manifest({ release: running }) })) : Promise.resolve() };
  };

  test("a host before a stop takes the stop, then the newest; a cut the channel does not name is never offered", async () => {
    const before = updater({ newest: NEWEST.release, stops: [STOP.release] }, "core-2026.12.13");
    await before.ready;
    expect((await before.w.api.check())?.release).toBe("core-2026.12.15");
    const after = updater({ newest: NEWEST.release, stops: [STOP.release] }, "core-2026.12.15");
    await after.ready;
    expect((await after.w.api.check())?.release).toBe("core-2026.12.20");
    const current = updater({ newest: NEWEST.release, stops: [STOP.release] }, "core-2026.12.20");
    await current.ready;
    expect(await current.w.api.check()).toBeNull();
    // A listed release whose publishing failed is skipped: the host takes the stop it can.
    const broken = updater({ newest: NEWEST.release, stops: [STOP.release] }, "core-2026.12.15", [NEWEST.release]);
    await broken.ready;
    expect(await broken.w.api.check()).toBeNull();
  });

  test("a listed stop is never skipped, even when a later release asks for less; the installer repairs a named release", async () => {
    const LOWER = manifest({ release: "core-2026.12.21", min_from: null, schema: 19 });
    const all = { ...manifests, [LOWER.release]: LOWER, "core-2026.12.22": manifest({ release: "core-2026.12.22" }) };
    const make = (channel: unknown, running: string) => {
      const dir = mkdtempSync(join(tmpdir(), "channel-"));
      return { w: wire({ source: source({ channel, manifests: all }), dir, say: () => {} }), ready: fileStore(dir).write(state("good", { settled: true, to: manifest({ release: running }) })) };
    };
    const skip = make({ newest: LOWER.release, stops: [STOP.release] }, "core-2026.12.13");
    await skip.ready;
    expect((await skip.w.api.check())?.release).toBe("core-2026.12.15");
    const named = make({ newest: NEWEST.release, stops: [STOP.release] }, "core-2026.12.22");
    await named.ready;
    expect((await named.w.newest(true)).manifest.release).toBe("core-2026.12.22");
  });

  test("nothing promoted yet is no update and a fresh install is told to name a release; a fresh install takes the newest", async () => {
    const empty = updater(undefined, "core-2026.12.13");
    await empty.ready;
    expect(await empty.w.api.check()).toBeNull();
    expect(await updater({ newest: NEWEST.release, stops: [STOP.release] }).w.api.check()).toBeNull();
    await expect(updater({ newest: null, stops: [] }).w.newest(true)).rejects.toThrow(/name one with --release/);
    expect((await updater({ newest: NEWEST.release, stops: [STOP.release] }).w.newest(true)).manifest.release).toBe("core-2026.12.20");
  });
});

test("the rollback keep set needs the running release's manifest: without it a prune refuses rather than keep only the previous release's images", () => {
  const opt = mkdtempSync(join(tmpdir(), "keep-"));
  const prev = manifest({ release: "core-2026.12.13" });
  writeFileSync(join(opt, "manifest.prev.json"), JSON.stringify(prev));
  expect(() => rollbackManifests(opt)).toThrow(/manifest.json is missing/);
  const cur = manifest();
  writeFileSync(join(opt, "manifest.json"), JSON.stringify(cur));
  expect(rollbackManifests(opt).map((m) => m.release)).toEqual([cur.release, prev.release]);
  writeFileSync(join(opt, "manifest.json"), "{ not json");
  expect(() => rollbackManifests(opt)).toThrow();
});
