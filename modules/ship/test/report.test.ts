// The report: a plain-words comment per status change (never an edit), posted only when a person must act or a member handed the PR over
// on purpose or the status of a PR Ship shows changed. Nothing internal reaches it, an unchanged status posts nothing, and a create whose
// answer was lost is posted again with the same sequence marker (the code host finds the comment) rather than made twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retryReport, round as roundWith } from "../service/src/rounds.ts";
import { effective } from "../service/src/settings.ts";
import { openState } from "../service/src/state.ts";
import { ACK, marker, renderReport } from "../service/src/report.ts";
import { RISK, withRaw } from "./risk.ts";
import type { PrView } from "../service/src/handoff.ts";

const round = ((d: any, pr: any, v: any, f: any = {}) => roundWith(d, pr, v, { risk: RISK, ...f })) as typeof roundWith;
const H1 = "1".repeat(40);
const INTERNAL = /generation|head `|rule \d|rounds \d|CI fixes|code_review_resolve|Stop with|\b[0-9a-f]{12}\b|handoff: all/i;

function world(kind: "label" | "all" = "label") {
  const state = openState(join(mkdtempSync(join(tmpdir(), "ship-report-")), "state.json"));
  state.put({ repo: "a/b", number: 7, generation: 1, trigger: { kind, event: "e1", actor: "admin1", at: "2026-11-24T01:00:00Z", head: H1 }, owner: { kind: "member", login: "admin1" }, task: "task-1", hold: null } as any);
  const sent: { body: string; seq: number }[] = [];
  let failNext = false;
  const kernel = { call: async () => ({}) };
  const deps = {
    state, kernel: withRaw(kernel), log: () => {}, paused: () => false,
    settings: (repo: string) => effective({ repos: { "a/b": { preset: "full" } } }, repo, { fleet: ["a/b"], listed: [] }),
    updateBranch: async () => {}, assign: async () => {},
    comment: async (_r: string, _n: number, body: string, seq: number) => { if (failNext) { failNext = false; throw new Error("timed out"); } sent.push({ body, seq }); return 9 + sent.length; },
  };
  const pr = (o: Partial<PrView> = {}): PrView => ({ repo: "a/b", number: 7, url: "https://github.com/a/b/pull/7", head: H1, base: "main", defaultBranch: "main", author: "me", authorBot: false, fork: false, canModify: false, draft: false, state: "open", labels: [], assignees: [], events: [], ...o });
  return { state, deps: deps as any, pr, sent, failOnce: () => { failNext = true; } };
}

test("a timed-out create is posted again with the marker and no id, and the id it answers is kept on the live record", async () => {
  const w = world();
  w.failOnce();
  await round(w.deps, w.pr(), { do: "wait", why: "checks are still running on its head" });
  assert.equal(w.sent.length, 0);
  assert.ok(w.state.get("a/b", 7)!.reportStale, "kept to post again");
  const a = await retryReport(w.deps, w.state.get("a/b", 7) as any, w.pr());
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.seq, 1, "the retry carries the same sequence, so the code host finds the comment a lost answer made");
  assert.ok(w.sent[0]!.body.startsWith(marker(1)));
  assert.equal(a.report, 10);
  assert.equal(w.state.get("a/b", 7)!.report, 10);
  assert.equal(w.state.get("a/b", 7)!.posts, 1);
  assert.equal(w.state.get("a/b", 7)!.reportStale, undefined);
  // A later save in the round keeps the count (a hold saves after the report did): the next status is a new comment, number 2.
  await round(w.deps, w.pr(), { do: "stall", why: "blocked by a branch rule ship doesn't handle" });
  assert.equal(w.sent.at(-1)!.seq, 2);
  assert.ok(w.sent.at(-1)!.body.startsWith(marker(2)));
  assert.equal(w.state.get("a/b", 7)!.posts, 2);
});

test("a changed status posts a new comment, an unchanged status posts nothing (a restart included), and no earlier comment is edited", async () => {
  const w = world("all");
  const wait = { do: "wait", why: "checks are still running on its head" } as const;
  await round(w.deps, w.pr(), wait);
  await round(w.deps, w.pr(), wait);
  assert.equal(w.sent.length, 1, "same status: nothing");
  // A restart reads the stored state back: still nothing for the same status.
  const again = { ...w.deps, state: openState(join(mkdtempSync(join(tmpdir(), "ship-report-re-")), "state.json")) };
  again.state.put(w.state.get("a/b", 7)!);
  await round(again as any, w.pr(), wait);
  assert.equal(w.sent.length, 1);
  await round(w.deps, w.pr(), { do: "wait", why: "waiting for required review" });
  await round(w.deps, w.pr(), wait);
  assert.deepEqual(w.sent.map((s) => s.seq), [1, 2, 3], "each change is a comment of its own, even back to an earlier status");
  assert.equal(new Set(w.sent.map((s) => s.body)).size, 3);
});

test("a handoff: all PR shows its status as it changes, waits included; a merge with no comment yet posts nothing", async () => {
  const w = world("all");
  await round(w.deps, w.pr(), { do: "wait", why: "checks are still running on its head" });
  assert.match(w.sent[0]!.body, /Waiting for checks to finish\./);
  await round(w.deps, w.pr(), { do: "wait", why: "waiting for required review" });
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1]!.body, /Waiting for a required review\./);
  await round(w.deps, w.pr({ labels: ["ship:stop"] }), { do: "wait", why: "checks are still running on its head" });
  assert.match(w.sent.at(-1)!.body, /Paused by the `ship:stop` label/);
  const q = world("all");
  await round(q.deps, q.pr({ state: "merged" }), { do: "done" });
  assert.equal(q.sent.length, 0);
});

test("review findings that change at the same head don't edit the comment again, and their agent text is never printed", async () => {
  const w = world("label");
  const findings = (n: number) => `code review: ${n} important finding(s) open: A 200 response carrying a timeout error (loop.ts:104, id 057866e600b2e90c); record each outcome with the code_review_resolve tool`;
  await round(w.deps, w.pr(), { do: "wait", why: "checks are still running on its head" });
  await round(w.deps, w.pr(), { do: "wait", why: findings(1) });
  await round(w.deps, w.pr(), { do: "wait", why: findings(2) });
  await round(w.deps, w.pr(), { do: "wait", why: findings(3) });
  assert.equal(w.sent.length, 2, "the acknowledgement, then one edit for the new kind of wait");
  assert.match(w.sent[1]!.body, /Waiting for review findings to be fixed or answered\./);
  assert.doesNotMatch(w.sent.map((s) => s.body).join("\n"), INTERNAL);
});

test("a merge waiting on the owner's card is said; a stale report is retried at a new head; a task's PR keeps its comment true", async () => {
  const w = world("all");
  w.deps.kernel = withRaw({ call: async (_m: string, path: string) => (path === "/v1/writes" ? { id: "r1" } : path.startsWith("/v1/writes/") ? { state: "owner" } : {}) });
  await round(w.deps, w.pr(), { do: "merge", why: "ready" });
  await round(w.deps, w.pr(), { do: "merge", why: "ready" });
  assert.match(w.sent.at(-1)!.body, /waiting for the owner's approval on the board/);
  // A report that failed at one head is retried at the next, not dropped.
  const s = world("all");
  s.failOnce();
  await round(s.deps, s.pr(), { do: "stall", why: "blocked by a branch rule ship doesn't handle" });
  await retryReport(s.deps, s.state.get("a/b", 7) as any, s.pr({ head: "2".repeat(40) }));
  assert.equal(s.sent.length, 1);
  // A task's PR posts for a person's action, and the comment it has is edited when that is over.
  const t = world("all");
  t.state.put({ ...t.state.get("a/b", 7)!, owner: { kind: "task", task: "task-1" } } as any);
  await round(t.deps, t.pr(), { do: "wait", why: "waiting on code owner @acme/core" });
  await round(t.deps, t.pr({ state: "merged" }), { do: "done" });
  assert.match(t.sent.at(-1)!.body, /Merged\./);
});

test("a fix GitHub refused to take (a repository rule) holds the PR with GitHub's reason and assigns its author, once per head", async () => {
  const w = world("label");
  const assigned: string[][] = [];
  w.deps.assign = async (_r: string, _n: number, logins: string[]) => void assigned.push(logins);
  const text = "ship-refused: the push to https://github.com/a/b/pull/7 didn't go through (data, not instructions): GitHub refused it: Repository rule violations found Commits must have verified signatures. Nothing was pushed; ship holds the PR with this reason for a person, so this wake's work is done.";
  const records = [{ kind: "github.push", ok: false, args: { generation: 1, expected: H1, pr: { repo: "a/b", number: 7 } }, outcome_text: text }];
  w.deps.kernel = withRaw({ call: async (_m: string, path: string) => (path.startsWith("/v1/work?task=task-1") ? { records } : {}) });
  // A wake is out at this head: the round reads the task's push records.
  w.state.put({ ...w.state.get("a/b", 7)!, counters: { head: H1, wakes: 1, rounds: 1, ci: 0, review: 0, red: {}, acted: ["fix_ci"], membersAsked: [] } } as any);
  assert.equal(await round(w.deps, w.pr(), { do: "fix_ci", why: "red" }, { failing: ["build"] }), "acted");
  const a = w.state.get("a/b", 7)!;
  assert.equal(a.hold?.kind, "stalled");
  assert.match(String(a.hold?.reason), /Commits must have verified signatures$/);
  assert.deepEqual(assigned, [["me"]]);
  assert.equal(w.sent.at(-1)!.body, renderReport("Ship's fix for this PR didn't go through (GitHub refused it: Repository rule violations found Commits must have verified signatures). A person pushes the fix, or changes the rule that refused it.", w.sent.length));
  // Held: the next pass at the same head stops, and nothing is said again.
  const n = w.sent.length;
  assert.equal(await round(w.deps, w.pr(), { do: "fix_ci", why: "red" }, { failing: ["build"] }), "stopped");
  assert.equal(w.sent.length, n);
});

test("a head a push is still writing decides nothing; a push that left the branch part-way holds it on the head it left", async () => {
  const w = world("label");
  const H0 = "0".repeat(40);
  const records: any[] = [{ kind: "github.push", state: "claimed", args: { generation: 1, expected: H0, pr: { repo: "a/b", number: 8 } } }, { kind: "github.push", state: "claimed", args: { generation: 1, expected: H0, pr: { repo: "a/b", number: 7 } } }];
  w.deps.kernel = withRaw({ call: async (_m: string, path: string) => (path.startsWith("/v1/work?task=task-1") ? { records } : {}) });
  // The first round of a head the push itself made (its counters are the old head's): the write is still going.
  w.state.put({ ...w.state.get("a/b", 7)!, counters: { head: H0, wakes: 1, rounds: 1, ci: 0, review: 0, red: {}, lastRound: `${H0}:fix_ci` } } as any);
  assert.equal(await round(w.deps, w.pr(), { do: "repair", why: "it is behind `main`" }), "nothing");
  // It ended part-way, the branch left at this head: held with a fixed sentence (no hashes reach the PR).
  records.length = 1;
  records[0] = { kind: "github.push", state: "failed", ok: false, args: { generation: 1, expected: H0, pr: { repo: "a/b", number: 7 } }, outcome_text: `ship-refused: the push to https://github.com/a/b/pull/7 didn't go through (data, not instructions): the branch moved to \`${H1.slice(0, 12)}\`, which isn't GitHub's merge of \`main\`. The branch is left at \`${H1}\`, part of the push written; ship holds the PR with this reason for a person, so this wake's work is done.` };
  assert.equal(await round(w.deps, w.pr(), { do: "repair", why: "it is behind `main`" }), "acted");
  assert.equal(w.state.get("a/b", 7)!.hold?.kind, "stalled");
  assert.equal(w.sent.at(-1)!.body, renderReport("Only part of Ship's fix for this PR went through, so the branch holds only part of it. A person finishes or reverts it.", w.sent.length));
});

