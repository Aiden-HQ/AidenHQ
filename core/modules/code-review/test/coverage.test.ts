// The coverage decision as a flow: each journey pins one class of stuck or wrongly passing head (see src/coverage.ts).
import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { checkInputKey } from "../../../src/kinds/index.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { statusOf, type Verdict } from "../src/rubric.ts";
import { deliverPr, finishCheck, newRuns, postOutcome, setMarkers, tick, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const BASE = "e".repeat(40);
const REPO = "acme/cov";
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] };
const T = '"mod_code_review"';
const rows = async (x: HostWorld, sql: string, args: unknown[] = []) => (await x.db.owner.pool.query(sql, args)).rows;

let pos = 20_000_000;
const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({
  position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 9, head, base: BASE, base_ref: "main", author_kind: "owner", draft: false, fork: false, ...over } },
});
const gate = async (x: HostWorld, head: string) => {
  const r = await x.host.workers.invoke("code-review", "tool:code_review.code_review_gate", { repo: REPO, number: 9, head }, 20_000, { bound: { connection: "code_review", account: "default" } });
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as Verdict;
};
/** The verdict once the module has classified the head (the live subscription's pass may be the one doing it). */
const judged = async (x: HostWorld, head: string) => {
  await until("the head classified", async () => !(await gate(x, head)).reasons.some((r) => r.code === "moved" || r.code === "not_started" && !(r.text.includes("queued"))) || undefined, 20_000);
  return gate(x, head);
};
/** The spec a run's check was started with. */
const specOf = async (x: HostWorld, run: unknown) => {
  if (typeof run !== "string") throw new Error(`no run: ${JSON.stringify(await rows(x, `select head, moment, status, why from ${T}.runs where repo = $1`, [REPO]))}`);
  const check = (await rows(x, `select check_id from ${T}.runs where id = $1`, [run]))[0]?.check_id;
  return ((await x.core.store.pool.query("select spec from core.sandboxes where id = $1", [check])).rows[0]?.spec as { spec: Record<string, string> }).spec;
};
/** Waits for `n` review runs at a head (the live subscription's pass may be the one that queues them). */
const awaitRuns = async (x: HostWorld, head: string, n: number) => {
  await until(`${n} started runs at ${head.slice(0, 7)}`, async () => (await rows(x, `select 1 from ${T}.runs where repo = $1 and number = 9 and head = $2 and (check_id is not null or status not in ('queued', 'running'))`, [REPO, head])).length >= n || undefined, 20_000);
  await newRuns(x);
};
const runsAt = (x: HostWorld, head: string) => rows(x, `select id, moment, kind, status, posted, post_tries, why from ${T}.runs where repo = $1 and number = 9 and head = $2 order by created_at`, [REPO, head]);
/** Waits for a run's post to have been sent `n` times (the live subscription's pass and the test's own may each take it). */
const sent = (x: HostWorld, run: string, n: number) => until(`the post sent ${n} times`, async () => (await rows(x, `select 1 from ${T}.runs where id = $1 and post_tries = $2 and post_position is not null`, [run, n])).length === 1 || undefined, 20_000);
/** Moves the clock of a PR's rows back, as if `minutes` had passed: backoffs and the post bound read `now()`. */
const age = async (x: HostWorld, minutes: number) => {
  // What is due now is done first (and the live subscription's pass with it), so the clock moves under no pass in flight.
  await until("no PR due now", async () => { await workPass(x); return (await rows(x, `select 1 from ${T}.due where ready_at <= now()`)).length === 0 || undefined; }, 20_000);
  await ageNow(x, minutes);
};
const ageNow = (x: HostWorld, minutes: number) => x.db.owner.pool.query(`update ${T}.runs set ended_at = ended_at - make_interval(mins => $2), created_at = created_at - make_interval(mins => $2), post_claimed_at = post_claimed_at - make_interval(mins => $2) where repo = $1`, [REPO, minutes]).then(() => x.db.owner.pool.query(`update ${T}.due set ready_at = ready_at - make_interval(mins => $2) where repo = $1`, [REPO, minutes]));

/** Opens PR 9 at A and posts its opening review clean. */
async function opened(x: HostWorld): Promise<string> {
  await deliverPr(x, [event("pull_request.opened", A)]);
  await newRuns(x);
  const [open] = await runsAt(x, A);
  await finishCheck(x, String(open?.id), { findings: [] });
  await postOutcome(x, String(open?.id));
  return String(open?.id);
}

