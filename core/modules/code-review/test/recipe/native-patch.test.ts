// codex-native sends the patch itself (patchGroups), one request for an ordinary change; the review is clean only when every group
// came back. Run against the pinned Codex (0.166.0, the computer image's) and a recording model endpoint: the outbound request holds the
// exact patch, its last hunk included, and a failed group blocks clean. Codex is the PATH's when it is that version, else installed once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { patchGroups } from "../../recipe/engines.ts";
import { PIN, codexDir, endpoint, lines, patchOf, repoWith, review, sent, sh } from "./native-patch-kit.ts";

test("an ordinary change goes out in one request holding the exact patch, its last hunk included", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "big.txt": (v) => lines(300, v, 25), "s.txt": (v) => `s${v}\n`, "gone.txt": (v) => (v ? "" : "x\n") });
  const model = await endpoint();
  try {
    const r = await review(repo, base, ["big.txt", "s.txt", "gone.txt"], model);
    if (!r) return t.skip(`codex ${PIN} is not installed and could not be fetched`);
    assert.equal(model.requests.length, 1);
    assert.equal(r.incomplete, undefined);
    assert.equal(JSON.parse(r.message).findings.length, 0);
    const body = JSON.parse(sent(model.requests[0]!)) as unknown; // the request as JSON text, decoded once
    const text = JSON.stringify(body).replaceAll("\\n", "\n").replaceAll('\\"', '"');
    for (const p of ["big.txt", "s.txt"]) assert.ok(text.includes(patchOf(repo, base, p).trimEnd()), `${p}'s exact patch was sent`);
    assert.ok(text.includes("changed 275 "), "the last hunk of big.txt was sent");
  } finally { model.close(); }
});

test("a group that failed blocks clean and is named", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "a.txt": (v) => lines(6000, v, 100, 1500), "b.txt": (v) => lines(6000, v, 100, 1500) });
  const model = await endpoint([2]);
  try {
    const r = await review(repo, base, ["a.txt", "b.txt"], model);
    if (!r) return t.skip(`codex ${PIN} is not installed and could not be fetched`);
    assert.ok(model.requests.length >= 2, "split into groups");
    assert.match(String(r.incomplete), /part 2 of \d+ \((a|b)\.txt/);
    assert.ok(Array.isArray(r.covered) && r.covered.length < 2, "the file of the part that failed is not reported covered");
  } finally { model.close(); }
});

test("patchGroups packs whole files, splits a big file at hunks with its header repeated, and names a hunk that can't fit", () => {
  const { repo, base } = repoWith({ "a.txt": (v) => lines(200, v, 50), "b.txt": (v) => lines(200, v, 50), "c.txt": (v) => (v ? `${"y".repeat(5000)}\n` : "z\n") });
  const a = patchOf(repo, base, "a.txt").length;
  const together = patchGroups(repo, base, ["a.txt", "b.txt"], a * 3);
  assert.equal(together.groups.length, 1);
  const apart = patchGroups(repo, base, ["a.txt", "b.txt"], a + 10);
  assert.deepEqual(apart.groups.map((g) => g.files), [["a.txt"], ["b.txt"]]);
  const split = patchGroups(repo, base, ["a.txt"], Math.floor(a / 2));
  assert.ok(split.groups.length >= 2 && split.groups.every((g) => g.text.startsWith("diff --git a/a.txt b/a.txt")));
  assert.equal(split.groups.map((g) => g.text).join("").match(/^@@ /gm)?.length, patchOf(repo, base, "a.txt").match(/^@@ /gm)?.length, "every hunk is sent once");
  const big = patchGroups(repo, base, ["c.txt"], 1000);
  assert.deepEqual(big.groups, []);
  assert.match(big.oversize[0]!, /^c\.txt \(a hunk of \d+ characters\)$/);
});

test("self-review exits 2 when some part of the patch could not be reviewed, whatever was found", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "a.txt": (v) => lines(6000, v, 100, 1500), "b.txt": (v) => lines(6000, v, 100, 1500) });
  sh(repo, "update-ref", "refs/remotes/origin/main", base);
  const model = await endpoint([2], join(realpathSync(repo), "a.txt")); // the first part finds an important bug, the second fails
  try {
    const dir = codexDir();
    if (dir === null) return t.skip(`codex ${PIN} is not installed and could not be fetched`);
    const branch = sh(repo, "rev-parse", "--abbrev-ref", "HEAD");
    const env = { ...process.env, PATH: dir ? `${dir}:${process.env.PATH}` : process.env.PATH, AIDENHQ_GATEWAY_URL: model.url.replace(/\/api\/v1$/, ""), AIDENHQ_SANDBOX_TOKEN: "test-token" };
    // Asynchronous: the model endpoint is this process's.
    const run = (...args: string[]) => new Promise<{ status: number | null; stdout: string }>((ok) => {
      const c = spawn("node", [join(import.meta.dirname, "../../recipe/self-review.ts"), ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = ""; c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stdout += d));
      c.on("close", (status) => ok({ status, stdout }));
    });
    const r = await run("main", branch);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, /it breaks/, "the finding is still printed");
    assert.match(r.stdout, new RegExp(`^self-review: branch ${branch} base \\w+ \\(merge base\\) head \\w+: incomplete$`, "m"));
    const rec = JSON.parse(readFileSync(join(repo, ".git", `self-review-${createHash("sha256").update(branch).digest("hex")}.json`), "utf8"));
    assert.equal(rec.head, sh(repo, "rev-parse", "HEAD"), "an incomplete run records the head (what publish asks for)");
    assert.equal(rec.open, -1, "and the next run isn't incremental");
    assert.equal((await run("main", "some-other-branch")).status, 2, "a branch that isn't checked out is not reviewed");
  } finally { model.close(); }
});

test("a verdict of incorrect with no finding to show for it is incomplete, not clean", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "s.txt": (v) => `s${v}\n` });
  const model = await endpoint([], undefined, { findings: [], overall_correctness: "patch is incorrect", overall_explanation: "x", overall_confidence_score: 0.9 });
  try {
    const r = await review(repo, base, ["s.txt"], model);
    if (!r) return t.skip(`codex ${PIN} is not installed and could not be fetched`);
    assert.match(String(r.incomplete), /part 1 of 1: .*(incorrect|usable location)/);
  } finally { model.close(); }
});
