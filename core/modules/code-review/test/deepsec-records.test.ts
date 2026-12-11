import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { layCarried, leave } from "../recipe/deepsec.ts";
import { INPUT_MAX, mergeRecords, mergeText } from "../src/deepsec-store.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { drain, finishCheck, keptFiles, keptSlow, settle, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

// deepsec's records between runs (legacy deepsec-store.ts and the engine's `deepsecData`/`absorbDeepsec`): handed in as a check input
// (base64 text of the gzip), the changed ones laid over the held ones when the check ends.

// One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';
const gz = (j: unknown) => gzipSync(JSON.stringify(j));
const text = (j: unknown) => gz(j).toString("base64");
const held = (b: Buffer) => JSON.parse(gunzipSync(b).toString("utf8"));
const rec = (p: string, t: string, o: Record<string, unknown> = {}) => ({ filePath: p, status: "analyzed", fileHash: `h-${t}`, lastScannedAt: t, findings: [{ severity: "HIGH", title: `found at ${t}` }], ...o });
const t1 = "2026-11-19T10:00:00Z";
const t2 = "2026-11-19T10:05:00Z";

test("an older deepsec run that finishes last never overwrites a newer record of the same file", () => {
  const records = (b: Buffer) => held(b).records;
  let store = mergeRecords(undefined, gz({ records: { "src/a.ts": rec("src/a.ts", t2) }, removed: [] }), true);
  // The older commit's run (t1) finishes last: its record is refused, and so is its removal, which names another hash.
  store = mergeRecords(store, gz({ records: { "src/a.ts": rec("src/a.ts", t1) }, removed: [["src/a.ts", `h-${t1}`]] }), true);
  expect([records(store)["src/a.ts"].lastScannedAt, records(store)["src/a.ts"].findings[0].title]).toEqual([t2, `found at ${t2}`]);
  // A file the newer snapshot never saw is still taken from the older run.
  store = mergeRecords(store, gz({ records: { "src/b.ts": rec("src/b.ts", t1) }, removed: [] }), true);
  expect(Object.keys(records(store)).sort()).toEqual(["src/a.ts", "src/b.ts"]);
  // A pending record of the same file version (a check that never analysed it) never replaces the analysis another run saved.
  const pending = { filePath: "src/a.ts", status: "pending", fileHash: `h-${t2}` };
  expect(records(mergeRecords(store, gz({ records: { "src/a.ts": pending }, removed: [] }), false))["src/a.ts"].status).toBe("analyzed");
  expect(records(mergeRecords(store, gz({ records: { "src/a.ts": { ...pending, fileHash: "h-new" } }, removed: [] }), false))["src/a.ts"].status).toBe("pending");
  // A newer run's record of the same version is taken, so a rescan that only restamped the file is kept.
  store = mergeRecords(store, gz({ records: { "src/a.ts": rec("src/a.ts", t2, { lastScannedAt: "2026-11-19T10:09:00Z" }) }, removed: [] }), true);
  expect(records(store)["src/a.ts"].lastScannedAt).toBe("2026-11-19T10:09:00Z");
  // A newer run removed src/d.ts (a tombstone at t2): an older run's record of it never resurrects it.
  store = mergeRecords(store, gz({ records: { "src/d.ts": rec("src/d.ts", t2) }, removed: [] }), true);
  store = mergeRecords(store, gz({ records: {}, removed: [["src/d.ts", `h-${t2}`, t2]] }), true);
  expect(records(store)["src/d.ts"]).toBeUndefined();
  store = mergeRecords(store, gz({ records: { "src/d.ts": rec("src/d.ts", t1) }, removed: [] }), true);
  expect(records(store)["src/d.ts"]).toBeUndefined();
  expect(held(store).gone["src/d.ts"]).toBe(t2);
  // A record newer than the removal brings the file back and the tombstone goes.
  store = mergeRecords(store, gz({ records: { "src/d.ts": rec("src/d.ts", "2026-11-19T10:20:00Z") }, removed: [] }), true);
  expect(records(store)["src/d.ts"]).toBeDefined();
  expect(held(store).gone["src/d.ts"]).toBeUndefined();
  // A restoration to the same hash: the older run's removal (carrying the time it was handed) never drops the newer record.
  let r = mergeRecords(undefined, gz({ records: { "src/r.ts": rec("src/r.ts", t2, { fileHash: "h-same" }) }, removed: [] }), true);
  r = mergeRecords(r, gz({ records: {}, removed: [["src/r.ts", "h-same", t1]] }), true);
  expect(records(r)["src/r.ts"]).toBeDefined();
  r = mergeRecords(r, gz({ records: {}, removed: [["src/r.ts", "h-same", t2]] }), true);
  expect(records(r)["src/r.ts"]).toBeUndefined();
});