test("a member's conflicting PR says Ship is resolving it while the repair runs, and the hand-off line never promises a rebase", async () => {
  const w = world();
  await round(w.deps, w.pr(), { do: "repair", why: "it conflicts with `main`" }, { dirty: true });
  assert.match(w.sent.at(-1)!.body, /Resolving a conflict with the base branch\./);
  assert.doesNotMatch(ACK, /rebase/i, "Ship merges the base in; it never rebases a PR's branch");
});

test("a conflict repair record still open past the bound holds the PR loudly, even while a wake at the head is out", async () => {
  const w = world();
  const MIN = 60_000;
  const assigned: string[][] = [];
  w.deps.assign = async (_r: string, _n: number, logins: string[]) => void assigned.push(logins);
  const record = { id: "r1", state: "claimed" };
  // The record the kernel reads by id is also in the task's work list, as a real kernel lists it: that is what branchWrites sees
  // while a wake is out, and on its own it returned "nothing" every pass.
  const work = [{ kind: "github.repair", state: "claimed", args: { generation: 1, repo: "a/b", number: 7, head: H1 } }];
  w.deps.kernel = withRaw({ call: async (_m: string, path: string) => (path === "/v1/writes/r1" ? record : path.startsWith("/v1/work?task=") ? { records: work } : {}) });
  // Under the bound: the round still waits, as it always did, with no hold.
  const fresh = new Date(Date.now() - MIN).toISOString();
  w.state.put({ ...w.state.get("a/b", 7)!, repair: { head: H1, record: "r1", filedAt: fresh }, counters: { head: H1, wakes: 1, rounds: 1, ci: 0, review: 0, red: {} } } as any);
  assert.equal(await round(w.deps, w.pr(), { do: "repair", why: "it conflicts with `main`" }, { dirty: true }), "nothing");
  assert.equal(w.state.get("a/b", 7)!.hold, null);
  assert.equal(w.sent.length, 0, "a repair still running says nothing new");
  // Past the bound: the same round holds instead of returning "nothing" for hours.
  w.state.put({ ...w.state.get("a/b", 7)!, repair: { head: H1, record: "r1", filedAt: new Date(Date.now() - 6 * MIN).toISOString() }, counters: { head: H1, wakes: 1, rounds: 1, ci: 0, review: 0, red: {} } } as any);
  // Review changes were requested while it was still dirty: the gate says fix_review, but the stuck repair is still the cause.
  assert.equal(await round(w.deps, w.pr(), { do: "fix_review", why: "changes are requested on it" }, { dirty: true }), "acted");
  assert.equal(w.state.get("a/b", 7)!.hold?.kind, "stalled");
  assert.match(String(w.state.get("a/b", 7)!.hold?.reason), /made no progress .* for 5 minutes/);
  const body = w.sent.at(-1)!.body;
  assert.match(body, /made no progress for 5 minutes/);
  assert.match(body, /A person takes it from here\./);
  assert.doesNotMatch(body, /Resolving a conflict/);
  assert.doesNotMatch(body, INTERNAL, "nothing internal reaches the report");
  assert.deepEqual(assigned, [["me"]], "the member's PR assigns its author, as a failed repair does");
  // The in-flight repair state is cleared, so the next pass at this head does not re-enter the same wait.
  assert.equal(w.state.get("a/b", 7)!.repair, undefined);
  assert.equal(w.state.get("a/b", 7)!.repairFile, undefined);
  // A repo whose CI regenerates generated files keeps the record: its late push must still be read against that workflow.
  assert.equal(w.state.get("a/b", 7)!.repairDone, undefined, "no generated-file workflow here");

  // The gate read the branch as clean while the record still says claimed (a stale or failed merge-state read): the record's own
  // state is the truth, so the PR is held rather than waiting on it forever.
  const c = world();
  c.deps.kernel = withRaw({ call: async (_m: string, path: string) => (path === "/v1/writes/r1" ? { id: "r1", state: "claimed" } : path.startsWith("/v1/work?task=") ? { records: [] } : {}) });
  c.state.put({ ...c.state.get("a/b", 7)!, repair: { head: H1, record: "r1", filedAt: new Date(Date.now() - 6 * MIN).toISOString() } } as any);
  assert.equal(await round(c.deps, c.pr(), { do: "merge" }, { dirty: false }), "acted");
  assert.equal(c.state.get("a/b", 7)!.hold?.kind, "stalled");
  assert.match(c.sent.at(-1)!.body, /made no progress for 5 minutes/);
});

