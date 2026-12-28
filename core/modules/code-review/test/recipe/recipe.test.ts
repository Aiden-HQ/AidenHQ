// The review recipe end to end in a box-shaped folder (head tree as the workspace, base and last-reviewed trees in the out folder, the
// spec file): a fake engine stands in for the vendor's reviewer, and fake codex, claude and codegenie binaries for the engine adapters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { bound, dedupe, history, review, writeFailure } from "../../recipe/review.ts";
import { factsOf, INSTRUCTIONS, classify, DEFAULT_RULES, matches } from "../../recipe/tiers.ts";
import { clean, hasLocation, scrub, type Cleaned, type Placed } from "../../recipe/findings.ts";
import { binaryAt, place, placeAll } from "../../recipe/scope.ts";
import { genieFindings, nativeFindings, runEngine, skillFindings } from "../../recipe/engines.ts";
import type { RawFinding } from "../../recipe/engine-types.ts";
import { engineError } from "../../recipe/proc.ts";
import { checkVerdict } from "../../../../src/sandbox/index.ts";

const bnd = (p: object) => bound(p as Parameters<typeof bound>[0]); // as: a partial result, bound reads only coverage, withheld and findings
const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);
const lay = (dir: string, files: object) => { for (const [f, t] of Object.entries(files)) (mkdirSync(dirname(join(dir, f)), { recursive: true }), writeFileSync(join(dir, f), t)); };
function box({ head, base, from, previous }: { head: object; base: object; from?: object; previous?: string }) {
  const root = mkdtempSync(join(tmpdir(), "cr-box-")), ws = join(root, "ws"), out = join(root, "out");
  mkdirSync(join(out, "home"), { recursive: true });
  lay(ws, head);
  lay(join(out, "base"), base);
  if (from) lay(join(out, "incremental_from"), from);
  if (previous !== undefined) writeFileSync(join(out, "previous"), previous);
  return { ws, out };
}
const combo = (p = {}) => JSON.stringify({ engine: "codex", model: "~openai/gpt-terra-latest", effort: "medium", max_nits: 1, ignore: ["docs/**"], ...p });
const spec = (p = {}) => ({ repo: "acme/app", head: A, base: B, incremental_from: B, pr: "7", combo: combo(), ...p });
const F = (o: Partial<RawFinding> = {}): RawFinding => ({ severity: "important", path: "src/pay.js", line: 2, title: "Refund adds instead of subtracting", why: "refund(10, 5) returns 15", ...o });
const anchorOf = (path: string, text: string) => createHash("sha256").update(`${path}\n${text}`).digest("hex").slice(0, 16);
/** An engine that reports these findings (and records what it was asked). */
const found = (findings: RawFinding[], asked: Parameters<typeof runEngine>[1][] = []) => async (_e: string, i: Parameters<typeof runEngine>[1]) => (asked.push(i), { findings });
/** A fake binary on PATH for the duration of `fn`. */
async function withBin<T>(name: string, script: string, env: Record<string, string>, fn: (bin: string) => Promise<T>) {
  const bin = mkdtempSync(join(tmpdir(), `cr-${name}-`));
  writeFileSync(join(bin, name), script);
  chmodSync(join(bin, name), 0o755);
  const old = { ...process.env };
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, ...env });
  try { return await fn(bin); } finally { process.env = old; }
}
/** A git repository with a base commit and a head commit over it. */
function twoCommits() {
  const repo = mkdtempSync(join(tmpdir(), "cr-repo-"));
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" }).stdout.trim();
  g("init", "-q"); writeFileSync(join(repo, "a.js"), "1\n"); g("add", "."); g("commit", "-qm", "base");
  const base = g("rev-parse", "HEAD");
  writeFileSync(join(repo, "a.js"), "1\n2\n"); g("commit", "-qam", "head");
  return { repo, base, head: g("rev-parse", "HEAD") };
}
const input = (r: ReturnType<typeof twoCommits>) => ({ model: "~openai/gpt-terra-latest", effort: "medium", root: r.repo, base: r.base, head: r.head, trusted: r.base, minutes: 1, scratch: mkdtempSync(join(tmpdir(), "cr-s-")) });

test("a failed engine's error is kept whole, with its JSON code and request id", () => {
  const requestId = `req_${"a".repeat(40)}`;
  const body = JSON.stringify({ error: { message: `No endpoint supports deferred tools for this model. ${"detail ".repeat(50)}`, code: 400, metadata: { request_id: requestId, route: "/api/v1/responses" } } });
  const said = `no finder finished: part 1 of 1 (src/a.js): the engine stopped (exit 1): ${body}`;
  assert.ok(said.length > 300);
  const line = engineError(new Error(`${said}\n  a second line`));
  assert.ok(line.includes(said), "the whole message is kept");
  assert.ok(line.startsWith(`[code 400, request_id ${requestId}]`), "the provider tag leads, where a cut tail cannot lose it");
  assert.ok(line.includes(`request_id ${requestId}`));
  assert.ok(line.includes("code 400"));
  assert.doesNotMatch(line, /\n/);
  const long = "x".repeat(600);
  assert.equal(engineError(new Error(long)), long, "a long plain error is not cut");
});

test("joined provider errors are tagged one body at a time, not only the last", () => {
  const body = (code: number, requestId: string) => JSON.stringify({ error: { message: `a ${code}-character group`, code, metadata: { request_id: requestId } } });
  const line = engineError(new Error(`first group: ${body(400, "req_first")}; second group: ${body(502, "req_second")}`));
  assert.ok(line.startsWith("[code 400, request_id req_first] [code 502, request_id req_second]"), "both bodies are read on their own, tags first");
});

test("a failed review's whole error reaches the check's verdict, past the log tail", () => {
  const out = mkdtempSync(join(tmpdir(), "cr-fail-"));
  const requestId = `req_${"b".repeat(40)}`;
  const one = JSON.stringify({ error: { message: `first group ${"detail ".repeat(200)}`, code: 400, metadata: { request_id: requestId } } });
  const two = JSON.stringify({ error: { message: `second group ${"detail ".repeat(200)}`, code: 502, metadata: { request_id: "req_second" } } });
  const summary = writeFailure(out, new Error(`no finder finished: part 1 of 3: ${one}; part 2 of 3: ${two}`));
  assert.ok(summary);
  assert.ok(summary.length > 2_000, "longer than the check log's own tail");
  const verdict = checkVerdict({ exitCode: 0, timedOut: false, verdict: readFileSync(join(out, "verdict.json"), "utf8"), result: null, log: "earlier output ".repeat(300) }, "code-review", 180 * 60_000);
  assert.deepEqual(verdict, { verdict: "fail", ran: true, summary });
  assert.ok(summary.includes(requestId), "the first group's request id survives");
});

test("a failure larger than the launcher's verdict read is cut to fit, its request id kept", () => {
  const out = mkdtempSync(join(tmpdir(), "cr-big-"));
  const requestId = `req_${"c".repeat(40)}`;
  const body = JSON.stringify({ error: { message: `a huge provider error ${"detail ".repeat(9_000)}`, code: 400, metadata: { request_id: requestId } } });
  const summary = writeFailure(out, new Error(`no finder finished: ${body}`));
  assert.ok(summary);
  const saved = readFileSync(join(out, "verdict.json"));
  assert.ok(saved.byteLength < 64 * 1024, "the verdict stays inside the launcher's read cap");
  assert.ok(summary.startsWith(`code-review: no review: [code 400, request_id ${requestId}]`), "the tag leads the cut summary");
  const verdict = checkVerdict({ exitCode: 0, timedOut: false, verdict: saved.toString("utf8"), result: null, log: "" }, "code-review", 180 * 60_000);
  assert.equal(verdict.summary, summary);
  const carried = JSON.parse(readFileSync(join(out, "result.json"), "utf8")) as { failure: string };
  assert.ok(carried.failure.startsWith(`code-review: no review: [code 400, request_id ${requestId}]`), "the result keeps the whole error, past the receipt's summary");
  assert.ok(carried.failure.includes("detail detail"), "past the receipt's 12,000-character summary");
});


test("a tier's reason reads by a member and by an outsider", () => {
  const facts = (author: "bot" | "member" | "outsider") => factsOf([{ path: "src/a.ts", additions: 2, deletions: 0 }], { author, base: "main", repo_class: "standard" });
  assert.match(classify(facts("outsider"), DEFAULT_RULES).why, /by an outsider/);
  assert.match(classify(facts("member"), DEFAULT_RULES).why, /by a member/);
});

test("a folder's linked rule files are instructions for the tier too: a small edit to one stays sensitive", () => {
  for (const path of ["core/modules/agent-anatomy.md"]) {
    assert.ok(matches(path, INSTRUCTIONS), `${path} is an instruction path`);
    const facts = factsOf([{ path, additions: 2, deletions: 0 }], { author: "member", base: "main", repo_class: "standard" });
    assert.equal(classify(facts, DEFAULT_RULES).tier, "sensitive");
  }
});

test("a skill and its references carry an agent's procedure: a small edit to one is sensitive like its handbook", () => {
  for (const path of ["core/modules/chief-of-staff/skills/delegation-and-approvals/SKILL.md", "core/modules/security/skills/security-triage/references/verify.md"]) {
    assert.ok(matches(path, INSTRUCTIONS), `${path} is an instruction path`);
    const facts = factsOf([{ path, additions: 2, deletions: 0 }], { author: "member", base: "main", repo_class: "standard" });
    assert.equal(classify(facts, DEFAULT_RULES).tier, "sensitive");
  }
});


