// deepsec (Vercel's scanner, Apache-2.0, installed pinned in the engineer image) as a review engine: it sets a repo up or scans it.
//
// Anything under `.deepsec/` at the commit (links and node_modules included), or a pending setup branch's files (`setupFiles`) → scan:
// `scan`, then `process` and `revalidate` over the whole tree, or `process --diff <base>` for a change. Nothing under `.deepsec/` →
// `init` sets it up in the box (it writes the repo summary INFO.md, the config and the generated matchers) and scans (a tree: and
// processes, under its spend cap; then `revalidate`); the files deepsec
// means to be committed come back as `setup` (the service files them as one reviewed setup PR; a file already committed is never part
// of it). Nothing else deepsec writes ever leaves the box.
//
// Repo code never runs here, and the model token never reaches it. deepsec loads (as code) the first deepsec.config.* above its cwd,
// so every step but init runs from a workspace in the run's scratch with a config we write (the project and the `local` route, no
// imports): the repo's committed config and matchers are never loaded, and only its INFO.md (a regular file, never through a link) is
// read, as text. init runs in the checkout only when nothing of deepsec's is there, and refuses a repo-root deepsec.config.*. The
// binary is always the image's.
//
// State: DEEPSEC_DATA_ROOT is a folder in the run's scratch (INFO.md and the finding records), so the repo's checkout takes no
// scan data. Its records outlive the run through the code-review service, never the repo (they hold unfixed vulnerability
// write-ups): a scan starts from the records earlier runs left (`carried`, gzipped JSON { records: { path: record } }), and the
// run leaves the ones it changed at `keep` (with `removed`, a tree's records of files gone), which the service lays over what it
// holds. deepsec's scan keeps an analysed file analysed (its re-scan "doesn't invalidate previous analysis") and touches only the
// records of files its matchers hit, so each carried record's fileHash is checked here against the file at this commit (deepsec's
// own hash: sha256 of the text, CRLF as LF): a file whose content changed is laid pending, its findings dropped, and analysed again. Model: deepsec's pi backend through our gateway's OpenAI-compatible route (a pi models.json in the run's own
// PI_CODING_AGENT_DIR: provider `openrouter`, so pi counts the cost OpenRouter reports, which the gateway passes through; its key
// `$OPENROUTER_API_KEY`, pi's env interpolation: a bare name is sent as the key itself, which the gateway refused, 2026-11-23), the
// run's capped token in OPENROUTER_API_KEY. The `local` route configures no credential (every other route links a Vercel project
// first), and pi reads its provider from that models.json. Spend: the token is counted against the run's and the install's limits
// (the run's cost is the gateway's), and init gets deepsec's own cap, --max-cost-usd = max_cost_usd (the catalog option's
// `run.max_cost_usd`): on a tree init runs through `process`, so the cap bounds the AI investigation. deepsec 2.3.12's `process` and
// `revalidate` have no such flag, so a repo already set up is bounded by the gateway alone. A cap or limit reached reports it, and
// what was analysed so far. A failed step says why: deepsec's own last error (init's jsonl on stdout, else stderr), as data.
// Install scripts never run (npm_config_ignore_scripts).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { plain, readSmall, run, stopped } from "./proc.ts";

