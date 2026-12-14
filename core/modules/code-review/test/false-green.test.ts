// Journeys where the merge gate must not turn green on evidence that does not hold: prose read as an answer, a review of
// another base, a lost status wake, a one-off whose finish was missed, and a setting that names a repo by its address.
import { expect, test } from "bun:test";
import { codeReviewDismiss, codeReviewResolve } from "../src/tools.ts";
import { saveSetting } from "../../../test/module-world.ts";
import { bootReviewWorld, deliverPr, finishCheck, postOutcome, resetReviewWorld, setLive, setThreadPages, settle, tick } from "./world.ts";

const T = '"mod_code_review"';
const REPO = "acme/app";
const A = "a".repeat(40);
const B = "b".repeat(40);
const BASE = "e".repeat(40);
const gateCombo = { engine: "codex", model: "m/gate", effort: "medium", mandatory: true };
const opening = { code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { on_open: [gateCombo], on_push: [], push_rounds: 0 } } }] } };
const files = [{ filename: "src/a.ts", additions: 20, deletions: 5 }];
const finding = { id: "f1", title: "Fix width bounds", severity: "important", path: "src/a.ts", line: 10, why: "The fields remain truncated", evidence: "The bounds end early" };
let pos = 31_000_000;
type W = Awaited<ReturnType<typeof bootReviewWorld>>;
const ev = (kind: string, data: Record<string, unknown>, body: Record<string, unknown> = {}) => ({
  position: String(pos++), kind, body: { resource: REPO, author: "dev", ...body, data: { number: 7, author_kind: "owner", ...data } },
});
const pr = (kind: string, head: string, base_ref = "main") => ev(kind, { head, base: BASE, base_ref, draft: false, fork: false });
const invoke = (w: W, name: string, args: unknown) => w.host.workers.invoke("code-review", `tool:code_review.${name}`, args, 20_000, { bound: { connection: "code_review", account: "default" } });
async function gate(w: W, head: string) {
  const r = await invoke(w, "code_review_gate", { repo: REPO, number: 7, head });
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as { verdict: string; open_important: number };
}
const q = async (w: W, sql: string, args: unknown[] = []) => (await w.db.owner.pool.query(sql, args)).rows;
const status = (state: string) => expect.objectContaining({ tool: "github_commit_status", args: expect.objectContaining({ state }) });

async function world(settings: Record<string, unknown> = opening): Promise<W> {
  const w = await bootReviewWorld();
  await resetReviewWorld(w, settings, files);
  await setLive(w, { 7: { head: A } });
  return w;
}

/** The opening review of A, finished with one important finding and posted: the gate waits on it. */
async function blocked(w: W): Promise<string> {
  await deliverPr(w, [pr("pull_request.opened", A)]);
  const run = String((await q(w, `select id from ${T}.runs where check_id is not null`))[0]?.id);
  await finishCheck(w, run, { findings: [finding] });
  await postOutcome(w, run);
  expect(await settle(w)).toContainEqual(status("failure"));
  expect(await gate(w, A)).toMatchObject({ verdict: "wait", open_important: 1 });
  return run;
}

for (const words of ["Fixed-width fields are still truncated.", "Fixed, but the fields are still truncated.", "by design. Not really, the bounds are wrong"]) {
  test(`a reply that only starts with an answer word closes nothing: ${words}`, async () => {
    const w = await world();
    try {
      const run = await blocked(w);
      const comment = 4_890_138_380;
      await setThreadPages(w, [{ threads: [{ comment, finding: "f1", first: `<!-- aidenhq-review-run: ${run} -->\n<!-- aidenhq-finding: f1 -->\nReview note` }] }]);
      const effects = await deliverPr(w, [ev("pull_request_review_comment.created", { in_reply_to: comment }, { text: words })]);
      expect(effects).not.toContainEqual(status("success"));
      expect(await gate(w, A)).toMatchObject({ verdict: "wait", open_important: 1 });
      expect(await q(w, `select outcome from ${T}.findings where id = 'f1'`)).toEqual([{ outcome: null }]);
      // The same thread's answer with its delimiter closes it at once, and the published status follows.
      const answered = await deliverPr(w, [ev("pull_request_review_comment.created", { in_reply_to: comment }, { text: "fixed: the bounds now cover the whole field" })]);
      expect(answered).toContainEqual(status("success"));
      expect(await gate(w, A)).toMatchObject({ verdict: "pass", open_important: 0 });
    } finally {
      await w.close();
    }
  }, 60_000);
}

