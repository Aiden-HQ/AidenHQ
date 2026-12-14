// Ship's repair check job (recipe/repair.ts) on snapshots as the kernel lays them: the head as the workspace, the base and the
// merge base as trees in the out folder. Generated conflicts are regenerated, a conflicted lockfile is rewritten by its package
// manager, a whitespace-only lockfile change is put back, and a source conflict is left over with nothing kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { goSumOrder, repair } from "../recipe/repair.ts";

// The model's answer when a test reaches a text conflict it isn't about.
const UNSURE = async () => JSON.stringify({ unsure: "the test says so" });

test("ship-repair: generated conflicts regenerated into the files on top of the head; a source conflict is left over", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ship-recipe-"));
  const origin = join(root, "origin");
  const git = (...a: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const put = (p: string, text: string) => { mkdirSync(dirname(join(origin, p)), { recursive: true }); writeFileSync(join(origin, p), text); };
  const regen = () => execFileSync("sh", ["-c", "cat src/*.txt > gen/out.txt"], { cwd: origin });
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  put(".gitattributes", "gen/** linguist-generated\n");
  put("src/a.txt", "a\n");
  put("lock/package-lock.json", '{\n  "lockfileVersion": 3\n}\n');
  mkdirSync(join(origin, "gen"));
  regen();
  git("add", "-A"); git("commit", "-qm", "init");
  const mb = git("rev-parse", "HEAD");
  git("checkout", "-qb", "feature"); put("src/b.txt", "b\n"); regen(); git("add", "-A"); git("commit", "-qm", "b");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-qb", "clash", "main"); put("src/a.txt", "a from the PR\n"); regen(); git("add", "-A"); git("commit", "-qm", "a");
  const clash = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); put("src/a.txt", "a2\n"); regen(); git("add", "-A"); git("commit", "-qm", "a2");
  const base = git("rev-parse", "HEAD");
  // The kernel's layout: a snapshot is the commit's tree, no .git.
  const snap = (sha: string, dir: string) => { mkdirSync(dir, { recursive: true }); execFileSync("sh", ["-c", `git -C "${origin}" archive ${sha} | tar -x -C "${dir}"`]); return dir; };
  const run = (h: string, plan: unknown) => {
    const out = mkdtempSync(join(root, "out-"));
    snap(base, join(out, "base"));
    snap(mb, join(out, "merge_base"));
    return repair(snap(h, mkdtempSync(join(root, "ws-"))), out, { base, merge_base: mb, base_ref: "main", plan: JSON.stringify(plan) }, UNSURE);
  };
  // The generator also re-indents the lockfile: whitespace only, so it is put back.
  const GEN = "cat src/*.txt > gen/out.txt && node -e \"const f='lock/package-lock.json';require('fs').writeFileSync(f, JSON.stringify(JSON.parse(require('fs').readFileSync(f,'utf8')), null, 4))\"";
  const r = await run(head, { globs: ["gen/**", "**/package-lock.json"], commands: [{ dir: ".", cmd: GEN }] });
  assert.deepEqual(r.result, { changed: 2, conflicts: 1 });
  const byPath = Object.fromEntries(r.keep!.entries.map((e) => [e.path, e]));
  assert.deepEqual(Object.keys(byPath).sort(), ["gen/out.txt", "src/a.txt"]);
  assert.equal(Buffer.from(byPath["gen/out.txt"]!.content!, "base64").toString(), "a2\nb\n");
  assert.equal(byPath["src/a.txt"]!.content, undefined, "a blob the base has is named by its sha alone");
  assert.equal(byPath["src/a.txt"]!.sha, git("rev-parse", `${base}:src/a.txt`));
  assert.match(r.keep!.message, /^Merge branch 'main'/);

  // No generator: the generated conflict is the Engineer's too. A source conflict is always.
  assert.deepEqual((await run(head, { globs: ["gen/**"], commands: [] })).result, { leftovers: ["gen/out.txt"], why: "1 generated file(s) conflict with no generator to rewrite them" });
  // The repo's CI regenerates them: the base side is taken and nothing runs.
  const ci = await run(head, { globs: ["gen/**"], commands: [], ci_regenerates: true });
  const gen = ci.keep!.entries.find((e) => e.path === "gen/out.txt");
  assert.equal(gen?.sha, git("rev-parse", `${base}:gen/out.txt`), "the base's own blob");

  assert.deepEqual((await run(clash, { globs: ["gen/**"], commands: [{ dir: ".", cmd: "cat src/*.txt > gen/out.txt" }] })).result, { leftovers: ["src/a.txt"], why: "`src/a.txt`: the model was unsure: the test says so" });
  // A failed generator stops it, with the command's own words.
  assert.match(String(((await run(head, { globs: ["gen/**"], commands: [{ dir: ".", cmd: "echo broken >&2; exit 3" }] })).result as any).failed), /exited 3:\nstderr:\nbroken$/);
  // A long stdout never pushes the error out: stderr and stdout each keep their own tail, together within github's 2,000.
  const loud = String(((await run(head, { globs: ["gen/**"], commands: [{ dir: ".", cmd: "yes progress | head -c 50000; echo the real error >&2; exit 2" }] })).result as any).failed);
  assert.match(loud, /stderr:\nthe real error\nstdout:\n…/);
  assert.ok(loud.length < 2000, String(loud.length));
  // A tool the box doesn't have is said first, plainly (ship holds and suggests the repo's own workflow).
  assert.match(String(((await run(head, { globs: ["gen/**"], commands: [{ dir: ".", cmd: "webrpc-gen-not-here -schema x.ridl" }] })).result as any).failed), /^toolchain missing: webrpc-gen-not-here\n/);
});

