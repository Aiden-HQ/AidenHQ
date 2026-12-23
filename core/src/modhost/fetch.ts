// Pinned module sources: a module comes from a git repository at a 40-character
// sha, never a ref. Git fetches the sha into a cache (the install's credential for the repository passed per command in the environment, and only for a
// repository the owner named), checks it is that commit, refuses symlinks, submodules and paths that leave the folder,
// and extracts the tree. Nothing fetched is built or run here.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { errText, isMap, MarketplacePin, PIN_URL, type WorkspaceId } from "../kinds/index.ts";
import { within } from "../proc/index.ts";
import type { Store } from "../store/index.ts";
import { aboutOf } from "./about.ts";
import { consentOf, type Consent } from "./consent.ts";
import { treeDigest, type PinnedDir } from "./registry.ts";

/** The row's `why` from an install until the module host first loads it: not a refusal. */
export const NOT_LOADED_YET = "installed: it starts when the module host loads it";

/** A git repository (https URL or, for the owner's own, a local absolute path), a folder in it, a commit. `owned`: the owner's settings name this repository, so the install's credential and local paths are allowed. */
export type Where = { url: string; path: string; sha: string; owned?: boolean };
/** Runs one command; it throws on a non-zero exit. Injected only to watch the commands. */
export type Run = (argv: string[], o: { timeoutMs: number; env: Record<string, string> }) => Promise<Buffer>;
/** `credential`: the token the install holds for an https repository the owner named (the instance repository above all), or undefined when it holds none. */
export type FetchOpts = { cacheDir: string; credential?: (url: string) => Promise<string | undefined>; run?: Run };
export type Marketplace = { name: string; at: Where };
type Refused = { refused: string };

