// Runs locally what CI would run for your diff: node scripts/ci-local.ts [--base <ref>] [--list] [--fast]
// The selection and each command are CI's own (.github/ci/select.ts, areas.json, `run`): the suites the diff touches and core's
// affected flow tests (`select.ts core`, on the Postgres `cd core && bun run db` starts). In an agent box (`AIDENHQ_SANDBOX_TOKEN` set)
// or a checkout `aidenhq ship checkout` made (a ship fix round), the local flow run is the narrowed set — the changed tests and the
// touched modules' own flows — including for shared-root changes; CI runs the full import-graph set (`FULL=1` runs every flow test).
// The diff is the merge-base with the base (default origin/main) plus uncommitted and untracked files. Supply-chain checks always run.
// --list prints the selection only. --fast (`bun run aidenhq:fast-check`) is an agent's quick loop: the typecheck of each installed
// package the diff touches, then the lint.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { coreExtra, coreTests, suitesFor, type AreaMap, type Suite } from "../.github/ci/select.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const list = args.includes("--list");
const fast = args.includes("--fast");
const HEARTBEAT_MS = 60_000;
const base = args.includes("--base") ? args[args.indexOf("--base") + 1]! : "origin/main";

const git = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }).trim();
const lines = (s: string) => s.split("\n").filter(Boolean);

function changedFiles(mergeBase: string) {
  return [...new Set([...lines(git("diff", "--name-only", "--no-renames", mergeBase)), ...lines(git("ls-files", "--others", "--exclude-standard"))])];
}

export function select(files: string[], full: boolean) {
  const map: AreaMap = JSON.parse(readFileSync(join(root, ".github/ci/areas.json"), "utf8"));
  if (full) return { all: true, why: "everything", names: map.suites.map((s) => s.name), suites: map.suites };
  const sel = suitesFor(map, files);
  return { ...sel, suites: map.suites.filter((s: Suite) => sel.names.includes(s.name)) };
}

/**
 * The core flows a narrowed local run selects, core-relative: the changed tests and the touched modules' own, never CI's full sweep;
 * a `none` scope runs none.
 */
export function narrowCoreFlows(files: string[], all: string[], scope: "none" | "some" | "all"): string[] {
  return scope === "none" ? [] : coreExtra(files, all);
}

// `aidenhq ship checkout` records each PR's head as `refs/ship/base/pr-<n>` and its branch as `ship.pr-<n>.branch` in the clone's git config:
// a checkout descending from one is a ship fix round's, and the round's diff starts there. A clone left for another branch is not.
function shipFixBase(): string | undefined {
  try {
    for (const l of lines(git("config", "--get-regexp", "^ship\\.pr-[0-9]+\\.branch$"))) {
      const ref = `refs/ship/base/pr-${/^ship\.pr-(\d+)\./.exec(l)?.[1]}`;
      try { git("merge-base", "--is-ancestor", ref, "HEAD"); return git("rev-parse", ref); } catch { /* not this PR's */ }
    }
  } catch { /* no ship checkout in this clone */ }
  return undefined;
}

// The typecheck of every package with one that the diff touches and that is installed (CI covers the rest), then the repo-wide lint.
function fastCheck(mergeBase: string) {
  const files = changedFiles(mergeBase);
  const failed: string[] = [];
  const manifests = lines(git("ls-files", "--", "*/package.json")).filter((m) => existsSync(join(root, m)));
  // scripts' typecheck also covers .github/ci and the CI template's tests (its tsconfig includes them)
  const owned = (pkg: string, f: string) => f.startsWith(`${pkg}/`) || (pkg === "scripts" && (f.startsWith(".github/ci/") || f.startsWith("core/modules/ci/template/test/")));
  for (const pkg of manifests.map((m) => dirname(m))) {
    if (!files.some((f) => owned(pkg, f)) || !JSON.parse(readFileSync(join(root, pkg, "package.json"), "utf8")).scripts?.typecheck) continue;
    if (!existsSync(join(root, pkg, "node_modules"))) { console.log(`skipped ${pkg}: its dependencies aren't installed`); continue; }
    console.log(`typecheck ${pkg}`);
    if (spawnSync("bun", ["run", "--silent", "typecheck"], { cwd: join(root, pkg), stdio: "inherit" }).status !== 0) failed.push(pkg);
  }
  if (existsSync(join(root, "node_modules"))) {
    console.log("lint");
    if (spawnSync("bun", ["run", "--silent", "lint"], { cwd: root, stdio: "inherit", env: { ...process.env, AIDENHQ_BASE: mergeBase } }).status !== 0) failed.push("lint");
  } else console.log("skipped lint: the root dependencies aren't installed");
  if (failed.length) console.error(`failed: ${failed.join(", ")}`);
  process.exitCode = failed.length ? 1 : 0;
}