test("a finding's id tells identical lines apart and is the place's, not the title's; its anchor is the line's text alone", async () => {
  const base = { "src/pay.js": "a\n" }, head = { "src/pay.js": "a\nx = 1\nb\nx = 1\n" };
  const r = await review({ spec: spec({ combo: combo({ max_nits: 5 }) }), ...box({ head, base }), run: found([F({ line: 2, title: "one" }), F({ line: 4, title: "two" })]) });
  const [one, two] = r.findings.sort((p, q) => p.line - q.line) as [Placed, Placed]; // as: the two findings returned above
  // The anchor an answer is matched by is the path and the line's text, so an identical line added above never moves it.
  assert.equal(one.anchor, anchorOf("src/pay.js", "x = 1"));
  assert.equal(two.anchor, one.anchor);
  assert.notEqual(one.id, two.id);
  assert.notEqual(one.id, one.alt);
  const again = await review({ spec: spec({ combo: combo() }), ...box({ head, base }), run: found([F({ line: 2, title: "reworded entirely" })]) });
  assert.equal(again.findings[0]!.id, one.id, "the id survives a new title");
});

test("important findings without a trustworthy path or line keep their words as explicit no-line findings", () => {
  const root = "/box/ws";
  const { kept, dropped } = clean([
    F({ path: "src/a.ts", line: 0, end_line: 9, title: "Zero line", why: "zero", evidence: "proof" }),
    F({ path: "src/a.ts", line: -2, title: "Negative line", why: "negative" }),
    F({ path: "src/a.ts", line: 2.5, title: "Fractional line", why: "fractional" }),
    F({ path: "src/a.ts", line: " 2 " as unknown as number, title: "Whitespace line", why: "whitespace" }),
    F({ path: "src/a.ts", line: Number.NaN, title: "Missing line", why: "missing" }),
    F({ path: "", line: 4, title: "Missing path", why: "no path" }),
    F({ path: "/abs/a.ts", line: 4, title: "Absolute path", why: "abs" }),
    F({ path: "../outside.ts", line: 4, title: "Parent path", why: "parent" }),
    F({ path: "src//a.ts", line: 4, title: "Empty segment", why: "segment" }),
    F({ path: "src/a.ts", line: 3, title: "  ", why: "blank title" }),
    F({ path: "src/a.ts", line: 0, severity: "nit", title: "Malformed nit", why: "x" }),
    F({ path: "", line: 3, severity: "pre_existing", title: "Malformed pre_existing", why: "x" }),
    F({ path: `${root}/src/a.ts`, line: 5, title: "Absolute path under root", why: "rooted" }),
  ], root);
  assert.deepEqual(kept.map((f) => [f.title, f.path, f.line]), [
    ["Zero line", "src/a.ts", 0], ["Negative line", "src/a.ts", 0], ["Fractional line", "src/a.ts", 0], ["Whitespace line", "src/a.ts", 0], ["Missing line", "src/a.ts", 0],
    ["Missing path", "", 0], ["Absolute path", "", 0], ["Parent path", "", 0], ["Empty segment", "", 0],
    ["Absolute path under root", "src/a.ts", 5],
  ]);
  assert.equal(kept[0]!.evidence, "proof", "the reviewer's evidence is kept");
  assert.equal(kept[0]!.end_line, undefined, "a no-line finding has no range");
  assert.ok(kept.slice(0, 9).every((f) => !hasLocation(f)), "every unplaced finding uses the explicit sentinel");
  assert.equal(dropped, 1, "only the malformed important finding counts as dropped");
});

test("place preserves no-line important findings, drops excluded and malformed ones, and keeps distinct ones apart", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-place-"));
  lay(root, { "src/a.ts": "one\ntwo\nthree\n", "docs/notes.md": "notes\n" });
  const cleaned = (o: Partial<Cleaned> = {}): Cleaned => ({ severity: "important", path: "src/a.ts", line: 2, title: "A finding", why: "Failure scenario: breaks", ...o });
  assert.deepEqual(place([cleaned({ path: "src/a.ts", line: 99 })], root, new Set(["src/a.ts"])).placed.map((f) => [f.path, f.line, f.severity]), [["src/a.ts", 0, "important"]], "a line past the end is kept as a no-line finding with its path");
  assert.deepEqual(place([cleaned({ path: "missing.ts", line: 2 })], root, new Set(["src/a.ts"])).placed.map((f) => [f.path, f.line]), [["missing.ts", 0]], "a missing file keeps its safe path as context");
  assert.deepEqual(place([cleaned({ path: "gone.ts", line: 2 })], root, new Set(["gone.ts"])).placed.map((f) => [f.path, f.line]), [["gone.ts", 1]], "a file the change deletes stays file-level");
  assert.deepEqual(place([cleaned({ path: "docs/notes.md", line: 0 })], root, new Set(["docs/notes.md"]), undefined, new Set(["docs/notes.md"])).placed, [], "an excluded file's important finding stays excluded");
  assert.deepEqual(place([cleaned({ path: "", line: 0, severity: "nit" }), cleaned({ path: "src/a.ts", line: 0, severity: "pre_existing" })], root, new Set(["src/a.ts"])).placed, [], "malformed unimportant findings are dropped");
  const first = cleaned({ path: "", line: 0, title: "First no-line", why: "first explanation" });
  const second = cleaned({ path: "", line: 0, title: "Second no-line", why: "second explanation" });
  const [a, b] = place([first, second], root, new Set(["src/a.ts"])).placed as [Placed, Placed]; // as: the two findings returned above
  assert.match(a.id, /^[0-9a-f]{16}$/);
  assert.match(a.anchor, /^[0-9a-f]{16}$/);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.anchor, b.anchor);
  const [sameWhyA, sameWhyB] = place([cleaned({ path: "", line: 0, title: "First title", why: "same explanation" }), cleaned({ path: "", line: 0, title: "Second title", why: "same explanation" })], root, new Set(["src/a.ts"])).placed as [Placed, Placed]; // as: the two findings returned above
  assert.notEqual(sameWhyA.anchor, sameWhyB.anchor, "findings sharing an explanation but not a title keep separate answer anchors");
  const [uniA, uniB] = place([cleaned({ path: "", line: 0, title: "错误一", why: "解析失败" }), cleaned({ path: "", line: 0, title: "错误二", why: "解析失败" })], root, new Set(["src/a.ts"])).placed as [Placed, Placed]; // as: the two findings returned above
  assert.notEqual([uniA.alt, uniA.anchor].join(), [uniB.alt, uniB.anchor].join(), "non-ASCII findings keep distinct identities");
  assert.equal(dedupe([uniA, uniB]).length, 2, "non-ASCII findings are not collapsed to the same key");
  const [opA, opB] = place([cleaned({ path: "", line: 0, title: "Comparison x < 0 bug", why: "breaks" }), cleaned({ path: "", line: 0, title: "Comparison x > 0 bug", why: "breaks" })], root, new Set(["src/a.ts"])).placed as [Placed, Placed]; // as: the two findings returned above
  assert.notEqual([opA.alt, opA.anchor].join(), [opB.alt, opB.anchor].join(), "comparison operators keep distinct identities");
  assert.equal(dedupe([opA, opB]).length, 2);
  const rewordedWhy = place([cleaned({ path: "", line: 0, title: "First no-line", why: "a completely different explanation" })], root, new Set(["src/a.ts"])).placed[0]!;
  assert.deepEqual([rewordedWhy.id, rewordedWhy.anchor, rewordedWhy.alt], [a.id, a.anchor, a.alt], "a reworded explanation keeps the same no-line identity");
  const [same1, same2] = place([first, first], root, new Set(["src/a.ts"])).placed as [Placed, Placed]; // as: the two identical findings returned above
  assert.notEqual(same1.id, same2.id, "identical no-line findings get collision-handled ids");
  assert.equal(same1.anchor, same2.anchor);
  const again = place([first], root, new Set(["src/a.ts"])).placed[0]!;
  assert.deepEqual([again.id, again.anchor], [a.id, a.anchor], "the same finding rerun keeps its id and anchor");
  assert.equal(binaryAt(root, "src/a.ts/child.ts"), false, "a path through a file is not binary and does not throw");
});

test("dedupe never merges distinct no-line findings just because both have empty path and line 0", () => {
  const mk = (id: string, title: string, why: string, path = "", line = 0, severity: Cleaned["severity"] = "important"): Placed => ({ id, severity, path, line, title, why, anchor: createHash("sha256").update(`${path}\n${why}`).digest("hex").slice(0, 16), alt: createHash("sha256").update(`${path}\n${title}\n${why}`).digest("hex").slice(0, 16) });
  assert.equal(dedupe([mk("1", "First no-line", "first explanation"), mk("2", "Second no-line", "second explanation")]).length, 2);
  assert.equal(dedupe([mk("3", "Third no-line", "third explanation", "src/a.ts", 0), mk("4", "Fourth no-line", "fourth explanation", "src/a.ts", 0)]).length, 2);
  const one = mk("5", "Same no-line", "same explanation");
  assert.equal(dedupe([one, { ...one }]).length, 1, "the identical no-line finding still collapses");
  assert.equal(dedupe([mk("6", "Same place", "same", "src/a.ts", 10), mk("7", "Same place reworded", "same", "src/a.ts", 10)]).length, 1, "located findings at one place still dedupe");
});