/** A finding in the finder JSON the recipe takes (the recipe adds each finding's option and lens). */
export interface DeepsecFinding { severity: "important" | "nit"; path: string; line: number; title: string; failure_scenario: string; why: string; evidence: string; fix_brief: string }
export interface DeepsecInput {
  /** base: what a change is diffed from (the last reviewed head on an incremental review); trusted: the merge base, where its
   * summary (INFO.md) is read from. */
  root: string; target: "tree" | "pr"; base?: string; trusted?: string; model: string; effort?: string; scratch: string;
  /** deepsec's own spend cap (init's --max-cost-usd); none: no flag. */
  max_cost_usd?: number;
  /** A pending setup branch's files (path to text): scan with them instead of setting up. */
  setupFiles?: Record<string, string>;
  /** The project id (default `repo`); an existing `.deepsec/data/<id>/` names its own. */
  id?: string; minutes?: string | number;
  /** Records earlier runs left (gzipped JSON { records }), and where this run leaves the ones it changed. */
  carried?: string; keep?: string;
}
export interface DeepsecOutput {
  review: { findings: DeepsecFinding[]; /** the files deepsec analysed */ covered: string[]; incomplete?: string };
  /** Only after a setup (init ran): path (relative to the repo root) to text, the allowlisted files only. */
  setup?: Record<string, string>;
}

/** The files deepsec means to be committed: its .gitignore (keeps .env.local and scan output out), config, matchers, package and lockfile, and the repo summary. Nothing else (a
 * setup carries all but the lockfile). */
const SETUP = /^\.deepsec\/(\.gitignore|deepsec\.config\.ts|generated-matchers\.ts|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|data\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/INFO\.md)$/;
export const setupPath = (p: string) => SETUP.test(p);
const ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
/** A regular file's text (at most 64 KB) at commit `rev` of the box's history, else undefined. */
function baseFile(root: string, rev: string, rel: string) {
  try {
    const mode = execFileSync("git", ["-C", root, "ls-tree", rev, "--", rel], { encoding: "utf8" }).split(/\s/)[0];
    return mode === "100644" || mode === "100755" ? execFileSync("git", ["-C", root, "cat-file", "blob", `${rev}:${rel}`], { encoding: "utf8", maxBuffer: 8 << 20 }).slice(0, 64_000) : undefined;
  } catch { return undefined; }
}
/** CRITICAL, HIGH and HIGH_BUG are important; MEDIUM, BUG and LOW are nits. */
export const deepsecSeverity = (s: unknown): "important" | "nit" => (["CRITICAL", "HIGH", "HIGH_BUG"].includes(String(s)) ? "important" : "nit");
/** A verdict that says the finding isn't a live problem. */
const RESOLVED = ["fixed", "false-positive", "accepted-risk", "duplicate"];

/** deepsec's jsonl events (init's --output jsonl, on stdout); other lines are skipped. */
const events = (stdout: string) => stdout.split("\n").flatMap((l) => { try { const j = l.startsWith("{") ? JSON.parse(l) : undefined; return j && typeof j === "object" ? [j] : []; } catch { return []; } });
/** deepsec's own words for a failed batch (`Batch 2/5 failed: <the error>`), in its jsonl progress or its human output alike. */
const BATCH = /Batch \d+\/\d+ failed: .*/;
/**
 * What deepsec said about its stop, one line, as data. init (jsonl): its last failure, limit or phase-error message; when that only
 * counts failed batches ("AI processing completed with N failed batch(es)"), the last batch's own error leads (a gateway 402).
 * The other steps (human output): stderr's last lines and the last failed batch's error on stdout, both (either may be the
 * reason: a warning on stderr, a 402 in a batch; each kept short so both fit the reason), else stdout's last lines.
 */
