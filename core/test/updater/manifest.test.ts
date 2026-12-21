// Release discovery and verification (security-critical, docs/design/core-releases.md): the distro's main is the trust root, so
// an install takes only what the stable channel names, reads each manifest from main, never moves to an older release, and takes
// images only from the official namespace or their pinned upstream. Each refusal has its own reason. Driven through wire(): the
// release the installer or an update names (`verified`), and what the stable channel offers (`api.check`, `newest`).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { CoreManifest, RateLimited, Refused, archKey, createApi, fileStore, github, pendingSelfUpdateStore, readChannel, resumePending, runUpgrade, SelfUpdated, wire } from "../../src/updater/index.ts";
import { bundleOf, fakeVerify } from "./signed-world.ts";
import { fakeHost, h, manifest, memFs, PREVIOUS, TARGET, sha256, source, state } from "./world.ts";

/** What `verified(release)` says about a manifest the distro serves under its own name, on a host running `running`. */
const refusal = async (raw: Record<string, unknown>, running?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "verify-"));
  if (running) await fileStore(dir).write(state("good", { settled: true, to: manifest({ release: running }) }));
  const w = wire({ source: source({ manifests: { [String(raw.release)]: raw } }), dir, say: () => {} });
  const e = await w.verified(String(raw.release)).then(() => null, (x: unknown) => x);
  if (!(e instanceof Refused)) throw new Error("verified, expected a refusal");
  return e.message;
};
const verifies = async (raw: Record<string, unknown>, running?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "verify-"));
  if (running) await fileStore(dir).write(state("good", { settled: true, to: manifest({ release: running }) }));
  return (await wire({ source: source({ manifests: { [String(raw.release)]: raw } }), dir, say: () => {} }).verified(String(raw.release))).manifest;
};

