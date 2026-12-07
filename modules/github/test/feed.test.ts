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
  const world: { prs: any[]; closed: Record<number, any>; runs: Record<string, any[]>; statuses: Record<string, any[]>; reviews: Record<number, any[]>; comments: any[]; issues: any[]; events: any[] } = { prs: [pr(1, A)], closed: {}, runs: {}, statuses: {}, reviews: {}, comments: [], issues: [], events: [] };
  const calls: string[] = [];
  const body = (path: string): any => {
    const p = path.split("?")[0]!;
    if (p === `/repos/${R}/pulls` && /page=1\b/.test(path)) return world.prs;
    if (p === `/repos/${R}/pulls`) return [];
    const closed = /\/pulls\/(\d+)$/.exec(p);
    if (closed) return world.closed[Number(closed[1])];
    // GitHub's creation-ordered lists, newest first, 100 a page (an item it lists late is simply absent until it is pushed).
    const page = (xs: any[]) => { const n = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1); return [...xs].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.id - a.id)).slice((n - 1) * 100, n * 100); };
    if (p === `/repos/${R}/issues/comments`) return page(world.comments);
    if (p === `/repos/${R}/issues`) return page(world.issues);
    if (p === `/repos/${R}/issues/events`) return page(world.events);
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
  // Repos whose every read GitHub's edge refuses (a 502): a whole pass for that repo fails, as during GitHub's 5xx flakiness.
  const fail = new Set<string>();
  const gh = async (_m: string, path: string, _b?: unknown, o: { etag?: string } = {}) => {
    if (fail.has(/^\/repos\/([^/]+\/[^/?]+)/.exec(path)?.[1] ?? "")) return { status: 502, body: { message: "Bad Gateway" } };
    const b = body(path);
    const etag = `"${createHash("sha1").update(JSON.stringify(b ?? null)).digest("hex")}"`;
    calls.push(`${o.etag === etag ? 304 : 200} ${path.split("?")[0]}`);
    return o.etag === etag ? { status: 304, body: "" } : { status: 200, body: b, headers: new Headers({ etag }) };
  };
  // The kernel's log keeps an id once (UNIQUE): a repeat is answered as a duplicate and not logged again.
  const sent: any[] = [], logged = new Set<string>();
  let kernelUp = true;
  // A chosen whole-batch answer (404, 413, 422, 429…): `undefined` answers as the kernel does.
  let answer: { status: number; json?: unknown; retryAfterS?: number } | undefined;
  // A refusal that depends on the batch's shape (a limit on events per request), answered before `answer`.
  let shape: ((n: number) => { status: number; json?: unknown } | undefined) | undefined;
  const kernel = { call: async () => ({ resources: [] }) };
  const scopes: string[][] = [];
  const events = {
    post: async ({ events: batch }: { events: any[] }) => {
      const shaped = shape?.(batch.length);
      if (shaped) return shaped;
      if (answer) return answer;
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
  return { feed, world, calls, sent, scopes, seen, dir, fail, connect: (c: boolean) => void (connected = c), tick: (ms: number) => void (t += ms), kernel: (up: boolean) => void (kernelUp = up), answer: (a: typeof answer) => void (answer = a), shape: (f: typeof shape) => void (shape = f), at: () => new Date(t).toISOString() };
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

  // Nothing changed: no events, and every list read answered 304.
  r.sent.length = 0;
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

test("a stalled outbox names the kernel's answer: retryable stays queued, 422 drops the batch as a loss", async () => {
  const rows: { scope: string; ok: boolean; text: string }[] = [];
  const r = rig({
    record: async (scope: string, fn: () => Promise<number>) => { try { await fn(); rows.push({ scope, ok: true, text: "" }); } catch (e) { rows.push({ scope, ok: false, text: (e as Error).message }); } },
  });
  await r.feed.pass(R);
  await r.feed.send();
  r.sent.length = 0;
  const outbox = () => JSON.parse(readFileSync(join(r.dir, "feed.json"), "utf8")).outbox;
  const lastRow = () => rows.filter((x) => x.scope === `repo:${R}`).at(-1)!;

  await r.feed.watch();
  // A 503 keeps the event queued; the kernel's next answer is a 403 with its own body, which the row names.
  r.kernel(false);
  r.feed.moved(R, "b1", B);
  await r.feed.send();
  assert.equal(outbox().length, 1, "a 503 keeps the event queued");
  r.tick(5_000);
  r.answer({ status: 403, json: { error: "connection github is not this module's" } });
  await r.feed.send();
  assert.equal(outbox().length, 1, "a 403 keeps the event queued");
  r.tick(11 * 60_000);
  await r.feed.health();
  const row403 = lastRow();
  assert.equal(row403.ok, false, row403.text);
  assert.match(row403.text, /outbox stalled: kernel answered 403 \{"error":"connection github is not this module's"\} \(1 event, oldest 665s\)/, row403.text);

  // A 429 is retryable too: queued, and the row names its status and body.
  r.answer({ status: 429, json: { error: "the event log is behind; try again shortly" }, retryAfterS: 1 });
  await r.feed.send();
  assert.equal(outbox().length, 1, "a 429 keeps the event queued");
  r.tick(2_000);
  await r.feed.health();
  assert.match(lastRow().text, /kernel answered 429 \{"error":"the event log is behind; try again shortly"\}/, lastRow().text);

  // A 422 on an event's own shape can never be fixed by retrying the same bytes: it leaves the outbox as a loss.
  r.answer({ status: 422, json: { error: "a batch holds at most 500 events and 1000000 bytes" } });
  await r.feed.send();
  assert.deepEqual(outbox(), [], "a 422 drops the batch");
  await r.feed.health();
  assert.match(lastRow().text, /the kernel refused pull_request\.synchronize .*: 422 \{"error":"a batch holds at most 500 events and 1000000 bytes"\}/, lastRow().text);

  // A 422 refused on a batch's shape is split, not dropped: the events a smaller batch carries still go. Only an event the
  // kernel refuses on its own is a loss.
  r.answer(undefined);
  // The kernel is down while the three moves queue (a 503 holds the send), so they go as one batch.
  r.kernel(false);
  r.feed.moved(R, "b1", A);
  r.feed.moved(R, "b1", C);
  r.feed.moved(R, "b1", T);
  await r.feed.send();
  assert.equal(outbox().length, 3, "three events queued for the split");
  r.kernel(true);
  r.tick(5_000);
  // The kernel takes one event per request and refuses a larger batch as a request.
  let refused = 0;
  r.shape((n) => (n > 1 ? (refused++, { status: 422, json: { error: "a batch holds at most 1 event" } }) : undefined));
  await r.feed.send();
  assert.ok(refused > 0, "the over-limit batch was refused");
  assert.deepEqual(outbox(), [], "a split batch's events are sent, not dropped");
  assert.deepEqual(r.sent.map((e) => e.data.head).sort(), [A, C, T].sort(), "every event went in a batch it fits");
  r.shape(undefined);
  r.sent.length = 0;

  // The kernel answers again: the 200 clears what was recorded and the outbox drains.
  r.answer(undefined);
  r.kernel(true);
  r.feed.moved(R, "b1", C);
  await r.feed.send();
  assert.deepEqual(r.sent.map((e) => e.data.head), [C], "the outbox drains once the kernel answers 200");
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

test("an item GitHub lists late is still announced: an issue behind a newer one, a comment on page two behind a page-one 304, an older event", async () => {
  const r = rig();
  await r.feed.pass(R);
  await r.feed.send();
  const at = (ago: number) => new Date(Date.parse(r.at()) - ago).toISOString().replace(/\.\d{3}Z$/, "Z");
  const issue = (n: number, created: string, state = "open") => ({ number: n, id: 500 + n, title: `Issue ${n}`, body: "", state, user: { login: "u" }, author_association: "NONE", created_at: created, updated_at: created, html_url: `https://github.com/${R}/issues/${n}`, labels: [] });
  const comment = (id: number, created: string) => ({ id, body: `c${id}`, user: { login: "dev" }, created_at: created, issue_url: `https://api.github.com/repos/${R}/issues/1`, html_url: `https://github.com/${R}/pull/1#c${id}` });
  const event = (id: number, created: string) => ({ id, event: "labeled", label: { name: `l${id}` }, actor: { login: "dev" }, created_at: created, issue: { number: 9, html_url: `https://github.com/${R}/issues/9` } });
  r.tick(20 * 60_000);
  // A pass sees issue 3 (created after 2), 100 comments, and event 20.
  r.world.issues = [issue(3, at(60_000))];
  r.world.comments = Array.from({ length: 100 }, (_, k) => comment(1000 + k, at(60_000 - k * 100)));
  r.world.events = [event(20, at(60_000))];
  await r.feed.pass(R);
  await r.feed.send();
  assert.equal(r.sent.filter((e) => e.kind === "issue_comment.created").length, 100);
  r.tick(30_000);
  // GitHub now lists issue 2 (opened before 3, already closed), comment 999 (older than every comment on page one, so it lands on page
  // two and page one answers 304), and event 19 (older and lower than event 20, the newest one read).
  r.world.issues.push(issue(2, at(15 * 60_000), "closed"));
  r.world.comments.push(comment(999, at(10 * 60_000)));
  r.world.events.push(event(19, at(10 * 60_000)));
  r.sent.length = 0;
  r.calls.length = 0;
  await r.feed.pass(R);
  await r.feed.send();
  assert.ok(r.calls.includes(`304 /repos/${R}/issues/comments`), r.calls.join("\n"));
  const ids = r.sent.map((e) => e.id);
  assert.deepEqual(ids, [`${R}#2:opened`, "ev:19", "comment:999"]);
  assert.equal(r.sent[0].data.state, "closed", "an issue closed before it was listed says so");
  // The next pass announces nothing again.
  r.tick(30_000);
  r.sent.length = 0;
  await r.feed.pass(R);
  await r.feed.send();
  assert.deepEqual(r.sent, []);
});

test("a state from before the creation scans is no baseline: its cursors go, and what it hasn't announced is", async () => {
  const t0 = Date.parse("2026-11-24T12:00:00Z");
  const r = rig({}, (dir) => writeFileSync(join(dir, "feed.json"), JSON.stringify({ gen: "g", k: {}, outbox: [], own: {}, repos: { [R]: { base: t0 - 3600_000, every: 15_000, due: 0, pages: {}, prs: {}, closed: [], cursors: { issues: "2026-11-24T11:59:00Z", comments: "2026-11-24T11:59:00Z", review_comments: "2026-11-24T11:59:00Z" }, cursorTags: {}, sent: { "issue:505": t0 - 60_000 }, top: "5", heads: {}, okAt: t0 - 30_000 } } })));
  const issue = (n: number) => ({ number: n, id: 500 + n, title: `Issue ${n}`, body: "", state: "open", user: { login: "u" }, author_association: "NONE", created_at: "2026-11-24T11:58:00Z", updated_at: "2026-11-24T11:58:00Z", html_url: `https://github.com/${R}/issues/${n}`, labels: [] });
  r.world.issues = [issue(5), issue(6)];
  await r.feed.pass(R);
  await r.feed.send();
  assert.ok(!r.sent.some((e) => e.kind === "github.resync"));
  assert.deepEqual(r.sent.filter((e) => e.kind === "issues.opened").map((e) => e.id), [`${R}#6:opened`], "issue 5 was sent before; issue 6, listed late, is announced");
  const saved = JSON.parse(readFileSync(join(r.dir, "feed.json"), "utf8")).repos[R];
  assert.deepEqual([saved.cursors, saved.cursorTags, saved.top], [undefined, undefined, undefined]);
});

test("a PR closed, reopened and closed again between two polls: both closes are announced, the opening once", async () => {
  const r = rig();
  await r.feed.pass(R); // baseline: PR 1 open
  await r.feed.watch();
  // The first close is seen (the PR leaves the open list; one close event), so the feed records the number as closed.
  r.sent.length = 0;
  r.tick(30_000);
  r.world.prs = [];
  r.world.closed[1] = { ...pr(1, A), state: "closed", closed_at: "2026-11-24T12:00:30Z" };
  // GitHub stamps the event a second after the PR's own close time: one close, not two.
  r.world.events = [{ id: 1, event: "closed", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:00:31Z" }];
  await r.feed.pass(R);
  await r.feed.send();
  assert.equal(r.sent.filter((e) => e.kind === "pull_request.closed").length, 1, "the first close is announced, once, though the event is a second later");

  // Reopened and closed again on the same head between polls: the open snapshot never sees it open, so only the events loop can
  // tell the second close. It must not be skipped because the number was closed before, and the second close's own time (minutes
  // after the first) is not that first occurrence's tolerance match.
  r.sent.length = 0;
  r.tick(30_000);
  r.world.closed[1] = { ...pr(1, A), state: "closed", closed_at: "2026-11-24T12:05:00Z" };
  r.world.events = [
    { id: 3, event: "closed", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:05:00Z" },
    { id: 2, event: "reopened", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:04:00Z" },
    { id: 1, event: "closed", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:00:31Z" },
  ];
  await r.feed.pass(R);
  await r.feed.send();
  const closes = r.sent.filter((e) => e.kind === "pull_request.closed");
  assert.equal(closes.length, 1, "the second close is announced");
  assert.equal(closes[0].data.closed_at, "2026-11-24T12:05:00Z", "with the second close's own time");
  assert.equal(r.sent.filter((e) => e.kind === "pull_request.opened").length, 0, "the PR was already announced open: no second opening");
});

test("a PR closed and reopened before the poll is still announced closed, once", async () => {
  const r = rig();
  await r.feed.pass(R); // baseline: PR 1 open
  await r.feed.watch();
  r.sent.length = 0;
  r.tick(30_000);
  // Closed at 12:00:40 and reopened at 12:00:50, both before the pass: the open snapshot has it open again.
  r.world.prs = [pr(1, A)];
  r.world.closed[1] = { ...pr(1, A), state: "open", closed_at: "2026-11-24T12:00:40Z" };
  r.world.events = [
    { id: 2, event: "reopened", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:00:50Z" },
    { id: 1, event: "closed", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:00:40Z" },
  ];
  await r.feed.pass(R);
  await r.feed.send();
  const closes = r.sent.filter((e) => e.kind === "pull_request.closed");
  assert.equal(closes.length, 1, "the close is announced even though the PR is open again");
  assert.equal(closes[0].data.closed_at, "2026-11-24T12:00:40Z");
  assert.equal(closes[0].data.merged, false);
});

test("a PR closed before and merged after, read from the open snapshot: the old close is not the merge", async () => {
  const r = rig();
  await r.feed.pass(R); // baseline: PR 1 open
  await r.feed.watch();
  r.sent.length = 0;
  r.tick(30_000);
  // Gone from the open list and merged now, with an older unmerged close still in the events scan: the close event must not take
  // the merge's sha and time.
  r.world.prs = [];
  r.world.closed[1] = { ...pr(1, A), state: "closed", merged_at: "2026-11-24T12:01:00Z", merge_commit_sha: "9".repeat(40), closed_at: "2026-11-24T12:01:00Z" };
  r.world.events = [{ id: 1, event: "closed", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:00:30Z" }];
  await r.feed.pass(R);
  await r.feed.send();
  const closes = r.sent.filter((e) => e.kind === "pull_request.closed");
  const merged = closes.find((e) => e.data.merged);
  const unmerged = closes.find((e) => !e.data.merged);
  assert.ok(merged, "the merge is announced");
  assert.equal(merged!.data.closed_at, "2026-11-24T12:01:00Z");
  if (unmerged) assert.equal(unmerged.data.closed_at, "2026-11-24T12:00:30Z", "the older close keeps its own time and is not a merge");
});

test("a close, reopen and merge between polls: the historical close is not reported as the merge", async () => {
  const r = rig();
  await r.feed.pass(R); // baseline: PR 1 open
  await r.feed.watch();
  r.sent.length = 0;
  r.tick(30_000);
  r.world.prs = [];
  r.world.closed[1] = { ...pr(1, A), state: "closed", merged_at: "2026-11-24T12:01:00Z", merge_commit_sha: "9".repeat(40), closed_at: "2026-11-24T12:01:00Z" };
  r.world.events = [
    { id: 2, event: "closed", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:01:00Z" },
    { id: 1, event: "closed", issue: { number: 1, pull_request: {} }, created_at: "2026-11-24T12:00:30Z" },
  ];
  await r.feed.pass(R);
  await r.feed.send();
  const closes = r.sent.filter((e) => e.kind === "pull_request.closed").map((e) => [e.data.closed_at, e.data.merged]);
  assert.ok(closes.some(([at, m]) => at === "2026-11-24T12:00:30Z" && m === false), "the earlier close is reported unmerged, at its own time");
  assert.ok(closes.some(([at, m]) => at === "2026-11-24T12:01:00Z" && m === true), "the merge is reported as the merge");
  assert.equal(new Set(closes.map(([at]) => at)).size, closes.length, "one identity per occurrence: no duplicate");
});

test("a PR opened and merged between two polls with the issue event a second after closed_at records the merge", async () => {
  const r = rig();
  await r.feed.pass(R); // baseline: no PR yet
  await r.feed.watch();
  r.sent.length = 0;
  r.tick(30_000);
  // Opened and merged unseen; only the issue-events scan sees it close, and GitHub stamps the event a second after the PR's own
  // closed_at. The event is this close (within the skew), so it carries the merge rather than being read as a historical close.
  r.world.prs = [];
  r.world.closed[2] = { ...pr(2, B), state: "closed", merged_at: "2026-11-24T12:03:00Z", merge_commit_sha: "9".repeat(40), closed_at: "2026-11-24T12:03:00Z" };
  r.world.events = [{ id: 9, event: "closed", issue: { number: 2, pull_request: {} }, created_at: "2026-11-24T12:03:01Z" }];
  await r.feed.pass(R);
  await r.feed.send();
  const closes = r.sent.filter((e) => e.kind === "pull_request.closed" && e.data.number === 2);
  assert.equal(closes.length, 1, "one close is announced");
  assert.equal(closes[0].data.merged, true, "with the merge the event and the PR's own close time agree on");
  assert.equal(closes[0].data.merge_sha, "9".repeat(40));
});

test("one repo's read answering 502 throughout keeps its last good snapshot and is named alone; the other repo's pass completes", async () => {
  const O = "acme/other";
  const rows: { scope: string; ok: boolean; text: string }[] = [];
  const r = rig({
    managed: async () => [R, O],
    record: async (scope: string, fn: () => Promise<number>) => { try { await fn(); rows.push({ scope, ok: true, text: "" }); } catch (e) { rows.push({ scope, ok: false, text: (e as Error).message }); } },
  });
  await r.feed.watch();
  // Both repos have a good baseline first.
  await r.feed.pass(R);
  await r.feed.pass(O);
  await r.feed.send();
  const saved = () => JSON.parse(readFileSync(join(r.dir, "feed.json"), "utf8")).repos;
  const goodAt = saved()[O].okAt, goodPrs = saved()[O].prs;
  assert.ok(goodAt, "the repo has a last good read");

  // GitHub's edge now refuses every read for one repo only.
  r.fail.add(O);
  r.tick(30_000);
  await r.feed.step();
  await r.feed.step();
  await r.feed.step();

  assert.ok(saved()[R].okAt > goodAt, "the other repo's pass completed and its snapshot is fresh");
  assert.equal(saved()[O].okAt, goodAt, "the failing repo keeps its last successful read time");
  assert.deepEqual(saved()[O].prs, goodPrs, "its saved snapshot is untouched");

  await r.feed.health();
  const row = (repo: string) => rows.filter((x) => x.scope === `repo:${repo}`).at(-1)!;
  assert.equal(row(O).ok, false, row(O).text);
  assert.match(row(O).text, /502/, row(O).text);
  assert.equal(row(R).ok, true, row(R).text);
  assert.ok(!row(R).text.includes("502"), "the healthy repo's row carries no failure");
});
