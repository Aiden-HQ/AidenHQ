// Which test suites a change needs (ci.yml's checks job), from the map in areas.json, both read from the tested tree.
// No dependencies: it runs before anything is installed.
//
// A file counts when it is under an entry of the map's `markdown` list (Markdown and docs the checks read), when it is a module's
// runtime content (a handbook, skill or prompt under modules/<name>/ or core/modules/<name>/, which the loader reads and the suites
// assert: CLAUDE.md "Runtime content"), or is neither under docs/ nor Markdown. A counted file under `everything` (CI's own
// definition, shared code) or under no suite's paths selects every suite. A suite's `ignore` lists files and folders under its paths
// that it does not need (another suite's tests, say).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export interface Suite { name: string; dir?: string; paths: string[]; ignore?: string[]; noClaim?: boolean; main?: boolean; secs?: number; run?: string; job?: string }
export interface AreaMap { markdown: string[]; everything: string[]; suites: Suite[] }
export interface Selection { all: boolean; why?: string; names: string[] }

const under = (f: string, p: string) => f === p || f.startsWith(`${p}/`);
// The test files a suite's `run` names (`./test/x.test.ts`, in its dir) are its paths: they are listed once, in `run`. A suite that
// names test files does not need another suite's, whatever directory of its own paths they sit in.
const testFiles = (s: Suite) => [...(s.run ?? "").matchAll(/(?:^|\s)\.\/(test\/\S+\.ts)(?=\s|$)/g)].map((m) => `${s.dir ?? s.name}/${m[1]}`);
const paths = (s: Suite) => [...s.paths, ...testFiles(s)];
const runtimeMarkdown = (f: string) => /^(?:core\/)?modules\/[^/]+\/(?:agents|skills|prompts|kits)\//.test(f) || /^(?:core\/)?modules\/[^/]+\/(?:AGENTS|README|REVIEW)\.md$/.test(f);
const counted = (map: AreaMap, f: string) => map.markdown.some((p) => under(f, p)) || runtimeMarkdown(f) || (!under(f, "docs") && !f.endsWith(".md"));

/** { all, why, names }: the suites these changed files need. */
export function suitesFor(map: AreaMap, files: string[]): Selection {
  const every = (why: string) => ({ all: true, why, names: map.suites.map((s) => s.name) });
  const code = files.filter((f) => counted(map, f));
  const ci = code.find((f) => map.everything.some((p) => under(f, p)));
  if (ci) return every(`${ci} changes CI or shared code`);
  const known = map.suites.filter((s) => !s.noClaim).flatMap(paths).concat(map.markdown);
  const stray = code.find((f) => !known.some((p) => under(f, p)));
  if (stray) return every(`${stray} is under no suite`);
  const owned = (s: Suite, f: string) => testFiles(s).length > 0 && !testFiles(s).includes(f) && map.suites.some((o) => testFiles(o).includes(f));
  const names = map.suites
    .filter((s) => code.some((f) => !(s.ignore ?? []).some((p) => under(f, p)) && !owned(s, f) && paths(s).some((p) => under(f, p))))
    .map((s) => s.name);
  return { all: false, names };
}

/**
 * A test job's shards: the fewest (at most `max`) whose heaviest runs in about TARGET seconds. Its suites run side by side on a
 * 4-CPU runner, so a shard's time is its suites' `secs` summed: each is the suite's share of the time a shard took on CI, its
 * log group's time scaled so a shard's shares add up to the shard's Test step (areas.json; the run's `##[group]<suite> (exit 0,
 * Ns)` lines and the job's step timings). Filled heaviest first into the lightest shard so they finish together. A suite longer
 * than the target sets the goal (a tenth over it): no split makes a shard faster than its longest suite.
 */
