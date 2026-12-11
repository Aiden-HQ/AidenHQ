#!/usr/bin/env node
// The code review tools recipe (check job `code-review-tools`): the selected catalog tool options (catalog.ts) run over one commit's tree
// in a credential-free box, with no model and no token. Docs: docs/design/code-review.md.
// The box holds the tree (workspace), the PR base's tree at /aidenhq-out/base (PR target only) and the spec at $AIDENHQ_SPEC: { repo,
// head, base (the head itself for a whole-tree review), options: { <id>: { lens, cmd, output, severity?, exits?, runs_code? } } }.
// Tools run one after the other, each in its own copy of the checkout under $TMPDIR (regular files and folders only: no link to read out
// through), via `sh -c` with an allowlisted environment; runs_code tools go last so they can't touch the others' runs. Limits: TOOL_MINUTES
// each and TOTAL_MINUTES overall (below the check's 180: a tool past it doesn't start and counts as failed, so the run always ends with a result).
// A tool is failed (coverage.failed with its stderr tail; the run carries on) when it times out, can't start, exits with a code not in
// `exits` (default [0]), exits non-zero with no finding, or leaves output that isn't its format. A failed tool or a cut findings list
// makes the review incomplete, never clean. Findings are placed at real lines (review.ts `place`) and tagged with `option` and `lens`; every
// important one and at most MAX_PER_OPTION others are kept per option (the rest counted in coverage.dropped). The result is review.ts's
// shape ($AIDENHQ_RESULT) with target "tree", engine "tools" and no cost. Whole trees only: separating a PR's new findings from old needs a base scan too.
import { spawn } from "node:child_process";
import { closeSync, cpSync, lstatSync, rmSync, mkdirSync, mkdtempSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { LENSES, OUTPUTS } from "./catalog.ts";
import type { Lens, ToolSpec } from "./catalog.ts";
import { adapt, MAX_PER_OPTION } from "./sarif.ts";
import { bound } from "./review.ts";
import { place } from "./scope.ts";
import { clean, scrub } from "./brief.ts";
import { errText } from "./proc.ts";

interface ToolsSpec { repo?: string | undefined; head: string; base: string; options: string }
export type Failed = { id: string; why: string };
const TAIL = 600;
const MAX_OUTPUT = 64 << 20;
/** One tool's time limit and the whole run's (minutes): the run's stays under the check's timeout_min (module.yaml, 180). */
const TOOL_MINUTES = 20, TOTAL_MINUTES = 160;
// Key-shaped text out of everything a tool wrote (it lands in a report). No known secret: the box holds none (scrub's default is the model key, unset here).
const redact = (t: unknown) => scrub({ message: String(t ?? ""), read: true }, []).message;

/** The environment a tool gets: the allowlist below plus writable caches under HOME. Never the model token, the spec or the result file. */
const KEEP = ["PATH", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "RUSTUP_HOME"];
export function toolEnv(from: NodeJS.ProcessEnv, tmp: string): Record<string, string> {
  const home = from.HOME || tmp;
  const env: Record<string, string> = {
    CI: "1", NO_COLOR: "1", HOME: home, TMPDIR: tmp, XDG_CACHE_HOME: join(home, ".cache"), GOPATH: join(home, "go"), GOCACHE: join(home, ".cache", "go-build"), GOTOOLCHAIN: "local",
    npm_config_cache: join(home, ".npm"), npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false",
  };
  for (const k of KEEP) if (from[k] !== undefined) env[k] = from[k]!;
  return env;
}

type Ended = { exit: number | null; timedOut: boolean; error?: string | undefined; stdout: string; stderr: string };
/** `cmd` through `sh -c` in `cwd`, stdout to a file under `tmp` (no memory bound on a huge scan), killed with its whole process group at `ms`. It ends when the shell exits: whatever it left running (another session, holding stderr) is killed or let be, never waited for. */
function exec(cmd: string, cwd: string, env: Record<string, string>, tmp: string, ms: number): Promise<Ended> {
  return new Promise((resolve) => {
    const file = join(tmp, `stdout-${Math.random().toString(36).slice(2)}`);
    const fd = openSync(file, "w");
    let stderr = "", timedOut = false, error: string | undefined, done = false;
    const child = spawn("sh", ["-c", cmd], { cwd, env, detached: true, stdio: ["ignore", fd, "pipe"] });
    // ignore: already closed or gone
    const group = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch {} };
    const timer = setTimeout(() => { timedOut = true; group(); }, ms);
    child.stderr!.on("data", (d) => { stderr = (stderr + d).slice(-TAIL * 4); });
    const end = (exit: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      closeSync(fd);
      group(); // anything the tool left running
      child.stderr!.destroy();
      const big = !error && statSync(file).size > MAX_OUTPUT;
      resolve({ exit, timedOut, ...(big ? { error: `its output is over ${MAX_OUTPUT >> 20} MB` } : error ? { error } : {}), stdout: big ? "" : readFileSync(file, "utf8"), stderr });
    };
    child.on("error", (e) => { error = e.message; end(null); });
    child.on("close", (code) => end(code));
    // The shell gone, its stderr's last lines get a moment; a process elsewhere holding the pipe doesn't hold the run.
    child.on("exit", (code) => { group(); setTimeout(() => end(code), 500).unref(); });
  });
}

