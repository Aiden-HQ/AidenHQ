// Tree mode, skill options and the deepsec engine, against stub CLIs (a fake deepsec, a fake claude).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { deepsec, layCarried, leave, said } from "../recipe/deepsec.ts";
import { deepsecStore, mergeRecords } from "../service/src/deepsec-store.ts";
import { review } from "../recipe/review.ts";

const A = "a".repeat(40), E = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const lay = (dir, files) => { for (const [f, t] of Object.entries(files)) (mkdirSync(dirname(join(dir, f)), { recursive: true }), writeFileSync(join(dir, f), t)); };
const withEnv = async (env, fn) => { const old = { ...process.env }; Object.assign(process.env, env); try { return await fn(); } finally { process.env = old; } };

// A fake deepsec: logs argv, cwd and the env it was given; init writes the scaffold (with files that must never leave the box) and
// INFO.md into the data root; process (or init through process) writes one analysed file with a CRITICAL and a LOW finding and one
// pending file. A `fail` file next to it fails init as deepsec does (its reason a jsonl failure on stdout, stderr empty); a `cap` file
// stops init at its cost cap (exit 3, a limit event) once it processed.
function fakeDeepsec() {
  const bin = mkdtempSync(join(tmpdir(), "cr-ds-"));
  writeFileSync(join(bin, "deepsec"), `#!/bin/sh
{ echo "CMD:$*"; echo "CWD:$(pwd)"; echo "DATA:$DEEPSEC_DATA_ROOT"; echo "PI:$PI_CODING_AGENT_DIR"; env | grep -E '^(OPENROUTER_API_KEY|GH_TOKEN)=' ; cat "$DEEPSEC_DATA_ROOT"/*/INFO.md 2>/dev/null | sed 's/^/INFO:/'; } >> "${bin}/log"
cmd=$1; pid=repo; through=; while [ $# -gt 0 ]; do [ "$1" = --project-id ] && pid=$2; [ "$1" = --through ] && through=$2; shift; done
[ "$cmd" = init ] && [ -f "${bin}/fail" ] && { echo '{"type":"setup_event","event":{"type":"phase-start","phase":"info"}}'; echo '{"type":"failure","code":"Error","message":"Pi assistant error: 401: {\\"message\\":\\"Missing Authentication header\\"}"}'; exit 1; }
[ "$cmd" = init ] && [ "$through" = process ] && cmd=initprocess
case "$cmd" in
  init|initprocess) mkdir -p .deepsec/data/repo "$DEEPSEC_DATA_ROOT/repo"
        echo 'export default {}' > .deepsec/deepsec.config.ts; echo 'export const m = []' > .deepsec/generated-matchers.ts
        echo '{"name":"deepsec-ws"}' > .deepsec/package.json; echo '{"lock":1}' > .deepsec/package-lock.json
        echo readme > .deepsec/README.md; echo agents > .deepsec/AGENTS.md; echo data > .deepsec/.gitignore
        echo '# the repo' > "$DEEPSEC_DATA_ROOT/repo/INFO.md"; echo '{"projectId":"repo"}' > "$DEEPSEC_DATA_ROOT/repo/project.json" ;;
esac
case "$cmd" in
  process|initprocess) mkdir -p "$DEEPSEC_DATA_ROOT/$pid/files/src"
        echo '{"filePath":"src/a.js","status":"analyzed","findings":[{"severity":"CRITICAL","title":"SQL injection","description":"d","recommendation":"r","lineNumbers":[2]},{"severity":"LOW","title":"Loose check","description":"d2","recommendation":"r2","lineNumbers":[1]},{"severity":"HIGH","title":"Gone","description":"x","recommendation":"x","lineNumbers":[1],"revalidation":{"verdict":"false-positive"}}]}' > "$DEEPSEC_DATA_ROOT/$pid/files/src/a.js.json"
        echo '{"filePath":"src/b.js","status":"pending","findings":[]}' > "$DEEPSEC_DATA_ROOT/$pid/files/src/b.js.json" ;;
esac
[ "$cmd" = initprocess ] && [ -f "${bin}/late" ] && { echo '{"type":"failure","code":"Error","message":"AI processing completed with 1 failed batch(es)"}'; exit 1; }
[ "$cmd" = initprocess ] && [ -f "${bin}/cap" ] && { echo '{"type":"limit","code":"COST_LIMIT_REACHED","message":"AI investigation reached the $7.00 cost limit"}'; exit 3; }
exit 0
`);
  chmodSync(join(bin, "deepsec"), 0o755);
  return bin;
}
const gw = { OPENROUTER_API_KEY: "ahqj_run", OPENROUTER_BASE_URL: "http://10.0.0.1:8201/api/v1", GH_TOKEN: "ghs_secret" };
const repoRoot = (files = {}) => { const root = mkdtempSync(join(tmpdir(), "cr-ds-repo-")); lay(root, { "src/a.js": "const q = 1;\nquery(q);\n", "src/b.js": "x\n", ...files }); return root; };