describe("a named release is verified before anything is pulled", () => {
  test("each failed check refuses with a distinct reason", async () => {
    const reasons = [
      [/older than the running core-2026.12.21: downgrades are refused/, await refusal(manifest(), "core-2026.12.21")],
      [/images\.voice is outside ghcr\.io\/aiden-hq\//, await refusal(manifest({ images: { ...manifest().images, voice: `docker.io/someone/whisper@sha256:${h("7")}` } }))],
      [/names no kernel or updater binaries/, await refusal({ ...manifest(), updater: { "linux-amd64": `sha256:${h("d")}` } })],
      [/manifest is invalid/, await refusal({ ...manifest(), schema: -1 })],
    ] as const;
    for (const [re, msg] of reasons) expect(msg).toMatch(re);
    expect(new Set(reasons.map(([, m]) => m)).size).toBe(reasons.length);
  });

  test("the running release again is a repair and a fresh host takes any", async () => {
    expect(await verifies(manifest(), "core-2026.12.20")).toMatchObject({ release: "core-2026.12.20" });
    expect(await verifies(manifest())).toMatchObject({ release: "core-2026.12.20" });
  });

  test("a newer format stays pending unless the updater can replace itself, and only once its updater digests are named", async () => {
    const next = { ...manifest(), format: 2, shape: "new" };
    expect(await refusal(next)).toMatch(/needs a newer updater than this one reads: the update stays pending/);
    expect(await refusal({ ...next, updater: {} })).toMatch(/names no kernel or updater/);
    expect(await refusal({ ...next, release: "core-2026.12.1" }, "core-2026.12.13")).toMatch(/downgrades are refused/);
  });

  test("the updater's refusals name the condition, never a root command", async () => {
    const banned = [/aidenhq-updater/, /sudo/, /as root/, /run it again/, /<release>/];
    const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
    const refused = (p: Promise<unknown>) => p.then(() => "", text);
    // A newer manifest format, a dev-build host and a manual release: each names the condition and stays pending.
    const messages = [await refusal({ ...manifest(), format: 2, shape: "new" })];
    const dev = manifest({ release: `dev-${h("c", 40).slice(0, 12)}`, kernel: h("c", 40), base: PREVIOUS.release });
    const devDir = mkdtempSync(join(tmpdir(), "messages-dev-"));
    await fileStore(devDir).write(state("good", { settled: true, to: dev }));
    messages.push(await refused(wire({ source: source(), dir: devDir, say: () => {} }).newest()));
    messages.push(await refused(runUpgrade(fakeHost([]), fileStore(devDir), manifest(), { origin: "kernel", manifestSha256: h("9") })));
    const lineDir = mkdtempSync(join(tmpdir(), "messages-line-"));
    await fileStore(lineDir).write(state("good", { settled: true, to: manifest() }));
    messages.push(await refused(runUpgrade(fakeHost([]), fileStore(lineDir), dev, { origin: "kernel", manifestSha256: h("9") })));
    messages.push(await refused(runUpgrade(fakeHost([]), fileStore(lineDir), manifest({ upgrade: "manual" }), { origin: "kernel", manifestSha256: h("9") })));
    for (const m of messages) {
      expect(m.length).toBeGreaterThan(0);
      for (const b of banned) expect(m).not.toMatch(b);
    }
  });

  test("a kernel /update replaces the updater only for the reviewed manifest", async () => {
    const script = "#!/bin/sh\nexit 0\n";
    const bytes = new TextEncoder().encode(script);
    const digest = `sha256:${sha256(bytes)}`;
    const next = { ...manifest({ updater: { "linux-amd64": digest, "linux-arm64": digest } }), format: 2, shape: "new" };
    const reviewed = sha256(JSON.stringify(next));
    const arch = archKey();
    const world = (prefix: string) => {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      const bin = join(dir, "aidenhq-updater");
      writeFileSync(bin, "the running updater", { mode: 0o755 });
      const api = createApi(wire({ source: source({ manifests: { [next.release]: next }, binaries: { [`aidenhq-updater-${arch}`]: bytes } }), dir, bin, say: () => {} }).api);
      const update = (review: string) => api.fetch(new Request("http://updater/update", { method: "POST", body: JSON.stringify({ release: next.release, nightly: false, review: { manifest_sha256: review, verdict: "approved" } }) }));
      return { update, bin, dir };
    };
    // The review names this manifest: the updater records the approved run, replaces itself, and the service restarts into it.
    const matching = world("self-update-match-");
    await expect(matching.update(reviewed)).rejects.toBeInstanceOf(SelfUpdated);
    expect(readFileSync(matching.bin, "utf8")).toBe(script);
    expect(JSON.parse(readFileSync(join(matching.dir, "self-update.json"), "utf8"))).toEqual({ release: next.release, manifest_sha256: reviewed, force: false, nightly: false });
    // Another manifest's review is refused before anything is recorded or replaced.
    const other = world("self-update-other-");
    const r = await other.update(h("8"));
    expect(r.status).toBe(409);
    expect((await r.json()) as { error?: string }).toMatchObject({ error: "refused" });
    expect(readFileSync(other.bin, "utf8")).toBe("the running updater");
    expect(existsSync(join(other.dir, "self-update.json"))).toBe(false);
  });

  test("a newer-format release is offered for review by the fields every format keeps", async () => {
    const next = { ...manifest(), format: 2, shape: "new" };
    const dir = mkdtempSync(join(tmpdir(), "discover-"));
    await fileStore(dir).write(state("good", { settled: true, to: PREVIOUS }));
    const w = wire({ source: source({ channel: { newest: next.release, stops: [] }, manifests: { [next.release]: next } }), dir, say: () => {} });
    const got = await w.api.check();
    expect(got).toMatchObject({ release: next.release, kernel: next.kernel, manifest_sha256: sha256(JSON.stringify(next)), upgrade: "auto", notes: ["New: a thing"] });
    expect(got?.manifest).toMatchObject({ release: next.release, format: 2, shape: "new" });
  });

  test("a newer-format stop is taken before the readable release after it", async () => {
    const stop = { ...manifest({ release: "core-2026.12.15" }), format: 2, shape: "new" };
    const newest = manifest();
    const dir = mkdtempSync(join(tmpdir(), "discover-stop-"));
    await fileStore(dir).write(state("good", { settled: true, to: PREVIOUS }));
    const w = wire({ source: source({ channel: { newest: newest.release, stops: [stop.release] }, manifests: { [stop.release]: stop, [newest.release]: newest } }), dir, say: () => {} });
    const got = await w.api.check();
    expect(got).toMatchObject({ release: stop.release, kernel: stop.kernel });
    expect(got?.manifest).toMatchObject({ release: stop.release, format: 2 });
  });

  test("an approved update recorded for the restart resumes, and a run that already owns it is not started twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resume-self-"));
    const store = fileStore(dir, memFs([]));
    const pending = pendingSelfUpdateStore(dir);
    const digest = sha256(JSON.stringify(TARGET));
    await store.write(state("good", { settled: true, to: PREVIOUS }));
    await pending.write({ release: TARGET.release, manifest_sha256: digest, force: false, nightly: false });
    const host = fakeHost([]);
    await resumePending({
      store,
      pending,
      verify: async (release, sha256) => {
        expect(release).toBe(TARGET.release);
        expect(sha256).toBe(digest);
        return { manifest: TARGET, sha256: digest };
      },
      upgrade: (m, o) => runUpgrade(host, store, m, { origin: "kernel", manifestSha256: o.sha256, force: o.force, nightly: o.nightly }),
      selfUpdate: async () => {
        throw new Error("no updater binary to replace");
      },
    });
    expect(host.calls).toContain(`up ${TARGET.release}`);
    expect(await pending.read()).toBeNull();
    // state.json already records this request as a run: a startup after that only clears the record.
    await store.write(state("verified", { to: TARGET, manifestSha256: digest }));
    await pending.write({ release: TARGET.release, manifest_sha256: digest, force: false, nightly: false });
    let started = 0;
    await resumePending({
      store,
      pending,
      verify: async () => {
        started++;
        return { manifest: TARGET, sha256: digest };
      },
      upgrade: async () => void started++,
      selfUpdate: async () => {
        throw new Error("no updater binary to replace");
      },
    });
    expect(started).toBe(0);
    expect(await pending.read()).toBeNull();
    // A record a bad write left unreadable is dropped, never a startup failure.
    writeFileSync(join(dir, "self-update.json"), "{");
    expect(await pending.read()).toBeNull();
    expect(existsSync(join(dir, "self-update.json"))).toBe(false);
  });

  test("an upstream image is accepted only from its key's own repository", async () => {
    const withImages = (o: Record<string, string>) => manifest({ images: { ...manifest().images, ...o } });
    expect(await refusal(withImages({ postgres: `docker.io/someone/postgres@sha256:${h("b")}` }))).toMatch(/images\.postgres is outside/);
    expect(await verifies(withImages({ postgres: `docker.io/library/postgres@sha256:${h("d")}` }))).toMatchObject({ release: "core-2026.12.20" });
    expect(await refusal(withImages({ caddy: `docker.io/pgvector/pgvector@sha256:${h("c")}` }))).toMatch(/images\.caddy is outside/);
    expect(await verifies(withImages({ "voice-whisper": `ghcr.io/aiden-hq/voice-whisper@sha256:${h("7")}` }))).toMatchObject({ release: "core-2026.12.20" });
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

describe("the distro over GitHub's public files", () => {
  const MAIN = "https://raw.githubusercontent.com/Aiden-HQ/aidenhq-distro/main/core";
  const DOWNLOAD = "https://github.com/Aiden-HQ/aidenhq-distro/releases/download";
  const seen: string[] = [];
  const m20 = JSON.stringify(manifest());
  const bundle = bundleOf;
  const check = fakeVerify;
  let network = false;
  const get: typeof fetch = Object.assign(async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    if (network) throw new Error("connection reset");
    // Plain files beside the bundles say something else: a mutated main without a signature must change nothing.
    if (url === `${MAIN}/stable.json`) return new Response('{"newest":"core-2026.12.99","stops":[]}');
    if (url === `${MAIN}/releases/core-2026.12.20.json`) return new Response(JSON.stringify(manifest({ kernel: "f".repeat(40) })));
    if (url === `${MAIN}/stable.json.sigstore.json`) return new Response(bundle("stable.json", '{"newest":"core-2026.12.20","stops":[],"later":"ignored"}'));
    if (url === `${MAIN}/releases/core-2026.12.20.json.sigstore.json`) return new Response(bundle("core-2026.12.20.json", m20));
    // A bundle for another file's name, copied here.
    if (url === `${MAIN}/releases/core-2026.12.21.json.sigstore.json`) return new Response(bundle("core-2026.12.20.json", m20));
    if (url === `${MAIN}/releases/core-2026.12.22.json.sigstore.json`) return new Response("slow down", { status: 429, headers: { "retry-after": "60" } });
    // Cut, but its publishing failed: the manifest is on main, the release has no assets.
    if (url === `${MAIN}/releases/core-2026.12.24.json.sigstore.json`) return new Response(bundle("core-2026.12.24.json", '{"release":"core-2026.12.24"}'));
    // Cut and published, but never signed: the plain file is there, its bundle is not.
    if (url === `${MAIN}/releases/core-2026.12.25.json`) return new Response('{"release":"core-2026.12.25"}');
    if (url === `${DOWNLOAD}/core-2026.12.20/core-2026.12.20.json`) return new Response("{}");
    return new Response("not found", { status: 404 });
  }, { preconnect: () => {} });
  const source = github(get, { verify: check });
  /** An updater whose release source is GitHub's over `get`. */
  const onGithub = async <T>(fn: (w: ReturnType<typeof wire>) => Promise<T>) => fn(wire({ dir: mkdtempSync(join(tmpdir(), "gh-")), say: () => {}, source }));

  test("reads each manifest from the distro's main and assets from the release, and never the API", async () => {
    const got = await onGithub((w) => w.verified("core-2026.12.20"));
    expect(got.sha256).toBe(sha256(m20));
    expect(got.manifest.release).toBe("core-2026.12.20");
    expect((await onGithub((w) => w.newest(true))).manifest.release).toBe("core-2026.12.20");
    expect(seen.some((u) => u.includes("api.github.com"))).toBe(false);
  });

  test("only the signature bundle is fetched: a plain file beside it is never read, and the manifest is its verified payload", async () => {
    seen.length = 0;
    const got = await onGithub((w) => w.verified("core-2026.12.20"));
    expect(got.manifest.kernel).toBe(manifest().kernel);
    expect(seen.filter((u) => u.startsWith(MAIN))).toEqual([`${MAIN}/releases/core-2026.12.20.json.sigstore.json`]);
    seen.length = 0;
    expect((await readChannel(source)).newest).toBe("core-2026.12.20");
    expect(seen).toEqual([`${MAIN}/stable.json.sigstore.json`]);
  });

  test("refuses a name that is not a core release, a manifest naming another release, a release never cut or never published", async () => {
    const why = (release: string) => onGithub((w) => w.verified(release)).then(() => "verified", (e: unknown) => (e instanceof Refused ? e.message : "not a refusal"));
    expect(await why("core-2026.12.24")).toMatch(/not published yet/);
    expect(await why("../../evil")).toMatch(/./);
    expect(await why("../../evil")).not.toBe("verified");
    expect(await why("core-2026.12.21")).toMatch(/is not signed by the AidenHQ release workflow/);
    expect(await why("core-2026.12.23")).toMatch(/was never cut/);
  });

  test("an unsigned release or channel is refused, never read from its plain file", async () => {
    const why = (release: string) => onGithub((w) => w.verified(release)).then(() => "verified", (e: unknown) => (e instanceof Refused ? e.message : "not a refusal"));
    expect(await why("core-2026.12.25")).toMatch(/was never cut, or is not signed/);
    const bare = github(Object.assign(async (input: string | URL | Request) => String(input) === `${MAIN}/stable.json` ? new Response('{"newest":"core-2026.12.20","stops":[]}') : new Response("not found", { status: 404 }), { preconnect: () => {} }), { verify: check });
    await expect(readChannel(bare)).rejects.toThrow(/stable\.json is not signed by the AidenHQ release workflow/);
  });

  test("a network error is the network's, never a refusal", async () => {
    network = true;
    try {
      const e = await onGithub((w) => w.verified("core-2026.12.20")).then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(Refused);
      expect(await readChannel(source).then(() => null, (x: unknown) => x)).not.toBeInstanceOf(Refused);
    } finally {
      network = false;
    }
  });

  test("a rate limit is a wait, not a refusal", async () => {
    const e = await onGithub((w) => w.verified("core-2026.12.22")).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(Refused);
  });
});

describe("a release asset's download", () => {
  const ASSET = "core-2026.12.20";
  const FILE = "aidenhq-updater-linux-amd64";
  const BYTES = new TextEncoder().encode("the updater binary");
  type Init = Parameters<typeof fetch>[1];
  const fake = (fn: (url: string, init: Init) => Promise<Response>) => {
    const calls = { count: 0 };
    const get: typeof fetch = Object.assign(async (input: string | URL | Request, init?: Init) => {
      calls.count++;
      return fn(String(input), init);
    }, { preconnect: () => {} });
    return { get, calls };
  };
  // A response whose body ends only when its fetch signal aborts (the way a stalled download does), or after `afterMs`.
  const stream = (init: Init, afterMs?: number) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
          if (afterMs === undefined) return;
          setTimeout(() => {
            if (signal?.aborted) return;
            controller.enqueue(BYTES);
            controller.close();
          }, afterMs);
        },
      }),
      { status: 200 },
    );

  test("a body that stalls past its own deadline is aborted, retried, and succeeds", async () => {
    const { get, calls } = fake(async (_url, init) => (calls.count === 1 ? stream(init) : new Response(BYTES, { status: 200 })));
    const got = await github(get, { timeoutMs: 1_000, bodyTimeoutMs: 10, backoffMs: 0, sleep: async () => {} }).asset(ASSET, FILE);
    expect(got).toEqual(BYTES);
    expect(calls.count).toBe(2);
  });

  test("a slow body is bounded by its own deadline, not the short header deadline", async () => {
    const { get, calls } = fake(async (_url, init) => stream(init, 25));
    const got = await github(get, { timeoutMs: 5, bodyTimeoutMs: 1_000, sleep: async () => {} }).asset(ASSET, FILE);
    expect(got).toEqual(BYTES);
    expect(calls.count).toBe(1);
  });

  test("the published manifest asset keeps the short metadata deadline and is not retried", async () => {
    const { get, calls } = fake(async (_url, init) => stream(init, 50));
    await expect(github(get, { timeoutMs: 5, bodyTimeoutMs: 1_000, sleep: async () => {} }).asset(ASSET, `${ASSET}.json`)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(calls.count).toBe(1);
  });

  test("a timed-out attempt is retried with backoff and succeeds, and retries are bounded", async () => {
    let attempts = 0;
    const retrying = fake(async () => {
      if (++attempts === 1) throw new DOMException("The operation timed out.", "TimeoutError");
      return new Response(BYTES, { status: 200 });
    });
    const waits: number[] = [];
    const got = await github(retrying.get, { backoffMs: 2, sleep: async (ms) => void waits.push(ms) }).asset(ASSET, FILE);
    expect(got).toEqual(BYTES);
    expect([retrying.calls.count, attempts, waits]).toEqual([2, 2, [2]]);

    const exhausted = fake(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
    }));
    const waits2: number[] = [];
    await expect(github(exhausted.get, { timeoutMs: 5, backoffMs: 2, sleep: async (ms) => void waits2.push(ms) }).asset(ASSET, FILE)).rejects.toMatchObject({ name: "TimeoutError" });
    expect([exhausted.calls.count, waits2]).toEqual([3, [2, 4]]);
  });

  test("a 404 stays the not-published refusal without a retry", async () => {
    const { get, calls } = fake(async () => new Response("not found", { status: 404 }));
    const e = await github(get, { backoffMs: 0, sleep: async () => {} }).asset(ASSET, FILE).then(() => null, (x: unknown) => x);
    if (!(e instanceof Refused)) throw new Error("expected a refusal");
    expect(e.message).toBe(`release not published yet: ${ASSET} has no asset ${FILE} (its publishing may still be running): try again shortly`);
    expect(calls.count).toBe(1);
  });

  test("a 403/429 rate limit throws RateLimited without a retry", async () => {
    const responses = [
      () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } }),
      () => new Response("rate limit", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    ];
    for (const response of responses) {
      const { get, calls } = fake(async () => response());
      const e = await github(get, { backoffMs: 0, sleep: async () => {} }).asset(ASSET, FILE).then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(RateLimited);
      expect(calls.count).toBe(1);
    }
  });

  test("a 408 or 5xx is retried and can succeed; another 4xx is not retried", async () => {
    for (const status of [408, 502]) {
      const { get, calls } = fake(async () => (calls.count === 1 ? new Response("transient", { status }) : new Response(BYTES, { status: 200 })));
      expect(await github(get, { backoffMs: 0, sleep: async () => {} }).asset(ASSET, FILE)).toEqual(BYTES);
      expect(calls.count).toBe(2);
    }

    const forbidden = fake(async () => new Response("nope", { status: 400 }));
    await expect(github(forbidden.get, { backoffMs: 0, sleep: async () => {} }).asset(ASSET, FILE)).rejects.toThrow(/^GET .*: 400$/);
    expect(forbidden.calls.count).toBe(1);
  });

  test("a metadata read keeps its short deadline and is not retried", async () => {
    const { get, calls } = fake(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
    }));
    await expect(github(get, { timeoutMs: 5, sleep: async () => {} }).channel()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(calls.count).toBe(1);
  });
});