export function said(r: { stdout: string; stderr: string }) {
  const ev = events(r.stdout);
  const msg = ev.map((e) => (e.type === "failure" || e.type === "limit" ? e.message : e.type === "setup_event" && e.event?.type === "phase-error" ? e.event.message : undefined)).filter((m) => typeof m === "string" && m).at(-1);
  const lines = r.stdout.split("\n").map((l) => { try { const j = l.startsWith("{") ? JSON.parse(l) : undefined; return j ? String(j.event?.message ?? j.message ?? "") : l; } catch { return l; } });
  const batch = lines.map((l) => BATCH.exec(l.replace(/\x1b\[[0-9;]*m/g, ""))?.[0]).filter(Boolean).at(-1);
  const tail = (t: string) => t.trim().split("\n").slice(-3).join(" ");
  const text = msg !== undefined ? (batch && /failed batch/i.test(msg) ? `${batch} (${msg})` : msg) : [tail(r.stderr).slice(-95), batch?.slice(0, 95)].filter(Boolean).join(" | ") || tail(r.stdout.replace(/\x1b\[[0-9;]*m/g, ""));
  return String(text).replace(/[\x00-\x1f\x7f«»]+/g, " ").trim();
}

type Record_ = { filePath?: string; status?: string; fileHash?: string; findings?: { severity?: string; title?: string; description?: string; recommendation?: string; lineNumbers?: number[]; revalidation?: { verdict?: string } }[] };
/** A record's path as deepsec takes one (assertSafeFilePath): relative, no empty, `.` or `..` part, no backslash or NUL. */
export const recordPath = (p: unknown): p is string => typeof p === "string" && p.length > 0 && p.length <= 1000 && !/[\\\0]/.test(p) && !p.startsWith("/") && p.split("/").every((x) => x && x !== "." && x !== "..");
/** A record as compared between runs: what a scan stamps on every file it reads (its time and run) and a lock left out. */
const settled = (r: Record<string, unknown>) => JSON.stringify({ ...r, lastScannedAt: undefined, lastScannedRunId: undefined, lockedByRunId: undefined, lockedAt: undefined });
/** Every record under `files`, by path. */
function recordsIn(files: string) {
  const out = new Map<string, Record<string, unknown>>();
  let names: string[] = [];
  try { names = readdirSync(files, { recursive: true }).map(String).filter((f) => f.endsWith(".json")); } catch {}
  for (const n of names) { try { const r = JSON.parse(readFileSync(join(files, n), "utf8")); if (r && recordPath(r.filePath)) out.set(r.filePath, r); } catch {} }
  return out;
}
/** A file's hash as deepsec's scan takes it (sha256 of its text, CRLF read as LF); undefined when it isn't there as a file of the
 * checkout (never read through a link). */
const fileHash = (root: string, p: string) => { try { if (!plain(root, p)) return undefined; return createHash("sha256").update(readFileSync(join(root, p), "utf-8").replaceAll("\r\n", "\n")).digest("hex"); } catch { return undefined; } };
/** Lays the carried records of files at this commit in `files`, each as it stands here: one whose file changed since (its
 * fileHash) or that a stopped run left mid-processing is pending, a changed one's findings dropped. `gone`: records of files the
 * commit doesn't have, never laid. */
export function layCarried(carried: string | undefined, files: string, root: string) {
  // Each gone entry carries the record's fileHash and the scan time it was handed (its `lastScannedAt`), so an older run's removal
  // of a file a newer run has since restored to the same hash is refused rather than dropping the newer record.
  const was = new Map<string, Record<string, unknown>>(), gone: [string, unknown, unknown][] = [];
  if (!carried || !existsSync(carried)) return { was, gone };
  const j = JSON.parse(gunzipSync(readFileSync(carried), { maxOutputLength: 512 << 20 }).toString("utf8"));
  for (const [p, r] of Object.entries<Record<string, unknown>>(j?.records ?? {})) {
    if (!recordPath(p) || !r || typeof r !== "object" || r.filePath !== p) continue;
    const hash = fileHash(root, p);
    if (hash === undefined) { gone.push([p, r.fileHash, r.lastScannedAt ?? null]); continue; }
    const changed = hash !== r.fileHash;
    const rec = changed || r.status === "processing" ? { ...r, status: "pending", lockedByRunId: undefined, lockedAt: undefined, ...(changed ? { fileHash: hash, findings: [] } : {}) } : r;
    mkdirSync(dirname(join(files, `${p}.json`)), { recursive: true });
    writeFileSync(join(files, `${p}.json`), JSON.stringify(rec));
    was.set(p, r);
  }
  return { was, gone };
}
/** The records this run changed (new, or different from what it was handed), and on a tree the carried ones of files gone (each
 * with the fileHash and the scan time it was handed, so an older run's removal never drops a newer record of the path). On a tree a
 * carried record the scan only restamped is left too: the store keeps the newer scan time, so an older run's removal of that path is
 * refused rather than deleting the restored file's findings. A PR check leaves no removal (it can't see a file gone), so its plain
 * restamp need not be kept and goes only with a real change. */
export function leave({ was, gone }: ReturnType<typeof layCarried>, files: string, keep: string, tree: boolean) {
  const records = Object.fromEntries([...recordsIn(files)].filter(([p, r]) =>
    !was.has(p) || settled(was.get(p)!) !== settled(r) || (tree && was.get(p)!.lastScannedAt !== r.lastScannedAt)));
  writeFileSync(keep, gzipSync(JSON.stringify({ records, removed: tree ? gone : [] })));
}

/** deepsec's finding records under `data/<id>/files/` (one JSON per scanned file), as findings and the analysed files. */
export function readRecords(dir: string) {
  const findings: DeepsecFinding[] = [], covered: string[] = [], pending: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".json")); } catch {}
  for (const n of names) {
    let r: Record_;
    try { r = JSON.parse(readFileSync(join(dir, n), "utf8")); } catch { continue; }
    if (typeof r.filePath !== "string") continue;
    (r.status === "analyzed" ? covered : pending).push(r.filePath);
    for (const f of r.findings ?? []) {
      if (RESOLVED.includes(String(f.revalidation?.verdict))) continue;
      findings.push({ severity: deepsecSeverity(f.severity), path: r.filePath, line: Number.isInteger(f.lineNumbers?.[0]) ? f.lineNumbers![0]! : 1, title: String(f.title ?? ""),
        // Its description is the exploit it revalidated: the failure scenario an important finding needs (review.ts).
        failure_scenario: String(f.description ?? ""), why: "", evidence: "", fix_brief: String(f.recommendation ?? "") });
    }
  }
  return { findings, covered, pending };
}

