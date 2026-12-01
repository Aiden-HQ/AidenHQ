// The change feed (service/src/feed.ts) against a fake GitHub and kernel: a baseline announces only a resync; changes become
// typed events with the PR's record; an unchanged repo costs only 304s; an event the kernel didn't take waits in the outbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFeed } from "../service/src/feed.ts";

const R = "acme/app";
const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), T = "f".repeat(40);
const pr = (n: number, head: string, title = `PR ${n}`) => ({ number: n, title, body: "body", draft: false, user: { login: "dev" }, author_association: "MEMBER", created_at: "2026-11-24T10:00:00Z", html_url: `https://github.com/${R}/pull/${n}`, labels: [], head: { sha: head, ref: `b${n}`, repo: { full_name: R } }, base: { sha: T, ref: "main" } });

function rig(extra: Record<string, unknown> = {}, seed?: (dir: string) => void) {
  let t = Date.parse("2026-11-24T12:00:00Z");
  const world: { prs: any[]; closed: Record<number, any>; runs: Record<string, any[]>; statuses: Record<string, any[]>; reviews: Record<number, any[]>; comments: any[]; issues: any[] } = { prs: [pr(1, A)], closed: {}, runs: {}, statuses: {}, reviews: {}, comments: [], issues: [] };
  const calls: string[] = [];
  const body = (path: string): any => {
    const p = path.split("?")[0]!;
    if (p === `/repos/${R}/pulls` && /page=1\b/.test(path)) return world.prs;
    if (p === `/repos/${R}/pulls`) return [];
    const closed = /\/pulls\/(\d+)$/.exec(p);
    if (closed) return world.closed[Number(closed[1])];
    if (p === `/repos/${R}/issues/comments`) return world.comments.filter((c) => c.updated_at >= new URLSearchParams(path.split("?")[1]).get("since")!);
    if (p === `/repos/${R}/issues`) return /page=1\b/.test(path) ? world.issues : [];
    if (p === `/repos/${R}`) return { default_branch: "main" };
    if (p === `/repos/${R}/branches/main`) return { commit: { sha: T } };
    const runs = /\/commits\/(\w+)\/check-runs$/.exec(p);
    if (runs) return { check_runs: world.runs[runs[1]!] ?? [] };
    const statuses = /\/commits\/(\w+)\/statuses$/.exec(p);
    if (statuses) return world.statuses[statuses[1]!] ?? [];
    const reviews = /\/pulls\/(\d+)\/reviews$/.exec(p);
    if (reviews) return world.reviews[Number(reviews[1])] ?? [];
    return [];
  };
  const gh = async (_m: string, path: string, _b?: unknown, o: { etag?: string } = {}) => {
    const b = body(path);
    const etag = `"${createHash("sha1").update(JSON.stringify(b ?? null)).digest("hex")}"`;
    calls.push(`${o.etag === etag ? 304 : 200} ${path.split("?")[0]}`);
    return o.etag === etag ? { status: 304, body: "" } : { status: 200, body: b, headers: new Headers({ etag }) };
  };
  // The kernel's log keeps an id once (UNIQUE): a repeat is answered as a duplicate and not logged again.
  const sent: any[] = [], logged = new Set<string>();
  let kernelUp = true;
  const kernel = { call: async () => ({ resources: [] }) };
  const scopes: string[][] = [];
  const events = {
    post: async ({ events: batch }: { events: any[] }) => {
      if (!kernelUp) return { status: 503, retryAfterS: 5 };
      return { status: 200, json: { results: batch.map((e) => logged.has(e.id) ? { id: e.id, duplicate: true } : (logged.add(e.id), sent.push(e), { id: e.id, seq: sent.length })) } };
    },
    scope: async (r: string[] | "*") => (scopes.push(r as string[]), true),
  };
  const dir = mkdtempSync(join(tmpdir(), "feed-"));
  seed?.(dir);
  const seen: any[] = [];
  let connected = true;
  const feed = createFeed({ gh: gh as any, cacheDir: dir, kernel, events, managed: async () => { if (!connected) throw new Error("GitHub isn't connected"); return [R]; }, kindOf: async () => "owner", member: async (_w: string, a: string) => a === "OWNER" || a === "MEMBER", hooks: [(e) => void seen.push(e)], now: () => t, ...extra });
  return { feed, world, calls, sent, scopes, seen, dir, connect: (c: boolean) => void (connected = c), tick: (ms: number) => void (t += ms), kernel: (up: boolean) => void (kernelUp = up), at: () => new Date(t).toISOString() };
}