test("the records go in and out of the box as base64 text: a file the commit lacks is carried as gone with its own hash and scan time", () => {
  const dir = mkdtempSync(join(tmpdir(), "cr-ds-"));
  const root = mkdtempSync(join(tmpdir(), "cr-ds-root-")), carried = join(dir, "carried"), out = join(dir, "keep"), files = join(dir, "files");
  writeFileSync(join(root, "a.ts"), "a\n");
  const hash = createHash("sha256").update("a\n").digest("hex");
  writeFileSync(carried, text({ records: { "a.ts": { filePath: "a.ts", status: "analyzed", fileHash: hash, lastScannedAt: t1, findings: [{ severity: "HIGH", title: "x" }] }, "gone.ts": { filePath: "gone.ts", status: "analyzed", fileHash: "h", lastScannedAt: t1 } } }));
  const laid = layCarried(carried, files, root);
  // An unchanged file stays analysed, one the commit lacks is gone.
  expect(JSON.parse(readFileSync(join(files, "a.ts.json"), "utf8")).status).toBe("analyzed");
  leave(laid, files, out, true);
  const left = held(Buffer.from(readFileSync(out, "utf8"), "base64"));
  expect(left.removed).toEqual([["gone.ts", "h", t1]]);
  // The merge of what the box left over the held records is the text the table holds.
  const merged = mergeText(undefined, readFileSync(out, "utf8"), true);
  expect(held(Buffer.from(merged, "base64")).records).toEqual({});
});

const deepsecAudit = async (x: HostWorld, commit: string) => {
  const r = await x.host.workers.invoke("code-review", "tool:code_review.code_review_audit", { repo: REPO, commit, options: ["sec.deepsec"], paths: ["go.mod"] }, 20_000, { bound: { connection: "code_review", account: "default" }, ref: { ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } as never });
  if (!("ok" in r)) throw new Error(r.why);
  const run = (r.value as { runs: { run: string }[] }).runs[0]!.run;
  // The tool only queues and asks for the work pass, which the kernel delivers: it starts the run as its check.
  await drain(x);
  expect((await x.db.owner.pool.query(`select 1 from ${T}.runs where id = $1 and check_id is not null`, [run])).rowCount).toBe(1);
  return run;
};
const checkOf = async (x: HostWorld, run: string) => String((await x.db.owner.pool.query(`select check_id from ${T}.runs where id = $1`, [run])).rows[0]?.check_id);
const specOf = async (x: HostWorld, run: string) => ((await x.core.store.pool.query("select spec from core.sandboxes where id = $1", [await checkOf(x, run)])).rows[0]?.spec as { spec: Record<string, string> }).spec;
const stored = async (x: HostWorld) => (await x.db.owner.pool.query(`select data from ${T}.deepsec_records where repo = $1`, [REPO])).rows[0]?.data as string | undefined;