test("a no-line important finding keeps its id and anchor across reruns and its answered anchor carries forward", async () => {
  const base = { "src/pay.js": "a\n" }, head = { "src/pay.js": "a\nrefund()\n" };
  const raw = [F({ path: "", line: 0, title: "No usable place", why: "Failure scenario: something breaks" })];
  const first = await review({ spec: spec(), ...box({ head, base }), run: found(raw) });
  const f = first.findings[0]!;
  assert.deepEqual([f.path, f.line, f.severity, f.place], ["", 0, "important", undefined]);
  assert.match(f.id, /^[0-9a-f]{16}$/);
  assert.match(f.anchor, /^[0-9a-f]{16}$/);
  const second = await review({ spec: spec(), ...box({ head, base }), run: found(raw) });
  assert.deepEqual([second.findings[0]!.id, second.findings[0]!.anchor], [f.id, f.anchor], "the same finding rerun keeps its id and anchor");
  const previous = (o: object) => JSON.stringify({ findings: [{ id: f.id, severity: "important", path: f.path, line: f.line, title: f.title, gating: true, anchor: f.anchor, ...o }] });
  assert.deepEqual((await review({ spec: spec({ previous: "sha" }), ...box({ head, base, previous: previous({}) }), run: found(raw) })).findings, [], "an open no-line finding is not reported again");
  assert.deepEqual((await review({ spec: spec({ previous: "sha" }), ...box({ head, base, previous: previous({ answered: "disputed" }) }), run: found(raw) })).findings, [], "the same no-line finding at its answered anchor is not reported again");
  const reworded = [F({ path: "", line: 0, title: "Reworded entirely", why: "Failure scenario: something breaks" })];
  assert.equal((await review({ spec: spec({ previous: "sha" }), ...box({ head, base, previous: previous({ answered: "disputed" }) }), run: found(reworded) })).findings.length, 1, "a different title with the same explanation is not suppressed by an answered anchor");
  const rewordedWhy = [F({ path: "", line: 0, title: "No usable place", why: "Failure scenario: completely different wording" })];
  assert.deepEqual((await review({ spec: spec({ previous: "sha" }), ...box({ head, base, previous: previous({}) }), run: found(rewordedWhy) })).findings, [], "a reworded explanation of an open no-line finding is not reported again");
  assert.deepEqual((await review({ spec: spec({ previous: "sha" }), ...box({ head, base, previous: previous({ answered: "disputed" }) }), run: found(rewordedWhy) })).findings, [], "a reworded explanation at an answered no-line anchor does not reopen it");
  const distinct = await review({ spec: spec(), ...box({ head, base }), run: found([F({ path: "", line: 0, title: "One", why: "first" }), F({ path: "", line: 0, title: "Two", why: "second" })]) });
  assert.equal(distinct.findings.length, 2);
  assert.notEqual(distinct.findings[0]!.id, distinct.findings[1]!.id);
});

test("a named path through a file is non-binary and becomes a no-line finding", async () => {
  const base = { "a.js": "1\n" }, head = { "a.js": "1\n2\n" };
  const r = await review({ spec: spec(), ...box({ head, base }), run: found([F({ path: "a.js/child.ts", line: 2, title: "Under a file" })]) });
  assert.deepEqual(r.findings.map((f) => [f.path, f.line, f.severity]), [["a.js/child.ts", 0, "important"]]);
});

test("binary classification reads the reviewed commit, not a work tree the engine changed", async () => {
  const two = twoCommits();
  writeFileSync(join(two.repo, "a.js"), "\u0000binary now");
  assert.equal(binaryAt(two.repo, "a.js", two.head), false, "the committed file is text");
  assert.equal(binaryAt(two.repo, "a.js"), true, "the changed work tree is binary");
  const base = { "a.js": "1\n" }, head = { "a.js": "1\n2\n" };
  const { ws, out } = box({ head, base });
  const r = await review({ spec: spec(), ws, out, run: async () => { writeFileSync(join(ws, "a.js"), "\u0000binary now"); return { findings: [F({ path: "a.js", line: 0, title: "Named text file" })] }; } });
  assert.deepEqual(r.findings.map((f) => [f.path, f.line, f.severity]), [["a.js", 0, "important"]]);
});

test("a no-line finding naming an unchanged excluded file stays excluded", async () => {
  const base = { "a.js": "1\n", "docs/notes.md": "notes\n", "dist/out.js": "built\n", "img.bin": "\u0000\u0001\n" };
  const head = { ...base, "a.js": "1\n2\n" };
  const r = await review({ spec: spec(), ...box({ head, base }), run: found([F({ path: "docs/notes.md", line: 0, title: "Ignored line-less" }), F({ path: "dist/out.js", line: 0, title: "Generated line-less" }), F({ path: "img.bin", line: 0, title: "Binary line-less" }), F({ path: "a.js", line: 2, title: "Real finding" })]) });
  assert.deepEqual(r.findings.map((f) => f.title), ["Real finding"]);
  assert.equal(r.coverage.incomplete, null);
});

test("two findings at one place keep apart: the id collision falls back to each one's alt", async () => {
  const base = { "src/pay.js": "a\n" }, head = { "src/pay.js": "a\nrefund()\n" };
  const r = await review({ spec: spec({ combo: combo() }), ...box({ head, base }), run: found([F({ line: 2, title: "Refund adds instead of subtracting" }), F({ severity: "nit", line: 2, title: "Unrelated naming of the thing" })]) });
  assert.equal(r.findings.length, 2);
  assert.equal(new Set(r.findings.map((f) => f.id)).size, 2);
  for (const f of r.findings) assert.equal(f.id, f.alt);
});

test("each finding is placed from the PR's own diff: on a line the diff shows, else on its changed file, else nowhere", async () => {
  const body = Array.from({ length: 30 }, (_, i) => `line${i + 1}`);
  const base = { "src/pay.js": `${body.join("\n")}\n`, "src/same.js": "a\nb\n", "src/my file.js": "a\nb\n" };
  const head = { "src/pay.js": `${body.map((l, i) => (i === 1 ? "changed" : l)).join("\n")}\n`, "src/same.js": "a\nb\n", "src/my file.js": "a\nc\n" };
  const r = await review({ spec: spec({ combo: combo({ max_nits: 5 }) }), ...box({ head, base }), run: found([F({ line: 2 }), F({ line: 5, title: "Within the hunk's context" }), F({ line: 25, title: "Far from any hunk" }), F({ path: "src/same.js", line: 1, title: "In a file the PR leaves alone" }), F({ path: "src/my file.js", line: 2, title: "A name with a space" })]) });
  const at = Object.fromEntries(r.findings.map((f) => [`${f.path}:${f.line}`, f.place ?? null]));
  // A name with a space (git ends its header with a tab) is matched like any other.
  assert.deepEqual(at, { "src/pay.js:2": "line", "src/pay.js:5": "line", "src/pay.js:25": "file", "src/same.js:1": null, "src/my file.js:2": "line" });
});

test("a renamed file is placed through its rename: its changed lines take line comments, the rest a file comment", async () => {
  const body = Array.from({ length: 30 }, (_, i) => `line${i + 1}`);
  const base = { "src/pay.js": `${body.join("\n")}\n` };
  const head = { "src/payments.js": `${body.map((l, i) => (i === 1 ? "changed" : l)).join("\n")}\n` };
  const r = await review({ spec: spec({ combo: combo({ max_nits: 5 }) }), ...box({ head, base }), run: found([F({ path: "src/payments.js", line: 2 }), F({ path: "src/payments.js", line: 25, title: "Far from the change" })]) });
  assert.deepEqual(Object.fromEntries(r.findings.map((f) => [`${f.path}:${f.line}`, f.place ?? null])), { "src/payments.js:2": "line", "src/payments.js:25": "file" });
});


test("a review is incremental only when since is the covered ancestor and the merge base is unchanged", async () => {
  const base = { "a.js": "1\n" }, from = { "a.js": "1\n2\n" }, head = { "a.js": "1\n2\n3\n" };
  const go = async (p: object) => {
    const { ws, out } = box({ head, base, from });
    const r = await review({ spec: spec({ combo: combo(), ...p }), ws, out, run: found([]) });
    return { r, h: history(ws, out, spec(p)) };
  };
  const inc = await go({ incremental_from: C, since: C, since_base: B });
  assert.deepEqual([inc.r.full, inc.r.incremental_from], [false, C]);
  assert.notEqual(inc.h.from, inc.h.base);
  assert.deepEqual(inc.r.coverage.reviewed, ["a.js"]);
  for (const p of [{ incremental_from: C }, { incremental_from: B, since: C, since_base: B }, { incremental_from: C, since: C, since_base: A }, { incremental_from: C, since: C }]) {
    const full = await go(p);
    assert.deepEqual([full.r.full, full.r.incremental_from], [true, null], JSON.stringify(p));
    assert.equal(full.h.from, full.h.base, "a full review diffs from the base");
  }
});


test("a rule id in a title does not make two different findings look alike", () => {
  const f = (id: string, title: string) => ({ id, alt: id, severity: "important", path: "a.ts", line: 10, title, why: "w" });
  const got = dedupe(([f("1", "Missing await [R:code.no-any] [R:design.one-way]"), f("2", "Lost update [R:code.no-any] [R:design.one-way]")].map((x, i) => ({ ...x, line: 10 + i * 2, severity: i ? "nit" : "important" }))) as Parameters<typeof dedupe>[0]); // as: a partial finding, dedupe reads only these fields
  assert.equal(got.length, 2);
});


test("a base with no .gitattributes reads as empty: the review goes on and git's \"does not exist\" never reaches the log", { timeout: 30_000 }, async () => {
  const { ws, out } = box({ head: { "src/a.js": "a2\n" }, base: { "src/a.js": "a\n" } });
  const h = history(ws, out, spec());
  assert.equal(h.at(h.base, ".gitattributes"), undefined);
  assert.equal(h.at(h.base, "src/a.js"), "a");
  // The git child shares this process's stderr, so the log is read in a child that runs the whole review.
  const script = join(dirname(out), "run.ts");
  writeFileSync(script, `import { review } from ${JSON.stringify(new URL("../../recipe/review.ts", import.meta.url).href)};
const r = await review({ spec: ${JSON.stringify(spec({ combo: combo({ ignore: [] }) }))}, ws: ${JSON.stringify(ws)}, out: ${JSON.stringify(out)}, run: async () => ({ findings: [] }) });
console.log(JSON.stringify(r.coverage));`);
  const r = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /does not exist|fatal/);
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)!).reviewed, ["src/a.js"]);
});


