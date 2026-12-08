// deepsec (Vercel's scanner, installed pinned in the computer image) as a review engine: it sets a repo up or scans it. Design:
// docs/design/code-review.md and the README's deepsec row.
// Anything under `.deepsec/` at the commit (links and node_modules included) or a pending setup branch's files (`setupFiles`) → `scan`, then
// `process` and `revalidate` (a tree) or `process --diff <base>` (a change). Nothing there → `init` sets it up in the box and scans (a tree:
// processes under its spend cap, then `revalidate`); the files deepsec means to be committed come back as `setup` (the service files them as
// one reviewed setup PR); nothing else deepsec writes leaves the box.
// Repo code never runs here and the model token never reaches it: deepsec loads the first deepsec.config.* above its cwd as code, so every
// step but init runs from a scratch workspace with a config we write; the repo's config and matchers are never loaded and only its INFO.md
// (a regular file, never through a link) is read, as text. init runs in the checkout only when nothing of deepsec's is there and refuses a
// repo-root deepsec.config.*. The binary is always the image's; install scripts never run.
// State: DEEPSEC_DATA_ROOT is a scratch folder, so the checkout takes no scan data. Records (unfixed vulnerability write-ups) outlive the run
// through the code-review module, never the repo: a scan starts from the earlier records (`carried`, gzipped JSON { records: { path: record } })
// and leaves the ones it changed at `keep` (with `removed`). Both files are base64 text of the gzip: the kernel's check inputs and kept
// files are UTF-8 text. deepsec's re-scan keeps an analysed file analysed, so each carried record's
// fileHash (sha256 of the text, CRLF as LF) is checked against the file at this commit: a changed file is laid pending, findings dropped.
// Model: deepsec's pi backend through the gateway's OpenAI-compatible route (a pi models.json in PI_CODING_AGENT_DIR, provider `openrouter`
// so pi counts the cost OpenRouter reports, key `$OPENROUTER_API_KEY`: pi interpolates `$NAME`, a bare name is sent as the key itself and
// the gateway refuses it). The `local` route needs no credential. Spend counts against the run's and install's limits; init also gets
// deepsec's own cap (--max-cost-usd = the option's `run.max_cost_usd`), which on a tree bounds the AI investigation. deepsec 2.3.12's
// `process` and `revalidate` have no such flag, so a repo already set up is bounded by the gateway alone. A reached cap or limit reports
// what was analysed so far; a failed step reports deepsec's own last error (init's jsonl on stdout, else stderr), as data.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { plain, readSmall, run, stopped } from "./proc.ts";

interface DeepsecFinding { severity: "important" | "nit"; path: string; line: number; title: string; failure_scenario: string; why: string; evidence: string; fix_brief: string }
interface DeepsecInput {
  /** base: what a change is diffed from (the last reviewed head on an incremental review); trusted: the merge base, where INFO.md is read from. */
  root: string; target: "tree" | "pr"; base?: string | undefined; trusted?: string | undefined; model: string; effort?: string | undefined; scratch: string;
  max_cost_usd?: number | undefined;
  setupFiles?: Record<string, string> | undefined;
  id?: string | undefined; minutes?: string | number | undefined;
  carried?: string | undefined; keep?: string | undefined;
}
interface DeepsecOutput {
  review: { findings: DeepsecFinding[]; /** the files deepsec analysed */ covered: string[]; incomplete?: string | undefined };
  setup?: Record<string, string>;
}