// A full run (a push to main, a change to CI or shared code) spreads over more runners, since seconds matter more than runner
// starts (owner, 2026-11-28); a change that touches little still gets one or two. Packages at most 7, modules at most 5.
const TARGET = 16;
type Test = { name: string; dir: string; run?: string; secs: number };
export function shard(tests: Test[], max: number) {
  const sorted = [...tests].sort((a, b) => b.secs - a.secs || a.name.localeCompare(b.name));
  if (!sorted.length) return [];
  const goal = Math.max(TARGET, sorted[0]!.secs * 1.1);
  let shards: { shard: number; load: number; entries: Test[] }[] = [];
  for (let k = 1; k <= max; k++) {
    shards = Array.from({ length: k }, (_, i) => ({ shard: i + 1, load: 0, entries: [] }));
    for (const t of sorted) {
      const s = shards.reduce((lo, x) => (x.load < lo.load ? x : lo));
      s.load += t.secs;
      s.entries.push({ name: t.name, dir: t.dir, run: t.run, secs: t.secs });
    }
    if (Math.max(...shards.map((s) => s.load)) <= goal) break;
  }
  return shards;
}

/**
 * The `suites` job's matrix: the packages shards and the modules shards (planned separately: the official modules' suites are
 * light and always hosted) and board's own job. `label` is the check name, `contract` the one job that checks the contract lock.
 */
export function plan(tests: (Test & { job?: string })[]) {
  const pk = shard(tests.filter((t) => t.job == null), 7), md = shard(tests.filter((t) => t.job === "modules"), 5);
  const board = tests.filter((t) => t.job === "board");
  const shards = [
    ...pk.map((s) => ({ name: `packages-${s.shard}`, label: `packages (${s.shard})`, kind: "packages", contract: s.shard === 1, entries: s.entries })),
    ...md.map((s) => ({ name: `modules-${s.shard}`, label: `modules (${s.shard})`, kind: "modules", contract: false, entries: s.entries })),
    ...(board.length ? [{ name: "board", label: "board", kind: "board", contract: false, entries: board.map(({ name, dir, run, secs }) => ({ name, dir, run, secs })) }] : []),
  ];
  return { shards };
}

/**
 * The slow core-pg files a change can break, core-relative: every file `timings` records over 3 s, under one of `roots` (the fast
 * tier's test roots from core/package.json), that the diff touches, and every such file of a module the diff touches anywhere
 * under core/modules/<name>/ (a manifest or a source file breaks the module's suite as surely as its test dir does: a manifest once
 * added a tool with no stand-in in the world its suite builds). A flow test named for a module (test/flows/<name>.test.ts, or
 * <name>-<topic>.test.ts) loads that module end to end, so a change to the module's source adds it too; FLOW_ALIASES names the
 * modules whose flow files do not start with their directory name (apps-platform's are apps-*.test.ts). The roots keep the restart
 * and bench tiers (which run only on main) out of a PR leg. `null` files are a diff that can't be computed: every slow file, so a
 * change fails closed instead of skipping what it can't see. `files` are repo-relative, as `git diff --name-only` from the root
 * prints them.
 */