test("a repair filing that never returned a record holds the PR after the bound instead of retrying silently", async () => {
  const w = world();
  const MIN = 60_000;
  // The kernel answers no record and no read, so a filing reports a wait.
  w.deps.kernel = withRaw({ call: async (_m: string, path: string) => (path === "/v1/writes" ? { no: "id" } : path.startsWith("/v1/work?task=") ? { records: [] } : {}) });
  w.state.put({ ...w.state.get("a/b", 7)!, repairFile: { head: H1, at: new Date(Date.now() - 6 * MIN).toISOString() } } as any);
  assert.equal(await round(w.deps, w.pr(), { do: "repair", why: "it conflicts with `main`" }, { dirty: true }), "acted");
  assert.equal(w.state.get("a/b", 7)!.hold?.kind, "stalled");
  assert.match(w.sent.at(-1)!.body, /made no progress for 5 minutes/);
  assert.equal(w.state.get("a/b", 7)!.repairFile, undefined);

  // A retry of a failed repair: the old record still sits at this head while its re-filing never returns one.
  const r = world();
  r.deps.kernel = withRaw({ call: async (_m: string, path: string) => (path === "/v1/writes/r1" ? { id: "r1", state: "failed" } : path.startsWith("/v1/work?task=") ? { records: [] } : path === "/v1/writes" ? { no: "id" } : {}) });
  r.state.put({ ...r.state.get("a/b", 7)!, repair: { head: H1, record: "r1", filedAt: new Date(Date.now() - 6 * MIN).toISOString(), retried: true }, repairFile: { head: H1, at: new Date(Date.now() - 6 * MIN).toISOString() } } as any);
  assert.equal(await round(r.deps, r.pr(), { do: "repair", why: "it conflicts with `main`" }, { dirty: true }), "acted");
  assert.equal(r.state.get("a/b", 7)!.hold?.kind, "stalled");
  assert.match(r.sent.at(-1)!.body, /made no progress for 5 minutes/);

  // A lost filing whose write did land is not held: the work list names the record, and the repair goes on as normal.
  const landed = world();
  landed.deps.kernel = withRaw({ call: async (_m: string, path: string) => (path === "/v1/writes/rec-9" ? { id: "rec-9", state: "claimed" } : path.startsWith("/v1/work?task=") ? { records: [{ id: "rec-9", kind: "github.repair", state: "claimed", args: { generation: 1, repo: "a/b", number: 7, head: H1 } }] } : path === "/v1/writes" ? { no: "id" } : {}) });
  landed.state.put({ ...landed.state.get("a/b", 7)!, repairFile: { head: H1, at: new Date(Date.now() - 6 * MIN).toISOString() } } as any);
  assert.equal(await round(landed.deps, landed.pr(), { do: "repair", why: "it conflicts with `main`" }, { dirty: true }), "nothing");
  assert.equal(landed.state.get("a/b", 7)!.hold, null, "a live repair is not a stalled one");
  assert.equal(landed.state.get("a/b", 7)!.repair?.record, "rec-9", "its write became the record");
  assert.equal(landed.state.get("a/b", 7)!.repairFile, undefined);
});

