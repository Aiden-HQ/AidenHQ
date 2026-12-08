// The owner's backfill checkpoint: a PR whose facts the kernel never took must be walked again after a restart, never recorded
// done; and a pass paused when GitHub's budget runs low records how far it got, so the next pass resumes after the last accepted
// page instead of re-walking the PRs the budget already paid for.
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFlow } from "../service/src/flow.ts";

const listen = (s: Server) => new Promise<string>((ok) => s.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(s.address() as any).port}`)));

test("a backfill whose facts the kernel refused is not checkpointed as done", async () => {
  let refuse = true;
  const posts: any[] = [];
  const kernel = createServer((q, r) => {
    let body = "";
    q.on("data", (c) => (body += c)).on("end", () => {
      if (q.url === "/v1/facts") {
        posts.push(JSON.parse(body || "{}"));
        return refuse ? r.writeHead(401, { "content-type": "application/json" }).end('{"error":{"type":"unauthorized"}}') : r.writeHead(200, { "content-type": "application/json" }).end("{}");
      }
      r.writeHead(404).end("{}");
    });
  });
  const url = await listen(kernel);
  const cacheDir = mkdtempSync(join(tmpdir(), "flow-backfill-"));
  const REPO = "acme-agents/widget";
  const pr = { number: 7, head: { sha: "a".repeat(40), ref: "feature" }, created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", title: "t", body: "b", user: { login: "x" }, state: "open" };
  const gh = async (_m: string, path: string) => {
    const clean = path.split("?")[0]!;
    if (clean === `/repos/${REPO}/issues`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/issues/events`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/pulls`) return { status: 200, body: [pr], headers: new Headers() };
    if (clean === `/repos/${REPO}/issues/${pr.number}/timeline`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/commits/${pr.head.sha}/check-runs`) return { status: 200, body: { check_runs: [] }, headers: new Headers() };
    return { status: 200, body: [], headers: new Headers() };
  };
  const flow = createFlow({ kernelUrl: url, key: "k", cacheDir, log: () => {}, repos: async () => [REPO], gh, ours: async () => false, self: async () => "owner1", bot: async () => undefined });
  // The facts cannot be taken: the backfill fails, and the checkpoint must not say the PR was walked.
  await flow.backfill();
  const saved = JSON.parse(readFileSync(join(cacheDir, "backfill.json"), "utf8"));
  assert.equal(saved.status.state, "failed");
  assert.equal(saved.done?.[REPO], undefined, "a PR whose facts were refused is not recorded as walked");
  assert.ok(posts.length > 0, "the facts were attempted");
  // Once the kernel takes them, the same PR is walked and the whole repo is recorded finished.
  refuse = false;
  await flow.backfill();
  const after = JSON.parse(readFileSync(join(cacheDir, "backfill.json"), "utf8"));
  assert.equal(after.status.state, "done");
  kernel.close();
  kernel.closeAllConnections();
});

/** A full page (100 items) so `pages` asks for the next one, which GitHub never answers: the pass is paused partway through. */
const page = (start: number) => Array.from({ length: 100 }, (_, i) => start + i);
/** Distinct created times a second apart, so the time-ordered list and the numbering agree. */
const created = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();