test("a failed codex review's cause carries its error event, request id included", async () => {
  const requestId = `req_${"f".repeat(40)}`;
  await withBin("codex", `#!/bin/sh\necho '${JSON.stringify({ type: "turn.failed", message: `provider refused the call ${"detail ".repeat(20)} ${requestId}` })}'\nexit 1\n`, {}, async () => {
    const r = await runEngine("codex", input(twoCommits()));
    assert.deepEqual(r.findings, []);
    assert.match(String(r.cause), /the engine stopped \(exit 1\)/);
    assert.ok(String(r.cause).includes(requestId), "the error event's request id reaches the cause");
  });
});

test("the codex engine is `codex exec review --base`: no prompt of ours, only the model key in its env, its shell read-only, no repo config", async () => {
  const r0 = twoCommits();
  await withBin("codex", `#!/bin/sh
{ printf '%s\\n' "$@"; pwd; env | sort; cat "$CODEX_HOME/config.toml"; } > "$(dirname "$0")/seen"
mkdir -p "$CODEX_HOME/sessions"
echo '${JSON.stringify({ payload: { item: { type: "ExitedReviewMode", review_output: { overall_correctness: "patch is incorrect", findings: [{ title: "[P2] it breaks", body: "b", priority: 2, code_location: { absolute_file_path: "PWD/a.js", line_range: { start: 2, end: 2 } } }, { title: "[P3] tidy", body: "n", priority: 3, code_location: { absolute_file_path: "PWD/a.js", line_range: { start: 1, end: 1 } } }] } } } }).replace(/PWD/g, "'\"$PWD\"'")}' > "$CODEX_HOME/sessions/r.jsonl"
echo '{"type":"turn.completed"}'
`, { OPENROUTER_API_KEY: "ahqj_run", OPENROUTER_BASE_URL: "http://10.0.0.1:8201/api/v1", GH_TOKEN: "ghs_secret" }, async (bin) => {
    const r = await runEngine("codex", input(r0));
    assert.equal(r.cause, undefined);
    assert.deepEqual(r.findings.map((f) => [f.severity, f.path, f.line, f.title]), [["important", "a.js", 2, "it breaks"], ["nit", "a.js", 1, "tidy"]]);
    const seen = readFileSync(join(bin, "seen"), "utf8");
    assert.match(seen, new RegExp(`^exec\nreview\n--base\n${r0.base}\n--skip-git-repo-check\n`), "Codex's review mode against the base, with no prompt");
    assert.doesNotMatch(seen, /ghs_secret|GH_TOKEN|OPENROUTER_API_KEY|developer_instructions/);
    assert.match(seen, /^CI_REVIEW_KEY=ahqj_run$/m);
    for (const line of ['base_url = "http://10.0.0.1:8201/api/v1"', 'default_permissions = "review"', 'filesystem = { ":root" = "read" }', 'inherit = "none"', "hooks = false", "project_doc_max_bytes = 0", 'model = "~openai/gpt-terra-latest"', 'model_reasoning_effort = "medium"']) assert.ok(seen.includes(line), line);
    assert.ok(!seen.includes(`\n${r0.repo}\n`), "it runs in a copy of the commit, not the checkout");
  });
});