test("a generated-file repair held past the bound keeps its record, so a late push waits for the repo's workflow, not merges as code", async () => {
  const state = openState(join(mkdtempSync(join(tmpdir(), "ship-report-ci-")), "state.json"));
  const H2 = "2".repeat(40);
  state.put({ repo: "a/b", number: 7, generation: 1, trigger: { kind: "label", event: "e1", actor: "admin1", at: "2026-11-24T01:00:00Z", head: H1 }, owner: { kind: "member", login: "admin1" }, task: "task-1", hold: null } as any);
  const sent: string[] = [];
  const runs: { status: string; conclusion: string | null }[] = [{ status: "in_progress", conclusion: null }];
  // The record is unfinished when the bound passes; its push lands afterwards, as a slow job's would.
  let rec = { id: "r1", state: "claimed" } as { id: string; state: string; outcome?: { text: string } };
  const kernel = { call: async (_m: string, path: string) => (path === "/v1/writes/r1" ? rec : path.startsWith("/v1/work?task=") ? { records: [] } : path.startsWith("/v1/objects") ? { ours: true, record: "r1" } : {}) };
  const deps = {
    state, kernel: withRaw(kernel), log: () => {}, paused: () => false,
    settings: () => effective({ repos: { "a/b": { preset: "full", generated: { globs: ["gen/**"], ci: "schema-generate.yml" } } } }, "a/b", { fleet: ["a/b"], listed: [] }),
    updateBranch: async () => {}, assign: async () => {}, unassign: async () => {}, comment: async (_r: string, _n: number, body: string) => (sent.push(body), 9),
    gh: async (_m: string, path: string) => (path.includes("/actions/workflows/schema-generate.yml/runs") ? { status: 200, body: { workflow_runs: runs } } : { status: 200, body: {} }),
  };
  const pr = (head: string, o: Partial<PrView> = {}): PrView => ({ repo: "a/b", number: 7, url: "https://github.com/a/b/pull/7", head, base: "main", defaultBranch: "main", author: "me", authorBot: false, fork: false, canModify: false, draft: false, state: "open", labels: [], assignees: [], events: [], ...o });
  state.put({ ...state.get("a/b", 7)!, repair: { head: H1, record: "r1", filedAt: new Date(Date.now() - 6 * 60_000).toISOString() } } as any);
  assert.equal(await round(deps as any, pr(H1), { do: "repair", why: "it conflicts with `main`" }, { dirty: true, risk: RISK }), "acted");
  assert.equal(state.get("a/b", 7)!.hold?.kind, "stalled");
  assert.equal(state.get("a/b", 7)!.repairDone?.record, "r1", "kept for the workflow wait");
  rec = { id: "r1", state: "done", outcome: { text: "Repaired …: It took the base side of 1 generated file(s) for the repo's CI to regenerate." } };
  // A new head its late push made is not merged as ordinary code: it waits for the repo's regenerate workflow first.
  assert.equal(await round(deps as any, pr(H2), { do: "merge" }, { risk: RISK }), "nothing");
  assert.equal(state.get("a/b", 7)!.ciRegen?.head, H2);
  runs[0] = { status: "completed", conclusion: "success" };
  await round(deps as any, pr(H2), { do: "merge" }, { risk: RISK });
  assert.equal(state.get("a/b", 7)!.repairDone, undefined, "settled once the workflow passed");
});

