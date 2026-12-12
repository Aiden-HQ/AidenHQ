#!/usr/bin/env node
// Which version may we use? The newest one published at least N days ago (the 7-day rule), from the public registries.
// No dependencies, Node 22+. Canonical here (the app CI template); scripts/sync-shared.ts copies it to the engineering skill.
//
//   node best-version.ts npm <package>                     time[version] from the npm registry
//   node best-version.ts pypi <package>                    earliest file upload_time on PyPI
//   node best-version.ts github-release <owner/repo>       release published_at
//   node best-version.ts github-action <owner/repo>        the same, plus the tag's commit SHA to pin
//   node best-version.ts docker <image[:tag or tag*glob]>  Docker Hub push time (ghcr.io: GitHub Packages, with
//                                                           GITHUB_TOKEN; another org's: PACKAGES_READ_TOKEN), plus the digest to pin; never the image's
//                                                           own `created` time
//   node best-version.ts apt <package> --source "<url> <dist> <component>"   the .deb's Last-Modified in that repo
//                                                           (Packages.gz, or Packages.xz decoded by the system `xz`)
//   node best-version.ts apt-gvisor runsc                  the same, from gVisor's release repo
//   options: --min-days 7 (default), --json
//
// Prints one line: name version published (age) [digest or SHA]. GITHUB_TOKEN, when set, is sent to api.github.com.
// Security comes first: a package listed in .github/supply-chain-exceptions.yaml (Security Watch keeps it) gets its
// listed version, and a version with a known vulnerability (OSV) gets the lowest release that fixes it, even when that is
// under 7 days old; the line then ends with the advisory ids and what to record.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const DAY = 86400000;

interface VersionInfo { version: string; published: string; digest?: string; via?: string; source?: string; sha?: string }
export interface Best extends VersionInfo { name: string; ageDays: number; note?: string }
export interface Exception { owner?: string; package?: string; ecosystem?: string; version?: string; advisory?: string; [k: string]: string | undefined }
interface PypiFile { yanked?: boolean; upload_time_iso_8601: string }
interface GhRelease { draft?: boolean; prerelease?: boolean; published_at?: string; tag_name: string }
interface HubPage { results?: HubTag[]; next?: string }
interface HubTag { name: string; digest?: string; tag_last_pushed?: string }
interface GhcrVersion { name: string; created_at: string; metadata?: { container?: { tags?: string[] } } }
interface OsvVuln { id: string; affected?: { package?: { name?: string }; ranges?: { events?: { fixed?: string }[] }[] }[] }
type AptPackage = Record<string, string> & { url: string; Package: string; Version: string; Filename: string };
// gVisor's repo keeps each weekly release in its own suite (dists/<yyyymmdd>); `release` holds only the newest.
const GVISOR_URL = "https://storage.googleapis.com/gvisor/releases";
const gvisorSource = (version: string) => `${GVISOR_URL} ${String(version).split(".")[0]} main`;

interface FetchInit extends RequestInit { timeout?: number }
export interface FetchError extends Error { status?: number; response?: Response; undated?: boolean; notListed?: boolean; mismatch?: boolean; noIndex?: boolean }
/** A caught value's message (a thrown string or object prints as itself). */
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** A caught value read as a FetchError: every extra field is optional, so any Error fits. */
export const fetchError = (e: unknown): FetchError => (e instanceof Error ? e : new Error(String(e)));

// Registry JSON is untyped and this template has no schema library: the caller names the fields it reads, and the one place a reply's type is taken on trust is here.
export async function getJson<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
  return (await fetchRetry(url, { headers: { accept: "application/json", ...headers } })).json();
}

// Retries transient failures; a 404 (or another 4xx but 429) fails at once. Never returns a failed response.
export async function fetchRetry(url: string, init: FetchInit = {}): Promise<Response> {
  const headers: Record<string, string> = Object.fromEntries(new Headers(init.headers));
  if (url.startsWith("https://api.github.com/") && process.env.GITHUB_TOKEN && !headers.authorization) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let err: unknown;
  for (let i = 0; i < 4; i++) {
    try {
      const { timeout = 30000, ...rest } = init;
      const r = await fetch(url, { ...rest, headers, signal: AbortSignal.timeout(timeout) });
      if (r.ok) return r;
      err = Object.assign(new Error(`${r.status} from ${url}`), { status: r.status, response: r });
      if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
    } catch (e) { err = e; }
    await new Promise((res) => setTimeout(res, 500 * 2 ** i));
  }
  throw err;
}

