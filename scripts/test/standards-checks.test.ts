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
const OLD = "export const old = 1 as number\nexport const oldAny: any = 1\nexport const multi = [\n  1,\n]\n";
const run = (cmd: string, args: string[], env = {}) => { const r = spawnSync(cmd === "bun" ? process.execPath : cmd, args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
const put = (file: string, text: string) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); };
const git = (...a: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a]);
const fails = (r: { ok: boolean; out: string }, message: RegExp) => { assert.equal(r.ok, false, r.out); assert.match(r.out, message); };

before(() => {
  dir = mkdtempSync(join(tmpdir(), "standards-"));
  for (const f of ["lint", ".oxlintrc.json", ".dependency-cruiser.mjs", ".githooks", "package.json", "bun.lock", "bunfig.toml", "scripts/lint/lib.ts", "scripts/lint/new-code-bans.ts", "scripts/lint/rule-ids.ts", "scripts/sync-shared.ts", "docs/conventions-code.md", ".github/ci/areas.json"]) cpSync(join(real, f), join(dir, f), { recursive: true });
  assert.ok(run("bun", ["install", "--frozen-lockfile", "--ignore-scripts", "--silent"]).ok, "the pinned dependencies install");
  put(".gitignore", "node_modules\nmodules.away\n");
  put("app/src/old.ts", OLD);
  git("init", "-q"); git("add", "-A");
  assert.ok(git("commit", "-q", "-m", "base", "--no-verify").ok, "the fixture commits");
});
after(() => rmSync(dir, { recursive: true, force: true }));

// The pre-commit hook's own call: judges the staged lines of an old file that already holds `any` and `as`.
const staged = (line: string) => { put("app/src/old.ts", `${OLD}${line}\n`); git("add", "app/src/old.ts"); return run("bun", ["scripts/lint/new-code-bans.ts", "--staged"]); };
const reset = () => { git("reset", "-q", "--hard"); git("clean", "-fdq"); };

test("new code is judged on its added lines: any, an unmarked as, a ts directive and a suppression fail; old lines and marked casts pass", () => {
  fails(staged("export const a: any = 1"), /Unexpected `any`/);
  fails(staged("export const a = 1 as number"), /\[R:code\.as-at-boundaries\]/);
  fails(staged("// @ts-ignore\nexport const a: number = 'x'"), /ts-ignore/);
  fails(staged(`/*\n * ${"oxlint"}-disable\n */`), /\[R:code\.no-suppressions\]/); // split, so this file holds no directive text itself
  put("app/src/old.ts", OLD.replace("\n]\n", "\n] as number[]\n")); git("add", "app/src/old.ts");
  fails(run("bun", ["scripts/lint/new-code-bans.ts", "--staged"]), /as-at-boundaries/);
  const url = staged(`export const u = "https://example.com/${"eslint"}-disable/guide"`);
  assert.ok(url.ok, url.out); // a string is not a comment
  const ok = staged("// as: parsed by the schema above\nexport const a = 1 as number");
  assert.ok(ok.ok, ok.out);
  reset();
});

test("an added test line that sleeps or skips without a gate fails; a marked pause, an old line and a gate pass", () => {
  // The planted lines are split so this file holds none itself.
  const OLD_TEST = `import { test } from "bun:test";\nawait Bun.${"sleep"}(5);\n`;
  put("app/test/old.test.ts", OLD_TEST); git("add", "-A"); git("commit", "-q", "-m", "old test", "--no-verify");
  const addTest = (line: string) => { put("app/test/old.test.ts", `${OLD_TEST}${line}\n`); git("add", "app/test/old.test.ts"); return run("bun", ["scripts/lint/new-code-bans.ts", "--staged"]); };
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

test("core/ is judged whole by the root lint, and a staged commit is refused by the hook", () => {
  put("core/src/a/index.ts", "export const a: any = 1\n");
  fails(run("node_modules/.bin/oxlint", ["--disable-nested-config", "-c", ".oxlintrc.json", "core"]), /Unexpected `any`/);
  git("add", "-A");
  fails(git("-c", "core.hooksPath=.githooks", "commit", "-m", "x"), /Unexpected `any`/);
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

test("rule ids: an unknown cited id and a restated rule fail, and the hook runs the check on staged Markdown", () => {
  put("app/src/cite.ts", "// see [R:code.nope]\nexport const c = 1\n");
  fails(run("bun", ["scripts/lint/rule-ids.ts"]), /code\.nope/);
  const rule = /^- \*\*\[R:code\.unions-exhaustive\]\*\*\s*(.+)$/m.exec(readFileSync(join(real, "docs/conventions-code.md"), "utf8"))![1]; // as: the match group exists while the rule does
  put("app/src/cite.ts", `// ${rule}\nexport const c = 1\n`);
  fails(run("bun", ["scripts/lint/rule-ids.ts"]), /code\.unions-exhaustive/);
  put("app/src/cite.ts", "export const c = 1\n"); put("docs/x.md", "see [R:code.nope]\n"); git("add", "-A");
  fails(run("sh", [".githooks/pre-commit"]), /code\.nope/);
  reset();
});
