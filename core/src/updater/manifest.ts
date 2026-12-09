// Release verification (plan p7 "Release manifest"), after the legacy kernel/src/updates.ts `verify`. The sources are fixed:
// the official distro and product repositories on GitHub. A failed check throws Refused (never installed, told once); any
// other error is the network's, and the caller retries it.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CORE_NAME, CoreManifest, FORMAT, UpdaterDigests, untrustedImage } from "./decide.ts";
import { isMap } from "../kinds/index.ts";

const DISTRO = "Aiden-HQ/aidenhq-distro";
const PRODUCT = "Aiden-HQ/AidenHQ";
const WORKFLOW = ".github/workflows/release-core.yml";
const RUN_URL = /^https:\/\/github\.com\/Aiden-HQ\/aidenhq-distro\/actions\/runs\/(\d{1,20})$/;

export class Refused extends Error {}
/** GitHub's API budget for this server is used up: not a verdict on any release, so callers retry after `resetAt` (epoch ms). */
export class RateLimited extends Error {
  resetAt: number;
  constructor(message: string, resetAt: number) {
    super(message);
    this.resetAt = resetAt;
  }
}

/** The refusal GitHub sends when a budget is gone, as a RateLimited naming the reset: a 429, or a 403 with no calls remaining, a retry-after, or a rate-limit message (the secondary limits send no quota headers). Null for any other response. */
export async function rateLimited(r: Response, url: string, now = Date.now()): Promise<RateLimited | null> {
  if (r.status !== 403 && r.status !== 429) return null;
  const after = Number(r.headers.get("retry-after"));
  const spent = r.headers.get("x-ratelimit-remaining") === "0";
  if (r.status === 403 && !spent && !(after > 0) && !/rate limit|abuse/i.test(await r.clone().text().catch(() => ""))) return null;
  const reset = Number(r.headers.get("x-ratelimit-reset"));
  // With no deadline from GitHub (a secondary limit), wait a conservative ten minutes.
  const resetAt = after > 0 ? now + after * 1000 : spent && reset > 0 ? reset * 1000 : now + 600_000;
  const mins = Math.max(1, Math.ceil((resetAt - now) / 60_000));
  return new RateLimited(`GitHub's rate limit for this server is used up (${new URL(url).host}, ${r.headers.get("x-ratelimit-limit") ?? "60"} calls an hour without a token): it resets at ${new Date(resetAt).toISOString()} (in about ${mins} min), and the check is tried again then`, resetAt);
}

const short = (sha: string) => sha.slice(0, 12);

/** A workflow run and the conclusion of each of its jobs, by job name. */
export type ReleaseRun = { path: string; head_sha: string; head_branch: string | null; event: string; status: string; conclusion: string | null; jobs: Record<string, string | null> };
// release-core.yml's tag stage: verify (the tag is on main, its file is the cut file), publish (stamps `tested`), latest. A run on
// a branch of the same name skips them all and still concludes success, so each must have succeeded.
const TAG_JOBS = ["verify", "publish", "latest"];

/** What verification reads from GitHub; `github()` is the real one. */
export interface ReleaseSource {
  /** The commit a distro tag names (an annotated tag peeled), or null when the tag does not exist. */
  tagCommit(name: string): Promise<string | null>;
  /** `sha` is on the repository's main. */
  onMain(repo: "distro" | "product", sha: string): Promise<boolean>;
  /** Product commit `to` is `from` or descends from it. */
  descends(from: string, to: string): Promise<boolean>;
  /** A distro file at a commit, or null. */
  fileAt(commit: string, path: string): Promise<string | null>;
  release(name: string): Promise<{ draft: boolean; prerelease: boolean }>;
  run(id: string): Promise<ReleaseRun>;
  /** The product's ci-required check completed green on `sha`. */
  ciGreen(sha: string): Promise<boolean>;
  /** A release asset's bytes. */
  asset(release: string, file: string): Promise<Uint8Array>;
  /** The names of the distro's published `core-*` releases that are not pre-releases, newest first. */
  graduated(): Promise<string[]>;
}

