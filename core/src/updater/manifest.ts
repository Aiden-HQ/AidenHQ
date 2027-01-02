// Release discovery and verification (docs/design/core-releases.md). The distro's release workflow is the trust root: the channel
// file names the releases an install takes, each release's manifest is read from main as a Sigstore bundle that must verify
// (signed.ts), and the manifest pins the updater binaries by sha256 and every image by digest. A failed check throws Refused (never
// installed, told once); any other error is the network's, and the caller retries it.
import { createHash } from "node:crypto";
import { z } from "zod";
import { ASSET_DOWNLOAD, CORE_NAME, CoreManifest, FORMAT, UpdaterDigests, chooseRelease, compareCore, isDev, untrustedImage } from "./decide.ts";
import { isMap } from "../kinds/index.ts";
import { Refused } from "./refused.ts";
import { verifySigned } from "./signed.ts";

export { Refused };

// Frozen into every install (docs/design/core-releases.md "The contract"): never moved without a stop that reads the new place.
const DISTRO = "Aiden-HQ/aidenhq-distro";
const MAIN = `https://raw.githubusercontent.com/${DISTRO}/main/core`;
const DOWNLOAD = `https://github.com/${DISTRO}/releases/download`;

/** A release is in a newer manifest format than this updater reads: the kernel path replaces the updater under the update lock once
 *  the request's review and eligibility checks pass (api.ts /update), then the service restarts into it. */
export class SelfUpdateRequired extends Error {
  release: string;
  sha256: string;
  updater: string;
  constructor(release: string, sha256: string, updater: string) {
    super(`${release} is in a newer manifest format than this updater reads`);
    this.release = release;
    this.sha256 = sha256;
    this.updater = updater;
  }
}
/** GitHub refused the download for its rate limit: not a verdict on any release, so callers retry after `resetAt` (epoch ms). */
export class RateLimited extends Error {
  resetAt: number;
  constructor(message: string, resetAt: number) {
    super(message);
    this.resetAt = resetAt;
  }
}

/** The refusal GitHub sends when a budget is gone, as a RateLimited naming the reset: a 429, or a 403 with no calls remaining, a retry-after, or a rate-limit message. Null for any other response. */
export async function rateLimited(r: Response, url: string, now = Date.now()): Promise<RateLimited | null> {
  if (r.status !== 403 && r.status !== 429) return null;
  const after = Number(r.headers.get("retry-after"));
  const spent = r.headers.get("x-ratelimit-remaining") === "0";
  if (r.status === 403 && !spent && !(after > 0) && !/rate limit|abuse/i.test(await r.clone().text().catch(() => ""))) return null;
  const reset = Number(r.headers.get("x-ratelimit-reset"));
  // With no deadline from GitHub, wait a conservative ten minutes.
  const resetAt = after > 0 ? now + after * 1000 : spent && reset > 0 ? reset * 1000 : now + 600_000;
  const mins = Math.max(1, Math.ceil((resetAt - now) / 60_000));
  return new RateLimited(`GitHub's rate limit for this server is used up (${new URL(url).host}): it resets at ${new Date(resetAt).toISOString()} (in about ${mins} min), and the check is tried again then`, resetAt);
}

/** The stable channel (the distro's `core/stable.json`): the newest promoted release and every required stop. Unknown keys are
 * ignored, so the file may grow; `newest: null` (or no file yet) means nothing is promoted. */
export const Channel = z.object({ newest: z.string().regex(CORE_NAME).nullable(), stops: z.array(z.string().regex(CORE_NAME)) });
export type Channel = z.infer<typeof Channel>;
const EMPTY: Channel = { newest: null, stops: [] };

/** What discovery and verification read; `github()` is the real one. */
export interface ReleaseSource {
  /** The stable channel file's bytes (`core/stable.json`), as the distro's release workflow signed them. */
  channel(): Promise<Uint8Array | null>;
  /** A release's manifest file on the distro's main (`core/releases/<name>.json`), as signed; null when no signed manifest of that name is there. */
  manifest(name: string): Promise<Uint8Array | null>;
  /** A release asset's bytes (the updater binaries, the published manifest); Refused when the release has none (not published). */
  asset(release: string, file: string): Promise<Uint8Array>;
}