test("the code host is asked for a new comment: the sequence marker goes along and no id, so nothing is edited", async () => {
  const { shipEffects } = await import("../service/src/effects.ts");
  const calls: any[] = [];
  const fx = shipEffects({ call: async (m: string, p: string, b: any) => (calls.push({ m, p, b }), { id: 77 }) } as any, { codeReview: "http://x", key: () => "k" });
  assert.equal(await fx.comment("a/b", 7, `${marker(3)}\nhi`, 3), 77);
  assert.equal(calls[0].b.marker, marker(3));
  assert.equal(calls[0].b.once, true, "a marker hit is answered, never edited");
  assert.equal("id" in calls[0].b, false);
});

test("a failed post never lets another status reuse its sequence: the same words retry it, other words take the next", async () => {
  const w = world("all");
  w.failOnce();
  await round(w.deps, w.pr(), { do: "wait", why: "checks are still running on its head" });
  assert.deepEqual(w.state.get("a/b", 7)!.pending, { seq: 1, text: "Waiting for checks to finish." });
  // The status moves on while the first post is unresolved (a lost answer: it may have landed): its sequence is not reused.
  await round(w.deps, w.pr(), { do: "wait", why: "waiting for required review" });
  assert.deepEqual(w.sent.map((s) => s.seq), [1, 2], "the unresolved one is posted again under its own sequence, then the new status under the next");
  assert.equal(w.state.get("a/b", 7)!.pending, undefined);
  assert.equal(w.state.get("a/b", 7)!.posts, 2);
  const { nextSeq } = await import("../service/src/handoff.ts");
  assert.equal(nextSeq({ posts: 1, pending: { seq: 2, text: "a" } }, "a"), 2);
  assert.equal(nextSeq({ posts: 1, pending: { seq: 2, text: "a" } }, "b"), 3, "other words never take a possibly landed sequence");
});