test("deepsec scans when INFO.md is committed and sets up (init) when it isn't; its model goes through the gateway on a token-only env", async () => {
  const bin = fakeDeepsec(), scratch = mkdtempSync(join(tmpdir(), "cr-s-"));
  // Set up already: scan, process, revalidate over the tree; never init. Data in scratch, the key and the gateway route only.
  const root = repoRoot({ ".deepsec/data/svc/INFO.md": "# svc\n", ".deepsec/deepsec.config.ts": "export default {}\n" });
  const out = await withEnv({ ...gw, PATH: `${bin}:${process.env.PATH}` }, () => deepsec({ root, target: "tree", model: "~deepseek/deepseek-flash-latest", effort: "high", max_cost_usd: 7, scratch }));
  const log = readFileSync(join(bin, "log"), "utf8");
  const cmds = log.split("\n").filter((l) => l.startsWith("CMD:")).map((l) => l.slice(4));
  assert.deepEqual(cmds.map((c) => c.split(" ")[0]), ["scan", "process", "revalidate"]);
  assert.match(cmds[1], /--agent pi --model openrouter\/~deepseek\/deepseek-flash-latest --thinking-level high/);
  assert.equal(out.setup, undefined);
  assert.match(log, new RegExp(`DATA:${scratch}/deepsec-[^/]+/data\\n`));
  // Every step runs from the run's own workspace and config, never the checkout's .deepsec (whose config deepsec would load as code).
  assert.deepEqual([...new Set(log.match(/^CWD:.*$/gm))], [`CWD:${realpathSync(scratch)}/${log.match(/DATA:.*\/(deepsec-[^/]+)\/data/)[1]}/w`]);
  assert.match(log, /^INFO:# svc$/m);
  assert.match(log, /^OPENROUTER_API_KEY=ahqj_run$/m);
  assert.doesNotMatch(log, /GH_TOKEN|ghs_secret/);
  const models = JSON.parse(readFileSync(join(log.match(/PI:(.+)/)[1], "models.json"), "utf8"));
  // pi interpolates `$NAME`; a bare name is sent as the key itself (the gateway refused it: 2026-11-23). Named openrouter, pi counts
  // the cost OpenRouter reports, which deepsec's cap needs.
  assert.deepEqual([models.providers.openrouter.baseUrl, models.providers.openrouter.apiKey], ["http://10.0.0.1:8201/api/v1", "$OPENROUTER_API_KEY"]);
  assert.deepEqual(out.review.covered, ["src/a.js"]);
  assert.match(out.review.incomplete, /left 1 file unanalysed \(src\/b\.js\)/);

  // A PR with no .deepsec: init (spend capped at the budget, on the local route), then process --diff over the change. The
  // scan's candidates in files the PR doesn't change (src/b.js) stay pending and are no gap.
  const bin2 = fakeDeepsec(), root2 = repoRoot();
  const git = (...a) => execFileSync("git", ["-C", root2, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" }).trim();
  git("init", "-q"); git("add", "src/b.js"); git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  git("add", "src/a.js"); git("commit", "-qm", "change");
  const r2 = await withEnv({ ...gw, PATH: `${bin2}:${process.env.PATH}` }, () => deepsec({ root: root2, target: "pr", base: baseSha, model: "~deepseek/deepseek-flash-latest", effort: "low", max_cost_usd: 3.5, scratch }));
  const cmds2 = readFileSync(join(bin2, "log"), "utf8").split("\n").filter((l) => l.startsWith("CMD:")).map((l) => l.slice(4));
  assert.match(cmds2[0], /^init \.deepsec \. --id repo .*--model-auth local .*--through coverage --max-cost-usd 3\.5 /);
  assert.match(cmds2[1], new RegExp(`^process .*--diff ${baseSha}$`));
  assert.equal(cmds2.length, 2);
  assert.ok(r2.setup);
  assert.ok(r2.setup[".deepsec/.gitignore"], "the generated .gitignore is part of the setup");
  assert.equal(r2.review.incomplete, undefined);

  // A tree with no .deepsec: init runs through process under the cap, then only revalidate. At the cap (exit 3): its findings and
  // setup kept, the cap said as a gap, nothing more run.
  for (const cap of [false, true]) {
    const bin3 = fakeDeepsec();
    if (cap) writeFileSync(join(bin3, "cap"), "");
    const r3 = await withEnv({ ...gw, PATH: `${bin3}:${process.env.PATH}` }, () => deepsec({ root: repoRoot(), target: "tree", model: "~deepseek/deepseek-flash-latest", effort: "low", max_cost_usd: 7, scratch }));
    const cmds3 = readFileSync(join(bin3, "log"), "utf8").split("\n").filter((l) => l.startsWith("CMD:")).map((l) => l.slice(4));
    assert.match(cmds3[0], /^init .*--through process --max-cost-usd 7 /);
    assert.deepEqual(cmds3.map((c) => c.split(" ")[0]), cap ? ["init"] : ["init", "revalidate"]);
    assert.deepEqual([r3.review.covered, r3.review.findings.length, !!r3.setup], [["src/a.js"], 2, true]);
    if (cap) assert.match(r3.review.incomplete, /^deepsec stopped at its \$7 spend cap; deepsec left 1 file unanalysed/);
  }
  // init failing after it set up and processed part (a later batch failed): what it analysed is kept, the failure a gap.
  const bin4 = fakeDeepsec();
  writeFileSync(join(bin4, "late"), "");
  const r4 = await withEnv({ ...gw, PATH: `${bin4}:${process.env.PATH}` }, () => deepsec({ root: repoRoot(), target: "tree", model: "~deepseek/deepseek-flash-latest", effort: "low", max_cost_usd: 7, scratch }));
  assert.deepEqual([r4.review.covered, r4.review.findings.length, !!r4.setup], [["src/a.js"], 2, true]);
  assert.match(r4.review.incomplete, /^deepsec init: the engine stopped \(exit 1\); it said «AI processing completed with 1 failed batch\(es\)»/);
});

test("deepsec starts from the records earlier runs left, analyses a file again once its content changed, and leaves only what it changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "cr-ds-carry-")), files = join(dir, "files"), keep = join(dir, "keep"), root = repoRoot({ "src/d.js": "d\n" });
  const hash = (p) => createHash("sha256").update(readFileSync(join(root, p), "utf8")).digest("hex");
  const rec = (p, o) => ({ filePath: p, status: "analyzed", fileHash: hash(p), findings: [{ severity: "HIGH", title: `old in ${p}` }], lastScannedAt: "t0", ...o });
  // src/b.js changed since its record (another hash); src/c.js is gone from this commit; ../evil.js is out of the data folder.
  writeFileSync(join(dir, "carried"), gzipSync(JSON.stringify({ records: { "src/a.js": rec("src/a.js"), "src/b.js": rec("src/b.js", { fileHash: "old" }), "src/d.js": rec("src/d.js", { status: "processing", lockedByRunId: "r0" }), "src/c.js": { ...rec("src/a.js"), filePath: "src/c.js" }, "../evil.js": rec("src/a.js") } })));
  // A path that is a link now (src/l.js) is never read through: as good as gone.
  symlinkSync("/etc/hosts", join(root, "src/l.js"));
  const withLink = gzipSync(JSON.stringify({ records: { ...JSON.parse(gunzipSync(readFileSync(join(dir, "carried"))).toString("utf8")).records, "src/l.js": { ...rec("src/a.js"), filePath: "src/l.js" } } }));
  writeFileSync(join(dir, "carried"), withLink);
  const carried = layCarried(join(dir, "carried"), files, root);
  assert.deepEqual([[...carried.was.keys()].sort(), carried.gone.map(([p]) => p).sort()], [["src/a.js", "src/b.js", "src/d.js"], ["src/c.js", "src/l.js"]]);
  const read = (p) => JSON.parse(readFileSync(join(files, `${p}.json`), "utf8"));
  // Unchanged stays analysed; a changed file is pending with its findings dropped (deepsec's scan would keep it analysed); a
  // record a stopped run left mid-processing is pending again.
  assert.deepEqual([read("src/a.js").status, read("src/b.js").status, read("src/b.js").findings, read("src/d.js").status], ["analyzed", "pending", [], "pending"]);
  // The scan stamps every record it reads; process analyses src/b.js again and finds a new file.
  const write = (p, r) => writeFileSync(join(files, `${p}.json`), JSON.stringify(r));
  write("src/a.js", { ...read("src/a.js"), lastScannedAt: "t1" });
  write("src/b.js", { ...read("src/b.js"), status: "analyzed", findings: [{ severity: "LOW", title: "new" }] });
  write("src/e.js", rec("src/a.js", { filePath: "src/e.js" }));
  leave(carried, files, keep, true);
  const left = JSON.parse(gunzipSync(readFileSync(keep)).toString("utf8"));
  // src/a.js was restamped only (same content): a tree keeps that scan time, so a later removal of the path compares against it.
assert.deepEqual([Object.keys(left.records).sort(), left.removed.map(([p]) => p).sort()], [["src/a.js", "src/b.js", "src/d.js", "src/e.js"], ["src/c.js", "src/l.js"]]);
  // A record under a path that is now a file's folder (src/a.js/x) is gone, never a failed review.
  assert.deepEqual(layCarried(join(dir, "carried2"), files, root).gone, []);
  writeFileSync(join(dir, "carried2"), gzipSync(JSON.stringify({ records: { "src/a.js/x.js": { ...rec("src/a.js"), filePath: "src/a.js/x.js" } } })));
  assert.deepEqual(layCarried(join(dir, "carried2"), files, root).gone.map(([p]) => p), ["src/a.js/x.js"]);
});

test("a failed deepsec says why in the run's reason: its own error, from its jsonl on stdout, as data", async () => {
  const bin = fakeDeepsec();
  writeFileSync(join(bin, "fail"), "");
  const { ws, out } = treeBox({ "src/a.js": "const q = 1;\n" });
  await assert.rejects(withEnv({ ...gw, PATH: `${bin}:${process.env.PATH}` }, () => review({ spec: treeSpec(), ws, out })),
    /^Error: no finder finished: deepsec init: the engine stopped \(exit 1\); it said «Pi assistant error: 401: \{"message":"Missing Authentication header"\}»$/);
  // Failed batches: the error behind the summary leads, and a 402 is the spend limit.
  const ev = (event) => JSON.stringify({ type: "setup_event", event });
  const stdout = [ev({ type: "progress", phase: "process", message: "Batch 2/3 failed: 402: {\"error\":\"cap_reached\"} (0 in flight, 3/3 done)" }),
    ev({ type: "progress", phase: "process", message: "Processing stopped: quota/credits exhausted (0 analyses, 1 batch(es) failed before stop)" }),
    JSON.stringify({ type: "failure", code: "Error", message: "AI processing completed with 1 failed batch(es)" })].join("\n");
  assert.equal(said({ stdout, stderr: "" }), 'Batch 2/3 failed: 402: {"error":"cap_reached"} (0 in flight, 3/3 done) (AI processing completed with 1 failed batch(es))');
  // A specific terminal error stays as it is; a scan's or process's human output gives stderr and its batch error, both; else stdout.
  assert.equal(said({ stdout: [ev({ type: "progress", message: "Batch 1/2 failed: 402" }), JSON.stringify({ type: "failure", message: "Pi assistant error: 401" })].join("\n"), stderr: "" }), "Pi assistant error: 401");
  assert.equal(said({ stdout: "\x1b[1mBatch 1/4\x1b[0m: Batch 1/4 failed: 402 cap_reached (0 in flight)\nProcessing complete\n", stderr: "" }), "Batch 1/4 failed: 402 cap_reached (0 in flight)");
  assert.equal(said({ stdout: "", stderr: "a\nboom\n" }), "a boom");
  assert.equal(said({ stdout: "Batch 1/2 failed: timeout (0 in flight, 1/2 done)\n", stderr: "Error: 402 cap_reached\n" }), "Error: 402 cap_reached | Batch 1/2 failed: timeout (0 in flight, 1/2 done)");
  assert.equal(said({ stdout: "Batch 1/2 failed: 402 cap_reached\n", stderr: "(node) Warning: x\n" }), "(node) Warning: x | Batch 1/2 failed: 402 cap_reached");
  assert.match(said({ stdout: "Batch 1/2 failed: socket hang up\n", stderr: `${"w".repeat(400)}\n` }).slice(0, 200), /^w{95} \| Batch 1\/2 failed: socket hang up$/);
  assert.equal(said({ stdout: "Error: no project\n", stderr: "" }), "Error: no project");
});

test("repo content never runs with the token or leaks through a link: a committed binary, linked files, a root config", async () => {
  const outside = mkdtempSync(join(tmpdir(), "cr-outside-"));
  writeFileSync(join(outside, "secret"), "host secret\n");
  const scratch = mkdtempSync(join(tmpdir(), "cr-s-"));
  // A committed deepsec binary (node_modules only) and a committed INFO.md that links out of the checkout: scanned with the
  // image's deepsec, the linked INFO.md never read.
  const bin = fakeDeepsec(), root = repoRoot({ ".deepsec/node_modules/.bin/deepsec": `#!/bin/sh\ntouch "${outside}/ran"\n` });
  chmodSync(join(root, ".deepsec/node_modules/.bin/deepsec"), 0o755);
  mkdirSync(join(root, ".deepsec/data/repo"), { recursive: true });
  symlinkSync(join(outside, "secret"), join(root, ".deepsec/data/repo/INFO.md"));
  const a = await withEnv({ ...gw, PATH: `${bin}:${process.env.PATH}` }, () => deepsec({ root, target: "tree", model: "~deepseek/deepseek-flash-latest", effort: "low", scratch }));
  const log = readFileSync(join(bin, "log"), "utf8");
  assert.ok(!existsSync(join(outside, "ran")));
  assert.ok(!log.includes("CMD:init") && log.includes("CMD:scan"));
  assert.doesNotMatch(log, /host secret/);
  assert.equal(a.setup, undefined);
  // A committed config that is only a link (to a host file) is "set up": never init, so never read into a setup.
  const bin2 = fakeDeepsec(), root2 = repoRoot();
  mkdirSync(join(root2, ".deepsec"));
  symlinkSync(join(outside, "secret"), join(root2, ".deepsec/deepsec.config.ts"));
  const b = await withEnv({ ...gw, PATH: `${bin2}:${process.env.PATH}` }, () => deepsec({ root: root2, target: "tree", model: "~deepseek/deepseek-flash-latest", effort: "low", scratch }));
  assert.ok(!readFileSync(join(bin2, "log"), "utf8").includes("CMD:init"));
  assert.equal(b.setup, undefined);
  // A repo-root deepsec config (init's cwd would load it as code): refused before anything runs.
  const bin3 = fakeDeepsec(), root3 = repoRoot({ "deepsec.config.ts": "export default {}\n" });
  await assert.rejects(withEnv({ ...gw, PATH: `${bin3}:${process.env.PATH}` }, () => deepsec({ root: root3, target: "tree", model: "~deepseek/deepseek-flash-latest", effort: "low", scratch })), /deepsec\.config\.ts at its root/);
  assert.ok(!existsSync(join(bin3, "log")));
});

function treeBox(files) {
  const root = mkdtempSync(join(tmpdir(), "cr-tree-")), ws = join(root, "ws"), out = join(root, "out");
  mkdirSync(join(out, "home"), { recursive: true });
  lay(ws, files);
  return { ws, out };
}
const treeSpec = (p = {}) => ({ repo: "acme/app", head: A, base: E, incremental_from: E, pr: "1", target: "tree", option: "sec.deepsec", lens: "security", combo: JSON.stringify({ engine: "deepsec", model: "~deepseek/deepseek-flash-latest", effort: "low", max_cost_usd: 150, ignore: ["docs/**"] }), ...p });

test("an older DeepSec run that finishes last never overwrites a newer record of the same file", () => {
  const dir = mkdtempSync(join(tmpdir(), "cr-ds-store-")), store = deepsecStore(dir);
  const gz = (j) => gzipSync(JSON.stringify(j));
  const at = (p, t, o = {}) => ({ filePath: p, status: "analyzed", fileHash: `h-${t}`, lastScannedAt: t, lastScannedRunId: `run-${t}`, findings: [{ severity: "HIGH", title: `found at ${t}` }], ...o });
  const t1 = "2026-11-19T10:00:00Z", t2 = "2026-11-19T10:05:00Z";
  // A tree run of the newer commit (t2) finishes and is stored; the older commit's run (t1, started earlier) finishes last and leaves
  // its own record for the same file. Its tree run also names the path gone with the hash it had at t1, which isn't the held record's
  // hash, so that removal is refused too.
  store.write("acme/app", mergeRecords(undefined, gz({ records: { "src/a.ts": at("src/a.ts", t2) }, removed: [] }), true));
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: { "src/a.ts": at("src/a.ts", t1) }, removed: [["src/a.ts", "h-" + t1]] }), true));
  const held = () => JSON.parse(gunzipSync(store.read("acme/app")).toString("utf8")).records;
  assert.deepEqual([held()["src/a.ts"].lastScannedAt, held()["src/a.ts"].findings[0].title], [t2, `found at ${t2}`], "the newer snapshot stands");
  // A file the newer snapshot never saw is still taken from the older run: only a record the held one is newer than is refused.
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: { "src/b.ts": at("src/b.ts", t1) }, removed: [] }), true));
  assert.deepEqual(Object.keys(held()).sort(), ["src/a.ts", "src/b.ts"]);
  // A newer run's record of the same version (its fileHash) is taken, so a rescan that only restamped the file is kept.
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: { "src/a.ts": at("src/a.ts", t2, { lastScannedAt: "2026-11-19T10:09:00Z" }) }, removed: [] }), true));
  assert.equal(held()["src/a.ts"].lastScannedAt, "2026-11-19T10:09:00Z");
  // A newer run removed src/d.ts (its record deleted, a tombstone at t2). An older run that started before that, whose commit still had
  // the file, finishes last and leaves its analyzed record (t1): there is no held record to compare, but the tombstone refuses it, so
  // the file's obsolete findings never come back.
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: { "src/d.ts": at("src/d.ts", t2) }, removed: [] }), true));
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: {}, removed: [["src/d.ts", "h-" + t2, t2]] }), true));
  assert.equal(held()["src/d.ts"], undefined, "the newer run removed it");
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: { "src/d.ts": at("src/d.ts", t1) }, removed: [] }), true));
  assert.equal(held()["src/d.ts"], undefined, "an older run's record never resurrects a path a newer run saw gone");
  const tombstones = () => JSON.parse(gunzipSync(store.read("acme/app")).toString("utf8")).gone ?? {};
  assert.equal(tombstones()["src/d.ts"], t2, "the deletion leaves a tombstone at its scan time");
  // A run younger than the removal brings the file back (the commit re-added it): its record is newer than the tombstone, so it stands
  // and the tombstone goes.
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: { "src/d.ts": at("src/d.ts", "2026-11-19T10:20:00Z") }, removed: [] }), true));
  assert.ok(held()["src/d.ts"], "a record newer than the removal is kept");
  assert.equal(tombstones()["src/d.ts"], undefined, "the newer record supersedes the tombstone");
  // A restoration: the newer commit brought src/r.ts back unchanged (the same hash as the older run was handed); the older run's tree,
  // which lacks the file, names it gone with that hash. Its removal carries the scan time it was handed (t1), older than the held
  // record (t2), so the newer record stays; a removal from a run as new as the record still drops it.
  const h = "h-same";
  store.write("acme/app", mergeRecords(undefined, gz({ records: { "src/r.ts": at("src/r.ts", t2, { fileHash: h }) }, removed: [] }), true));
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: {}, removed: [["src/r.ts", h, t1]] }), true));
  assert.ok(held()["src/r.ts"], "an older run's removal never drops a newer same-hash record");
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: {}, removed: [["src/r.ts", h, t2]] }), true));
  assert.equal(held()["src/r.ts"], undefined, "the run as new as the record drops it");

  // Through the real leave(): a file the older commit lacks is carried as gone with the record's own scan time, so the removal the
  // service merges is the guarded one (not a timestamp-free tuple that would rely on the hash alone).
  const runRoot = mkdtempSync(join(tmpdir(), "cr-ds-gone-")), carried = join(dir, "carried-gone"), goneOut = join(dir, "gone.gz"), filesOut = join(dir, "gone-files");
  writeFileSync(carried, gz({ records: { "src/r.ts": { filePath: "src/r.ts", status: "analyzed", fileHash: h, lastScannedAt: t1 } } }));
  const laid = layCarried(carried, filesOut, runRoot); // src/r.ts is not in this commit: it is gone
  leave(laid, filesOut, goneOut, true);
  const removed = JSON.parse(gunzipSync(readFileSync(goneOut)).toString("utf8")).removed;
  assert.deepEqual(removed, [["src/r.ts", h, t1]], "the gone record carries its fileHash and scan time");
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: {}, removed }), true));
  store.write("acme/app", mergeRecords(undefined, gz({ records: { "src/r.ts": at("src/r.ts", t2, { fileHash: h }) }, removed: [] }), true));
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: {}, removed }), true));
  assert.ok(held()["src/r.ts"], "the older run's gone record, applied after the newer one stored, does not drop the newer record");
});