type VerifyCtx = {
  /** sha256 hex of the manifest's bytes, the ones `raw` was parsed from. */
  assetSha256: string;
  /** The release running now; null on a fresh install. */
  running: string | null;
  /** kernel: its reviewed POST /update, which must carry the review; cli and install: the owner's own authority. */
  origin: "kernel" | "cli" | "install";
  review: { manifestSha256: string } | null;
};

/** A release in a format newer than this binary reads: the updater replaces itself from it first, then verifies it again. */
type NeedsSelfUpdate = { needsSelfUpdate: true; release: string; kernel: string; updater: CoreManifest["updater"] };
// The fields every format keeps: what a self-update needs before a newer binary runs.
const Stable = z.object({ kernel: z.string().regex(/^[0-9a-f]{40}$/), updater: UpdaterDigests });

/** The stable channel, or an empty one before the first promotion. A file that does not parse is refused, never read as empty. */
export async function readChannel(source: ReleaseSource): Promise<Channel> {
  const bytes = await source.channel();
  if (!bytes) return EMPTY;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Refused("the stable channel file is not JSON");
  }
  const c = Channel.safeParse(raw);
  if (!c.success) throw new Refused(`the stable channel file is invalid: ${c.error.issues[0]?.message ?? "unknown shape"}`);
  return c.data.newest ? c.data : EMPTY;
}

/** The release's manifest from the distro's main: parsed, and the sha256 of its bytes (what the update review names). Only a
 * published release counts: main holds the manifest of a cut whose publishing failed too, and its `<name>.json` asset is
 * public only once the release is. */