// Semver-ish compare: -1, 0, 1. A leading "v" is ignored; a prerelease sorts before its release.
export function cmpVersion(a: string, b: string): number {
  const parse = (v: string) => { const [core, pre] = String(v).replace(/^v/, "").split("+")[0]!.split(/-(.+)/); return { n: core!.split(".").map((x) => parseInt(x, 10) || 0), pre }; };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.n.length, y.n.length); i++) if ((x.n[i] || 0) !== (y.n[i] || 0)) return (x.n[i] || 0) < (y.n[i] || 0) ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

// dpkg's version order (epoch:upstream-revision; "~" sorts before everything, even the end).
function cmpDeb(a: string, b: string): number {
  const split = (v: string): [number, string, string] => { const m = /^(?:(\d+):)?(.*?)(?:-([^-]*))?$/.exec(v)!; return [Number(m[1] || 0), m[2]!, m[3] || "0"]; };
  const order = (c: string | undefined) => (c === undefined ? 0 : c === "~" ? -1 : /[A-Za-z]/.test(c) ? c.charCodeAt(0) : c.charCodeAt(0) + 256);
  const part = (x: string, y: string): number => {
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      while ((i < x.length && !/\d/.test(x[i]!)) || (j < y.length && !/\d/.test(y[j]!))) {
        const cx = /\d/.test(x[i] ?? "0") ? undefined : x[i], cy = /\d/.test(y[j] ?? "0") ? undefined : y[j];
        if (order(cx) !== order(cy)) return order(cx) < order(cy) ? -1 : 1;
        if (cx !== undefined) i++;
        if (cy !== undefined) j++;
      }
      let nx = "", ny = "";
      while (/\d/.test(x[i] ?? "")) nx += x[i++];
      while (/\d/.test(y[j] ?? "")) ny += y[j++];
      if (Number(nx || 0) !== Number(ny || 0)) return Number(nx || 0) < Number(ny || 0) ? -1 : 1;
    }
    return 0;
  };
  const [ea, ua, ra] = split(a), [eb, ub, rb] = split(b);
  return ea !== eb ? (ea < eb ? -1 : 1) : part(ua, ub) || part(ra, rb);
}

const RELEASE = /^v?\d+(\.\d+)*$/; // a plain release: no prerelease, rc, dev or build suffix

// ---------------------------------------------------------------- registries: [{version, published, digest?, sha?}]

async function npmVersions(name: string): Promise<VersionInfo[]> {
  const p = await getJson<{ time?: Record<string, string> }>(`https://registry.npmjs.org/${name.replace("/", "%2f")}`);
  return Object.entries(p.time || {}).filter(([v]) => RELEASE.test(v)).map(([version, published]) => ({ version, published }));
}

