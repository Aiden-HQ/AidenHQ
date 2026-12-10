// Release updates (docs/design/release-updates.md). An install from a release (instance.yaml `release:`) moves to the next one through
// a kernel.apply record. This file finds, verifies and prepares the release; the kernel files, tiers and applies it like any apply.
// An instance that pins product by hand has no `release:` and is never touched.
// - The source is fixed: the official distro and kernel repositories on GitHub over https. Nothing in a release file or instance.yaml
//   can point the updater elsewhere.
// - Only graduated releases install (published, not a pre-release). The one exception is graduation's test instance:
//   AIDENHQ_UPDATE_CANDIDATE=<release> on the host's own CLI check (the kernel strips it) prepares that pre-release, marked in the state
//   file; the planner's `verify` accepts it only while the state names that release and commit.
// - Before anything is filed a release is verified: its tag's commit is on the distro's main; its file names the official kernel and
//   only ghcr.io/aiden-hq images and resolves against the instance it would pin; the kernel sha is on its main and descends from what
//   runs now (no downgrade); the published asset is the same file with the release workflow's `tested` stamp, naming a release.yml run
//   on the tag's commit.
// - The check (run hourly by the kernel as a child process, and on Update now) prepares a release that should go now: it puts the
//   verified kernel on the product checkout's origin main, commits the pin on the instance repo's branch release/<name>, and records `ready`.
// - The kernel (createUpdates) files `ready` as a kernel.apply and follows the record: installed, or failed (the pin stays landed; apply's
//   own health check restored the last good generation). The night never files a failed release again; each event is told to the owner once.
// - A main commit: the owner's `update` tool asks for `main` or a sha; verifyMain checks it and the same check prepares it (`product:`
//   moves, `release:` stays); the next graduated release whose kernel descends from it rejoins.
//   node kernel/src/updates.ts check [<release> <by>]   (the kernel) find, verify and prepare; with a release: Update now
//     (AIDENHQ_UPDATE_CANDIDATE=<release> on the host's own run: that pre-release, for graduation's test instance)
//   node kernel/src/updates.ts verify <name> <distro sha> < base instance.yaml   (the apply planner) the verified pin, as JSON
//   node kernel/src/updates.ts pin <name> <distro sha>  (ops/setup.sh, the installer run again) move the pin to that release
//   node kernel/src/updates.ts main <main|sha>          (the kernel, before it asks) the main commit verified, as JSON
// - The bridge to the new core: once a graduated core release names this host's product as the legacy product its importer reads
//   (its manifest's `legacy`), no legacy release is taken any more. That release is offered like one: the night (auto-updates on)
//   or Update now writes the cutover request, and root's aidenhq-cutover.path (ops/units, installed by ops/vm/setup.sh) runs
//   `aidenhq-updater cutover` with it (ops/vm/cutover-run.sh). A cutover that stops leaves legacy running, and its result file is
//   told to the owner once; the night doesn't ask again. AIDENHQ_CUTOVER_CANDIDATE=<core release> on the host's own check takes
//   that pre-release (a rehearsal), marked in the state.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import YAML, { Scalar } from "yaml";
import { pinOwner } from "../sdk/src/pin-owner.ts";
import { hourWords, NIGHT } from "./clock.ts";
import { ciRefusal, ciRunsUrl, compareRelease, NAME, resolveRelease } from "../../scripts/compiler/release.ts";
import { fleetGenerations } from "./generations.ts";
import { OFFICIAL, repoAt, type Fetch, type Where } from "../../scripts/compiler/sources.ts";
import { appliedProduct, descends, FLOOR_FILE, floorRefusal, goodProduct, parseFloor, type Floor } from "../../scripts/compiler/checkpoint.ts";

type Dict = Record<string, unknown>;
const DISTRO = "Aiden-HQ/aidenhq-distro";
export const KERNEL = "Aiden-HQ/AidenHQ";
const GITHUB = "https://github.com";
const SHA = /^[0-9a-f]{40}$/;
const isMap = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);

/** A release that failed verification: never installed, and the owner is told once. Anything else (network) is retried. */
export class Refused extends Error {}
/** A release whose kernel is behind the running product (cut before the main commit the owner moved to): refused, quietly. */
export class Behind extends Refused {}
/** A release whose checkpoint this host hasn't reached: skipped quietly, so the check takes an older release as the hop. */
class NeedsHop extends Behind {}

/** The host's candidate exception (graduation's test instance): read only by the CLI's check, from the shell that runs it. */
const CANDIDATE_ENV = "AIDENHQ_UPDATE_CANDIDATE";
/** The rehearsal's exception for the cutover target: a core pre-release, named on the host's own CLI check only. */
const CUTOVER_CANDIDATE_ENV = "AIDENHQ_CUTOVER_CANDIDATE";
export const CORE_NAME = /^core-\d{4}\.\d{1,2}\.\d{1,2}(\.\d+)?$/;
const compareCore = (a: string, b: string) => {
  const [x, y] = [a, b].map((n) => n.slice(5).split(".").map(Number));
  for (let i = 0; i < 4; i++) { const v = (x![i] ?? 0) - (y![i] ?? 0); if (v) return Math.sign(v); }
  return 0;
};
/** How long a cutover request is taken to be running before the night may ask again (a trigger lost before root ran it). */
const CUTOVER_RUNS_MS = 6 * 3_600_000;
/** Runs in a row that were refused before they began (nothing changed) before the owner is told and the night stops asking. */
const NOT_STARTED_TRIES = 3;

export { compareRelease };

/** The release an instance follows from the official distro repo; null for an instance that pins product itself. */
export function followed(text: string): { name: string; sha: string } | null {
  if (pinOwner(text) !== "updater") return null;
  const r = (YAML.parse(text) as Dict | null)?.release;
  if (!isMap(r) || !isMap(r.source) || r.source.source !== "github" || r.source.repo !== DISTRO) return null;
  return typeof r.name === "string" && NAME.test(r.name) && typeof r.sha === "string" && SHA.test(r.sha) ? { name: r.name, sha: r.sha } : null;
}

const autoOn = (instance: Dict) => (isMap(instance.settings) ? instance.settings.auto_update : undefined) !== "off";

/** Whether `at` is in the night of `timezone` (an unknown zone reads as UTC). */
function atNight(at: Date, timezone: unknown): boolean {
  let hour: number;
  try { hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: String(timezone || "UTC") }).format(at)); } catch { hour = at.getUTCHours(); }
  return hour >= NIGHT.from && hour < NIGHT.to;
}


export type Deps = {
  /** Where the official repositories are: https://github.com (a test passes a local folder holding Aiden-HQ/<repo>.git). */
  base: string;
  download: (url: string) => Promise<unknown>;
  fetch: Fetch;
  inst: string;
  product: string;
  dir: string;
  board?: string;
  generations?: string;
  now?: () => Date;
  /** The cutover request root's aidenhq-cutover.path watches (default ~/.config/aidenhq-cutover.request). */
  cutoverRequest?: string;
  /** What root's last cutover run ended in (ops/vm/cutover-run.sh; default /var/lib/aidenhq-cutover/result.json). */
  cutoverResult?: string;
  /** Whether root's cutover trigger is installed here (an install from before the host-setup unit never got it). */
  cutoverHook?: () => boolean;
};

export type Candidate = {
  name: string; sha: string; kernel: string; notes: string[]; compare: string; images: number;
  from: { name: string; product: string };
};
export type Ready = { release: string; kernel: string; from: string; branch: string; sha: string; by: string; notes: string[]; compare: string; candidate?: string; reapply?: true };
type RunningRelease = { name: string | null; product: string; generation: number | null; at: string | null };
type Last = { release: string; outcome: "installed" | "failed"; why?: string; at: string; by: string };
export type State = {
  /** The followed pin (not necessarily running). `kernel` is the product it runs (its `product_fork:` sha) when that differs. */
  current?: { name: string; product: string; kernel?: string } | null;
  running?: RunningRelease | null;
  /** What runs is not the pin (a failed install or a rollback left it behind): the page and the board print this, never recompute it. */
  differs?: boolean;
  auto?: boolean;
  timezone?: string;
  timeFormat?: string;
  checkedAt?: string;
  available?: Candidate | null;
  error?: string;
  /** An operational failure (instance, GitHub or git unreadable), not a refused release: the check's child exits non-zero so the failing counter can page the owner. */
  checkFailed?: boolean;
  last?: Last;
  failed?: string[];
  ready?: Ready;
  flight?: Ready & { record: string; task: string };
  events?: { id: string; text: string }[];
  /** The owner's Update now, kept until a check has run it: `tries` failed checks so far, the next not before `after`. */
  asking?: { release: string; by: string; tries: number; after: number; candidate?: string };
  /** The failed hop retried and the newest release it was retried for (`<hop>><newest>`: once each). */
  hopRetry?: string;
  /** A release that failed only at the image pull: the night files it again after `after`, up to NIGHT_RETRIES retries.
   * `attempts` counts failed nightly retries, so the first failure records 0. */
  pullRetry?: { release: string; attempts: number; after: string };
  /** A release the owner asked for that lost its land to another change on main, and how many times (it is prepared again). */
  moved?: { release: string; n: number };
  /** The core release this host cuts over to, when one names its product; `requested` once the request is written;
   * `candidate` when the host's own check took it as a pre-release (a rehearsal). */
  cutover?: { release: string; requested?: string; candidate?: true; notStarted?: number; asked?: true };
};

/** The core release a legacy host cuts over to: the newest whose manifest (on the distro's main) names `product` as the legacy
 * product it imports and core/stable.json names (graduated), or the rehearsal's named pre-release. Null: none (yet). */