test("ship-repair: a conflicted go.sum keeps both sides' lines and no command runs (go.mod stays as merged)", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ship-gosum-"));
  const origin = join(root, "origin");
  const git = (...a: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  writeFileSync(join(origin, "go.sum"), "a v1 h1:a\n");
  git("add", "-A"); git("commit", "-qm", "init");
  const mb = git("rev-parse", "HEAD");
  git("checkout", "-qb", "feature"); writeFileSync(join(origin, "go.sum"), "a v1 h1:a\nb v1 h1:b\n"); git("commit", "-qam", "b");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); writeFileSync(join(origin, "go.sum"), "a v1 h1:a\nc v1 h1:c\n"); git("commit", "-qam", "c");
  const base = git("rev-parse", "HEAD");
  const snap = (sha: string, dir: string) => { mkdirSync(dir, { recursive: true }); execFileSync("sh", ["-c", `git -C "${origin}" archive ${sha} | tar -x -C "${dir}"`]); return dir; };
  const out = mkdtempSync(join(root, "out-"));
  snap(base, join(out, "base")); snap(mb, join(out, "merge_base"));
  const r = await repair(snap(head, mkdtempSync(join(root, "ws-"))), out, { base, merge_base: mb, base_ref: "main", plan: "{}" });
  assert.deepEqual(r.result, { changed: 1, conflicts: 1 });
  assert.equal(Buffer.from(r.keep!.entries[0]!.content!, "base64").toString(), "a v1 h1:a\nb v1 h1:b\nc v1 h1:c\n");
});

test("ship-repair, the repo's CI regenerating: a conflicted lockfile its globs name takes the base's blob and no package manager runs", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ship-cilock-"));
  const origin = join(root, "origin");
  const git = (...a: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  writeFileSync(join(origin, "package-lock.json"), '{ "v": 0 }\n');
  git("add", "-A"); git("commit", "-qm", "init");
  const mb = git("rev-parse", "HEAD");
  git("checkout", "-qb", "feature"); writeFileSync(join(origin, "package-lock.json"), '{ "v": "head" }\n'); git("commit", "-qam", "head");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); writeFileSync(join(origin, "package-lock.json"), '{ "v": "base" }\n'); git("commit", "-qam", "base");
  const base = git("rev-parse", "HEAD");
  const snap = (sha: string, dir: string) => { mkdirSync(dir, { recursive: true }); execFileSync("sh", ["-c", `git -C "${origin}" archive ${sha} | tar -x -C "${dir}"`]); return dir; };
  const out = mkdtempSync(join(root, "out-"));
  snap(base, join(out, "base")); snap(mb, join(out, "merge_base"));
  // No package.json: an npm run here would fail the repair.
  const r = await repair(snap(head, mkdtempSync(join(root, "ws-"))), out, { base, merge_base: mb, base_ref: "main", plan: JSON.stringify({ globs: ["**/package-lock.json"], commands: [], ci_regenerates: true }) });
  assert.deepEqual(r.result, { changed: 1, conflicts: 1 });
  assert.equal(r.keep!.entries[0]!.sha, git("rev-parse", `${base}:package-lock.json`));
});