async function pypiVersions(name: string): Promise<VersionInfo[]> {
  const p = await getJson<{ releases?: Record<string, PypiFile[]> }>(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
  return Object.entries(p.releases || {}).filter(([v, files]) => RELEASE.test(v) && files.length && !files.every((f) => f.yanked))
    .map(([version, files]) => ({ version, published: files.map((f) => f.upload_time_iso_8601).sort()[0]! }));
}

async function githubReleases(repo: string): Promise<VersionInfo[]> {
  const out: VersionInfo[] = [];
  for (let page = 1; page <= 3; page++) {
    const rs = await getJson<GhRelease[]>(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`);
    for (const r of rs) if (!r.draft && !r.prerelease && r.published_at && RELEASE.test(r.tag_name)) out.push({ version: r.tag_name, published: r.published_at });
    if (rs.length < 100) break;
  }
  return out;
}

// The commit a tag points at (annotated tags dereferenced by the commits endpoint).
const tagSha = async (repo: string, tag: string): Promise<string> => (await getJson<{ sha: string }>(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(tag)}`)).sha;

// ---------------------------------------------------------------- container images

export function parseImage(ref: string) {
  let [rest = "", digest] = String(ref).split("@");
  let tag: string | undefined;
  const slash = rest.lastIndexOf("/"), colon = rest.lastIndexOf(":");
  if (colon > slash) { tag = rest.slice(colon + 1); rest = rest.slice(0, colon); }
  let host = "docker.io", repo = rest;
  const first = rest.split("/")[0]!;
  if (rest.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")) { host = first; repo = rest.slice(first.length + 1); }
  if (host === "docker.io" && !repo.includes("/")) repo = `library/${repo}`;
  return { host, repo, tag, digest };
}

// Image dates come only from the registry's own push records, never the image's `created` field (its author sets
// that, so a fresh image could claim to be old). Docker Hub: each tag's push time and digest. ghcr.io: the GitHub
// Packages API's version created_at (needs GITHUB_TOKEN with read access to packages). Any other registry, or no
// record: fail closed.
/** The registry keeps no push record to date the pin by (nothing failed to resolve): a security exception may cover it. */
const undated = (msg: string): FetchError => Object.assign(new Error(msg), { undated: true });
const UNDATED = "can't establish its publish time from the registry; pin an image whose push time is known, or add a supply-chain exception";
const glob = (pat: string) => new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

// Docker Hub tags [{version, published, digest}], optionally narrowed by a name substring; at most 1000.
async function hubTags(repo: string, filter = ""): Promise<VersionInfo[]> {
  const out: VersionInfo[] = [];
  let url: string | undefined = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100${filter ? `&name=${encodeURIComponent(filter)}` : ""}`;
  for (let i = 0; url && i < 10; i++) {
    const page: HubPage = await getJson(url);
    for (const t of page.results || []) if (t.digest && t.tag_last_pushed) out.push({ version: t.name, published: t.tag_last_pushed, digest: t.digest, via: "Docker Hub push time" });
    url = page.next;
  }
  return out;
}

// ghcr.io package versions [{version (each tag), published, digest}] from the GitHub Packages API (org, then user). Another
// org's packages need PACKAGES_READ_TOKEN (a read:packages token; GITHUB_TOKEN can't read them), sent to these URLs only.
// Pages of 100, newest first, read until the wanted digest is found (some packages hold thousands of versions); capped so a
// runaway package fails closed rather than loops.
const GHCR_MAX_PAGES = 100;
async function ghcrVersions(repo: string, digest?: string): Promise<VersionInfo[]> {
  const [owner, ...rest] = repo.split("/");
  const pkg = encodeURIComponent(rest.join("/"));
  const token = process.env.PACKAGES_READ_TOKEN;
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  let vs: GhcrVersion[] | undefined;
  for (const kind of ["orgs", "users"]) {
    try {
      vs = [];
      for (let page = 1; page <= GHCR_MAX_PAGES; page++) {
        const got: GhcrVersion[] = await getJson(`https://api.github.com/${kind}/${owner}/packages/container/${pkg}/versions?per_page=100&page=${page}`, headers);
        vs.push(...got);
        if (got.length < 100 || (digest && got.some((g) => g.name === digest))) break;
        if (page === GHCR_MAX_PAGES) throw new Error(`more than ${GHCR_MAX_PAGES} pages of versions`);
      }
      break;
    } catch (e) { vs = undefined; if (fetchError(e).status !== 404) throw undated(`ghcr.io/${repo}: ${UNDATED} (${errText(e)})`); }
  }
  if (!vs) throw undated(`ghcr.io/${repo}: ${UNDATED}`);
  return vs.flatMap((v) => (v.metadata?.container?.tags || []).map((t) => ({ version: t, published: v.created_at, digest: v.name, via: "GitHub Packages publish time" })));
}

async function imageVersions(host: string, repo: string, filter: string, digest?: string): Promise<VersionInfo[]> {
  if (host === "docker.io") return hubTags(repo, filter);
  if (host === "ghcr.io") return ghcrVersions(repo, digest);
  throw undated(`${host}/${repo}: ${UNDATED}`);
}