export const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[a-z][a-z0-9-]{0,62}$/;
// A marketplace's name as `core.marketplaces` allows it.
const MARKET = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const AGENT_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Hosts a marketplace may point a module at: https only, never a local path, never the host's credentials. */
const THIRD_PARTY_HOSTS: readonly string[] = ["github.com"];
const NET_MS = 120_000;
const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
// A repository's address may carry `.git` or a trailing slash, and equal addresses must compare equal.
export const sameRepo = (a: string, b: string) => a.replace(/\/+$/, "").replace(/\.git$/, "") === b.replace(/\/+$/, "").replace(/\.git$/, "");
// Third-party text: one line, control characters dropped, capped.
const plainText = (v: unknown, max: number) => (typeof v === "string" ? v : "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);

const spawnRun: Run = async (argv, o) => {
  const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: o.env, timeout: o.timeoutMs, killSignal: "SIGKILL" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${argv[0] ?? ""} ${argv.slice(-2).join(" ")}: ${p.signalCode ? `killed (${p.signalCode})` : err.trim().slice(0, 500) || `exit ${code}`}`);
  return Buffer.from(out);
};

function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "GIT_DIR" && k !== "GIT_WORK_TREE") env[k] = v;
  return { ...env, GIT_TERMINAL_PROMPT: "0" };
}

// Git asks this script for the token, which travels in the environment: never on argv or in a log.
const ASKPASS = `#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) printf '%s\\n' "$AIDENHQ_GIT_TOKEN" ;; esac\n`;
function askpass(f: FetchOpts): string {
  const file = join(f.cacheDir, ".askpass");
  mkdirSync(f.cacheDir, { recursive: true });
  writeFileSync(file, ASKPASS, { mode: 0o700 });
  return file;
}

/** Git on a cache repository, bounded in time: every config that could reach a credential or another protocol is reset per command, and the install's credential for `url` and the file protocol come back only for a repository the owner named. */
async function git(f: FetchOpts, repo: string, args: string[], o: { owned?: boolean; timeoutMs?: number; url?: string } = {}): Promise<Buffer> {
  const owned = o.owned === true;
  const token = owned && o.url && f.credential ? await f.credential(o.url) : undefined;
  const argv = ["git", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", `protocol.file.allow=${owned ? "always" : "never"}`, "-c", "credential.helper=", "--git-dir", repo, ...args];
  return (f.run ?? spawnRun)(argv, { timeoutMs: o.timeoutMs ?? 30_000, env: token ? { ...gitEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ASKPASS: askpass(f), AIDENHQ_GIT_TOKEN: token } : gitEnv() });
}
async function has(f: FetchOpts, repo: string, sha: string): Promise<boolean> {
  try {
    await git(f, repo, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}
const netMs = (deadline?: number) => Math.max(1_000, Math.min(NET_MS, deadline === undefined ? NET_MS : deadline - Date.now()));

function relPath(p: unknown, where: string): string {
  const s = typeof p === "string" ? p.replace(/^\.\//, "").replace(/\/+$/, "") : "";
  if (typeof p !== "string" || s.split("/").some((x) => !/^[\w.-]+$/.test(x) || x === "." || x === "..")) throw new Error(`${where}: path ${JSON.stringify(p)} must be a relative path inside the repository`);
  return s;
}

function remoteOf(src: unknown, where: string, sha?: unknown): Where {
  if (!isMap(src)) throw new Error(`${where}: source must be a relative path or a { source, ..., sha } object`);
  if (src.source !== "github" && src.source !== "git-subdir" && src.source !== "url") throw new Error(`${where}: source ${JSON.stringify(src.source)} is not supported`);
  const at = typeof src.sha === "string" ? src.sha : typeof sha === "string" ? sha : "";
  if (!SHA.test(at)) throw new Error(`${where}: a remote source needs a 40-character sha (a ref alone is refused)`);
  const url = (u: unknown) => {
    const s = typeof u === "string" ? u : "";
    if (!PIN_URL.test(s)) throw new Error(`${where}: url must be https://… or an absolute local path`);
    return s;
  };
  if (src.source === "github") {
    if (typeof src.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(src.repo)) throw new Error(`${where}: repo must be <owner>/<repo>`);
    return { url: `https://github.com/${src.repo}.git`, path: "", sha: at };
  }
  if (src.source === "git-subdir") return { url: url(src.url), path: relPath(src.path, where), sha: at };
  return { url: url(src.url), path: "", sha: at };
}

/** A source as a marketplace or the owner's settings write it. `within`: the marketplace a relative `./<folder>` is in (it keeps that marketplace's `owned`). `owned`: the owner wrote it; otherwise a remote source must be https on THIRD_PARTY_HOSTS. */
export function sourceOf(src: unknown, where: string, within?: Where, sha?: unknown, owned = false): Where {
  if (typeof src === "string") {
    if (!within || !src.startsWith("./")) throw new Error(`${where}: a relative source (./<folder>) is only allowed inside a marketplace`);
    return { url: within.url, path: posix.join(within.path, relPath(src, where)).replace(/^\.$/, ""), sha: within.sha, ...(within.owned ? { owned: true } : {}) };
  }
  const w = remoteOf(src, where, sha);
  if (owned || (within?.owned === true && w.url.startsWith("https://") && sameRepo(w.url, within.url))) return { ...w, owned: true };
  if (!THIRD_PARTY_HOSTS.includes(/^https:\/\/([\w.-]+)\//.exec(w.url)?.[1] ?? "")) throw new Error(`${where}: a marketplace may point a module only at https on ${THIRD_PARTY_HOSTS.join(", ")} (got ${w.url})`);
  return w;
}

/** The owner's marketplaces as their settings list them (`{ name, source, sha }`): each is the owner's own repository. */
export function marketplacesOf(list: unknown): Marketplace[] {
  if (!Array.isArray(list)) throw new Error("marketplaces must be a list");
  const seen = new Set<string>();
  return list.map((m, i) => {
    const where = `marketplaces[${i}]`;
    const name = isMap(m) && typeof m.name === "string" ? m.name : "";
    if (!MARKET.test(name)) throw new Error(`${where}: name must be lowercase letters, digits, - or _`);
    // `local` names the instance's own modules.
    if (name === "local") throw new Error(`${where}: local is the instance's own modules; give the marketplace another name`);
    if (seen.has(name)) throw new Error(`${where}: ${name} is listed twice`);
    seen.add(name);
    return { name, at: sourceOf(isMap(m) ? m.source : undefined, where, undefined, isMap(m) ? m.sha : undefined, true) };
  });
}

/** The owner's saved marketplaces (`core.marketplaces`, the settings `marketplace` subject) as `marketplacesOf` reads them. */
export async function savedMarketplaces(store: Store, ws: WorkspaceId): Promise<{ name: string; source: { source: "url"; url: string }; sha: string }[]> {
  const { rows } = await store.pool.query("select name, url, sha from core.marketplaces where workspace_id = $1 order by name", [ws]);
  return rows.map((r) => ({ name: String(r.name), source: { source: "url" as const, url: String(r.url) }, sha: String(r.sha) }));
}

/** A marketplace.json's named entries; other fields are ignored. An entry without a kebab-case name is left out, and its source is checked (`sourceOf`) only where it is used, so one bad entry never hides the others. */
function marketplaceEntries(json: unknown, where: string): { name: string; source: unknown }[] {
  if (!isMap(json) || !Array.isArray(json.plugins)) throw new Error(`${where}: plugins must be a list`);
  return json.plugins.flatMap((p) => (isMap(p) && typeof p.name === "string" && NAME.test(p.name) ? [{ name: p.name, source: p.source }] : []));
}

// Objects a credentialed fetch fills live apart from the public cache, so an unowned source never reads them.
const trust = (owned: boolean) => (owned ? "owned" : "public");
const cacheRepo = (url: string, owned: boolean, f: FetchOpts) => join(f.cacheDir, "git", trust(owned), `${short(url)}.git`);

/** The checkpoint's settle (K96): a cache fetched before the trust split (`git/<short>.git`) may hold the owner's objects, so it
 * moves to the owned cache, which only an owned fetch reads (one already there wins). Returns how many it settled. */
export function settleUnsplitCaches(cacheDir: string): number {
  const root = join(cacheDir, "git");
  const old = existsSync(root) ? readdirSync(root).filter((n) => n.endsWith(".git")) : [];
  if (old.length) mkdirSync(join(root, trust(true)), { recursive: true });
  for (const n of old) {
    const to = join(root, trust(true), n);
    if (existsSync(join(to, "HEAD"))) rmSync(join(root, n), { recursive: true, force: true });
    else {
      rmSync(to, { recursive: true, force: true });
      renameSync(join(root, n), to);
    }
  }
  return old.length;
}

// The bare cache repository of `url` for a fetch of this trust; one cut off mid-init has no HEAD and is initialised again.
async function bareRepo(url: string, owned: boolean, f: FetchOpts): Promise<string> {
  const repo = cacheRepo(url, owned, f);
  // A cache fetched before the trust split lives at `git/<short>.git`; it may hold the owner's objects, so only an owned fetch moves it.
  if (owned && !existsSync(join(repo, "HEAD"))) {
    const legacy = join(f.cacheDir, "git", `${short(url)}.git`);
    if (existsSync(join(legacy, "HEAD")) && !existsSync(repo)) {
      mkdirSync(join(repo, ".."), { recursive: true });
      try {
        renameSync(legacy, repo);
      } catch {
        // Another writer moved it first: its repo is read below.
      }
    }
  }
  if (!existsSync(join(repo, "HEAD"))) {
    mkdirSync(repo, { recursive: true });
    await (f.run ?? spawnRun)(["git", "init", "-q", "--bare", repo], { timeoutMs: 30_000, env: gitEnv() });
  }
  return repo;
}

const gitFetch = (f: FetchOpts, repo: string, url: string, refspec: string, net: Parameters<typeof git>[3]) => git(f, repo, ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--", url, refspec], net);

/** The bare cache repository of `w.url` for `w`'s trust, holding `w.sha` (fetched by sha, else every branch) and checked to be that commit. */
async function repoAt(w: Where, f: FetchOpts, deadline?: number): Promise<string> {
  if (!SHA.test(w.sha)) throw new Error(`${w.url}: ${JSON.stringify(w.sha)} is not a 40-character sha (a ref is refused)`);
  const owned = w.owned === true;
  const repo = await bareRepo(w.url, owned, f);
  if (!(await has(f, repo, w.sha))) {
    const net = () => ({ owned: w.owned === true, timeoutMs: netMs(deadline), url: w.url });
    try {
      await gitFetch(f, repo, w.url, w.sha, net());
    } catch {
      await gitFetch(f, repo, w.url, "+refs/heads/*:refs/remotes/source/*", net());
    }
  }
  if (!(await has(f, repo, w.sha)) || (await git(f, repo, ["rev-parse", "--verify", `${w.sha}^{commit}`])).toString().trim() !== w.sha) throw new Error(`${w.url} has no commit ${w.sha}`);
  return repo;
}

/** The least age of a commit a branch or tag may be pinned at (the supply-chain rule: no same-day commit); a sha the owner names is their own deliberate pin. */
const MIN_PIN_AGE_MS = 7 * 24 * 3600_000;

/**
 * A branch, tag or sha of the owner's repository as the commit it names and that commit's date: what a marketplace is pinned at.
 * A branch or tag resolves to its newest commit at least 7 days old; a repository with none refuses. Only the owner's own address
 * comes here (the install's credential applies).
 */
export async function resolveRef(f: FetchOpts, url: string, ref: string, now: () => number = Date.now): Promise<{ sha: string; date: string } | Refused> {
  try {
    const repo = await bareRepo(url, true, f);
    // Into a ref of its own: FETCH_HEAD is shared by every fetch into this cache.
    const tmp = `refs/resolve/${randomBytes(8).toString("hex")}`;
    try {
      await gitFetch(f, repo, url, `${ref}:${tmp}`, { owned: true, timeoutMs: NET_MS, url });
      let sha = (await git(f, repo, ["rev-parse", "--verify", `${tmp}^{commit}`])).toString().trim();
      if (!SHA.test(ref)) {
        const old = (await git(f, repo, ["log", "-1", "--format=%H", `--before=${new Date(now() - MIN_PIN_AGE_MS).toISOString()}`, tmp])).toString().trim();
        if (!old) return { refused: `${url} has no commit older than 7 days on ${ref} to pin` };
        sha = old;
      }
      const date = (await git(f, repo, ["log", "-1", "--format=%cI", sha])).toString().trim();
      return { sha, date: new Date(date).toISOString() };
    } finally {
      await git(f, repo, ["update-ref", "-d", tmp]).catch(() => undefined);
    }
  } catch (e) {
    return { refused: errText(e) };
  }
}

/** Extracts the tree at `w` into the new folder `into`. Symlinks, submodules and any path that leaves the folder are refused before a byte is written. */
async function extract(w: Where, f: FetchOpts, into: string, deadline?: number): Promise<void> {
  const repo = await repoAt(w, f, deadline);
  const tree = w.path ? `${w.sha}:${w.path}` : w.sha;
  const entries = (await git(f, repo, ["ls-tree", "-r", "-z", tree])).toString().split("\0").filter(Boolean);
  if (!entries.length) throw new Error(`${w.url}@${w.sha}: ${w.path || "the repository"} is empty or missing`);
  const odd = entries.filter((e) => /^(120000|160000) /.test(e)).map((e) => e.split("\t")[1]);
  if (odd.length) throw new Error(`${w.url}@${w.sha}: symlinks and submodules are refused (${odd.slice(0, 5).join(", ")})`);
  // git stores a tree entry named `..` if asked to; such a path would extract outside the folder.
  const escapes = entries.map((e) => e.slice(e.indexOf("\t") + 1)).filter((p) => p.split("/").some((s) => s === "" || s === "." || s === ".."));
  if (escapes.length) throw new Error(`${w.url}@${w.sha}: paths that leave the folder are refused (${escapes.slice(0, 5).map((p) => JSON.stringify(p)).join(", ")})`);
  mkdirSync(into, { recursive: true });
  const tar = `${into}.tar`;
  try {
    await git(f, repo, ["archive", "--format=tar", "-o", tar, tree], { timeoutMs: netMs(deadline) });
    await (f.run ?? spawnRun)(["tar", "-x", "-f", tar, "-C", into], { timeoutMs: netMs(deadline), env: gitEnv() });
  } finally {
    rmSync(tar, { force: true });
  }
}

// Another writer that got there first placed the same content.
function place(tmp: string, dest: string): void {
  try {
    renameSync(tmp, dest);
  } catch (e) {
    const code = isMap(e) ? e.code : undefined;
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw e;
  }
}

// A folder written beside its destination and renamed into place, so a reader sees all of it or none; a refusal leaves
// no trace, not even an empty parent.
async function staged(dest: string, fill: (tmp: string) => Promise<void>): Promise<void> {
  const parent = join(dest, "..");
  mkdirSync(parent, { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await fill(tmp);
    place(tmp, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    if (!existsSync(dest))
      try {
        rmdirSync(parent);
      } catch {
        // Not empty: another version lives there.
      }
  }
}

/** The tree at `w` in the cache, extracted once per sha and path: marketplace indexes and listed modules. */
async function cachedTree(w: Where, f: FetchOpts, deadline?: number): Promise<string> {
  const dest = join(f.cacheDir, "trees", trust(w.owned === true), `${w.sha}-${short(`${w.url}\0${w.path}`)}`);
  if (!existsSync(dest)) await staged(dest, (tmp) => extract(w, f, tmp, deadline));
  return dest;
}

function manifestOf(dir: string): Record<string, unknown> | undefined {
  const file = join(dir, "manifest.yaml");
  if (!existsSync(file) || !lstatSync(file).isFile()) return undefined;
  try {
    const raw: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
    return isMap(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}
/** The agents whose instance rules (`agents/<key>.md`) a local module's pin carries: every agent key its manifest names. */
export const ruleKeys = (manifest: unknown): string[] => (isMap(manifest) && isMap(manifest.agents) ? Object.keys(manifest.agents).filter((k) => AGENT_KEY.test(k)) : []);
const named = (dir: string, name: string): string | undefined => {
  const m = manifestOf(dir);
  if (!m) return `no readable manifest.yaml`;
  return m.name === name ? undefined : `its manifest names ${typeof m.name === "string" ? plainText(m.name, 63) : "no module"}, not ${name}`;
};

// A third-party module's folder, one per repository, folder, commit and trust; owned keeps the older path, unowned lives under `.public`.
const thirdPartyDir = (root: string, name: string, w: Where) => join(root, "third-party", ...(w.owned === true ? [] : [".public"]), name, `${w.sha}-${short(`${w.url}\0${w.path}`)}`);

/** An installed pin's tree: its own trust's path, else the same tree at the other trust's path. */
function installedTree(root: string, name: string, w: Where): string | undefined {
  const dir = thirdPartyDir(root, name, w);
  if (existsSync(dir)) return dir;
  const other = thirdPartyDir(root, name, { ...w, owned: w.owned !== true });
  return existsSync(other) ? other : undefined;
}

/** A listed module's tree at its pin, fetched (or read from the store) without recording anything: what the install preview reads. */
export const fetchPinned = (f: FetchOpts, root: string, name: string, w: Where): Promise<{ dir: string } | Refused> => fetchThirdParty(f, root, name, w);

/** A third-party module at its pin, under `third-party/<name>/` or `third-party/.public/<name>/` by trust, its manifest naming it `name`. */
async function fetchThirdParty(f: FetchOpts, root: string, name: string, w: Where): Promise<{ dir: string } | Refused> {
  if (!NAME.test(name)) return { refused: `${JSON.stringify(name)} is not a module name` };
  if (!SHA.test(w.sha)) return { refused: `${name}: ${JSON.stringify(w.sha)} is not a 40-character sha (a ref is refused)` };
  const dir = thirdPartyDir(root, name, w);
  try {
    if (!existsSync(dir))
      await staged(dir, async (tmp) => {
        await extract(w, f, tmp);
        const bad = named(tmp, name);
        if (bad) throw new Error(`${name}@${w.sha.slice(0, 12)}: ${bad}`);
      });
    const bad = named(dir, name);
    return bad ? { refused: `${name}: ${bad}` } : { dir };
  } catch (e) {
    return { refused: errText(e) };
  }
}

// What a marketplace lists is a function of its pin (repository, folder, commit), so a request never reads git for it twice: the answer is kept
// by the pin and a moved pin is a new key. A read that failed is kept a minute (as a value), so a dead remote is not asked by every request;
// a concurrent request joins the read in flight.
const KEPT = 64;
const FAILED_MS = 60_000;
class Kept<T> {
  private readonly held = new Map<string, { value: Promise<T>; expires: number }>();
  get(key: string, make: () => Promise<T>, ttl?: (v: T) => number | undefined): Promise<T> {
    const hit = this.held.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = make();
    // In flight, then for as long as the answer says; a thrown read is not kept.
    this.held.delete(key);
    this.held.set(key, { value, expires: Infinity });
    for (const k of this.held.keys()) if (this.held.size > KEPT) this.held.delete(k);
    value.then(
      (v) => {
        const e = this.held.get(key);
        const t = ttl?.(v);
        if (e?.value === value) e.expires = t === undefined ? Infinity : Date.now() + t;
      },
      () => {
        if (this.held.get(key)?.value === value) this.held.delete(key);
      },
    );
    return value;
  }
}
type Entries = { name: string; source: unknown }[];
// An index read is kept with its outcome: a failure is a value (kept a minute), and `entriesOf` throws it again for its callers.
const indexes = new Kept<{ entries: Entries } | { problem: string }>();
const listed = new Kept<{ listing: Listing } | { problem: string }>();
const pinKey = (f: FetchOpts, m: Marketplace) => `${f.cacheDir}\0${m.name}\0${m.at.url}\0${m.at.path}\0${m.at.sha}`;

/** A marketplace's index at its pin: only its marketplace.json is read, so one bad module never hides the others. */
// The read itself runs on its own bounds, never on a caller's remaining time: a failure from a clipped deadline would be kept for a minute.
async function entriesOf(f: FetchOpts, m: Marketplace): Promise<Entries> {
  const got = await indexes.get(
    pinKey(f, m),
    async () => {
      try {
        return { entries: await readEntries(f, m) };
      } catch (e) {
        return { problem: errText(e) };
      }
    },
    (v) => ("problem" in v ? FAILED_MS : undefined),
  );
  if ("problem" in got) throw new Error(got.problem);
  return got.entries;
}
async function readEntries(f: FetchOpts, m: Marketplace, deadline?: number): Promise<{ name: string; source: unknown }[]> {
  const repo = await repoAt(m.at, f, deadline);
  const file = posix.join(m.at.path, "marketplace.json");
  const entry = (await git(f, repo, ["ls-tree", "-z", m.at.sha, "--", file])).toString().split("\0").find(Boolean);
  if (!entry || !/^100(644|755) blob /.test(entry)) throw new Error(`marketplace ${m.name}: no marketplace.json file at its pin`);
  const json: unknown = JSON.parse((await git(f, repo, ["cat-file", "blob", `${m.at.sha}:${file}`])).toString("utf8"));
  return marketplaceEntries(json, `marketplace ${m.name}`);
}

/** Where a marketplace's listed module is at the marketplace's pin. */
export async function listedAt(f: FetchOpts, m: Marketplace, name: string): Promise<Where | Refused> {
  try {
    const e = (await entriesOf(f, m)).find((x) => x.name === name);
    if (!e) return { refused: `marketplace ${m.name} lists no module ${name}` };
    return sourceOf(e.source, `marketplace ${m.name}: ${name}`, m.at);
  } catch (err) {
    return { refused: errText(err) };
  }
}

/** One module a marketplace lists: `sha` is the commit it is pinned at (the install checks it still is), `from` the source folder to read before trusting it, `consent` what installing hands out. */
export type Listing = { name: string; marketplace: string; title: string; description: string; sha: string; from: { url: string; path: string }; consent: Consent };
// The whole browse step across marketplaces, so a dead remote never holds a request.
const BROWSE_MS = 90_000;

/** Every marketplace's listings at its pin (each module's manifest read, nothing run), the `skip` names left out. Each index and each listing is kept by its pin, a failure a minute. A broken entry or an unreadable marketplace is skipped with a problem line; it never throws. */
export async function browse(f: FetchOpts, marketplaces: Marketplace[], skip: Set<string>): Promise<{ listings: Listing[]; problems: string[] }> {
  const deadline = Date.now() + BROWSE_MS;
  const listings: Listing[] = [];
  const problems: string[] = [];
  for (const m of marketplaces) {
    let entries: Entries;
    try {
      const got = await within(entriesOf(f, m), deadline - Date.now());
      if (got === undefined) {
        problems.push(`marketplace ${m.name}: browse ran out of time reading its listing`);
        continue;
      }
      entries = got;
    } catch (e) {
      problems.push(`marketplace ${m.name}: its listing can't be read (${errText(e).slice(0, 200)})`);
      continue;
    }
    for (const e of entries) {
      // An installed module's manifest is never fetched for the list.
      if (skip.has(e.name)) continue;
      if (Date.now() > deadline) {
        problems.push(`marketplace ${m.name}: browse ran out of time before ${e.name}`);
        break;
      }
      const one = await within(
        listed.get(
          `${pinKey(f, m)}\0${e.name}`,
          async () => {
            try {
              const w = sourceOf(e.source, `marketplace ${m.name}: ${e.name}`, m.at);
              const dir = await cachedTree(w, f);
              const bad = named(dir, e.name);
              if (bad) throw new Error(bad);
              // Listed only as it would load: the consent is read from the manifest the loader accepts.
              const parsed = parseManifest(manifestOf(dir), "third-party");
              if (!parsed.ok) throw new Error(`its manifest would not load: ${parsed.errors.join("; ")}`);
              const man = parsed.manifest;
              return { listing: { name: e.name, marketplace: m.name, title: plainText(man.title, 80) || e.name, description: plainText(man.description, 300), sha: w.sha, from: { url: w.url, path: w.path }, consent: consentOf(man) } };
            } catch (err) {
              return { problem: `marketplace ${m.name}: ${e.name} not listed: ${errText(err).slice(0, 200)}` };
            }
          },
          (v) => ("problem" in v ? FAILED_MS : undefined),
        ),
        deadline - Date.now(),
      );
      if (one === undefined) {
        problems.push(`marketplace ${m.name}: browse ran out of time before ${e.name}`);
        break;
      }
      if ("listing" in one) listings.push(one.listing);
      else problems.push(one.problem);
    }
  }
  return { listings, problems };
}

// A folder's identity (registry.ts `treeDigest`): every file's relative path and bytes; a link or special file anywhere
// refuses it. The share export digests a local module's pinned files the same way (share.ts `pinDigest`).
function digestOf(dir: string): string {
  const files: { path: string; bytes: () => Buffer }[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) files.push({ path: relative(dir, p), bytes: () => readFileSync(p) });
      else throw new Error(`${relative(dir, p)} is not a plain file`);
    }
  };
  walk(dir);
  return `sha256:${treeDigest(files)}`;
}

/** The instance repository the local modules come from: the owner's own, so the install's credential applies. */
export type Instance = { url: string };
/** Where a local pin's repository (`<owner>/<repo>`, the pin's own) is fetched from: the install's instance repository only, undefined for any other. */
export type InstanceAt = (repo: string) => Instance | undefined;

/** The staged local module under `parent`, at the folder named by its digest: where a module loads from. */
function placeTree(stage: string, parent: string): { dir: string; digest: string } {
  const digest = digestOf(stage);
  const dest = join(parent, digest.slice("sha256:".length));
  place(stage, dest);
  return { dir: join(dest, "module"), digest };
}

/**
 * A local module from the instance repository at `sha`: its `modules/<name>/` folder (in `module/`) and the
 * `agents/<key>.md` rules of each agent its manifest declares (in `rules/`), extracted to `<root>/local/<name>/<hex>/`
 * where `sha256:<hex>` is the digest of both. The module loads from `module/`.
 */
export async function fetchLocal(f: FetchOpts, root: string, instance: Instance, name: string, sha: string): Promise<{ dir: string; digest: string } | Refused> {
  if (!NAME.test(name)) return { refused: `${JSON.stringify(name)} is not a module name` };
  if (!SHA.test(sha)) return { refused: `${name}: ${JSON.stringify(sha)} is not a 40-character sha (a ref is refused)` };
  const w: Where = { url: instance.url, path: `modules/${name}`, sha, owned: true };
  const parent = join(root, "local", name);
  const stage = join(parent, `.stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await extract(w, f, join(stage, "module"));
    const bad = named(join(stage, "module"), name);
    if (bad) return { refused: `${name}@${sha.slice(0, 12)}: ${bad}` };
    const keys = ruleKeys(manifestOf(join(stage, "module")));
    const repo = await repoAt(w, f);
    mkdirSync(join(stage, "rules"), { recursive: true });
    for (const key of keys) {
      const entry = (await git(f, repo, ["ls-tree", "-z", sha, "--", `agents/${key}.md`])).toString().split("\0").find(Boolean);
      if (!entry) continue;
      if (!/^100(644|755) blob /.test(entry)) return { refused: `${name}: agents/${key}.md is not a plain file` };
      writeFileSync(join(stage, "rules", `${key}.md`), await git(f, repo, ["cat-file", "blob", `${sha}:agents/${key}.md`]));
    }
    return placeTree(stage, parent);
  } catch (e) {
    return { refused: errText(e) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * A local module placed from files already at hand (the cutover's staged copy of the instance repository at the commit it
 * pins): `module` is the module's `modules/<name>/` folder and `rules` the instance's `agents/` folder, both as they are at
 * that commit. Laid out and digested exactly as `fetchLocal` lays out the same commit, so the pin it backs is the one a
 * later fetch would produce.
 */
export function placeLocal(root: string, name: string, from: { module: string; rules: string }): { dir: string; digest: string } | Refused {
  if (!NAME.test(name)) return { refused: `${JSON.stringify(name)} is not a module name` };
  const parent = join(root, "local", name);
  const stage = join(parent, `.stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    mkdirSync(join(stage, "rules"), { recursive: true });
    cpSync(from.module, join(stage, "module"), { recursive: true, verbatimSymlinks: true });
    const bad = named(join(stage, "module"), name);
    if (bad) return { refused: `${name}: ${bad}` };
    for (const key of ruleKeys(manifestOf(join(stage, "module")))) {
      const file = join(from.rules, `${key}.md`);
      if (!existsSync(file)) continue;
      if (!lstatSync(file).isFile()) return { refused: `${name}: agents/${key}.md is not a plain file` };
      cpSync(file, join(stage, "rules", `${key}.md`));
    }
    return placeTree(stage, parent);
  } catch (e) {
    return { refused: errText(e) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const Source = z.union([
  z.object({ marketplace: z.string(), url: z.string(), path: z.string(), sha: z.string().regex(SHA) }),
  z.object({ repo: z.string(), path: z.string(), sha: z.string().regex(SHA), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/) }),
]);
const PinRow = z.object({ name: z.string().regex(NAME), tier: z.enum(["official", "local", "third-party"]), source: Source });

/**
 * Where each enabled module with a pinned source runs from, fetched if missing: a local module at its approved digest
 * (recomputed, never trusted from the folder name), a third-party one at its sha. `readModules` reads the result as
 * `pinned`; a source that can't be had is refused there, so the module stays off with the reason on its row.
 */
export async function pinnedRoots(store: Store, ws: WorkspaceId, o: { root: string; fetch: FetchOpts; instance?: InstanceAt; marketplaces: Marketplace[] }, /** Off modules read as well: a preview of turning them on. */ off: string[] = []): Promise<PinnedDir[]> {
  const { rows } = await store.pool.query("select name, tier, source from core.modules where workspace_id = $1 and (enabled or name = any($2)) and source is not null order by name", [ws, off]);
  const out: PinnedDir[] = [];
  for (const raw of rows) {
    const r = PinRow.safeParse(raw);
    const name = typeof raw.name === "string" ? raw.name : "";
    if (!r.success) {
      out.push({ name, tier: raw.tier === "local" ? "local" : "third-party", refused: "its pinned source is malformed" });
      continue;
    }
    const { source: s, tier } = r.data;
    // `retry`: the refusal is about reaching the source, so a later pass may succeed.
    const got = await (async (): Promise<{ name: string; tier: "local" | "third-party"; dir: string } | (Refused & { retry?: true })> => {
      if ("digest" in s) {
        if (tier !== "local") return { refused: `${name} is ${tier}: an instance-repo pin is a local module's` };
        if (s.path !== `modules/${name}`) return { refused: `${name}: its pin names ${s.path}, not modules/${name}` };
        const at = join(o.root, "local", name, s.digest.slice("sha256:".length));
        if (!existsSync(at)) {
          // A pin to a commit never placed here (a library commit an agent landed) is fetched from the instance repository, and only from it: local tier is the owner's own repository's.
          const from = o.instance?.(s.repo);
          if (!from) return { refused: `${name}: its pin names ${s.repo}, which is not an instance repository this install can fetch from`, retry: true };
          const fetched = await fetchLocal(o.fetch, o.root, from, name, s.sha);
          if ("refused" in fetched) return { ...fetched, retry: true };
        }
        const have = existsSync(at) ? (() => { try { return digestOf(at); } catch (e) { return errText(e); } })() : "missing";
        if (have !== s.digest) return { refused: `${name}: its files at ${s.sha.slice(0, 12)} differ from the approved digest` };
        return { name, tier: "local", dir: join(at, "module") };
      }
      if (tier !== "third-party") return { refused: `${name} is ${tier}: a marketplace pin is a third-party module's` };
      // The marketplace only says whether that repository is the owner's own (its credentials and local paths); without
      // it, the pin recovers as any public source does.
      const m = o.marketplaces.find((x) => x.name === s.marketplace);
      const owned = Boolean(m?.at.owned && sameRepo(s.url, m.at.url));
      // Exactly the repository, folder and commit the owner approved, never where the marketplace lists the module now.
      const where = { url: s.url, path: s.path, sha: s.sha, ...(owned ? { owned: true } : {}) };
      // An installed tree keeps loading: its own trust's path, or the same tree at the other trust's path.
      let dir = installedTree(o.root, name, where);
      if (dir === undefined || !existsSync(dir)) {
        let w: Where;
        try {
          const path = s.path === "" ? "" : relPath(s.path, name);
          w = owned ? { url: s.url, path, sha: s.sha, owned: true } : { ...sourceOf({ source: "url", url: s.url, sha: s.sha }, name), path };
        } catch (e) {
          return { refused: errText(e) };
        }
        const fetched = await fetchThirdParty(o.fetch, o.root, name, w);
        if ("refused" in fetched) return { ...fetched, retry: true };
        dir = fetched.dir;
      }
      const bad = named(dir, name);
      return bad ? { refused: `${name}: ${bad}` } : { name, tier: "third-party", dir };
    })();
    out.push("refused" in got ? { name, tier: tier === "local" ? "local" : "third-party", refused: got.refused, ...(got.retry ? { retry: true as const } : {}) } : got);
  }
  return out;
}

/**
 * A Library install's fetch: the listed module at the marketplace's pin, extracted at its sha, and its row recorded off
 * (third-party) until the owner's save turns it on and the host loads it. A name another tier holds is refused, and a
 * failed fetch writes nothing (an installed module keeps running at its pin).
 */
export async function fetchListed(store: Store, ws: WorkspaceId, o: { root: string; fetch: FetchOpts; marketplaces: Marketplace[] }, marketplace: string, name: string): Promise<MarketplacePin | Refused> {
  const m = o.marketplaces.find((x) => x.name === marketplace);
  if (!m) return { refused: `there is no marketplace ${marketplace}` };
  const held = await store.pool.query("select tier from core.modules where workspace_id = $1 and name = $2", [ws, name]);
  const tier: unknown = held.rows[0]?.tier;
  if (tier !== undefined && tier !== "third-party") return { refused: `a ${String(tier)} module is already named ${name}` };
  const listed = await listedAt(o.fetch, m, name);
  if ("refused" in listed) return listed;
  // Checked before anything is fetched or recorded: a pin the settings can't hold must leave no module row behind.
  const pin = { marketplace, url: listed.url, path: listed.path, sha: listed.sha };
  if (!MarketplacePin.safeParse(pin).success) return { refused: `${name}: the marketplace lists it at a repository or folder too long to pin` };
  const fetched = await fetchThirdParty(o.fetch, o.root, name, listed);
  if ("refused" in fetched) return fetched;
  // A manifest that can't be read is the loader's to refuse.
  const parsed = parseManifest(manifestOf(fetched.dir), "third-party");
  const manifest = parsed.ok ? parsed.manifest : undefined;
  // A row already there keeps what its own pin said; what this listing requires is kept beside it, for the save that moves to it.
  await store.pool.query(
    `insert into core.modules (workspace_id, name, tier, digest, state, why, enabled, about) values ($1, $2, 'third-party', $3, 'refused', $4, false, $5)
     on conflict (workspace_id, name) do update set about = coalesce(core.modules.about, excluded.about) || jsonb_build_object('next', $6::jsonb) where $6::jsonb is not null`,
    [ws, name, `git:${listed.sha}`, NOT_LOADED_YET, manifest ? JSON.stringify(aboutOf(manifest)) : null, manifest ? JSON.stringify({ sha: listed.sha, requires: manifest.requires ?? [] }) : null],
  );
  return pin;
}
