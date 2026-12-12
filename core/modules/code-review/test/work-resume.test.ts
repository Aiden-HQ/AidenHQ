// Progress a stopped pass made before its reads is kept: a queued run's setup files and a reply's thread pages carry over to
// the continuation, so a slow host read never starts again.
import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { bootReviewWorld, reads, resetReviewWorld, setSetupSlow, setThreadPages, setThreadSlow, tick, workPass } from "./world.ts";

const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);

const A = "a".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';

test("a setup read that runs past the reserve is not cached as an empty setup", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [], {}, { pr: { number: 9, files: { ".deepsec/deepsec.config.ts": "export default {};\n" } } });
  await h.db.owner.pool.query(
    `insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why)
     values ('cr-audit-slow', $1, 0, $2, 'open', 'oneoff', 'deepsec', 'deepsec', 'medium', true, 'queued', 'audit:sec.deepsec')`,
    [REPO, A],
  );
  // A pass keeps a 5 s reserve of its call: the read takes 4 s against a 7 s call's 2 s of room, so it stops the start instead of caching an empty setup.
  await setSetupSlow(h, 4_000);
  await tick(h, 7_000);
  expect((await h.db.owner.pool.query(`select status, check_id from ${T}.runs where id = 'cr-audit-slow'`)).rows).toEqual([{ status: "queued", check_id: null }]);
  expect((await h.db.owner.pool.query(`select 1 from ${T}.pass_cache where key = 'spec:cr-audit-slow:setup'`)).rowCount).toBe(0);
  expect(await reads(h, "setup_pending")).toBe(1);
  // The continuation reads the setup PR again, with room, and hands its files to the run.
  await setSetupSlow(h, 0);
  await tick(h, 20_000);
  const started = (await h.db.owner.pool.query(`select check_id from ${T}.runs where id = 'cr-audit-slow'`)).rows[0];
  expect(typeof started?.check_id).toBe("string");
  const spec = (await h.core.store.pool.query("select spec from core.sandboxes where id = $1", [started.check_id])).rows[0]?.spec as { spec: Record<string, string> } | undefined;
  expect(JSON.parse(spec?.spec.setup_files ?? "{}")).toEqual({ ".deepsec/deepsec.config.ts": "export default {};\n" });
  expect(await reads(h, "setup_pending")).toBe(2);
}, 60_000);

test("a deepsec run starts from the setup files its setup PR was filed with, without a live read", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } });
  // A setup PR already filed its small files: the start hands them in from its own row.
  await h.db.owner.pool.query(`insert into ${T}.setups (repo, answer, files) values ($1, 'delivered', $2::jsonb)`, [
    REPO,
    JSON.stringify({ ".deepsec/deepsec.config.ts": "export default {};\n", ".deepsec/package.json": "{}\n" }),
  ]);
  await h.db.owner.pool.query(
    `insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why)
     values ('cr-audit', $1, 0, $2, 'open', 'oneoff', 'deepsec', 'deepsec', 'medium', true, 'queued', 'audit:sec.deepsec')`,
    [REPO, A],
  );
  // A setup PR read that takes 20 s would leave the start no room; the stored files mean it is never asked.
  await setSetupSlow(h, 20_000);
  await tick(h, 20_000);
  const run = (await h.db.owner.pool.query(`select check_id from ${T}.runs where id = 'cr-audit'`)).rows[0];
  expect(typeof run?.check_id).toBe("string");
  const spec = (await h.core.store.pool.query("select spec from core.sandboxes where id = $1", [run.check_id])).rows[0]?.spec as { spec: Record<string, string> } | undefined;
  // Only the files a check spec may carry; the setup PR's package.json stays in the PR.
  expect(JSON.parse(spec?.spec.setup_files ?? "{}")).toEqual({ ".deepsec/deepsec.config.ts": "export default {};\n" });
  expect(await reads(h, "setup_pending")).toBe(0);
}, 30_000);

test("a finding reply on a later thread page is found across passes instead of restarting the lookup", async () => {
  const h = await fresh({ code_review: { repos: [{ repo: REPO }] } }, [], {}, { pr: null });
  const root = 4_242;
  await h.db.owner.pool.query(`insert into ${T}.prs (repo, number, head, base_ref, author, open) values ($1, 7, $2, 'main', 'dev', true)`, [REPO, A]);
  await h.db.owner.pool.query(
    `insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, posted)
     values ('cr-thread', $1, 7, $2, 'open', 'auto', 'codex', 'm', 'medium', true, 'done', 'posted')`,
    [REPO, A],
  );
  await h.db.owner.pool.query(
    `insert into ${T}.findings (repo, number, id, run, severity, path, line, title) values ($1, 7, 'f1', 'cr-thread', 'important', 'src/a.ts', 1, 'The check runs after the write')`,
    [REPO],
  );
  const page = (comment: number, finding: string, first = "") => ({ threads: [{ comment, finding, first, at: "src/a.ts:1", author: "aidenhq-alpha", last: {} }], more: String(comment + 1) });
  await setThreadPages(h, [page(1, ""), page(2, ""), { threads: [{ comment: root, finding: "f1", first: "<!-- aidenhq-review-run: cr-thread -->", at: "src/a.ts:1", author: "aidenhq-alpha", last: {} }] }]);
  // The first two pages answer at once and the third takes 10 s: the first pass (a 9 s call, 4 s of room after the 5 s reserve,
  // margin for a loaded runner) keeps two and cuts the third.
  await setThreadSlow(h, 10_000, 2);
  const event = {
    position: "910001",
    kind: "pull_request_review_comment.created",
    body: { resource: REPO, author: "dev", url: "https://github.com/acme/app/pull/7#discussion_r1", text: "fixed: moved the check before the write", data: { number: 7, in_reply_to: root, author_kind: "owner" } },
  };
  const res = await h.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events: [event] }, 30_000, {});
  if (!("ok" in res)) throw new Error(res.why);
  expect((await h.db.owner.pool.query(`select position, ready_at <= now() as ready from ${T}.inbox`)).rows).toEqual([{ position: "910001", ready: true }]);
  // The first pass reads two pages, stops at the reserve and keeps them; the reply is not found yet.
  await workPass(h, 9_000);
  expect((await h.db.owner.pool.query(`select outcome from ${T}.findings where id = 'f1'`)).rows).toEqual([{ outcome: null }]);
  expect(Number((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.pass_cache where starts_with(key, $1)`, [`thread:${REPO}#7:${root}:`])).rows[0]?.n)).toBe(2);
  // The continuation reads the third page from the start of the first two, not from offset zero.
  await setThreadSlow(h, 0);
  const before = await reads(h, "github_pr_threads");
  await workPass(h, 15_000);
  expect(await reads(h, "github_pr_threads")).toBe(before + 1);
  expect((await h.db.owner.pool.query(`select outcome from ${T}.findings where id = 'f1'`)).rows).toEqual([{ outcome: "fixed" }]);
}, 60_000);