async function dockerVersions(name: string): Promise<VersionInfo[]> {
  const { host, repo, tag } = parseImage(name);
  const want = tag ? glob(tag) : RELEASE;
  const filter = tag ? tag.split("*").sort((a, b) => b.length - a.length)[0]! : "";
  return (await imageVersions(host, repo, filter)).filter((t) => want.test(t.version));
}

// ---------------------------------------------------------------- apt repositories

// One download per index per run: a Dockerfile's apt pins share their few indexes, and a large one (noble's main is tens of
// megabytes uncompressed) fetched once per pin timed out. The compressed index first, with a longer timeout.
const aptIndexes = new Map<string, Promise<AptPackage[]>>();
function aptIndex(source: string): Promise<AptPackage[]> {
  if (!aptIndexes.has(source)) aptIndexes.set(source, readAptIndex(source).catch((e) => { aptIndexes.delete(source); throw e; }));
  return aptIndexes.get(source)!;
}
async function readAptIndex(source: string): Promise<AptPackage[]> {
  const [named = "", dist = "", comp = "main"] = source.trim().split(/\s+/);
  // Debian serves its -security suite from the debian-security archive, even when a sources line names deb.debian.org;
  // the caller's scheme is kept (https stays https).
  const url = /^(https?):\/\/deb\.debian\.org\/debian\/?$/.test(named) && /-security$/.test(dist)
    ? named.replace(/^(https?):\/\/deb\.debian\.org\/debian\/?$/, "$1://deb.debian.org/debian-security") : named;
  // A suite ending in `/` is a flat repository: APT reads Packages under that exact path, with no component or
  // architecture segments (`Suites: /` is the repository root).
  // Joined with a separator either way: `Suites: /` reads `Packages` at the URL itself, while a relative suite
  // (`URIs: …/apt/`, `Suites: stable/`) reads `…/apt/stable/Packages` — never `…/aptstable`.
  const dir = /\/$/.test(dist) ? `${url.replace(/\/$/, "")}/${dist.replace(/^\//, "")}Packages` : `${url.replace(/\/$/, "")}/dists/${dist}/${comp}/binary-amd64/Packages`;
  // zlib, not DecompressionStream: Ubuntu 22.04's release-pocket indexes end in zero padding, which the stream rejects.
  try { return aptPackages(gunzipSync(Buffer.from(await (await fetchRetry(`${dir}.gz`, { timeout: 120000 })).arrayBuffer())).toString("utf8"), url); } catch { /* ignore: not a .gz: try the next form */ }
  // Debian publishes its -updates and -security indexes as Packages.xz only. Node has no xz decoder and this script takes
  // no dependency, so the host's `xz` binary decodes it; with no `xz`, or a bad archive, the plain index is next, and only
  // when no form can be read is the index reported as unreadable (the caller then warns, never fails).
  let xz: FetchError | undefined;
  try {
    const raw = Buffer.from(await (await fetchRetry(`${dir}.xz`, { timeout: 120000 })).arrayBuffer());
    return aptPackages(decodeXz(raw), url);
  } catch (e) { xz = fetchError(e); }
  try { return aptPackages(await (await fetchRetry(dir, { timeout: 120000 })).text(), url); } catch {
    // No form of the index was served: the release has no such pocket (one it never published, a suite this host does
    // not carry). Only a 4xx says that — a missing `xz`, a corrupt archive or a 5xx is a real failure and keeps its own
    // error, so the caller can skip a missing index without also hiding a lookup that genuinely broke.
    const status = xz?.status;
    if (status && status >= 400 && status < 500 && status !== 429) throw Object.assign(xz!, { noIndex: true });
    throw xz;
  }
}
// The system `xz -dc` (PATH lookup, input on stdin): throws when none is installed or it cannot decode the bytes.
const decodeXz = (raw: Buffer): string => {
  const r = spawnSync("xz", ["-dc", "-T0"], { input: raw, maxBuffer: 1 << 30 });
  if (r.error) throw Object.assign(new Error(`Packages.xz needs the system \`xz\` binary: ${r.error.message}`), { undated: true });
  if (r.status !== 0) throw Object.assign(new Error(`Packages.xz could not be decoded: ${r.stderr?.toString().trim() || `xz exited ${r.status}`}`), { undated: true });
  return r.stdout.toString("utf8");
};
function aptPackages(text: string, url: string): AptPackage[] {
  return text.split(/\n\n+/).filter((s) => /^Package: /m.test(s)).map((s) => Object.fromEntries(s.split("\n").filter((l) => /^\S+: /.test(l)).map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 2)])))
    .flatMap((p) => (p.Package && p.Version && p.Filename ? [{ ...p, url, Package: p.Package, Version: p.Version, Filename: p.Filename }] : []));
}