async function main() {
  const fixBase = shipFixBase();
  const mergeBase = fixBase ?? git("merge-base", base, "HEAD");
  if (fast) return fastCheck(mergeBase);
  if (!list) {
    // Shared copies are synced first, so the selection covers the diff this run leaves behind and drift never reaches CI.
    const before = new Set(lines(git("diff", "--name-only")));
    execFileSync("node", ["scripts/sync-shared.ts"], { cwd: root, stdio: "ignore" });
    const synced = lines(git("diff", "--name-only")).filter((f: string) => !before.has(f));
    if (synced.length) console.log(`sync-shared updated ${synced.length} copied file(s): commit them\n  ${synced.join("\n  ")}`);
  }
  // A round that merged main in holds what main brought too: the fix is what also differs from the base's own merge-base.
  const own = fixBase === undefined ? undefined : new Set(changedFiles(git("merge-base", base, "HEAD")));
  const full = process.env.FULL === "1";
  const files = changedFiles(mergeBase).filter((f) => own?.has(f) ?? true);
  const sel = select(files, full);
  console.log(`Diff against ${fixBase ? "the PR head" : base} (merge-base ${mergeBase.slice(0, 12)}): ${files.length} file(s)`);
  console.log(sel.all ? `Every suite: ${sel.why}` : sel.names.length ? "Suites touched by the changed files" : "No suite needs testing");
  for (const s of sel.suites) console.log(`  ${s.name}: ${s.run ?? "bun run test"}`);

  const install = (d: string) => {
    console.log(`bun install in ${d}`);
    execFileSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts", "--silent"], { cwd: resolve(root, d), stdio: "inherit" });
  };
  // Bun's import graph needs core's dependencies to list the affected flows, as CI installs them before selecting.
  const selectCore = (cmd: string) => execFileSync("node", [".github/ci/select.ts", cmd], { cwd: root, encoding: "utf8", env: { ...process.env, BASE: mergeBase } }).trim();
  const scope = selectCore("core-scope") as "none" | "some" | "all"; // as: select.ts core-scope prints one of the three
  if (!list && scope !== "none" && !existsSync(join(root, "core/node_modules"))) install("core");
  const fix = fixBase !== undefined;
  const inBox = process.env["AIDENHQ_SANDBOX_TOKEN"] !== undefined;
  const narrow = (fix || inBox) && !full;
  const flows = narrow
    ? narrowCoreFlows(files, coreTests(join(root, "core")), scope).map((f) => `./${f}`)
    : scope === "none" ? [] : lines(selectCore("core"));
  if (narrow) {
    const where = [fix ? "ship fix round" : "", inBox ? "agent box" : ""].filter(Boolean).join("/");
    console.log(`Narrow core flows (${where}): the changed tests and the touched modules' own, shared roots included; CI runs the full import-graph set.`);
  }
  for (const f of flows) console.log(`  core flow ${f}`);
  console.log("  supply-chain (always): npm-age.ts, pins.ts");
  if (list) return;

  // `bun install` once per package; quick when nothing changed.
  const installs = new Set(sel.suites.length ? ["scripts"] : []);
  for (const s of sel.suites) {
    const dir = s.dir ?? s.name;
    for (const [, cd] of (s.run ?? "").matchAll(/cd (\S+) && bun install/g)) installs.add(join(dir, cd!));
    if (/^bun install|\) && bun install/.test(s.run ?? "")) installs.add(dir);
  }
  if (flows.length) installs.add("core");
  // The flows CI drives in Chromium need the browser, and the phase 5 gate builds core/web: set both up as CI does.
  if (flows.includes("./test/flows/phase5-gate.test.ts")) installs.add("core/web");
  for (const d of installs) install(d);
  if (flows.some((f) => readFileSync(join(root, "core", f), "utf8").includes("playwright-core"))) {
    execFileSync("bunx", ["playwright-core", "install", "chromium-headless-shell"], { cwd: join(root, "core"), stdio: "inherit" });
  }
  if (flows.length) console.log("Core flow tests run on the Postgres `cd core && bun run db` starts.");

  const tmp = mkdtempSync(join(tmpdir(), "ci-local-"));
  const shim = join(tmp, "bin");
  mkdirSync(shim);
  writeFileSync(join(shim, "bun"), `#!/bin/sh\n[ "$1" = install ] && exit 0\nPATH="\${PATH#${shim}:}" exec bun "$@"\n`, { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${shim}:${process.env.PATH}`,
    // The lint suite judges the test lines added since this base (scripts/lint/new-test-bans.ts), the one the selection used.
    AIDENHQ_BASE: mergeBase,
    // CI's global git identity (the tests make commits), as config so a test's own author still wins.
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "ci", GIT_CONFIG_KEY_1: "user.email", GIT_CONFIG_VALUE_1: "ci@example.com",
  };

  const jobs = sel.suites.map((s: Suite) => ({ name: s.name, cwd: join(root, s.dir ?? s.name), cmd: s.run ?? "bun run test" }));
  if (flows.length) jobs.push({ name: "core-pg#flows", cwd: join(root, "core"), cmd: `bun test --parallel=4 --timeout 30000 ${flows.join(" ")}` });
  jobs.push({ name: "supply-chain", cwd: root, cmd: `s=0; node core/modules/ci/template/.github/supply-chain/npm-age.ts ${mergeBase} HEAD || s=1; node core/modules/ci/template/.github/supply-chain/pins.ts ${mergeBase} HEAD || s=1; exit $s` });
  // Module workers abort under an agent computer's gVisor with Bun's JIT on (seen on core's flows), so only that job runs JIT-off there:
  // every other suite and the typecheck keep the JIT, and no caller sets the variable for a whole shell.
  const run = (j: { name: string; cwd: string; cmd: string }) => new Promise<boolean>((done) => {
    const log = join(tmp, `${j.name.replace(/\W/g, "_")}.log`);
    const t0 = Date.now();
    const out: Buffer[] = [];
    const p = spawn("bash", ["-eo", "pipefail", "-c", j.cmd], { cwd: j.cwd, env: inBox && j.name.endsWith("#flows") ? { ...env, BUN_JSC_useJIT: "0" } : env });
    // A job's output is held for its end, so a quiet terminal alone cannot tell a long suite from a hung one: every minute each
    // running job says how long it has run and how long since it last printed, which is the hang to look for.
    let last = t0;
    const note = (d: Buffer) => { out.push(d); last = Date.now(); };
    p.stdout.on("data", note);
    p.stderr.on("data", note);
    const beat = setInterval(() => console.log(`...  ${j.name} running ${((Date.now() - t0) / 60_000).toFixed(0)} min, last output ${((Date.now() - last) / 60_000).toFixed(0)} min ago`), HEARTBEAT_MS);
    p.on("close", (code) => {
      clearInterval(beat);
      const text = Buffer.concat(out).toString();
      writeFileSync(log, text);
      const secs = ((Date.now() - t0) / 1000).toFixed(0);
      console.log(`${code === 0 ? "ok  " : "FAIL"} ${j.name} (${secs}s)${code === 0 ? "" : ` log: ${log}`}`);
      if (code !== 0) console.log(text.split("\n").slice(-30).join("\n"));
      done(code === 0);
    });
  });
  // One job at a time: suites typecheck, and two `tsc` runs at once (about 3 GB each) outgrow an agent box. The end-to-end flows
  // are timing-sensitive (CI gives them their own hosts), so they go last.
  const results: boolean[] = [];
  for (const j of [...jobs.filter((j) => !j.name.endsWith("#flows")), ...jobs.filter((j) => j.name.endsWith("#flows"))]) results.push(await run(j));
  const bad = results.filter((r) => !r).length;
  console.log(bad ? `${bad} suite(s) failed` : "All selected suites passed");
  process.exitCode = bad ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