describe("the stable channel file", () => {
  const checked = async (channel: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "chan-"));
    await fileStore(dir).write(state("good", { settled: true, to: manifest({ release: "core-2026.12.13" }) }));
    return wire({ source: source({ channel, manifests: { "core-2026.12.20": manifest() } }), dir, say: () => {} }).api.check();
  };
  test("no channel file or an empty one offers nothing, a stop without a newest is ignored, a broken one is refused", async () => {
    expect(await checked(undefined)).toBeNull();
    expect(await checked({ newest: null, stops: [] })).toBeNull();
    expect(await checked({ newest: null, stops: ["core-2026.12.8.12"] })).toBeNull();
    await expect(checked({ newest: "latest", stops: [] })).rejects.toBeInstanceOf(Refused);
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

// The installer's rerun after a self-update, in a compiled binary like the shipped updater: a new binary is renamed over the running
// one (on Linux the running one then reads `<path> (deleted)`), and the same command runs again, with its arguments, by the new one.
test("a binary that replaced itself runs the same command again by the new binary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rerun-"));
  try {
    const bin = join(dir, "aidenhq-updater");
    const main = join(dir, "main.ts");
    writeFileSync(
      main,
      `import { renameSync } from "node:fs";
import { rerunSelf } from ${JSON.stringify(join(import.meta.dir, "../../src/updater/index.ts"))};
renameSync(${JSON.stringify(join(dir, "replacement"))}, ${JSON.stringify(bin)});
// Read only now, as a binary that reads its path late would: on Linux this is \`<path> (deleted)\`.
process.exit(rerunSelf(process.execPath, process.argv.slice(2)));`,
    );
    const built = Bun.spawnSync([process.execPath, "build", "--compile", "--outfile", bin, main], { stdout: "pipe", stderr: "pipe" });
    expect(built.stderr.toString()).not.toContain("error");
    writeFileSync(join(dir, "replacement"), `#!/bin/sh\necho "new binary: $*"\n`, { mode: 0o755 });
    const r = Bun.spawnSync([bin, "install", "--exposure", "auto"], { stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString().trim()).toBe("new binary: install --exposure auto");
    expect(r.exitCode).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