const debPublished = async (p: AptPackage): Promise<string> => {
  const lm = (await fetchRetry(`${p.url.replace(/\/$/, "")}/${p.Filename}`, { method: "HEAD" })).headers.get("last-modified");
  if (!lm) throw new Error(`${p.Package} ${p.Version}: the repository gives no Last-Modified`);
  return new Date(lm).toISOString();
};

async function aptVersions(name: string, source: string, { minDays, now }: { minDays: number; now: number }): Promise<VersionInfo[]> {
  const pkgs = (await aptIndex(source)).filter((p) => p.Package === name).sort((a, b) => cmpDeb(b.Version, a.Version));
  // Newest first, dated one at a time (a HEAD each) until one is old enough.
  const out: VersionInfo[] = [];
  for (const p of pkgs) {
    if (out.some((o) => o.version === p.Version)) continue;
    out.push({ version: p.Version, published: await debPublished(p), via: "the .deb's Last-Modified" });
    if (now - Date.parse(out.at(-1)!.published) >= minDays * DAY) break;
  }
  return out;
}

async function gvisorVersions({ minDays, now }: { minDays: number; now: number }): Promise<VersionInfo[]> {
  const ls = await getJson<{ prefixes?: string[] }>("https://storage.googleapis.com/storage/v1/b/gvisor/o?prefix=releases/dists/&delimiter=/");
  const suites = (ls.prefixes || []).map((p) => /dists\/(\d{8})\/$/.exec(p)?.[1]).filter((d): d is string => !!d).sort().reverse();
  const out: VersionInfo[] = [];
  for (const d of suites) {
    for (const p of (await aptIndex(gvisorSource(d))).filter((x) => x.Package === "runsc")) {
      out.push({ version: p.Version, published: await debPublished(p), source: gvisorSource(d), via: "the .deb's Last-Modified" });
    }
    if (out.length && now - Date.parse(out.at(-1)!.published) >= minDays * DAY) break;
  }
  return out;
}

// ---------------------------------------------------------------- the API

/** Every version the registry lists (plain releases only), with its publish time. */
export async function versions(kind: string, name: string, { source, minDays = 7, now = Date.now() }: { source?: string; minDays?: number; now?: number } = {}): Promise<VersionInfo[]> {
  switch (kind) {
    case "npm": return npmVersions(name);
    case "pypi": return pypiVersions(name);
    case "github-release": case "github-action": return githubReleases(name);
    case "docker": return dockerVersions(name);
    case "apt": if (!source) throw new Error("apt needs --source \"<url> <dist> <component>\""); return aptVersions(name, source, { minDays, now });
    case "apt-gvisor": if (name !== "runsc") throw new Error("apt-gvisor knows runsc only"); return gvisorVersions({ minDays, now });
    default: throw new Error(`unknown kind ${kind}`);
  }
}

// OSV's name for each kind's ecosystem (images and third-party apt repos have none).
const OSV: Record<string, string> = { npm: "npm", pypi: "PyPI", "github-action": "GitHub Actions", "github-release": "GitHub Actions" };
const exceptionKind = (kind: string) => (kind === "apt-gvisor" ? "apt" : kind === "github-release" ? "github-action" : kind);

