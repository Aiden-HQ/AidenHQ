// Release verification (security-critical, spec 4.13 and the plan's "Release manifest"): each failed check refuses with its
// own reason, and a newer format asks for a self-update only after the release's origin is proven.
import { describe, expect, test } from "bun:test";
import { CoreManifest, RateLimited, Refused, fetchPublished, github, verifyManifest, type VerifyCtx } from "../../src/updater/index.ts";
import { KERNEL, RUNNING_KERNEL, RUN_URL, TAG_COMMIT, h, manifest, sha256, source, world, type GitHubWorld } from "./world.ts";

const ctx = (w: GitHubWorld, o: Partial<VerifyCtx> = {}): VerifyCtx => ({
  source: source(w), assetSha256: sha256(JSON.stringify(w.asset)), runningKernel: RUNNING_KERNEL, explicit: false, origin: "cli", review: null, ...o,
});
const refusal = async (w: GitHubWorld, o: Partial<VerifyCtx> = {}) => {
  try {
    await verifyManifest(w.asset, ctx(w, o));
  } catch (e) {
    expect(e).toBeInstanceOf(Refused);
    return e instanceof Error ? e.message : "";
  }
  throw new Error("verified, expected a refusal");
};

describe("verifyManifest", () => {
  test("a release that passes every check comes back typed", async () => {
    const w = world();
    expect(await verifyManifest(w.asset, ctx(w))).toMatchObject({ release: "core-2026.12.20", kernel: KERNEL, schema: 17, tested: RUN_URL });
  });

  test("each failed check refuses with a distinct reason", async () => {
    const base = world();
    const reasons = [
      [/not the file at its tag/, await refusal(world({ asset: { ...base.asset, images: { ...manifest().images, aidenhq: `ghcr.io/aiden-hq/aidenhq@sha256:${h("0")}` } } }))],
      [/tag commit 333333333333 is not on Aiden-HQ\/aidenhq-distro main/, await refusal(world({ tagOnMain: false }))],
      [/kernel 222222222222 is not on Aiden-HQ\/AidenHQ main/, await refusal(world({ kernelOnMain: false }))],
      [/does not descend from the running kernel/, await refusal(world({ descends: false }))],
      [/no tested stamp/, await refusal(world({ asset: base.file }))],
      [/does not name a successful release-core run/, await refusal(world({ run: { ...base.run, path: ".github/workflows/release.yml" } }))],
      [/images\.voice is outside ghcr\.io\/aiden-hq\//, await refusal((() => {
        const { tested: _t, ...file } = manifest({ images: { ...manifest().images, voice: `docker.io/someone/whisper@sha256:${h("7")}` } });
        return world({ file, asset: { ...file, tested: RUN_URL } });
      })())],
      [/is a pre-release/, await refusal(world({ prerelease: true }))],
      [/has no update review/, await refusal(base, { origin: "kernel" })],
      [/review names another manifest/, await refusal(base, { origin: "kernel", review: { manifestSha256: h("8") } })],
      [/ci-required .* is not green/, await refusal(world({ ciGreen: false }))],
    ] as const;
    for (const [re, msg] of reasons) expect(msg).toMatch(re);
    expect(new Set(reasons.map(([, m]) => m)).size).toBe(reasons.length);
  });

  test("the tested stamp must be the tag's own successful run on the tag's commit", async () => {
    const base = world();
    for (const run of [{ ...base.run, head_sha: h("4", 40) }, { ...base.run, conclusion: "failure" }, { ...base.run, event: "workflow_dispatch", head_branch: "main" }, { ...base.run, event: "push", head_branch: "core-2026.12.13" }, { ...base.run, event: "schedule" },
      // A dispatch on a branch named like the tag: the tag-only jobs were skipped, and the run still says success.
      { ...base.run, jobs: { verify: "skipped", publish: "skipped", latest: "skipped" } }, { ...base.run, jobs: {} }]) {
      expect(await refusal(world({ run }))).toMatch(/does not name a successful release-core run/);
    }
    expect(await verifyManifest(base.asset, ctx(world({ run: { ...base.run, event: "push" } })))).toMatchObject({ release: "core-2026.12.20" });
  });

  test("a run still going is a plain error, retried later, not a refusal", async () => {
    const w = world();
    const err = await verifyManifest(w.asset, ctx(world({ run: { ...w.run, status: "in_progress", conclusion: null } }))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(Refused);
  });

  test("an explicit request may take a verified pre-release; a kernel review with the asset's sha256 passes", async () => {
    const w = world({ prerelease: true });
    expect(await verifyManifest(w.asset, ctx(w, { explicit: true, origin: "kernel", review: { manifestSha256: sha256(JSON.stringify(w.asset)) } }))).toMatchObject({ release: "core-2026.12.20" });
  });

  test("a fresh install (no running kernel) skips only the descent check", async () => {
    const w = world({ descends: false });
    expect(await verifyManifest(w.asset, ctx(w, { runningKernel: null }))).toMatchObject({ kernel: KERNEL });
  });

  test("format 2 asks for a self-update, but only once the release's origin is proven", async () => {
    const { tested: _t, ...base } = manifest();
    const file = { ...base, format: 2, images: "a new shape" };
    const w = world({ file, asset: { ...file, tested: RUN_URL } });
    expect(await verifyManifest(w.asset, ctx(w))).toEqual({ needsSelfUpdate: true, release: "core-2026.12.20", updater: manifest().updater });
    expect(await refusal(world({ file, asset: { ...file, tested: RUN_URL }, tagOnMain: false }))).toMatch(/not on Aiden-HQ\/aidenhq-distro main/);
    expect(await refusal(world({ file, asset: { ...file, tested: RUN_URL } }), { origin: "kernel" })).toMatch(/no update review/);
    // The kernel is proven before a newer binary from the release may run.
    expect(await refusal(world({ file, asset: { ...file, tested: RUN_URL }, kernelOnMain: false }))).toMatch(/kernel 222222222222 is not on/);
    expect(await refusal(world({ file, asset: { ...file, tested: RUN_URL }, descends: false }))).toMatch(/does not descend/);
  });

  test("an upstream image is accepted only from its key's own repository", async () => {
    const withImages = (images: Record<string, string>) => {
      const { tested: _t, ...file } = manifest({ images });
      return world({ file, asset: { ...file, tested: RUN_URL } });
    };
    expect(await refusal(withImages({ ...manifest().images, postgres: `docker.io/someone/postgres@sha256:${h("b")}` }))).toMatch(/images\.postgres is outside/);
    const stock = withImages({ ...manifest().images, postgres: `docker.io/library/postgres@sha256:${h("d")}` });
    expect(await verifyManifest(stock.asset, ctx(stock))).toMatchObject({ release: "core-2026.12.20" });
    expect(await refusal(withImages({ ...manifest().images, caddy: `docker.io/pgvector/pgvector@sha256:${h("c")}` }))).toMatch(/images\.caddy is outside/);
    const fine = withImages({ ...manifest().images, "voice-whisper": `ghcr.io/aiden-hq/voice-whisper@sha256:${h("7")}` });
    expect(await verifyManifest(fine.asset, ctx(fine))).toMatchObject({ release: "core-2026.12.20" });
  });

  test("a tampered key is caught even when the manifest schema would drop it", async () => {
    const w = world();
    expect(await refusal(world({ asset: { ...w.asset, extra: "injected" } }))).toMatch(/not the file at its tag/);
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
    expect(bad({ upgrade: "sometimes" })).toBe(false);
    expect(bad({ schema: -1 })).toBe(false);
    expect(bad({ notes: [1] })).toBe(false);
  });
});