test("a deepsec run is handed the repo's earlier records and its changed ones are laid over them, whatever the review came to", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }] }] } });
  const first = await deepsecAudit(h, A);
  // Nothing is held yet: the run starts with no records.
  expect((await specOf(h, first)).deepsec_data).toBe("");
  keptFiles.set(await checkOf(h, first), text({ records: { "src/a.ts": rec("src/a.ts", t1) }, removed: [] }));
  await finishCheck(h, first, { findings: [] });
  expect(held(Buffer.from((await stored(h))!, "base64")).records["src/a.ts"].lastScannedAt).toBe(t1);

  // The next run is handed them: the check's input is the held text, uploaded by its digest.
  const second = await deepsecAudit(h, B);
  const sha = (await specOf(h, second)).deepsec_data;
  expect(sha).toBe(createHash("sha256").update((await stored(h))!).digest("hex"));
  expect((await h.core.store.pool.query("select 1 from core.staged_files where module = 'code-review' and key like $1", [`%${sha}`])).rowCount).toBe(1);
  // It fails, yet what it analysed is kept.
  keptFiles.set(await checkOf(h, second), text({ records: { "src/b.ts": rec("src/b.ts", t2) }, removed: [] }));
  await finishCheck(h, second, { findings: [] }, { verdict: "fail" });
  expect(Object.keys(held(Buffer.from((await stored(h))!, "base64")).records).sort()).toEqual(["src/a.ts", "src/b.ts"]);
  expect((await h.db.owner.pool.query(`select status from ${T}.runs where id = $1`, [second])).rows[0]?.status).toBe("failed");

  // A kept file that isn't records changes nothing and never fails the run.
  const third = await deepsecAudit(h, "c".repeat(40));
  const before = await stored(h);
  keptFiles.set(await checkOf(h, third), "not records");
  await finishCheck(h, third, { findings: [] });
  expect(await stored(h)).toBe(before);
  expect((await h.db.owner.pool.query(`select status from ${T}.runs where id = $1`, [third])).rows[0]?.status).toBe("done");
});

test("records more than a check input holds are not handed in: the run starts afresh", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }] }] } });
  await h.db.owner.pool.query(`insert into ${T}.deepsec_records (repo, data) values ($1, $2)`, [REPO, "A".repeat(INPUT_MAX + 1)]);
  expect((await specOf(h, await deepsecAudit(h, A))).deepsec_data).toBe("");
});

test("records that grow past the cap are dropped, so the next run starts afresh instead of replaying a stale snapshot", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }] }] } });
  const first = await deepsecAudit(h, A);
  await h.db.owner.pool.query(`insert into ${T}.deepsec_records (repo, data) values ($1, $2)`, [REPO, text({ records: { "src/a.ts": rec("src/a.ts", t1) } })]);
  // A kept file whose merge is over the cap (incompressible text).
  const big = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`src/f${i}.ts`, rec(`src/f${i}.ts`, t2, { fileHash: createHash("sha256").update(String(i)).digest("hex"), findings: [{ title: Array.from({ length: 10 }, (_, k) => createHash("sha512").update(`x${i}-${k}`).digest("hex")).join("") }] })]));
  keptFiles.set(await checkOf(h, first), text({ records: big, removed: [] }));
  await finishCheck(h, first, { findings: [] });
  expect(await stored(h)).toBeUndefined();
});

test("no room for a finished run's kept records settles nothing, so the continuation merges them", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }] }] } });
  const run = await deepsecAudit(h, A);
  const check = await checkOf(h, run);
  keptFiles.set(check, text({ records: { "src/a.ts": rec("src/a.ts", t1) }, removed: [] }));
  // The read takes 16 s against a 30 s pass's 15 s of room: it stops the settle instead of dropping the records.
  keptSlow.set(check, 16_000);
  await finishCheck(h, run, { findings: [] }, { settle: false });
  expect((await h.db.owner.pool.query(`select 1 from ${T}.finished where check_id = $1`, [check])).rowCount).toBe(1);
  await workPass(h, 30_000);
  expect(await stored(h)).toBeUndefined();
  expect((await h.db.owner.pool.query(`select status from ${T}.runs where id = $1`, [run])).rows[0]?.status).toBe("running");
  expect((await h.db.owner.pool.query(`select 1 from ${T}.finished where check_id = $1`, [check])).rowCount).toBe(1);
  // Room again: the records are merged and the run settles.
  keptSlow.delete(check);
  await settle(h);
  expect(held(Buffer.from((await stored(h))!, "base64")).records["src/a.ts"].lastScannedAt).toBe(t1);
  expect((await h.db.owner.pool.query(`select status from ${T}.runs where id = $1`, [run])).rows[0]?.status).toBe("done");
  expect((await h.db.owner.pool.query(`select 1 from ${T}.finished where check_id = $1`, [check])).rowCount).toBe(0);
}, 60_000);