// Known vulnerabilities in this version (OSV): those a newer release fixes (`ids`), the lowest version that fixes them all,
// and those with no released fix (`open`); null when there are none.
async function osvFix(kind: string, name: string, version: string): Promise<{ ids: string[]; fixed: string | null; open: string[] } | null> {
  if (!OSV[kind]) return null;
  const r = await fetchRetry("https://api.osv.dev/v1/query", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ package: { name, ecosystem: OSV[kind] }, version: version.replace(/^v/, "") }) });
  const body: { vulns?: OsvVuln[] } = await r.json();
  const vulns = body.vulns || [];
  if (!vulns.length) return null;
  let fixed: string | null = null;
  const ids: string[] = [];
  const open: string[] = [];
  for (const v of vulns) {
    const fixes = (v.affected || []).filter((a) => a.package?.name === name).flatMap((a) => (a.ranges || []).flatMap((g) => g.events || []))
      .map((e) => e.fixed).filter((f): f is string => !!f && cmpVersion(f, version) > 0).sort(cmpVersion);
    (fixes[0] ? ids : open).push(v.id);
    if (fixes[0] && (!fixed || cmpVersion(fixes[0], fixed) > 0)) fixed = fixes[0];
  }
  return { ids, fixed, open };
}

/**
 * The version to use: {name, version, published, ageDays, digest?, sha?, note?}. Normally the newest published at least
 * minDays ago. Two security exceptions return a newer one: an entry for this package in the exceptions file (kept by
 * Security Watch, read from `exceptions`), and a known vulnerability (OSV) in that version fixed in a newer release,
 * which returns the lowest release that fixes it.
 */
export async function bestVersion(kind: string, name: string, { minDays = 7, now = Date.now(), source, exceptions = [] }: { minDays?: number; now?: number; source?: string; exceptions?: Exception[] } = {}): Promise<Best> {
  const all = await versions(kind, name, { source, minDays, now });
  const order = kind.startsWith("apt") ? cmpDeb : cmpVersion;
  const age = (v: VersionInfo) => Math.floor((now - Date.parse(v.published)) / DAY);
  const finish = async (v: VersionInfo, note?: string): Promise<Best> => {
    const best: Best = { name, ...v, ageDays: age(v), ...(note ? { note } : {}) };
    if (kind === "github-action") best.sha = await tagSha(name, best.version);
    return best;
  };
  const ok = all.filter((v) => now - Date.parse(v.published) >= minDays * DAY).sort((a, b) => order(b.version, a.version));
  // A listed security exception wins only while it is newer than what the 7-day rule allows, and (as pins.ts reads it)
  // only for the image build it names: its digest, when given, must be the one the registry serves for that tag.
  const pkg = kind === "docker" ? name.replace(/:[^:/]*$/, "") : name;
  // An exception that names a digest or sha covers only that exact image: a later rebuild of the same tag is not it.
  const scopedFor = (e: Exception, v: VersionInfo) => (e.digest === undefined || e.digest === v.digest) && (e.sha === undefined || e.sha === v.sha);
  // A Debian release serves a fresh fix from its -security and -updates pockets before the plain suite carries it.
  const releasePockets = (src?: string): string[] => {
    const [url = "", dist = "", comp = "main"] = (src || "").trim().split(/\s+/);
    if (!url || !dist || dist.includes("/") || !/^https?:\/\/(?:deb|archive)\.debian\.org\/(?:debian|debian-security)\/?$/.test(url)) return [];
    const release = dist.replace(/-(?:updates|security|backports|proposed-updates)$/, "");
    // Each suite has its own archive: -security from debian-security, everything else from the main archive.
    const archive = (d: string) => (d.endsWith("-security") ? url.replace(/\/debian\/?$/, "/debian-security") : url.replace(/\/debian-security\/?$/, "/debian"));
    return [`${release}-security`, `${release}-updates`].filter((d) => d !== dist).map((d) => `${archive(d)} ${d} ${comp}`);
  };
  // An apt exception's version when this Debian release serves it from a pocket other than the one asked for.
  const aptVersionInPockets = async (version: string): Promise<VersionInfo | undefined> => {
    for (const pocket of releasePockets(source)) {
      try {
        const p = (await aptIndex(pocket)).find((x) => x.Package === name && x.Version === version);
        if (p) return { version, published: await debPublished(p), via: "the .deb's Last-Modified", source: pocket };
      } catch (e) {
        if (!fetchError(e).noIndex) throw e;
      }
    }
    return undefined;
  };
  // An unscoped exception covers a version the registry dropped; an apt one only from a source whose release serves it.
  const pockets = kind === "apt" ? releasePockets(source) : [];
  let listed: { e: Exception; v?: VersionInfo } | undefined;
  for (const e of exceptions.filter((x) => !x.owner && x.package === pkg && (x.ecosystem || "npm") === exceptionKind(kind) && (!ok.length || order(x.version!, ok[0]!.version) > 0))) {
    const v = all.find((x) => x.version === e.version && scopedFor(e, x));
    if (v) { listed = { e, v }; break; }
    if (e.digest !== undefined || e.sha !== undefined) continue;
    const pocket = kind === "apt" ? await aptVersionInPockets(e.version!) : undefined;
    // A Debian source must serve the version from a pocket; a third-party apt index has none to compare, so its exception stands.
    if (kind !== "apt" || pocket || !pockets.length) { listed = { e, v: pocket }; break; }
  }
  if (listed) return finish(listed.v || { version: listed.e.version!, published: new Date(now).toISOString() }, `security exception ${listed.e.advisory} (listed in the exceptions file)`);
  if (!ok.length) throw new Error(`${kind} ${name}: no version is ${minDays} days old`);
  const vuln = await osvFix(kind, name, ok[0]!.version);
  const ids = (l: string[]) => l.slice(0, 5).join(", ") + (l.length > 5 ? ` and ${l.length - 5} more` : "");
  if (vuln) {
    const fix = vuln.fixed && all.filter((v) => order(v.version, vuln.fixed!) >= 0).sort((a, b) => order(a.version, b.version))[0];
    const open = vuln.open.length ? `; still open with no released fix: ${ids(vuln.open)}` : "";
    if (fix) return finish(fix, `security fix: under ${minDays} days (fixes ${ids(vuln.ids)})${open}; record it in .github/supply-chain-exceptions.yaml`);
    return finish(ok[0]!, `known vulnerabilities with no released fix: ${ids([...vuln.ids, ...vuln.open])}`);
  }
  return finish(ok[0]!);
}