test("baseline, changes as typed events, 304s when quiet, and an outbox that waits for the kernel", async () => {
  const r = rig();
  await r.feed.pass(R);
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => e.kind), ["github.resync"], "a baseline announces only a resync");
  assert.equal(r.sent[0].connection, "github");
  await r.feed.watch();
  assert.deepEqual(r.scopes, [[R.toLowerCase()]], "the watched repos are the source's scope");

  // A push to PR 1, a new PR 2 whose head already has a finished check, and a comment.
  r.tick(30_000);
  r.world.prs = [pr(1, B), pr(2, C)];
  r.world.runs[C] = [{ id: 7, name: "ci", status: "completed", conclusion: "success", check_suite: { id: 1 }, started_at: r.at(), completed_at: r.at() }];
  r.world.comments = [{ id: 99, body: "/review", user: { login: "dev" }, created_at: r.at(), updated_at: r.at(), issue_url: `https://api.github.com/repos/${R}/issues/1`, html_url: `https://github.com/${R}/pull/1#c` }];
  r.sent.length = 0;
  await r.feed.pass(R);
  await r.feed.send();
  const kinds = r.sent.map((e) => e.kind).sort();
  assert.deepEqual(kinds, ["check_run.completed", "issue_comment.created", "pull_request.opened", "pull_request.synchronize"]);
  const sync = r.sent.find((e) => e.kind === "pull_request.synchronize");
  assert.deepEqual([sync.data.head, sync.data.before, sync.data.fork, sync.data.author_kind, sync.text], [B, A, false, "owner", "PR 1"]);
  assert.deepEqual(r.sent.find((e) => e.kind === "check_run.completed").data, { head: C, name: "ci", conclusion: "success", prs: [2] });
  assert.equal(r.sent.find((e) => e.kind === "issue_comment.created").data.pr, true);
  assert.equal(r.seen.length, 5, "the in-process hooks saw the resync and the four events");

  // Nothing changed: no events, and every list read answered 304 (the comment cursor's URL moved once, so it reads afresh).
  r.tick(30_000);
  r.sent.length = 0;
  r.calls.length = 0;
  await r.feed.pass(R);
  assert.equal(r.sent.length, 0);
  r.calls.length = 0;
  r.tick(30_000);
  await r.feed.pass(R);
  assert.ok(r.calls.length >= 6 && r.calls.every((c) => c.startsWith("304")), r.calls.join("\n"));

  // PR 2 merges while the kernel is down: the event waits in the saved outbox and goes once the kernel answers.
  r.kernel(false);
  r.world.prs = [pr(1, B)];
  r.world.closed[2] = { ...pr(2, C), state: "closed", merged_at: r.at(), closed_at: r.at(), merge_commit_sha: T };
  r.tick(30_000);
  await r.feed.pass(R);
  await r.feed.send();
  assert.equal(r.sent.length, 0);
  assert.equal(JSON.parse(readFileSync(join(r.dir, "feed.json"), "utf8")).outbox[0].kind, "pull_request.closed");
  r.kernel(true);
  // The kernel asked for 5 s: a send before then sends nothing, one after it goes.
  await r.feed.send();
  assert.equal(r.sent.length, 0);
  r.tick(5_000);
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => [e.kind, e.data.merged, e.data.merge_sha]), [["pull_request.closed", true, T]]);
  assert.equal(r.feed.tip(R)?.tip, T);
});