test("a finished review whose post was never sent is sent by the pass, so a head never waits on a post nobody owns", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 1);
  const [run] = await runsAt(h, A);
  await finishCheck(h, String(run?.id), { findings: [] });
  // A finished run whose post was never claimed.
  await h.db.owner.pool.query(`update ${T}.runs set post_position = null, post_tries = 0 where id = $1`, [run?.id]);
  await tick(h);
  await sent(h, String(run?.id), 1);
  expect((await gate(h, A)).reasons.map((r) => r.code)).toEqual(["posting"]);
  await postOutcome(h, String(run?.id));
  expect((await gate(h, A)).verdict).toBe("pass");
});

test("a failed review on the current head runs again after its backoff, again and again, with no cap", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 1);
  for (let n = 1; n <= 4; n++) {
    const last = (await runsAt(h, A)).at(-1);
    expect(last?.status).toBe("running");
    await finishCheck(h, String(last?.id), { findings: [] }, { verdict: "fail", summary: "no finder finished: 502" });
    // The first failure runs again at once; later ones wait 5 minutes, doubling, and the gate says when.
    if (n === 2) expect((await gate(h, A)).reasons[0]).toMatchObject({ code: "failed", unblock: expect.stringContaining("runs again by itself in about 5 min") });
    // Past the backoff (an hour covers every step), the pass queues and starts the next attempt by itself.
    await age(h, 61);
    await workPass(h);
    await awaitRuns(h, A, n + 1);
  }
});

test("a failed review waiting on its backoff keeps its PR in the due queue, so the tick retries it with no event", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 1);
  await finishCheck(h, String((await runsAt(h, A))[0]?.id), { findings: [] }, { verdict: "fail" });
  await awaitRuns(h, A, 2);
  await finishCheck(h, String((await runsAt(h, A))[1]?.id), { findings: [] }, { verdict: "fail" });
  // The second failure waits 5 minutes: the PR is due then, with nothing else to wake it.
  const due = await rows(h, `select extract(epoch from ready_at - now()) as s from ${T}.due where repo = $1 and number = 9`, [REPO]);
  expect(Number(due[0]?.s)).toBeGreaterThan(200);
  await ageNow(h, 6);
  await tick(h);
  await awaitRuns(h, A, 3);
  expect((await runsAt(h, A)).map((r) => r.status)).toEqual(["failed", "failed", "running"]);
});

test("a refused post is posted again after its backoff, never reviewed again", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 1);
  const [run] = await runsAt(h, A);
  await finishCheck(h, String(run?.id), { findings: [] });
  await postOutcome(h, String(run?.id), "refused", "502 the organization restricts OAuth apps");
  expect((await gate(h, A)).reasons[0]).toMatchObject({ code: "not_posted", text: expect.stringContaining("restricts OAuth apps") });
  await age(h, 61);
  await tick(h);
  await sent(h, String(run?.id), 2);
  expect((await runsAt(h, A)).length).toBe(1);
  await postOutcome(h, String(run?.id));
  expect((await gate(h, A)).verdict).toBe("pass");
});

test("an unknown post outcome is decided by the marker on the PR: there, posted; absent, sent again; a failed read retries and the gate waits", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 1);
  const [run] = await runsAt(h, A);
  const id = String(run?.id);
  await finishCheck(h, id, { findings: [] });
  // The read fails: nothing settles, the gate keeps waiting, and the PR is looked at again later.
  await setMarkers(h, { fail: true });
  await postOutcome(h, id, "unknown");
  await tick(h);
  expect((await gate(h, A)).reasons.map((r) => r.code)).toEqual(["posting"]);
  // Absent: the post is sent again (the second send).
  await setMarkers(h, {});
  await age(h, 61);
  await tick(h);
  await sent(h, id, 2);
  // That send's outcome is lost too, but the marker is there at the run's head: posted, with no third send.
  await setMarkers(h, { reviews: [{ run: id, commit: A }] });
  await postOutcome(h, id, "unknown");
  await tick(h);
  expect((await gate(h, A)).verdict).toBe("pass");
  // A late outcome of the first send settles nothing.
  expect((await rows(h, `select posted, post_tries from ${T}.runs where id = $1`, [id]))[0]).toMatchObject({ posted: "posted", post_tries: 2 });
});

