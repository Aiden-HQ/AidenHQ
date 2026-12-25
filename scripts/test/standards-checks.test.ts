// The one test of check machinery: a check that silently stops running makes the standard fiction, so each check is shown to fail
// on a planted violation, with the message that names the fix. A copy of the checks runs in a throwaway git repo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const real = fileURLToPath(new URL("../..", import.meta.url));
let dir = "";
const run = (cmd: string, args: string[], env = {}) => { const r = spawnSync(cmd === "bun" ? process.execPath : cmd, args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
const put = (file: string, text: string) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); };
const git = (...a: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a]);
const fails = (r: { ok: boolean; out: string }, message: RegExp) => { assert.equal(r.ok, false, r.out); assert.match(r.out, message); };

before(() => {
  dir = mkdtempSync(join(tmpdir(), "standards-"));
  for (const f of ["lint", ".oxlintrc.json", ".dependency-cruiser.mjs", ".githooks", "package.json", "bun.lock", "bunfig.toml", "scripts/lint/lib.ts", "scripts/lint/rule-ids.ts", "scripts/lint/new-test-bans.ts", "scripts/lint/image-policy.ts", "scripts/lint/dead-exports.ts", "scripts/lint/run.ts", "scripts/sync-shared.ts", "docs/conventions-code.md", ".github/ci/areas.json"]) cpSync(join(real, f), join(dir, f), { recursive: true });
  assert.ok(run("bun", ["install", "--frozen-lockfile", "--ignore-scripts", "--silent"]).ok, "the pinned dependencies install");
  put(".gitignore", "node_modules\nmodules.away\n");
  put("app/src/old.ts", "export const old = 1\n");
  git("init", "-q"); git("add", "-A");
  assert.ok(git("commit", "-q", "-m", "base", "--no-verify").ok, "the fixture commits");
});
after(() => rmSync(dir, { recursive: true, force: true }));

const reset = () => { git("reset", "-q", "--hard"); git("clean", "-fdq"); };

test("an added test line that sleeps or skips without a gate fails; a marked pause, an old line and a gate pass", () => {
  // The planted lines are split so this file holds none itself.
  const OLD_TEST = `import { test } from "bun:test";\nawait Bun.${"sleep"}(5);\n`;
  put("app/test/old.test.ts", OLD_TEST); git("add", "-A"); git("commit", "-q", "-m", "old test", "--no-verify");
  const addTest = (line: string) => { put("app/test/old.test.ts", `${OLD_TEST}${line}\n`); git("add", "app/test/old.test.ts"); return run("bun", ["scripts/lint/new-test-bans.ts", "--staged"]); };
  fails(addTest(`await Bun.${"sleep"}(50);`), /\[R:code\.test-determinism\]/);
  fails(addTest(`await new Promise((done) => setTimeout(${"done"}, 50));`), /until/);
  fails(addTest(`test.${"runIf"}(hasDocker)("x", () => {});`), /gates\.ts/);
  fails(addTest(`test.${"skipIf"}(!linux)("x", () => {});`), /\[R:code\.test-tiers\]/);
  fails(addTest(`const bw = linux ? test : test.${"skip"};`), /gates\.ts/);
  for (const ok of [`// sleep: the vendor answers slowly, which is what this test is about\nawait Bun.${"sleep"}(50);`, 'linuxTest("x", () => {});']) {
    const r = addTest(ok);
    assert.ok(r.ok, r.out);
  }
  git("reset", "-q", "--hard", "HEAD~1");
});

test("a swallowed failure in core code needs its reason on record", () => {
  const lint = () => run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", "--deny-warnings", "core/src"]);
  put("core/src/a/index.ts", "export const a = () => { try { return 1; } catch {} };\n");
  fails(lint(), /ignore: <why>/);
  put("core/src/a/index.ts", "export const a = () => { try { return 1; } catch { /* nothing */ } };\n");
  fails(lint(), /ignore: <why>/);
  put("core/src/a/index.ts", "export const a = () => { try { return 1; } catch {\n // ignore: the file may not exist yet\n } };\n");
  assert.ok(lint().ok);
  reset();
});

test("core code logs through log() and never writes to the console", () => {
  const lint = () => run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", "core/src"]);
  put("core/src/a/index.ts", "export const a = () => console.error('a: failed');\n");
  fails(lint(), /no-console/);
  put("core/src/kinds/log.ts", "export const a = () => console.error('a: failed');\n");
  put("core/src/a/index.ts", "export const a = 1;\n");
  assert.ok(lint().ok);
  reset();
});