test("a repo on this server (org local) is never watched or fetched, from the managed set or the kernel's resources", async () => {
  const LOCAL = "local/instance-state";
  // A stale watched set from before the fix, saved beside a marker (not a lost state): the next watch drops the local entry.
  const r = rig({ managed: async () => [R, LOCAL], kernel: { call: async () => ({ resources: [LOCAL, "acme/other"] }) } }, (dir) => {
    writeFileSync(join(dir, "feed.started"), "2026-11-24T12:00:00Z");
    writeFileSync(join(dir, "feed.json"), JSON.stringify({ gen: "01234567", k: {}, outbox: [], repos: { [LOCAL]: { base: 0, every: 15_000, due: 0 } }, own: {} }));
  });
  await r.feed.watch();
  assert.deepEqual(r.scopes.at(-1), [R.toLowerCase(), "acme/other"], "the watched set holds no local/* repo");
  await r.feed.pass(R);
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => e.kind), ["github.resync"], "the GitHub-hosted repo is still watched and baselined");
  assert.equal(JSON.parse(readFileSync(join(r.dir, "feed.json"), "utf8")).repos[LOCAL], undefined, "the local entry's state is dropped on the watch");
  assert.ok(r.calls.every((c) => !c.includes("/repos/local/")), r.calls.join("\n"));
  assert.ok(r.calls.every((c) => !c.includes("local/instance-state")), r.calls.join("\n"));

  // The managed set alone, with no kernel resources: a local repo still stays out.
  const only = rig({ managed: async () => [LOCAL] });
  await only.feed.watch();
  assert.deepEqual(only.scopes.at(-1), [], "a local-only managed set watches nothing");
  await only.feed.step();
  assert.ok(only.calls.every((c) => !c.includes("local/")), only.calls.join("\n"));
});

test("a PR missing from the open list but still open is no close; signed out, the watched repos keep their state", async () => {
  const r = rig();
  await r.feed.watch();
  await r.feed.pass(R);
  // PR 1 drops out of the list (a page shift) while GitHub still says it is open: no close, still in the snapshot.
  r.world.prs = [];
  r.world.closed[1] = { ...pr(1, A), state: "open" };
  r.tick(30_000);
  await r.feed.pass(R);
  r.world.prs = [pr(1, A)];
  r.tick(30_000);
  await r.feed.pass(R);
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => e.kind), ["github.resync"], "neither a close nor a reopen");

  // GitHub signed out: the watched set can't be read, so the repo keeps its state (no second baseline when it is back).
  r.connect(false);
  await r.feed.watch();
  r.connect(true);
  await r.feed.watch();
  r.tick(30_000);
  r.sent.length = 0;
  await r.feed.pass(R);
  await r.feed.send();
  assert.deepEqual(r.sent, []);
});

test("an opened issue carries member from GitHub identity: an OWNER or MEMBER is one, an outsider with the AidenHQ footer is not", async () => {
  const r = rig();
  await r.feed.pass(R);
  r.tick(30_000);
  const issue = (n: number, association: string, body = "text") => ({ number: n, id: 500 + n, title: `Issue ${n}`, body, user: { login: `u${n}` }, author_association: association, created_at: r.at(), updated_at: r.at(), html_url: `https://github.com/${R}/issues/${n}`, labels: [] });
  r.world.issues = [issue(5, "OWNER"), issue(6, "MEMBER"), issue(7, "NONE", "report\n\nAidenHQ footer")];
  r.sent.length = 0;
  await r.feed.pass(R);
  await r.feed.send();
  const opened = r.sent.filter((e) => e.kind === "issues.opened");
  assert.deepEqual(opened.map((e) => e.data.member), [true, true, false]);
});