/** The files deepsec means to be committed: its .gitignore (keeps .env.local and scan output out), config, matchers, package, lockfile and the repo summary. A setup carries all but the lockfile. */
const SETUP = /^\.deepsec\/(\.gitignore|deepsec\.config\.ts|generated-matchers\.ts|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|data\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/INFO\.md)$/;
export const setupPath = (p: string) => SETUP.test(p);
const ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
function baseFile(root: string, rev: string, rel: string) {
  try {
    const mode = execFileSync("git", ["-C", root, "ls-tree", rev, "--", rel], { encoding: "utf8" }).split(/\s/)[0];
    return mode === "100644" || mode === "100755" ? execFileSync("git", ["-C", root, "cat-file", "blob", `${rev}:${rel}`], { encoding: "utf8", maxBuffer: 8 << 20 }).slice(0, 64_000) : undefined;
  } catch { return undefined; }
}
const deepsecSeverity = (s: unknown): "important" | "nit" => (["CRITICAL", "HIGH", "HIGH_BUG"].includes(String(s)) ? "important" : "nit");
const RESOLVED = ["fixed", "false-positive", "accepted-risk", "duplicate"];

const events = (stdout: string) => stdout.split("\n").flatMap((l) => { try { const j = l.startsWith("{") ? JSON.parse(l) : undefined; return j && typeof j === "object" ? [j] : []; } catch { return []; } });
const BATCH = /Batch \d+\/\d+ failed: .*/;
/** What deepsec said about its stop, one line, as data. init (jsonl): its last failure, limit or phase-error message; when that only counts failed batches, the last batch's own error leads (a gateway 402). Other steps (human output): stderr's last lines and the last failed batch's error on stdout (either may be the reason), else stdout's last lines. */
export function said(r: { stdout: string; stderr: string }) {
  const ev = events(r.stdout);
  const msg = ev.map((e) => (e.type === "failure" || e.type === "limit" ? e.message : e.type === "setup_event" && e.event?.type === "phase-error" ? e.event.message : undefined)).filter((m) => typeof m === "string" && m).at(-1);
  const lines = r.stdout.split("\n").map((l) => { try { const j = l.startsWith("{") ? JSON.parse(l) : undefined; return j ? String(j.event?.message ?? j.message ?? "") : l; } catch { return l; } });
  const batch = lines.map((l) => BATCH.exec(l.replace(/\x1b\[[0-9;]*m/g, ""))?.[0]).filter(Boolean).at(-1);
  const tail = (t: string) => t.trim().split("\n").slice(-3).join(" ");
  const text = msg !== undefined ? (batch && /failed batch/i.test(msg) ? `${batch} (${msg})` : msg) : [tail(r.stderr).slice(-95), batch?.slice(0, 95)].filter(Boolean).join(" | ") || tail(r.stdout.replace(/\x1b\[[0-9;]*m/g, ""));
  return String(text).replace(/[\x00-\x1f\x7f«»]+/g, " ").trim();
}

type Record_ = { filePath?: string | undefined; status?: string | undefined; fileHash?: string | undefined; findings?: { severity?: string | undefined; title?: string | undefined; description?: string | undefined; recommendation?: string | undefined; lineNumbers?: number[] | undefined; revalidation?: { verdict?: string | undefined } }[] };
export const recordPath = (p: unknown): p is string => typeof p === "string" && p.length > 0 && p.length <= 1000 && !/[\\\0]/.test(p) && !p.startsWith("/") && p.split("/").every((x) => x && x !== "." && x !== "..");
const settled = (r: Record<string, unknown>) => JSON.stringify({ ...r, lastScannedAt: undefined, lastScannedRunId: undefined, lockedByRunId: undefined, lockedAt: undefined });
function recordsIn(files: string) {
  const out = new Map<string, Record<string, unknown>>();
  let names: string[] = [];
  // ignore: a missing or unreadable folder reads as none
  try { names = readdirSync(files, { recursive: true }).map(String).filter((f) => f.endsWith(".json")); } catch {}
  // ignore: an unreadable or malformed file reads as none
  for (const n of names) { try { const r = JSON.parse(readFileSync(join(files, n), "utf8")); if (r && recordPath(r.filePath)) out.set(r.filePath, r); } catch {} }
  return out;
}
/** A file's hash as deepsec's scan takes it; undefined when it isn't a file of the checkout (never read through a link). */
const fileHash = (root: string, p: string) => { try { if (!plain(root, p)) return undefined; return createHash("sha256").update(readFileSync(join(root, p), "utf-8").replaceAll("\r\n", "\n")).digest("hex"); } catch { return undefined; } };
/** Lays the carried records of files at this commit in `files`: one whose file changed (fileHash) or that a stopped run left mid-processing is pending, a changed one's findings dropped. `gone`: records of files the commit lacks, never laid. */
export function layCarried(carried: string | undefined, files: string, root: string) {
  // Each gone entry carries the record's fileHash and the scan time it was handed (its `lastScannedAt`), so an older run's removal
  // of a file a newer run has since restored to the same hash is refused rather than dropping the newer record.
  const was = new Map<string, Record<string, unknown>>(), gone: [string, unknown, unknown][] = [];
  if (!carried || !existsSync(carried)) return { was, gone };
  const j = JSON.parse(gunzipSync(Buffer.from(readFileSync(carried, "utf8"), "base64"), { maxOutputLength: 512 << 20 }).toString("utf8"));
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
  writeFileSync(keep, gzipSync(JSON.stringify({ records, removed: tree ? gone : [] })).toString("base64"));
}

function readRecords(dir: string) {
  const findings: DeepsecFinding[] = [], covered: string[] = [], pending: string[] = [];
  let names: string[] = [];
  // ignore: a missing or unreadable folder reads as none
  try { names = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".json")); } catch {}
  for (const n of names) {
    let r: Record_;
    try { r = JSON.parse(readFileSync(join(dir, n), "utf8")); } catch { continue; }
    if (typeof r.filePath !== "string") continue;
    (r.status === "analyzed" ? covered : pending).push(r.filePath);
    for (const f of r.findings ?? []) {
      if (RESOLVED.includes(String(f.revalidation?.verdict))) continue;
      findings.push({ severity: deepsecSeverity(f.severity), path: r.filePath, line: Number.isInteger(f.lineNumbers?.[0]) ? f.lineNumbers![0]! : 1, title: String(f.title ?? ""),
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
  // The pi provider: the gateway's OpenAI-compatible route named openrouter (pi counts OpenRouter's reported cost, which the cap needs), key interpolated as `$NAME`.
  writeFileSync(join(pi, "models.json"), JSON.stringify({ providers: { openrouter: { baseUrl: String(process.env.OPENROUTER_BASE_URL || "").replace(/\/$/, ""), api: "openai-completions", apiKey: "$OPENROUTER_API_KEY", models: [{ id: m }] } } }));
  writeFileSync(join(pi, "auth.json"), "{}");
  const env = {
    PATH: String(process.env.PATH), HOME: home, DEEPSEC_DATA_ROOT: data, PI_CODING_AGENT_DIR: pi, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? "",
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
      // Classed from the error itself, never a batch's counters (`Batch 402/500 failed: …`).
      const s = said(r), error = s.replace(/Batch \d+\/\d+ failed: /g, "").replace(/\(\d+ in flight, \d+\/\d+ done\)/g, "");
      return { r, cause: `deepsec ${args[0]}: ${stopped(r, error)}${s ? `; it said «${s.slice(0, 200)}»` : ""}` };
    }
    return { r, cause: undefined };
  };

  const lst = lstatSync(ws, { throwIfNoEntry: false });
  let committed = !!lst && !lst.isDirectory();
  // ignore: a missing or unreadable folder reads as none
  try { committed ||= !!lst?.isDirectory() && readdirSync(ws, { recursive: true }).some((f) => !lstatSync(join(ws, String(f))).isDirectory()); } catch {}
  const pending = Object.entries(setupFiles ?? {}).filter(([p, t]) => setupPath(p) && typeof t === "string");
  const ids = plain(root, ".deepsec/data") ? readdirSync(join(ws, "data")).filter((d) => ID.test(d) && plain(root, `.deepsec/data/${d}/INFO.md`)) : [];
  const pid = ids[0] ?? pending.map(([p]) => /^\.deepsec\/data\/([^/]+)\/INFO\.md$/.exec(p)?.[1]).find(Boolean) ?? (id && ID.test(id) ? id : "repo");
  const w = join(tmp, "w");
  mkdirSync(w);
  writeFileSync(join(w, "deepsec.config.mjs"), `export default ${JSON.stringify({ ai: { mode: "local", provider: "local" }, projects: [{ id: pid, root }] })};\n`);
  let setup: Record<string, string> | undefined, processed = false;
  const files = join(data, pid, "files");
  let carriedIn: ReturnType<typeof layCarried> = { was: new Map(), gone: [] };

  if (committed || pending.length) {
    // INFO.md in as data: the committed one (never through a link; for a change the merge base's, since the PR's own copy is its author's text), else the pending setup's.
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
    // Not set up: init writes .deepsec/ and INFO.md and runs the baseline scan (the `local` route, no Vercel link). Its cwd is the checkout, where a repo-root config would load as code: refused.
    const rootConfig = ["deepsec.config.ts", "deepsec.config.mjs", "deepsec.config.js", "deepsec.config.cjs"].find((f) => lstatSync(join(root, f), { throwIfNoEntry: false }));
    if (rootConfig) throw new Error(`the repo has a ${rootConfig} at its root, which deepsec would load as code; move it into .deepsec/`);
    const i = await step("deepsec", ["init", ".deepsec", ".", "--id", pid, ...models, "--model-auth", "local", "--package-manager", "npm", "--headless", "--yes",
      "--through", target === "tree" ? "process" : "coverage", ...(max_cost_usd ? ["--max-cost-usd", String(max_cost_usd)] : []), "--no-tui", "--output", "jsonl"], root);
    const capped = i.r.code === 3 && events(i.r.stdout).some((e) => e.type === "limit" && e.code === "COST_LIMIT_REACHED");
    // Failed after it set up (INFO.md written) on a tree: what it analysed is kept and the failure is a gap (none analysed: the failure is the run's).
    const setUp = readSmall(join(data, pid, "INFO.md"), 64_000) !== undefined;
    if (i.cause && !capped && !(target === "tree" && setUp)) throw new Error(i.cause);
    if (capped) gaps.push(`deepsec stopped at its $${max_cost_usd} spend cap`);
    else if (i.cause) gaps.push(i.cause);
    processed = target === "tree";
    // init ran only because nothing of deepsec's was committed, so every file here is new. The lockfile stays out (~150 KB, too big for the result).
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

  async function analyse() {
    const common = ["--project-id", pid, "--root", root, ...models];
    // process --diff exits 1 when it found something; any other non-zero code is a failure.
    const p = processed ? { cause: undefined } : await step("deepsec", target === "pr" ? ["process", ...common, "--diff", String(base)] : ["process", ...common], w, target === "pr" ? [0, 1] : [0]);
    if (p.cause) gaps.push(p.cause);
    if (target === "tree" && !p.cause) {
      const v = await step("deepsec", ["revalidate", ...common], w);
      if (v.cause) gaps.push(v.cause);
    }
  }

  const records = readRecords(files);
  const { findings, covered } = records;
  const changed = target === "pr" ? new Set(execFileSync("git", ["-C", root, "-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", String(base), "HEAD"], { encoding: "utf8" }).split("\0").filter(Boolean)) : undefined;
  const unanalysed = records.pending.filter((p) => !changed || changed.has(p));
  if (gaps.length && !covered.length) throw new Error(gaps[0]);
  if (unanalysed.length) gaps.push(`deepsec left ${unanalysed.length} file${unanalysed.length > 1 ? "s" : ""} unanalysed (${unanalysed.slice(0, 3).join(", ")}${unanalysed.length > 3 ? ", …" : ""})`);
  return { review: { findings, covered, ...(gaps.length ? { incomplete: gaps.join("; ") } : {}) }, ...(setup ? { setup } : {}) };
}