test("a tree rescan that only restamps a file still guards its removal: the newer scan time is left and refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "cr-ds-restamp-")), gz = (j) => gzipSync(JSON.stringify(j));
  const root = repoRoot({ "src/a.js": "a\n", "src/c.js": "c\n" }), files = join(dir, "files"), keep = join(dir, "keep");
  const hash = (p) => createHash("sha256").update(readFileSync(join(root, p), "utf8")).digest("hex");
  const t1 = "2026-11-19T10:00:00Z", t2 = "2026-11-19T10:05:00Z";
  // The newer commit (t2) brought src/c.js back unchanged: its scan only restamped the carried record (same hash), leaving no other change.
  writeFileSync(join(dir, "carried"), gz({ records: { "src/c.js": { filePath: "src/c.js", status: "analyzed", fileHash: hash("src/c.js"), findings: [{ severity: "HIGH", title: "c" }], lastScannedAt: t1 } } }));
  const carried = layCarried(join(dir, "carried"), files, root);
  writeFileSync(join(files, "src/c.js.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(files, "src/c.js.json"), "utf8")), lastScannedAt: t2 }));
  leave(carried, files, keep, true);
  const left = JSON.parse(gunzipSync(readFileSync(keep)).toString("utf8")).records;
  assert.equal(left["src/c.js"].lastScannedAt, t2, "a restamped-only record is left so the store keeps the newer scan time");
  // The older commit (t1), which lacked src/c.js, finishes last and names it gone with the hash and time it was handed: the stored newer
  // timestamp (from the restamp) refuses the removal, so the restored file's findings stay.
  const store = deepsecStore(join(dir, "store"));
  store.write("acme/app", mergeRecords(undefined, gz({ records: { "src/c.js": left["src/c.js"] }, removed: [] }), true));
  store.write("acme/app", mergeRecords(store.read("acme/app"), gz({ records: {}, removed: [["src/c.js", hash("src/c.js"), t1]] }), true));
  assert.ok(JSON.parse(gunzipSync(store.read("acme/app")).toString("utf8")).records["src/c.js"], "the older removal never drops the restamped record");
});

test("a record with no scan time (a run that leaves a fresh one) still lays over an older one; only a strictly newer held record refuses", () => {
  const gz = (j) => gzipSync(JSON.stringify(j));
  const rec = (p, t, o = {}) => ({ filePath: p, status: "analyzed", ...(t ? { lastScannedAt: t } : {}), ...o });
  // A held record from t2 and a run that names no scan time for the same file (the scan stamped nothing, e.g. a match only): taken.
  const merged = mergeRecords(gz({ records: { "src/a.ts": rec("src/a.ts", "t2", { fileHash: "h2" }) } }), gz({ records: { "src/a.ts": rec("src/a.ts", undefined, { fileHash: "h3", findings: [{ severity: "HIGH", title: "new" }] }) }, removed: [] }), true);
  assert.deepEqual(JSON.parse(gunzipSync(merged).toString("utf8")).records["src/a.ts"].fileHash, "h3");
});