const SLOW_MS = 3000;
// A change is repo-relative (`core/modules/<name>/…`); a slow module file is core-relative (`modules/<name>/…`).
const changedModule = (f: string) => /^core\/modules\/([^/]+)\//.exec(f)?.[1];
const slowModule = (f: string) => /^modules\/([^/]+)\//.exec(f)?.[1];
// A module whose flow tests are not named for it: apps-platform's are test/flows/apps*.test.ts, so a change under
// core/modules/apps-platform/ must add those or the module's page tools (app_view, app_check) never run before merge.
const FLOW_ALIASES: Record<string, string[]> = { "apps-platform": ["apps"] };
// Slow files that guard an upgrade across every module, so a change to any of their inputs runs them: the real modules' load,
// the upgrade matrix (test/upgrade-matrix.ts) and the check that reports an upgrade's problems.
const UPGRADE_GUARDS = ["test/flows/real-modules-load.test.ts", "test/flows/upgrade-matrix.test.ts", "test/flows/upgrade-problems.test.ts"];
// Its inputs: the modules, the import, loader, settings and lifecycle code, and the matrix itself (the retired root modules/ tree
// it reads legacy's declarations from does not change).
const upgradeTouched = (f: string) => /^core\/(modules\/|src\/cutover\/|src\/modhost\/|src\/settings\/|src\/lifecycle\/|test\/upgrade-matrix\.ts)/.test(f);
export function slowFor(timings: Record<string, number>, files: string[] | null, roots: string[]): string[] {
  const slow = Object.entries(timings).filter(([f, ms]) => ms > SLOW_MS && roots.some((r) => under(f, r))).map(([f]) => f);
  if (files === null) return slow.sort();
  const touched = new Set(files.map(changedModule).filter((m): m is string => m !== undefined));
  const flowOf = (f: string) => /^test\/flows\/(.+)\.test\.ts$/.exec(f)?.[1];
  const flowOfTouchedModule = (f: string) => {
    const flow = flowOf(f);
    return flow !== undefined && [...touched].some((m) => [m, ...(FLOW_ALIASES[m] ?? [])].some((n) => flow === n || flow.startsWith(`${n}-`)));
  };
  const guards = files.some(upgradeTouched);
  return slow.filter((f) => files.includes(`core/${f}`) || touched.has(slowModule(f) ?? "") || flowOfTouchedModule(f) || (guards && UPGRADE_GUARDS.includes(f))).sort();
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 }).trim();
// --no-renames: a moved file lists both its old and its new path, so the suites of both sides run.
const changed = (a: string, b: string) => git("diff", "--name-only", "--no-renames", a, b).split("\n").filter(Boolean);

function main() {
  const env = process.env;
  const map: AreaMap = JSON.parse(readFileSync(".github/ci/areas.json", "utf8"));
  const every = (why: string) => ({ all: true, why, names: map.suites.map((s) => s.name) });
  // BASE is the commit the change is based on: a diff that can't be computed (no base: a new branch or a force push; a base the
  // checkout lacks) tests every suite.
  let sel;
  if (!env.BASE || /^0+$/.test(env.BASE)) sel = every("there is no base commit to diff");
  else try { sel = suitesFor(map, changed(env.BASE, env.HEAD!)); } catch { sel = every(`the diff from ${env.BASE.slice(0, 12)} can't be computed`); }
  const names = sel.names;
  if (sel.all) console.error(`Every suite: ${sel.why}`);
  // A slow suite (`main: true`) runs only on a push to main (MAIN) that touches its paths: a flake there never holds a PR or a merge train.
  const tests = map.suites
    .filter((s: Suite) => names.includes(s.name) && (!s.main || env.MAIN))
    .map((s: Suite) => ({ name: s.name, dir: s.dir ?? s.name, run: s.run, secs: s.secs ?? 5, ...(s.job ? { job: s.job } : {}) }));
  process.stdout.write(`${JSON.stringify({ tests, ...plan(tests) })}\n`);
}

/** `select.ts slow`: the paths (as `./x.test.ts`, core-relative) the PR's fast legs add from BASE..HEAD; a missing base prints every one. */
function slow() {
  const files = (JSON.parse(readFileSync("core/test/timings.json", "utf8")).files) as Record<string, number>; // as: timings.json
  const roots = String((JSON.parse(readFileSync("core/package.json", "utf8")).scripts.test))
    .split(/\s+/).filter((t) => t.startsWith("./")).map((t) => t.replace(/^\.\//, "").replace(/\/$/, ""));
  const base = process.env.BASE, head = process.env.HEAD;
  let changedFiles: string[] | null = null;
  if (base && !/^0+$/.test(base) && head) { try { changedFiles = changed(base, head); } catch { changedFiles = null; } }
  if (changedFiles === null) console.error("Every slow file: there is no base commit to diff");
  // A path the tree lacks (a file the diff deletes) is nothing to run; bun ignores a path it can't find without a word.
  const run = slowFor(files, changedFiles, roots).filter((f) => existsSync(`core/${f}`)).map((f) => `./${f}`);
  process.stdout.write(run.join("\n").concat("\n"));
}

if (process.argv[2] === "slow") slow();
else if (import.meta.url === `file://${process.argv[1]}`) main();