describe("github() and fetchPublished", () => {
  const D = "https://api.github.com/repos/Aiden-HQ/aidenhq-distro";
  const P = "https://api.github.com/repos/Aiden-HQ/AidenHQ";
  const routes: Record<string, unknown> = {
    [`${D}/git/ref/tags/core-2026.12.20`]: { object: { type: "tag", sha: h("5", 40) } },
    [`${D}/git/tags/${h("5", 40)}`]: { object: { type: "commit", sha: TAG_COMMIT } },
    [`${D}/compare/${TAG_COMMIT}...main`]: { status: "ahead" },
    [`${P}/compare/${KERNEL}...main`]: { status: "diverged" },
    [`${P}/compare/${RUNNING_KERNEL}...${KERNEL}`]: { status: "identical" },
    [`${D}/releases/tags/core-2026.12.20`]: { draft: false, prerelease: true },
    // Attempt 2 re-ran only latest, which had failed in attempt 1.
    [`${D}/actions/runs/42/jobs?filter=all&per_page=100`]: { jobs: [
      { name: "latest", conclusion: "success", run_attempt: 2 }, { name: "verify", conclusion: "success", run_attempt: 1 },
      { name: "publish", conclusion: "success", run_attempt: 1 }, { name: "latest", conclusion: "failure", run_attempt: 1 },
    ] },
    [`${D}/actions/runs/42`]: { path: ".github/workflows/release-core.yml", head_sha: TAG_COMMIT, head_branch: "core-2026.12.20", event: "workflow_dispatch", status: "completed", conclusion: "success" },
    [`${P}/commits/${KERNEL}/check-runs?check_name=ci-required&per_page=20`]: { check_runs: [
      { app: { slug: "github-actions" }, status: "completed", conclusion: "failure", started_at: "2026-12-05T00:00:00Z" },
      { app: { slug: "github-actions" }, status: "completed", conclusion: "success", started_at: "2026-12-06T00:00:00Z" },
    ] },
    // A newer green check of the same name from another app does not count.
    [`${P}/commits/${RUNNING_KERNEL}/check-runs?check_name=ci-required&per_page=20`]: { check_runs: [
      { app: { slug: "github-actions" }, status: "completed", conclusion: "failure", started_at: "2026-12-05T00:00:00Z" },
      { app: { slug: "some-other-app" }, status: "completed", conclusion: "success", started_at: "2026-12-06T00:00:00Z" },
    ] },
  };
  const get: typeof fetch = Object.assign(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === `https://raw.githubusercontent.com/Aiden-HQ/aidenhq-distro/${TAG_COMMIT}/core/releases/core-2026.12.20.json`) return new Response('{"release":"core-2026.12.20"}');
    if (url === "https://github.com/Aiden-HQ/aidenhq-distro/releases/download/core-2026.12.20/core-2026.12.20.json") return new Response('{"release":"core-2026.12.20"}');
    if (url === "https://github.com/Aiden-HQ/aidenhq-distro/releases/download/core-2026.12.21/core-2026.12.21.json") return new Response('{"release":"core-2026.12.20"}');
    if (url === `${D}/actions/runs/500`) return new Response("busy", { status: 500 });
    return url in routes ? Response.json(routes[url]) : new Response("not found", { status: 404 });
  }, { preconnect: () => {} });

  test("reads each fact from the fixed official repositories", async () => {
    const gh = github(get);
    expect(await gh.tagCommit("core-2026.12.20")).toBe(TAG_COMMIT);
    expect(await gh.tagCommit("core-2026.12.21")).toBeNull();
    expect(await gh.onMain("distro", TAG_COMMIT)).toBe(true);
    expect(await gh.onMain("product", KERNEL)).toBe(false);
    expect(await gh.onMain("product", h("6", 40))).toBe(false);
    expect(await gh.descends(RUNNING_KERNEL, KERNEL)).toBe(true);
    expect(await gh.fileAt(TAG_COMMIT, "core/releases/core-2026.12.20.json")).toBe('{"release":"core-2026.12.20"}');
    expect(await gh.release("core-2026.12.20")).toEqual({ draft: false, prerelease: true });
    expect(await gh.run("42")).toMatchObject({ head_sha: TAG_COMMIT, conclusion: "success", jobs: { verify: "success", publish: "success", latest: "success" } });
    expect(await gh.ciGreen(KERNEL)).toBe(true);
    expect(await gh.ciGreen(RUNNING_KERNEL)).toBe(false);
    await expect(gh.run("500")).rejects.toThrow(/500/);
    await expect(gh.release("core-2026.12.21")).rejects.toThrow(/404/);
  });

  test("fetchPublished hashes the asset's bytes and refuses a name that is not a core release", async () => {
    const got = await fetchPublished(github(get), "core-2026.12.20");
    expect(got).toEqual({ raw: { release: "core-2026.12.20" }, sha256: sha256('{"release":"core-2026.12.20"}') });
    await expect(fetchPublished(github(get), "../../evil")).rejects.toBeInstanceOf(Refused);
    await expect(fetchPublished(github(get), "core-2026.12.21")).rejects.toThrow(/names another release/);
  });

  test("a release whose asset is not there yet is refused as not published yet, with when to retry", async () => {
    const e = await github(get).asset("core-2026.12.30", "core-2026.12.30.json").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Refused);
    expect((e as Error).message).toBe("release not published yet: core-2026.12.30 has no asset core-2026.12.30.json (its publishing may still be running): try again shortly");
  });

  test("an API refusal with no calls left names the reset time, and is not a verdict on the release", async () => {
    const reset = Math.floor(Date.now() / 1000) + 25 * 60;
    const spent: typeof fetch = Object.assign(async () => new Response("rate limited", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "60", "x-ratelimit-reset": String(reset) } }), { preconnect: () => {} });
    let sent = 0;
    const counted: typeof fetch = Object.assign(async (...a: Parameters<typeof fetch>) => (sent++, spent(...a)), { preconnect: () => {} });
    const gh = github(counted);
    const e = await gh.graduated().catch((x: unknown) => x);
    // Refused once, it is not asked again before the reset.
    expect(await gh.release("core-2026.12.20").catch((x: unknown) => x)).toBe(e);
    expect(sent).toBe(1);
    expect(e).toBeInstanceOf(RateLimited);
    expect(e).not.toBeInstanceOf(Refused);
    expect((e as RateLimited).resetAt).toBe(reset * 1000);
    expect((e as Error).message).toContain(new Date(reset * 1000).toISOString());
    expect((e as Error).message).not.toBe("GET https://api.github.com/x: 403");
    const wait: typeof fetch = Object.assign(async () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }), { preconnect: () => {} });
    expect(((await github(wait).graduated().catch((x: unknown) => x)) as RateLimited).resetAt).toBeGreaterThan(Date.now() + 100_000);
    // A secondary limit sends no quota headers: a 429 or a rate-limit message still waits.
    const secondary: typeof fetch = Object.assign(async () => new Response("You have exceeded a secondary rate limit.", { status: 403 }), { preconnect: () => {} });
    expect(await github(secondary).graduated().catch((x: unknown) => x)).toBeInstanceOf(RateLimited);
    const bare: typeof fetch = Object.assign(async () => new Response("", { status: 429 }), { preconnect: () => {} });
    expect(await github(bare).graduated().catch((x: unknown) => x)).toBeInstanceOf(RateLimited);
    // A 403 that is not a spent budget stays a plain error.
    const denied: typeof fetch = Object.assign(async () => new Response("no", { status: 403, headers: { "x-ratelimit-remaining": "40" } }), { preconnect: () => {} });
    expect(await github(denied).graduated().catch((x: unknown) => x)).not.toBeInstanceOf(RateLimited);
  });

  test("the token goes to the API only; an unchanged API answer is asked again by ETag and a 304 is served from memory", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const etagged: typeof fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url: String(input), headers });
      if (String(input).includes("api.github.com")) return headers["if-none-match"] === '"v1"' ? new Response(null, { status: 304 }) : Response.json([{ tag_name: "core-2026.12.20", draft: false, prerelease: false }], { headers: { etag: '"v1"' } });
      return new Response("bytes");
    }, { preconnect: () => {} });
    const gh = github(etagged, { token: "tkn" });
    expect(await gh.graduated()).toEqual(["core-2026.12.20"]);
    expect(await gh.graduated()).toEqual(["core-2026.12.20"]);
    expect(seen[0]?.headers.authorization).toBe("Bearer tkn");
    expect(seen[1]?.headers["if-none-match"]).toBe('"v1"');
    await gh.asset("core-2026.12.20", "core-2026.12.20.json");
    expect(seen[2]?.headers.authorization).toBeUndefined();
  });
});