test("a backfill paused mid-walk records the last accepted page, so the next pass resumes after it", async () => {
  const REPO = "acme-agents/widget";
  const posts: { facts: { type: string; subject?: string }[] }[] = [];
  const kernel = createServer((q, r) => {
    let body = "";
    q.on("data", (c) => (body += c)).on("end", () => {
      if (q.url === "/v1/facts") { posts.push(JSON.parse(body || "{}")); return r.writeHead(200, { "content-type": "application/json" }).end("{}"); }
      r.writeHead(404).end("{}");
    });
  });
  const url = await listen(kernel);
  const pr = (n: number) => ({ number: n, head: { sha: n.toString(16).padStart(40, "0"), ref: `f${n}` }, created_at: created(n), updated_at: created(n), title: `t${n}`, body: "b", user: { login: "x" }, state: "open" });
  // The whole history is two pages (PRs 1-100, then 101-150). On the first pass the second page's answer says the budget is
  // nearly spent, so the walk pauses at that page's boundary, after the first page's facts are accepted.
  let lowBudget = true;
  const gh = async (_m: string, path: string) => {
    const [clean, query] = path.split("?");
    if (clean === `/repos/${REPO}/issues` || clean === `/repos/${REPO}/issues/events`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/pulls`) {
      const p = Number(/&page=(\d+)/.exec(query ?? "")?.[1] ?? "1");
      if (p === 1) return { status: 200, body: page(1).map(pr), headers: new Headers() };
      // An empty page with a nearly-spent budget: the walk takes its first page, then pauses at that page's boundary.
      if (lowBudget) return { status: 200, body: [], headers: new Headers([["x-ratelimit-limit", "5000"], ["x-ratelimit-remaining", "100"]]) };
      return { status: 200, body: page(101).slice(0, 50).map(pr), headers: new Headers([["x-ratelimit-limit", "5000"], ["x-ratelimit-remaining", "4000"]]) };
    }
    if (/^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/timeline$/.test(clean!)) return { status: 200, body: [], headers: new Headers() };
    if (/^\/repos\/[^/]+\/[^/]+\/commits\/[0-9a-f]{40}\/check-runs$/.test(clean!)) return { status: 200, body: { check_runs: [] }, headers: new Headers() };
    return { status: 200, body: [], headers: new Headers() };
  };
  const cacheDir = mkdtempSync(join(tmpdir(), "flow-backfill-"));
  const flow = createFlow({ kernelUrl: url, key: "k", cacheDir, log: () => {}, repos: async () => [REPO], gh, ours: async () => false, self: async () => "owner1", bot: async () => undefined });

  await flow.backfill();
  const paused = JSON.parse(readFileSync(join(cacheDir, "backfill.json"), "utf8"));
  assert.equal(paused.status.state, "paused", "the pass paused on the budget");
  assert.deepEqual(paused.done?.[REPO], { at: created(100), n: 100 }, "the checkpoint is where the accepted page ended, not the whole walk");

  // The next pass resumes after PR 100: it walks only the second page's PRs, never the first page's again.
  lowBudget = false;
  const before = posts.length;
  await flow.backfill();
  const resumed = posts.slice(before).flatMap((b) => b.facts);
  assert.ok(resumed.length > 0, "the second page's facts are sent");
  const numbers = resumed.map((f) => Number(/^pr:acme-agents\/widget#(\d+)$/.exec(String(f.subject))?.[1] ?? 0)).filter(Boolean);
  assert.ok(numbers.length > 0 && numbers.every((n) => n > 100), `resumed after the checkpoint: ${numbers.filter((n) => n <= 100).slice(0, 5).join(", ")}`);
  const done = JSON.parse(readFileSync(join(cacheDir, "backfill.json"), "utf8"));
  assert.equal(done.status.state, "done");
  kernel.close();
  kernel.closeAllConnections();
});

test("a lower-numbered PR created after the checkpoint is not skipped", async () => {
  // GitHub sorts this list by created time, which does not follow PR numbers: a higher number can open earlier. The first pass takes a
  // page ending at a high number and pauses; the second page holds a lower one with a later created time, so a time checkpoint must still walk it.
  const REPO = "acme-agents/widget";
  const posts: { facts: { type: string; subject?: string }[] }[] = [];
  const kernel = createServer((q, r) => {
    let body = "";
    q.on("data", (c) => (body += c)).on("end", () => {
      if (q.url === "/v1/facts") { posts.push(JSON.parse(body || "{}")); return r.writeHead(200, { "content-type": "application/json" }).end("{}"); }
      r.writeHead(404).end("{}");
    });
  });
  const url = await listen(kernel);
  const pr = (n: number, at: string) => ({ number: n, head: { sha: n.toString(16).padStart(40, "0"), ref: `f${n}` }, created_at: at, updated_at: at, title: `t${n}`, body: "b", user: { login: "x" }, state: "open" });
  const first = page(1).slice(0, 99).map((n) => pr(n, created(n)));
  first.push(pr(250, created(100))); // the page closes on a high number created before a lower one
  let lowBudget = true;
  const gh = async (_m: string, path: string) => {
    const [clean, query] = path.split("?");
    if (clean === `/repos/${REPO}/issues` || clean === `/repos/${REPO}/issues/events`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/pulls`) {
      const p = Number(/&page=(\d+)/.exec(query ?? "")?.[1] ?? "1");
      if (p === 1) return { status: 200, body: first, headers: new Headers() };
      if (lowBudget) return { status: 200, body: [], headers: new Headers([["x-ratelimit-limit", "5000"], ["x-ratelimit-remaining", "100"]]) };
      return { status: 200, body: [pr(249, created(101))], headers: new Headers([["x-ratelimit-limit", "5000"], ["x-ratelimit-remaining", "4000"]]) };
    }
    if (/^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/timeline$/.test(clean!)) return { status: 200, body: [], headers: new Headers() };
    if (/^\/repos\/[^/]+\/[^/]+\/commits\/[0-9a-f]{40}\/check-runs$/.test(clean!)) return { status: 200, body: { check_runs: [] }, headers: new Headers() };
    return { status: 200, body: [], headers: new Headers() };
  };
  const cacheDir = mkdtempSync(join(tmpdir(), "flow-backfill-"));
  const flow = createFlow({ kernelUrl: url, key: "k", cacheDir, log: () => {}, repos: async () => [REPO], gh, ours: async () => false, self: async () => "owner1", bot: async () => undefined });

  await flow.backfill();
  const paused = JSON.parse(readFileSync(join(cacheDir, "backfill.json"), "utf8"));
  assert.equal(paused.status.state, "paused");
  assert.deepEqual(paused.done?.[REPO], { at: created(100), n: 250 }, "the checkpoint is the page's last PR by created time");

  lowBudget = false;
  const before = posts.length;
  await flow.backfill();
  const resumed = posts.slice(before).flatMap((b) => b.facts).map((f) => String(f.subject));
  assert.ok(resumed.includes("pr:acme-agents/widget#249"), `#249 (created after #250, lower number) is walked on the next pass: ${resumed.join(", ")}`);
  assert.ok(!resumed.some((x) => /#(1|2|3|100)$/.test(x)), "the accepted page is not walked again");
  kernel.close();
  kernel.closeAllConnections();
});

test("a backfill of a head whose superseded run was cancelled writes no failed checks_completed", async () => {
  // A PR edit cancelled an earlier run; its CANCELLED aggregate and nightly-alert stay on the head beside the replacement run's
  // real ci-required SUCCESS. The live path judges each name by its newest run; the backfill must do the same, never write the
  // head as failed on the cancelled context (the head-keyed fact can't be corrected once written).
  const REPO = "acme-agents/widget";
  const posts: { facts: { type: string; subject?: string; data?: { failed?: string[] } }[] }[] = [];
  const kernel = createServer((q, r) => {
    let body = "";
    q.on("data", (c) => (body += c)).on("end", () => {
      if (q.url === "/v1/facts") { posts.push(JSON.parse(body || "{}")); return r.writeHead(200, { "content-type": "application/json" }).end("{}"); }
      r.writeHead(404).end("{}");
    });
  });
  const url = await listen(kernel);
  const SHA = "a".repeat(40);
  const pr = { number: 7, head: { sha: SHA, ref: "feature" }, created_at: created(1), updated_at: created(1), title: "t", body: "b", user: { login: "x" }, state: "open" };
  const run = (name: string, conclusion: string, id: number) => ({ name, conclusion, status: "completed", id, started_at: "2026-12-08T08:03:51Z", completed_at: "2026-12-08T08:05:36Z" });
  const runs = [
    run("github.event_name == 'schedule' && 'nightly-required' || 'ci-required'", "cancelled", 147305283140),
    run("nightly-alert", "cancelled", 147305284413),
    run("nightly-alert", "skipped", 147306161550),
    run("ci-required", "success", 147306119723),
  ];
  const gh = async (_m: string, path: string) => {
    const [clean] = path.split("?");
    if (clean === `/repos/${REPO}/issues` || clean === `/repos/${REPO}/issues/events`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/pulls`) return { status: 200, body: [pr], headers: new Headers() };
    if (clean === `/repos/${REPO}/issues/${pr.number}/timeline`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/commits/${SHA}/check-runs`) return { status: 200, body: { check_runs: runs }, headers: new Headers() };
    return { status: 200, body: [], headers: new Headers() };
  };
  const cacheDir = mkdtempSync(join(tmpdir(), "flow-backfill-"));
  const flow = createFlow({ kernelUrl: url, key: "k", cacheDir, log: () => {}, repos: async () => [REPO], gh, ours: async () => false, self: async () => "owner1", bot: async () => undefined });
  await flow.backfill();
  const completed = posts.flatMap((b) => b.facts).filter((f) => f.type === "pr.checks_completed");
  assert.equal(completed.length, 1, "the settled head gets one completed fact");
  assert.deepEqual((completed[0]!.data as { failed?: string[] } | undefined)?.failed ?? [], [], "a superseded cancellation is not a failed check");
  assert.equal((completed[0]!.data as { conclusion?: string } | undefined)?.conclusion, "success", "the green head is written green, not failed");
  kernel.close();
  kernel.closeAllConnections();
});