export async function fetchPublished(source: ReleaseSource, release: string): Promise<{ raw: unknown; sha256: string }> {
  if (!CORE_NAME.test(release)) throw new Refused(`${JSON.stringify(release.slice(0, 60))} is not a core release name`);
  const bytes = await source.manifest(release);
  if (!bytes) throw new Refused(`${release} was never cut, or is not signed: the distro's main has no signed core/releases/${release}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Refused(`${release}'s manifest is not JSON`);
  }
  if (!isMap(raw) || raw.release !== release) throw new Refused(`the manifest cut as ${release} names another release`);
  await source.asset(release, `${release}.json`);
  return { raw, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** The checks every release passes before anything is pulled. */
function verifyManifest(raw: unknown, ctx: VerifyCtx): CoreManifest | NeedsSelfUpdate {
  if (!isMap(raw)) throw new Refused("the manifest is not a JSON object");
  const name = raw.release;
  if (typeof name !== "string" || !CORE_NAME.test(name)) throw new Refused("the manifest does not name a core release");
  if (ctx.origin === "kernel") {
    if (!ctx.review) throw new Refused(`${name} has no update review`);
    if (ctx.review.manifestSha256 !== ctx.assetSha256) throw new Refused(`the update review names another manifest than ${name}'s`);
  }
  // The same release again is a repair; an older one would run new data on old code.
  if (ctx.running && compareCore(name, ctx.running) < 0) throw new Refused(`${name} is older than the running ${ctx.running}: downgrades are refused`);
  const stable = Stable.safeParse(raw);
  if (!stable.success) throw new Refused(`${name}'s manifest names no kernel or updater binaries`);
  if (typeof raw.format === "number" && Number.isInteger(raw.format) && raw.format > FORMAT) return { needsSelfUpdate: true, release: name, kernel: stable.data.kernel, updater: stable.data.updater };
  const parsed = CoreManifest.safeParse(raw);
  if (!parsed.success) throw new Refused(`${name}'s manifest is invalid: ${parsed.error.issues[0]?.message ?? "unknown shape"}`);
  const m = parsed.data;
  const outside = untrustedImage(m);
  if (outside) throw new Refused(`${name}'s ${outside} is outside ghcr.io/aiden-hq/ and is not its pinned upstream repository`);
  return m;
}

/** Deadlines and retries for the GitHub source: a ~112 MB asset gets its own body deadline and transient retries. */
type GithubOptions = {
  /** A metadata read (channel, manifest) and an asset's response headers finish within this (default 30 s). */
  timeoutMs?: number;
  /** An asset's body finishes within this once its headers arrive (default 15 min: the updater binary is ~112 MB). */
  bodyTimeoutMs?: number;
  /** The signature check (tests only: production is `verifySigned`, which trusts the embedded Sigstore root and the distro's workflow identity). */
  verify?: typeof verifySigned | undefined;
  /** Transient asset-download failures retried before failing (default 2: three attempts in all). */
  retries?: number;
  /** The wait before the first asset retry, doubled each retry (default 2 s, then 4 s). */
  backoffMs?: number;
  /** The wait between retries (default setTimeout). */
  sleep?: (ms: number) => Promise<void>;
};

class HttpError extends Error {
  status: number;
  constructor(url: string, status: number) {
    super(`GET ${url}: ${status}`);
    this.status = status;
  }
}

// ignore: the response is being discarded, so a failed cancel has nothing to report
const discard = (r: Response) => r.body?.cancel().catch(() => {});
const timedOut = () => new DOMException("The operation timed out.", "TimeoutError");
const transient = (e: unknown): boolean => (e instanceof HttpError ? e.status === 408 || e.status >= 500 : !(e instanceof Refused) && !(e instanceof RateLimited));
/** What a failed download's error says went wrong: its deadline passed (a host that slept through it too), or the network or the release host failed it. */
export function causeOf(e: unknown): "timeout" | "network" | undefined {
  if (e instanceof Error && e.name === "TimeoutError") return "timeout";
  if (e instanceof HttpError || e instanceof RateLimited) return "network";
  // Bun's fetch names a connection never made or cut by its code.
  return e instanceof Error && "code" in e && /^(E?CONN|Connection|ENOTFOUND|EAI_|ENETUNREACH|EHOSTUNREACH|FailedToOpenSocket)/.test(String(e.code)) ? "network" : undefined;
}
/** Null when the file does not exist (404); a spent rate limit or another non-ok status throws. */
async function checkResponse(r: Response, url: string): Promise<Response | null> {
  if (r.status === 404) {
    await discard(r);
    return null;
  }
  const limited = await rateLimited(r, url);
  if (limited) {
    await discard(r);
    throw limited;
  }
  if (!r.ok) {
    await discard(r);
    throw new HttpError(url, r.status);
  }
  return r;
}

/** The ReleaseSource over GitHub's public file and release downloads: no API, no token. */
export function github(get: typeof fetch = fetch, o: GithubOptions = {}): ReleaseSource {
  const timeoutMs = o.timeoutMs ?? ASSET_DOWNLOAD.timeoutMs;
  const bodyTimeoutMs = o.bodyTimeoutMs ?? ASSET_DOWNLOAD.bodyMs;
  const retries = o.retries ?? ASSET_DOWNLOAD.retries;
  const backoffMs = o.backoffMs ?? ASSET_DOWNLOAD.backoffMs;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const headers = { "user-agent": "aidenhq-updater" };

  const read = async (url: string): Promise<Uint8Array | null> => {
    const r = await checkResponse(await get(url, { headers, signal: AbortSignal.timeout(timeoutMs) }), url);
    return r ? new Uint8Array(await r.arrayBuffer()) : null;
  };

  // An asset download waits `timeoutMs` for its headers and `bodyTimeoutMs` for the body: one signal cannot bound both (Bun's
  // AbortSignal.timeout would cut the ~112 MB body off with its headers). A transient failure is retried `retries` times.
  const download = async (url: string): Promise<Uint8Array | null> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const ctrl = new AbortController();
        const cut = () => ctrl.abort(timedOut());
        let timer = setTimeout(cut, timeoutMs);
        try {
          const r = await checkResponse(await get(url, { headers, signal: ctrl.signal }), url);
          if (!r) return null;
          clearTimeout(timer);
          timer = setTimeout(cut, bodyTimeoutMs);
          return new Uint8Array(await r.arrayBuffer());
        } finally {
          clearTimeout(timer);
        }
      } catch (e) {
        if (attempt >= retries || !transient(e)) throw e;
        await sleep(backoffMs * 2 ** attempt);
      }
    }
  };

  // Only the signature bundle is fetched, once per file; the file's bytes are the bundle's verified payload. A plain file served beside
  // it is never read, so there is no pairing to race and no unsigned fallback.
  const signed = async (path: string, file: string): Promise<Uint8Array | null> => {
    const bundle = await read(`${MAIN}/${path}.sigstore.json`);
    return bundle ? (o.verify ?? verifySigned)(bundle, file) : null;
  };

  return {
    async channel() {
      const bytes = await signed("stable.json", "stable.json");
      if (!bytes) throw new Refused("stable.json is not signed by the AidenHQ release workflow (the distro has no signature bundle for it)");
      return bytes;
    },
    manifest: (name) => signed(`releases/${name}.json`, `${name}.json`),
    async asset(release, file) {
      const url = `${DOWNLOAD}/${release}/${file}`;
      // The published manifest is tiny metadata (its lack is the "not published" refusal); only the updater binary is the
      // ~112 MB download whose body needs its own deadline.
      const bytes = file === `${release}.json` ? await read(url) : await download(url);
      if (!bytes) throw new Refused(`release not published yet: ${release} has no asset ${file} (its publishing may still be running): try again shortly`);
      return bytes;
    },
  };
}