// The exceptions file nearest the current directory (the repo's .github/supply-chain-exceptions.yaml), or none.
function localExceptions(dir = process.cwd()): Exception[] {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const f = join(d, ".github", "supply-chain-exceptions.yaml");
    if (existsSync(f)) return readExceptions(readFileSync(f, "utf8"));
    if (dirname(d) === d) return [];
  }
}

/**
 * When was this exact pin published? {published, via}. Fails (throws) when it can't be dated: never guesses.
 *   npm, pypi: name + version.  github-action: owner/repo + version (the tag in the pin's comment) + sha, which must be
 *   that tag's commit.  docker: name (repo:tag) + digest.  apt: name + version + source.
 */
export async function publishedAt(kind: string, name: string, { version, digest, sha, source }: { version?: string; digest?: string; sha?: string; source?: string } = {}): Promise<{ published: string; via: string }> {
  if (kind === "npm") {
    const t = (await getJson<{ time?: Record<string, string> }>(`https://registry.npmjs.org/${name.replace("/", "%2f")}`)).time?.[version!];
    if (!t) throw new Error(`${name}@${version}: not in the npm registry`);
    return { published: t, via: "npm publish time" };
  }
  if (kind === "pypi") {
    const files = (await getJson<{ urls?: PypiFile[] }>(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version!)}/json`)).urls || [];
    if (!files.length) throw new Error(`${name}==${version}: no files on PyPI`);
    return { published: files.map((f) => f.upload_time_iso_8601).sort()[0]!, via: "PyPI upload time" };
  }
  if (kind === "github-release") {
    const r = await getJson<GhRelease>(`https://api.github.com/repos/${name}/releases/tags/${encodeURIComponent(version!)}`);
    if (!r.published_at) throw new Error(`${name} ${version}: no published release`);
    return { published: r.published_at, via: "GitHub release" };
  }
  if (kind === "github-action") {
    if (!version) throw new Error(`${name}@${sha}: no version comment (# vX.Y.Z) to date it by`);
    const got = await tagSha(name, version);
    if (got !== sha) throw Object.assign(new Error(`${name}@${sha}: tag ${version} is commit ${got}, not the pinned one`), { mismatch: true });
    const r = await getJson<GhRelease>(`https://api.github.com/repos/${name}/releases/tags/${encodeURIComponent(version)}`);
    if (!r.published_at) throw new Error(`${name} ${version}: no published release`);
    return { published: r.published_at, via: "GitHub release" };
  }
  if (kind === "docker") {
    const { host, repo, tag } = parseImage(name);
    if (!digest) throw new Error(`${name}: no digest`);
    if (host === "docker.io" && tag) {
      try {
        const t = await getJson<HubTag>(`https://hub.docker.com/v2/repositories/${repo}/tags/${encodeURIComponent(tag)}`);
        if (t.digest === digest && t.tag_last_pushed) return { published: t.tag_last_pushed, via: "Docker Hub push time" };
      } catch (e) { if (fetchError(e).status !== 404) throw e; }
    }
    // The tag has moved on: another tag (or for ghcr, the package version) that still holds this digest.
    const hit = (await imageVersions(host, repo, "", digest)).filter((t) => t.digest === digest).sort((a, b) => Date.parse(a.published) - Date.parse(b.published)).at(0);
    if (!hit) throw undated(`${name}@${digest}: ${UNDATED}`);
    return { published: hit.published, via: `${hit.via} (as ${hit.version})` };
  }
  if (kind === "apt" || kind === "apt-gvisor") {
    const src = (kind === "apt-gvisor" ? gvisorSource(version!) : source)!;
    const p = (await aptIndex(src)).find((x) => x.Package === name && x.Version === version);
    if (!p) throw Object.assign(new Error(`${name}=${version}: not in ${src}`), { notListed: true }); // read fine, not there
    return { published: await debPublished(p), via: "the .deb's Last-Modified" };
  }
  throw new Error(`unknown kind ${kind}`);
}