test("a review that landed while its line comment did not is posted, and the missing line comment is sent again", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0, patch: "@@ -1,3 +1,4 @@\n a\n+b\n c\n d" }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 1);
  const id = String((await runsAt(h, A))[0]?.id);
  await finishCheck(h, id, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e", place: "line" }] });
  const lineSends = async () => (await rows(h, `select count(*)::int as n from ${T}.deliveries where effects @> $1::jsonb`, [JSON.stringify([{ ref: `${id}:line:f1` }])]))[0]?.n as number;
  await until("the first send", async () => (await lineSends()) === 1 || undefined, 20_000);
  // The review's outcome is lost; on the PR its marker is there, its line comment's is not.
  await setMarkers(h, { reviews: [{ run: id, commit: A }] });
  await postOutcome(h, id, "unknown");
  await tick(h);
  await until("posted, the line comment sent again", async () => ((await rows(h, `select posted from ${T}.runs where id = $1`, [id]))[0]?.posted === "posted" && (await lineSends()) === 2) || undefined, 20_000);
});

test("an ended check whose record can't be settled ends its own run, and the pass goes on for every other PR", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await rows(h, `insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, check_id, started_at) values ('cr-broken', $1, 8, $2, 'open', 'auto', 'codex', '~deepseek/deepseek-flash-latest', 'medium', true, 'running', 'chk_unknown', now())`, [REPO, B]);
  await rows(h, `insert into ${T}.finished (check_id) values ('chk_unknown')`);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 1);
  await until("the broken check settled", async () => { await workPass(h); return (await rows(h, `select 1 from ${T}.finished`)).length === 0 || undefined; }, 20_000);
  expect((await rows(h, `select status, why from ${T}.runs where id = 'cr-broken'`))[0]).toEqual({ status: "failed", why: expect.stringContaining("could not be recorded") });
});

test("a draft says it waits to be marked ready, and its review starts when it is", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await deliverPr(h, [event("pull_request.opened", A, { draft: true })]);
  expect(await runsAt(h, A)).toEqual([]);
  expect(statusOf(await judged(h, A))).toEqual({ state: "pending", description: "a draft: code review starts when it's marked ready" });
  await deliverPr(h, [event("pull_request.ready_for_review", A)]);
  await newRuns(h);
  expect((await runsAt(h, A)).map((r) => r.status)).toEqual(["running"]);
});

test("a base retarget at the same head owes a review of the new diff, never passing on the old base's", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, preset: "light", rules: [{ tier: "standard" }] }] } }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await opened(h);
  expect((await gate(h, A)).verdict).toBe("pass");
  await deliverPr(h, [event("pull_request.edited", A, { base_ref: "release" })]);
  await awaitRuns(h, A, 2);
  expect((await runsAt(h, A)).map((r) => r.status)).toEqual(["done", expect.stringMatching(/^(queued|running)$/)]);
  expect((await gate(h, A)).verdict).toBe("wait");
  // The review of the new base posts, and the head passes on it.
  const second = (await runsAt(h, A)).at(-1);
  await finishCheck(h, String(second?.id), { findings: [] });
  await postOutcome(h, String(second?.id));
  expect((await gate(h, A)).verdict).toBe("pass");
});

test("a refused advisory post is sent again after its backoff, as a mandatory one is", async () => {
  const advice = { engine: "claude-code", model: "anthropic/claude-sonnet-5.5", effort: "high", mandatory: false };
  const required = { engine: "codex", model: "~deepseek/deepseek-flash-latest", effort: "medium", mandatory: true };
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { on_open: [required, advice], on_push: [], push_rounds: 0 } } }] } }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 2);
  const runs = await rows(h, `select id, engine from ${T}.runs where repo = $1 and number = 9 order by created_at`, [REPO]);
  const main = runs.find((r) => r.engine === "codex");
  const adv = runs.find((r) => r.engine === "claude-code");
  await finishCheck(h, String(main?.id), { findings: [] });
  await postOutcome(h, String(main?.id));
  await finishCheck(h, String(adv?.id), { findings: [] });
  await postOutcome(h, String(adv?.id), "refused", "502 the organization restricts OAuth apps");
  expect((await rows(h, `select posted from ${T}.runs where id = $1`, [adv?.id]))[0]).toEqual({ posted: "refused" });
  await age(h, 61);
  await tick(h);
  await sent(h, String(adv?.id), 2);
  expect((await rows(h, `select posted, post_tries from ${T}.runs where id = $1`, [adv?.id]))[0]).toEqual({ posted: "pending", post_tries: 2 });
});

test("a head past its push rounds stands on the earlier reviews and says so", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await opened(h);
  await deliverPr(h, [event("pull_request.synchronize", B)]);
  await awaitRuns(h, B, 1);
  const [push] = await runsAt(h, B);
  expect(push).toMatchObject({ moment: "push" });
  await finishCheck(h, String(push?.id), { findings: [] });
  await postOutcome(h, String(push?.id));
  await deliverPr(h, [event("pull_request.synchronize", C)]);
  expect(await runsAt(h, C)).toEqual([]);
  expect(statusOf(await judged(h, C))).toEqual({ state: "success", description: "code review passed: push reviews used (1 of 1), earlier reviews stand" });
});