type CutoverTarget = { release: string; kernel: string; notes: string[] };
function cutoverTarget(d: Pick<Deps, "base" | "fetch">, product: string, candidate: string): CutoverTarget | null {
  const head = /^([0-9a-f]{40})\trefs\/heads\/main$/m.exec(git(tmpdir(), ["ls-remote", "--", url(d, DISTRO), "refs/heads/main"]));
  if (!head) throw new Error(`${DISTRO} has no main`);
  const repo = repoAt(at(d, DISTRO, head[1]!), d.fetch);
  let names: string[];
  try { names = git(tmpdir(), ["--git-dir", repo, "ls-tree", "--name-only", head[1]!, "core/releases/"]).split("\n").map((f) => f.replace(/^core\/releases\//, "").replace(/\.json$/, "")).filter((n) => CORE_NAME.test(n)); }
  catch { return null; } // a distro from before the new-core line
  const mine: { name: string; m: Dict }[] = [];
  for (const name of names) {
    let m: unknown;
    try { m = JSON.parse(git(tmpdir(), ["--git-dir", repo, "show", `${head[1]}:core/releases/${name}.json`])); } catch { continue; }
    if (isMap(m) && m.release === name && m.legacy === product && typeof m.kernel === "string" && SHA.test(m.kernel)) mine.push({ name, m });
  }
  // Graduated: the core channel on the distro's main (core/stable.json: `newest` and the `stops` a host steps through); a core
  // pre-release flag is never cleared by promotion. No channel file yet: nothing has graduated.
  const listed = git(tmpdir(), ["--git-dir", repo, "ls-tree", "--name-only", head[1]!, "core/stable.json"]).trim();
  let stable = new Set<string>();
  if (listed) {
    // A channel that doesn't read is a failed check (retried), never "nothing graduated": that would let a legacy release move
    // this host off the product its core release imports.
    let ch: unknown;
    try { ch = JSON.parse(git(tmpdir(), ["--git-dir", repo, "show", `${head[1]}:core/stable.json`])); } catch { throw new Error("the distro's core/stable.json doesn't parse"); }
    const names = isMap(ch) && (ch.newest === null || typeof ch.newest === "string") && Array.isArray(ch.stops) ? [ch.newest, ...ch.stops] : null;
    if (!names || names.some((n) => n !== null && (typeof n !== "string" || !CORE_NAME.test(n)))) throw new Error("the distro's core/stable.json isn't { newest, stops } of core release names");
    stable = new Set(names.filter((n): n is string => typeof n === "string"));
  }
  // The rehearsal's named release first: a newer graduated one never stands in for it. Whether it is published is the runner's
  // and the updater's check (both refuse one that isn't).
  const pick = mine.filter(({ name }) => name === candidate || stable.has(name)).sort((a, b) => (b.name === candidate ? 1 : 0) - (a.name === candidate ? 1 : 0) || compareCore(b.name, a.name))[0];
  if (!pick) return null;
  const notes = (Array.isArray(pick.m.notes) ? pick.m.notes : []).slice(0, 10).map((n) => plain(n)).filter(Boolean);
  return { release: pick.name, kernel: String(pick.m.kernel), notes };
}

type CutoverResult = { release: string; phase: string; why: string; at: string };
function readCutoverResult(file: string): CutoverResult | null {
  try {
    const r: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (isMap(r) && typeof r.release === "string" && typeof r.phase === "string" && typeof r.at === "string") return { release: r.release, phase: r.phase, why: plain(r.why, 300), at: r.at };
  } catch { /* none yet */ }
  return null;
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const exitCode = (e: unknown): unknown => (e && typeof e === "object" && "code" in e ? e.code : undefined);
const cutoverHookInstalled = () => spawnSync("systemctl", ["is-enabled", "--quiet", "aidenhq-cutover.path"]).status === 0;


const url = (d: Pick<Deps, "base">, repo: string) => `${d.base}/${repo}.git`;
const at = (d: Pick<Deps, "base">, repo: string, sha: string): Where => ({ url: url(d, repo), path: "", sha, owned: true });

/** The product a pin actually runs: the pin, or its `product_fork:` sha (as `kernelRun` in ops/apply-config-work.sh). A fork the apply would refuse still reads as its sha: that refusal is the apply's. */
function effectiveProduct(instance: Dict): string | undefined {
  const pin = String(instance.product ?? "");
  const f = instance.product_fork;
  const sha = isMap(f) ? String(f.sha ?? "") : "";
  return SHA.test(sha) ? sha : pin;
}
/** The release the host runs: the product of the newest `good` generation, else the last known good a newer one names; null when none. `effective` is the product the followed pin runs. */
function runningRelease(file: string | undefined, pin: { name: string; product: string } | null, effective?: string): RunningRelease | null {
  if (!file) return null;
  const g = fleetGenerations(file);
  if ("error" in g) return null;
  const rows = g.generations;
  const good = rows.find((r) => r.health === "good" && r.product);
  const fallback = good ? undefined : rows.find((r) => r.lkg !== null)?.lkg;
  const row = good ?? (fallback != null ? rows.find((r) => r.n === fallback) : undefined);
  if (!row?.product) return null;
  const runs = effective ?? pin?.product;
  return { name: pin && runs === row.product ? pin.name : null, product: row.product, generation: row.n, at: row.at };
}
/** Sets what runs and whether it is not the followed pin; every writer of `running` goes through it. No ledger reads as not differing. */
function place(s: State, running: RunningRelease | null): State {
  s.running = running;
  s.differs = !!running && !!s.current && running.product !== (s.current.kernel ?? s.current.product);
  return s;
}
function effectiveRun(inst: string | undefined, pin: { product: string; kernel?: string }): string {
  if (pin.kernel) return pin.kernel;
  if (!inst) return pin.product;
  try { return effectiveProduct((YAML.parse(instanceText(inst)) ?? {}) as Dict) ?? pin.product; } catch { return pin.product; }
}
function effectiveNow(inst: string | undefined): string | undefined {
  if (!inst) return undefined;
  try { return effectiveProduct((YAML.parse(instanceText(inst)) ?? {}) as Dict); } catch { return undefined; }
}
/** git's per-command settings via GIT_CONFIG_COUNT/KEY_n/VALUE_n, not argv: the checkout's credential.* values must stay out of `ps`. */
type GitConfig = [key: string, value: string][];
// Its entries come after any GIT_CONFIG_* the process already has (the harnesses set their own), so both apply and these win.
const configEnv = (settings: GitConfig) => {
  const base = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10);
  const from = Number.isFinite(base) && base > 0 ? base : 0;
  return settings.length ? Object.fromEntries([...settings.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${from + i}`, k], [`GIT_CONFIG_VALUE_${from + i}`, v]]), [`GIT_CONFIG_COUNT`, String(from + settings.length)]]) : {};
};
const runGit = (settings: GitConfig, cwd: string, args: string[], input?: string, foreign = false) => {
  try {
    // `credential.helper=` on the command line outranks an inherited GIT_CONFIG_PARAMETERS helper, so a release or distro remote never gets
    // the owner's helper. Only for those foreign URLs: the instance's own repo (gitOwn, ownCredentials) keeps the checkout's helper.
    const reset = foreign ? ["-c", "credential.helper="] : [];
    return execFileSync("git", ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.file.allow=always", ...reset, ...args], {
      cwd, encoding: "utf8", input, timeout: 120_000, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_DIR: undefined, GIT_WORK_TREE: undefined, ...configEnv(settings) },
    });
  } catch (e) {
    // The failure's first stderr line goes with the subcommand; never the argv or env (they carry credential.* settings).
    const why = String((e as { stderr?: unknown }).stderr ?? "").trim().split("\n")[0];
    const sub = args.find((a, i) => !a.startsWith("-") && !["-c", "--git-dir"].includes(args[i - 1] ?? "")) ?? "command";
    throw Object.assign(new Error(`git ${sub} failed${why ? `: ${why}` : ""}`), { status: (e as { status?: number }).status });
  }
};
/** git for a URL that isn't ours (the release repos, the distro): no credential helper, so none is ever offered to it. */
const git = (cwd: string, args: string[], input?: string) => runGit([], cwd, args, input, true);
export const gitOwn = (cwd: string, args: string[], cred: GitConfig = []) => runGit(cred, cwd, args);
export function ownCredentials(inst: string): GitConfig {
  let out = "";
  // NUL-separated `key\nvalue` records: a valueless flag (bare `useHttpPath`) has no newline, which differs from an empty value
  // (`credential.helper =`); git reads the bare one as true, so it is passed on as such.
  try { out = runGit([], inst, ["config", "--null", "--get-regexp", "^credential\\."]); } catch (e) { if ((e as { status?: number }).status !== 1) throw e; /* none configured: exit 1 */ }
  return out.split("\0").filter(Boolean).map((record) => {
    const nl = record.indexOf("\n");
    return (nl === -1 ? [record, "true"] : [record.slice(0, nl), record.slice(nl + 1)]) as [string, string];
  });
}
const isAncestor = (repo: string, a: string, b: string) => descends(["--git-dir", repo], a, b);
/** The cache repository holding `w.sha`, its main fetched, and whether the sha is on it. A missing sha is a refusal; a failed fetch throws a plain error (retried). */
function onMain(d: Pick<Deps, "fetch">, w: Where, what: string): string {
  let repo: string;
  try { repo = repoAt(w, d.fetch); } catch (e) { if (/has no commit/.test(String((e as Error).message))) throw new Refused(`${what} ${w.sha.slice(0, 12)} isn't in ${w.url}`); throw e; }
  git(tmpdir(), ["--git-dir", repo, "fetch", "-q", "--no-tags", "--no-recurse-submodules", "--", w.url, "+refs/heads/main:refs/remotes/official/main"]);
  if (!isAncestor(repo, w.sha, "refs/remotes/official/main")) throw new Refused(`${what} ${w.sha.slice(0, 12)} isn't on ${w.url.replace(/^.*\/([^/]+\/[^/]+?)(\.git)?$/, "$1")}'s main`);
  return repo;
}
/** Plain text from a release file or an apply's output: one line, no control or format characters, never an HTML comment, bounded. */
const plain = (v: unknown, n = 300) => String(v ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/<!/g, "‹!").replace(/-->/g, "--›").trim().slice(0, n);
/** The apply failed only at the image pull: its record's first line is that reason, or the apply's "Landed … but the apply
 * failed (generation N: failed, <reason>…)" whose reason starts with it. The journal tail is never read: a later failure can
 * follow a pull that was retried. */
const pullFailure = (outcome: string): boolean => {
  const line = outcome.split("\n")[0] ?? "";
  return line.startsWith("a release image failed to pull") || /\(generation \d+: (?:failed|refused), a release image failed to pull(?:[;:),]|$)/.test(line);
};

function newerTags(d: Pick<Deps, "base">, than: string): { name: string; sha: string }[] {
  const tags = new Map<string, string>();
  for (const line of git(tmpdir(), ["ls-remote", "--tags", "--", url(d, DISTRO)]).split("\n")) {
    const m = /^([0-9a-f]{40})\trefs\/tags\/([^\s^]+)(\^\{\})?$/.exec(line);
    if (m && NAME.test(m[2]!) && (m[3] || !tags.has(m[2]!))) tags.set(m[2]!, m[1]!);
  }
  return [...tags.keys()].filter((n) => compareRelease(n, than) > 0).sort(compareRelease).reverse().map((name) => ({ name, sha: tags.get(name)! }));
}

/** The distro's graduated releases: published, not pre-releases, every page. A failed call throws a plain error (retried). */
async function stableReleases(d: Pick<Deps, "download">): Promise<Set<string>> {
  const out = new Set<string>();
  for (let page = 1; ; page++) {
    const rows = await d.download(`https://api.github.com/repos/${DISTRO}/releases?per_page=100&page=${page}`);
    if (!Array.isArray(rows)) throw new Error(`the releases API's page ${page} isn't a list`);
    for (const r of rows) if (isMap(r) && r.draft === false && r.prerelease === false && typeof r.tag_name === "string") out.add(r.tag_name);
    if (rows.length < 100) return out;
  }
}

export const candidateMarked = (s: State, name: string, sha: string) => [s.ready, s.flight].some((r) => r?.release === name && r.candidate === sha);

/** instance.yaml's text moved to a release (product: and release:, comments kept), dropping the obsolete `aidenhq` marketplace entry (and `marketplaces:` if it was the only one). */
export function pinText(text: string, file: Dict, name: string, sha: string): string {
  const doc = YAML.parseDocument(text);
  const quoted = (s: string) => Object.assign(new Scalar(s), { type: Scalar.QUOTE_DOUBLE });
  doc.set("product", file.kernel);
  if (!doc.has("release")) doc.set("release", doc.createNode({ name, source: { source: "github", repo: DISTRO }, sha }, { flow: true }));
  doc.setIn(["release", "name"], quoted(name));
  doc.setIn(["release", "sha"], sha);
  return dropOfficial(doc);
}

function dropOfficial(doc: YAML.Document): string {
  const ms = doc.get("marketplaces") as YAML.YAMLSeq | undefined;
  if (YAML.isSeq(ms)) {
    ms.items = ms.items.filter((m) => !(YAML.isMap(m) && m.get("name") === OFFICIAL));
    if (!ms.items.length) doc.delete("marketplaces");
  }
  return doc.toString({ lineWidth: 0 });
}

/** The checkpoint `kernel` names (kernel/checkpoint.json; none before the file existed). Throws NeedsHop when the product this host runs
 * (its newest good generation; the pin's when there is no ledger) is older than it, Refused when the floor isn't in the kernel's history. */
function hopCheck(kernelRepo: string, kernel: string, generations: string | undefined, instance: Dict, what: string) {
  let floor: Floor | null;
  try { floor = parseFloor(execFileSync("git", ["--git-dir", kernelRepo, "show", `${kernel}:${FLOOR_FILE}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); }
  catch (e) { if ((e as { status?: number }).status === 128) return; throw new Refused(`${what}: ${(e as Error).message}`); }
  if (!floor) return;
  if (!isAncestor(kernelRepo, floor.kernel, kernel)) throw new Refused(`${what}'s checkpoint ${floor.release} isn't in its kernel's history`);
  // A fork's commit isn't in the official repository: its pin there stands for it.
  const ran = runningRelease(generations, null)?.product;
  const runs = ran && spawnSync("git", ["--git-dir", kernelRepo, "cat-file", "-e", `${ran}^{commit}`]).status === 0 ? ran : String(instance.product ?? "");
  if (!isAncestor(kernelRepo, floor.kernel, runs)) throw new NeedsHop(`${what} needs ${floor.release} installed first`);
}

/** The release `name` at distro commit `sha`, checked as an update of `instance`. Throws Refused when a check fails; any other error is
 * the network's, retried next time. `candidate` (graduation's test instance) waives only the graduated check. */
export async function verify(d: Pick<Deps, "base" | "fetch" | "download" | "generations">, text: string, name: string, sha: string, candidate = false): Promise<Candidate & { text: string }> {
  const instance = (YAML.parse(text) ?? {}) as Dict;
  const cur = followed(text);
  if (!cur) throw new Refused("this instance doesn't follow a release from the official distro repo");
  if (!NAME.test(name) || !SHA.test(sha)) throw new Refused(`${plain(name, 40)} isn't a release name with a commit`);
  if (compareRelease(name, cur.name) <= 0) throw new Refused(`${name} isn't newer than ${cur.name}: downgrades are refused`);
  const distro = onMain(d, at(d, DISTRO, sha), `${name}'s commit`);
  let file: Dict;
  try { file = JSON.parse(execFileSync("git", ["--git-dir", distro, "show", `${sha}:releases/${name}.json`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })) as Dict; } catch { throw new Refused(`${name} has no readable releases/${name}.json at ${sha.slice(0, 12)}`); }
  // The fixed sources: a release file can't point the kernel or the images elsewhere.
  if (file.release !== name) throw new Refused(`releases/${name}.json says it is ${plain(file.release, 40)}`);
  if ((file.kernel_repo ?? KERNEL) !== KERNEL) throw new Refused(`${name} names the kernel ${plain(file.kernel_repo, 100)}, not ${KERNEL}`);
  const images = isMap(file.images) ? Object.values(file.images) : [];
  if (images.some((i) => typeof i !== "string" || !i.startsWith("ghcr.io/aiden-hq/"))) throw new Refused(`${name} names an image outside ghcr.io/aiden-hq`);
  try { resolveRelease(file, (YAML.parse(pinText(text, file, name, sha)) ?? {}) as Dict); } catch (e) { throw new Refused((e as Error).message); }
  const kernel = String(file.kernel);
  const product = String(instance.product ?? "");
  const kernelRepo = onMain(d, at(d, KERNEL, kernel), `${name}'s kernel`);
  if (!isAncestor(kernelRepo, product, kernel)) throw new (isAncestor(kernelRepo, kernel, product) ? Behind : Refused)(`${name}'s kernel ${kernel.slice(0, 12)} doesn't descend from the running product ${product.slice(0, 12)}`);
  hopCheck(kernelRepo, kernel, d.generations, instance, name);
  // Graduated: published and not a pre-release (a missing release is the API's 404, a plain error: retried). After the git-only
  // checks, so walking down to a hop costs no API calls.
  const rel = await d.download(`https://api.github.com/repos/${DISTRO}/releases/tags/${name}`);
  if (!isMap(rel) || rel.tag_name !== name || rel.draft !== false) throw new Refused(`${name} isn't a published release`);
  if (rel.prerelease !== false && !candidate) throw new Refused(`${name} is a pre-release: it hasn't graduated yet`);
  const next = pinText(text, file, name, sha);
  // The release workflow's stamp: the published asset is this file with `tested` written, from a release.yml run on this commit.
  const asset = await d.download(`${GITHUB}/${DISTRO}/releases/download/${name}/${name}.json`);
  const bare = (f: unknown) => { const { tested: _t, todo: _d, ...rest } = isMap(f) ? f : {}; return rest; };
  if (!isDeepStrictEqual(bare(asset), bare(file))) throw new Refused(`${name}'s published release file isn't the one at its tag`);
  const tested = isMap(asset) && isMap(asset.tested) ? asset.tested : {};
  const run = /^https:\/\/github\.com\/Aiden-HQ\/aidenhq-distro\/actions\/runs\/(\d{1,20})$/.exec(String(tested.ci_run ?? ""));
  if (!run || !Array.isArray(tested.suites) || !tested.suites.length) throw new Refused(`${name} has no tested stamp from the release workflow`);
  const r = await d.download(`https://api.github.com/repos/${DISTRO}/actions/runs/${run[1]}`);
  // A run still going is checked again next time. It must be the tag's own run (a push or dispatch on the tag; a tag pushed with GITHUB_TOKEN starts no workflow), never a branch run.
  if (isMap(r) && r.status !== "completed") throw new Error(`${name}'s release run is still running`);
  const onTag = isMap(r) && (r.event === "push" || (r.event === "workflow_dispatch" && r.head_branch === name));
  if (!isMap(r) || r.path !== ".github/workflows/release.yml" || r.head_sha !== sha || !onTag || r.conclusion !== "success") throw new Refused(`${name}'s tested stamp doesn't name a successful release run on its commit`);
  const notes = (Array.isArray(file.notes) ? file.notes : typeof file.notes === "string" ? [file.notes] : []).slice(0, 20).map((n) => plain(n)).filter(Boolean);
  return { name, sha, kernel, notes, compare: `${GITHUB}/${KERNEL}/compare/${product.slice(0, 12)}...${kernel.slice(0, 12)}`, images: images.length, from: { name: cur.name, product }, text: next };
}

const isMain = (release: string) => SHA.test(release);
export const labelOf = (release: string) => (isMain(release) ? `main commit ${release.slice(0, 12)}` : release);
/** The task the kernel files for a prepared release (kernel.platform-engineer's, keyed by release and commit), quiet because no agent works on it. */
export const updateTask = (r: Ready) => ({ title: `Update AidenHQ to ${labelOf(r.release)}`, role: "kernel.platform-engineer", source: `release:${r.release}:${r.sha}`, quiet: true, description: `Installs AidenHQ ${labelOf(r.release)} (from ${r.from}), filed by the release updater as one apply. No agent works on this task; it closes when the apply ends.\n\nWhat changed: ${r.compare}` });

type MainMove = { sha: string; from: string; compare: string; text: string; reapply?: true };
/** A commit on the kernel repository's main (`main`: its head now), checked as a move of `instance`: it is on main and after the running
 * product, its `ci-required` check passed on exactly that commit, and the pinned instance resolves. Throws Refused; other errors are the network's. */
export async function verifyMain(d: Pick<Deps, "base" | "fetch" | "download" | "generations">, text: string, to: string): Promise<MainMove> {
  const cur = followed(text);
  if (!cur) throw new Refused("this instance doesn't follow a release from the official distro repo: it pins its product by hand (docs/operations/hand-pinned.md)");
  if (to !== "main" && !SHA.test(to)) throw new Refused(`${plain(to, 60)} isn't main or a 40-character commit`);
  let sha = to;
  if (to === "main") {
    const head = /^([0-9a-f]{40})\trefs\/heads\/main$/m.exec(git(tmpdir(), ["ls-remote", "--", url(d, KERNEL), "refs/heads/main"]));
    if (!head) throw new Error(`${KERNEL} has no main`);
    sha = head[1]!;
  }
  const instance = (YAML.parse(text) as Dict) ?? {};
  const product = String(instance.product ?? ""), runs = effectiveProduct(instance) ?? product;
  const kernelRepo = onMain(d, at(d, KERNEL, sha), "commit");
  // The pin already on main is a move only when this host is not running it (re-applying it is how a host gets back onto the pin).
  // With `product_fork:` the host runs the fork, so its generation is the fork's sha.
  const reapply = sha === product;
  if (reapply) {
    if (runningRelease(d.generations, { name: cur.name, product }, runs)?.product === runs) throw new Refused(`this server already runs ${sha.slice(0, 12)}`);
  } else if (!isAncestor(kernelRepo, product, sha)) throw new Refused(`${sha.slice(0, 12)} doesn't descend from the running product ${product.slice(0, 12)}: downgrades are refused`);
  try { hopCheck(kernelRepo, sha, d.generations, instance, sha.slice(0, 12)); } catch (e) { throw e instanceof NeedsHop ? new Refused(`${e.message}: update to it first`) : e; }
  const ci = ciRefusal(await d.download(ciRunsUrl(sha)), sha);
  if (ci) throw new Refused(ci);
  const doc = YAML.parseDocument(text);
  doc.set("product", sha);
  const next = doc.toString({ lineWidth: 0 });
  const distro = repoAt(at(d, DISTRO, cur.sha), d.fetch);
  try {
    const file = JSON.parse(execFileSync("git", ["--git-dir", distro, "show", `${cur.sha}:releases/${cur.name}.json`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    resolveRelease(file, (YAML.parse(next) ?? {}) as Dict, (k, p) => { if (!isAncestor(kernelRepo, k, p)) throw new Error("it doesn't descend from the release's kernel"); });
  } catch (e) { throw new Refused((e as Error).message); }
  return { sha, from: cur.name, compare: `${GITHUB}/${KERNEL}/compare/${product.slice(0, 12)}...${sha.slice(0, 12)}`, text: next, ...(reapply ? { reapply: true as const } : {}) };
}


export const readState = (dir: string): State => { try { return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as State; } catch { return {}; } };
const putFile = (f: string, v: unknown) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(`${f}.tmp`, `${JSON.stringify(v, null, 2)}\n`); renameSync(`${f}.tmp`, f); };
const boardCopy = (s: State) => ({ current: s.current ?? null, running: s.running ?? null, differs: s.differs ?? false, auto: s.auto ?? null, timezone: s.timezone ?? null, timeFormat: s.timeFormat ?? null, checkedAt: s.checkedAt ?? null, available: s.available ? { name: s.available.name, notes: s.available.notes, compare: s.available.compare } : null, error: s.error ?? null, last: s.last ?? null });
export function writeState(d: Pick<Deps, "dir" | "board">, s: State) {
  putFile(join(d.dir, "state.json"), s);
  if (d.board) putFile(d.board, boardCopy(s));
}
/** `fn` holding the state's lock (`state.lock`, made exclusively, holding the holder's pid): every read-modify-write of state.json runs under
 * it so concurrent checks never drop each other's changes. A dead holder's lock is taken over; a live one is waited for (up to `wait`). */
export async function locked<T>(dir: string, fn: () => Promise<T>, wait = 30 * 60_000): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "state.lock");
  for (const until = Date.now() + wait; ;) {
    try { const fd = openSync(f, "wx"); writeSync(fd, `${process.pid}\n`); closeSync(fd); break; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    let pid = 0, at = Date.now();
    try { pid = Number(readFileSync(f, "utf8").trim()) || 0; at = statSync(f).mtimeMs; } catch { continue; } // released meanwhile
    // No pid yet: a holder between making the file and writing it, unless that was long ago (it died there).
    let alive = pid > 0 || Date.now() - at < 10_000;
    try { if (pid > 0) process.kill(pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === "EPERM"; }
    if (!alive) { rmSync(f, { force: true }); continue; }
    if (Date.now() > until) throw new Error(`the updater's state is locked by process ${pid}`);
    await new Promise((ok) => setTimeout(ok, 250));
  }
  try { return await fn(); } finally { rmSync(f, { force: true }); }
}

const event = (s: State, id: string, text: string) => { s.events = [...(s.events ?? []).filter((e) => e.id !== id), { id, text }].slice(-20); };

function instanceText(inst: string) {
  gitOwn(inst, ["fetch", "-q", "origin", "main"]);
  return git(inst, ["show", "origin/main:instance.yaml"]);
}

export type Asked = { release: string; by: string } | null;

/** The check: the newest release newer than the one followed that passes every check (a refused one is said once and the next older is tried;
 * a network error stops the check). Prepares it when it goes now: Update now, or auto-updates on, night, and it never failed here. Nothing is prepared while another is ready or filed. */
export function check(d: Deps, asked: Asked = null, candidate = ""): Promise<State> {
  return locked(d.dir, () => checkLocked(d, asked, candidate));
}
async function checkLocked(d: Deps, asked: Asked, hostCandidate: string): Promise<State> {
  const now = (d.now ?? (() => new Date()))();
  const s = readState(d.dir);
  // A candidate the host's check prepared whose land lost to another change on main is prepared again on the new main: its mark
  // rides in the state's ask (follow), at the same distro commit, never from the kernel's environment.
  const again = asked && s.asking?.release === asked.release && s.asking.candidate ? s.asking.candidate : "";
  const candidate = hostCandidate || (again ? asked!.release : "");
  const text = instanceText(d.inst);
  const instance = (YAML.parse(text) ?? {}) as Dict;
  const cur = followed(text);
  s.checkedAt = now.toISOString();
  const pinProduct = String(instance.product ?? ""), runProduct = effectiveProduct(instance) ?? pinProduct;
  s.current = cur ? { name: cur.name, product: pinProduct, ...(runProduct !== pinProduct ? { kernel: runProduct } : {}) } : null;
  place(s, s.current ? runningRelease(d.generations, s.current, runProduct) : null);
  s.auto = autoOn(instance);
  s.timezone = String((isMap(instance.settings) && instance.settings.timezone) || "UTC");
  s.timeFormat = String((isMap(instance.settings) && instance.settings.time_format) || "12h");
  delete s.error;
  delete s.checkFailed;
  s.available = null;
  if (cur) {
    // The bridge: a core release that imports what this host runs comes before any legacy release.
    const cutCandidate = process.env[CUTOVER_CANDIDATE_ENV] ?? "";
    const marked = s.cutover?.candidate ? s.cutover.release : "";
    let target: CutoverTarget | null = null;
    const product = appliedProduct(dirname(d.dir));
    try { if (product) target = cutoverTarget(d, product, cutCandidate || marked); } catch (e) {
      s.checkFailed = true;
      s.error = plain(message(e));
      writeState(d, s);
      return s;
    }
    if (target) return cutoverPass(d, s, target, asked, now, !!cutCandidate && cutCandidate === target.release, pinProduct, cur);
    delete s.cutover;
  }
  let next = "";
  // Releases skipped because this host must reach their checkpoint first: an Update now for one of them takes the hop.
  const hops = new Set<string>();
  if (cur) {
    try {
      // Graduated releases only, never said to the owner (a pre-release is still being tested). The candidate run adds that one tag.
      const newer = newerTags(d, cur.name);
      const stable = newer.length ? await stableReleases(d) : null;
      const tags = newer.filter((t) => (t.name === candidate && (!again || t.sha === again)) || (!!stable?.has(t.name) && (!candidate || compareRelease(t.name, candidate) < 0)));
      if (candidate && !newer.some((t) => t.name === candidate)) s.error = `${plain(candidate, 40)} isn't a release tag newer than ${cur.name}`;
      for (const tag of tags) {
        try {
          const { text: pinned, ...c } = await verify(d, text, tag.name, tag.sha, tag.name === candidate);
          if (!(s.events ?? []).some((e) => e.id === `available:${c.name}`)) event(s, `available:${c.name}`, s.auto
            ? `AidenHQ ${c.name} is available. It installs tonight between ${hourWords(NIGHT.from, s.timeFormat)} and ${hourWords(NIGHT.to, s.timeFormat)} (${s.timezone}). To install it now or see what changed, open Settings > Instance.`
            : `AidenHQ ${c.name} is available. Auto-updates are off: to install it, open Settings > Instance and press Update now, where what changed is listed.`);
          s.available = c;
          next = pinned;
          break;
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          if (e instanceof NeedsHop) hops.add(tag.name);
          if (e instanceof Behind) continue; // older than what runs here (the owner moved to a later main commit), or a hop first: nothing to say
          if (s.pullRetry?.release === tag.name) delete s.pullRetry;
          s.error = `${tag.name} was refused: ${plain(e.message)}`;
          event(s, `refused:${tag.name}`, `AidenHQ ${tag.name} was published but failed this server's checks (${plain(e.message, 200)}), so it won't be installed. Nothing changed here.`);
        }
      }
    } catch (e) {
      // A refused release is an answer, not a failed pass; anything else is operational and the child reports it so a stalled train pages the owner.
      if (!(e instanceof Refused)) s.checkFailed = true;
      s.error = plain((e as Error).message);
    }
  }
  // The record belongs to the release on offer: another release, a pin that moved past it, or one that now runs settles it.
  if (s.pullRetry && (!cur || (s.available && s.available.name !== s.pullRetry.release) || (cur && compareRelease(cur.name, s.pullRetry.release) > 0) || (cur && !s.differs && cur.name === s.pullRetry.release))) delete s.pullRetry;
  const a = s.available;
  const busy = s.ready ?? s.flight;
  if (asked && isMain(asked.release)) {
    const why = (m: string) => event(s, `now:${now.toISOString()}`, `Update to ${labelOf(asked.release)} didn't start: ${m}. Nothing changed.`);
    if (!cur) why("this instance doesn't follow a release");
    else if (busy) why(`${labelOf(busy.release)} is already being installed`);
    else {
      try {
        s.ready = prepareMain(d, await verifyMain(d, text, asked.release), text, String(asked.by).slice(0, 100));
        // The ask itself succeeded: a release-discovery failure in the same pass must not make the parent retry it.
        delete s.checkFailed;
        delete s.error;
      } catch (e) {
        // A host refusal is an answer too, not a failed pass.
        s.error = plain((e as Error).message);
        // A refusal is final, so the owner hears it now; an operational failure is retried by the parent, which reports it when retries run out.
        if (e instanceof Refused) { delete s.checkFailed; why(plain((e as Error).message, 200)); } else s.checkFailed = true;
      }
    }
    writeState(d, s);
    return s;
  }
  // A failed hop blocks every newer release, so the night retries it once per newest release that needs it: the hop itself when it
  // never landed, else a re-apply of its landed pin (a new instance commit, which also lifts the failed pair's hold). Only after
  // a failure on record, never after the owner's rollback.
  const night = !!s.auto && atNight(now, s.timezone), newestHop = [...hops][0];
  const failedA = !!a && (s.failed ?? []).includes(a.name);
  const pull = a && s.pullRetry?.release === a.name ? s.pullRetry : undefined;
  const pullDue = !asked && !!pull && pull.attempts < NIGHT_RETRIES && now.getTime() >= Date.parse(pull.after);
  // The failed apply lands its pin before it runs, so the release it tried is usually what the instance follows now: the night
  // gets it back by re-applying that pin, as the page's Install again does.
  const landedPull = !a && !!cur && !!s.differs && s.pullRetry?.release === cur.name ? s.pullRetry : undefined;
  const landedPullDue = !asked && !!landedPull && landedPull.attempts < NIGHT_RETRIES && now.getTime() >= Date.parse(landedPull.after);
  const landedFailed = !a && !!cur && !!s.differs && (s.failed ?? []).includes(cur.name);
  const retryKey = !newestHop ? "" : failedA ? `${a!.name}>${newestHop}` : landedFailed ? `${cur!.name}>${newestHop}` : "";
  const retry = night && !asked && !busy && !!retryKey && s.hopRetry !== retryKey;
  const by = !a || busy ? null : asked && (asked.release === a.name || hops.has(asked.release)) ? String(asked.by).slice(0, 100)
    : night && (!failedA || retry || pullDue) ? "auto-update" : null;
  if (retry && landedFailed) {
    try { s.ready = prepareMain(d, await verifyMain(d, text, pinProduct), text, "auto-update"); s.hopRetry = retryKey; } catch (e) {
      if (!(e instanceof Refused)) s.checkFailed = true;
      s.error = plain((e as Error).message);
    }
  }
  if (night && !asked && !busy && landedPullDue && !(retry && landedFailed)) {
    try { s.ready = prepareMain(d, await verifyMain(d, text, pinProduct), text, "auto-update"); } catch (e) {
      if (!(e instanceof Refused)) s.checkFailed = true;
      s.error = plain(message(e));
      if (e instanceof Refused) delete s.pullRetry;
    }
  }
  if (asked && !by) {
    const why = busy ? `${labelOf(busy.release)} is already being installed` : s.error ?? `${plain(asked.release, 40)} isn't the release available any more`;
    s.error ??= why;
    event(s, `now:${now.toISOString()}`, `Update now didn't start: ${why}. Nothing changed.`);
  }
  if (a && by) {
    try {
      s.ready = { ...prepare(d, a, text, next, by), ...(a.name === candidate ? { candidate: a.sha } : {}) };
      if (retry && failedA) s.hopRetry = retryKey;
    } catch (e) {
      if (!(e instanceof Refused)) s.checkFailed = true;
      s.error = plain((e as Error).message);
      if (e instanceof Refused) {
        if (s.pullRetry?.release === a.name) delete s.pullRetry;
        event(s, `refused:${a.name}`, `AidenHQ ${a.name} failed this server's checks when it was prepared (${plain(e.message, 200)}), so it won't be installed. Nothing changed here.`);
      }
      else if (asked) event(s, `now:${now.toISOString()}`, `Update now didn't start: ${plain((e as Error).message, 200)}. Nothing changed; try again in a while.`);
    }
  }
  writeState(d, s);
  return s;
}

/** The check's pass while a core release imports this host: it is the release on offer, and it goes now on Update now, the
 * rehearsal's candidate, or at night with auto-updates on unless it already stopped here. Going is writing the cutover request
 * that root's aidenhq-cutover.path runs; what root's run ended in is told once, and a stop holds the night off it. */
function cutoverPass(d: Deps, s: State, t: CutoverTarget, asked: Asked, now: Date, candidate: boolean, product: string, cur: { name: string }): State {
  const req = d.cutoverRequest ?? join(homedir(), ".config/aidenhq-cutover.request");
  const res = readCutoverResult(d.cutoverResult ?? "/var/lib/aidenhq-cutover/result.json");
  const hook = (d.cutoverHook ?? cutoverHookInstalled)();
  const c = s.cutover?.release === t.release ? s.cutover : { release: t.release };
  if (candidate) c.candidate = true;
  // The owner ran the root step: its instruction is done.
  if (hook) s.events = (s.events ?? []).filter((e) => !e.id.startsWith("cutover-hook:"));
  // Root's run since this request: a stop is told once (legacy runs again) and the night won't ask again; Update now does.
  if (res && res.release === t.release && c.requested && Date.parse(res.at) >= Date.parse(c.requested)) {
    if (res.phase === "not_started" && c.asked) {
      // The owner's Update now: nothing changed, and nothing asks again by itself, so the owner hears it now.
      event(s, `cutover-stopped:${res.at}`, `The move to the new core (${t.release}) didn't start (${res.why || "no reason given"}). Nothing changed; press Update now in Settings > Instance to try again.`);
    } else if (res.phase === "not_started" && (c.notStarted ?? 0) + 1 < NOT_STARTED_TRIES) {
      // Refused before it began at night (GitHub's rate limit, the network): nothing changed here, so the next pass asks again.
      c.notStarted = (c.notStarted ?? 0) + 1;
    } else if (res.phase !== "good") {
      delete c.notStarted;
      // Only a stop before the commit point (rolled back, or refused before anything changed) leaves legacy as it was.
      const back = res.phase === "rolled_back" || res.phase === "failed" || res.phase === "not_started";
      event(s, `cutover-stopped:${res.at}`, back
        ? `The move to the new core (${t.release}) stopped, and this server runs as before (${res.phase}${res.why ? `: ${res.why}` : ""}). The night won't try it again; Update now in Settings > Instance does.`
        : res.phase === "failed_forward"
          ? `The move to the new core (${t.release}) passed its commit point but the new core did not become ready${res.why ? ` (${res.why})` : ""}. It stays on the new core: fix the cause, then run \`sudo /usr/local/lib/aidenhq/aidenhq-updater cutover --legacy-root ${plain(d.product, 200)} --release ${t.release}\` on the server.`
          : res.phase === "interrupted"
            ? `The move to the new core (${t.release}) stopped part-way${res.why ? ` (${res.why})` : ""}. Run \`sudo /usr/local/lib/aidenhq/aidenhq-updater cutover --legacy-root ${plain(d.product, 200)} --release ${t.release}\` on the server to resume it (it also resumes at the next boot), or add --rollback to go back.`
            : `The move to the new core (${t.release}) stopped and legacy could not be restarted${res.why ? ` (${res.why})` : ""}. Run \`sudo /usr/local/lib/aidenhq/aidenhq-updater cutover --legacy-root ${plain(d.product, 200)} --release ${t.release} --rollback\` on the server to finish the rollback.`);
      s.failed = [...new Set([...(s.failed ?? []), t.release])];
      s.last = { release: t.release, outcome: "failed", why: res.why || res.phase, at: res.at, by: "cutover" };
    }
    delete c.requested;
    delete c.asked;
  }
  s.cutover = c;
  s.available = { name: t.release, sha: "", kernel: t.kernel, notes: [`Moves this server onto the new core. Writers pause while your data is copied; if a step fails before the new core opens, the server goes back to ${cur.name}, and you're told either way.`, ...t.notes], compare: `${GITHUB}/${DISTRO}/releases/tag/${t.release}`, images: 0, from: { name: cur.name, product } };
  if (!(s.events ?? []).some((e) => e.id === `available:${t.release}`)) event(s, `available:${t.release}`, s.auto
    ? `AidenHQ ${t.release} is available: it moves this server onto the new core tonight between ${hourWords(NIGHT.from, s.timeFormat)} and ${hourWords(NIGHT.to, s.timeFormat)} (${s.timezone}). Writers pause while your data is copied; if a step fails before the new core opens, the server goes back to how it is, and you're told either way. To move now, open Settings > Instance.`
    : `AidenHQ ${t.release} is available: it moves this server onto the new core. Auto-updates are off: to move, open Settings > Instance and press Update now.`);
  const running = !!c.requested && now.getTime() - Date.parse(c.requested) < CUTOVER_RUNS_MS;
  const askedFor = !!asked && asked.release === t.release;
  if (asked && !askedFor) event(s, `now:${now.toISOString()}`, `Update now didn't start: ${t.release}, the move to the new core, is the release available here. Nothing changed.`);
  // A legacy apply prepared or in flight lands first: the target is found again against the product it leaves.
  const busy = !!(s.ready ?? s.flight);
  const go = !running && !busy && (askedFor || candidate || (!!s.auto && atNight(now, s.timezone) && !(s.failed ?? []).includes(t.release)));
  if ((askedFor || candidate) && busy) event(s, `now:${now.toISOString()}`, `The move to the new core (${t.release}) waits for ${labelOf((s.ready ?? s.flight)!.release)}, which is being installed; press Update now again once it is done.`);
  if (go && !hook) {
    event(s, `cutover-hook:${t.release}`, `AidenHQ ${t.release} moves this server onto the new core, which needs a root step this server was never set up for. Run once on the server: sudo AIDENHQ_USER=${plain(userInfo().username, 40)} bash ${plain(d.product, 200)}/ops/vm/setup.sh, then press Update now in Settings > Instance again (with auto-updates on, the night does it).`);
  } else if (go) {
    try {
      mkdirSync(dirname(req), { recursive: true });
      // Its text changes with each request, which is what root's PathChanged= watch fires on.
      writeFileSync(`${req}.tmp`, `${t.release} ${now.toISOString()}\n`);
      renameSync(`${req}.tmp`, req);
      c.requested = now.toISOString();
      if (askedFor) c.asked = true;
      if (askedFor) event(s, `now:${now.toISOString()}`, `Moving this server onto the new core (${t.release}) now. Writers pause while your data is copied; you'll get a message when it is done, or if it stops (before the new core opens, the server goes back to how it was).`);
    } catch (e) {
      s.checkFailed = true;
      s.error = `the cutover request couldn't be written: ${plain(message(e))}`;
    }
  } else if (askedFor && running) event(s, `now:${now.toISOString()}`, `The move to the new core (${t.release}) is already running.`);
  writeState(d, s);
  return s;
}

/** The verified kernel commit on the product checkout's origin main, where the planner reads the move (a local mirror gets it pushed). */
function landKernel(d: Pick<Deps, "base" | "fetch" | "product">, kernel: string) {
  const origin = git(d.product, ["remote", "get-url", "origin"]).trim();
  if (origin.replace(/\.git$/, "") === url(d, KERNEL).replace(/\.git$/, "")) return;
  if (!origin.startsWith("/")) throw new Refused(`the product checkout's origin is ${plain(origin, 200)}, not ${KERNEL} or a local mirror`);
  // A fast-forward only (no force): the mirror's main never moves back or sideways.
  git(d.product, ["--git-dir", repoAt(at(d, KERNEL, kernel), d.fetch), "push", "-q", "--", origin, `${kernel}:refs/heads/main`]);
}

function commitOn(inst: string, branch: string, message: string, change: (clone: string) => void, allowEmpty = false): string {
  const origin = git(inst, ["remote", "get-url", "origin"]).trim();
  const tmp = mkdtempSync(join(tmpdir(), "aidenhq-update-")), cred = ownCredentials(inst);
  try {
    gitOwn(tmp, ["clone", "-q", "--", origin, "c"], cred);
    const c = join(tmp, "c");
    change(c);
    git(c, ["-c", "user.name=AidenHQ updates", "-c", "user.email=updates@aidenhq.invalid", "commit", "-q", ...(allowEmpty ? ["--allow-empty"] : []), "-m", message, "--", "instance.yaml"]);
    // main is only ever fast-forwarded. A release branch is this updater's own, so a new preparation replaces it: deleted, then pushed
    // anew, because the installer's instance remote refuses every non-fast-forward push (receive.denyNonFastForwards), --force included.
    if (branch !== "main" && gitOwn(c, ["ls-remote", "origin", `refs/heads/${branch}`], cred).trim()) gitOwn(c, ["push", "-q", "origin", "--delete", `refs/heads/${branch}`], cred);
    gitOwn(c, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`], cred);
    return git(c, ["rev-parse", "HEAD"]).trim();
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function prepare(d: Deps, c: Candidate, text: string, next: string, by: string): Ready {
  landKernel(d, c.kernel);
  const branch = `release/${c.name}`;
  const sha = commitOn(d.inst, branch, `update: AidenHQ ${c.name}\n\nFrom ${c.from.name}: product ${c.kernel}, release ${c.name}.\nBy ${by}. What changed: ${c.compare}`, (clone) => {
    if (readFileSync(join(clone, "instance.yaml"), "utf8") !== text) throw new Error("instance.yaml moved while the release was checked; it waits for the next check");
    writeFileSync(join(clone, "instance.yaml"), next);
  });
  return { release: c.name, kernel: c.kernel, from: c.from.name, branch, sha, by, notes: c.notes, compare: c.compare };
}

function prepareMain(d: Deps, m: MainMove, text: string, by: string): Ready {
  landKernel(d, m.sha);
  const branch = `update/main-${m.sha.slice(0, 12)}`;
  const message = m.reapply
    ? `reapply: AidenHQ ${m.sha.slice(0, 12)}\n\nThe pin is already on main; this host was not running it.\nBy ${by}.`
    : `update: AidenHQ main ${m.sha.slice(0, 12)}\n\nFrom ${m.from}: product ${m.sha}; release ${m.from} kept (the next release after it rejoins).\nBy ${by}. What changed: ${m.compare}`;
  const sha = commitOn(d.inst, branch, message, (clone) => {
    if (readFileSync(join(clone, "instance.yaml"), "utf8") !== text) throw new Error("instance.yaml moved while the commit was checked; ask again");
    writeFileSync(join(clone, "instance.yaml"), m.text);
  }, m.reapply === true);
  return { release: m.sha, kernel: m.sha, from: m.from, branch, sha, by, notes: [], compare: m.compare, ...(m.reapply ? { reapply: true as const } : {}) };
}

/** The installer run again (ops/setup.sh): the pin moves to the release the installer verified, when newer than the one followed; the same is
 * nothing to do, an older refused. Only the release file is read here; setup's own apply follows. */
function pinTo(d: Pick<Deps, "base" | "fetch" | "inst" | "product" | "generations" | "dir">, name: string, sha: string, product: string): string {
  const text = instanceText(d.inst);
  const instance = (YAML.parse(text) ?? {}) as Dict;
  const cur = followed(text);
  if (!cur) return "this instance pins its product by hand: left as it is";
  // Written only over the instance.yaml it was computed from: a push to main in between is never reverted.
  const over = (clone: string, t: string) => {
    if (readFileSync(join(clone, "instance.yaml"), "utf8") !== text) throw new Error("instance.yaml moved on main while the installer read it; run it again");
    writeFileSync(join(clone, "instance.yaml"), t);
  };
  if (compareRelease(name, cur.name) < 0) throw new Refused(`this server runs ${cur.name}, newer than ${name}: downgrades are refused`);
  if (compareRelease(name, cur.name) === 0) {
    // Drops the obsolete `aidenhq` marketplace entry, alone in its commit.
    if (!(Array.isArray(instance.marketplaces) ? instance.marketplaces : []).some((m) => isMap(m) && m.name === OFFICIAL)) return `already on ${name}`;
    const dropped = dropOfficial(YAML.parseDocument(text));
    commitOn(d.inst, "main", `update: AidenHQ ${name}: the official modules are the product's own (the installer)`, (clone) => over(clone, dropped));
    return `already on ${name}; instance.yaml now pins it without the obsolete ${OFFICIAL} marketplace entry`;
  }
  const distro = repoAt(at(d, DISTRO, sha), d.fetch);
  const file = JSON.parse(execFileSync("git", ["--git-dir", distro, "show", `${sha}:releases/${name}.json`], { encoding: "utf8" })) as Dict;
  if (file.kernel !== product) throw new Refused(`${name}'s kernel is ${String(file.kernel).slice(0, 12)}, but this checkout is at ${product.slice(0, 12)}`);
  // Before main moves (compile refuses it anyway, but a failed revert would leave the pin there).
  const floor = parseFloor(readFileSync(join(d.product, FLOOR_FILE), "utf8"));
  if (floor) for (const ran of [d.generations ? goodProduct(dirname(d.generations)) : null, appliedProduct(dirname(d.dir))]) {
    const hop = floorRefusal(floor, ["-C", d.product], ran);
    if (hop) throw new Refused(hop);
  }
  const next = pinText(text, file, name, sha);
  resolveRelease(file, (YAML.parse(next) ?? {}) as Dict);
  commitOn(d.inst, "main", `update: AidenHQ ${name} (the installer, from ${cur.name})`, (clone) => over(clone, next));
  return `instance.yaml now pins ${name} (from ${cur.name})`;
}


const MOVING = ["review", "owner", "approved", "claimed"];
const HOUR = 3_600_000;
/** Checks an Update now gets, the waits between them growing from ASK_WAIT. */
const ALERT_AFTER = 3, ASK_TRIES = 3, ASK_WAIT = 2 * 60_000;
/** A filing that failed on the way (the control plane restarting) is tried again by the poll after FILE_WAIT, doubling each time;
 * the owner hears of it only once FILE_TELL tries in a row failed. */
const FILE_WAIT = 5_000, FILE_TELL = 4;
const MOVED_TRIES = 3;
/** A release that failed only at the image pull is refiled at night after this delay (past the same night's close), up to NIGHT_RETRIES more nights. */
const PULL_RETRY_WAIT = 18 * HOUR, NIGHT_RETRIES = 3;

/** Whether filing refused outright (planner rules, the grant), so a retry refuses it again. Anything else is the way failing: the
 * planner's own 503 verification, the control plane restarting. The kernel closes the release task only for a refusal, and the
 * updater keeps `ready` for everything else, so its retry files the apply against the task still open. */
export function filingRefused(e: unknown): boolean {
  if (typeof e !== "object" || !e || !("status" in e)) return false;
  const status: unknown = e.status;
  return status === 403 || status === 404 || status === 422;
}

/** The kernel's half: runs the check, files the prepared release as a kernel.apply, follows that record to its end and tells the owner each event once. */
export function createUpdates({ db, dir, board, generations, inst, ownerLine, alert = () => {}, check, main, file, record, close, log = () => {}, now = Date.now }: {
  db: DatabaseSync; dir: string; board?: string; generations?: string;
  inst?: string;
  /** A release notice for the owner, as a digest item (kind `owner`): release available/updated is routine, not a page. */
  ownerLine: (text: string, kind: "owner") => void;
  /** Pages the owner when the check has failed ALERT_AFTER passes in a row (said once; a passing check clears it). */
  alert?: (text: string) => void;
  /** Runs `node kernel/src/updates.ts check [release by]` (a child process: its git and network work stays off the kernel's loop). */
  check: (asked: Asked) => Promise<void>;
  /** Runs `node kernel/src/updates.ts main <to>` (verifyMain, a child): the commit, or Refused with the reason. */
  main: (to: string) => Promise<{ sha: string; compare: string }>;
  file: (r: Ready) => Promise<{ record: string; task: string }>;
  record: (id: string) => { state: string; outcome?: { text?: string } | null } | undefined;
  close: (task: string, body: string, status: "done" | "cancelled") => Promise<unknown>;
  log?: (msg: string, f?: Record<string, unknown>) => void; now?: () => number;
}) {
  db.exec("CREATE TABLE IF NOT EXISTS update_notices (id TEXT PRIMARY KEY, at TEXT NOT NULL)");
  const d = { dir, board, generations };
  let running: Promise<void> | null = null, checked = 0, asked: Asked = null, failing = 0, seen = "", again = false, fileFails = 0, fileRetry = 0;

  async function follow(s: State) {
    const f = s.flight!;
    const r = record(f.record);
    if (r && MOVING.includes(r.state)) return;
    const at = new Date(now()).toISOString();
    // Another change reached main first: nothing was tried, so it is prepared again on the new main.
    const moved = r?.state === "failed" && /moved on since this commit's base/.test(String(r.outcome?.text ?? ""));
    const times = s.moved?.release === f.release ? s.moved.n : 0;
    if (r?.state === "done") {
      s.last = { release: f.release, outcome: "installed", at, by: f.by };
      // A main commit keeps the release it follows: the next one after that commit rejoins.
      // The pin the apply landed keeps its own fork when it names one: that, not the pin, is what the ledger about to record runs.
      const eff = effectiveNow(inst), kernel = eff && eff !== f.kernel ? eff : undefined;
      s.current = { name: isMain(f.release) ? f.from : f.release, product: f.kernel, ...(kernel ? { kernel } : {}) };
      place(s, runningRelease(generations, s.current, kernel) ?? { name: s.current.name, product: kernel ?? f.kernel, generation: null, at });
      if (!isMain(f.release)) s.available = null;
      // A re-apply that installed also settles the release whose landed pin it re-applied.
      s.failed = (s.failed ?? []).filter((n) => n !== f.release && !(f.reapply && n === f.from));
      if (s.pullRetry && (s.pullRetry.release === f.release || (s.current.name && compareRelease(s.current.name, s.pullRetry.release) >= 0))) delete s.pullRetry;
      delete s.moved;
      event(s, `installed:${f.release}`, `AidenHQ is updated to ${labelOf(f.release)} (from ${f.from}).${f.notes.length ? ` What changed: ${f.notes.slice(0, 5).join("; ")}.` : ""} Every change: ${f.compare}`);
    } else if (moved && (f.by === "auto-update" || times < MOVED_TRIES)) {
      if (f.by === "auto-update") checked = 0;
      else {
        s.moved = { release: f.release, n: times + 1 };
        s.asking = { release: f.release, by: f.by, tries: 0, after: 0, ...(f.candidate ? { candidate: f.candidate } : {}) };
      }
      log("release to prepare again: the instance's main moved", { release: f.release });
    } else {
      const why = !r ? "its record is gone" : r.state === "failed" ? plain(String(r.outcome?.text ?? "").split("\n")[0], 400) || "the apply failed" : `the card was ${r.state}`;
      s.last = { release: f.release, outcome: "failed", why, at, by: f.by };
      s.failed = [...new Set([...(s.failed ?? []), f.release])];
      // Only a release that failed before anything was switched is safe to retry by itself. The record counts the night's own
      // retries: the first failure records 0, and each retry that fails again moves it on, capped at NIGHT_RETRIES.
      // A re-apply names the product commit that is already landed; the release it puts back is the one it came from.
      const waiting = f.reapply && !isMain(f.from) ? f.from : f.release;
      let ending = "The night won't file it again; Update now in Settings > Instance does.";
      const pullOnly = r?.state === "failed" && !isMain(waiting) && pullFailure(String(r.outcome?.text ?? ""));
      if (pullOnly) {
        const seen = s.pullRetry?.release === waiting ? s.pullRetry : undefined;
        const before = seen?.attempts ?? 0;
        // Only the night's own retry spends one of the cap's nights; the owner's Install again moves the backoff on but never does.
        const attempts = Math.min(before + (seen && f.by === "auto-update" ? 1 : 0), NIGHT_RETRIES);
        s.pullRetry = { release: waiting, attempts, after: new Date(Date.parse(at) + PULL_RETRY_WAIT).toISOString() };
        // The failed apply has already landed its pin, so Install again is what retries it; Update now only while the release is still on offer.
        if (attempts < NIGHT_RETRIES) ending = `The night tries it again after about 18 hours, up to ${NIGHT_RETRIES} nights; after that, press Install again in Settings > Instance.`;
        else if (before < NIGHT_RETRIES) alert(`AidenHQ ${labelOf(waiting)} is waiting: the image pull failed on ${NIGHT_RETRIES} nights in a row (${why}). The night won't try it again; press Install again in Settings > Instance.`);
      } else if (s.pullRetry?.release === waiting) delete s.pullRetry;
      // What the host stays on is what runs (the ledger's newest good generation), not the followed pin: a pin that never landed
      // must not be named as the release the host is held on, and a rollback since the last pass must be read, not the stale
      // value. `f.from` is the fallback only when the ledger has no row.
      const running = s.current ? place(s, runningRelease(generations, s.current, s.current.kernel)).running : s.running;
      const ran = running?.name ?? (running?.generation != null && running.product ? `generation ${running.generation} (product ${running.product.slice(0, 12)})` : null);
      event(s, `failed:${f.release}:${at}`, `AidenHQ ${labelOf(pullOnly ? waiting : f.release)} didn't install: ${why}. This server stays on ${ran ?? f.from}: a failed apply puts the host back on it and holds it there (if that revert fails too, a separate apply alert says so). ${ending}`);
    }
    delete s.flight;
    writeState(d, s);
    const done = s.last?.release === f.release && s.last.at === at;
    // Only an install closes the release task done; every other ending cancels it.
    const installed = done && s.last!.outcome === "installed";
    const body = !done ? `Not landed: the instance's main moved first; it is prepared again on the new main${f.by === "auto-update" ? " (tonight)" : ""}.` : installed ? `Installed: this server runs AidenHQ ${labelOf(f.release)}.` : `**Not installed:** ${s.last!.why}.`;
    const status = installed ? "done" as const : "cancelled" as const;
    await close(f.task, body, status).catch((e: Error) => log("update task not closed", { task: f.task, err: e.message }));
  }

  async function pass() {
    await locked(dir, async () => {
      const s = readState(dir);
      // Update now is kept in the state until a check has run it: a restart, or a check that fails, doesn't drop it.
      if (asked) { s.asking = { ...asked, tries: 0, after: 0 }; asked = null; writeState(d, s); }
      if (s.flight) await follow(s);
      // The ledger moves without a check (a rollback, a failed apply): what runs is re-read every pass, here under the lock, and saved only when it changed.
      if (s.current && generations) {
        const before = JSON.stringify([s.running, s.differs]);
        place(s, runningRelease(generations, s.current, s.current.kernel));
        if (JSON.stringify([s.running, s.differs]) !== before) writeState(d, s);
      }
    });
    const st = readState(dir), waiting = st.asking;
    const ask = waiting && now() >= waiting.after ? waiting : undefined;
    // A ready release waiting to be filed goes first: the hourly check can prepare nothing then and would only delay it.
    if (ask || (now() - checked >= HOUR && !(st.ready && !st.flight))) {
      checked = now();
      let failed: Error | undefined;
      await check(ask ? { release: ask.release, by: ask.by } : null).catch((e: Error) => { failed = e; log("update check failed", { err: e.message.slice(0, 300) }); });
      failing = failed ? failing + 1 : 0;
      if (failing === ALERT_AFTER) alert(`The release train can't check for updates (${failing} passes failed in a row, so no release or pin bump is being prepared). First line of the error: ${plain(failed!.message.split("\n")[0], 300)}`);
      if (ask) await locked(dir, async () => {
        const s = readState(dir);
        if (s.asking?.release !== ask.release || s.asking.by !== ask.by) return;
        if (failed && ask.tries + 1 < ASK_TRIES) s.asking = { ...ask, tries: ask.tries + 1, after: now() + ASK_WAIT * 2 ** ask.tries };
        else {
          if (failed) event(s, `now:${new Date(now()).toISOString()}`, `Update now didn't start: ${plain(failed.message, 200)}. Nothing changed; try again in a while.`);
          delete s.asking;
        }
        writeState(d, s);
      });
    }
    // The check (a child process) takes the lock itself; filing is the state's next read-modify-write.
    await locked(dir, async () => {
      const s = readState(dir);
      if (s.ready && !s.flight) {
        const r = s.ready;
        if (r.sha !== seen) fileFails = 0;
        seen = r.sha;
        try {
          s.flight = { ...r, ...(await file(r)) };
          delete s.ready;
          log("release filed", { release: r.release, record: s.flight.record });
        } catch (e) {
          // Refused (planner rules, the grant): dropped, never re-prepared; anything else is filed again soon (poll).
          const refused = filingRefused(e);
          if (!refused) fileRetry = now() + FILE_WAIT * 2 ** fileFails++;
          if (refused || fileFails === FILE_TELL) event(s, `notfiled:${r.release}`, `AidenHQ ${r.release} couldn't be filed${refused ? "" : " yet"}: ${plain((e as Error).message, 300)}. Nothing changed.`);
          if (refused) { delete s.ready; s.failed = [...new Set([...(s.failed ?? []), r.release])]; if (s.pullRetry && (s.pullRetry.release === r.release || (r.reapply && s.pullRetry.release === r.from))) delete s.pullRetry; }
          log("release not filed", { release: r.release, err: (e as Error).message.slice(0, 300) });
        }
        writeState(d, s);
      }
    });
    for (const e of readState(dir).events ?? []) {
      if (db.prepare("INSERT OR IGNORE INTO update_notices (id, at) VALUES (?, ?)").run(e.id, new Date(now()).toISOString()).changes === 1) ownerLine(e.text, "owner");
    }
  }

  return {
    /** One pass (every few minutes, and after Update now): follow, check when due, file, tell. A tick during a pass is that pass. */
    tick(): Promise<void> {
      return (running ??= (async () => { try { do { again = false; await pass(); } while (asked || again); } finally { running = null; } })());
    },
    /** A pass now when there is something to do: a release prepared outside this process (the host's own check) waits to be
     * filed (again, once its retry is due and no pass is running, when it failed to file), or the flight's record has ended (in this kernel or the one it replaced). */
    async poll(): Promise<void> {
      const s = readState(dir);
      const fresh = !!s.ready && !s.flight && (s.ready.sha !== seen || (fileFails > 0 && !running && now() >= fileRetry));
      const ended = !!s.flight && !MOVING.includes(record(s.flight.record)?.state ?? "");
      // A pass already running (an hourly check) may be past filing and following: it runs once more.
      if (fresh || ended) { again = true; await this.tick(); }
    },
    view: (): State => {
      const s = readState(dir);
      // The ledger is re-read on every view: a rollback or failed apply changes what runs. The followed pin stays the state's, never the
      // local checkout's, which a rollback leaves on the older generation.
      if (s.current) {
        if (!generations) return s;
        return place({ ...s }, runningRelease(generations, s.current, s.current.kernel));
      }
      if (!inst) return s;
      try {
        const text = readFileSync(join(inst, "instance.yaml"), "utf8");
        const instance = (YAML.parse(text) ?? {}) as Dict;
        const cur = followed(text);
        const product = String(instance.product ?? ""), runs = effectiveProduct(instance) ?? product;
        const current = cur ? { name: cur.name, product, ...(runs !== product ? { kernel: runs } : {}) } : null;
        return cur ? place({ ...s, current, auto: autoOn(instance) }, runningRelease(generations, current, runs)) : s;
      } catch { return s; }
    },
    requestNow(release: string, by: string): string {
      const s = readState(dir);
      if (!s.available || s.available.name !== release) throw new Error("that release isn't the one available any more; reload the page");
      // Already prepared (the host's own check): the ask is met, so the pass files it now instead of running a check first.
      if (s.ready?.release === release && !s.flight) again = true;
      else if (CORE_NAME.test(release)) {
        asked = { release, by };
        this.tick().catch((e: Error) => log("update pass failed", { err: e.message.slice(0, 300) }));
        return `Moving this server onto the new core (${release}) now: no approval card, this is the move itself. Writers pause while your data is copied (usually under half an hour); you'll get a message when it is done, or if it stops (before the new core opens, the server goes back to how it was).`;
      }
      else asked = { release, by };
      this.tick().catch((e: Error) => log("update pass failed", { err: e.message.slice(0, 300) }));
      return `Filing ${release} now. ${s.auto ? "The AI reviewer checks it" : "It installs on your approval (its card)"}; the board and this page restart while it installs, and you'll get a message when it is done.`;
    },
    async requestPin(by: string): Promise<string> {
      const s = this.view();
      if (!s.current) throw new Refused("this instance doesn't follow a release from the official distro repo: it pins its product by hand");
      const runs = effectiveRun(inst, s.current);
      const running = runningRelease(generations, s.current, runs) ?? s.running;
      if (running?.product === runs) throw new Refused(`this server already runs ${s.current.name}`);
      const busy = s.ready ?? s.flight;
      if (busy) throw new Refused(`${labelOf(busy.release)} is already being installed`);
      const m = await main(s.current.product);
      asked = { release: m.sha, by };
      this.tick().catch((e: Error) => log("update pass failed", { err: e.message.slice(0, 300) }));
      return `Verified ${m.sha.slice(0, 12)}: the pin on main, CI green. Filing it as an apply that reinstalls it; you'll get a message when this server runs ${labelOf(m.sha)} again.`;
    },
    async requestMain(to: string, by: string): Promise<string> {
      const s = readState(dir);
      const busy = s.ready ?? s.flight;
      if (busy) throw new Refused(`${labelOf(busy.release)} is already being installed`);
      const m = await main(to);
      asked = { release: m.sha, by };
      this.tick().catch((e: Error) => log("update pass failed", { err: e.message.slice(0, 300) }));
      return `Verified ${m.sha.slice(0, 12)}: on main, CI green, after what runs now. Filing it as an apply (tiered like any forward product move); you'll get a message when it installs. What changed: ${m.compare}`;
    },
  };
}
export type Updates = ReturnType<typeof createUpdates>;


async function download(u: string): Promise<unknown> {
  const r = await fetch(u, { headers: { accept: "application/json", "user-agent": "aidenhq-updater" }, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${u} answered ${r.status}`);
  return r.json();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const product = join(import.meta.dirname, "../..");
  const data = resolve(product, process.env.AIDENHQ_DATA_DIR ?? "data");
  const state = process.env.AIDENHQ_STATE_DIR ?? join(homedir(), ".local/state/aidenhq");
  const d: Deps = {
    base: GITHUB, download, fetch: { cacheDir: process.env.AIDENHQ_SOURCES_DIR ?? join(homedir(), ".cache/aidenhq/sources") },
    inst: process.env.AIDENHQ_INSTANCE_DIR ?? join(homedir(), "aidenhq-instance"), product,
    dir: join(data, "updates"), board: join(state, "board/updates.json"), generations: join(state, "generations.jsonl"),
  };
  const [cmd, a, b] = process.argv.slice(2);
  // The pass state is re-read after the catch so a throw before `check` writes still counts; `started` ensures only this pass's failure counts.
  const started = new Date().toISOString();
  let checkPass: State | undefined;
  try {
    if (cmd === "check") {
      // The candidate exception asks for its release by name, so a check can't take a pre-release it wasn't sent for.
      const candidate = process.env[CANDIDATE_ENV] ?? "";
      if (candidate && candidate !== a) throw new Error(`${CANDIDATE_ENV} names ${plain(candidate, 40)}: run check ${plain(candidate, 40)} <by>`);
      checkPass = await check(d, a && b ? { release: a, by: b } : null, candidate);
      const s = checkPass;
      console.log(s.ready ? `release ${s.ready.release} prepared at ${s.ready.sha} (${s.ready.branch})` : s.available ? `release ${s.available.name} available (running ${s.current?.name})` : s.error ? `update check: ${s.error}` : `release: ${s.current?.name ?? "none followed"}, nothing newer`);
    } else if (cmd === "verify" && a && b) {
      // The planner's check of a release move: a pre-release passes only as the candidate the host's check prepared (its mark in the state file, never the environment).
      process.stdout.write(JSON.stringify({ text: (await verify(d, readFileSync(0, "utf8"), a, b, candidateMarked(readState(d.dir), a, b))).text }));
    } else if (cmd === "main" && a) {
      const { sha, compare } = await verifyMain(d, instanceText(d.inst), a);
      process.stdout.write(JSON.stringify({ sha, compare }));
    } else if (cmd === "pin" && a && b) {
      console.log(pinTo(d, a, b, git(product, ["rev-parse", "HEAD"]).trim()));
    } else {
      console.error("usage: node kernel/src/updates.ts check [<release> <by>] | verify <release> <distro sha> < instance.yaml | pin <release> <distro sha> | main <main|sha>");
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(`update: ${e instanceof Refused ? "refused: " : ""}${(e as Error).message.split("\n")[0]}`);
    process.exitCode = e instanceof Refused ? 3 : 1;
    if (cmd === "check" && !checkPass) {
      const wrote = readState(d.dir);
      if (typeof wrote.checkedAt === "string" && wrote.checkedAt >= started) checkPass = wrote;
    }
  }
  // An operational failure the pass recorded is not a clean pass (the kernel counts only a clean exit); a refusal (3) is not a failure.
  if (process.exitCode !== 3 && checkPass?.checkFailed) {
    console.error(`update: check failed: ${checkPass.error ?? "an operational step failed"}`);
    process.exitCode = 1;
  }
}

/** The kernel's check: this file's CLI as a child process, so git and network work never block the kernel. Never a candidate from the environment (only one its own state marks). */
export function runCheck(product: string) {
  return (asked: Asked) => new Promise<void>((ok, no) => execFile(process.execPath, ["--disable-warning=ExperimentalWarning", join(product, "kernel/src/updates.ts"), "check", ...(asked ? [asked.release, asked.by] : [])], { cwd: product, env: { ...process.env, [CANDIDATE_ENV]: undefined, [CUTOVER_CANDIDATE_ENV]: undefined }, timeout: 15 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (e, _out, err) => (e && exitCode(e) !== 3 ? no(new Error(String(err || e.message).trim().slice(0, 500))) : ok())));
}

export function runMain(product: string) {
  return (to: string) => new Promise<{ sha: string; compare: string }>((ok, no) => execFile(process.execPath, ["--disable-warning=ExperimentalWarning", join(product, "kernel/src/updates.ts"), "main", to], { cwd: product, timeout: 90_000, maxBuffer: 1024 * 1024 }, (e, out, err) => {
    if (!e) { try { return ok(JSON.parse(String(out)) as { sha: string; compare: string }); } catch { return no(new Error("the check said nothing readable")); } }
    const why = String(err || e.message).trim().split("\n")[0]!.replace(/^update: (refused: )?/, "").slice(0, 400);
    no((e as { code?: unknown }).code === 3 ? new Refused(why) : new Error(why));
  }));
}

/** The planner's verification of a release move: the instance.yaml `verify` writes, or null when the release refuses (exit 3: retrying would refuse again).
 * A temporary failure rejects instead, so the planner answers 503 and the release is filed again next pass. */
export function runVerify(product: string) {
  return (baseText: string, name: string, sha: string) => new Promise<string | null>((ok, no) => {
    const c = execFile(process.execPath, ["--disable-warning=ExperimentalWarning", join(product, "kernel/src/updates.ts"), "verify", name, sha], { cwd: product, timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (e, out, err) => {
      if (e) {
        if ((e as { code?: unknown }).code === 3) return ok(null);
        return no(new Error(String(err || e.message).trim().split("\n")[0]!.replace(/^update: (refused: )?/, "").slice(0, 300) || "verification failed"));
      }
      try { const t = (JSON.parse(String(out)) as { text?: unknown }).text; ok(typeof t === "string" ? t : null); } catch { ok(null); }
    });
    c.stdin?.end(baseText);
  });
}