test("core code finds a module by what it declares, never by its name", () => {
  const lint = () => run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", "core/src"]);
  for (const line of ['r.modules.get("apps-platform")', 'r.modules.has("ci")', 'c.module.name !== "github"', 'moduleSecretName("github", "key")']) {
    put("core/src/a/index.ts", `export const a = ${line};\n`);
    fails(lint(), /what it declares/);
  }
  put("core/src/a/index.ts", 'export const a = r.modules.get(name) ?? r.holder("apps_host");\n');
  assert.ok(lint().ok);
  reset();
});

test("core code takes an advisory lock through store/locks.ts", () => {
  const lint = () => run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", "core/src"]);
  // The planted lines are split so this file holds none itself.
  put("core/src/a/index.ts", `export const q = "select pg_advisory_xact_lock(${"hashtext"}('core.tasks.number:' || $1))";\n`);
  fails(lint(), /store\/locks\.ts/);
  // A key passed as a parameter is the same lock written another way.
  put("core/src/a/index.ts", "export const q = `select pg_try_advisory_xact_lock(hashtextextended($1, 0))`;\n");
  fails(lint(), /store\/locks\.ts/);
  put("core/src/a/index.ts", "export const q = `select PG_ADVISORY_XACT_LOCK(hashtext('x'))`;\n");
  fails(lint(), /store\/locks\.ts/);
  put("core/src/a/index.ts", "export const a = 1\n");
  put("core/src/store/locks.ts", `export const q = "select pg_advisory_xact_lock(${"hashtext"}('core.tasks.number:' || $1))";\n`);
  assert.ok(lint().ok);
  reset();
});

test("core code writes a task's open or closed status through kinds/sql.ts", () => {
  const lint = () => run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", "core/src"]);
  // The planted lines are split so this file holds none itself.
  put("core/src/a/index.ts", `export const q = "select 1 from core.tasks t where t.${"status"} in ('open', 'waiting_owner')";\n`);
  fails(lint(), /OPEN_TASK/);
  put("core/src/a/index.ts", "export const q = `select 1 from core.tasks t where t.status not in ('done', 'cancelled')`;\n");
  fails(lint(), /OPEN_TASK/);
  put("core/src/a/index.ts", `export const q = "select 1 from core.tasks t where t.${"status"} IN ('waiting_owner', 'open')";\n`);
  fails(lint(), /OPEN_TASK/);
  // Another column that ends in "status", and a status that is no task's, are not a task's open or closed status.
  put("core/src/a/index.ts", "export const q = `select 1 from core.jobs j where j.job_status in ('done', 'archived') or j.status = 'open'`;\n");
  assert.ok(lint().ok);
  reset();
});