test("a push review starts from the head the PR last covered", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await opened(h);
  expect(await rows(h, `select head from ${T}.covered where repo = $1 and number = 9`, [REPO])).toEqual([]);
  // The stand-in's review names no merge base, so the opening covers nothing; one that does is covered.
  await h.db.owner.pool.query(`update ${T}.runs set review = jsonb_set(review, '{base}', to_jsonb($2::text)) where repo = $1`, [REPO, BASE]);
  await h.db.owner.pool.query(`insert into ${T}.covered (repo, number, head, base, base_ref) values ($1, 9, $2, $3, 'main')`, [REPO, A, BASE]);
  await deliverPr(h, [event("pull_request.synchronize", B)]);
  await awaitRuns(h, B, 1);
  const [push] = await runsAt(h, B);
  expect(await specOf(h, push?.id)).toMatchObject({ since: A, since_base: BASE });
});

test("an answered finding goes to the next review as answered, and a rediscovery can't hide an open one while its post is pending", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await awaitRuns(h, A, 1);
  const [open] = await runsAt(h, A);
  const f = (id: string) => ({ id, severity: "important", path: "src/a.ts", line: 3, title: `bug ${id}`, why: "w", evidence: "e", anchor: "1".repeat(16), alt: "2".repeat(16) });
  await finishCheck(h, String(open?.id), { findings: [f("aaaaaaaaaaaaaaaa"), f("bbbbbbbbbbbbbbbb")] });
  await postOutcome(h, String(open?.id));
  expect((await gate(h, A)).reasons.map((r) => r.code)).toEqual(["findings"]);
  await h.db.owner.pool.query(`update ${T}.findings set outcome = 'dismissed', outcome_reason = 'by design: the caller retries', outcome_by = 'reply:dev' where id = 'aaaaaaaaaaaaaaaa'`);
  // A push: its review is sent the answered one as answered and the open one to recheck.
  await deliverPr(h, [event("pull_request.synchronize", B)]);
  await awaitRuns(h, B, 1);
  const [push] = await runsAt(h, B);
  if (!push) throw new Error(JSON.stringify([await gate(h, B), await rows(h, `select * from ${T}.prs where repo = $1`, [REPO]), await rows(h, `select * from ${T}.due`)]));
  const sha = (await specOf(h, push?.id)).previous;
  const file = (await h.core.store.pool.query("select bytes from core.staged_files where key = $1", [checkInputKey(String(sha))])).rows[0]?.bytes;
  const sent = JSON.parse(Buffer.isBuffer(file) ? file.toString("utf8") : String(file)) as { findings: { id: string; answered?: string; gating?: boolean }[] };
  // Gating findings come first (a check input is bounded), answered ones last.
  expect(sent.findings).toEqual([expect.objectContaining({ id: "bbbbbbbbbbbbbbbb", gating: true }), expect.objectContaining({ id: "aaaaaaaaaaaaaaaa", answered: "by design" })]);
  // The push review rediscovers the open one: until its own post lands, the posted evidence keeps it gating.
  await finishCheck(h, String(push?.id), { findings: [f("bbbbbbbbbbbbbbbb")] });
  expect((await gate(h, B)).reasons.map((r) => r.code)).toContain("findings");
});

test("a fresh `aiden review` that fails on an already-posted head puts the head back to waiting, and it is retried", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 3, deletions: 0 }]);
  await opened(h);
  expect((await gate(h, A)).verdict).toBe("pass");
  const ask = { position: String(pos++), kind: "issue_comment.created", body: { resource: REPO, author: "maya", text: "aiden review", data: { number: 9, pr: true, author_kind: "owner" } } };
  await deliverPr(h, [ask]);
  await awaitRuns(h, A, 2);
  const fresh2 = (await runsAt(h, A))[1];
  expect(fresh2).toMatchObject({ kind: "command", status: "running" });
  // The fresh look fails: the head waits again (fail-closed), and the retry runs at once.
  await finishCheck(h, String(fresh2?.id), { findings: [] }, { verdict: "fail", summary: "no finder finished: 502" });
  await awaitRuns(h, A, 3);
  expect((await gate(h, A)).reasons.map((r) => r.code)).toEqual(["running"]);
  await finishCheck(h, String((await runsAt(h, A))[2]?.id), { findings: [] });
  await postOutcome(h, String((await runsAt(h, A))[2]?.id));
  expect((await gate(h, A)).verdict).toBe("pass");
});