// The exceptions file (.github/supply-chain-exceptions.yaml): one flow-style entry per line under `exceptions:`,
// `- { ecosystem: docker, package: node, version: 24.22.2-bookworm-slim, advisory: CVE-…, reason: … }`. Other YAML
// shapes are not read (fail closed: an unread entry clears nothing).
export function readExceptions(text: string): Exception[] {
  const out: Exception[] = [];
  for (const line of String(text || "").split("\n")) {
    const m = /^\s*-\s*\{(.*)\}\s*$/.exec(line);
    if (!m) continue;
    const e: Exception = {};
    for (const kv of m[1]!.split(/,\s*(?=\w+:\s)/)) {
      const i = kv.indexOf(":");
      if (i > 0) e[kv.slice(0, i).trim()] = kv.slice(i + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    }
    out.push(e);
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k: string) => { const i = args.indexOf(k); return i < 0 ? undefined : args.splice(i, 2)[1]; };
  const minDays = Number(opt("--min-days") ?? 7), source = opt("--source");
  const json = args.includes("--json");
  const [kind, name] = args.filter((a) => a !== "--json");
  if (!kind || !name) throw new Error("usage: best-version.ts <npm|pypi|docker|github-release|github-action|apt|apt-gvisor> <name> [--min-days 7] [--source \"<url> <dist> <comp>\"] [--json]");
  const b = await bestVersion(kind, name, { minDays, source, exceptions: localExceptions() });
  if (json) console.log(JSON.stringify(b));
  else console.log([b.name, b.version, `published ${b.published} (${b.ageDays} days)`, b.digest || b.sha || (b.source ? `(deb ${b.source})` : ""), b.note ? `-- ${b.note}` : ""].join(" ").replace(/ +/g, " ").trim());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