test("a module entry's re-export that nothing outside the module imports is dead, however a sibling reaches it", () => {
  const dead = () => run("bun", ["scripts/lint/run.ts"]);
  put("core/src/m/index.ts", "export { used, /* a comment (with parentheses) */ unused } from \"./a.ts\";\n");
  put("core/src/m/a.ts", "export const used = 1;\nexport const unused = 2;\n");
  put("core/src/m/b.ts", "import { unused } from \"./a.ts\";\nexport const b = unused;\n");
  put("core/src/n/index.ts", "import { used } from \"../m/index.ts\";\nexport const n = used;\n");
  git("add", "-A");
  fails(dead(), /core\/src\/m\/index\.ts: unused \(remove it from the entry's export list\)/);
  // A word in a comment is no consumer, an extensionless import is one, and `export *` hides what a module gives out.
  put("core/src/n/index.ts", "// import { unused } from \"../m/index.ts\";\nimport { used } from \"../m/index\";\nexport const n = used;\n");
  git("add", "-A");
  fails(dead(), /core\/src\/m\/index\.ts: unused/);
  assert.doesNotMatch(dead().out, /core\/src\/m\/index\.ts: used/);
  put("core/src/m/index.ts", "export * from \"./a.ts\";\n");
  git("add", "-A");
  fails(dead(), /export \*.*list the names/);
  put("core/src/m/index.ts", "export { used } from \"./a.ts\";\n");
  git("add", "-A");
  assert.doesNotMatch(dead().out, /core\/src\/m\/index\.ts: used/);
  // A test importing an entry's name keeps nothing public alive; a `// test seam: <why>` marker on the export keeps one.
  put("core/test/m.test.ts", "import { unused } from \"../src/m/index.ts\";\nexport const t = unused;\n");
  put("core/src/m/index.ts", "export { used, unused } from \"./a.ts\";\n");
  git("add", "-A");
  fails(dead(), /core\/src\/m\/index\.ts: unused \(remove it from the entry's export list\)/);
  put("core/src/m/index.ts", "export { used } from \"./a.ts\";\nexport { unused } from \"./a.ts\"; // test seam: the real thing needs Docker\n");
  git("add", "-A");
  assert.doesNotMatch(dead().out, /core\/src\/m\/index\.ts: unused/);
  reset();
});

test("the whole tree is judged by the root lint: core and the scripts alike", () => {
  const lint = (dir: string) => run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", dir]);
  put("core/src/a/index.ts", "export const a: any = 1\n");
  fails(lint("core"), /Unexpected `any`/);
  put("scripts/a.ts", "export const a = 1 as number\n");
  fails(lint("scripts"), /\[R:code\.as-at-boundaries\]/);
  reset();
  // The zones inside core that once had their own exemption.
  for (const zone of ["core/modules/ci/template/.github/supply-chain", "core/image/ui-review"]) {
    put(`${zone}/t.ts`, "export const a = 1 as number\n");
    fails(lint(zone), /\[R:code\.as-at-boundaries\]/);
    put(`${zone}/t.ts`, "export const a: any = 1\n");
    fails(lint(zone), /Unexpected `any`/);
    reset();
  }
  // The board's own config (the root one ignores core/web): its casts, `any`, suppressions and TODOs fail too.
  for (const f of ["core/web/.oxlintrc.json", "core/web/oxlint-plugin.mjs", "core/web/legacy-classes.json"]) cpSync(join(real, f), join(dir, f));
  const webLint = (src: string) => { put("core/web/src/t.ts", src); return run("node_modules/.bin/oxlint", ["-c", "core/web/.oxlintrc.json", "core/web/src/t.ts"]); };
  fails(webLint("export const a = 1 as number\n"), /\[R:code\.as-at-boundaries\]/);
  fails(webLint("export const a: any = 1\n"), /Unexpected `any`/);
  fails(webLint("// oxlint-disable-next-line no-debugger\nexport const a = 1\n"), /no-lint-suppress/);
  fails(webLint("// TODO: later\nexport const a = 1\n"), /no-todo-comments/);
  fails(webLint("// @ts-ignore\nexport const a: number = 'x'\n"), /ban-ts-comment/);
  reset();
  put("core/src/b/index.ts", "export const b = 1\n"); put("core/src/b/internal.ts", "export const x = 1\n");
  put("core/src/a/index.ts", "import { x } from '../b/internal.ts'\nexport const a = x\n"); git("add", "-A");
  put("core/src/a/index.ts", "export const a = 1\n"); // the fix is not staged: the staged tree is what is judged
  fails(run("sh", [".githooks/pre-commit"]), /entry-only/);
  reset();
});

test("the hook's core snapshot resolves a workspace member's own dependencies (bun's isolated linker keeps them in its node_modules)", () => {
  put("core/package.json", '{ "scripts": { "check": "test -f sdk/node_modules/dep/index.js" } }\n');
  put("core/sdk/package.json", "{}\n"); put("core/src/a/index.ts", "export const a = 1\n"); git("add", "-A");
  put("core/node_modules/.keep", ""); put("core/sdk/node_modules/dep/index.js", "export {}\n");
  const r = run("sh", [".githooks/pre-commit"], { DATABASE_URL: "postgres://x@127.0.0.1:9/x" });
  assert.ok(r.ok, r.out);
  rmSync(join(dir, "core"), { recursive: true, force: true });
  reset();
});

test("a missing install is refused, never passed", () => {
  put("core/src/a/index.ts", "export const a = 1\n"); git("add", "-A");
  renameSync(join(dir, "node_modules"), join(dir, "modules.away"));
  fails(run("sh", [".githooks/pre-commit"]), /run bun install at the repo root/);
  renameSync(join(dir, "modules.away"), join(dir, "node_modules"));
  reset();
});

test("boundaries: an internal import, a cycle and a test reaching past an entry fail with the fix", () => {
  const boundaries = () => run("bun", ["run", "--silent", "boundaries"]);
  put("core/src/b/index.ts", "export const b = 1\n"); put("core/src/b/internal.ts", "export const x = 1\n");
  put("core/src/a/index.ts", "import { x } from '../b/internal.ts'\nexport const a = x\n");
  fails(boundaries(), /entry-only[\s\S]*\[R:code\.module-entries\]/);
  put("core/src/a/index.ts", "import { b } from '../b/index.ts'\nexport const a = b\n");
  assert.ok(boundaries().ok, "an import through the entry is allowed");
  put("core/src/b/index.ts", "import { a } from '../a/index.ts'\nexport const b = a\n");
  fails(boundaries(), /no-circular/);
  put("core/src/b/index.ts", "export const b = 1\n");
  put("core/test/a.test.ts", "import { x } from '../src/b/internal.ts'\nexport const t = x\n");
  fails(boundaries(), /tests-through-entries[\s\S]*\[R:code\.tests-through-entries\]/);
  reset();
});

test("rule ids: an unknown cited id fails, and the hook runs the check on staged Markdown", () => {
  put("app/src/cite.ts", "// see [R:code.nope]\nexport const c = 1\n");
  fails(run("bun", ["scripts/lint/rule-ids.ts"]), /code\.nope/);
  put("app/src/cite.ts", "export const c = 1\n"); put("docs/x.md", "see [R:code.nope]\n"); git("add", "-A");
  fails(run("sh", [".githooks/pre-commit"]), /code\.nope/);
  reset();
});

test("the UTC rules: host date parts, a zone-less format, a zone-less wall clock and SQLite's now fail in server code", () => {
  const lint = (src: string) => { put("core/src/t.ts", src); return run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", "core/src/t.ts"]); };
  fails(lint("export const a = (d: Date) => d.getHours()\n"), /no-host-date-parts/);
  fails(lint('export const a = (d: Date) => d.toLocaleDateString("en")\n'), /no-zoneless-date-format/);
  fails(lint('export const a = (s: string) => s.replace("T", " ")\n'), /no-zoneless-wall-clock/);
  fails(lint("export const a = \"select datetime('now')\"\n"), /no-sqlite-now/);
  const ok = lint('export const a = (d: Date) => d.toLocaleDateString("en", { timeZone: "UTC" })\n');
  assert.ok(ok.ok, ok.out);
  reset();
});

test("a promise raced against a timer outside proc fails; proc's own deadline passes", () => {
  const lint = (file: string, src: string) => { put(file, src); return run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", file]); };
  // The planted lines are split so this file holds none itself.
  const raced = `export const a = (p: Promise<number>) => Promise.${"race"}([p, new Promise((r) => set${"Timeout"}(r, 10))])\n`;
  fails(lint("core/src/t.ts", raced), /no-race-timeout[\s\S]*within/);
  fails(lint("core/src/t.ts", `export const a = (p: Promise<number>) => Promise.${"race"}([p, Bun.${"sleep"}(10)])\n`), /no-race-timeout/);
  const own = lint("core/src/proc/t.ts", raced);
  assert.ok(own.ok, own.out);
  reset();
});

test("the image policy: a final stage with no upgrade, a stray pin and an expired apt-source marker fail", () => {
  // The check expects the repo's own images to be found: a stand-in set of upgrade-free scratch images.
  put("core/Dockerfile", "FROM scratch\n");
  for (let i = 0; i < 14; i++) put(`core/m${i}/Dockerfile`, "FROM scratch\n");
  const policy = (dockerfile: string) => { put("core/svc/Dockerfile", dockerfile); return run("bun", ["-e", 'await import("./scripts/lint/image-policy.ts"); const { failures } = await import("./scripts/lint/lib.ts"); console.error(failures.join("\\n")); process.exit(failures.length ? 1 : 0)']); };
  const upgraded = "FROM debian:13\nARG SECURITY_REFRESH=unset\nRUN apt-get update && apt-get upgrade -y && apt-get install -y curl";
  const ok = policy(`${upgraded}\n`);
  assert.ok(ok.ok, ok.out);
  fails(policy("FROM debian:13\nCOPY a b\n"), /needs the distro's security upgrade/);
  fails(policy("FROM debian:13\n# no-package-manager: planted\nRUN apt-get install -y curl\n"), /runs a package manager step/);
  const pinned = (marker: string) => `FROM debian:13\nARG SECURITY_REFRESH=unset\n${marker}RUN apt-get update && apt-get upgrade -y && apt-get install -y curl=1.0\n`;
  fails(policy(pinned("")), /pins an OS package/);
  fails(policy(pinned("# apt-source: debian trixie-backports\n# apt-expires: 2020-01-01\n# apt-pins: curl\n")), /expires/);
  // The marker covers the install right below it, not another one.
  fails(policy(`${pinned("# apt-source: debian trixie-backports\n# apt-expires: 2999-01-01\n# apt-pins: curl\n")}RUN apt-get install -y wget=2.0\n`), /pins an OS package/);
  // Only the packages the marker names: another pin in the same install fails.
  fails(policy(pinned("# apt-source: debian trixie-backports\n# apt-expires: 2999-01-01\n# apt-pins: wget\n")), /\(curl\)/);
  const marked = policy(pinned("# apt-source: debian trixie-backports\n# apt-expires: 2999-01-01\n# apt-pins: curl\n"));
  assert.ok(marked.ok, marked.out);
  reset();
});
