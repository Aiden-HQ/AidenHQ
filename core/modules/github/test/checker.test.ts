import { afterAll, expect, test } from "bun:test";
import type { AppMint } from "../../../src/modhost/index.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { githubPool, type GithubWorld } from "../../../test/github-world.ts";

// The github_checker connection against a fake GitHub: reads in the shapes approval-carry takes, and the writes as the checker App.
let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = githubPool();
afterAll(() => pool.closeAll(), 30_000);

const SHA = "b".repeat(40);
const mint: AppMint = { token: async () => ({ token: "checker-token", app: "777" }), forget() {} };
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const open = { state: "open", merged: false, head: { sha: SHA, ref: "f" }, base: { sha: "c".repeat(40), ref: "main" }, title: "t", body: "b", draft: false };
const checker = (tool: string, args: unknown) => g!.call(tool, args, "github_checker");
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");

test("checker_reviews marks writer from the collaborator permission and drops bots, every page", async () => {
  g = await pool.get("w65eb30", { checker: () => mint });
  const review = (id: number, login: string, state = "APPROVED", type = "User") => ({ id, state, commit_id: SHA, submitted_at: "2026-12-01T10:00:00Z", user: { login, type } });
  g.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7/reviews") return { status: 200, body: r.path.includes("page=2") ? [review(101, "maya")] : [...Array.from({ length: 99 }, (_, i) => review(i + 1, "reader", "COMMENTED")), review(100, "dependabot[bot]", "APPROVED", "Bot")] };
    const who = /\/collaborators\/([^/]+)\/permission$/.exec(p)?.[1];
    if (who) return who === "maya" ? { status: 200, body: { permission: "write", role_name: "write" } } : { status: 200, body: { permission: "read", role_name: "read" } };
    return { status: 404, body: {} };
  };
  const r = await checker("checker_reviews", { repo: "acme/api", number: 7 });
  expect(r).toMatchObject({ kind: "ok" });
  const reviews = (r as { result: { reviews: { id: number; reviewer: string; writer: boolean }[] } }).result.reviews;
  expect(reviews).toHaveLength(101);
  expect(reviews.find((x) => x.id === 101)).toMatchObject({ reviewer: "maya", writer: true });
  expect(reviews.find((x) => x.id === 100)).toMatchObject({ reviewer: "dependabot[bot]", writer: false });
  expect(reviews.find((x) => x.id === 1)).toMatchObject({ writer: false });
});

test("checker_check_run posts a completed or in-progress check run as the checker App", async () => {
  g = await pool.get("w65eb30", { checker: () => mint });
  g.vendor.state.answer = () => ({ status: 201, body: { id: 1 } });
  const run = { repo: "acme/api", sha: SHA, name: "aidenhq/approval-holds", conclusion: "failure", title: "needs a person", summary: "why" };
  expect(await checker("checker_check_run", run)).toMatchObject({ kind: "ok" });
  expect(await checker("checker_check_run", { ...run, conclusion: null })).toMatchObject({ kind: "ok" });
  const [done, running] = sent(g);
  expect([done?.method, path(done!), done?.headers.authorization]).toEqual(["POST", "/repos/acme/api/check-runs", "Bearer checker-token"]);
  expect(JSON.parse(done!.body.toString())).toEqual({ name: "aidenhq/approval-holds", head_sha: SHA, status: "completed", conclusion: "failure", output: { title: "needs a person", summary: "why" } });
  expect(JSON.parse(running!.body.toString())).toEqual({ name: "aidenhq/approval-holds", head_sha: SHA, status: "in_progress", output: { title: "needs a person", summary: "why" } });
});

test("checker_dismiss_review is refused when the PR's head moved or the review is no longer an approval, and sends fixed words otherwise", async () => {
  g = await pool.get("w65eb30", { checker: () => mint });
  let head = SHA;
  let state = "APPROVED";
  g.vendor.state.answer = (r) => {
    if (r.method !== "GET") return { status: 200, body: { id: 5, state: "DISMISSED" } };
    if (path(r).endsWith("/reviews/5")) return { status: 200, body: { id: 5, state } };
    return { status: 200, body: { ...open, head: { sha: head, ref: "f" } } };
  };
  const dismissal = { repo: "acme/api", number: 7, review_id: 5, head: SHA };
  head = "d".repeat(40);
  expect(await checker("checker_dismiss_review", dismissal)).toMatchObject({ kind: "refused" });
  head = SHA;
  state = "DISMISSED";
  expect(await checker("checker_dismiss_review", dismissal)).toMatchObject({ kind: "refused" });
  expect(sent(g)).toEqual([]);
  state = "APPROVED";
  expect(await checker("checker_dismiss_review", { ...dismissal, message: "anything else" })).toMatchObject({ kind: "ok" });
  const [put] = sent(g);
  expect([put?.method, path(put!)]).toEqual(["PUT", "/repos/acme/api/pulls/7/reviews/5/dismissals"]);
  expect(JSON.parse(put!.body.toString())).toEqual({ message: "AidenHQ's approval check can't carry this approval to the current head; a fresh review is needed" });
});

test("checker_base_at answers the base the PR had at a time: a retarget after it is a base no branch has", async () => {
  g = await pool.get("w65eb30", { checker: () => mint });
  let timeline: unknown[] = [];
  g.vendor.state.answer = (r) => (path(r).endsWith("/timeline") ? { status: 200, body: timeline } : { status: 200, body: open });
  const ask = (at: string) => checker("checker_base_at", { repo: "acme/api", number: 7, at });
  expect(await ask("2026-12-01T10:00:00Z")).toMatchObject({ kind: "ok", result: { base_ref: "main" } });
  timeline = [{ event: "base_ref_changed", created_at: "2026-12-01T09:00:00Z" }];
  expect(await ask("2026-12-01T10:00:00Z")).toMatchObject({ result: { base_ref: "main" } });
  expect(await ask("2026-12-01T08:00:00Z")).toMatchObject({ result: { base_ref: "(retargeted after the review)" } });
});

test("checker_compare answers a commit GitHub no longer holds as diverged with no merge base", async () => {
  g = await pool.get("w65eb30", { checker: () => mint });
  g.vendor.state.answer = (r) => (r.path.includes(`/compare/${SHA}...`) ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: { status: "ahead", merge_base_commit: { sha: "a".repeat(40) } } });
  expect(await checker("checker_compare", { repo: "acme/api", base: "main", head: "feature/x" })).toMatchObject({ result: { status: "ahead", merge_base: "a".repeat(40) } });
  expect(await checker("checker_compare", { repo: "acme/api", base: SHA, head: "main" })).toMatchObject({ result: { status: "diverged", merge_base: "" } });
});

test("the github module reads the approval_carry setting its owner module names it a reader of", async () => {
  g = await pool.get("wd7d9e6", { stubs: { "approval-carry": { manifest: "settings:\n  approval_carry:\n    title: Approval carry\n    type: object\n    writers: [owner]\n    read_by: [github]\n    default: { repos: {} }" } } });
  await g.setting("approval_carry", { repos: { "o/x": { enabled: true, mode: "observe", model: "m" } } });
  const scopes = await g.h.host.workers.invoke("github", "source:github.scopes", { account: "acct" }, 15_000, { bound: { connection: "github", account: "acct" } });
  expect(scopes).toMatchObject({ ok: true, value: [{ scope: "feed:o/x" }] });
});
