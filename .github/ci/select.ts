// What a change needs tested, from the map in areas.json, both read from the tested tree. The one selector: the suite jobs run it
// in their first seconds (one with nothing to do ends at once and counts as passed), and ci.yml's `plan` job runs it once for
// core-pg's legs. No dependencies except for `core`/`plan` on a `some` change, which ask the installed Bun for core's import graph.
//
//   select.ts suites               the small suites' entries (JSON) for .github/ci/run-suites.sh
//   select.ts core                 core's flow test files to run (core-relative `./x.test.ts`, one per line); none prints nothing
//   select.ts core-scope           none | some | all: whether core's flow tests run at all, before anything is installed
//   select.ts tier <name>          yes | no: whether a local/nightly tier (areas.json `tiers`) runs for this change
//   select.ts plan                 core-pg's legs (JSON, a matrix): the `core` files plus, for a change under the restart tier's
//                                  paths, the restart tests, packed by the timings in $TIMINGS (when there are any)
//
// Env: BASE (base.sh: the commit the change is judged against, empty when there is none), FULL=1 (main, the nightly or a manual
// run: every suite and flow test), NIGHTLY=1 (the nightly or a manual run: every tier too).
// A change that can't be diffed (no base, a failed diff) selects everything: selection fails closed.
//
// A file counts when it is under an entry of the map's `markdown` list (Markdown and docs the checks read), when it is a module's
// runtime content (a handbook, skill or prompt under core/modules/<name>/, which the loader reads and the suites assert), or is
// neither under docs/ nor Markdown. A counted file under `everything` (CI's own definition) or under no suite's paths selects every
// suite; `elsewhere` (paths with a job of their own or no checks) and the tiers' paths are known. A suite's `ignore` lists paths under its paths it does not need.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Suite { name: string; dir?: string; paths: string[]; ignore?: string[]; noClaim?: boolean; secs?: number; run?: string }
export interface AreaMap { markdown: string[]; everything: string[]; elsewhere?: string[]; tiers?: Record<string, string[]>; suites: Suite[] }
export interface Selection { all: boolean; why?: string; names: string[] }

const under = (f: string, p: string) => f === p || f.startsWith(`${p}/`);
const testFiles = (s: Suite) => [...(s.run ?? "").matchAll(/(?:^|\s)\.\/(test\/\S+\.ts)(?=\s|$)/g)].map((m) => `${s.dir ?? s.name}/${m[1]}`);
const paths = (s: Suite) => [...s.paths, ...testFiles(s)];
const runtimeMarkdown = (f: string) => /^core\/modules\/[^/]+\/(?:agents|skills|prompts|kits)\//.test(f) || /^core\/modules\/[^/]+\/(?:AGENTS|README|REVIEW)\.md$/.test(f);
const counted = (map: AreaMap, f: string) => map.markdown.some((p) => under(f, p)) || runtimeMarkdown(f) || (!under(f, "docs") && !f.endsWith(".md"));

/** The first counted file no suite, tier or `elsewhere` path claims: an input CI does not know, so everything runs. */
function strayFile(map: AreaMap, files: string[]) {
  const known = map.suites.filter((s) => !s.noClaim).flatMap(paths).concat(map.markdown, map.elsewhere ?? [], ...Object.values(map.tiers ?? {}));
  return files.find((f) => counted(map, f) && !known.some((p) => under(f, p)));
}

/** { all, why, names }: the small suites these changed files need. */
export function suitesFor(map: AreaMap, files: string[]): Selection {
  const every = (why: string) => ({ all: true, why, names: map.suites.map((s) => s.name) });
  const code = files.filter((f) => counted(map, f));
  const ci = code.find((f) => map.everything.some((p) => under(f, p)));
  if (ci) return every(`${ci} changes CI`);
  const stray = strayFile(map, code);
  if (stray) return every(`${stray} is under no suite`);
  const owned = (s: Suite, f: string) => testFiles(s).length > 0 && !testFiles(s).includes(f) && map.suites.some((o) => testFiles(o).includes(f));
  const names = map.suites
    .filter((s) => code.some((f) => !(s.ignore ?? []).some((p) => under(f, p)) && !owned(s, f) && paths(s).some((p) => under(f, p))))
    .map((s) => s.name);
  return { all: false, names };
}

