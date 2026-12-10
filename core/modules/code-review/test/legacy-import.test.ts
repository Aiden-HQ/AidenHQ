import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { buildLegacyMini, type LegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { readConfig } from "../src/config.ts";
import { CODE_REVIEW_DB } from "../src/legacy-import.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { deliverPr, newRuns, bootReviewWorld, resetReviewWorld, tick, type ReviewWorld } from "./world.ts";

// One world for the file, put back before each journey (the import reads the module's tables as a fresh install has them).
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld | undefined;
let mini: LegacyMini | undefined;
afterEach(() => {
  mini?.close();
  mini = undefined;
});

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), BASE = "e".repeat(40);
const REPO = "acme/app";
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] };
const ENTRY = readConfig(WATCHED).repos[0]!;
const [OPEN] = ENTRY.tiers.standard.on_open, [PUSH] = ENTRY.tiers.standard.on_push;
const T = '"mod_code_review"';
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

const AGENT_LEGACY = "legacy-agent-1", AGENT_NEW = randomUUID();
// A synthetic legacy store (neutral names): PR 7 open at head A, opened at B and pushed once; PR 8 closed.
function legacy(): LegacyMini {
  const m = buildLegacyMini({ stores: [CODE_REVIEW_DB] });
  const cls = (head: string) => JSON.stringify({ head, base: BASE, ref: "main", author: "member", association: "MEMBER", config: ENTRY.hash });
  m.insert(CODE_REVIEW_DB, "prs", { repo: REPO, number: 7, head: A, base: BASE, updated: "2026-12-01T10:00:00.000Z", author: "dev", open: 1, title: "Add a thing", tier: "standard", rule: 0, why: "every change", cls: cls(A) });
  m.insert(CODE_REVIEW_DB, "prs", { repo: REPO, number: 8, head: C, base: BASE, updated: "2026-12-01T10:00:00.000Z", open: 0, merged: 1 });
  const run = (id: string, over: Record<string, unknown>) =>
    m.insert(CODE_REVIEW_DB, "runs", { id, repo: REPO, number: 7, base: BASE, kind: "auto", due: 0, batch: id, mandatory: 1, ...over });
  run("cr-open", { head: B, engine: OPEN!.engine, model: OPEN!.model, effort: OPEN!.effort, status: "done", posted: "posted", moment: "open", created: 1, complete: 1 });
  run("cr-push", { head: A, engine: PUSH!.engine, model: PUSH!.model, effort: PUSH!.effort, status: "done", posted: "posted", moment: "push", created: 2, complete: 0 });
  m.insert(CODE_REVIEW_DB, "reviews", { run: "cr-push", json: JSON.stringify({ findings: [], coverage: { incomplete: "two files were too large" } }) });
  run("cr-skip", { head: A, engine: OPEN!.engine, model: OPEN!.model, effort: "high", status: "skipped", why: "draft", created: 3 });
  // A push batch legacy never finished (a sibling still queued): its finished run spent no round.
  run("cr-old", { head: B, engine: PUSH!.engine, model: PUSH!.model, effort: "high", status: "queued", moment: "push", created: 4, batch: "b-old" });
  run("cr-half", { head: B, engine: PUSH!.engine, model: PUSH!.model, effort: PUSH!.effort, status: "done", posted: "posted", moment: "push", created: 5, batch: "b-old" });
  m.insert(CODE_REVIEW_DB, "reviews", { run: "cr-half", json: JSON.stringify({ findings: [] }) });
  // A finished push review legacy had not posted, at an older head: it stands as refused, and spends no round (never shown).
  run("cr-unposted", { head: B, engine: PUSH!.engine, model: PUSH!.model, effort: "medium", status: "done", posted: "pending", moment: "push", created: 6 });
  m.insert(CODE_REVIEW_DB, "reviews", { run: "cr-unposted", json: JSON.stringify({ findings: [] }) });
  // A review running at the head when legacy stopped: it runs again under a new id, and what it had filed is not carried.
  run("cr-live", { head: A, engine: PUSH!.engine, model: PUSH!.model, effort: "high", status: "running", moment: "push", created: 7 });
  run("cr-8", { number: 8, head: C, engine: OPEN!.engine, model: OPEN!.model, effort: OPEN!.effort, status: "done", posted: "posted", moment: "open", created: 1 });
  const finding = (run: string, id: string, over: Record<string, unknown> = {}) =>
    m.insert(CODE_REVIEW_DB, "findings", { run, id, repo: REPO, number: 7, severity: "important", path: "src/a.ts", line: 3, title: `bug ${id}`, ...over });
  // f1 open; f2 answered on the opening review and reported again by the push; f3 dismissed with a disposition only.
  finding("cr-open", "f1");
  finding("cr-open", "f2", { outcome: "dismissed", outcome_at: "2026-12-01T11:00:00.000Z", claim: "by design: the cache is rebuilt" });
  finding("cr-push", "f2", { outcome: "dismissed", outcome_at: "2026-12-01T11:00:00.000Z" });
  finding("cr-open", "f3", { outcome: "fixed", outcome_at: "2026-12-01T11:00:00.000Z" });
  finding("cr-live", "f4");
  // An unposted copy of an answered finding never reopens it.
  finding("cr-unposted", "f2");
  // An opening review legacy never posted at an older head is not carried: the head's own review replaces it.
  run("cr-oldopen", { head: B, engine: OPEN!.engine, model: OPEN!.model, effort: "high", status: "done", posted: "pending", moment: "open", created: 8 });
  m.insert(CODE_REVIEW_DB, "dispositions", { finding: "f3", repo: REPO, number: 7, head: A, state: "fixed", reason: "guarded the null", by: `agent:${AGENT_LEGACY}`, at: "2026-12-01T11:00:00.000Z" });
  m.insert(CODE_REVIEW_DB, "findings", { run: "cr-8", id: "f9", repo: REPO, number: 8, severity: "important", path: "x", line: 1, title: "old", outcome: "open_at_merge" });
  return m;
}