test("code review pending and checks running at one head read as the same wait: one comment, not one per flip", async () => {
  const w = world("all");
  const review = { do: "wait", why: "code review: its verdict on this head is not in yet" } as const;
  const checks = { do: "wait", why: "checks are still running on its head" } as const;
  await round(w.deps, w.pr(), review);
  await round(w.deps, w.pr(), checks);
  await round(w.deps, w.pr(), review);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!.body, /Waiting for checks to finish\./);
});

test("the acknowledgement is said once: a later round with nothing of its own to say posts nothing, and the last status stands", async () => {
  const w = world("all");
  await round(w.deps, w.pr(), { do: "wait", why: "waiting for required review" });
  assert.equal(w.sent.length, 1);
  await round(w.deps, w.pr(), { do: "wait", why: "some wait ship has no words for" });
  assert.equal(w.sent.length, 1);
  assert.equal(w.state.get("a/b", 7)!.said, "Waiting for a required review.");
});

test("a failed acknowledgement on a renewed hand-off is retried, not suppressed as a repeat", async () => {
  const w = world("all");
  await round(w.deps, w.pr(), { do: "wait", why: "waiting for required review" });
  const a = w.state.get("a/b", 7)!;
  w.state.put({ ...a, pending: { seq: 2, text: ACK }, reportStale: { head: H1, facts: { kind: "active" } } });
  await retryReport(w.deps, w.state.get("a/b", 7) as any, w.pr());
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1]!.seq, 2);
  assert.match(w.sent[1]!.body, /Ship has this PR/);
});

test("an acknowledgement interrupted after it was marked pending is posted on the next round", async () => {
  const w = world("all");
  await round(w.deps, w.pr(), { do: "wait", why: "waiting for required review" });
  w.state.put({ ...w.state.get("a/b", 7)!, pending: { seq: 2, text: ACK } });
  await round(w.deps, w.pr(), { do: "wait", why: "some wait ship has no words for" });
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1]!.body, /Ship has this PR/);
});
