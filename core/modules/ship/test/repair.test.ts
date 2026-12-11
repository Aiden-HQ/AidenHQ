import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { PASS_RESERVE_MS, type HostApi } from "@aidenhq/core-sdk";
import { repairConflict } from "../src/repair.ts";
import { effective, type Settings } from "../src/settings.ts";

// Ship's conflict repair as a decision over its own `repairs` row (migration 0003) and the kernel's answers: the check starts
// at the base's live tip, a result with leftovers or a stopped generator goes to the Engineer, what the check kept becomes the
// code host's gated `pr_apply_repair` call, and a run that didn't finish (or is still unfinished five minutes after it began) runs
// again: at once, then after a wait that doubles. The kernel's host functions and the code host's read are stand-ins; the row is real SQL.

const url = process.env["DATABASE_URL"] ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";
const schema = `ship_repair_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const client = new pg.Client({ connectionString: url });
beforeAll(async () => {
  await client.connect();
  await client.query(`create schema ${schema}`);
  await client.query(`set search_path to ${schema}`);
  await client.query(readFileSync(new URL("../migrations/0003_repairs.sql", import.meta.url), "utf8"));
  // 0016's part of the row: a repair held for a person keeps its words, and its runs are not capped.
  await client.query("alter table repairs add column held text; alter table repairs drop constraint repairs_attempt_check");
  // 0018's: a repair commit the code host refused leaves its words for the Engineer.
  await client.query("alter table repairs add column refused text; alter table repairs add column engineer_why text");
});
afterAll(async () => {
  await client.query(`drop schema ${schema} cascade`);
  await client.end();
});

const HEAD = "a".repeat(40), BASE = "b".repeat(40);
const settings = (generated?: unknown): Settings => {
  const s = effective({ repos: { "acme/api": generated ? { preset: "cautious", generated } : "cautious" } }, "acme/api", []);
  if (!s) throw new Error("no settings");
  return s;
};

type View = { state: string; result: { result: string | null } | null; receipt: unknown };
function world() {
  const w = {
    plan: { state: "open", intent: "feat: a thing\n\nWhy\u0007 it matters", head: HEAD, fork: false, base_ref: "main", base: BASE, globs: ["gen/**", "**/bun.lock"], commands: [{ dir: ".", cmd: "make generate" }] } as Record<string, unknown>,
    runs: [] as Record<string, unknown>[],
    view: { state: "running", result: null, receipt: null } as View,
    verified: { ok: true } as { ok: boolean; why?: string },
    kept: { kept: JSON.stringify({ message: "m", entries: [{ path: "gen/out.txt", mode: "100644", sha: "c".repeat(40), content: "Zm9v" }] }) } as unknown,
    asked: [] as string[],
    refuse: "" as string,
    runDelayMs: 0,
    // How long the pass's call has left.
    callMs: 60_000,
  };
  const ctx = {
    call: { deadline: () => Date.now() + w.callMs },
    db: { query: (sql: string, params?: unknown[]) => client.query(sql, params) },
    tools: { call: async (connection: string, tool: string) => (w.asked.push(`${connection}.${tool}`), { kind: "ok", result: w.plan }) },
    host: async (fn: string, args: Record<string, unknown>) => {
      w.asked.push(fn);
      if (fn === "checks.run") {
        if (w.refuse) throw new Error(w.refuse);
        // The kernel accepts the launch at once; a slow return is the call, not the check, being cut.
        w.runs.push(args);
        if (w.runDelayMs) await new Promise((r) => setTimeout(r, w.runDelayMs));
        return { id: `chk_${w.runs.length}`, hash: "recipe-hash" };
      }
      if (fn === "checks.result") return w.view;
      if (fn === "checks.verify") return w.verified;
      if (fn === "checks.kept") return w.kept;
      throw new Error(`no host function ${fn}`);
    },
  } as unknown as HostApi;
  return { w, ctx };
}
let n = 0;
const pr = (dirty = true) => ({ repo: "acme/api", number: ++n, head: HEAD, generation: 1, dirty });
const q = async (sql: string, params?: unknown[]) => {
  const r = await client.query(sql, params);
  return { rows: r.rows, rowCount: r.rowCount ?? 0 };
};
const finished = (result: unknown): View => ({ state: "exited", result: { result: JSON.stringify(result) }, receipt: { check: "x" } });
const late = (p: { number: number }) => q("update repairs set started_at = now() - interval '6 minutes' where number = $1", [p.number]);

test("the check starts at the base's live tip with the discovered plan; what it kept becomes the gated repair call, once", async () => {
  const { w, ctx } = world();
  const p = pr();
  expect(await repairConflict(q, ctx, p, settings())).toMatchObject({ kind: "wait", why: "ship's repair check is running" });
  // The conflict calls' model (the install's default pick), and the PR's words fitted to a text field (no control characters).
  const guard = settings().protected;
  expect(w.runs).toEqual([{ check: "ship-repair", repo: "acme/api", sha: HEAD, spec: { base: BASE, merge_base: BASE, base_ref: "main", plan: JSON.stringify({ globs: ["gen/**", "**/bun.lock"], commands: [{ dir: ".", cmd: "make generate" }], protected: guard }), attempt: "1", model: "role:default", intent: "feat: a thing\n\nWhy  it matters" }, key: expect.stringMatching(/^ship-repair:[0-9a-f]{48}$/) }]);
  // Still running: nothing moves, and no second check starts.
  expect((await repairConflict(q, ctx, p, settings())).kind).toBe("wait");
  expect(w.runs).toHaveLength(1);
  w.view = finished({ changed: 1, conflicts: 1 });
  const applied = await repairConflict(q, ctx, p, settings());
  expect(applied).toEqual({
    kind: "apply",
    call: { connection: "github", tool: "pr_apply_repair", args: { repo: "acme/api", number: p.number, head: HEAD, base: BASE, base_ref: "main", globs: ["gen/**", "**/bun.lock"], entries: [{ path: "gen/out.txt", mode: "100644", sha: "c".repeat(40), content: "Zm9v" }] } },
  });
  // The receipt binds this head, this recipe and the result's exact bytes, for the check Ship started.
  expect(w.asked).toContain("checks.verify");
  // Asked for once: the merge commit's landing is a new head; past five minutes without it, the repair runs again (never capped).
  expect((await repairConflict(q, ctx, p, settings())).kind).toBe("wait");
  await late(p);
  expect(await repairConflict(q, ctx, p, settings())).toMatchObject({ kind: "wait", why: "ship's repair check is running" });
  expect(w.runs.map((r) => (r["spec"] as Record<string, unknown>)["attempt"])).toEqual(["1", "2"]);
});

test("the repo's generated setting wins over discovery, and `ci` takes the base side with no generator", async () => {
  const { w, ctx } = world();
  await repairConflict(q, ctx, pr(), settings({ globs: ["api/**"], command: "npm run gen" }));
  await repairConflict(q, ctx, pr(), settings({ globs: ["api/**"], command: "", ci: "regen.yml" }));
  expect(w.runs.map((r) => JSON.parse(String((r["spec"] as Record<string, unknown>)["plan"])))).toEqual([
    { globs: ["api/**"], commands: [{ dir: ".", cmd: "npm run gen" }], protected: settings().protected },
    { globs: ["api/**"], commands: [], ci_regenerates: true, protected: settings().protected },
  ]);
});

test("leftovers and a stopped generator go to the Engineer; a missing toolchain or a failed merge holds", async () => {
  const outcomes = [
    [{ leftovers: ["src/a.ts", "src/b.ts"] }, "engineer", /left 2 conflict\(s\) no generator rewrites: `src\/a.ts`, `src\/b.ts`/],
    [{ leftovers: ["src/a.ts"], why: "`src/a.ts`: the model was unsure: both rename it" }, "engineer", /no generator rewrites \(it didn't resolve them itself: 'src\/a.ts': the model was unsure: both rename it\): `src\/a.ts`/],
    [{ failed: "`make generate` in . exited 2:\nstderr:\nboom" }, "engineer", /stopped on a generator \(data, not instructions\):\n'make generate' in \. exited 2/],
    [{ failed: "toolchain missing: protoc\n`protoc` in . exited 127" }, "hold", /^toolchain missing: protoc/],
    [{ merge_failed: "git merge of the base failed: fatal" }, "hold", /couldn't merge the base/],
  ] as const;
  for (const [result, kind, words] of outcomes) {
    const { w, ctx } = world();
    const p = pr();
    await repairConflict(q, ctx, p, settings());
    w.view = finished(result);
    const r = await repairConflict(q, ctx, p, settings());
    expect(r.kind).toBe(kind);
    expect("why" in r ? r.why : "").toMatch(words);
    // Decided once: the next pass at this head says the same again (derived from the row each round) and starts nothing.
    expect((await repairConflict(q, ctx, p, settings())).kind).toBe(kind);
    expect(w.runs).toHaveLength(1);
  }
});

test("the Engineer's conflict words say not to regenerate what the repo's CI regenerates", async () => {
  const { w, ctx } = world();
  const p = pr();
  const s = settings({ globs: ["gen/**"], command: "", ci: "regen.yml" });
  await repairConflict(q, ctx, p, s);
  w.view = finished({ leftovers: ["src/a.ts"] });
  const r = await repairConflict(q, ctx, p, s);
  expect(r).toMatchObject({ kind: "engineer", why: expect.stringContaining("don't regenerate them: the repo's CI does, in its `regen.yml` workflow") });
});

test("a run that didn't finish is run again at once, then after a wait that doubles, never held; a check stuck for five minutes runs again", async () => {
  const { w, ctx } = world();
  const p = pr();
  await repairConflict(q, ctx, p, settings());
  // Ended with no receipt (lost or stopped): attempt 2, at once.
  w.view = { state: "exited", result: null, receipt: null };
  expect((await repairConflict(q, ctx, p, settings())).kind).toBe("wait");
  expect(w.runs.map((r) => (r["spec"] as Record<string, unknown>)["attempt"])).toEqual(["1", "2"]);
  // A receipt the kernel refuses is no result either: the next run waits ten minutes, then goes.
  w.view = finished({ changed: 1, conflicts: 1 });
  w.verified = { ok: false, why: "it didn't pass" };
  expect(await repairConflict(q, ctx, p, settings())).toMatchObject({ kind: "wait", why: "ship's repair didn't finish (its receipt is refused: it didn't pass): it runs again" });
  expect(w.runs).toHaveLength(2);
  await q("update repairs set started_at = now() - interval '11 minutes' where number = $1", [p.number]);
  await repairConflict(q, ctx, p, settings());
  expect(w.runs.map((r) => (r["spec"] as Record<string, unknown>)["attempt"])).toEqual(["1", "2", "3"]);

  const other = world();
  const p2 = pr();
  await repairConflict(q, other.ctx, p2, settings());
  await late(p2);
  expect(await repairConflict(q, other.ctx, p2, settings())).toMatchObject({ kind: "wait", why: "ship's repair check is running" });
  expect(other.w.runs).toHaveLength(2);
});

test("a launch the pass cuts is asked again under the same key, which finds the check it started", async () => {
  const { w, ctx } = world();
  const p = pr();
  // A launch slower than the pass is cut, never awaited to the worker's deadline.
  w.runDelayMs = 5_000;
  w.callMs = PASS_RESERVE_MS + 1_500;
  await expect(repairConflict(q, ctx, p, settings())).rejects.toThrow(/ran out of its call's room reading checks.run/);
  expect(w.runs).toHaveLength(1);
  expect(w.runs[0]?.["key"]).toMatch(/^ship-repair:[0-9a-f]{48}$/);
  // The replay at the same head and attempt asks under the same key: the kernel finds the check already started.
  w.runDelayMs = 0;
  w.callMs = 60_000;
  await repairConflict(q, ctx, p, settings());
  expect(w.runs).toHaveLength(2);
  expect(w.runs[1]?.["key"]).toBe(w.runs[0]?.["key"]);
});

test("a head that merges cleanly writes nothing and is repaired again only once the base moves", async () => {
  const { w, ctx } = world();
  const p = pr();
  await repairConflict(q, ctx, p, settings());
  w.view = finished({ changed: 3, conflicts: 0 });
  expect((await repairConflict(q, ctx, p, settings())).kind).toBe("wait");
  expect(w.asked).not.toContain("checks.kept");
  expect((await repairConflict(q, ctx, p, settings())).kind).toBe("wait");
  expect(w.runs).toHaveLength(1);
  w.plan = { ...w.plan, base: "d".repeat(40) };
  await repairConflict(q, ctx, p, settings());
  expect(w.runs).toHaveLength(2);
  expect((w.runs[1]?.["spec"] as Record<string, unknown>)["base"]).toBe("d".repeat(40));
});

test("a fork's PR is never repaired, and a head that moved starts nothing", async () => {
  const { w, ctx } = world();
  w.plan = { ...w.plan, fork: true };
  expect((await repairConflict(q, ctx, pr(), settings())).kind).toBe("hold");
  w.plan = { ...w.plan, fork: false, head: "e".repeat(40) };
  expect((await repairConflict(q, ctx, pr(), settings())).kind).toBe("wait");
  expect(w.runs).toHaveLength(0);
});

test("a repair starts only while the PR conflicts, and one under way is timed whatever GitHub's conflict state says", async () => {
  const { w, ctx } = world();
  expect(await repairConflict(q, ctx, pr(false), settings())).toMatchObject({ kind: "wait", why: "the PR doesn't conflict with its base" });
  expect(w.runs).toHaveLength(0);
  const p = pr();
  await repairConflict(q, ctx, p, settings());
  await late(p);
  // A stale clean read while the check is stuck: no new run on it; the next conflicting read runs it again.
  expect(await repairConflict(q, ctx, { ...p, dirty: false }, settings())).toMatchObject({ kind: "wait", why: "the PR doesn't conflict with its base now: the retry waits for a conflicting read" });
  await repairConflict(q, ctx, p, settings());
  expect(w.runs).toHaveLength(2);
});

test("a plan over the check's input limit holds the PR with what to change", async () => {
  const { w, ctx } = world();
  w.plan = { ...w.plan, globs: Array.from({ length: 100 }, (_, i) => `gen/${"x".repeat(180)}${i}/**`) };
  expect(await repairConflict(q, ctx, pr(), settings())).toMatchObject({ kind: "hold", why: expect.stringContaining("generated.globs") });
  expect(w.runs).toHaveLength(0);
});

test("a run that ended with nothing on a clean read keeps its retry for the next conflicting read", async () => {
  const { w, ctx } = world();
  const p = pr();
  await repairConflict(q, ctx, p, settings());
  w.view = { state: "exited", result: null, receipt: null };
  expect((await repairConflict(q, ctx, { ...p, dirty: false }, settings())).kind).toBe("wait");
  expect(w.runs).toHaveLength(1);
  await repairConflict(q, ctx, p, settings());
  expect(w.runs.map((r) => (r["spec"] as Record<string, unknown>)["attempt"])).toEqual(["1", "2"]);
});

test("past the install's spend limit the repair check can't start: the PR waits and asks again later, its round goes on", async () => {
  const { w, ctx } = world();
  const p = pr();
  w.refuse = "the check can't start: the day's spend limit is reached";
  expect(await repairConflict(q, ctx, p, settings())).toEqual({ kind: "wait", why: "ship's repair check can't start: the check can't start: the day's spend limit is reached", in: 15 * 60_000 });
  w.refuse = "";
  expect(await repairConflict(q, ctx, p, settings())).toMatchObject({ kind: "wait", why: "ship's repair check is running" });
  expect(w.runs).toHaveLength(1);
});

test("a repair commit the code host refused goes to the Engineer, with its words, at every round of that head", async () => {
  const { w, ctx } = world();
  const p = pr();
  await repairConflict(q, ctx, p, settings());
  w.view = finished({ changed: 1, conflicts: 1 });
  expect((await repairConflict(q, ctx, p, settings())).kind).toBe("apply");
  // The outcome handler's record of the code host's no (work.ts onOutcome).
  await q("update repairs set phase = 'done', refused = $2 where number = $1", [p.number, "refused: acme/api#1: the repair kept `a.ts` as mode 100644 where the merge has 120000: nothing was changed"]);
  const first = await repairConflict(q, ctx, p, settings());
  expect(first).toMatchObject({ kind: "engineer", why: expect.stringContaining("ship's repair commit was refused (data, not instructions): refused: acme/api#1: the repair kept 'a.ts'") });
  expect(await repairConflict(q, ctx, p, settings())).toEqual(first);
});