test("ship-repair: a small text conflict is resolved by one model call per file; unsure, a marker, bad syntax or too many files leave it to the Engineer", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ship-resolve-"));
  const origin = join(root, "origin");
  const git = (...a: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const put = (p: string, text: string) => { mkdirSync(dirname(join(origin, p)), { recursive: true }); writeFileSync(join(origin, p), text); };
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  const files = ["src/calc.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
  for (const f of files) put(f, "export const a = 1;\nexport const b = 2;\n");
  git("add", "-A"); git("commit", "-qm", "init");
  const mb = git("rev-parse", "HEAD");
  git("checkout", "-qb", "one"); put("src/calc.ts", "export const a = 1;\nexport const b = 2;\nexport const fromPr = 3;\n"); git("commit", "-qam", "pr");
  const one = git("rev-parse", "HEAD");
  git("checkout", "-qb", "many", mb); for (const f of files) put(f, "export const a = 1;\nexport const b = 2;\nexport const fromPr = 3;\n"); git("commit", "-qam", "pr many");
  const many = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); for (const f of files) put(f, "export const a = 1;\nexport const b = 2;\nexport const fromMain = 4;\n"); git("commit", "-qam", "main");
  const base = git("rev-parse", "HEAD");
  const snap = (sha: string, dir: string) => { mkdirSync(dir, { recursive: true }); execFileSync("sh", ["-c", `git -C "${origin}" archive ${sha} | tar -x -C "${dir}"`]); return dir; };
  const prompts: string[] = [];
  const run = (h: string, answer: string, plan: unknown = {}) => {
    const out = mkdtempSync(join(root, "out-"));
    snap(base, join(out, "base")); snap(mb, join(out, "merge_base"));
    return repair(snap(h, mkdtempSync(join(root, "ws-"))), out, { base, merge_base: mb, base_ref: "main", plan: JSON.stringify(plan), model: "role:default", intent: "feat: add fromPr" }, async (p) => (prompts.push(p), answer));
  };
  const both = JSON.stringify({ hunks: [{ n: 1, text: "export const fromPr = 3;\nexport const fromMain = 4;\n" }] });
  // The generator runs after the resolution and never sees the model's credential.
  process.env.OPENROUTER_API_KEY = "box-token";
  const ok = await run(one, both, { globs: [], commands: [{ dir: ".", cmd: 'test -z "$OPENROUTER_API_KEY" || exit 9' }] });
  delete process.env.OPENROUTER_API_KEY;
  // Every path the merge changed on top of the head is named (the base's own edits to the other files too).
  assert.deepEqual(ok.result, { changed: 4, conflicts: 1 });
  const e = ok.keep!.entries.find((x) => x.path === "src/calc.ts")!;
  assert.equal(Buffer.from(e.content!, "base64").toString(), "export const a = 1;\nexport const b = 2;\nexport const fromPr = 3;\nexport const fromMain = 4;\n");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /feat: add fromPr/);
  assert.match(prompts[0]!, /OURS \(the pull request's side\):\nDATA-[0-9a-f]+\nexport const fromPr = 3;\n/);

  // A generator that rewrites a resolved file: what lands would not be what the checks passed.
  assert.deepEqual((await run(one, both, { globs: [], commands: [{ dir: ".", cmd: "echo '// stamped' >> src/calc.ts" }] })).result, { leftovers: ["src/calc.ts"], why: "the repo's generators rewrote 1 resolved file(s)" });
  assert.deepEqual((await run(one, JSON.stringify({ unsure: "both sides rename a" }))).result, { leftovers: ["src/calc.ts"], why: "`src/calc.ts`: the model was unsure: both sides rename a" });
  assert.deepEqual((await run(one, JSON.stringify({ hunks: [{ n: 1, text: "<<<<<<< ours\nexport const fromPr = 3;\n" }] }))).result, { leftovers: ["src/calc.ts"], why: "`src/calc.ts`: its resolution of conflict 1 left a conflict marker" });
  assert.deepEqual((await run(one, JSON.stringify({ hunks: [{ n: 1, text: "export const fromPr = 3;\nexport const fromMain = 4;\n}\n" }] }))).result, { leftovers: ["src/calc.ts"], why: "`src/calc.ts`: its resolution doesn't parse" });
  // A resolution that drops a line either side added is the Engineer's, however well it parses.
  assert.deepEqual((await run(one, JSON.stringify({ hunks: [{ n: 1, text: "export const fromPr = 3;\n" }] }))).result, { leftovers: ["src/calc.ts"], why: "`src/calc.ts`: its resolution of conflict 1 dropped a line the THEIRS side changed" });
  assert.deepEqual((await run(one, JSON.stringify({ hunks: [{ n: 1, text: "export const fromMain = 4;\n" }] }))).result, { leftovers: ["src/calc.ts"], why: "`src/calc.ts`: its resolution of conflict 1 dropped a line the OURS side changed" });
  // Indentation is part of a line: the same words moved to another level are not the side's line.
  assert.deepEqual((await run(one, JSON.stringify({ hunks: [{ n: 1, text: "  export const fromPr = 3;\nexport const fromMain = 4;\n" }] }))).result, { leftovers: ["src/calc.ts"], why: "`src/calc.ts`: its resolution of conflict 1 dropped a line the OURS side changed" });
  assert.deepEqual((await run(one, "no json here")).result, { leftovers: ["src/calc.ts"], why: "`src/calc.ts`: its answer isn't JSON" });
  // A failed model call is the Engineer's.
  const out = mkdtempSync(join(root, "out-"));
  snap(base, join(out, "base")); snap(mb, join(out, "merge_base"));
  const failed = await repair(snap(one, mkdtempSync(join(root, "ws-"))), out, { base, merge_base: mb, base_ref: "main", plan: "{}", model: "role:default", intent: "" }, async () => { throw new Error("no OpenRouter key is set for this install"); });
  assert.deepEqual(failed.result, { leftovers: ["src/calc.ts"], why: "the model call failed: `src/calc.ts`: no OpenRouter key is set for this install" });
  const asked = prompts.length;
  assert.deepEqual((await run(many, both)).result, { leftovers: files.slice().sort(), why: "4 files conflict, more than the 3 Ship resolves itself" });
  assert.equal(prompts.length, asked, "no model call past the limits");
});

test("ship-repair: a resolution may not restore a line a side deleted; a JSON answer whose text holds Markdown fences is read whole", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "ship-resolve-"));
  const origin = join(root, "origin");
  const git = (...a: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const put = (p: string, text: string) => { mkdirSync(dirname(join(origin, p)), { recursive: true }); writeFileSync(join(origin, p), text); };
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  put("docs/a.md", "# Title\nThe old sentence.\n");
  git("add", "-A"); git("commit", "-qm", "init");
  const mb = git("rev-parse", "HEAD");
  git("checkout", "-qb", "pr"); put("docs/a.md", "# Title from the PR\n"); git("commit", "-qam", "pr");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); put("docs/a.md", "# Title from main\nThe old sentence.\n"); git("commit", "-qam", "main");
  const base = git("rev-parse", "HEAD");
  const snap = (sha: string, dir: string) => { mkdirSync(dir, { recursive: true }); execFileSync("sh", ["-c", `git -C "${origin}" archive ${sha} | tar -x -C "${dir}"`]); return dir; };
  const run = (answer: string) => {
    const out = mkdtempSync(join(root, "out-"));
    snap(base, join(out, "base")); snap(mb, join(out, "merge_base"));
    return repair(snap(head, mkdtempSync(join(root, "ws-"))), out, { base, merge_base: mb, base_ref: "main", plan: "{}", model: "role:default", intent: "" }, async () => answer);
  };
  const answer = (text: string) => JSON.stringify({ hunks: [{ n: 1, text }] });
  const restored = await run(answer("# Title from the PR\n# Title from main\nThe old sentence.\n"));
  assert.deepEqual(restored.result, { leftovers: ["docs/a.md"], why: "`docs/a.md`: its resolution of conflict 1 restored a line a side deleted" });
  const fenced = "# Title from the PR\n# Title from main\n```sh\nnpm test\n```\n";
  const ok = await run(answer(fenced));
  assert.deepEqual(ok.result, { changed: 1, conflicts: 1 });
  assert.equal(Buffer.from(ok.keep!.entries.find((x) => x.path === "docs/a.md")!.content!, "base64").toString(), fenced);
  assert.deepEqual((await run("```json\n" + answer(fenced) + "\n```")).result, { leftovers: ["docs/a.md"], why: "`docs/a.md`: its answer isn't JSON" });
});