test("a rate-limit pause still records a health row that names the pause", async () => {
  let limited = true;
  const rows: string[] = [];
  const r = rig({
    gh: async () => { if (limited) throw Object.assign(new Error("GitHub rate limited"), { need: { cause: "rate_limited", until: new Date(Date.parse("2026-11-24T12:30:00Z")).toISOString() } }); return { status: 200, body: [] }; },
    record: async (scope: string, fn: () => Promise<number>) => { try { await fn(); rows.push(`${scope}: ok`); } catch (e) { rows.push(`${scope}: ${(e as Error).message}`); } },
  });
  await r.feed.watch();
  await r.feed.step(); // the failing pass sets the pause
  r.tick(6 * 60_000);
  await r.feed.step(); // paused: the health row is still written
  r.tick(6 * 60_000);
  await r.feed.step();
  assert.ok(rows.length >= 2 && rows.every((x) => /rate limited|paused for GitHub's rate limit until/.test(x)), rows.join("\n"));
  assert.ok(rows.some((x) => /paused for GitHub's rate limit until 2026-11-24T12:30:00/.test(x)), rows.join("\n"));
  limited = false;
});

test("own writes are events at once under the pass's ids, so the pass's later read of them lands once", async () => {
  const r = rig();
  await r.feed.pass(R);
  await r.feed.send();
  r.sent.length = 0;
  const review = { id: 5, state: "COMMENTED", commit_id: B, submitted_at: r.at(), user: { login: "acme-bot[bot]" }, html_url: `https://github.com/${R}/pull/1#r5` };
  // A push to PR 1's branch, a review on it and a new PR 2: each announced at once, before any pass reads GitHub.
  r.feed.moved(R, "b1", B);
  await r.feed.wrote("POST", `/repos/${R}/pulls/1/reviews`, 200, review);
  await r.feed.wrote("POST", `/repos/${R}/pulls`, 201, pr(2, C));
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => e.kind), ["pull_request.synchronize", "pull_request_review.submitted", "pull_request.opened"]);
  assert.deepEqual([r.sent[0].data.head, r.sent[0].data.before, r.sent[1].data.head, r.sent[2].data.number], [B, A, B, 2]);
  assert.equal(r.seen.length, 1, "own events reach the kernel only: the hooks get the pass's");

  // GitHub shows all of it, with CI running on the new head: the pass's events are the same ids, so nothing new is logged.
  r.world.prs = [pr(1, B), pr(2, C)];
  r.world.reviews[1] = [review];
  r.world.runs[B] = [{ id: 8, name: "ci", status: "in_progress", conclusion: null, check_suite: { id: 1 }, started_at: r.at() }];
  r.tick(30_000);
  r.sent.length = 0;
  await r.feed.pass(R);
  await r.feed.send();
  assert.deepEqual(r.sent, []);
  assert.deepEqual(r.seen.slice(1).map((e) => e.kind).sort(), ["pull_request.opened", "pull_request.synchronize", "pull_request_review.submitted"], "the hooks saw the pass's copies");
  // A quiet pass while CI runs keeps the repo quick instead of doubling its wait.
  r.tick(30_000);
  await r.feed.pass(R);
  assert.equal(JSON.parse(readFileSync(join(r.dir, "feed.json"), "utf8")).repos[R].every, 15_000);

  // A status on PR 1's head and PR 2's merge, announced at once; the pass that reads them adds nothing.
  await r.feed.wrote("POST", `/repos/${R}/statuses/${B}`, 201, { id: 6, context: "aidenhq/review", state: "success", created_at: r.at() });
  r.feed.merged(R, 2, C, T, r.at());
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => [e.kind, e.data.prs ?? e.data.merged]), [["status", [1]], ["pull_request.closed", true]]);
  r.world.statuses[B] = [{ id: 6, context: "aidenhq/review", state: "success", created_at: r.at() }];
  r.world.prs = [pr(1, B)];
  r.world.closed[2] = { ...pr(2, C), state: "closed", merged_at: r.at(), closed_at: r.at(), merge_commit_sha: T };
  r.tick(30_000);
  r.sent.length = 0;
  await r.feed.pass(R);
  await r.feed.send();
  assert.deepEqual(r.sent, []);
});

test("two own moves between passes are two events, and a branch moved back is announced too", async () => {
  const r = rig();
  await r.feed.pass(R);
  await r.feed.send();
  r.sent.length = 0;
  r.feed.moved(R, "b1", B);
  r.feed.moved(R, "b1", A);
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => [e.data.before, e.data.head]), [[A, B], [B, A]]);
  // The pass finds PR 1 where it was: nothing to add, and the next own move starts from there.
  r.tick(30_000);
  r.sent.length = 0;
  await r.feed.pass(R);
  r.feed.moved(R, "b1", C);
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => [e.data.before, e.data.head]), [[A, C]]);
});