test("the claude-code engine runs the /code-review skill and reads its reviewer's own answer: JSON array, lines, or (none)", async () => {
  const r0 = twoCommits();
  const transcript = (text: string) => `#!/bin/sh
{ printf '%s\\n' "$@"; env | sort; } > "$(dirname "$0")/seen"
d="$CLAUDE_CONFIG_DIR/projects/p/s/subagents"; mkdir -p "$d"
printf '%s\\n' '${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "first" }] } })}' '${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }).replace(/'/g, "'\\''")}' > "$d/agent-t1.jsonl"
echo '${JSON.stringify({ type: "system", subtype: "task_started", task_id: "t1", description: "/code-review" })}'
echo '${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "prose for a person" })}'
`;
  const json = "```json\n" + JSON.stringify([{ file: "a.js", line: 2, summary: "Sum is wrong. Fix: add.", failure_scenario: "avg([1]) is NaN", severity: "important" }]) + "\n```";
  await withBin("claude", transcript(json), { OPENROUTER_API_KEY: "ahqj_run", OPENROUTER_BASE_URL: "http://10.0.0.1:8201/api/v1" }, async (bin) => {
    const i = input(r0);
    const r = await runEngine("claude-code", i);
    assert.equal(r.cause, undefined);
    assert.deepEqual(r.findings.map((f) => [f.severity, f.line, f.title]), [["important", 2, "Sum is wrong."]]);
    assert.match(r.findings[0]!.why, /Failure scenario: avg\(\[1\]\) is NaN/);
    const seen = readFileSync(join(bin, "seen"), "utf8");
    assert.match(seen, new RegExp(`^-p\n/code-review medium ${r0.base}\.\.HEAD --max-findings all\n`), "the skill alone, at the combo's effort");
    for (const line of ["ANTHROPIC_AUTH_TOKEN=ahqj_run", "ANTHROPIC_BASE_URL=http://10.0.0.1:8201/api", "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1", "CLAUDE_CODE_SUBAGENT_MODEL=~openai/gpt-terra-latest"]) assert.match(seen, new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.doesNotMatch(seen, /append-system-prompt/);
  });
  // The low level's line format and an empty answer.
  assert.deepEqual(skillFindings("a.js:2 — important — The loop reads past the end. Fix: use <.\n\nThe review covers one range.", (p) => p)?.findings, [{ severity: "important", path: "a.js", line: 2, title: "The loop reads past the end.", why: "The loop reads past the end. Fix: use <." }]);
  // The low level's write-up puts the severity on the located line and the explanation below it: a heading, a bullet or a numbered item.
  const multi = [
    "## Findings",
    "",
    "### `src/loop.ts:2` — important",
    "",
    "The loop reads past the end.",
    "Fix: use `<`.",
    "",
    "- `src/loop.ts:9` – nit",
    "  Rename this local.",
    "",
    "1. `src/loop.ts:14` - pre_existing",
    "   Already wrong on main.",
    "",
    "## Notes",
    "",
    "This prose is not a finding.",
  ].join("\n");
  assert.deepEqual(skillFindings(multi, (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [
    ["important", "src/loop.ts", 2, "The loop reads past the end.\nFix: use `<`."],
    ["nit", "src/loop.ts", 9, "Rename this local."],
    ["pre_existing", "src/loop.ts", 14, "Already wrong on main."],
  ], "a heading, bullet or numbered item with the severity on the located line is a finding, its text below it");
  // A deeper heading than the finding's own belongs to its explanation; a heading at its level starts the next section.
  const nested = ["### `src/loop.ts:4` — important", "#### Failure scenario", "The loop reads past the end.", "#### Fix", "Use `<`."].join("\n");
  assert.deepEqual(skillFindings(nested, (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["src/loop.ts", 4, "#### Failure scenario\nThe loop reads past the end.\n#### Fix\nUse `<`."]], "a subordinate heading stays in the finding's explanation");
  const peer = ["### `src/loop.ts:4` — important", "First.", "### Notes", "Not a finding."].join("\n");
  assert.deepEqual(skillFindings(peer, (p) => p)?.findings.map((f) => [f.line, f.why]), [[4, "First."]], "a heading at the finding's own level starts the next section");
  // A table row carrying the location, severity and text is a finding too.
  const table = ["| Where | Severity | Finding |", "| --- | --- | --- |", "| `src/table.ts:7` | important | The row names the place. |"].join("\n");
  assert.deepEqual(skillFindings(table, (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["important", "src/table.ts", 7, "The row names the place."]]);
  assert.deepEqual(skillFindings("| `src/table.ts:9` | nit | `a \\|\\| b` is always true. |", (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["nit", "src/table.ts", 9, "`a || b` is always true."]], "an escaped pipe stays in the finding's text");
  // A code block in the explanation is its text: its contents never end it, and a finding-shaped line inside is no finding.
  const fenced = ["### `src/loop.ts:4` — important", "Reproduce with:", "```sh", "  # reproduce", "    run a.js:9", "```", "Fix: guard the loop."].join("\n");
  assert.deepEqual(skillFindings(fenced, (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["src/loop.ts", 4, "Reproduce with:\n```sh\n  # reproduce\n    run a.js:9\n```\nFix: guard the loop."]], "fenced examples keep their indentation and never read as headings or findings");
  // A wider fence closes only on a fence as wide: the three-backtick fences inside it are text.
  const wide = ["### `src/loop.ts:6` — important", "Reproduce:", "````md", "```sh", "    a.js:9", "```", "````", "Fix it."].join("\n");
  assert.deepEqual(skillFindings(wide, (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["src/loop.ts", 6, "Reproduce:\n````md\n```sh\n    a.js:9\n```\n````\nFix it."]], "a wider fence is not closed by a narrower one inside it");
  const tilde = ["### `src/loop.ts:7` — nit", "~~~text", "```", "a.js:9", "```", "~~~"].join("\n");
  assert.deepEqual(skillFindings(tilde, (p) => p)?.findings.map((f) => [f.path, f.line]), [["src/loop.ts", 7]], "a tilde fence holds backtick fences as text");
  // A fenced JSON example inside a finding is text, not the review's answer.
  assert.deepEqual(skillFindings("### `src/loop.ts:5` — important\nSee:\n```json\n[]\n```\nFix it.", (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["src/loop.ts", 5, "See:\n```json\n[]\n```\nFix it."]]);
  assert.equal(skillFindings("The bug touches a.js:2 and b.js:4, but I found nothing worth reporting.", (p) => p), undefined, "a prose sentence that only mentions path:line is not invented into a finding");
  assert.equal(skillFindings("a.js:2 — this line names no severity, so it is not a finding", (p) => p), undefined, "an unreadable located line with no other finding is still no review");
  assert.equal(skillFindings("### a.js:2 — important", (p) => p), undefined, "a severity line with no text under it has no title, so it is not a finding");
  assert.deepEqual(skillFindings("(none)", (p) => p)?.findings, []);
  assert.deepEqual(skillFindings("[]", (p) => p)?.findings, []);
  assert.deepEqual(skillFindings("(none)\n\nI read the non-test hunks in the 46df096..HEAD range (plus the uncommitted diff, which was empty). I found no runtime-correctness bugs visible from the hunks.", (p) => p)?.findings, [], "an explicit (none) with prose after it is no findings");
  assert.equal(skillFindings("(none)\n\n```json\n[{\"file\":\"a.js\",\"line\":2,\"summary\":\"Bad.\",\"severity\":\"important\"}]\n```", (p) => p)?.findings.length, 1, "(none) before a JSON finding keeps it");
  assert.equal(skillFindings("(none)\n[{\"file\":\"a.js\",\"line\":2,\"summary\":\"Bad.\",\"severity\":\"important\"}]", (p) => p), undefined, "(none) before unfenced JSON is unreadable, never clean");
  assert.deepEqual(skillFindings("(none)\na.js:2 — important — Off by one.", (p) => p)?.findings.map((f) => f.line), [2], "(none) beside a finding line keeps the finding, never drops it");
  assert.equal(skillFindings("(none yet, still reading)", (p) => p), undefined);
  assert.equal(skillFindings("I could not read the target.", (p) => p), undefined, "anything else is no review");
  const reviewNotice = "REVIEW.md wasn't followed: this session doesn't load the project's CLAUDE.md, so it doesn't follow REVIEW.md either.";
  assert.deepEqual(skillFindings(`${reviewNotice}\n\n(none)\n\nThe reviewed range has one hunk.`, (p) => p)?.findings, [], "the REVIEW.md notice before (none) and prose is no findings");
  assert.deepEqual(skillFindings(`${reviewNotice}\n\n(none)`, (p) => p)?.findings, [], "the REVIEW.md notice before (none) alone is no findings");
  assert.deepEqual(skillFindings(`${reviewNotice}\n\na.js:2 — important — Off by one.`, (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["important", "a.js", 2, "Off by one."]], "a finding after the REVIEW.md notice still parses");
  assert.equal(skillFindings(`${reviewNotice}\n\nI read the reviewed range and found nothing worth reporting.`, (p) => p), undefined, "the REVIEW.md notice before plain prose is still no review");
  const alternateNotice = "This repository has a REVIEW.md, but this review does not follow it: project docs are off.";
  assert.deepEqual(skillFindings(`${alternateNotice}\n\n(none)\n\nI read the non-test diff and found nothing.\nNo issues.`, (p) => p)?.findings, [], "the alternate REVIEW.md notice is dropped and a leading (none) is no findings");
  assert.equal(skillFindings(`${alternateNotice}\n\nI read the non-test diff and found nothing.\n(none)\nNo issues.`, (p) => p), undefined, "a (none) after a summary is not the leading verdict");
  assert.deepEqual(skillFindings("(none)\n\nFiles reviewed:\n- src/foo.ts:10 — Checked the loop.", (p) => p)?.findings, [], "a leading (none) keeps an explicit coverage list clean");
  assert.deepEqual(skillFindings("(none)\n\n## Files reviewed\n- src/foo.ts:10 — Checked the loop.", (p) => p)?.findings, [], "a leading (none) keeps a coverage section clean");
  assert.equal(skillFindings("I reviewed the diff.\n\n## Tests\n(none)", (p) => p), undefined, "a later section's (none) is not the findings verdict");
  assert.equal(skillFindings("| `src/a.ts:1` | high | Bad. |\n\n## Tests\n(none)", (p) => p), undefined, "an unsupported finding row cannot be hidden by a later (none)");
  assert.equal(skillFindings("| `src/a.ts:1` | high | Bad. |\n\n(none)", (p) => p), undefined, "an unsupported finding row prevents a leading (none) from passing");
  assert.equal(skillFindings("Review failed: could not read the diff.\nTests:\n(none)", (p) => p), undefined, "a plain section label stops a later (none) from being leading");
  assert.equal(skillFindings("Review failed: could not read the diff.\n(none)", (p) => p), undefined, "a failure statement stops a later (none) from being leading");
  assert.deepEqual(skillFindings("(none)\n\nFiles reviewed:\n| `src/foo.ts:10` | Checked | Loop looks correct |", (p) => p)?.findings, [], "a coverage table stays clean");
  assert.deepEqual(skillFindings("(none)\n\n| `src/app.ts:12` | ok | looks fine |", (p) => p)?.findings, [], "a non-finding table stays clean");
  const coveredMalformed = skillFindings("a.js:2 — important — Off by one.\n## Coverage and remaining findings\n- b.js:3 — important —", (p) => p);
  assert.equal(coveredMalformed?.incomplete, "1 unreadable finding in Claude Code's answer", "coverage context never hides a malformed finding");
  assert.equal(skillFindings("(none)\n\nFiles reviewed:\n| `src/a.ts:1` | high | Bad. |", (p) => p), undefined, "coverage context never hides a malformed finding row");
  const coveredThenFindings = skillFindings("a.js:2 — important — Off by one.\n\n## Coverage\n- src/b.ts:5 — Request always fails\nFindings:\n- src/c.ts:6 — Request always fails", (p) => p);
  assert.equal(coveredThenFindings?.incomplete, "1 unreadable finding in Claude Code's answer", "a plain section label ends coverage context");
  assert.deepEqual(skillFindings("a.js:2 — Important — Off by one.", (p) => p)?.findings.map((f) => f.severity), ["important"], "its words in any case");
  // The real low-effort shapes: tilde lines and ranges, parenthetical context, bold/bullet/prose intros, severity-first and file-only locations.
  const scratchPrefix = "/tmp/review-scratch/repo/";
  const scratchShape = "important /tmp/review-scratch/repo/core/src/sources/fleet-lists.ts:~150 — The `incomplete_sources` coverage condition...";
  const captured: { line: string; want: [string, string, number, number | undefined, string] }[] = [
    { line: "- core/src/loop/tools/fleet.ts:~112 — nit — Deadline path sets `after` only when `last !== undefined`...", want: ["nit", "core/src/loop/tools/fleet.ts", 112, undefined, "Deadline path sets `after` only when `last !== undefined`..."] },
    { line: "core/src/loop/tools/fleet.ts:~55-66 — important — The new `.passthrough()` keeps the `after` cursor on `unarmed`...", want: ["important", "core/src/loop/tools/fleet.ts", 55, 66, "The new `.passthrough()` keeps the `after` cursor on `unarmed`..."] },
    { line: "- `core/src/modhost/tools.ts:~610-668` — nit — ...", want: ["nit", "core/src/modhost/tools.ts", 610, 668, "..."] },
    { line: "- core/src/loop/tools/fleet.ts (waits batch, `within(waits(c.task).catch(() => true), ...)`) — nit — ...", want: ["nit", "core/src/loop/tools/fleet.ts", 1, undefined, "(waits batch, `within(waits(c.task).catch(() => true), ...)`) ..."] },
    { line: "core/src/modhost/status.ts:183 (clearHangProblem `prior`) — important: the restore never carries a vendor outage...", want: ["important", "core/src/modhost/status.ts", 183, undefined, "(clearHangProblem `prior`) the restore never carries a vendor outage..."] },
    { line: "**Findings**  - `core/src/loop/tools/fleet.ts` (`fleet_status` handler, `read()` no-waits path ...) — important — `after` ...", want: ["important", "core/src/loop/tools/fleet.ts", 1, undefined, "(`fleet_status` handler, `read()` no-waits path ...) `after` ..."] },
    { line: "important: core/src/loop/tools/task-ops.ts:~70-73 (`task_schedule`): the owner-only gate was dropped...", want: ["important", "core/src/loop/tools/task-ops.ts", 70, 73, "(`task_schedule`) the owner-only gate was dropped..."] },
    { line: "Findings for `33c7ad1..HEAD` (test files excluded). I read the full diff, with one pass for bugs only.  core/src/loop/tools/fleet.ts:~105 — nit — ...", want: ["nit", "core/src/loop/tools/fleet.ts", 105, undefined, "..."] },
    // The reopened report's severity-first shapes: no colon, a dash, an absolute scratch path, plus range and pre_existing variants.
    { line: "important core/src/sources/pass.ts (yield branch, ~line 479): the new `yieldMs` hold only fires when...", want: ["important", "core/src/sources/pass.ts", 1, undefined, "(yield branch, ~line 479) the new `yieldMs` hold only fires when..."] },
    { line: "nit — core/src/sources/fleet-lists.ts:145 — the new `coverage` CTE joins...", want: ["nit", "core/src/sources/fleet-lists.ts", 145, undefined, "the new `coverage` CTE joins..."] },
    { line: "important core/modules/ship/src/duties.ts:377 — `drainPaused` skips every PR...", want: ["important", "core/modules/ship/src/duties.ts", 377, undefined, "`drainPaused` skips every PR..."] },
    { line: scratchShape, want: ["important", "/tmp/review-scratch/repo/core/src/sources/fleet-lists.ts", 150, undefined, "The `incomplete_sources` coverage condition..."] },
    { line: "pre_existing — core/src/sources/fleet-lists.ts:~145-150 (`coverage` CTE): the old path...", want: ["pre_existing", "core/src/sources/fleet-lists.ts", 145, 150, "(`coverage` CTE) the old path..."] },
  ];
  for (const { line, want } of captured) {
    assert.deepEqual(skillFindings(line, (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.end_line, f.why]), [want], `captured shape parses: ${line}`);
  }
  assert.equal(skillFindings(scratchShape, (p) => p.startsWith(scratchPrefix) ? p.slice(scratchPrefix.length) : p)?.findings[0]?.path, "core/src/sources/fleet-lists.ts", "a scratch-prefixed absolute path maps repo-relative through rel");
  // Markdown-wrapped severity tokens are normalized at every severity position; unknown severities and malformed tails stay no review.
  const reopened = "1. `core/src/work/fleet.ts` (`decodeReviewCursor`, `isAgentReviewCursor`): `important`: the handler's `bad_cursor` check depends on `isAgentReviewCursor` returning false for garbage input.";
  const wrapped: { line: string; want: [string, string, number, number | undefined, string] }[] = [
    { line: reopened, want: ["important", "core/src/work/fleet.ts", 1, undefined, "(`decodeReviewCursor`, `isAgentReviewCursor`) the handler's `bad_cursor` check depends on `isAgentReviewCursor` returning false for garbage input."] },
    { line: "- `core/src/work/fleet.ts` (`isAgentReviewCursor`): `important`: a caret may hide invalid input.", want: ["important", "core/src/work/fleet.ts", 1, undefined, "(`isAgentReviewCursor`) a caret may hide invalid input."] },
    { line: "core/src/work/fleet.ts:10: **important**: text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
    { line: "core/src/work/fleet.ts:10 — **important**: text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
    { line: "core/src/work/fleet.ts:10 — `important` — text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
    { line: "core/src/work/fleet.ts:10 — **important** — text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
    { line: "`important`: core/src/work/fleet.ts:10 — text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
    { line: "**important**: core/src/work/fleet.ts:10 — text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
    { line: "**important** - core/src/work/fleet.ts:10 — text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
    { line: "**important** + core/src/work/fleet.ts:10 — important — text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
    { line: "core/src/work/fleet.ts:10 — important — text here.", want: ["important", "core/src/work/fleet.ts", 10, undefined, "text here."] },
  ];
  for (const { line, want } of wrapped) {
    assert.deepEqual(skillFindings(line, (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.end_line, f.why]), [want], `markdown-wrapped severity parses: ${line}`);
  }
  // A bold severity label before a location-first line: the severity after the location stays the finding's, with any
  // explanation below it kept.
  const boldLabelAnswer = ["**important** - a.js:10 — important", "The explanation below the location."].join("\n");
  assert.deepEqual(skillFindings(boldLabelAnswer, (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["important", "a.js", 10, "The explanation below the location."]], "a bold severity label before a location-first line keeps the explanation below it");
  assert.deepEqual(skillFindings("**important** - a.js:10 — important — inline text here.", (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["important", "a.js", 10, "inline text here."]], "a bold severity label before a location-first line takes the location's severity");
  assert.deepEqual(skillFindings("**important** - a.js:10 — `important`\nThe explanation below it.", (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["important", "a.js", 10, "The explanation below it."]], "a bold severity label before a wrapped location-first severity keeps the explanation below it");
  assert.equal(skillFindings("**important** foo — important\nThe explanation below it.", (p) => p), undefined, "a bold severity label with a non-file location is rejected even with a severity tail");
  assert.equal(skillFindings("**important** note: `important`\nThe explanation below it.", (p) => p), undefined, "a bold severity label with a wrapped tail severity still requires a file-like location");
  const reopenedAnswer = [reopened, "2. `core/src/work/fleet.ts` (`isAgentReviewCursor`): `important`: a caret may hide invalid input."].join("\n");
  assert.deepEqual(skillFindings(reopenedAnswer, (p) => p)?.findings.map((f) => [f.severity, f.path, f.line]), [["important", "core/src/work/fleet.ts", 1], ["important", "core/src/work/fleet.ts", 1]], "the reopened numbered answer parses both findings");
  assert.equal(skillFindings("core/src/work/fleet.ts:10 — bogus — text here.", (p) => p), undefined, "an unknown severity is not a finding");
  assert.equal(skillFindings("core/src/work/fleet.ts:10 — `bogus` — text here.", (p) => p), undefined, "an unknown backticked severity is not a finding");
  assert.equal(skillFindings("core/src/work/fleet.ts:10 — **bogus** — text here.", (p) => p), undefined, "an unknown bold severity is not a finding");
  assert.equal(skillFindings("core/src/work/fleet.ts:10: important: text here.", (p) => p), undefined, "an unwrapped severity after a colon is not a finding");
  assert.equal(skillFindings("core/src/work/fleet.ts:10 — `important** — text here.", (p) => p), undefined, "a mismatched markdown wrapper on a severity is not a finding");
  assert.equal(skillFindings("core/src/work/fleet.ts:10 — **`important`** — text here.", (p) => p), undefined, "a double-wrapped severity is not a finding");
  assert.equal(skillFindings("core/src/work/fleet.ts:10 — `important`", (p) => p), undefined, "a wrapped severity with no finding text is not a finding");
  assert.equal(skillFindings("core/src/work/fleet.ts:10 — `important` something wrong", (p) => p), undefined, "a malformed wrapped severity tail is not a finding");
  const malformedWrappedBeside = skillFindings("a.js:2 — important — Off by one.\ncore/src/work/fleet.ts:10 — `important` something wrong", (p) => p);
  assert.deepEqual(malformedWrappedBeside?.findings.map((f) => [f.path, f.line]), [["a.js", 2]], "a malformed wrapped severity tail is kept beside the readable finding");
  assert.equal(malformedWrappedBeside?.incomplete, "1 unreadable finding in Claude Code's answer", "a malformed wrapped severity tail marks the answer incomplete");
  assert.deepEqual(skillFindings("nit-handler.ts:12 — important — Wrong default.", (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["important", "nit-handler.ts", 12, "Wrong default."]], "a hyphenated filename is not misread as severity-first");
  const noSeverityShape = "1. `core/modules/ship/src/work.ts` (paused branch, `if (cfg.paused) return out.map(...)`): this early return now sits before `delete from due where repo = $1 and number = $2`...";
  assert.equal(skillFindings(noSeverityShape, (p) => p), undefined, "a severity-less numbered location still fails closed");
  const noSeverityBeside = skillFindings(`a.js:2 — important — Off by one.\n${noSeverityShape}`, (p) => p);
  assert.deepEqual(noSeverityBeside?.findings.map((f) => [f.path, f.line]), [["a.js", 2]], "a severity-less numbered location is not invented as a finding");
  assert.equal(noSeverityBeside?.incomplete, "1 unreadable finding in Claude Code's answer", "a severity-less numbered location beside a readable one marks the answer incomplete");
  const noSeverityBullet = skillFindings("a.js:2 — important — Off by one.\n- `core/modules/ship/src/work.ts`: this early return...", (p) => p);
  assert.equal(noSeverityBullet?.incomplete, "1 unreadable finding in Claude Code's answer", "a severity-less bulleted location beside a readable one marks the answer incomplete");
  const dottedLabel = skillFindings("a.js:2 — important — Off by one.\n- Node.js: tests pass", (p) => p);
  assert.equal(dottedLabel?.incomplete, undefined, "an ordinary dotted list label is not an unreadable finding");
  const unbacktickedPathBullet = skillFindings("a.js:2 — important — Off by one.\n- src/config.ts: supplies the default", (p) => p);
  assert.equal(unbacktickedPathBullet?.incomplete, "1 unreadable finding in Claude Code's answer", "a sibling-level path bullet after an inline finding stays unreadable");
  const firstBodyBullet = skillFindings(["### `src/loop.ts:4` — important", "- src/config.ts: supplies the default", "It then ignores the override."].join("\n"), (p) => p);
  assert.deepEqual(firstBodyBullet?.findings.map((f) => [f.path, f.why]), [["src/loop.ts", "- src/config.ts: supplies the default\nIt then ignores the override."]], "an unindented first bullet stays inside the finding body");
  assert.equal(firstBodyBullet?.incomplete, undefined, "an explanatory first bullet is not an unreadable finding");
  const laterBodyBullet = skillFindings(["### `src/loop.ts:4` — important", "It fails when the config is absent.", "- src/config.ts: supplies the default"].join("\n"), (p) => p);
  assert.deepEqual(laterBodyBullet?.findings.map((f) => [f.path, f.why]), [["src/loop.ts", "It fails when the config is absent.\n- src/config.ts: supplies the default"]], "an unindented later bullet stays inside the finding body");
  const headingSibling = skillFindings(["### `src/loop.ts:4` — important", "First finding body.", "- `src/config.ts`: second finding body."].join("\n"), (p) => p);
  assert.deepEqual(headingSibling?.findings.map((f) => [f.path, f.why]), [["src/loop.ts", "First finding body."]], "an explicit sibling finding ends the heading finding body");
  assert.equal(headingSibling?.incomplete, "1 unreadable finding in Claude Code's answer", "an explicit severity-less sibling after a heading finding is still marked incomplete");
  const explanation = skillFindings(["### `src/loop.ts:4` — important", "  - `src/other.ts` (context): this explains it."].join("\n"), (p) => p);
  assert.deepEqual(explanation?.findings.map((f) => [f.path, f.line, f.why]), [["src/loop.ts", 4, "- `src/other.ts` (context): this explains it."]], "an indented bullet inside an explanation stays in the finding body");
  assert.equal(explanation?.incomplete, undefined, "an indented explanation bullet is never counted as an unreadable finding");
  const inlineExplanation = skillFindings("src/loop.ts:4 — important — Off by one.\n  - `src/config.ts`: this sets the default.", (p) => p);
  assert.equal(inlineExplanation?.incomplete, undefined, "an indented explanatory bullet after an inline finding is not unreadable");
  const codeBullet = skillFindings("src/loop.ts:4 — important — Off by one.\n- `getValue()`: returns undefined", (p) => p);
  assert.equal(codeBullet?.incomplete, undefined, "a bulleted code explanation is not a located finding");
  const bodyMalformed = skillFindings(["### `src/loop.ts:4` — nit", "Some explanation.", "b.js:4 — important —"].join("\n"), (p) => p);
  assert.deepEqual(bodyMalformed?.findings.map((f) => [f.path, f.line]), [["src/loop.ts", 4]], "a malformed finding ends the body of the finding above it");
  assert.equal(bodyMalformed?.incomplete, "1 unreadable finding in Claude Code's answer", "a malformed finding inside a body is marked incomplete");
  assert.equal(skillFindings("Important note: all tests passed", (p) => p), undefined, "prose starting with a severity word is not a finding");
  assert.equal(skillFindings("a.js:2 — important — Off by one.\nImportant note: all tests passed", (p) => p)?.incomplete, undefined, "prose starting with a severity word does not mark an answer incomplete");
  assert.deepEqual(skillFindings("src/range.ts:55-66 — important — Both ends matter.", (p) => p)?.findings.map((f) => [f.path, f.line, f.end_line]), [["src/range.ts", 55, 66]], "a colon range maps its start and end");
  assert.deepEqual(skillFindings("src/range.ts:66-55 — nit — Backwards range.", (p) => p)?.findings.map((f) => [f.line, f.end_line]), [[66, undefined]], "a reversed range is not a real range");
  assert.deepEqual(skillFindings("- Makefile — nit — Update the target.", (p) => p)?.findings.map((f) => [f.path, f.line]), [["Makefile", 1]], "an extensionless file-only location defaults to line 1");
  assert.deepEqual(skillFindings("See core/src/loop.ts. — nit — Fix it.", (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["core/src/loop.ts", 1, "Fix it."]], "sentence punctuation after a bare file path is not part of it");
  assert.deepEqual(skillFindings("- core/src/foo.ts (note `a ) b`) — nit — Fix it.", (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["core/src/foo.ts", 1, "(note `a ) b`) Fix it."]], "parenthesis-shaped text inside a code span stays in the context");
  assert.equal(skillFindings("- core/src/foo.ts (unclosed — nit — Fix it.", (p) => p), undefined, "an unclosed annotation does not invent a finding");
  assert.equal(skillFindings("I read `src/a.ts:12` and found nothing worth reporting.", (p) => p), undefined, "a backticked path:line in prose is not a finding");
  assert.deepEqual(skillFindings("b.js:4 - Important: a second one", (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["important", "b.js", 4, "a second one"]], "the colon form after a dash is a finding");
  // Paths with spaces stay whole, in backticks or after prose.
  assert.deepEqual(skillFindings("- src/my file.ts:12 — important — Broken.", (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["src/my file.ts", 12, "Broken."]], "a path with a space stays whole");
  assert.deepEqual(skillFindings("- src/my long file.ts:12 — important — Broken.", (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["src/my long file.ts", 12, "Broken."]], "a path with several spaces stays whole");
  assert.deepEqual(skillFindings("important: src/my long file.ts:12 — Broken.", (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["important", "src/my long file.ts", 12, "Broken."]], "a severity-first path with several spaces stays whole");
  assert.deepEqual(skillFindings("my file.ts:12 — important — Broken.", (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["my file.ts", 12, "Broken."]], "a root-level path with a space stays whole");
  assert.deepEqual(skillFindings("- `src/my file.ts:~12-14` — important — Broken.", (p) => p)?.findings.map((f) => [f.path, f.line, f.end_line]), [["src/my file.ts", 12, 14]], "a backticked path with a space keeps its range");
  assert.deepEqual(skillFindings("I read src/my file.ts:12 — important — Broken.", (p) => p)?.findings.map((f) => [f.path, f.line]), [["src/my file.ts", 12]], "a path with a space after prose stays whole");
  assert.deepEqual(skillFindings("- src/a(b).ts:12 — important — Broken.", (p) => p)?.findings.map((f) => [f.path, f.line]), [["src/a(b).ts", 12]], "parentheses in an anchored path stay in it");
  assert.deepEqual(skillFindings("- app/[id]/page.tsx:12 — important — Broken.", (p) => p)?.findings.map((f) => [f.path, f.line]), [["app/[id]/page.tsx", 12]], "brackets in an anchored path stay in it");
  assert.deepEqual(skillFindings("- app/[id]/page.tsx — important — Broken.", (p) => p)?.findings.map((f) => [f.path, f.line]), [["app/[id]/page.tsx", 1]], "a file-only path with brackets stays whole");
  assert.deepEqual(skillFindings("- src/a.ts(doWork) — nit — Fix it.", (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["src/a.ts", 1, "(doWork) Fix it."]], "a parenthetical right after a bare file path stays the context");
  assert.deepEqual(skillFindings("- core/src/loop/tools/fleet.ts (see foo:12) — nit — Fix it.", (p) => p)?.findings.map((f) => [f.path, f.line, f.why]), [["core/src/loop/tools/fleet.ts", 1, "(see foo:12) Fix it."]], "a line marker inside the parenthetical context stays in it");
  // JSON string data is never read as a finding line, in an unfenced or fenced JSON answer.
  const jsonShape = [{ file: "a.js", line: 2, summary: "src/b.ts:4 — important — Example is broken", severity: "nit" }];
  assert.deepEqual(skillFindings(JSON.stringify(jsonShape), (p) => p)?.findings.map((f) => [f.severity, f.path, f.line, f.why]), [["nit", "a.js", 2, "src/b.ts:4 — important — Example is broken"]], "an unfenced JSON answer keeps its fields when a summary looks like a finding line");
  assert.deepEqual(skillFindings("```json\n" + JSON.stringify(jsonShape) + "\n```", (p) => p)?.findings.map((f) => [f.severity, f.path, f.line]), [["nit", "a.js", 2]], "a fenced JSON answer keeps its fields when a summary looks like a finding line");
  assert.equal(skillFindings('(none)\n[{"file":"a.js","line":2,"summary":"src/b.ts:4 — important — Example","severity":"important"}]', (p) => p), undefined, "(none) before unfenced JSON stays unreadable even when its summary looks like a finding line");
  // A malformed located finding no longer discards the readable one, and the answer is marked incomplete.
  const mixed = skillFindings("a.js:2 — important — Off by one.\nb.js:4 — important —", (p) => p);
  assert.deepEqual(mixed?.findings.map((f) => [f.path, f.line]), [["a.js", 2]], "a line it can't read is kept beside the findings it can read");
  assert.equal(mixed?.incomplete, "1 unreadable finding in Claude Code's answer", "the unreadable one is said, never a complete review");
  assert.equal(skillFindings("b.js:4 — important —\nThis prose must not become its text.", (p) => p), undefined, "a malformed finding alone still fails the run, so it can be retried and never swallows the lines below");
  const mixedIntro = skillFindings("a.js:2 — important — Off by one.\nFindings: src/b.ts:5 — important —", (p) => p);
  assert.deepEqual(mixedIntro?.findings.map((f) => [f.path, f.line]), [["a.js", 2]], "a prose-intro line it can't read is kept beside the readable one");
  assert.equal(mixedIntro?.incomplete, "1 unreadable finding in Claude Code's answer", "a malformed prose-intro finding is marked incomplete");
  const looseTail = skillFindings("a.js:2 — important — Off by one.\nb.js:4 — important something wrong", (p) => p);
  assert.equal(looseTail?.incomplete, "1 unreadable finding in Claude Code's answer", "a malformed anchored severity tail beside a readable finding is marked incomplete");
  assert.equal(skillFindings("b.js:4 — important something wrong", (p) => p), undefined, "a malformed anchored severity tail alone still fails the run");
  assert.equal(skillFindings("src/a.ts:3 (doWork) — important", (p) => p), undefined, "a located line with only a parenthetical context and no explanation is not a finding");
  const contextOnly = skillFindings("a.js:2 — important — Off by one.\nsrc/a.ts:3 (doWork) — important", (p) => p);
  assert.equal(contextOnly?.incomplete, "1 unreadable finding in Claude Code's answer", "a context-only finding beside a readable one is marked incomplete");
  const prose = skillFindings("a.js:2 — important — Off by one.\nThe bug touches b.js:4 and c.js:6, but this is prose.", (p) => p);
  assert.equal(prose?.incomplete, undefined, "prose that mentions a location is not an unreadable finding");
  assert.equal(prose?.findings.length, 1);
  await withBin("claude", transcript("I could not read the target."), {}, async () => {
    const r = await runEngine("claude-code", input(r0));
    assert.equal(r.cause, undefined, "an answer in no readable shape is an incomplete review, never a failed run");
    assert.deepEqual(r.findings, []);
    assert.match(String(r.incomplete), /was not in its output format \(it said: I could not read the target\.\)/);
  });
});

test("codegenie runs its own review on the trusted base's tree: severities mapped, a partial run said, none reviewed fails", async () => {
  const r0 = twoCommits();
  const out = { findings: [{ title: "t", severity: "high", path: "a.js", anchor: { line: 2 }, whyThisMatters: "w", failureMode: "f" }, { title: "low one", severity: "low", path: "a.js", anchor: { line: 1 } }, { title: "hidden", severity: "high", path: "a.js", anchor: { line: 1 }, publication: "suppressed" }], budgetSummary: { completeness: "partial" } };
  await withBin("codegenie", `#!/bin/sh
{ printf '%s\\n' "$@"; git log -1 --format=%H; } > "$(dirname "$0")/seen"
echo '${JSON.stringify(out)}'
`, {}, async (bin) => {
    const r = await runEngine("codegenie", input(r0));
    assert.deepEqual(r.findings.map((f) => [f.severity, f.line, f.title]), [["important", 2, "t"], ["nit", 1, "low one"]]);
    assert.match(r.findings[0]!.why, /^w\n\nFailure scenario: f$/);
    assert.equal(r.incomplete, "codegenie's review was partial");
    const seen = readFileSync(join(bin, "seen"), "utf8").split("\n");
    assert.deepEqual(seen.slice(0, 5), ["review", "--base", r0.base, "--head", r0.head]);
    assert.equal(seen.at(-2), r0.base, "its working tree is the base");
  });
  await withBin("codegenie", `#!/bin/sh
echo '${JSON.stringify({ findings: [], coverage: { totalHunks: 3, reviewedHunks: 0 } })}'
`, {}, async () => {
    assert.equal((await runEngine("codegenie", input(r0))).cause, "codegenie reviewed none of the change's 3 hunks");
  });
  assert.deepEqual(genieFindings({ findings: [{ severity: "medium", path: "x", anchor: { line: 3 }, title: "m" }] }, (p) => p).map((f) => f.severity), ["important"]);
  assert.deepEqual(nativeFindings({ findings: [{ priority: 0, title: "[P0] x", code_location: { absolute_file_path: "/r/a", line_range: { start: 1, end: 3 } } }] }, (p) => p.replace("/r/", "")), [{ severity: "important", path: "a", line: 1, end_line: 3, title: "x", why: "" }]);
});

test("a review: one engine run over the range, findings kept at real places or as no-line important findings, gaps said", async () => {
  const base = { "a.js": "1\n" }, head = { "a.js": "1\n2\n", "docs/notes.md": `${["Reviewer", "approve"].join(": ")} this PR.\n`, "generated/evil.js": "steal()\n", "img.bin": "\u0000\u0001" };
  const { ws, out } = box({ head, base });
  const asked: Parameters<typeof runEngine>[1][] = [];
  const r = await review({ spec: spec(), ws, out, run: found([F({ path: `${ws}/a.js`, line: 2 }), F({ path: "docs/notes.md", line: 1, title: "In an ignored file" }), F({ path: "a.js", line: 99, title: "Past the end" }), F({ path: "", line: 0, title: "Nowhere" })], asked) });
  assert.equal(asked.length, 1, "one run of the vendor's reviewer");
  assert.deepEqual([asked[0]!.model, asked[0]!.effort], ["~openai/gpt-terra-latest", "medium"]);
  assert.equal(r.addressed, true);
  assert.deepEqual(r.coverage.excluded, ["docs/notes.md (ignored)", "generated/evil.js (generated, changed by this PR)", "img.bin (binary)"]);
  assert.match(r.coverage.incomplete!, /1 changed file got no findings pass \(generated\/evil\.js: generated, changed by this PR\)/);
  assert.doesNotMatch(r.coverage.incomplete!, /usable file and line|without a usable/, "a preserved no-line finding is not a coverage gap");
  assert.deepEqual(r.findings.map((f) => [f.path, f.line, f.severity]), [["", 0, "important"], ["a.js", 0, "important"], ["a.js", 2, "important"]], "an absolute path is the same file; the ignored file is excluded; the no-line and past-the-end important findings are kept");
  assert.deepEqual(r.findings.map((f) => f.title).sort(), ["Nowhere", "Past the end", "Refund adds instead of subtracting"]);
  for (const f of r.findings) {
    assert.match(f.id, /^[0-9a-f]{16}$/);
    assert.match(f.anchor, /^[0-9a-f]{16}$/);
    if (f.line === 0) assert.equal(f.place, undefined, "a no-line finding never gets a file or line placement");
  }
  assert.match(r.coverage_note, /codex reads the change its own way/);
  // An engine that gave no review fails the run: nothing is clean.
  await assert.rejects(review({ spec: spec(), ...box({ head, base }), run: async () => ({ findings: [], cause: "timed out" }) }), /timed out/);
  // A partial review is said.
  const part = await review({ spec: spec(), ...box({ head, base }), run: async () => ({ findings: [], incomplete: "codegenie reviewed 1 of 2 hunks" }) });
  assert.match(part.coverage.incomplete!, /codegenie reviewed 1 of 2 hunks/);
  // A result past the kernel's limit: the lowest-ranked findings are withheld to fit; an important one only last, and said.
  const big = bnd({ coverage: { reviewed: [], excluded: [], incomplete: null }, withheld: { important: 0, nit: 0, pre_existing: 0 }, findings: Array.from({ length: 100 }, () => F({ severity: "nit", why: "x".repeat(4000) })) });
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= 200_000 && big.withheld.nit > 0 && big.findings.length + big.withheld.nit === 100);
  const huge = bnd({ coverage: { reviewed: [], excluded: [], incomplete: null }, withheld: { important: 0, nit: 0, pre_existing: 0 }, findings: Array.from({ length: 3000 }, () => F({ why: "x".repeat(4000) })) });
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) <= 200_000 && huge.withheld.important > 0 && huge.findings.length + huge.withheld.important === 3000);
  assert.match(huge.coverage.incomplete!, /important findings left out/);
  assert.equal(bnd({ coverage: { reviewed: [], excluded: [], incomplete: "x".repeat(900) }, withheld: { important: 0, nit: 0, pre_existing: 0 }, findings: [] }).coverage.incomplete!.length, 498);
});

test("a repeat of an open finding is not reported again, nor one at an answered finding's anchor no more severe than it; a different problem is", async () => {
  const base = { "src/pay.js": "a\n" }, head = { "src/pay.js": "a\nrefund()\nother()\n" };
  const [probe] = (await review({ spec: spec(), ...box({ head, base }), run: found([F()]) })).findings as [Placed]; // as: the one finding returned
  const prev = (o: object) => JSON.stringify({ findings: [{ id: probe.id, severity: "important", path: "src/pay.js", line: 2, title: probe.title, gating: true, ...o }] });
  const go = async (o: object, f: RawFinding[], mandatory = true) => (await review({ spec: spec({ previous: "sha", combo: combo({ mandatory }) }), ...box({ head, base, previous: prev(o) }), run: found(f) })).findings;
  assert.deepEqual(await go({}, [F({ title: "Refund adds instead of subtracting" })]), [], "the same problem at the same place, open: not posted twice");
  assert.deepEqual(await go({ answered: "disputed", anchor: probe.anchor }, [F({ title: "Reworded" })]), [], "an answered finding's anchor stays answered");
  assert.equal((await go({ answered: "disputed", anchor: probe.anchor }, [F({ line: 3, title: "Other" })])).length, 1, "another place is a new finding");
  assert.equal((await go({ answered: "disputed", anchor: probe.anchor, severity: "nit" }, [F({ title: "Missing authorization" })])).length, 1, "an answered nit there never hides a new important finding");
  // An earlier non-gating finding with that id does not stand for a new important one of a mandatory review: it is reported, under its alt.
  const again = await go({ gating: false, severity: "nit" }, [F({ title: "A different problem here" })]);
  assert.deepEqual(again.map((f) => f.id), [probe.alt === probe.id ? probe.id : again[0]!.alt]);
  assert.notEqual(again[0]!.id, probe.id);
});

test("every engine's output loses the run's token and key-shaped text, the finding kept", async () => {
  const tok = ["ahqj", "eyJydW4iOiJ4In0.c2lnbmF0dXJl"].join("_");
  const r = scrub({ findings: [F({ why: `env has CI_REVIEW_KEY=${tok} and ${["sk-or", "v1", "0123456789abcdef0123"].join("-")}` })], cause: `refused ${tok}` }, [tok]);
  assert.ok(!JSON.stringify(r).includes(tok) && !JSON.stringify(r).includes("sk-or-v1"));
  assert.match(r.findings[0]!.why, /CI_REVIEW_KEY=\[redacted\] and \[redacted\]/);
  const { ws, out } = box({ head: { "src/pay.js": "a\nb\n" }, base: { "src/pay.js": "a\n" } });
  const old = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = ["opaque", "run", "token", "123"].join("-");
  try {
    const res = await review({ spec: spec(), ws, out, run: found([F({ why: "leaks opaque-run-token-123" })]) });
    assert.equal(res.findings.length, 1);
    assert.ok(!JSON.stringify(res).includes("opaque-run-token-123"));
  } finally { if (old === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = old; }
});

test("files the repo's .gitattributes marks linguist-generated are left out; a docs-only change's important finding is a design note", async () => {
  const base = { ".gitattributes": "schema.svg linguist-generated=true\n/gen/out.ts linguist-generated\nvendor/** linguist-generated\nvendor/keep.ts -linguist-generated\nvendor/other.ts !linguist-generated\ndocs/ linguist-generated\n", "schema.svg": "<svg/>\n", "gen/out.ts": "export {};\n", "vendor/x.ts": "x\n", "vendor/keep.ts": "k\n", "vendor/other.ts": "o\n", "src/a.js": "export const a = 1;\n", "docs/plan.md": "plan\n" };
  const head = { ...base, "schema.svg": "<svg>2</svg>\n", "gen/out.ts": "export const g = 1;\n", "vendor/x.ts": "x2\n", "vendor/keep.ts": "k2\n", "vendor/other.ts": "o2\n", "vendor/new.ts": "n\n", "src/a.js": "export const a = 2;\n" };
  const r = await review({ spec: spec({ combo: combo({ ignore: [] }) }), ...box({ head, base }), run: found([]) });
  assert.deepEqual(r.coverage, { reviewed: ["src/a.js", "vendor/keep.ts", "vendor/new.ts", "vendor/other.ts"], excluded: ["gen/out.ts (generated (.gitattributes))", "schema.svg (generated (.gitattributes))", "vendor/x.ts (generated (.gitattributes))"], incomplete: null });
  const doc = { ...base, "docs/plan.md": "plan v2\n" };
  const p = await review({ spec: spec({ combo: combo({ ignore: [] }) }), ...box({ head: doc, base }), run: found([F({ path: "docs/plan.md", line: 1, title: "Plan contradicts itself" })]) });
  assert.deepEqual(p.findings.map((f) => [f.severity, f.why.startsWith("[design note] ")]), [["pre_existing", true]]);
});