test("a top-level comment opening with a hyphenated word answers no finding", async () => {
  const w = await world();
  try {
    await blocked(w);
    const top = (text: string) => ev("issue_comment.created", { pr: true }, { text });
    expect(await deliverPr(w, [top("Fixed-f1 width fields are still truncated.")])).not.toContainEqual(status("success"));
    expect(await gate(w, A)).toMatchObject({ verdict: "wait" });
    expect(await deliverPr(w, [top("fixed — f1 the bounds now cover the field")])).toContainEqual(status("success"));
  } finally {
    await w.close();
  }
}, 60_000);

test("a push after a retarget is not passed by the opening review of the old base", async () => {
  const w = await world({ code_review: { repos: [{ repo: REPO, preset: "light", rules: [{ tier: "standard" }] }] } });
  try {
    await deliverPr(w, [pr("pull_request.opened", A)]);
    const first = String((await q(w, `select id from ${T}.runs where head = $1`, [A]))[0]?.id);
    await finishCheck(w, first, { findings: [] });
    await postOutcome(w, first);
    expect(await gate(w, A)).toMatchObject({ verdict: "pass" });
    await setLive(w, { 7: { head: A, base_ref: "release" } });
    await deliverPr(w, [pr("pull_request.edited", A, "release")]);
    expect(await gate(w, A)).toMatchObject({ verdict: "wait" });
    await setLive(w, { 7: { head: B, base_ref: "release" } });
    await deliverPr(w, [pr("pull_request.synchronize", B, "release")]);
    expect(await gate(w, B)).toMatchObject({ verdict: "wait" });
    // The new base's opening review is owed at the new head, and once it posts, the later same-base push stands on it.
    const owed = await q(w, `select id, moment, base_ref from ${T}.runs where head = $1`, [B]);
    expect(owed).toEqual([expect.objectContaining({ moment: "open", base_ref: "release" })]);
    await finishCheck(w, String(owed[0]?.id), { findings: [] });
    await postOutcome(w, String(owed[0]?.id));
    expect(await gate(w, B)).toMatchObject({ verdict: "pass" });
    await setLive(w, { 7: { head: "c".repeat(40), base_ref: "release" } });
    await deliverPr(w, [pr("pull_request.synchronize", "c".repeat(40), "release")]);
    expect(await gate(w, "c".repeat(40))).toMatchObject({ verdict: "pass" });
    expect(await q(w, `select 1 from ${T}.runs where head = $1`, ["c".repeat(40)])).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

for (const lag of [false, true]) {
  test(`a review finished before a same-head retarget is never posted${lag ? " (the feed's row not yet moved)" : ""}`, async () => {
    const w = await world();
    try {
      await deliverPr(w, [pr("pull_request.opened", A)]);
      const run = String((await q(w, `select id from ${T}.runs where check_id is not null`))[0]?.id);
      await finishCheck(w, run, { findings: [finding] }, { settle: false });
      await setLive(w, { 7: { head: A, base_ref: "release" } });
      const effects = lag ? await settle(w) : await deliverPr(w, [pr("pull_request.edited", A, "release")]);
      expect(effects).not.toContainEqual(expect.objectContaining({ tool: "github_pr_review", ref: expect.stringContaining(run) }));
      expect(await q(w, `select status, posted, why from ${T}.runs where id = $1`, [run])).toEqual([{ status: "skipped", posted: null, why: expect.stringContaining("base") }]);
      expect(await gate(w, A)).toMatchObject({ verdict: "wait" });
    } finally {
      await w.close();
    }
  }, 60_000);
}

test("a review posts with the base it reviewed, for GitHub's write to check", async () => {
  const w = await world();
  try {
    await deliverPr(w, [pr("pull_request.opened", A)]);
    const run = String((await q(w, `select id from ${T}.runs where check_id is not null`))[0]?.id);
    const effects = await finishCheck(w, run, { findings: [] });
    expect(effects).toContainEqual(expect.objectContaining({ tool: "github_pr_review", args: expect.objectContaining({ commit_id: A, base: "main" }) }));
  } finally {
    await w.close();
  }
}, 60_000);

for (const answer of [
  { name: "code_review_resolve", fn: codeReviewResolve, outcome: "fixed" },
  { name: "code_review_dismiss", fn: codeReviewDismiss, outcome: "dismissed" },
]) {
  test(`a lost status wake after ${answer.name} is repaired by the next tick`, async () => {
    const w = await world();
    try {
      await blocked(w);
      const args = { repo: REPO, number: 7, head: A, id: "f1", word: "fixed", reason: "Added an explicit bound" };
      // The tool's own transaction, then an event append that fails: the outcome commits and its wake is lost.
      const ctx = {
        call: {},
        db: {
          tx: async <R>(fn: (tx: { query: typeof w.db.owner.pool.query }) => Promise<R>): Promise<R> => {
            const c = await w.db.owner.pool.connect();
            try {
              await c.query("begin");
              await c.query(`set local search_path = ${T}, public`);
              const v = await fn({ query: c.query.bind(c) });
              await c.query("commit");
              return v;
            } catch (e) {
              await c.query("rollback");
              throw e;
            } finally {
              c.release();
            }
          },
        },
        events: { append: async () => { throw new Error("the event log is unreachable"); } },
      } as unknown as Parameters<typeof codeReviewResolve>[1];
      await answer.fn(args, ctx).catch(() => undefined);
      expect(await q(w, `select outcome from ${T}.findings where id = 'f1'`)).toEqual([{ outcome: answer.outcome }]);
      const healed = [await tick(w), await settle(w)].flat();
      expect(healed).toContainEqual(status("success"));
      expect(await q(w, `select state from ${T}.status_set`)).toEqual([{ state: "success" }]);
    } finally {
      await w.close();
    }
  }, 60_000);
}

test("a one-off on an unwatched PR whose finish was missed is settled by recovery", async () => {
  const w = await world({});
  try {
    const ask = { pr_url: `${REPO}#7` };
    const first = await invoke(w, "code_review_run", ask);
    if (!("ok" in first)) throw new Error(first.why);
    const id = (first.value as { runs: { run: string }[] }).runs[0]!.run;
    await settle(w);
    const [linked] = await q(w, `select check_id, status from ${T}.runs where id = $1`, [id]);
    expect(linked?.status).toBe("running");
    const check = String(linked?.check_id);
    // The check ended with no `check.finished` delivered; the run's 30-minute recovery mark comes due.
    await w.core.store.pool.query("update core.sandboxes set state = 'exited', ended_at = now() where id = $1", [check]);
    await w.db.owner.pool.query(`update ${T}.runs set started_at = now() - interval '31 minutes' where id = $1`, [id]);
    await w.db.owner.pool.query(`update ${T}.due set ready_at = now() - interval '1 second' where repo = $1 and number = 7`, [REPO]);
    await tick(w);
    await settle(w);
    expect(await q(w, `select status from ${T}.runs where id = $1`, [id])).toEqual([{ status: "failed" }]);
    const again = await invoke(w, "code_review_run", ask);
    expect(again).toMatchObject({ value: { runs: [{ run: expect.not.stringMatching(id) }] } });
  } finally {
    await w.close();
  }
}, 60_000);

test("a one-off still running when its recovery mark comes due is looked at again later", async () => {
  const w = await world({});
  try {
    const first = await invoke(w, "code_review_run", { pr_url: `${REPO}#7` });
    if (!("ok" in first)) throw new Error(first.why);
    const id = (first.value as { runs: { run: string }[] }).runs[0]!.run;
    await settle(w);
    await w.db.owner.pool.query(`update ${T}.runs set started_at = now() - interval '31 minutes' where id = $1`, [id]);
    await w.db.owner.pool.query(`update ${T}.due set ready_at = now() - interval '1 second' where repo = $1 and number = 7`, [REPO]);
    await tick(w);
    await settle(w);
    expect(await q(w, `select status from ${T}.runs where id = $1`, [id])).toEqual([{ status: "running" }]);
    expect(await q(w, `select ready_at > now() + interval '20 minutes' as later from ${T}.due where repo = $1 and number = 7`, [REPO])).toEqual([{ later: true }]);
  } finally {
    await w.close();
  }
}, 60_000);

test("a repo saved by its address is refused, and one stored that way is repaired by watch and unwatch", async () => {
  const w = await world({ code_review: { repos: [{ repo: REPO, preset: "light", rules: [{ tier: "standard" }] }] } });
  try {
    await expect(saveSetting(w, "code_review", { repos: [{ repo: `https://github.com/${REPO}` }] })).rejects.toThrow(/owner\/name/);
    // A value stored before the check (or by another path) names the repo by its address.
    await w.core.store.pool.query("update core.settings set value = $1 where key = 'code_review'", [JSON.stringify({ repos: [{ repo: `https://github.com/${REPO}`, preset: "light" }] })]);
    const watched = await invoke(w, "code_review_propose", { watch: [{ repo: REPO, preset: "standard" }] });
    expect(watched).toMatchObject({ ok: true, value: { _aidenhq: { settings_change: [{ value: { repos: [{ repo: REPO, preset: "standard" }] } }] } } });
    const unwatched = await invoke(w, "code_review_propose", { unwatch: [REPO] });
    expect(unwatched).toMatchObject({ ok: true, value: { _aidenhq: { settings_change: [{ value: { repos: [] } }] } } });
  } finally {
    await w.close();
  }
}, 60_000);