interface RunInput { spec: ToolsSpec; ws: string; out: string; env?: NodeJS.ProcessEnv; minutes?: number | undefined; totalMinutes?: number | undefined }
export async function runTools({ spec, ws, out, env = process.env, minutes = TOOL_MINUTES, totalMinutes = TOTAL_MINUTES }: RunInput) {
  const deadline = Date.now() + totalMinutes * 60_000;
  // as: parsed JSON read as its declared shape; its fields are used through defaults and checks
  const options = JSON.parse(spec.options) as ToolSpec;
  for (const [id, o] of Object.entries(options)) {
    if (!LENSES.includes(o?.lens) || !OUTPUTS.includes(o?.output) || String(o.output) === "findings" || typeof o.cmd !== "string" || !o.cmd) throw new Error(`bad option ${id} in the spec`);
    if (o.exits !== undefined && (!Array.isArray(o.exits) || o.exits.some((c) => !Number.isInteger(c)))) throw new Error(`bad option ${id} in the spec: exits`);
  }
  mkdirSync(join(out, "home"), { recursive: true });
  const tmp = mkdtempSync(join(out, "home", "tools-"));
  const toolEnvVars = toolEnv(env, tmp);
  if (spec.base !== spec.head) throw new Error("the tools check reviews a whole tree: spec.base is the commit itself");

  const failed: Failed[] = [], dropped: Record<string, number> = {}, counts: Record<string, number> = {};
  const findings: (ReturnType<typeof place>[number] & { option: string; lens: Lens })[] = [];
  const order = Object.entries(options).sort(([, a], [, b]) => Number(!!a.runs_code) - Number(!!b.runs_code));
  for (const [id, o] of order) {
    const fail = (why: string, stderr = "") => { const tail = redact(stderr.trim()).slice(-TAIL); failed.push({ id, why: `${why}${tail ? `: ${tail}` : ""}`.slice(0, 700) }); };
    const timeLeft = () => Math.min(minutes * 60_000, deadline - Date.now());
    const usedUp = () => fail(`not run: the run's ${totalMinutes} minutes were used up`);
    if (timeLeft() < 1000) { usedUp(); continue; }
    // One copy per tool, so a tool that writes beside the code or runs repo code never changes what the next one scans; findings are placed against the checkout itself. An unremovable copy stays: the box is thrown away.
    const work = join(tmp, `work-${Object.keys(counts).length + failed.length}`);
    // ignore: already closed or gone
    const drop = () => { try { rmSync(work, { recursive: true, force: true }); } catch {} };
    try { cpSync(ws, work, { recursive: true, filter: (src) => { const st = lstatSync(src); return st.isFile() || st.isDirectory(); } }); }
    catch (e) { drop(); fail(`not run: its copy of the checkout failed: ${errText(e).slice(0, 200)}`); continue; }
    const left = timeLeft(); // the copy took time too
    if (left < 1000) { drop(); usedUp(); continue; }
    const r = await exec(o.cmd, work, toolEnvVars, tmp, left).finally(drop);
    if (r.timedOut) { fail(`timed out after ${Math.round(left / 60_000)} minutes`, r.stderr); continue; }
    if (r.error) { fail(r.error, r.stderr); continue; }
    if (!(o.exits ?? [0]).includes(r.exit!)) { fail(`exit ${r.exit}${r.stdout.trim() ? "" : " with no output"}`, r.stderr); continue; }
    let raw;
    try { raw = adapt(o, redact(r.stdout), work); } catch (e) { fail(`its output isn't ${o.output}: ${errText(e).slice(0, 150)}`, r.stderr); continue; }
    if (r.exit !== 0 && !raw.length) { fail(`exit ${r.exit} with no finding`, r.stderr); continue; }
    const cleaned = clean(raw.map((f) => ({ ...f, evidence: redact(f.evidence), why: redact(f.why) })), work);
    const placed = place(cleaned, ws, new Set(cleaned.map((f) => f.path)));
    const byId = [...new Map(placed.map((f) => [f.id, f])).values()];
    const imp = byId.filter((f) => f.severity === "important"), all = byId.filter((f) => f.severity === "nit"), nits = all.slice(0, MAX_PER_OPTION), kept = [...imp, ...nits];
    counts[id] = kept.length;
    const lost = raw.length - placed.length + all.length - nits.length;
    if (lost > 0) dropped[id] = lost;
    findings.push(...kept.map((f) => ({ ...f, option: id, lens: o.lens })));
  }

  const result = {
    version: 1, repo: spec.repo, target: "tree", base: spec.base, head: spec.head, engine: "tools", model: "", effort: "", incremental_from: null, full: true, addressed: false,
    // as: an empty or null literal given the element type it will hold
    coverage: { reviewed: [] as string[], excluded: [] as string[], incomplete: null as string | null, options: Object.keys(options).filter((id) => !failed.some((f) => f.id === id)), failed, dropped, counts },
    // as: an empty or null literal given the element type it will hold
    findings, fixed: [] as string[], withheld: { important: 0, nit: 0, pre_existing: 0 }, cost_usd: 0, stale_guidance: [] as string[], guidance: [] as string[],
  };
  const gaps = [
    ...(failed.length ? [`${failed.length} tool${failed.length > 1 ? "s" : ""} failed (${failed.slice(0, 5).map((f) => f.id).join(", ")}${failed.length > 5 ? ", …" : ""})`] : []),
    ...(Object.keys(dropped).length ? [`findings cut or unplaceable: ${Object.entries(dropped).slice(0, 5).map(([k, n]) => `${k} ${n}`).join(", ")}`] : []),
  ];
  result.coverage.incomplete = gaps.length ? gaps.join("; ") : null;
  // bound() says so itself when importants had to go; the others it leaves out are a gap of this run too.
  const fit = bound(result as never) as unknown as typeof result; // as: bound reads only the fields every result shares; this result keeps its own shape
  const trimmed = fit.withheld.nit + fit.withheld.pre_existing;
  if (trimmed) fit.coverage.incomplete = [fit.coverage.incomplete, `${trimmed} other findings left out to fit the result`].filter(Boolean).join("; ").slice(0, 500);
  return fit;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const specFile = process.env.AIDENHQ_SPEC, resultFile = process.env.AIDENHQ_RESULT;
  try {
    const spec = JSON.parse(readFileSync(specFile!, "utf8"));
    const r = await runTools({ spec, ws: process.cwd(), out: dirname(specFile!) });
    writeFileSync(resultFile!, JSON.stringify(r));
    console.error(`code-review-tools: ${r.findings.length} findings from ${r.coverage.options.length} tools${r.coverage.failed.length ? `, ${r.coverage.failed.length} failed` : ""}`);
  } catch (e) {
    console.error(`code-review-tools: no result: ${errText(e).split("\n")[0]!.slice(0, 300)}`);
    process.exit(1);
  }
}