export async function deepsec({ root, target, base, trusted = base, model, effort, max_cost_usd, scratch, setupFiles, id, minutes, carried, keep }: DeepsecInput): Promise<DeepsecOutput> {
  const tmp = mkdtempSync(join(scratch, "deepsec-"));
  const home = join(tmp, "home"), pi = join(tmp, "pi"), data = join(tmp, "data");
  for (const d of [home, pi, data]) mkdirSync(d);
  const m = String(model).replace(/^openrouter\//, "");
  // The pi provider: our gateway's OpenAI-compatible route, named openrouter (pi then counts OpenRouter's reported cost, which the
  // cap needs), the key interpolated from the variable (`$NAME`; a bare name would be sent as the key itself).
  writeFileSync(join(pi, "models.json"), JSON.stringify({ providers: { openrouter: { baseUrl: String(process.env.OPENROUTER_BASE_URL || "").replace(/\/$/, ""), api: "openai-completions", apiKey: "$OPENROUTER_API_KEY", models: [{ id: m }] } } }));
  writeFileSync(join(pi, "auth.json"), "{}");
  const env = {
    PATH: String(process.env.PATH), HOME: home, DEEPSEC_DATA_ROOT: data, PI_CODING_AGENT_DIR: pi, OPENROUTER_API_KEY: String(process.env.OPENROUTER_API_KEY ?? ""),
    npm_config_ignore_scripts: "true", npm_config_cache: join(tmp, "npm"), npm_config_update_notifier: "false", CI: "1",
  };
  const deadline = Date.now() + Number(minutes ?? 20) * 60_000;
  const left = () => Math.max(0.1, (deadline - Date.now()) / 60_000);
  const ws = join(root, ".deepsec");
  const models = ["--agent", "pi", "--model", `openrouter/${m}`, ...(effort ? ["--thinking-level", effort] : [])];
  const gaps: string[] = [];
  const step = async (bin: string, args: string[], cwd: string, ok = [0]) => {
    const r = await run(bin, args, { cwd, env, minutes: left() });
    if (!ok.includes(r.code ?? -1)) {
      // Classed from the error itself, never a batch's counters (`Batch 402/500 failed: … (0 in flight, 3/500 done)`).
      const s = said(r), error = s.replace(/Batch \d+\/\d+ failed: /g, "").replace(/\(\d+ in flight, \d+\/\d+ done\)/g, "");
      return { r, cause: `deepsec ${args[0]}: ${stopped(r, error)}${s ? `; it said «${s.slice(0, 200)}»` : ""}` };
    }
    return { r, cause: undefined };
  };

  // Set up already: anything at all under .deepsec/ (by lstat: links and node_modules count), or a pending setup branch.
  const lst = lstatSync(ws, { throwIfNoEntry: false });
  let committed = !!lst && !lst.isDirectory();
  try { committed ||= !!lst?.isDirectory() && readdirSync(ws, { recursive: true }).some((f) => !lstatSync(join(ws, String(f))).isDirectory()); } catch {}
  const pending = Object.entries(setupFiles ?? {}).filter(([p, t]) => setupPath(p) && typeof t === "string");
  // The project id: a committed data/<id>/ with an INFO.md, else the pending setup's, else the given one.
  const ids = plain(root, ".deepsec/data") ? readdirSync(join(ws, "data")).filter((d) => ID.test(d) && plain(root, `.deepsec/data/${d}/INFO.md`)) : [];
  const pid = ids[0] ?? pending.map(([p]) => /^\.deepsec\/data\/([^/]+)\/INFO\.md$/.exec(p)?.[1]).find(Boolean) ?? (id && ID.test(id) ? id : "repo");
  // The workspace deepsec runs from: our own config, so nothing of the repo's is loaded as code.
  const w = join(tmp, "w");
  mkdirSync(w);
  writeFileSync(join(w, "deepsec.config.mjs"), `export default ${JSON.stringify({ ai: { mode: "local", provider: "local" }, projects: [{ id: pid, root }] })};\n`);
  let setup: Record<string, string> | undefined, processed = false;
  const files = join(data, pid, "files");
  let carriedIn: ReturnType<typeof layCarried> = { was: new Map(), gone: [] };

  if (committed || pending.length) {
    // INFO.md in as data: the committed one (a regular file, never through a link; for a change, the merge base's: the PR's own
    // copy, in any of its revisions, is its author's text), else the pending setup's.
    const rel = `.deepsec/data/${pid}/INFO.md`;
    const committedInfo = target === "pr" ? baseFile(root, String(trusted), rel) : plain(root, rel) ? readSmall(join(ws, "data", pid, "INFO.md"), 64_000) : undefined;
    const info = committedInfo ?? pending.find(([p]) => p === rel)?.[1];
    mkdirSync(join(data, pid));
    if (info !== undefined) writeFileSync(join(data, pid, "INFO.md"), info);
    // init refuses a project whose data is there, so only a scan starts from the carried records.
    carriedIn = layCarried(carried, files, root);
    const s = await step("deepsec", ["scan", "--project-id", pid, "--root", root], w);
    if (s.cause) throw new Error(s.cause);
  } else {
    // Not set up: init writes .deepsec/ and INFO.md and runs the baseline scan (on the `local` route, no Vercel link). Its cwd is the
    // checkout, where deepsec would load a repo-root config as code: refused.
    const rootConfig = ["deepsec.config.ts", "deepsec.config.mjs", "deepsec.config.js", "deepsec.config.cjs"].find((f) => lstatSync(join(root, f), { throwIfNoEntry: false }));
    if (rootConfig) throw new Error(`the repo has a ${rootConfig} at its root, which deepsec would load as code; move it into .deepsec/`);
    // A tree: init runs on through the AI investigation (process), the part its cap bounds. A change: up to coverage, then process --diff.
    const i = await step("deepsec", ["init", ".deepsec", ".", "--id", pid, ...models, "--model-auth", "local", "--package-manager", "npm", "--headless", "--yes",
      "--through", target === "tree" ? "process" : "coverage", ...(max_cost_usd ? ["--max-cost-usd", String(max_cost_usd)] : []), "--no-tui", "--output", "jsonl"], root);
    // Its cap reached (exit 3, a COST_LIMIT_REACHED limit): set up, with what it analysed so far; a gap, and nothing more spent.
    const capped = i.r.code === 3 && events(i.r.stdout).some((e) => e.type === "limit" && e.code === "COST_LIMIT_REACHED");
    // Failed after it set up (INFO.md written) on a tree: its processing ran, so what it analysed is kept and the failure is a gap
    // (none analysed: the failure is the run's). Failed before that: nothing to keep.
    const setUp = readSmall(join(data, pid, "INFO.md"), 64_000) !== undefined;
    if (i.cause && !capped && !(target === "tree" && setUp)) throw new Error(i.cause);
    if (capped) gaps.push(`deepsec stopped at its $${max_cost_usd} spend cap`);
    else if (i.cause) gaps.push(i.cause);
    processed = target === "tree";
    // init ran only because nothing of deepsec's was committed, so every file here is new: none overwrites a committed one. Its
    // lockfile stays out (about 150 KB, too large for the result next to a tree's findings; our scans never install from it).
    setup = {};
    for (const f of [".gitignore", "deepsec.config.ts", "generated-matchers.ts", "package.json"]) {
      const text = plain(root, `.deepsec/${f}`) ? readSmall(join(ws, f), 4 << 20) : undefined;
      if (text !== undefined) setup[`.deepsec/${f}`] = text;
    }
    const info = readSmall(join(data, pid, "INFO.md"), 64_000);
    if (info === undefined) throw new Error("deepsec init wrote no INFO.md");
    setup[`.deepsec/data/${pid}/INFO.md`] = info;
  }
  if (!gaps.length) await analyse();
  if (keep) leave(carriedIn, files, keep, target === "tree");

  /** The AI review: every pending candidate then revalidated (a tree), or the change's files (a PR). A failed step is a gap. */
  async function analyse() {
    const common = ["--project-id", pid, "--root", root, ...models];
    // process --diff exits 1 when it found something; any other non-zero code is a failure. A tree's init processed already.
    const p = processed ? { cause: undefined } : await step("deepsec", target === "pr" ? ["process", ...common, "--diff", String(base)] : ["process", ...common], w, target === "pr" ? [0, 1] : [0]);
    if (p.cause) gaps.push(p.cause);
    if (target === "tree" && !p.cause) {
      const v = await step("deepsec", ["revalidate", ...common], w);
      if (v.cause) gaps.push(v.cause);
    }
  }

  const records = readRecords(files);
  const { findings, covered } = records;
  // A PR's process analyses only the change: the scan's other candidates stay pending and are no gap.
  const changed = target === "pr" ? new Set(execFileSync("git", ["-C", root, "-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", String(base), "HEAD"], { encoding: "utf8" }).split("\0").filter(Boolean)) : undefined;
  const unanalysed = records.pending.filter((p) => !changed || changed.has(p));
  if (gaps.length && !covered.length) throw new Error(gaps[0]);
  if (unanalysed.length) gaps.push(`deepsec left ${unanalysed.length} file${unanalysed.length > 1 ? "s" : ""} unanalysed (${unanalysed.slice(0, 3).join(", ")}${unanalysed.length > 3 ? ", …" : ""})`);
  return { review: { findings, covered, ...(gaps.length ? { incomplete: gaps.join("; ") } : {}) }, ...(setup ? { setup } : {}) };
}