export type VerifyCtx = {
  source: ReleaseSource;
  /** sha256 hex of the published asset's bytes, the ones `raw` was parsed from. */
  assetSha256: string;
  /** The kernel running now; null on a fresh install. */
  runningKernel: string | null;
  /** An explicitly named release (Update to it, the release train): a verified pre-release is allowed. */
  explicit: boolean;
  /** kernel: its reviewed POST /update, which must carry the review; cli and install: the owner's own authority. */
  origin: "kernel" | "cli" | "install";
  review: { manifestSha256: string } | null;
};

/** A release in a format newer than this binary reads: the updater replaces itself from it first, then verifies it again. */
type NeedsSelfUpdate = { needsSelfUpdate: true; release: string; updater: CoreManifest["updater"] };
// The fields every format keeps: what a self-update needs proven before a newer binary runs.
const Stable = z.object({ kernel: z.string().regex(/^[0-9a-f]{40}$/), updater: UpdaterDigests });

/** The published manifest asset of `release`: parsed, and the sha256 of its bytes (what the update review names). */
export async function fetchPublished(source: ReleaseSource, release: string): Promise<{ raw: unknown; sha256: string }> {
  if (!CORE_NAME.test(release)) throw new Refused(`${JSON.stringify(release.slice(0, 60))} is not a core release name`);
  const bytes = await source.asset(release, `${release}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Refused(`${release}'s published manifest is not JSON`);
  }
  if (!isMap(raw) || raw.release !== release) throw new Refused(`the manifest published as ${release} names another release`);
  return { raw, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** The checks every release passes before anything is pulled, in the order cheapest first. */
export async function verifyManifest(raw: unknown, ctx: VerifyCtx): Promise<CoreManifest | NeedsSelfUpdate> {
  if (!isMap(raw)) throw new Refused("the published manifest is not a JSON object");
  const name = raw.release;
  if (typeof name !== "string" || !CORE_NAME.test(name)) throw new Refused("the published manifest does not name a core release");
  if (ctx.origin === "kernel") {
    if (!ctx.review) throw new Refused(`${name} has no update review`);
    if (ctx.review.manifestSha256 !== ctx.assetSha256) throw new Refused(`the update review names another manifest than ${name}'s published one`);
  }
  const src = ctx.source;
  const commit = await src.tagCommit(name);
  if (!commit) throw new Refused(`${name} has no tag in ${DISTRO}`);
  if (!(await src.onMain("distro", commit))) throw new Refused(`${name}'s tag commit ${short(commit)} is not on ${DISTRO} main`);
  const text = await src.fileAt(commit, `core/releases/${name}.json`);
  let file: unknown = null;
  try {
    file = text === null ? null : JSON.parse(text);
  } catch {
    file = null;
  }
  if (file === null) throw new Refused(`${name} has no readable core/releases/${name}.json at its tag`);
  // Compared raw, before any parse could drop a key: the asset is the file at the tag plus the tag run's `tested` stamp.
  const { tested, ...rest } = raw;
  if (!isDeepStrictEqual(rest, file)) throw new Refused(`${name}'s published manifest is not the file at its tag`);
  const runId = typeof tested === "string" ? RUN_URL.exec(tested)?.[1] : undefined;
  if (!runId) throw new Refused(`${name} has no tested stamp from the release workflow`);
  const run = await src.run(runId);
  // The tag run stamps the asset while it is still going: checked again next time.
  if (run.status !== "completed") throw new Error(`${name}'s release run is still running`);
  const onTag = (run.event === "push" || run.event === "workflow_dispatch") && run.head_branch === name;
  if (run.path !== WORKFLOW || run.head_sha !== commit || !onTag || run.conclusion !== "success" || TAG_JOBS.some((j) => run.jobs[j] !== "success")) throw new Refused(`${name}'s tested stamp does not name a successful release-core run on its tag`);
  const rel = await src.release(name);
  if (rel.draft) throw new Refused(`${name} is not a published release`);
  if (rel.prerelease && !ctx.explicit) throw new Refused(`${name} is a pre-release: it has not graduated`);
  const stable = Stable.safeParse(raw);
  if (!stable.success) throw new Refused(`${name}'s manifest names no kernel or updater binaries`);
  const { kernel, updater } = stable.data;
  if (!(await src.onMain("product", kernel))) throw new Refused(`${name}'s kernel ${short(kernel)} is not on ${PRODUCT} main`);
  if (!(await src.ciGreen(kernel))) throw new Refused(`ci-required on ${name}'s kernel ${short(kernel)} is not green`);
  if (ctx.runningKernel && !(await src.descends(ctx.runningKernel, kernel))) throw new Refused(`${name}'s kernel ${short(kernel)} does not descend from the running kernel ${short(ctx.runningKernel)}: downgrades are refused`);
  // Only now, with the release and its kernel proven, may a newer binary from it run.
  if (typeof raw.format === "number" && Number.isInteger(raw.format) && raw.format > FORMAT) return { needsSelfUpdate: true, release: name, updater };
  const parsed = CoreManifest.safeParse(raw);
  if (!parsed.success) throw new Refused(`${name}'s manifest is invalid: ${parsed.error.issues[0]?.message ?? "unknown shape"}`);
  const m = parsed.data;
  const outside = untrustedImage(m);
  if (outside) throw new Refused(`${name}'s ${outside} is outside ghcr.io/aiden-hq/ and is not its pinned upstream repository`);
  return m;
}

/**
 * The ReleaseSource over GitHub: release downloads and raw.githubusercontent.com (public, no API budget) wherever they serve the
 * read, and the API only for what nothing else answers (a tag's commit, a comparison, a workflow run, a release's flags, the list).
 * The API is unauthenticated (60 calls an hour per address)
 * unless the updater's environment holds AIDENHQ_UPDATER_GITHUB_TOKEN, an optional token of its own, never the owner's. API answers
 * are kept with their ETag and asked again conditionally, which saves bytes; GitHub exempts a 304 from the quota only for an
 * authenticated request, so the budget is kept by making fewer calls (the check verifies only newer releases).
 */
export function github(get: typeof fetch = fetch, o: { token?: string } = {}): ReleaseSource {
  const token = o.token ?? process.env.AIDENHQ_UPDATER_GITHUB_TOKEN;
  const seen = new Map<string, { etag: string; body: string }>();
  // Once GitHub has refused, no API call goes out before its reset, whoever asks (the hourly check, Update now, a retry).
  let limit: RateLimited | undefined;
  const call = async (url: string, accept: string): Promise<Response | null> => {
    const api = new URL(url).host === "api.github.com";
    if (api && limit && Date.now() < limit.resetAt) throw limit;
    const key = `${accept} ${url}`;
    const old = api ? seen.get(key) : undefined;
    const headers: Record<string, string> = { accept, "user-agent": "aidenhq-updater" };
    // The token goes to the API only, never to a download host.
    if (api && token) headers.authorization = `Bearer ${token}`;
    if (old) headers["if-none-match"] = old.etag;
    const r = await get(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (r.status === 304 && old) return new Response(old.body);
    if (r.status === 404) return null;
    const limited = await rateLimited(r, url);
    if (limited) {
      if (api) limit = limited;
      throw limited;
    }
    if (!r.ok) throw new Error(`GET ${url}: ${r.status}`);
    const etag = r.headers.get("etag");
    if (!api || !etag) return r;
    const body = await r.text();
    seen.set(key, { etag, body });
    return new Response(body);
  };
  const json = async (path: string): Promise<Record<string, unknown> | null> => {
    const r = await call(`https://api.github.com/${path}`, "application/vnd.github+json");
    if (!r) return null;
    const v: unknown = await r.json();
    if (!isMap(v)) throw new Error(`GET ${path}: not a JSON object`);
    return v;
  };
  const found = async (path: string) => {
    const v = await json(path);
    if (!v) throw new Error(`GET ${path}: 404`);
    return v;
  };
  const ahead = async (repo: string, base: string, head: string) => {
    const c = await json(`repos/${repo}/compare/${base}...${head}`);
    return c?.status === "ahead" || c?.status === "identical";
  };
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    async tagCommit(name) {
      const ref = await json(`repos/${DISTRO}/git/ref/tags/${name}`);
      const obj = ref && isMap(ref.object) ? ref.object : null;
      if (!obj || typeof obj.sha !== "string") return null;
      if (obj.type !== "tag") return obj.sha;
      const tag = await found(`repos/${DISTRO}/git/tags/${obj.sha}`);
      return isMap(tag.object) && typeof tag.object.sha === "string" ? tag.object.sha : null;
    },
    onMain: (repo, sha) => ahead(repo === "distro" ? DISTRO : PRODUCT, sha, "main"),
    descends: (from, to) => ahead(PRODUCT, from, to),
    async fileAt(commit, path) {
      const r = await call(`https://raw.githubusercontent.com/${DISTRO}/${commit}/${path}`, "text/plain");
      return r ? r.text() : null;
    },
    async release(name) {
      const r = await found(`repos/${DISTRO}/releases/tags/${name}`);
      return { draft: r.draft !== false, prerelease: r.prerelease !== false };
    },
    async run(id) {
      const r = await found(`repos/${DISTRO}/actions/runs/${id}`);
      // Every attempt's jobs (a "re-run failed jobs" attempt holds only the reruns); each job's latest attempt counts.
      const list = await found(`repos/${DISTRO}/actions/runs/${id}/jobs?filter=all&per_page=100`);
      const attempt = (j: Record<string, unknown>) => (typeof j.run_attempt === "number" ? j.run_attempt : 0);
      const jobs: Record<string, string | null> = {};
      for (const j of (Array.isArray(list.jobs) ? list.jobs : []).filter(isMap).sort((a, b) => attempt(a) - attempt(b))) jobs[str(j.name)] = typeof j.conclusion === "string" ? j.conclusion : null;
      return { path: str(r.path), head_sha: str(r.head_sha), head_branch: typeof r.head_branch === "string" ? r.head_branch : null, event: str(r.event), status: str(r.status), conclusion: typeof r.conclusion === "string" ? r.conclusion : null, jobs };
    },
    async ciGreen(sha) {
      const r = await found(`repos/${PRODUCT}/commits/${sha}/check-runs?check_name=ci-required&per_page=20`);
      // Only GitHub Actions' own run counts: another app may post a check with the same name.
      const runs = (Array.isArray(r.check_runs) ? r.check_runs : []).filter(isMap).filter((c) => isMap(c.app) && c.app.slug === "github-actions");
      const latest = runs.sort((a, b) => str(b.started_at).localeCompare(str(a.started_at)))[0];
      return latest?.status === "completed" && latest.conclusion === "success";
    },
    async graduated() {
      const r = await call(`https://api.github.com/repos/${DISTRO}/releases?per_page=30`, "application/vnd.github+json");
      const list: unknown = r ? await r.json() : [];
      return (Array.isArray(list) ? list : []).filter(isMap).filter((x) => x.draft === false && x.prerelease === false && typeof x.tag_name === "string" && /^core-/.test(x.tag_name)).map((x) => String(x.tag_name));
    },
    async asset(release, file) {
      const r = await call(`https://github.com/${DISTRO}/releases/download/${release}/${file}`, "application/octet-stream");
      if (!r) throw new Refused(`release not published yet: ${release} has no asset ${file} (its publishing may still be running): try again shortly`);
      return new Uint8Array(await r.arrayBuffer());
    },
  };
}