/** The releases this host may take, each verified end to end: a named one (the owner's own authority for the root CLI), the stable
 *  channel's pick for an update (`choose(false)`), or a fresh install's (`choose(true)`). A release in a newer format than this
 *  binary reads goes to `selfUpdate` (its updater digest for this host's `arch`), which never returns. */
export function releaseChoice(d: { source: ReleaseSource; running(): Promise<CoreManifest | null>; arch: "linux-amd64" | "linux-arm64"; selfUpdate(release: string, sha256: string): Promise<never> }) {
  type Ready = { manifest: CoreManifest; sha256: string };
  /** A newer-format release this binary cannot read: the contract-stable fields and the raw manifest for the kernel's review. */
  type Discovery = { self: true; release: string; kernel: string; sha256: string; updater: CoreManifest["updater"]; raw: Record<string, unknown> };
  type Choice = Ready | Discovery;

  /** A listed release, read as far as this binary can: its full manifest, or a newer format's stable fields and raw manifest. */
  async function inspect(release: string, check?: (kernel: string) => Promise<void>): Promise<Choice> {
    const { raw, sha256 } = await fetchPublished(d.source, release);
    // The caller's own check on this very manifest's kernel, before anything (a self-update) changes the host.
    if (check) {
      const k = Stable.pick({ kernel: true }).safeParse(raw);
      if (!k.success) throw new Refused(`${release}'s manifest names no kernel`);
      await check(k.data.kernel);
    }
    const v = verifyManifest(raw, { assetSha256: sha256, running: (await d.running())?.release ?? null, origin: "cli", review: null });
    if ("needsSelfUpdate" in v) return { self: true, release: v.release, kernel: v.kernel, sha256, updater: v.updater, raw: z.record(z.string(), z.unknown()).parse(raw) };
    return { manifest: v, sha256 };
  }

  /** A release, checked end to end (the owner's own authority for the root CLI and a named release). */
  async function verified(release: string, selfUpdate = false, check?: (kernel: string) => Promise<void>, reviewSha256?: string): Promise<Ready> {
    const got = await inspect(release, check);
    if ("self" in got) {
      // The updater service runs as root: it replaces itself from the manifest (a check, a dry run or an unreviewed request never
      // changes the host). On the kernel path the reviewed digest must name this very manifest first.
      if (reviewSha256 && reviewSha256 !== got.sha256) throw new Refused(`${release} needs a newer updater than this one reads, and the update review names another manifest: the update stays pending`);
      // The kernel's /update replaces it under the lock once the request proves eligible; the CLI and installer replace it now.
      if (reviewSha256) throw new SelfUpdateRequired(got.release, got.sha256, got.updater[d.arch]);
      if (!selfUpdate) throw new Refused(`${release} needs a newer updater than this one reads: the update stays pending`);
      return d.selfUpdate(got.release, got.updater[d.arch]);
    }
    return got;
  }
  /** The stable channel's releases (its newest and its stops), newer than the running one unless `all`: each costs a download, so
   *  an up-to-date host reads none. A refused one is skipped; a newer-format one is kept for discovery. */
  async function promoted(all: boolean) {
    const run = await d.running();
    const c = await readChannel(d.source);
    const names = [...new Set([...(c.newest ? [c.newest] : []), ...c.stops])].filter((n) => all || !run || compareCore(n, run.release) > 0);
    const ok: Ready[] = [];
    const self: Discovery[] = [];
    for (const n of names) {
      try {
        const got = await inspect(n);
        if ("self" in got) self.push(got);
        else ok.push(got);
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
      }
    }
    return { run, ok, self, stops: c.stops };
  }
  /** The next release when no readable one is chosen: for a running host the earliest newer-format release (the next required
   *  stop or the newest), and for a fresh install the newest. */
  function nextSelf(self: Discovery[], run: { release: string } | null): Discovery | null {
    const ordered = self.filter((x) => !run || compareCore(x.release, run.release) > 0).sort((a, b) => compareCore(a.release, b.release));
    const pick = run ? ordered[0] : ordered[ordered.length - 1];
    return pick ?? null;
  }
  /** The release an update takes (null: none), or the one a fresh install takes. */
  async function choose(forInstall: boolean): Promise<Choice | null> {
    // A dev build is left only by the owner naming a release: no check offers one, and an installer rerun repairs the build it runs.
    const dev = await d.running();
    if (dev && isDev(dev.release)) return forInstall ? { manifest: dev, sha256: createHash("sha256").update(JSON.stringify(dev)).digest("hex") } : null;
    const { run, ok: listed, self, stops } = await promoted(forInstall);
    // A host takes every listed stop on its way, whatever a later release's own `min_from` says.
    const ok = run ? listed.filter((x) => !stops.some((s) => compareCore(s, run.release) > 0 && compareCore(s, x.manifest.release) < 0)) : listed;
    // A fresh host installs the newest verified release: an upgrade prerequisite (`min_from`) is about a running release it does not have.
    const fresh = forInstall && !run ? [...ok].sort((a, b) => compareCore(b.manifest.release, a.manifest.release))[0]?.manifest : undefined;
    const pick = fresh ?? chooseRelease(ok.map((x) => x.manifest), run ?? { release: "core-0" });
    const m = pick && "manual" in pick ? pick.manual : pick;
    const found = ok.find((x) => x.manifest.release === m?.release);
    // The next release is in a newer format: surface it by its stable fields once no readable release comes first.
    if (!found) {
      const next = nextSelf(self, run);
      if (next) return next;
    }
    if (found || !forInstall || !run) return found ?? null;
    // The installer rerun with nothing newer stays on (and repairs) its release, listed or named by the owner.
    return ok.find((x) => x.manifest.release === run.release) ?? (await verified(run.release));
  }
  async function newest(forInstall = false): Promise<Ready> {
    const found = await choose(forInstall);
    const dev = (await d.running())?.release;
    if (found && "self" in found) {
      // The installer replaces the updater and runs again; a kernel update with no release named cannot bind a review to it.
      if (forInstall) return verified(found.release, true);
      throw new Refused(`${found.release} needs a newer updater than this one reads: name it in the update so its review binds the manifest`);
    }
    if (!found && dev && isDev(dev)) throw new Refused(`this host runs the dev build ${dev}: this path does not move a dev build, so the update stays pending`);
    if (!found) throw new Refused("no promoted core release is newer than this one: name one with --release");
    return found;
  }
  return { verified, choose, newest };
}