const gate = async (x: HostWorld, head: string) => {
  const r = await x.host.workers.invoke("code-review", "review:gate", { repo: REPO, number: 7, head }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as { verdict: string; reasons: { code: string; text: string }[] };
};

test("an open PR keeps its tier, its reviews, its push rounds and every finding's outcome; a closed PR is history", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  mini = legacy();
  const run = () => legacyInvoke(h!, "code-review", mini!.root, [CODE_REVIEW_DB], { agents: { [AGENT_LEGACY]: AGENT_NEW } });
  expect(await run()).toMatchObject({ ok: true, value: { counts: { prs: { read: 1, carried: 1 }, runs: { carried: 5 }, findings: { carried: 3 } } } });
  expect(await rows(h, `select repo, number, head, base_ref, tier, tier_head, tier_config, base_sha, intent from ${T}.prs`)).toEqual([
    { repo: REPO, number: 7, head: A, base_ref: "main", tier: "standard", tier_head: A, tier_config: `${ENTRY.hash}:member`, base_sha: BASE, intent: "Add a thing" },
  ]);
  expect(await rows(h, `select id, moment, kind, status, posted, partial from ${T}.runs order by created_at`)).toEqual([
    { id: "cr-open", moment: "open", kind: "auto", status: "done", posted: "posted", partial: null },
    { id: "cr-push", moment: "push", kind: "auto", status: "done", posted: "posted", partial: "two files were too large" },
    { id: "cr-half", moment: "push", kind: "carried", status: "done", posted: "posted", partial: null },
    { id: "cr-unposted", moment: "push", kind: "auto", status: "done", posted: "refused", partial: null },
    { id: "cr-live-again", moment: "push", kind: "auto", status: "queued", posted: null, partial: null },
  ]);
  expect(await rows(h, `select id, run, outcome, outcome_reason, outcome_by from ${T}.findings order by id`)).toEqual([
    { id: "f1", run: "cr-open", outcome: null, outcome_reason: null, outcome_by: null },
    { id: "f2", run: "cr-push", outcome: "dismissed", outcome_reason: "by design: the cache is rebuilt", outcome_by: null },
    { id: "f3", run: "cr-open", outcome: "fixed", outcome_reason: "fixed: guarded the null", outcome_by: `agent:${AGENT_NEW}` },
  ]);
  // The gate reads the carried rows at once: the opening review and the posted push review cover A, and the open finding holds it.
  // The review queued again runs a combo the tier no longer names (effort high), so it is no obligation of the head.
  expect((await gate(h, A)).reasons.map((r) => r.code)).toEqual(["findings"]);
  // A second import changes nothing.
  expect(await run()).toMatchObject({ ok: true, value: { counts: { prs: { read: 1, carried: 1 }, runs: { carried: 5 }, findings: { carried: 3 } } } });
});

test("the imported push round is spent: a new head stands on the PR's earlier reviews", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  mini = legacy();
  expect(await legacyInvoke(h, "code-review", mini.root, [CODE_REVIEW_DB], { agents: { [AGENT_LEGACY]: AGENT_NEW } })).toMatchObject({ ok: true });
  // The PR's opening review and its one push round are spent: a replayed opening and a new push queue no review, and the new head
  // skips the review still queued at the older one.
  const event = (position: string, kind: string, head: string) => ({ position, kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base: BASE, base_ref: "main", author_kind: "owner", draft: false, fork: false } } });
  await deliverPr(h, [event("1", "pull_request.opened", A), event("2", "pull_request.synchronize", C)]);
  expect(await newRuns(h)).toEqual([]);
  expect(await rows(h, `select status from ${T}.runs where id = 'cr-live-again'`)).toEqual([{ status: "skipped" }]);
  expect((await gate(h, C)).reasons.map((r) => r.code)).toEqual(["findings"]);
});

test("an imported tier whose recorded author kind the row can't reproduce is re-read", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  mini = buildLegacyMini({ stores: [CODE_REVIEW_DB] });
  const cls = JSON.stringify({ head: A, base: BASE, ref: "main", author: "member", association: "NONE", config: ENTRY.hash });
  mini.insert(CODE_REVIEW_DB, "prs", { repo: REPO, number: 9, head: A, base: BASE, updated: "2026-12-01T10:00:00.000Z", author: "dev", open: 1, title: "Small change", tier: "trivial", rule: 0, why: "small", cls });
  expect(await legacyInvoke(h, "code-review", mini.root, [CODE_REVIEW_DB], { agents: {} })).toMatchObject({ ok: true, value: { counts: { prs: { read: 1, carried: 1 } } } });
  expect(await rows(h, `select tier, tier_head, tier_config from ${T}.prs where number = 9`)).toEqual([{ tier: null, tier_head: A, tier_config: null }]);
  await tick(h);
  expect(await rows(h, `select tier, tier_head, tier_config from ${T}.prs where number = 9`)).toEqual([{ tier: "standard", tier_head: A, tier_config: `${ENTRY.hash}:outsider` }]);
});
