import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parity } from "../../evals/parity.ts";
import { textFree, type Report } from "../../evals/report.ts";

// The parity run on an invented manifest: no model, no Postgres, no private data.

const dir = mkdtempSync(join(tmpdir(), "parity-"));
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const bytes = "frozen day file";
const manifest = (hash: string) => ({ frozen_at: "2030-01-09T00:00:00.000Z", first_tape_day: "2030-01-02", days: [{ day: "2030-01-01", file: "frozen/2030-01-01.ndjson.gz", sha256: hash, records_by_flow: { intake: 1 } }] });
const put = (name: string, body: unknown) => {
  const path = join(dir, name);
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  return path;
};
// Only the fields the parity summary reads; cast so the invented report tracks the harness without copying its whole shape.
const report = (workload: "intake" | "aiden", verdict: "pass" | "insufficient"): Report =>
  ({
  workload,
  window: { from: "2030-01-02", to: "2030-01-01", days: 2 },
  model: "~test/model-latest",
  effort: "high",
  prompts: {},
  coverage: { eligible: 4, covered: 3, rate: 0.75, uncovered: {}, unmapped: {}, tape_miss: 1, unscored: 0 },
  cost: { calls_per_case: 3, usd_per_case: 0.0123, cached_share: 0.5, fix_share: 0, failed: 0 },
  baseline: { calls_per_case: 4, usd_per_case: 0.02, cached_share: 0.4 },
  score: { verdict, failed: verdict === "pass" ? [] : ["size"] },
  }) as unknown as Report;

beforeAll(() => {
  Bun.spawnSync(["mkdir", "-p", join(dir, "frozen")]);
  put("frozen/2030-01-01.ndjson.gz", bytes);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cli = (manifestPath: string) => Bun.spawnSync(["bun", join(import.meta.dirname, "../../evals/parity.ts"), "--manifest", manifestPath, "--release", "abc123", "--store", dir], { env: { ...process.env, OPENROUTER_EVAL_KEY_FILE: "" } });

test("parity refuses a changed fixture", () => {
  const ok = put("ok.json", manifest(sha(bytes)));
  const bad = put("bad.json", manifest(sha("something else")));
  const changed = cli(bad);
  expect(changed.exitCode).not.toBe(0);
  expect(changed.stderr.toString()).toContain("frozen/2030-01-01.ndjson.gz");
  expect(changed.stderr.toString()).toContain("changed");
  // A matching file passes verification: the run goes on, and a missing eval key is reported per workload, not as an exit.
  const run = cli(ok);
  expect(run.exitCode).toBe(0);
  expect(run.stderr.toString()).toContain("OPENROUTER_EVAL_KEY_FILE");
  expect(JSON.parse(run.stdout.toString()).workloads.aiden.verdict).toBe("error");
  const missing = put("missing.json", { ...manifest(sha(bytes)), days: [{ ...manifest("").days[0], file: "frozen/gone.ndjson.gz", sha256: sha(bytes) }] });
  const gone = cli(missing);
  expect(gone.exitCode).not.toBe(0);
  expect(gone.stderr.toString()).toContain("frozen/gone.ndjson.gz");
});

test("parity yields one JSON with every workload's verdict, and no text", async () => {
  const path = put("two.json", manifest(sha(bytes)));
  const seen: string[] = [];
  const out = await parity({
    manifest: path,
    release: "abc123",
    store: dir,
    run: async (workload, files, window) => {
      seen.push(`${workload}:${files.length}:${window.from}`);
      return report(workload === "intake" ? "intake" : "aiden", "pass");
    },
  });
  expect(seen).toEqual(["intake:1:2030-01-02", "aiden:1:2030-01-02"]);
  expect(out.release).toBe("abc123");
  expect(out.manifest_sha256).toBe(sha(JSON.stringify(manifest(sha(bytes)))));
  expect(out.workloads["aiden"]).toMatchObject({ verdict: "pass", coverage: { rate: 0.75 }, usd_per_case: 0.0123, model: "~test/model-latest" });
  expect(out.workloads["intake"]).toMatchObject({ verdict: "pass" });
  expect(out.workloads["coding"]).toMatchObject({ verdict: "unavailable" });
  expect(out.workloads["review"]).toMatchObject({ verdict: "unavailable" });
  expect(textFree(out)).toBe(true);
  // A workload whose run fails is an error, and its words never reach the report.
  const failed = await parity({ manifest: path, release: "abc123", store: dir, run: async () => Promise.reject(new Error("private text in an error")) });
  expect(failed.workloads["aiden"]).toMatchObject({ verdict: "error" });
  expect(JSON.stringify(failed)).not.toContain("private text");
});