/** Whether a tier (sandbox, image, restart, bench, helm) runs: a change under its paths. `null` files (no diff) run it. */
export const tierFor = (map: AreaMap, tier: string, files: string[] | null) =>
  files === null || files.some((f) => (map.tiers?.[tier] ?? []).some((p) => under(f, p)));

// Core's flow tests (the core-pg legs): package.json's `test` roots, run on real Postgres. A change runs the files Bun's import
// graph links to it (`bun test --changed`, transitive), core/src included. Every file runs for the true roots: the kinds and the
// store (every world stands on them), what is no import but every test reads (migrations, prompts, fixtures, the module bundle
// lists, a non-TypeScript file under core/src), the SDK workspace package (Bun's graph does not follow it), and the package files.
// A module's own directory also runs its tests and the flows that load it, which the graph cannot see (manifests, handbooks).
const CORE_ALL = [/^core\/src\/(kinds|store)\//, /^core\/src\/.*(?<!\.tsx?)$/, /^core\/(sdk|migrations|prompts|test\/fixtures)\//, /^core\/(package\.json|bun\.lock|bunfig\.toml|test\/preload\.ts|tsconfig\.json|compose\.dev\.yaml)$/, /^core\/modules\/[^/]+$/];
// Not core's flow tests: the Board web (its own suite), the tiers' tests, the image and release pins, docs.
const CORE_NONE = [/^core\/web\//, /^core\/test\/(sandbox|image|restart|bench)\//, /^core\/image\//, /^core\/(Dockerfile[^/]*|release-pins\.json)$/];
const coreFile = (f: string) => f.startsWith("core/") && !CORE_NONE.some((r) => r.test(f)) && (!f.endsWith(".md") || runtimeMarkdown(f));

/** none | some | all: whether these changed files (null: no diff) run core's flow tests, and whether all of them. */
export function coreScope(map: AreaMap, files: string[] | null): "none" | "some" | "all" {
  if (files === null || strayFile(map, files) || files.some((f) => map.everything.some((p) => under(f, p)) || CORE_ALL.some((r) => r.test(f)))) return "all";
  return files.some(coreFile) ? "some" : "none";
}

// A module whose flow tests are not named for it: apps-platform's are test/flows/apps*.test.ts.
const FLOW_ALIASES: Record<string, string[]> = { "apps-platform": ["apps"] };
// Flows that guard an upgrade across every module, so any module change runs them: the real modules' load and
// the check that reports an upgrade's problems.
const UPGRADE_GUARDS = ["test/flows/real-modules-load.test.ts", "test/flows/upgrade-problems.test.ts", "test/flows/module-world.test.ts"];

/**
 * The flow test files (core-relative) a "some" change runs besides Bun's import graph: each changed test file, and for each module
 * it touches anywhere under core/modules/<name>/ (a manifest, a handbook, a source file) every test file of that module, the flows
 * named for it (test/flows/<name>.test.ts or <name>-<topic>.test.ts) and the upgrade guards. `all` is every flow test file.
 */
export function coreExtra(files: string[], all: string[]): string[] {
  const modules = new Set(files.map((f) => /^core\/modules\/([^/]+)\//.exec(f)?.[1]).filter((m): m is string => m !== undefined));
  const named = (f: string) => {
    const flow = /^test\/flows\/(.+)\.test\.ts$/.exec(f)?.[1];
    return flow !== undefined && [...modules].some((m) => [m, ...(FLOW_ALIASES[m] ?? [])].some((n) => flow === n || flow.startsWith(`${n}-`)));
  };
  return all.filter((f) => files.includes(`core/${f}`) || modules.has(/^modules\/([^/]+)\//.exec(f)?.[1] ?? "") || named(f) || (modules.size > 0 && UPGRADE_GUARDS.includes(f)));
}

/** Every flow test file under core/package.json's `test` roots, core-relative, as `bun test` finds them. */
export function coreTests(core: string): string[] {
  const roots = String(JSON.parse(readFileSync(join(core, "package.json"), "utf8")).scripts.test)
    .split(/\s+/).filter((t) => t.startsWith("./")).map((t) => t.replace(/^\.\//, "").replace(/\/$/, ""));
  const found = roots.flatMap((r) => r.endsWith(".ts") ? [r] : readdirSync(join(core, r), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.test\.tsx?$/.test(f) && !/(^|\/)node_modules\//.test(f)).map((f) => `${r}/${f}`));
  // The app starter and the CI template's tests are their own suites (areas.json), outside the flow legs.
  return found.filter((f) => !f.startsWith("modules/apps-platform/starter/") && !f.startsWith("modules/ci/template/test/")).sort();
}

// Listing runs before the job installs what tests need (Chromium): a file that refuses to load on CI without it (CI set) must
// still be listed, so the listing runs as a local run would.
const listEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "CI"));

/** The test files Bun's import graph links to the change since `base` (`bun test --changed`), core-relative; null when it can't say. */
function bunChanged(core: string, base: string, all: string[]): string[] | null {
  const out = join(mkdtempSync(join(tmpdir(), "changed-")), "j.xml");
  // A test name no test has: Bun loads the selected files and runs none, and the JUnit report names each file it loaded.
  const r = spawnSync("bun", ["test", `--changed=${base}`, "-t", "^ci-select-lists-files-only$", "--reporter=junit", `--reporter-outfile=${out}`, ...all.map((f) => `./${f}`)], { cwd: core, encoding: "utf8", env: listEnv() });
  const count = /--changed: .*/.exec(`${r.stdout}${r.stderr}`)?.[0];
  if (count) console.error(count);
  if (count?.includes("no test files are affected")) return [];
  const want = Number(/ running (\d+)\//.exec(count ?? "")?.[1] ?? NaN);
  if (!count || !existsSync(out)) { console.error(`bun test --changed gave no list: ${(r.stderr ?? "").slice(-400)}`); return null; }
  const listed = [...new Set([...readFileSync(out, "utf8").matchAll(/<testsuite name="([^"]+\.test\.tsx?)"/g)].map((m) => m[1]!.replace(/^\.\//, "")))];
  // A file that throws while loading is missing from the report: a short list is no list.
  if (listed.length !== want) { console.error(`bun test --changed selected ${want} files but reported ${listed.length}`); return null; }
  return listed;
}

// The restart tests (a killed kernel resumes) run in core-pg's legs when the change is under the restart tier's paths: their worker
// boots startCore, so those paths are most of core/src, which Bun's graph from the test files cannot see (the worker is spawned).
export const restartTests = (core: string) => readdirSync(join(core, "test/restart"), { recursive: true, encoding: "utf8" })
  .filter((f) => /\.test\.tsx?$/.test(f)).map((f) => `test/restart/${f}`).sort();

interface Leg { leg: number; files: string; timeout: number; pw: boolean; web: boolean }
// A leg runs four files at a time and costs ~15 s of setup, so legs are sized to about LEG_SECS of tests each: a narrow change
// starts one or two runners, a full one MAX_LEGS in all (restart legs included), so a full PR takes about 12 runners with the
// other jobs. A file with no timing yet counts UNKNOWN_MS.
const LEG_SECS = 60, MAX_LEGS = 8, UNKNOWN_MS = 10_000;

/** The files dealt into legs, longest first onto the least-loaded leg, by measured milliseconds (core-relative keys). */
export function packLegs(files: string[], ms: Record<string, number>, max = MAX_LEGS): string[][] {
  if (files.length === 0) return [];
  const t = (f: string) => ms[f] ?? UNKNOWN_MS;
  const total = files.reduce((n, f) => n + t(f), 0);
  const n = Math.min(max, files.length, Math.max(1, Math.ceil(total / 1000 / (4 * LEG_SECS))));
  const legs = Array.from({ length: n }, (): { ms: number; files: string[] } => ({ ms: 0, files: [] }));
  for (const f of [...files].sort((a, b) => t(b) - t(a) || a.localeCompare(b))) {
    const leg = legs.reduce((min, l) => (l.ms < min.ms ? l : min));
    leg.files.push(f);
    leg.ms += t(f);
  }
  return legs.map((l) => l.files.sort());
}

/**
 * One matrix entry per leg: its files, the per-test timeout and what it needs installed. The restart tests are packed into legs of
 * their own, so their longer timeout never loosens a flow test's 30 s budget.
 */
export function legsFor(core: string, files: string[], ms: Record<string, number>): Leg[] {
  const restart = (f: string) => f.startsWith("test/restart/");
  // MAX_LEGS shared by measured time, so neither kind waits on the other's legs.
  const t = (fs: string[]) => fs.reduce((n, f) => n + (ms[f] ?? UNKNOWN_MS), 0);
  const flows = files.filter((f) => !restart(f)), restarts = files.filter(restart);
  const share = Math.min(MAX_LEGS - 1, Math.max(1, Math.round((MAX_LEGS * t(restarts)) / (t(flows) + t(restarts) || 1))));
  const groups = [...packLegs(flows, ms, restarts.length ? MAX_LEGS - share : MAX_LEGS), ...packLegs(restarts, ms, share)];
  return groups.map((own, i) => ({
    leg: i + 1,
    files: own.map((f) => `./${f}`).join(" "),
    timeout: own.some(restart) ? 120_000 : 30_000,
    // A file that drives a page in Chromium; the phase 5 gate also builds core/web.
    pw: own.some((f) => readFileSync(join(core, f), "utf8").includes("playwright-core")),
    web: own.includes("test/flows/phase5-gate.test.ts"),
  }));
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 }).trim();
// --no-renames: a moved file lists both its old and its new path, so the suites of both sides run. The working tree (uncommitted
// and untracked files) counts, so a local run (scripts/ci-local.ts) selects what it will push; CI's checkout is clean.
function changedFiles(full = process.env.FULL === "1"): string[] | null {
  const base = process.env.BASE;
  if (full) { console.error("Everything: a full run (main, the nightly or by hand)"); return null; }
  if (!base || /^0+$/.test(base)) { console.error("Everything: there is no base commit to diff"); return null; }
  try { return [...new Set(`${git("diff", "--name-only", "--no-renames", base)}\n${git("ls-files", "--others", "--exclude-standard")}`.split("\n"))].filter(Boolean); }
  catch { console.error(`Everything: the diff from ${base.slice(0, 12)} can't be computed`); return null; }
}

function cli(cmd: string | undefined, arg: string | undefined) {
  const map: AreaMap = JSON.parse(readFileSync(".github/ci/areas.json", "utf8"));
  const files = cmd === "tier" ? null : changedFiles();
  if (cmd === "suites") {
    const sel = files === null ? { all: true, why: "everything", names: map.suites.map((s) => s.name) } : suitesFor(map, files);
    if (sel.all && sel.why) console.error(`Every suite: ${sel.why}`);
    // Longest first, so the slowest suite starts at once on the shared runner.
    const mine = map.suites.filter((s) => sel.names.includes(s.name)).sort((a, b) => (b.secs ?? 5) - (a.secs ?? 5));
    console.error(`Suites: ${mine.map((s) => s.name).join(" ") || "none"}`);
    process.stdout.write(`${JSON.stringify(mine.map((s) => ({ name: s.name, dir: s.dir ?? s.name, run: s.run, secs: s.secs ?? 5 })))}\n`);
  } else if (cmd === "tier") {
    // A push to main runs a tier only for a change under its paths, like a pull request; the nightly and a manual run run every tier.
    const own = process.env.NIGHTLY === "1" ? null : changedFiles(false);
    process.stdout.write(`${tierFor(map, arg ?? "", own) ? "yes" : "no"}\n`);
  } else if (cmd === "core-scope") {
    process.stdout.write(`${coreScope(map, files)}\n`);
  } else if (cmd === "core" || cmd === "plan") {
    const all = coreTests("core"), scope = coreScope(map, files);
    let run: string[] = [];
    if (scope === "all") run = all;
    else if (scope === "some") {
      const graph = bunChanged("core", process.env.BASE!, all);
      run = graph === null ? all : [...new Set([...graph, ...coreExtra(files!, all)])].filter((f) => all.includes(f)).sort();
    }
    console.error(`Core flow tests: ${run.length}/${all.length} files (${scope})`);
    if (cmd === "core") { process.stdout.write(run.map((f) => `./${f}\n`).join("")); return; }
    if (tierFor(map, "restart", process.env.NIGHTLY === "1" ? null : changedFiles(false))) {
      const restart = restartTests("core");
      console.error(`Restart tests: ${restart.length} files`);
      run = [...run, ...restart];
    }
    const timings: Record<string, number> = process.env.TIMINGS && existsSync(process.env.TIMINGS) ? JSON.parse(readFileSync(process.env.TIMINGS, "utf8")).files : {};
    const legs = legsFor("core", run, timings);
    console.error(`Legs: ${legs.length}`);
    process.stdout.write(`${JSON.stringify({ include: legs })}\n`);
  } else {
    console.error("usage: select.ts suites | core | core-scope | tier <name> | plan");
    process.exit(2);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) cli(process.argv[2], process.argv[3]);
