import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readConfig } from "../service/src/config.ts";
import { AGAIN_MS, createEngine } from "../service/src/engine.ts";
import { parseCommand } from "../service/src/commands.ts";
import { reasonOf } from "../service/src/adapters.ts";

const sha = (c) => c.repeat(40);
const REPO = "acme/payments";

/** The engine over fakes: a GitHub with PRs and comments, a runner whose runs finish when told, a poster that records. */
function world(settings = {}) {
  let t = Date.parse("2026-11-19T10:00:00Z");
  const prs = new Map();
  const perms = { alice: "write", mallory: "read" };
  const started = [], stops = [], replied = [], posted = [], acks = [], classifieds = [], facts = [], statuses = [];
  const results = new Map();
  const outcomes = new Map();
  const rewritten = new Set(), closed = [], fails = [], notes = [];
  const posts = { pending: false, noComments: false };
  // A post this fake refuses directly (the executor's answer), by the run it is for: { state: "refused", why, need }.
  const refusals = new Map();
  const threads = new Map(), commits = new Map(), patches = new Map(), bases = new Map();
  const snaps = { files: new Map(), down: 0 };
  const readsDown = settings.readsDown ?? [];
  const { db: _db, readsDown: _rd, fleet: _fl, ...rest } = settings;
  // Every push is reviewed here (push_rounds null) unless a test sets the cap. A test's repo given as one set of combos (on_open,
  // on_push, push_rounds: the shape before risk tiers) runs them in every reviewed tier, with the old advisory defaults.
  const tiered = (r) => {
    if (r.by_tier || r.rules || r.preset) return r;
    const { on_open = [CODEX], on_push = [{ engine: "codex-native", model: "openai/gpt-6.2-sol", effort: "low" }], push_rounds = null, ...e } = r;
    const t = { on_open, on_push, push_rounds };
    return { ...e, by_tier: { trivial: t, standard: t, sensitive: t } };
  };
  const cfg = readConfig(JSON.stringify({ ...rest, repos: (rest.repos ?? [{ repo: REPO }]).map(tiered) }));
  if (cfg.errors.length) throw new Error(cfg.errors.join("; "));
  const db = settings.db ?? new DatabaseSync(":memory:");
  // A code-host read the test can hold (`w.holdOpen()`): a review tick stays on it while the feed carries on.
  let openHold;
  // A feed read itself held (`w.holdFeed()`): the next pass must not start while one is in flight.
  let feedHold;
  const deps = {
    db,
    config: () => cfg,
    fleet: settings.fleet?.(cfg),
    now: () => t,
    source: {
      open: async () => { if (openHold) await openHold; return [...prs.values()].filter((p) => p.open); },
      get: async (_r, n) => { const f = readsDown.shift(); if (f) throw Object.assign(new Error(`github-mcp pr: ${f}`), { status: f }); return prs.get(n); },
      // A PR's own change for its risk tier: five lines in a.ts by a member (trivial) unless the test sets its files.
      snapshot: async (_r, n) => { if (snaps.down) return void snaps.down--, { moved: true }; const p = prs.get(n); const f = snaps.files.get(n) ?? [{ path: "a.ts", additions: 5, deletions: 0 }]; return { pr: { association: "MEMBER", ...p }, changed_files: f.length, files: f }; },
      permission: async (_r, login) => { if (perms.down) { perms.down = false; throw new Error("GitHub 502"); } if (perms.refuse) { perms.refuse = false; throw Object.assign(new Error("github-mcp permission: 400"), { status: 400 }); } return perms[login] ?? "none"; },
      // The merge base is sha("m"); a head is "ahead" of an earlier one unless the test force-pushed past it.
      compare: async (_r, base, head) => ({ merge_base: sha("m"), status: rewritten.has(base) ? "diverged" : "ahead", head }),
      // Each head's own change is its own unless the test says two heads make the same one (a bare rebase).
      patchId: async (_r, _base, head) => ({ id: patches.get(head) ?? head }),
      mergeBase: async (_r, _n, head) => { const f = fails.shift(); if (f) throw Object.assign(new Error(`github-mcp merge-base: ${f}`), { status: f }); return { merge_base: bases.get(head) ?? sha("m") }; },
      repos: async () => [],
      threads: async (_r, n) => threads.get(n) ?? [],
      postable: async (repo) => ({ identity: repo.startsWith("acme/") ? "owner" : null, org: repo.split("/")[0] }), // null: GitHub not connected
    },
    runner: {
      start: async (s) => { started.push(s); return { check: `c-${started.length}` }; },
      stop: async (c) => void stops.push(c), result: async (c) => results.get(c) ?? { state: "running" },
    },
    // A post lands at once unless the test makes it wait (`posts.pending`): only a posted finding gates.
    poster: { post: async (p) => (posted.push(p), refusals.get(p.run) ?? { state: posts.pending ? "pending" : "posted", write: `k-${posted.length}`, ...(posts.noComments ? {} : { comments: [41], run: p.run }) }), ack: async (a) => { if (a.state === "classified") return void classifieds.push(a); if (w.ackErr) throw Object.assign(new Error(w.ackErr), w.ackStatus ? { status: w.ackStatus } : {}); if (w.acksDown) { w.acksDown--; throw new Error("kernel 502"); } acks.push(a); return w.ackPending ? { state: "pending" as const, write: w.ackPending } : w.ackId ? { state: "posted" as const, ack: w.ackId } : undefined; }, reply: async (r) => (replied.push(r), { state: "posted", write: `r-${replied.length}` }), outcome: async (id) => outcomes.get(id) ?? (id.startsWith("s-") ? { state: "posted" } : { state: "pending" }), close: async (...a) => { if (perms.closeDown) { perms.closeDown = false; throw new Error("kernel 502"); } closed.push(a); }, status: async (st) => (statuses.push(st), { state: "pending", write: `s-${statuses.length}` }),
      notify: async (n) => { if (perms.notifyDown) throw new Error("kernel 502"); notes.push(n); return n.task && perms.taskClosed ? "closed" : "sent"; },
    },
    agents: async () => [{ name: "Engineer", model: "~deepseek/deepseek-flash-latest" }, { name: "Checker", model: "~openai/gpt-luna-latest" }],
    emit: (f) => facts.push(f),
    // The change feed's log: what a test queues (`w.events`), and a resync of every watched repo on a tick that reads GitHub.
    feed: async (after) => {
      if (w.feedDown) throw new Error("the kernel is unavailable");
      if (feedHold) await feedHold;
      feedReads.push(after);
      if (after === undefined) return { events: [], next: seq, gap: false };
      const events = feedQueue.splice(0).map((e) => ({ seq: ++seq, ...e }));
      return { events, next: seq, gap: false };
    },
  };
  let seq = 0;
  const feedQueue = [], feedReads = [];
  const engine = createEngine(deps);
  const review = (s, o = {}) => ({ version: 1, repo: REPO, pr: s.number, base: s.merge_base, head: s.head, ...s.combo, incremental_from: s.incremental_from, full: s.full,
    coverage: { reviewed: ["a.ts"], excluded: [], incomplete: null }, findings: [{ id: "f1", severity: "important", path: "a.ts", line: 3, title: "t", why: "w", evidence: "e", fix_brief: "b" }],
    withheld: { important: 0, nit: 0, pre_existing: 0 }, cost_usd: 0.3, stale_guidance: [], ...o });
  const finish = (i, o, billed) => results.set(`c-${i + 1}`, { state: "done", review: review(started[i], o), ...(billed !== undefined ? { billed_usd: billed } : {}) });
  const pr = (n, head, o = {}) => prs.set(n, { repo: REPO, number: n, head, base: sha("b"), base_ref: "main", draft: false, fork: false, author: "bob", open: true, url: `https://github.com/${REPO}/pull/${n}`, ...o });
  // A comment reaches code review only through the feed's log.
  let said = 0;
  const say = (n, author, body) => feedQueue.push({ resource: REPO, id: `comment:${++said}`, kind: "issue_comment.created", author, text: body, data: { number: n, pr: true, created_at: new Date(t).toISOString() } });
  const w = { db, engine, stops, posts, snaps, statuses, threads, commits, patches, bases, fails, rewritten, closed, outcomes, refusals, perms, prs, pr, say, started, posted, replied, acks, classifieds, facts, notes, finish, results, readsDown, acksDown: 0, ackErr: "", ackStatus: 0, ackPending: "", ackId: 0, later: (ms) => (t += ms), now: () => t, events: feedQueue,
    feedReads, feedDown: false,
    // Holds every code-host read (source.open) until the returned release is called.
    holdOpen() { let release; const held = new Promise((r) => { release = r; }); openHold = held; return () => { openHold = undefined; release(); }; },
    // Holds the feed read until the returned release is called.
    holdFeed() { let release; const held = new Promise((r) => { release = r; }); feedHold = held; return () => { feedHold = undefined; release(); }; },
    // A tick reads the feed, then every watched repo whole (the feed's resync), as GitHub changes in a test aren't announced; `{ github: false }`: only what the feed holds.
    tick: async (o) => { if (o?.github !== false) for (const r of cfg.repos) feedQueue.push({ resource: r.repo, id: `resync:${seq}`, kind: "github.resync" }); await w.engine.feedTick(); return w.engine.tick(); }, restart: () => { w.engine = createEngine({ ...deps, now: () => t }); } };
  // `w` is returned after createEngine's deps, so the fake's ack can read acksDown from it.
  return w;
}

const CODEX = { engine: "codex", model: "~deepseek/deepseek-flash-latest", effort: "medium" };
const CLAUDE = { engine: "claude-code", model: "anthropic/claude-sonnet-5.5", effort: "high" };
const label = (s) => `${s.combo.engine}/${s.combo.effort}`;

test("a new PR runs each on_open combo, each posted with its combo; pushes between two snapshot reads are one incremental batch whose first run rechecks; cost, tokens and findings are kept", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX, CLAUDE] }] });
  await w.tick(); // first look: nothing open
  w.later(1000);
  w.pr(2, sha("2"));
  await w.tick();
  assert.deepEqual(w.started.map(label), ["codex/medium", "claude-code/high"]);
  assert.deepEqual(w.started.map((s) => s.incremental_from), [null, null]);
  w.finish(0, {}, 0.04);
  w.finish(1, { findings: [{ id: "f2", severity: "nit", path: "b.ts", line: 1, title: "n", why: "", evidence: "", fix_brief: "" }], cost_usd: 9, tokens: { input: 1000, cached: 200, output: 50 } }, 0.31);
  w.later(5000);
  await w.tick();
  assert.deepEqual(w.posted.map((p) => [p.review.engine, p.review.model, p.review.effort]), [["codex", CODEX.model, "medium"], ["claude-code", CLAUDE.model, "high"]]);
  const runs = w.engine.runs({ repo: REPO });
  assert.ok(runs.every((r) => r.pr_state === "open"), "a run says its PR is open (the Reviews page groups and labels by it)");
  assert.deepEqual(w.engine.needs(), [], "nothing is held or waiting on the owner here");
  const cc = runs.find((r) => r.engine === "claude-code");
  assert.deepEqual([cc.cost_usd, cc.tokens_in, cc.tokens_cached, cc.tokens_out, cc.duration_ms], [0.31, 1000, 200, 50, 5000]);
  assert.deepEqual(w.engine.run(cc.id).findings, [{ id: "f2", severity: "nit", path: "b.ts", line: 1, title: "n", outcome: null }]);
  assert.deepEqual(w.facts.filter((f) => f.type === "review.ended").map((f) => f.data.engine).sort(), ["claude-code", "codex"]);

  // The posts land: the baseline moves. Two pushes between two reads of the feed's snapshot: one batch (the on_push default), of the last head.
  w.outcomes.set("k-1", { state: "posted" }); w.outcomes.set("k-2", { state: "posted" });
  w.later(60_000); w.pr(2, sha("3")); w.pr(2, sha("4")); await w.tick();
  assert.equal(w.started.length, 3);
  assert.deepEqual([label(w.started[2]), w.started[2].head, w.started[2].incremental_from], ["codex-native/low", sha("4"), sha("2")]);
  // It rechecks every still-open finding of the PR, whichever combo found it; one found gone is fixed.
  assert.deepEqual(w.started[2].previous.map((f) => f.id).sort(), ["f1", "f2"]);
  w.finish(2, { findings: [], fixed: ["f1"] }); await w.tick();
  assert.deepEqual(w.engine.run(runs.find((r) => r.engine === "codex").id).findings.map((f) => f.outcome), ["fixed"]);
  // The PR is merged: what is still open is open at merge, and its review task is closed.
  w.prs.set(2, { ...w.prs.get(2), open: false, merged: true }); await w.tick();
  assert.deepEqual(w.engine.run(cc.id).findings.map((f) => f.outcome), ["open_at_merge"]);
  assert.deepEqual(w.closed.map((c) => c.slice(0, 2)), [[REPO, 2]]);
});

test("a review task whose close fails is closed on a later tick", async () => {
  const w = world();
  await w.tick(); w.later(1000);
  w.pr(2, sha("2")); await w.tick();
  w.finish(0); w.later(5000); await w.tick();
  w.prs.set(2, { ...w.prs.get(2), open: false, merged: true });
  w.perms.closeDown = true; await w.tick();
  assert.deepEqual(w.closed, []);
  await w.tick();
  assert.deepEqual(w.closed.map((c) => c.slice(0, 2)), [[REPO, 2]]);
  await w.tick();
  assert.equal(w.closed.length, 1);
});

test("the first look at a repo reviews only its newest open PR, then each PR opened after it; an older one is reviewed when asked for", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX] }] });
  w.pr(1, sha("1")); w.pr(2, sha("2"), { draft: true }); w.pr(3, sha("3")); w.pr(5, sha("5"));
  await w.tick(); // first look: #5 is the newest
  assert.deepEqual(w.started.map((s) => s.number), [5]);
  assert.deepEqual(w.classifieds.map((a) => a.number), []); // a reviewed PR gets no comment of its own (its review says the risk)
  // A new PR is reviewed, a push to the backlog is not; the full reconcile leaves the backlog alone.
  w.later(1000); w.pr(6, sha("6")); w.pr(3, sha("3b")); await w.tick(); w.later(3_600_000); await w.tick(); w.later(5_000); await w.tick();
  assert.deepEqual(w.started.map((s) => s.number), [5, 6]);
  // `aiden review` on the backlog's PR reviews it (any head), and it is followed from then on.
  w.later(1000); w.say(3, "alice", "aiden review"); await w.tick();
  assert.deepEqual(w.started.map((s) => s.number), [5, 6, 3]);
  // Merged while its review ran: the finished review posts. Closed unmerged: it doesn't.
  w.prs.set(5, { ...w.prs.get(5), open: false, merged: true });
  w.prs.set(6, { ...w.prs.get(6), open: false, merged: false });
  await w.tick(); w.finish(0); w.finish(1); await w.tick();
  assert.deepEqual(w.posted.map((p) => p.review.pr), [5]);
  assert.deepEqual(w.engine.runs({ repo: REPO }).filter((r) => r.number === 6).map((r) => [r.status, r.why]), [["skipped", "closed"]]);
});

test("backlog is the set of PRs open at the first look, not every lower number: one closed then reopened is an ordinary PR and is reviewed", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX] }] });
  // #3 is closed when the repo is first watched, and #5 is its newest open PR: #3 is not backlog, so reopening it reviews it.
  w.pr(3, sha("3"), { open: false, merged: false }); w.pr(5, sha("5"));
  await w.tick();
  assert.deepEqual(w.started.map((s) => s.number), [5]);
  w.later(1000); w.pr(3, sha("3b")); await w.tick(); w.later(5_000); await w.tick();
  assert.deepEqual(w.started.map((s) => s.number), [5, 3], "a PR that was closed at the first look is reviewed when it reopens");
  // The reasoning holds for a PR whose number is below the newest but opened after: never backlog either.
  w.later(1000); w.pr(4, sha("4")); await w.tick(); w.later(5_000); await w.tick();
  assert.deepEqual(w.started.map((s) => s.number), [5, 3, 4]);
});

test("a force-push past the last reviewed head reviews in full", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX] }] });
  await w.tick();
  w.pr(4, sha("2")); await w.tick();
  w.finish(0); await w.tick();
  w.outcomes.set("k-1", { state: "posted" }); await w.tick();
  w.rewritten.add(sha("2"));
  w.pr(4, sha("3")); await w.tick(); w.later(5_000); await w.tick();
  assert.deepEqual([w.started[1].incremental_from, w.started[1].full], [null, true]);
});

test("commands: a comment whose first word is aiden (an @ or not), from a writer; our own posts and later lines never count; repeats are one batch; stop stops", async () => {
  const w = world();
  await w.tick();
  w.pr(7, sha("7"), { draft: true }); // a draft waits: no automatic review in the way
  await w.tick();
  w.later(1000);
  w.say(7, "mallory", "@aiden review");
  w.say(7, "alice", "> aiden review\nquoted, not asked");
  w.say(7, "alice", "Looks fine.\naiden review found nothing new"); // prose on a later line asks nothing
  w.say(7, "alice", "Summary <!-- aidenhq-review: {} -->\n@aiden review");
  await w.tick();
  assert.equal(w.started.length, 0);
  w.later(1000);
  w.say(7, "alice", "Aiden review full");
  w.say(7, "alice", "@aiden review full");
  await w.tick();
  assert.deepEqual(w.started.map((s) => [label(s), s.full, s.number]), [["codex/medium", true, 7]]);
  assert.equal(w.acks.filter((a) => a.state === "queued").length, 2); // both asks answered, one run
  w.later(1000);
  w.say(7, "alice", "aiden review stop");
  await w.tick();
  w.pr(7, sha("8")); w.later(5_000 + 1); await w.tick(); await w.tick();
  assert.equal(w.started.length, 1, "a stopped PR gets no automatic review");
  assert.deepEqual(parseCommand("aiden review focus: the retry path"), { cmd: "focus", text: "the retry path" });
  assert.equal(parseCommand("aiden review deep"), undefined);
  assert.equal(parseCommand("aiden review is flaky today, ignore it"), undefined); // prose, not a command
  assert.equal(parseCommand("```\naiden review\n```"), undefined);
  assert.equal(parseCommand("    aiden review"), undefined); // an indented code block: an example
  assert.equal(parseCommand("aiden review full full"), undefined);
});

test("running runs show what they spent so far (never a cap); drafts and forks skip with a reason", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX, CLAUDE] }] });
  await w.tick();
  w.pr(1, sha("1"));
  w.pr(4, sha("4"), { draft: true });
  w.pr(5, sha("5"), { fork: true });
  await w.tick();
  assert.deepEqual(w.engine.runs({ repo: REPO }).filter((r) => r.status === "running").map((r) => r.engine).sort(), ["claude-code", "codex"]);
  assert.equal(w.engine.repos().repos[0].day_spent_usd, 0, "no figure read yet: nothing shown");
  w.results.set("c-1", { state: "running", billed_usd: 0.5 });
  w.results.set("c-2", { state: "running", billed_usd: 0.25 });
  await w.tick();
  assert.equal(w.engine.repos().repos[0].day_spent_usd, 0.75);
  assert.deepEqual(w.acks.filter((a) => a.state === "skipped").map((a) => [a.number, a.why.split(":")[0]]).sort(), [[4, "draft"], [5, "fork"]]);
  assert.equal("day_usd" in w.engine.repos(), false);
});

test("a run is charged what the kernel billed (never what the box says), and a result for another head is refused", async () => {
  const w = world();
  await w.tick();
  w.later(1000);
  w.pr(1, sha("1"), { draft: true });
  await w.tick();
  w.later(1000);
  w.prs.set(1, w.prs.get(1));
  const runs = await w.engine.oneoff({ pr_url: `https://github.com/${REPO}/pull/1`, combos: [CODEX, CLAUDE, { ...CODEX, effort: "low" }] });
  assert.equal(runs.length, 3);
  await w.tick();
  w.finish(0, { cost_usd: 0.001 }, 0.7);     // billed $0.70: charged that, whatever the box claims
  w.finish(1, { cost_usd: 0 });              // no billing known: nothing charged (the gateway's ledger has the real spend)
  w.finish(2, { head: sha("9"), repo: "acme/other", cost_usd: 0 }, 99); // a result for another head: refused, charged what was billed
  await w.tick();
  const by = Object.fromEntries(w.engine.runs({ repo: REPO }).filter((r) => r.status !== "skipped").map((r) => [`${r.engine}/${r.effort}`, r]));
  assert.deepEqual([by["codex/medium"].cost_usd, by["claude-code/high"].cost_usd, by["codex/low"].cost_usd], [0.7, 0, 99]);
  assert.equal(by["codex/low"].status, "failed");
  // Today spend is the billed costs (0.7 + 0 + 99).
  assert.equal(w.engine.repos().day_spent_usd, 99.7);
  // code_review_run_detail carries the run's combo, cost, tokens, duration and its findings in full.
  const one = w.engine.run(by["codex/medium"].id)!;
  assert.ok(one.run.model && one.run.cost_usd === 0.7 && "duration_ms" in one.run && "tokens_in" in one.run && Array.isArray(one.review!.findings) && Array.isArray(one.findings));
  assert.equal(w.posted.length, 2);
  for (const p of w.posted) assert.deepEqual(p.target, { repo: REPO, number: 1, head: sha("1"), once: false });
  assert.equal(w.posted.find((p) => p.review.engine === "codex").review.cost_usd, 0.7);
  await assert.rejects(w.engine.oneoff({ pr_url: `https://github.com/${REPO}/pull/1`, combos: [{ ...CLAUDE, effort: "minimal" }] }), /effort for claude-code/);
});

test("a refused post is not silent: the run keeps the reason and the pull request is told, in fixed words, that its head's review was not posted", async () => {
  const w = world();
  w.posts.pending = true;
  await w.tick();
  w.later(1000);
  w.pr(2, sha("2"));
  await w.tick();
  w.finish(0); // the review ran and the post was filed
  w.later(5000);
  await w.tick();
  assert.equal(w.posted.length, 1);
  // The kernel refuses the post: stale (its approval changed under it), rejected by the reviewer, or failed in the executor.
  w.outcomes.set("k-1", { state: "refused", why: "write k-1 stale: what it acts on changed since it was approved" });
  await w.tick();
  const [run] = w.engine.runs({ repo: REPO });
  assert.deepEqual([run.status, run.why], ["failed", "not posted: write k-1 stale: what it acts on changed since it was approved"]);
  // The notice is on the pull request, as the failed phase with the refused-post reason (the PR's task is quiet, not loud).
  const refused = w.acks.filter((a) => a.state === "failed" && a.why?.startsWith("not posted:"));
  assert.equal(refused.length, 1);
  assert.deepEqual([refused[0].number, refused[0].head, refused[0].run], [2, sha("2"), run.id]);
  // Whichever way the kernel refused it, the notice is the run's own failed phase; the poster files that as the fixed
  // refused-post reason (adapters.ts reasonOf). A rejection's words stay on the run row, never on the pull request.
  assert.equal(reasonOf(refused[0].why), "post_refused");
  assert.equal(reasonOf("not posted: write k-1 rejected: the review widens what it posts"), "post_refused");
  // Filed once: a later tick settles nothing new (posted is set, so the pending scan leaves it).
  await w.tick();
  assert.equal(w.acks.filter((a) => a.state === "failed").length, 1);
});

test("a one-off only where a review can post; a refused read passes the comment over, a transient one is asked again", async () => {
  const w = world();
  await w.tick();
  w.prs.set(9, { repo: "othercorp/api", number: 9, head: sha("9"), base: sha("b"), base_ref: "main", draft: true, fork: false, author: "bob", open: true, url: "" });
  await assert.rejects(w.engine.oneoff({ pr_url: "https://github.com/othercorp/api/pull/9" }), /GitHub isn't connected/);
  w.pr(5, sha("5"), { draft: true }); await w.tick(); w.later(1000);
  w.perms.refuse = true;
  w.say(5, "alice", "@aiden review");
  await w.tick();
  assert.equal(w.started.length, 0); // refused (a 400): passed over, not retried
  w.later(1000); await w.tick();
  assert.equal(w.started.length, 0);
  w.later(1000); w.perms.down = true;
  w.say(5, "alice", "@aiden review full");
  await w.tick(); // a 502: asked again next tick
  w.later(1000); await w.tick();
  assert.deepEqual(w.started.map((s) => s.full), [true]);
});

test("a watched PR whose feed snapshot lags does not get its current-head review stopped: the head is confirmed live first", async () => {
  const w = gatedWorld();
  // The PR opens at head 2 and is reviewed; a push to head 3 starts that head's (push) review.
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  w.later(1000); w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  const run3 = w.engine.runs({ repo: REPO }).find((r) => r.head === sha("3"));
  assert.ok(run3 && run3.status === "running", "head 3's review is running");

  // The feed's snapshot row now lags at head 2 (the live PR is still at 3): a live read must confirm before stopping head 3's review.
  w.db.prepare("UPDATE prs SET head = ? WHERE repo = ? AND number = ?").run(sha("2"), REPO, 2);
  w.prs.set(2, { ...w.prs.get(2), head: sha("3") });
  const before = w.stops.length;
  await w.tick({ github: false });
  assert.equal(w.stops.length, before, "the live read says the review's head is current: nothing is stopped");
  // The live head really moves on: then head 3's review is stopped.
  w.prs.set(2, { ...w.prs.get(2), head: sha("4") });
  await w.tick();
  assert.equal(w.stops.length > before, true, "the live read saw head 4 and stopped head 3's review");
});

test("a running one-off review of an unwatched PR is stopped when its live head moves, even though no feed refreshes its row", async () => {
  const w = world();
  await w.tick();
  // A PR in an unwatched repo (never reconciled by the feed): its row is a snapshot from the ask.
  const UNWATCHED = "acme/unwatched";
  const p = { repo: UNWATCHED, number: 9, head: sha("9"), base: sha("b"), base_ref: "main", draft: false, fork: false, author: "bob", open: true, url: "" };
  w.prs.set(9, p);
  await w.engine.oneoff({ pr_url: `https://github.com/${UNWATCHED}/pull/9`, combos: [CODEX] });
  await w.tick();
  assert.equal(w.started.length, 1, "the run started at the asked head");
  assert.equal(w.stops.length, 0, "no newer head yet");
  // Its head moves on GitHub; the row still says the old head (no feed for an unwatched repo).
  w.prs.set(9, { ...p, head: sha("a") });
  await w.tick();
  assert.equal(w.stops.length, 1, "the live read saw the new head and stopped the run");
  // It ends as the superseded skip, charged what it spent, never posted.
  w.results.set(`c-1`, { state: "failed", why: "stopped: its module asked for it to stop", billed_usd: 0.4 });
  await w.tick();
  const run = w.engine.runs({ repo: UNWATCHED })[0];
  assert.deepEqual([run.status, run.why, run.cost_usd], ["skipped", "superseded: a newer head is being reviewed", 0.4]);
});

test("a one-off of a merged PR runs and posts on a task of its own, closed once settled; one closed unmerged is refused", async () => {
  const w = world();
  await w.tick();
  w.pr(7, sha("7"), { open: false, merged: true });
  w.pr(8, sha("8"), { open: false, merged: false });
  await assert.rejects(w.engine.oneoff({ pr_url: `https://github.com/${REPO}/pull/8` }), /closed without merging/);
  const [r] = await w.engine.oneoff({ pr_url: `https://github.com/${REPO}/pull/7`, combos: [CODEX] });
  w.later(1000); await w.tick(); // a poll doesn't take the merged PR for one that just closed
  assert.equal(w.started.length, 1);
  w.finish(0, {}, 0.2);
  await w.tick();
  assert.deepEqual(w.posted.map((p) => p.target), [{ repo: REPO, number: 7, head: sha("7"), once: true }]);
  w.outcomes.set("k-1", { state: "posted", url: "https://github.com/x" });
  await w.tick();
  assert.deepEqual(w.closed.map((c) => [c[1], c[3]]), [[7, r.id]]);
});

test("a run that can't start because GitHub or the kernel can't answer now waits for a later tick; a refusal fails it", async () => {
  const w = world();
  await w.tick();
  w.pr(7, sha("7"), { open: false, merged: true });
  const [a] = await w.engine.oneoff({ pr_url: `https://github.com/${REPO}/pull/7`, combos: [CODEX] });
  w.fails.push(503);
  await w.tick();
  assert.deepEqual([w.engine.run(a.id).run.status, w.started.length], ["queued", 0]);
  w.later(61_000); await w.tick();
  assert.deepEqual([w.engine.run(a.id).run.status, w.started.length], ["running", 1]);
  const [b] = await w.engine.oneoff({ pr_url: `https://github.com/${REPO}/pull/7`, combos: [{ ...CODEX, effort: "low" }] });
  w.fails.push(404);
  await w.tick();
  assert.match(w.engine.run(b.id).run.why, /^couldn't start: github-mcp merge-base: 404/);
});

test("a one-off batch sends its requester one summary once every run settles: posted, refused (with the Grant link), held by the spend limit and failed", async () => {
  const w = world();
  await w.tick();
  w.pr(7, sha("7"), { open: false, merged: true });
  const runs = await w.engine.oneoff({ pr_url: `https://github.com/${REPO}/pull/7`, combos: [CODEX, CLAUDE, { ...CODEX, effort: "low" }, { ...CLAUDE, effort: "low" }] }, { requester: "Reviewer Manager", task: "WOR-42" });
  w.later(1000); w.posts.pending = true; await w.tick();
  assert.equal(w.started.length, 4);

  // Run 0 posts; run 1's post is refused by the executor for the org's restriction, carrying the Grant link; run 2 fails; run 3
  // the install's spend limit holds (it waits for the limit, and the summary still names it).
  const grant = "https://github.com/settings/connections/applications/cid";
  w.finish(0, {}, 0.2);
  w.finish(1, {}, 0.2);
  w.refusals.set(runs[1].id, { state: "refused", why: "needs_owner restricted", need: { cause: "restricted", org: "acme", url: grant } });
  // A result for another head fails its run outright (never retried), so the batch settles.
  w.finish(2, { head: sha("9") }, 0.2);
  w.results.set("c-4", { state: "failed", why: "the gateway refused: spend limit reached for this install" });
  await w.tick();
  assert.equal(w.notes.length, 0, "nothing is sent while the posted run's write is still pending");
  w.outcomes.set("k-1", { state: "posted", url: "https://github.com/acme/payments/pull/7#pullrequestreview-1" });
  w.posts.pending = false;
  await w.tick();

  assert.equal(w.notes.length, 1, "one summary for the batch, not one per run");
  const [note] = w.notes;
  assert.equal(note.task, "WOR-42");
  assert.match(note.dedupe_key, new RegExp(`^code-review:ask:${runs[0].batch}:WOR-42:[0-9a-f]{16}$`), "the key follows the asker and the summary it is for");
  assert.match(note.text, /One-off review settled:\*\* acme\/payments#7 at 7{7}: 4 runs/);
  assert.match(note.text, /1 posted/);
  assert.match(note.text, /1 refused/);
  assert.match(note.text, /1 skipped for the spend limit/);
  assert.match(note.text, /1 failed/);
  assert.match(note.text, /Grant link: https:\/\/github\.com\/settings\/connections\/applications\/cid/);
  assert.match(note.text, /press Grant next to acme/);

  // It is sent once: no second look sends it again.
  w.later(60_000); await w.tick();
  assert.equal(w.notes.length, 1);
});

test("the same ask by two askers is one run set, and each hears the batch's one summary; a body's requester and task are ignored", async () => {
  const w = world();
  await w.tick();
  w.pr(7, sha("7"), { open: false, merged: true });
  const url = `https://github.com/${REPO}/pull/7`;
  // The body's own requester/task are not an identity: only the service's verified second argument is.
  const [a] = await w.engine.oneoff({ pr_url: url, combos: [CODEX], requester: "someone else", task: "WOR-1" } as never);
  const [b] = await w.engine.oneoff({ pr_url: url, combos: [CODEX] }, { requester: "Reviewer Manager", task: "WOR-42" });
  assert.equal(a.batch, b.batch, "the second ask is the run already waiting");
  w.later(1000); await w.tick();
  assert.equal(w.started.length, 1);
  w.finish(0, {}, 0.2);
  w.outcomes.set("k-1", { state: "posted", url: "https://github.com/acme/payments/pull/7#pullrequestreview-1" });
  await w.tick();
  await w.tick();
  assert.deepEqual(w.notes.map((n) => n.task), [undefined, "WOR-42"], "the board's ask (no identity) and the agent's, each one summary");
  assert.match(w.notes[0].text, /1 posted/);
  assert.equal(w.notes[1].text, w.notes[0].text);
  assert.deepEqual(w.db.prepare("SELECT task, sent = pending AS done FROM askers WHERE batch = ? ORDER BY rowid").all(a.batch).map((r) => [r.task, r.done]), [["", 1], ["WOR-42", 1]]);
  w.later(60_000); await w.tick();
  assert.equal(w.notes.length, 2, "each asker hears it once, never twice");
});

test("a one-off with a focus is its own run: it never reuses another ask's queued run and drops that ask's focus", async () => {
  const w = world();
  await w.tick();
  w.pr(7, sha("7"), { open: false, merged: true });
  const url = `https://github.com/${REPO}/pull/7`;
  // Two asks for the same combo before either starts: one with a focus, one without.
  const [a] = await w.engine.oneoff({ pr_url: url, combos: [CODEX] }, { requester: "Reviewer Manager", task: "WOR-42" });
  const [b] = await w.engine.oneoff({ pr_url: url, combos: [CODEX], focus: "the retry path" }, { requester: "Reviewer Manager", task: "WOR-43" });
  assert.notEqual(a.id, b.id, "a different question is a different run");
  w.later(1000); await w.tick();
  assert.deepEqual(w.started.map((s) => s.focus), [null, "the retry path"]);
});

test("a one-off batch whose run the install's spend limit holds is told now, with the limit as its one fix; a board ask names no task", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX] }] });
  await w.tick();
  w.pr(7, sha("7"), { open: false, merged: true });
  // No requester and no task: the owner's board asked. The summary still goes, without a task (one alert to the owner).
  const [r] = await w.engine.oneoff({ pr_url: `https://github.com/${REPO}/pull/7`, combos: [CODEX] });
  w.later(1000); await w.tick();
  assert.equal(w.started.length, 1);
  // The gateway refused it: the install's spend limit. The run waits for the limit; the asker hears it now, not never.
  w.results.set("c-1", { state: "failed", why: "the gateway refused: spend limit reached for this install" });
  await w.tick();
  assert.match(w.engine.run(r.id).run.why, /spend limit/);
  assert.equal(w.notes.length, 1, "a run held by the limit does not hold its batch's summary forever");
  assert.equal(w.notes[0].task, undefined);
  assert.match(w.notes[0].text, /skipped for the spend limit/);
  assert.match(w.notes[0].text, /spend_day_usd or spend_month_usd/);
});

test("the feed acknowledges events on its own pass: a hung code-host read holds the review tick, not the cursor", async () => {
  const w = world();
  await w.tick(); // first look: the watermark, then every watched repo read whole
  assert.equal(w.feedReads.length, 2, "the pass read the log after its watermark");
  w.later(1000);
  // One pass at a time: a second asks nothing while the first is still in flight.
  const resume = w.holdFeed();
  const first = w.engine.feedTick();
  await new Promise((r) => setImmediate(r));
  await w.engine.feedTick();
  assert.equal(w.feedReads.length, 2, "a second pass didn't read while one was in flight");
  resume();
  await first;
  assert.equal(w.feedReads.length, 3);

  // A code-host read that never resolves holds the tick's whole read of every watched repo.
  const release = w.holdOpen();
  const held = w.tick({ github: false }); // the resync queues the bootstrap; the tick stalls on source.open
  await new Promise((r) => setImmediate(r));
  // A change lands while the tick is held: its own pass acknowledges it without waiting for the tick.
  w.say(2, "alice", "@aiden review");
  await w.engine.feedTick();
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM due").get().n, 1, "the command was read and queued, its cursor advanced, while the review tick is still held");
  assert.equal(w.events.length, 0, "the page was read exactly once");
  release();
  await held;
});

test("a first feed pass that fails still lets finished reviews settle and post: only the feed's own work waits", async () => {
  const w = world();
  await w.tick(); w.later(1000); w.pr(2, sha("2")); await w.tick();
  w.finish(0, NONE); // its check is done and waiting to be posted
  w.restart(); // a fresh service: the feed's first pass is still owed
  w.feedDown = true; // and it can't be read
  await w.tick();
  assert.equal(w.posted.length, 1, "the finished review posts while the feed's first pass is failing");
});

test("the review tick never starts the feed's first pass: a held feed read stalls only the feed timer, and finished reviews still settle", async () => {
  const w = world();
  await w.tick(); w.later(1000); w.pr(2, sha("2")); await w.tick();
  w.finish(0, NONE); // its check is done and waiting to be posted
  w.restart(); // a fresh service: the feed's first pass is still owed
  const resume = w.holdFeed();
  const held = w.engine.feedTick(); // the feed's own pass holds on its read
  await new Promise((r) => setImmediate(r));
  await w.engine.tick(); // the review tick doesn't queue behind it
  assert.equal(w.posted.length, 1, "the finished review posts while the feed's first pass is held");
  resume();
  await held;
});

// ---- mandatory combos: coverage, the finding lifecycle and the merge verdict -------------------------------------------------

const MUST = { ...CODEX, mandatory: true };
const MUST_PUSH = { ...CODEX, effort: "low", mandatory: true };
const NONE = { findings: [] };
const gatedWorld = (o = {}) => world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH], ...o }] });
async function opened(w, n, head) { await w.tick(); w.later(1000); w.pr(n, head); await w.tick(); }

test("no review starts until the feed's first pass has looked: a queued run for a head that moved meanwhile is skipped, never started", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.finish(1, NONE); await w.tick();
  // A new head queues a push review whose start can't get GitHub's merge base, so it waits as queued.
  w.fails.push(503); w.pr(2, sha("4")); await w.tick();
  const queued = w.db.prepare("SELECT id, head, status FROM runs WHERE number = 2 ORDER BY created DESC LIMIT 1").get();
  assert.deepEqual([queued.head, queued.status], [sha("4"), "queued"]);
  w.later(61_000); w.restart(); // a fresh service, its first feed pass still owed
  // While the service was down the PR moved on to head 5, which only the feed's first pass can learn.
  w.pr(2, sha("5"));
  const before = w.started.length;
  await w.engine.tick(); // nothing starts from the persisted rows before the look
  assert.deepEqual([w.engine.run(queued.id).run.status, w.started.length], ["queued", before], "the head-4 run didn't start before the look");
  await w.engine.feedTick(); // the look lands and its snapshot moves the row to head 5
  await w.engine.tick();
  assert.deepEqual(w.started.slice(before).map((s) => s.head), [sha("5")], "only the head the PR is really on is reviewed");
});

const codes = (v) => v.reasons.map((r) => r.code);

test("single-commit PR: on_open mandatory combos done, nothing open → pass; a non-mandatory combo still running doesn't hold it", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST, CLAUDE], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["running"]);
  w.finish(0, NONE); // the mandatory codex run; claude-code (advice) still runs
  await w.tick();
  const v = w.engine.verdict(REPO, 2, sha("2"));
  assert.deepEqual([v.verdict, v.reasons, v.requires_review, v.tier.state, v.tier.tier], ["pass", [], true, "classified", "trivial"]);
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("9"))), ["moved"]);
  assert.deepEqual(codes(w.engine.verdict(REPO, 3, sha("3"))), ["not_started"]);
  // Its findings are advice: an important one from claude-code never gates.
  w.finish(1);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
});

test("push before the first review finished → the opening review finishes at its head, the newest head gets the push review, and that covers it", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.pr(2, sha("3"));
  await w.tick();
  assert.deepEqual(w.started.map((s) => [s.head, s.combo.effort]), [[sha("2"), "medium"]], "the opening review runs on");
  w.finish(0, NONE); await w.tick();
  assert.deepEqual(w.started.map((s) => [s.head, s.combo.effort, s.incremental_from]), [[sha("2"), "medium", null], [sha("3"), "low", sha("2")]], "the push review starts as soon as the opening one is posted");
  w.later(1000); w.finish(1, NONE);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass");
  // The next push is on_push, incremental from the covered head.
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual([w.started[2].combo.effort, w.started[2].incremental_from], ["low", sha("3")]);
});

test("an important finding gates until a mandatory recheck confirms it fixed; a force-push rechecks it in full; an unsure recheck and a superseded result change nothing", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0); // f1, important
  await w.tick();
  const v = w.engine.verdict(REPO, 2, sha("2"));
  assert.deepEqual(codes(v), ["findings"]);
  assert.match(v.reasons[0].text, /1 important finding open: t \(a\.ts:3, id f1\)/);
  // A force-push: the review is full, and still gets f1 to recheck (with its evidence).
  w.rewritten.add(sha("2"));
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual([w.started[1].combo.effort, w.started[1].full, w.started[1].previous], ["low", true, [{ id: "f1", severity: "important", path: "a.ts", line: 3, title: "t", gating: true, why: "w", evidence: "e" }]]);
  // Unsure (not in fixed, not found again): still open.
  w.finish(1, NONE); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["findings"]);
  // A result for a head the PR moved on from is discarded.
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.pr(2, sha("5")); await w.tick();
  w.finish(2, { findings: [], fixed: ["f1"] }); await w.tick();
  assert.equal(w.engine.run(w.engine.runs({ repo: REPO })[0].id).gate.open.length, 1, "f1 still open");
  w.later(5_000 + 1); await w.tick();
  w.finish(3, { findings: [], fixed: ["f1"] }); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("5")).verdict, "pass");
  // Reported again later: it opens again.
  w.pr(2, sha("6")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.finish(4); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("6"))), ["findings"]);
});

test("two mandatory combos: each must finish; a failing one retries a minute later each time (flat: #1286 sat queued 30+ minutes on 4x backoff) and, past its retries, fails the head (a mandatory review that can't run blocks until reviewed); the next head is a push", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST, { ...CLAUDE, mandatory: true }], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["running"], "claude-code hasn't finished");
  for (const [i, wait] of [[2, 60_000], [3, 60_000], [4, 60_000]]) {
    w.results.set(`c-${i}`, { state: "failed", why: "github is unreachable", billed_usd: 0 });
    await w.tick({ github: false });
    assert.equal(w.started.length, i, "the retry waits");
    assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["running"]);
    w.later(wait + 1); await w.tick({ github: false });
    assert.equal(w.started.length, i + 1, `retried after ${wait / 60_000} min`);
  }
  // A spend cap the gateway reached waits for it, its attempt not counted.
  w.results.set("c-5", { state: "failed", why: "no finder finished: spend cap reached: the install's daily $50.00 of $50.00", billed_usd: 0 });
  await w.tick({ github: false });
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["spend_limit"], "the verdict says why it waits");
  assert.equal(w.statuses.at(-1).reason, "spend_limit", "the spend limit is a final failure that names it, never a silent wait");
  w.later(60_000 + 1); await w.tick({ github: false });
  assert.equal(w.started.length, 5, "the cap holds it longer than a minute");
  w.later(30 * 60_000); await w.tick({ github: false });
  assert.equal(w.started.length, 6, "tried again once the wait is over, still within its attempts");
  w.results.set("c-6", { state: "failed", why: "github is unreachable", billed_usd: 0 });
  await w.tick({ github: false });
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["failed"], "failed past its retries: blocked until reviewed");
  assert.equal(w.statuses.at(-1).reason, "failed", "GitHub's status fails, saying how to run it again");
  // `aiden review`, as the status says: a mandatory review landing after the failure clears it.
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  for (const i of [6, 7]) w.finish(i, NONE);
  await w.tick({ github: false });
  assert.deepEqual([w.engine.verdict(REPO, 2, sha("2")).verdict, w.statuses.at(-1).reason], ["pass", "pass"]);
  // The opening review finished, so the next head is a push.
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(8).map((s) => [s.head, label(s)]), [[sha("3"), "codex/low"]]);
});
test("a partial mandatory review still lets the head pass, but never makes it a baseline; every later head is a push, never the opening batch again", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, { findings: [], coverage: { reviewed: ["a.ts"], excluded: [], incomplete: "1 of 2 finders didn't finish (timeout)" } });
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
  for (const [i, c] of [[1, "3"], [2, "4"]]) {
    w.pr(2, sha(c)); await w.tick(); w.later(5_000 + 1); await w.tick();
    assert.deepEqual([label(w.started[i]), w.started[i].incremental_from], ["codex/low", null], "a push, reviewed whole: no covered baseline");
    w.finish(i, { findings: [], coverage: { reviewed: ["a.ts"], excluded: [], incomplete: "partial" } }); await w.tick();
  }
});

test("a settled run says whether its review was whole: a withheld finding or a gap is `partial`, a complete review is not", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX, CLAUDE] }] });
  await w.tick();
  w.pr(2, sha("2"));
  await w.tick();
  assert.deepEqual(w.started.map(label), ["codex/medium", "claude-code/high"]);
  // The second withheld an important finding (complete = 0); the first ran whole.
  w.finish(0, { findings: [] });
  w.finish(1, { findings: [], withheld: { important: 1, nit: 0, pre_existing: 0 } });
  await w.tick({ github: false });
  const runs = Object.fromEntries(w.engine.runs({ repo: REPO }).map((r) => [r.engine, r]));
  assert.deepEqual([runs.codex.partial, runs["claude-code"].partial], [undefined, true], "only the incomplete one is partial");
  assert.deepEqual([runs.codex.status, runs["claude-code"].status], ["done", "done"]);
});

test("a settings edit after the opening review and the push rounds: no new opening wave, no push review, and a dropped reviewer never holds the merge", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST, { ...CLAUDE, mandatory: true }], on_push: [MUST_PUSH], push_rounds: 1 }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); w.finish(1, NONE); await w.tick();
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.finish(2, NONE); await w.tick();
  assert.deepEqual(w.started.map((s) => [s.head, label(s)]), [[sha("2"), "codex/medium"], [sha("2"), "claude-code/high"], [sha("3"), "codex/low"]]);
  // The owner drops claude-code from on_open and changes the push reviewer: a restart under the new settings.
  const g = world({ db: w.db, repos: [{ repo: REPO, on_open: [MUST], on_push: [{ ...CLAUDE, mandatory: true }], push_rounds: 1 }] });
  g.pr(2, sha("3"));
  assert.equal(g.engine.verdict(REPO, 2, sha("3")).verdict, "pass", "the reviews it had still stand");
  await g.tick(); g.later(5_000 + 1); await g.tick();
  g.pr(2, sha("4")); await g.tick(); g.later(5_000 + 1); await g.tick();
  assert.deepEqual(g.started, [], "no opening batch again, and the push rounds keep counting: the cap is reached");
  assert.equal(reasonOf(g.acks.find((a) => a.state === "skipped").why), "push_cap");
  assert.equal(g.engine.verdict(REPO, 2, sha("4")).verdict, "pass");
});

test("a mandatory opening reviewer the owner adds mid-PR reviews the whole PR once; the verdict waits on it; later pushes are pushes", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST, CLAUDE], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); w.finish(1, NONE); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
  // claude-code was advice; now it is mandatory, on open and on push. Its advisory opening run doesn't count as its opening review.
  const g = world({ db: w.db, repos: [{ repo: REPO, on_open: [MUST, { ...CLAUDE, mandatory: true }], on_push: [{ ...CLAUDE, mandatory: true }] }] });
  g.pr(2, sha("2"));
  assert.deepEqual(codes(g.engine.verdict(REPO, 2, sha("2"))), ["not_started"], "the new mandatory reviewer hasn't reviewed it");
  await g.tick();
  assert.deepEqual(g.started.map((s) => [label(s), s.incremental_from, s.full]), [["claude-code/high", null, true]], "only the added combo, over the whole PR");
  assert.deepEqual(codes(g.engine.verdict(REPO, 2, sha("2"))), ["running"]);
  g.finish(0, NONE); await g.tick(); g.later(5_000 + 1); await g.tick();
  assert.equal(g.started.length, 1, "once");
  assert.equal(g.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
  g.pr(2, sha("3")); await g.tick(); g.later(5_000 + 1); await g.tick();
  assert.deepEqual(g.started.slice(1).map((s) => [label(s), s.incremental_from]), [["claude-code/high", sha("2")]], "the next push: the tier's push reviewer, incremental");
});

test("a mandatory reviewer dropped while it is still running holds nothing; one added that returns a partial review takes back the head's completed evidence", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST, { ...CLAUDE, mandatory: true }], on_push: [MUST_PUSH], push_rounds: 0 }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["running"], "claude-code still runs");
  const g = world({ db: w.db, repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH], push_rounds: 0 }] });
  g.pr(2, sha("2"));
  assert.equal(g.engine.verdict(REPO, 2, sha("2")).verdict, "pass", "the dropped reviewer doesn't hold the merge");

  const a = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH], push_rounds: 0 }] });
  await opened(a, 3, sha("3"));
  a.finish(0, NONE); await a.tick();
  assert.equal(a.engine.evidence(REPO, 3, sha("3")).kind, "completed");
  const b = world({ db: a.db, repos: [{ repo: REPO, on_open: [MUST, { ...CLAUDE, mandatory: true }], on_push: [MUST_PUSH], push_rounds: 0 }] });
  b.pr(3, sha("3")); await b.tick();
  b.finish(0, { findings: [], coverage: { reviewed: ["a.ts"], excluded: [], incomplete: "1 of 2 finders didn't finish (timeout)" } }); await b.tick();
  assert.equal(b.engine.verdict(REPO, 3, sha("3")).verdict, "pass");
  assert.equal(b.engine.evidence(REPO, 3, sha("3")).kind, "exhausted", "the added reviewer's partial review isn't completed evidence");
});

test("risk tiers: each head runs its tier's reviewers; a pending head waits; a tier change gets the opening reviewers the PR lacks, coming back gets none again; a skip tier needs no review", async () => {
  const w = world({ repos: [{ repo: REPO, preset: "standard" }] });
  const tierOf = (head) => w.engine.verdict(REPO, 2, head).tier;
  await opened(w, 2, sha("2")); // 5 lines in a.ts by a member: trivial, one cheap review
  assert.deepEqual(w.started.map((s) => [label(s), s.incremental_from]), [["codex/medium", null]]);
  assert.deepEqual([tierOf(sha("2")).tier, tierOf(sha("2")).why], ["trivial", "by a member, 5 lines, 1 file"]);
  w.finish(0, NONE); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
  // A push that touches an auth file: pending until its files are read whole (never a guessed tier), then sensitive.
  w.snaps.files.set(2, [{ path: "a.ts", additions: 5, deletions: 0 }, { path: "src/auth.ts", additions: 3, deletions: 0 }]);
  w.snaps.down = 1;
  w.pr(2, sha("3")); await w.tick();
  assert.equal(w.started.length, 1, "nothing runs on a pending head");
  assert.deepEqual([codes(w.engine.verdict(REPO, 2, sha("3"))), tierOf(sha("3")).state], [["not_started"], "pending"]);
  w.later(AGAIN_MS); await w.tick();
  assert.equal(tierOf(sha("3")).tier, "sensitive");
  assert.deepEqual(w.started.slice(1).map((s) => [label(s), s.incremental_from]), [["codex-native/medium", null], ["claude-code/medium", null]], "both sensitive opening reviewers read the whole PR");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["running"]);
  w.finish(1, NONE); w.finish(2, NONE); await w.tick();
  assert.deepEqual([w.engine.verdict(REPO, 2, sha("3")).verdict, w.engine.evidence(REPO, 2, sha("3")).kind], ["pass", "completed"]);
  // Trimmed back to trivial: its opening reviewer already reviewed the PR and trivial has no push review, so nothing runs again.
  w.snaps.files.delete(2);
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.equal(w.started.length, 3);
  assert.deepEqual([w.engine.verdict(REPO, 2, sha("4")).tier.tier, w.engine.verdict(REPO, 2, sha("4")).verdict], ["trivial", "pass"]);

  // A repo whose rules send small PRs to skip: nothing runs, and the verdict passes needing no review.
  const s = world({ repos: [{ repo: REPO, rules: [{ when: { lines_max: 10 }, tier: "skip" }, { tier: "standard" }] }] });
  await opened(s, 5, sha("5"));
  const v = s.engine.verdict(REPO, 5, sha("5"));
  assert.deepEqual([s.started.length, v.verdict, v.requires_review, v.tier.tier, s.engine.evidence(REPO, 5, sha("5")).kind], [0, "pass", false, "skip", "none"]);

  // Every tier with the same mandatory reviewers (Aiden-HQ/AidenHQ): crossing tiers keeps the policy, so a push is only a push.
  const same = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH] }] });
  await opened(same, 6, sha("6"));
  same.finish(0, NONE); await same.tick();
  same.snaps.files.set(6, [{ path: "src/auth.ts", additions: 3, deletions: 0 }]);
  same.pr(6, sha("7")); await same.tick(); same.later(5_000 + 1); await same.tick();
  assert.equal(same.engine.verdict(REPO, 6, sha("7")).tier.tier, "sensitive");
  assert.deepEqual(same.started.slice(1).map((x) => x.incremental_from), [sha("6")], "the push review, incremental: no new opening batch");
  // A push whose files can't be read at first is still a push once its tier is known.
  same.finish(1, NONE); await same.tick();
  same.snaps.down = 1; same.pr(6, sha("8")); await same.tick();
  same.later(AGAIN_MS); await same.tick(); same.later(5_000 + 1); await same.tick();
  assert.deepEqual(same.started.slice(2).map((x) => [x.head, x.incremental_from]), [[sha("8"), sha("7")]]);
});

test("the merge gate is never held by the caller's author association: a head classified NONE is classified when the caller sees OWNER", async () => {
  const w = gatedWorld();
  await w.tick(); w.later(1000);
  w.pr(9, sha("9"), { author: "maxsam4", association: "NONE" }); // the App's read of an owner-authored PR
  await w.tick();
  w.finish(0, NONE); await w.tick();
  const v = w.engine.verdict(REPO, 9, sha("9"), { association: "OWNER" }); // the merge queue's own read
  assert.deepEqual([v.verdict, v.tier.state], ["pass", "classified"]);
  assert.deepEqual(v.reasons, []);
  // A retargeted base is still a reclassification, not a pass.
  assert.deepEqual(codes(w.engine.verdict(REPO, 9, sha("9"), { base: "release", association: "OWNER" })), ["not_started"]);
});

test("a head classified as a collaborator is pending when the caller's live association shows the access was lost", async () => {
  const w = gatedWorld();
  await w.tick(); w.later(1000);
  w.pr(9, sha("9"), { author: "carol", association: "COLLABORATOR" });
  await w.tick();
  w.finish(0, NONE); await w.tick();
  assert.equal(w.engine.verdict(REPO, 9, sha("9")).tier.state, "classified");
  // The author lost collaborator access: the stored member association against the caller's non-member one is a loss, so the tier
  // rules keyed on `author` re-run on the next tick.
  const v = w.engine.verdict(REPO, 9, sha("9"), { association: "NONE" });
  assert.deepEqual([v.verdict, v.tier.state], ["wait", "pending"]);
  assert.deepEqual(codes(v), ["not_started"]);
  // Any move out of member access counts, not only to NONE: CONTRIBUTOR is an outsider too.
  assert.equal(w.engine.verdict(REPO, 9, sha("9"), { association: "CONTRIBUTOR" }).tier.state, "pending");
  // A caller that reads the author as a member still is (a case variant) needs no re-read.
  assert.equal(w.engine.verdict(REPO, 9, sha("9"), { association: "collaborator" }).tier.state, "classified");
  // The loss is real, so the watcher's own read now says the same thing: the deferred re-read classifies the head as an outsider,
  // and the caller's live NONE agrees with it, so the merge gate is released rather than left pending.
  w.pr(9, sha("9"), { author: "carol", association: "NONE" });
  w.later(AGAIN_MS + 1);
  await w.tick({ github: false });
  const after = w.engine.verdict(REPO, 9, sha("9"), { association: "NONE" });
  assert.deepEqual([after.tier.state, after.tier.state === "classified" && after.tier.tier], ["classified", "sensitive"]);
  assert.equal(after.verdict, "pass");
});

test("a bare rebase carries the review and its verdict unrun; a push on the same merge base is incremental, a rebase with changes whole", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick(); // f1 open, gating
  w.later(1000);
  // Rebased onto a newer main: a new merge base, the same change.
  w.patches.set(sha("2"), "same").set(sha("3"), "same");
  w.bases.set(sha("3"), sha("n")).set(sha("4"), sha("n")).set(sha("5"), sha("o"));
  w.pr(2, sha("3"), { base: sha("c") }); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.equal(w.started.length, 1, "no review ran");
  const carried = w.engine.runs({ repo: REPO }).find((r) => r.head === sha("3"));
  assert.deepEqual([carried.status, carried.cost_usd, carried.why?.startsWith("carried: a bare rebase")], ["done", 0, true]);
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["findings"], "its findings carried with it");
  // A push on top (GitHub's base sha moved again, the merge base didn't): incremental from the carried head.
  w.pr(2, sha("4"), { base: sha("d") }); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(1).map((s) => s.incremental_from), [sha("3")]);
  w.finish(1); await w.tick();
  // Rebased with a change of its own: reviewed whole.
  w.pr(2, sha("5")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(2).map((s) => [s.head, s.incremental_from]), [[sha("5"), null]]);
  w.finish(2); await w.tick();
  // An answer since that review waits for a mandatory recheck: a bare rebase after it is reviewed, never carried.
  w.later(1000); w.threads.set(2, [{ finding: "f1", comment: 41, replies: [{ id: 70, author: "bob", body: "by design: refunds credit on purpose" }] }]); await w.tick();
  w.patches.set(sha("5"), "five").set(sha("6"), "five"); w.bases.set(sha("6"), sha("p"));
  w.pr(2, sha("6")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(3).map((s) => [s.head, s.previous.map((f) => f.claim)]), [[sha("6"), ["by design: refunds credit on purpose"]]]);
});

test("a mandatory run is never skipped; the owner dismisses an open finding and the merge may go", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, {}, 1); await w.tick();
  w.pr(3, sha("3")); await w.tick();
  assert.deepEqual(w.started.map((s) => s.number), [2, 3]);
  assert.throws(() => w.engine.dismiss({ repo: REPO, number: 2, id: "f1" }), /say why/);
  assert.deepEqual(w.engine.dismiss({ repo: REPO, number: 2, id: "f1", reason: "intended: the lock is held by the caller", by: "owner" }), { dismissed: "f1" });
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
});

test("an agent's `fixed: …` closes the finding at once, with no GitHub write; the reply is posted for it", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, { findings: [{ id: "f1", severity: "important", path: "a.ts", line: 3, title: "t", why: "w", evidence: "e", fix_brief: "b" }, { id: "n1", severity: "nit", path: "a.ts", line: 4, title: "n", why: "w", evidence: "e", fix_brief: "b" }] }); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["findings"]);
  assert.match(w.engine.verdict(REPO, 2, sha("2")).reasons[0].text, /id f1/);
  assert.throws(() => w.engine.resolve({ repo: REPO, number: 2, id: "f1", word: "fixed", reason: "" }), /reason says/);
  assert.throws(() => w.engine.resolve({ repo: REPO, number: 2, id: "f1", word: "fixed now", reason: "" }), /word is one of/);
  assert.throws(() => w.engine.resolve({ repo: REPO, number: 2, id: "f1", word: "later", reason: "some reason" }), /word is one of/);
  assert.deepEqual(w.engine.resolve({ repo: REPO, number: 2, id: "f1", word: "fixed", reason: "moved the lock into pay.ts (abc1234)", by: "agent:engineer" }), { resolved: "f1" });
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass", "fixed closes it at once, like any answer");
  assert.deepEqual(w.engine.openFindings(REPO, 2), []);
  // The reply is posted for the agent (the important finding only, once its thread is known); a nit gets none.
  w.engine.resolve({ repo: REPO, number: 2, id: "n1", word: "won't fix", reason: "style only, left as is" });
  await w.tick({ github: false });
  assert.deepEqual(w.replied, [], "its thread isn't on the PR yet: nothing posted, the outcome stands");
  w.threads.set(2, [{ finding: "f1", comment: 41, replies: [] }]); w.later(3 * 60_000); await w.tick({ github: false });
  assert.deepEqual(w.replied.map((r) => [r.comment, r.body]), [[41, "fixed: moved the lock into pay.ts (abc1234)"]]);
  await w.tick({ github: false });
  assert.equal(w.replied.length, 1, "posted once");
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started[1].previous.map((x) => [x.id, x.claim]).sort(), [["f1", "fixed: moved the lock into pay.ts (abc1234)"], ["n1", "won't fix: style only, left as is"]], "answers go to the next review as claims, checked only for an unsafe fix or reason");
});

test("a finding open at merge keeps that outcome when a later review of the same finding finishes after the merge", async () => {
  // A repo that doesn't require a review before merging: the PR merges while its push review is still running.
  const w = world();
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick(); // f1 open; the opening review posts
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick(); // a push starts a second, incremental review still running
  assert.equal(w.started.length, 2);
  w.prs.set(2, { ...w.prs.get(2), open: false, merged: true }); await w.tick(); // merged: f1 is open at merge
  const rows = () => w.db.prepare("SELECT outcome FROM findings WHERE repo = ? AND number = 2 AND id = 'f1' ORDER BY rowid").all(REPO).map((r) => r.outcome);
  assert.deepEqual(rows(), ["open_at_merge"], "the merge closed it");
  // The second review finishes after the merge and reports the same finding again: its new row keeps the merge outcome.
  w.finish(1); await w.tick();
  assert.deepEqual(rows(), ["open_at_merge", "open_at_merge"], "the late result inherits open at merge, never a null (Open) row");
});

test("a finding first reported by a review that finishes after the merge is open at merge, never a null (Open) row", async () => {
  // A repo that doesn't require a review before merging: the PR merges while its only review is still running, before any row exists.
  const w = world();
  await opened(w, 2, sha("2"));
  assert.equal(w.started.length, 1);
  w.prs.set(2, { ...w.prs.get(2), open: false, merged: true }); await w.tick(); // merged: no finding yet, so closePr marks nothing
  // The review finishes after the merge and reports f1, which has no earlier row to inherit from.
  w.finish(0); await w.tick();
  assert.deepEqual(w.db.prepare("SELECT outcome FROM findings WHERE repo = ? AND number = 2 AND id = 'f1' ORDER BY rowid").all(REPO).map((r) => r.outcome), ["open_at_merge"], "a newly found late finding takes the PR's merged outcome, not Open");
  // A PR closed unmerged with no review yet: the same late finding is open at close.
  const c = world();
  await opened(c, 2, sha("2"));
  c.prs.set(2, { ...c.prs.get(2), open: false, merged: false }); await c.tick();
  c.finish(0); await c.tick();
  assert.deepEqual(c.db.prepare("SELECT outcome FROM findings WHERE repo = ? AND number = 2 AND id = 'f1'").all(REPO).map((r) => r.outcome), ["open_at_close"], "a closed unmerged PR's newly found late finding is open at close");
});

test("the owner's dismissal of the last open finding refreshes the head's commit status to a pass", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick({ github: false });
  assert.deepEqual([w.statuses.at(-1).reason, w.statuses.at(-1).important], ["findings", 1]);
  w.engine.dismiss({ repo: REPO, number: 2, id: "f1", reason: "intended", by: "owner" });
  await w.tick({ github: false });
  assert.deepEqual([w.statuses.at(-1).head, w.statuses.at(-1).reason, w.statuses.at(-1).important], [sha("2"), "pass", 0]);
});

test("a reply on a lookalike thread carrying a copied finding marker doesn't close the finding; Aiden's own thread still does", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick(); // f1 open, gating; its post opened thread 41, recorded from the outcome
  // A daemon or a person opened thread 99 quoting the same finding marker, and a writer replies "fixed" there: not Aiden's own thread,
  // so it clears nothing. A reply on Aiden's own thread 41, worded the same way, still closes the finding.
  w.threads.set(2, [
    { finding: "f1", comment: 99, replies: [{ id: 70, author: "bob", body: "fixed: the lock is taken first" }] },
    { finding: "f1", comment: 41, replies: [] },
  ]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "wait", "a copied marker on a thread the service never recorded as Aiden's closes nothing");
  assert.equal(w.db.prepare("SELECT count(*) n FROM findings WHERE id = 'f1' AND outcome IS NOT NULL").get().n, 0, "the finding is still open");
  w.threads.set(2, [{ finding: "f1", comment: 41, replies: [{ id: 71, author: "bob", body: "fixed: the lock is taken first" }] }]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass", "a reply on Aiden's own thread still closes the finding");
});

test("a legacy thread the service never recorded is Aiden's own only when the code host verifies Aiden posted it; a lookalike is not", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.posts.noComments = true; // its post recorded no thread id (a legacy post)
  w.finish(0); await w.tick();
  w.threads.set(2, [{ finding: "f1", comment: 41, ours: false, replies: [{ id: 70, author: "bob", body: "fixed: the lock is taken first" }] }]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "wait", "an unverified lookalike thread clears nothing");
  w.threads.set(2, [{ finding: "f1", comment: 41, ours: true, replies: [{ id: 70, author: "bob", body: "fixed: the lock is taken first" }] }]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass", "the code host verified it: a legacy thread still answers");
});

test("a thread an agent posted as the App with a copied marker, carrying another run's id, doesn't close the finding", async () => {
  // Code review's post opened thread 41 for f1 (recorded, and its run marker names the run it posted): its replies answer the finding.
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick();
  const postedRun = w.posted[0].run;
  // An agent job with the repo-scoped GitHub App token opened thread 99 quoting f1's marker, with its own run marker: the code host
  // says `ours` (posted as the App), but the run is not one this service posted and the thread is not recorded, so it is a lookalike.
  w.threads.set(2, [{ finding: "f1", comment: 99, run: "cr-agentjob", ours: true, replies: [{ id: 70, author: "bob", body: "fixed: the lock is taken first" }] }]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "wait", "an App-posted lookalike clears nothing");
  assert.equal(w.db.prepare("SELECT count(*) n FROM findings WHERE id = 'f1' AND outcome IS NOT NULL").get().n, 0, "the finding is still open");
  // A reply on code review's own thread (recorded, and its marker names the run it posted) still closes it.
  w.threads.set(2, [{ finding: "f1", comment: 41, run: postedRun, replies: [{ id: 71, author: "bob", body: "fixed: the lock is taken first" }] }]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass", "a reply on code review's own thread still closes the finding");
});

test("an answer on a gating finding's thread closes it: fixed, disputed, by design or won't fix with a reason, from the PR's author or a writer, on a thread code review posted", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick(); // f1 open, gating
  w.outcomes.set("k-1", { state: "posted", comments: [41] }); await w.tick({ github: false }); // its post settled: thread 41 is ours
  const reply = (id, author, body) => ({ id, author, body });
  w.threads.set(2, [{ finding: "f1", comment: 41, replies: [reply(50, "mallory", "fixed: trust me"), reply(51, "bob", "looking into it"), reply(52, "bob", "disputed"), reply(54, "bob", "fixed:"), reply(55, "bob", "disputed.\n\n🤖 Generated by Aiden with [AidenHQ](https://aidenhq.ai)"), reply(53, "bob", "Won't fix: the caller holds the lock (pay.ts:10)")] }]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass", "bob's answer with a reason closed it; nothing else did");
  const f = w.db.prepare("SELECT outcome, claim FROM findings WHERE id = 'f1'").get();
  assert.deepEqual({ ...f }, { outcome: "dismissed", claim: "won't fix: the caller holds the lock (pay.ts:10)" });
  // The next head's mandatory recheck reads the claim; found again it stays closed, unless the recheck calls the answer unsafe.
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started[1].previous.map((x) => [x.id, x.claim]), [["f1", "won't fix: the caller holds the lock (pay.ts:10)"]]);
  w.finish(1); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass", "reported again, still answered");
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  const rows = () => w.db.prepare("SELECT count(*) n FROM findings WHERE id = 'f1'").get().n, before = rows();
  const why = "the lock is not held by the caller: refund() takes it in pay.ts:10";
  w.finish(2, { findings: [], unsafe: [{ id: "f1", why }] }); await w.tick();
  assert.equal(rows(), before, "reopened through its own rows (their severity and gating), never stored again as this run's");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("4"))), ["findings"], "the recheck found the answer unsafe: open again");
  assert.deepEqual(w.posted.at(-1).review.findings.map((f) => f.id), ["f1"], "its post shows the finding came back");
  assert.match(w.posted.at(-1).review.findings[0].title, /^Reopened, its answer found unsafe: t — the lock is not held by the caller/, "the title names why it came back (a threaded finding is listed by title)");
  assert.match(w.posted.at(-1).review.findings[0].why, /the lock is not held by the caller: refund\(\) takes it in pay\.ts:10/, "the post carries the reason it came back");
});
test("a claim reopens only with a reason naming the defect: a bare id or an entry with no why is silence, and the same reason at the same evidence never reopens twice", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick();
  w.outcomes.set("k-1", { state: "posted", comments: [41] }); await w.tick({ github: false });
  w.threads.set(2, [{ finding: "f1", comment: 41, replies: [{ id: 50, author: "bob", body: "disputed: debian:stable-slim ships the same suite" }] }]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass", "the answer closed it");
  // A recheck that only lists the id (or an entry without a why) never reopens it.
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.finish(1, { findings: [], unsafe: ["f1"] }); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass", "a bare id is silence");
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.finish(2, { findings: [], unsafe: [{ id: "f1", why: "   " }, null] }); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("4")).verdict, "pass", "an entry with no why is silence too");
  // A reason reopens it, and the posted finding's why carries it.
  w.pr(2, sha("5")); await w.tick(); w.later(5_000 + 1); await w.tick();
  const why = "the alias resolves to trixie while the image pins bookworm at src/pins.ts:98";
  w.finish(3, { findings: [], unsafe: [{ id: "f1", why, line: 98 }] }); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("5"))), ["findings"], "the reason reopened it");
  const post = w.posted.at(-1).review.findings.find((f) => f.id === "f1");
  assert.equal(post.line, 98, "the defect's line at this head");
  assert.match(post.why, /the alias resolves to trixie while the image pins bookworm at src\/pins\.ts:98/);
  // The same reason at the same evidence is no new defect: it stays closed.
  w.threads.set(2, [{ finding: "f1", comment: 41, replies: [{ id: 50, author: "bob", body: "disputed: debian:stable-slim ships the same suite" }, { id: 51, author: "bob", body: "disputed: the image really pins bookworm" }] }]);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("5")).verdict, "pass", "answered again");
  w.pr(2, sha("6")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.finish(4, { findings: [], unsafe: [{ id: "f1", why, line: 98 }] }); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("6")).verdict, "pass", "the same reason at the same line never reopens it twice");
});

test("a PR open before its repo was gated gets its mandatory review; a fork's author can't answer a finding closed", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX], on_push: [CODEX] }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  // The owner marks the combos mandatory (the service restarts with the new setting, on the same data).
  const g = world({ db: w.db, repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH] }] });
  g.pr(2, sha("2")); await g.tick();
  assert.deepEqual(g.started.map((s) => [s.head, s.combo.effort]), [[sha("2"), "medium"]], "an open review: nothing was covered yet");

  const f = gatedWorld();
  await f.tick(); f.later(1000); f.pr(3, sha("3"), { fork: true, author: "outsider" }); await f.tick();
  f.finish(0); await f.tick();
  f.outcomes.set("k-1", { state: "posted", comments: [41] }); await f.tick({ github: false });
  f.threads.set(3, [{ finding: "f1", comment: 41, replies: [{ id: 60, author: "outsider", body: "disputed: not a bug" }] }]);
  await f.tick();
  assert.deepEqual(codes(f.engine.verdict(REPO, 3, sha("3"))), ["findings"]);
});

test("one final status per commit, written only when its verdict changes: nothing while the review runs, failure with findings open, success once clean, a green taken back while the commit is reviewed again, PRs at one commit sharing it", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  assert.equal(w.statuses.length, 0, "a running review writes no status");
  const last = () => { const s = w.statuses.at(-1); return [s.head, s.reason, s.important]; };
  w.finish(0); await w.tick({ github: false });
  assert.deepEqual(last(), [sha("2"), "findings", 1]);
  const n = w.statuses.length;
  w.outcomes.set(`s-${n}`, { state: "pending" });
  await w.tick({ github: false });
  w.outcomes.delete(`s-${n}`);
  await w.tick({ github: false });
  assert.equal(w.statuses.length, n, "nothing changed, nothing written: the pending write settled by its own id");
  w.later(1000); w.say(2, "alice", "aiden review full"); await w.tick();
  assert.equal(w.statuses.length, n, "a red stays while the commit is reviewed again: no pending write");
  w.finish(1); await w.tick({ github: false });
  assert.equal(w.statuses.length, n, "the same verdict again writes nothing");
  w.pr(2, sha("3")); await w.tick(); await w.tick();
  assert.deepEqual(last(), [sha("3"), "findings", 1], "the PR's open finding fails its new head at once, its review still running");
  w.finish(2, { findings: [], fixed: ["f1"] }); await w.tick({ github: false });
  assert.deepEqual(last(), [sha("3"), "pass", 0]);
  // A green commit reviewed again is taken back (pending) until the new verdict, then green again.
  w.later(1000); w.say(2, "alice", "aiden review full"); await w.tick();
  assert.deepEqual(last(), [sha("3"), "rechecking", 0]);
  w.finish(3, NONE); await w.tick({ github: false });
  assert.deepEqual([w.statuses.length, last()], [n + 4, [sha("3"), "pass", 0]]);
  // A second PR at the same commit shares its one status: its review holds the green back, its finding turns it red for both.
  w.later(1000); w.pr(5, sha("3")); await w.tick(); await w.tick();
  assert.deepEqual(last(), [sha("3"), "rechecking", 0]);
  w.finish(4); w.outcomes.set("k-5", { state: "posted" }); await w.tick({ github: false });
  assert.deepEqual([w.statuses.length, last()], [n + 6, [sha("3"), "findings", 1]]);
  // An ungated repo gets no status.
  const plain = world();
  await opened(plain, 4, sha("4"));
  assert.equal(plain.statuses.length, 0);
});

test("a status write in flight survives a restart: its intent and write id are stored, settled once, never filed twice", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.outcomes.set("s-1", { state: "pending" });
  w.finish(0, NONE); await w.tick({ github: false });
  assert.deepEqual(w.statuses.map((s) => s.reason), ["pass"]);
  w.restart();
  await w.tick(); await w.tick();
  assert.equal(w.statuses.length, 1, "the write in flight is read back by its id, not filed again");
  w.outcomes.delete("s-1"); await w.tick(); w.later(60_000); await w.tick();
  assert.equal(w.statuses.length, 1, "settled: GitHub has it");
  // A refused write is filed again later; its outcome acknowledges only itself.
  w.later(1000); w.say(2, "alice", "aiden review full"); await w.tick();
  w.outcomes.set("s-2", { state: "refused", why: "GitHub 502" }); await w.tick();
  assert.deepEqual(w.statuses.map((s) => s.reason), ["pass", "rechecking"]);
  w.later(5 * 60_000 + 1); await w.tick();
  assert.deepEqual(w.statuses.map((s) => s.reason), ["pass", "rechecking", "rechecking"]);
});

test("a finding gates only once posted: the merge waits on the post, a refused one (a rate limit, a restart) is filed again with backoff and the head waits meanwhile, a rejected one fails the head as not posted", async () => {
  const w = gatedWorld();
  w.posts.pending = true;
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick();
  assert.deepEqual(w.engine.verdict(REPO, 2, sha("2")).reasons.map((r) => r.text), [`the mandatory review of ${sha("2").slice(0, 7)} is being posted to GitHub`]);
  w.outcomes.set("k-1", { state: "refused", why: "write k-1 failed: GitHub 403 rate limit", retry: true });
  await w.tick({ github: false });
  assert.equal(w.engine.runs({ repo: REPO })[0].posted, "retry");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["running"], "filed again: the head waits for its findings to reach GitHub");
  assert.equal(w.statuses.length, 0, "no green while the review's findings aren't posted");
  w.later(2 * 60_000 + 1); await w.tick({ github: false });
  assert.equal(w.posted.length, 2, "filed again");
  w.outcomes.set("k-2", { state: "refused", why: "write k-2 failed", retry: true });
  await w.tick({ github: false });
  w.later(2 * 60_000 + 1); await w.tick({ github: false });
  assert.equal(w.posted.length, 2, "backing off: 4 minutes the second time");
  w.later(2 * 60_000); await w.tick({ github: false });
  assert.equal(w.posted.length, 3, "and again, until it lands");
  w.outcomes.set("k-3", { state: "posted", comments: [41] }); await w.tick({ github: false });
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["findings"], "posted: it gates");
  assert.deepEqual([w.statuses.at(-1).head, w.statuses.at(-1).reason], [sha("2"), "findings"]);
  const r = gatedWorld();
  r.posts.pending = true;
  await opened(r, 3, sha("3"));
  r.finish(0); await r.tick();
  r.outcomes.set("k-1", { state: "refused", why: "write k-1 rejected" });
  r.later(5 * 60_000); await r.tick({ github: false }); await r.tick({ github: false });
  assert.deepEqual([r.engine.runs({ repo: REPO })[0].status, r.posted.length], ["failed", 1]);
  assert.deepEqual(codes(r.engine.verdict(REPO, 3, sha("3"))), ["not_posted"], "a review that wasn't posted blocks until reviewed again, never its unseen findings");
  assert.equal(r.statuses.at(-1).reason, "not_posted");
});

test("on a gated repo, `aiden review stop` (anyone posting as the owner can write it) stops the advice only: mandatory combos still review each push", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST, CLAUDE], on_push: [MUST_PUSH, CLAUDE] }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); w.finish(1, NONE); await w.tick();
  w.later(1000); w.say(2, "alice", "aiden review stop"); await w.tick();
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(2).map((s) => [s.head, label(s)]), [[sha("3"), "codex/low"]], "the mandatory run reviews the push; the advice doesn't");
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(3).map((s) => [s.head, label(s)]), [[sha("4"), "codex/low"]]);
});

test("a mandatory review the install's spend limit refused stays queued, never counting its attempts, holds the merge saying why, and resumes when the wait is over", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  const refuse = (i) => w.results.set(`c-${i}`, { state: "failed", why: "the review produced no result: the install's spend limit was reached", billed_usd: 0 });
  for (const i of [1, 2, 3]) { refuse(i); await w.tick({ github: false }); w.later(30 * 60_000 + 1); await w.tick({ github: false }); }
  refuse(4); await w.tick({ github: false });
  assert.equal(w.engine.runs({ repo: REPO }).find((r) => r.number === 2).status, "queued");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["spend_limit"]);
  w.later(30 * 60_000 + 1); await w.tick({ github: false });
  w.finish(4, NONE); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
});

test("an `aiden review` at a head never drops the push reviewers still running there; an opening review that completed makes the next head a push, even when its post was refused", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  w.outcomes.set("k-1", { state: "refused", why: "write k-1 rejected" }); await w.tick({ github: false });
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(1).map(label), ["codex/low"], "a push, not the opening batch again");
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  w.finish(2, NONE); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["running"], "the push reviewer still runs");
  w.finish(1, NONE); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass");
});

test("a combo mandatory at both moments is two reviewers at a head: an `aiden review` done never stands in for the push review still running", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST] }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  w.finish(2, NONE); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["running"]);
  w.finish(1, NONE); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass");
});

test("a gated repo with no mandatory on_push: a push needs no review of its own, so the PR merges once nothing is open", async () => {
  assert.deepEqual(readConfig(JSON.stringify({ repos: [{ repo: REPO, by_tier: { standard: { on_open: [MUST], on_push: [] } } }] })).errors, []);
  assert.match(readConfig(JSON.stringify({ repos: [{ repo: REPO, by_tier: { standard: { on_open: [CODEX], on_push: [MUST_PUSH] } } }] })).errors[0], /needs a mandatory on_open one/);
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [] }] });
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick(); // f1 open, gating
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.equal(w.started.length, 1, "no review of the push");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["findings"], "the opening review stands; its open finding still holds the merge");
  w.engine.resolve({ repo: REPO, number: 2, id: "f1", word: "fixed", reason: "moved the lock into pay.ts (abc1234)", by: "agent:engineer" });
  await w.tick();
  assert.equal(w.started.length, 1, "no recheck of the claim");
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass");
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.equal(w.started.length, 1, "a later push runs nothing");
  assert.equal(w.engine.verdict(REPO, 2, sha("4")).verdict, "pass");
  assert.deepEqual([w.statuses.at(-1).head, w.statuses.at(-1).reason], [sha("4"), "pass"]);
});

test("a running push review whose PR moved to a newer head is stopped, and ends as the superseded skip charged what it spent", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.equal(w.started[1].head, sha("3"));
  w.pr(2, sha("4")); await w.tick();
  assert.ok(w.stops.includes("c-2"), "the push review of the old head is told to stop");
  w.results.set("c-2", { state: "failed", why: "stopped: its module asked for it to stop", billed_usd: 0.7 }); await w.tick();
  const old = w.db.prepare("SELECT status, why, cost_usd, attempts FROM runs WHERE head = ?").get(sha("3"));
  assert.deepEqual({ ...old }, { status: "skipped", why: "superseded: a newer head is being reviewed", cost_usd: 0.7, attempts: 1 });
});

test("an opening review a push overtakes runs to its end, posts at its own head, and the newest head then gets one push review that rechecks its findings", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  // Two pushes while the opening review runs: nothing is stopped and no second opening review starts.
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual([w.stops, w.started.length], [[], 1]);
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("4"))), ["running"], "the newest head waits on the opening review");
  // It finishes with f1; its post is filed at its own head and is still pending: the push review waits for it.
  w.posts.pending = true;
  w.finish(0); await w.tick();
  assert.deepEqual([w.posted.length, w.posted[0].target.head, w.started.length], [1, sha("2"), 1]);
  w.outcomes.set("k-1", { state: "posted" }); await w.tick();
  assert.deepEqual(w.started.slice(1).map((s) => [s.head, label(s), s.incremental_from]), [[sha("4"), "codex/low", sha("2")]], "one push review, of the newest head, from the reviewed head");
  assert.deepEqual(w.started[1].previous.map((f) => [f.id, !!f.gating]), [["f1", true]], "the opening review's finding gates and is rechecked");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("4"))), ["running", "findings"]);
  w.posts.pending = false;
  w.finish(1, { findings: [], fixed: ["f1"] }); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("4")).verdict, "pass");
  assert.equal(w.posted.length, 2, "each review posted once");
});

test("a mandatory opening reviewer that failed before posting is not opened again by the next push: only a refused post reopens it", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST, { ...CLAUDE, mandatory: true }], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick(); // codex posts
  // claude-code's review never reaches GitHub: every attempt fails, so its post is still NULL.
  for (let i = 0; i < 8; i++) {
    const row = w.db.prepare("SELECT status FROM runs WHERE engine = 'claude-code'").get();
    if (row.status === "failed") break;
    w.results.set(`c-${w.started.length}`, { state: "failed", why: "github is unreachable", billed_usd: 0 });
    await w.tick({ github: false });
    w.later(60_000 + 1);
  }
  const failed = w.db.prepare("SELECT status, posted FROM runs WHERE engine = 'claude-code'").get();
  assert.deepEqual({ ...failed }, { status: "failed", posted: null });
  // The next head is a push, never another whole opening review by the failed reviewer.
  const before = w.started.length;
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(before).map((s) => [s.head, label(s)]), [[sha("3"), "codex/low"]], "the push review runs, never claude-code's opening review again");
});

test("the merge waits while an earlier opening review is still posting even when a manual review of the newest head has finished", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.pr(2, sha("3")); await w.tick();
  // The opening review finishes with f1 on the earlier head; its post is pending, so the push review waits.
  w.posts.pending = true;
  w.finish(0); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "wait");
  // A maintainer asks for a review of the newest head meanwhile: it finishes and posts, but f1 is not on GitHub yet.
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  assert.deepEqual([w.started[1].head, label(w.started[1])], [sha("3"), "codex/medium"]);
  w.posts.pending = false;
  w.finish(1, { findings: [], fixed: ["f1"] }); await w.tick();
  assert.equal(w.db.prepare("SELECT outcome FROM findings WHERE repo = ? AND number = ? AND id = 'f1'").get(REPO, 2).outcome, null, "a manual review can't mark the unposted finding fixed");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["running"], "the earlier head's post still holds the merge");
  w.outcomes.set("k-1", { state: "posted" }); await w.tick();
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["running", "findings"], "posted: f1 gates, and the head's push review runs");
  assert.deepEqual(w.started.slice(2).map((s) => [s.head, label(s), s.incremental_from]), [[sha("3"), "codex/low", sha("2")]]);
});

test("a finding the replacement opening review posted can be fixed even though an earlier head's post was refused", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  w.pr(2, sha("3")); await w.tick();
  const first = w.db.prepare("SELECT id FROM runs WHERE head = ?").get(sha("2")).id;
  w.refusals.set(first, { state: "refused", why: "not allowed" });
  w.finish(0); await w.tick(); await w.tick(); // refused for good: head 3 gets the opening review whole
  assert.deepEqual(w.started.slice(1).map((s) => [s.head, s.full]), [[sha("3"), true]]);
  w.finish(1); await w.tick(); // posts f1 at head 3
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["findings"]);
  // A push fixes it: the push review's recheck closes the finding the refused earlier post also carries.
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(2).map((s) => [s.head, label(s)]), [[sha("4"), "codex/low"]]);
  w.finish(2, { findings: [], fixed: ["f1"] }); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("4")).verdict, "pass");
});

test("a manual incremental review never stands as the whole opening review a refused opening post falls back to", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.posts.pending = true;
  w.pr(2, sha("3")); await w.tick();
  w.finish(0); await w.tick(); // f1 found at head 2, its post pending
  // A maintainer asks for a review of 3 while that post is pending: it runs incrementally from 2 and posts.
  w.posts.pending = false;
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  assert.deepEqual([w.started[1].head, w.started[1].incremental_from], [sha("3"), sha("2")]);
  w.finish(1, NONE); await w.tick();
  // Head 2's post is refused for good: the manual review can't count as 3's opening review; 3 gets one whole.
  w.outcomes.set("k-1", { state: "refused", why: "not allowed" });
  await w.tick(); await w.tick();
  assert.deepEqual(w.started.slice(2).map((s) => [s.head, label(s), s.full]), [[sha("3"), "codex/medium", true]], "a whole opening review, not the incremental ask");
});

test("an `aiden review` at a head the watcher hasn't seen yet doesn't swallow the push review once the opening review posts", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.pr(2, sha("3")); // pushed, but the watcher's snapshot hasn't seen it yet
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  assert.deepEqual(w.started.slice(1).map((s) => [s.head, label(s)]), [[sha("3"), "codex/medium"]], "the ask runs at the live head");
  // The opening review finishes with f1 on the earlier head and posts it: the push review still runs and rechecks it.
  w.finish(0); await w.tick(); await w.tick();
  assert.deepEqual(w.started.slice(2).map((s) => [s.head, label(s), s.incremental_from]), [[sha("3"), "codex/low", sha("2")]]);
  assert.deepEqual(w.started[2].previous.map((f) => f.id), ["f1"]);
});

test("a held head still names its own waits: the held reason never replaces a spend limit or a failing review", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.pr(2, sha("3")); await w.tick(); // head 2's opening review runs on; head 3 is held
  // A maintainer asks for a review of head 3; its run is held by the install's spend limit.
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  assert.deepEqual([w.started[1].head, label(w.started[1])], [sha("3"), "codex/medium"]);
  w.results.set("c-2", { state: "failed", why: "the review produced no result: the install's spend limit was reached", billed_usd: 0 });
  await w.tick({ github: false });
  const v = w.engine.verdict(REPO, 2, sha("3"));
  assert.deepEqual(codes(v), ["running", "spend_limit"], "the held reason and the head's own limit are both named");
  assert.match(v.reasons[1].text, /spend limit/);
});

test("a finding from a refused post is still reported by the replacement review, never listed as already reported", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  w.pr(2, sha("3")); await w.tick();
  const first = w.db.prepare("SELECT id FROM runs WHERE head = ?").get(sha("2")).id;
  w.refusals.set(first, { state: "refused", why: "not allowed" });
  w.finish(0); await w.tick(); await w.tick(); // refused for good: head 3 gets the opening review whole
  assert.deepEqual(w.started.slice(1).map((s) => [s.head, s.full]), [[sha("3"), true]]);
  assert.deepEqual(w.started[1].previous, [], "the refused post's finding is not presented as already reported");
});

test("a finding an advisory run posted is kept in the replacement review's list, never re-reported as a ghost", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CODEX, { ...CLAUDE, mandatory: true }], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  // The advisory codex run posts f1; the mandatory claude-code run finds f1 too but its post is refused for good.
  w.finish(0); await w.tick();
  const claude = w.engine.runs({ repo: REPO }).find((r) => r.engine === "claude-code").id;
  w.refusals.set(claude, { state: "refused", why: "not allowed" });
  w.finish(1); await w.tick(); await w.tick();
  // Head 3 gets the opening review whole; f1 was shown on GitHub by the advisory post, so it is rechecked, not re-reported.
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(2).map((s) => [s.head, s.full]), [[sha("3"), true]]);
  assert.deepEqual(w.started[2].previous.map((f) => f.id), ["f1"], "the posted finding stays in the list");
});

test("a backlog PR's `aiden review` that runs over the whole PR counts as its opening review: no second whole review", async () => {
  const w = gatedWorld();
  w.pr(3, sha("3")); w.pr(5, sha("5"));
  await w.tick(); // #5 is the newest open PR; #3 is backlog
  assert.deepEqual(w.started.map((s) => s.number), [5]);
  w.later(1000); w.say(3, "alice", "aiden review"); await w.tick();
  assert.deepEqual([w.started[1].number, w.started[1].full, w.started[1].incremental_from], [3, true, null], "the ask reviews the whole PR");
  w.finish(1, NONE); await w.tick();
  assert.equal(w.started.length, 2, "no second whole review by the same reviewer");
  assert.equal(w.engine.verdict(REPO, 3, sha("3")).verdict, "pass");
});

test("a pending duplicate never vetoes the fix of a finding that is posted", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST, { ...CLAUDE, mandatory: true }], on_push: [MUST_PUSH] }] });
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick(); // codex posts f1
  w.posts.pending = true; w.finish(1); await w.tick(); // claude-code finds f1 too and is still posting
  w.posts.pending = false;
  w.pr(2, sha("3")); await w.tick();
  // The pending duplicate holds the automatic push review; a maintainer's ask reviews head 3 now and rechecks f1.
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  assert.deepEqual([w.started[2].head, label(w.started[2])], [sha("3"), "codex/medium"]);
  w.finish(2, { findings: [], fixed: ["f1"] }); await w.tick();
  assert.equal(w.db.prepare("SELECT outcome FROM findings WHERE repo = ? AND number = ? AND id = 'f1'").get(REPO, 2).outcome, "fixed", "the posted finding closes");
});

test("an opening review that finished before the head's tier changed still holds the merge until its post settles", async () => {
  const w = world({ repos: [{ repo: REPO, preset: "standard" }] });
  await opened(w, 2, sha("2")); // trivial: one cheap opening review
  assert.deepEqual(w.engine.verdict(REPO, 2, sha("2")).tier.tier, "trivial");
  // Push to a sensitive change while the trivial review runs; it keeps running (it is a mandatory opening review) and finishes.
  w.posts.pending = true;
  w.snaps.files.set(2, [{ path: "src/auth.ts", additions: 3, deletions: 0 }]);
  w.pr(2, sha("3")); await w.tick(); w.later(AGAIN_MS); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).tier.tier, "sensitive");
  w.finish(0); await w.tick(); // its post is filed and pending
  // The sensitive opening reviewers finish while that post is in flight: the merge still waits for it.
  for (let i = 1; i < w.started.length; i++) w.finish(i, NONE);
  await w.tick();
  assert.ok(codes(w.engine.verdict(REPO, 2, sha("3"))).includes("running"), "the filed post holds the merge");
  w.outcomes.set("k-1", { state: "posted" }); await w.tick();
  assert.ok(w.started.length >= 2, "a review of the new head exists");
});

test("a tier change that adds an opening reviewer doesn't swallow the new head's push review", async () => {
  const w = world({ repos: [{ repo: REPO, preset: "thorough" }] });
  await opened(w, 2, sha("2")); // trivial: one cheap opening review
  w.finish(0, NONE); await w.tick(); // it posts
  // A push: trivial has a mandatory push review (thorough), so head 3 gets it, incremental.
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  const push3 = w.db.prepare("SELECT id, moment FROM runs WHERE repo = ? AND number = 2 AND head = ? AND moment = 'push'").all(REPO, sha("3"));
  assert.equal(push3.length, 1, "the push review of head 3 is queued");
  // While it runs the change grows to standard, which adds an opening reviewer for this same head.
  w.snaps.files.set(2, [{ path: "a.ts", additions: 20, deletions: 0 }]);
  await w.tick({ github: false }); w.later(AGAIN_MS); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).tier.tier, "standard");
  const opened3 = w.db.prepare("SELECT id FROM runs WHERE repo = ? AND number = 2 AND head = ? AND moment = 'open'").all(REPO, sha("3"));
  assert.equal(opened3.length, 1, "the added opening reviewer is queued at head 3");
  // Finish the added opening reviewer and the running push review: the head is covered, with its push review of record.
  for (let i = w.started.length - 1; i >= 0; i--) w.finish(i, NONE);
  await w.tick();
  assert.equal(w.started.length, 3, "no second push review: the head's own push review was not swallowed");
  assert.deepEqual(w.db.prepare("SELECT moment FROM runs WHERE repo = ? AND number = 2 AND head = ? ORDER BY created").all(REPO, sha("3")).map((r) => r.moment).sort(), ["open", "push"]);
});

test("an added opening reviewer queued when a held head's post settles doesn't swallow that head's push review", async () => {
  const w = world({ repos: [{ repo: REPO, preset: "thorough" }] });
  await opened(w, 2, sha("2")); // trivial: one cheap opening review, running
  // The push grows to standard: its tier adds codex-native, but the head is held by the trivial opening review.
  w.snaps.files.set(2, [{ path: "a.ts", additions: 20, deletions: 0 }]);
  w.pr(2, sha("3")); await w.tick(); w.later(AGAIN_MS); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).tier.tier, "standard");
  assert.deepEqual(w.db.prepare("SELECT moment FROM runs WHERE repo = ? AND number = 2 AND head = ?").all(REPO, sha("3")), [], "held: nothing queued at head 3 yet");
  // The trivial opening review posts: the added standard reviewer is queued at head 3, and the head still owes a push review.
  w.finish(0, NONE); await w.tick(); await w.tick();
  const at3 = () => w.db.prepare("SELECT moment FROM runs WHERE repo = ? AND number = 2 AND head = ?").all(REPO, sha("3")).map((r) => r.moment);
  assert.deepEqual(at3(), ["open"], "the added opening reviewer runs first");
  w.finish(w.started.length - 1, NONE); await w.tick();
  assert.deepEqual(at3().sort(), ["open", "push"], "the head's push review runs after the added opening reviewer");
});

test("no mandatory on_push: a mandatory opening run a push superseded is run again at the newest head; `always` adds no gate", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [CLAUDE, MUST], on_push: [] }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick(); // the advice finished first
  w.pr(2, sha("3")); await w.tick();
  w.finish(1, NONE); await w.tick(); await w.tick(); // the mandatory run ends on the old head: superseded
  assert.deepEqual(w.started.slice(2).filter((s) => s.mandatory).map((s) => [s.head, label(s)]), [[sha("3"), "codex/medium"]]);
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["running"]);
  for (let i = 2; i < w.started.length; i++) w.finish(i, NONE);
  await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass");
  w.later(1000); w.say(2, "alice", "aiden review always"); await w.tick();
  const n = w.started.length;
  w.pr(2, sha("4")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.ok(w.started.length > n && w.started.slice(n).every((s) => !s.mandatory), "the push is reviewed, as advice");
  assert.equal(w.engine.verdict(REPO, 2, sha("4")).verdict, "pass");
});

test("push_rounds 1: a push superseded mid-review isn't a round; after the one push review, later heads get none, its findings gate until answered and `aiden review` still runs", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH], push_rounds: 1 }] });
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick(); // f1 open, gating
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  w.pr(2, sha("4")); await w.tick(); // pushed while the push review of 3 runs
  w.finish(1, NONE); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.deepEqual(w.started.slice(1).map((s) => [s.head, label(s)]), [[sha("3"), "codex/low"], [sha("4"), "codex/low"]], "the superseded review of 3 isn't a round: 4 gets it");
  w.finish(2, { findings: [{ id: "f2", severity: "important", path: "b.ts", line: 1, title: "t2", why: "w", evidence: "e", fix_brief: "b" }] }); await w.tick();
  w.pr(2, sha("5")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.equal(w.started.length, 3, "the cap is reached: 5 gets no push review");
  assert.equal(reasonOf(w.acks.find((a) => a.state === "skipped").why), "push_cap", "the notice carries its fixed reason");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("5"))), ["findings"], "the open findings hold the merge; nothing waits on a review of 5");
  for (const id of ["f1", "f2"]) w.engine.resolve({ repo: REPO, number: 2, id, word: "fixed", reason: "fixed in 5", by: "agent:engineer" });
  await w.tick();
  assert.equal(w.started.length, 3, "nothing rechecks the claims");
  assert.equal(w.engine.verdict(REPO, 2, sha("5")).verdict, "pass");
  w.later(1000); w.say(2, "alice", "aiden review"); await w.tick();
  assert.deepEqual(w.started.slice(3).map((s) => [s.head, label(s)]), [[sha("5"), "codex/medium"]], "a writer's ask beats the cap");
});

test("ship's evidence: a covered head is completed; past the push cap the verdict is exhausted on the last covered head, and ship's fresh ask gates and covers the new head", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH], push_rounds: 0 }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  assert.deepEqual(w.engine.evidence(REPO, 2, sha("2")), { reviewed: sha("2"), kind: "completed" });
  w.pr(2, sha("3")); await w.tick(); w.later(5_000 + 1); await w.tick();
  assert.equal(w.started.length, 1, "no push review past the cap");
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass");
  assert.deepEqual(w.engine.evidence(REPO, 2, sha("3")), { reviewed: sha("2"), kind: "exhausted" });
  await assert.rejects(w.engine.fresh({ pr_url: `https://github.com/${REPO}/pull/2`, head: sha("2") }), /not 222/, "only at the head ship judged");
  await w.engine.fresh({ pr_url: `https://github.com/${REPO}/pull/2`, head: sha("3") }); await w.tick();
  assert.deepEqual([w.started[1].head, w.started[1].mandatory], [sha("3"), true]);
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["running"]);
  w.finish(1); await w.tick(); // an important finding
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["findings"], "its findings gate");
  assert.deepEqual(w.engine.evidence(REPO, 2, sha("3")), { reviewed: sha("3"), kind: "completed" });
});

test("a PR no review will speak on (tier skip) gets the tier notice once: nothing changed is quiet, a new head speaks again; a reviewed PR gets none of its own", async () => {
  const r = world();
  await opened(r, 3, sha("3"));
  assert.equal(r.classifieds.length, 0, "a reviewed PR's review says its risk in its header");
  const w = world({ repos: [{ repo: REPO, rules: [{ tier: "skip" }] }] });
  await opened(w, 3, sha("3"));
  assert.equal(w.classifieds.length, 1);
  assert.equal(w.classifieds[0].state, "classified");
  await w.tick();
  assert.equal(w.classifieds.length, 1, "no second notice while nothing changed");
  w.pr(3, sha("4"));
  await w.tick();
  assert.equal(w.classifieds.at(-1).head, sha("4"));
  assert.equal(w.classifieds.length, 2);
});

test("a design note (a docs-only PR's finding, stored pre_existing) never gates: the verdict passes", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, { findings: [{ id: "d1", severity: "pre_existing", path: "docs/a.md", line: 3, title: "t", why: "[design note] w", evidence: "e", fix_brief: "b" }] }); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
});

test("one answer per thread: a reason that repeats its word is not doubled, and no mirror is posted where the agent answered on the thread itself", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  const f = (id) => ({ id, severity: "important", path: "a.ts", line: 3, title: id, why: "w", evidence: "e", fix_brief: "b" });
  w.finish(0, { findings: [f("f1"), f("f2")] }); await w.tick();
  w.engine.resolve({ repo: REPO, number: 2, id: "f1", word: "fixed", reason: "Fixed: moved the lock into pay.ts" });
  w.engine.resolve({ repo: REPO, number: 2, id: "f2", word: "disputed", reason: "disputed: the caller holds the lock" });
  w.threads.set(2, [{ finding: "f1", comment: 41, replies: [] }, { finding: "f2", comment: 42, replies: [{ id: 7, author: "bob", body: "disputed: the caller holds the lock\n\n🤖 Generated by Engineer with [AidenHQ](https://aidenhq.ai)" }] }]);
  w.later(3 * 60_000); await w.tick({ github: false });
  assert.deepEqual(w.replied.map((r) => [r.comment, r.body]), [[41, "fixed: moved the lock into pay.ts"]]);
});

test("a repo of the fleet's scope an event names is watched from then on with the default entry and read whole; the start lists the fleet's repos", async () => {
  let watched;
  const fleet = (cfg) => (watched = cfg, {
    admit: (repo) => { if (!repo.startsWith("acme/") || cfg.repos.some((r) => r.repo === repo)) return false; cfg.repos.push(readConfig(JSON.stringify({ repos: [{ repo }] })).repos[0]); return true; },
    discover: async () => { cfg.repos.push(readConfig(JSON.stringify({ repos: [{ repo: "acme/old" }] })).repos[0]); },
  });
  const w = world({ repos: [], fleet });
  await w.tick({ github: false });
  assert.deepEqual(watched.repos.map((r) => r.repo), ["acme/old"], "the start lists the fleet's repos");
  w.pr(7, sha("7"), { repo: "acme/new" });
  w.events.push({ resource: "acme/new", id: "opened:7", kind: "pull_request.opened", data: { number: 7 } });
  w.events.push({ resource: "other/elsewhere", id: "opened:8", kind: "pull_request.opened", data: { number: 8 } });
  await w.tick({ github: false });
  assert.deepEqual(watched.repos.map((r) => r.repo), ["acme/old", "acme/new"], "an event on a new fleet repo admits it; another org's repo is ignored");
  assert.deepEqual(w.started.map((s) => s.number), [7], "and its open PR is reviewed");
});

test("a queued review command on a repo the watch list doesn't show is kept until fleet discovery succeeds, then handled", async () => {
  let up = false, admitted;
  const fleet = (cfg) => ({ admit: () => false, discover: async () => { if (!up) throw new Error("github /internal/fleet: 502"); if (admitted) return; admitted = true; cfg.repos.push(readConfig(JSON.stringify({ repos: [{ repo: "acme/late" }] })).repos[0]); } });
  const w = world({ repos: [], fleet });
  w.pr(9, sha("9"), { repo: "acme/late" });
  // The command arrives before discovery ever succeeds: the repo isn't watched yet, so it is kept, not dropped.
  w.events.push({ resource: "acme/late", id: "comment:1", kind: "issue_comment.created", author: "alice", text: "aiden review", data: { number: 9, pr: true } });
  await w.tick({ github: false });
  assert.equal(w.started.length, 0, "nothing reviewed while the repo isn't listed");
  // The next start's discovery succeeds: the repo is admitted, read whole (which reviews its open PR) and its kept command runs.
  w.restart(); up = true; await w.tick({ github: false });
  assert.ok(w.started.some((s) => s.number === 9), "the repo's PR is reviewed once the repo is watched");
  const ran = w.started.length;
  await w.tick({ github: false });
  assert.equal(w.started.length, ran, "the kept command ran once, then was dropped, not run again");
});

test("a repo code review confirms it doesn't watch reports unwatched, but only after the watch list has been read whole", async () => {
  // A fleet discovery that keeps failing: the list may still be short, so an unwatched repo says nothing that would let a gate skip it.
  let down = true;
  const failing = world({ repos: [], fleet: () => ({ admit: () => false, discover: async () => { if (down) throw new Error("github /internal/fleet: 502"); } }) });
  await failing.tick({ github: false });
  assert.notEqual(failing.engine.verdict("other/lib", 1, sha("1")).unwatched, true, "never unwatched before the list is read whole");
  // A fleet that lists its repos: a repo outside it is confirmed unwatched.
  const w = world({ repos: [], fleet: (cfg) => ({ admit: () => false, discover: async () => {} }) });
  await w.tick({ github: false });
  const v = w.engine.verdict("other/lib", 1, sha("1"));
  assert.deepEqual([v.unwatched, v.requires_review], [true, false], "a repo outside the watch set is unwatched, no review to wait on");
});

test("the change feed drives it: a PR's event reconciles its repo from the feed's snapshot (no PR read), a comment is a command, a reply answers its finding, a close settles the findings", async () => {
  const w = gatedWorld();
  // The first look (this process's start) reads the repo whole; from here on only what the feed names is read.
  await w.tick({ github: false });
  const real = w.prs;
  const ev = (kind, n, o = {}) => w.events.push({ resource: REPO, id: `${kind}:${n}:${w.now()}`, kind, ...o, data: { number: n, ...o.data } });
  w.later(1000);
  w.pr(2, sha("2"));
  await w.tick({ github: false });
  assert.equal(w.started.length, 0, "nothing is read until the feed names it");
  ev("pull_request.opened", 2);
  await w.tick({ github: false });
  assert.deepEqual(w.started.map((s) => [s.number, s.head]), [[2, sha("2")]]);
  w.finish(0); w.outcomes.set("k-1", { state: "posted" }); await w.tick({ github: false });
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("2"))), ["findings"]);
  // A reply on the finding's thread, announced by the feed, closes it.
  w.threads.set(2, [{ finding: "f1", comment: 41, replies: [{ id: 70, author: "bob", body: "fixed: the lock is taken first" }] }]);
  ev("pull_request_review_comment.created", 2);
  await w.tick({ github: false });
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
  // A command in a comment the feed carries.
  ev("issue_comment.created", 2, { id: "comment:900", author: "alice", text: "aiden review", data: { pr: true } });
  await w.tick({ github: false });
  assert.equal(w.started.length, 2, "the command queued a review");
  ev("issue_comment.created", 2, { id: "comment:900", author: "alice", text: "aiden review", data: { pr: true } });
  await w.tick({ github: false });
  assert.equal(w.started.length, 2, "a comment is handled once");
  // A push the feed names: reconciled from the snapshot on that tick.
  w.pr(2, sha("3"));
  ev("pull_request.synchronize", 2);
  await w.tick({ github: false });
  assert.deepEqual(w.started.slice(2).map((s) => s.head), [sha("3")]);
  // Merged: the close the feed names (merged, in its data) settles what is still open as open at merge and closes the review task.
  real.set(2, { ...real.get(2), open: false, merged: true });
  ev("pull_request.closed", 2, { data: { merged: true } });
  await w.tick({ github: false });
  assert.deepEqual(w.closed.map((c) => c.slice(0, 2)), [[REPO, 2]]);
});

test("a push the feed never delivered: the verdict's ask reconciles the repo from the feed's snapshot and runs the push review, so the verdict at the new head passes once posted", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  assert.equal(w.engine.verdict(REPO, 2, sha("2")).verdict, "pass");
  // The head moves with no pull_request.synchronize event (a ship push through GitHub's API); no resync either.
  w.pr(2, sha("3"));
  await w.tick({ github: false });
  assert.equal(w.started.length, 1, "nothing reads the moved head on the tick after it moved");
  assert.deepEqual(codes(w.engine.verdict(REPO, 2, sha("3"))), ["moved"]);
  // The verdict's own ask heals it within a tick, on the live head.
  w.later(1000); await w.tick({ github: false });
  w.later(5_000 + 1); await w.tick({ github: false });
  assert.deepEqual(w.started.slice(1).map((s) => [s.head, label(s)]), [[sha("3"), "codex/low"]], "the live head's push review, started by the verdict's read");
  assert.deepEqual(w.db.prepare("SELECT head, moment FROM runs WHERE repo = ? AND number = 2 ORDER BY created DESC LIMIT 1").all(REPO).map((r) => [r.head, r.moment]), [[sha("3"), "push"]], "queued as the push trigger, not an opening batch");
  w.finish(1, NONE); w.outcomes.set("k-1", { state: "posted" }); await w.tick({ github: false });
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass");
});

test("a push whose events were lost reaches the full reconcile on its own (no GitHub read), and push_rounds 0 still reviews the opening head only", async () => {
  const w = world({ repos: [{ repo: REPO, on_open: [MUST], on_push: [MUST_PUSH], push_rounds: 0 }] });
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  w.pr(2, sha("3"));
  // A minute later the full reconcile sees the moved head in the snapshot; the tier's no-push-review rule stands: no push run, and the opening review covers the head.
  w.later(60_000); await w.tick({ github: false });
  assert.equal(w.started.length, 1, "no push review past push_rounds 0");
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass", "the opening review stands for the later head, never moved");
});

test("`aiden review` at a stale stored head reads the live head and reviews that", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  // The head moves with no pull_request event; a writer asks before any reconcile has seen it.
  w.pr(2, sha("3"));
  w.later(1000);
  w.events.push({ resource: REPO, id: `issue_comment.created:2:${w.now()}`, kind: "issue_comment.created", author: "alice", text: "aiden review", data: { number: 2, pr: true } });
  await w.tick({ github: false });
  assert.deepEqual(w.started.slice(1).map((s) => [s.head, label(s)]), [[sha("3"), "codex/medium"]], "the ask reviews the live head, not the stored one");
  w.finish(1, NONE); await w.tick({ github: false });
  assert.equal(w.engine.verdict(REPO, 2, sha("3")).verdict, "pass");
});

test("a non-review command at a stale head reads it only for the push review; a PR closed unseen is closed by the reconcile", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0, NONE); await w.tick();
  w.pr(2, sha("3"));
  w.later(1000);
  w.events.push({ resource: REPO, id: `issue_comment.created:2:${w.now()}`, kind: "issue_comment.created", author: "alice", text: "aiden review status", data: { number: 2, pr: true } });
  await w.tick({ github: false });
  w.later(60_000); await w.tick({ github: false });
  w.later(5_000 + 1); await w.tick({ github: false });
  assert.deepEqual(w.started.slice(1).map((s) => [s.head, label(s)]), [[sha("3"), "codex/low"]], "a status ask doesn't swallow the head's push review");
  // Closed with its push still unposted, seen no earlier than the reconcile: its findings settle and its review task closes.
  w.prs.set(2, { ...w.prs.get(2), open: false, merged: false });
  w.later(60_000); await w.tick({ github: false });
  assert.deepEqual(w.closed.map((c) => c.slice(0, 2)), [[REPO, 2]]);
  w.finish(1, NONE); await w.tick({ github: false });
  assert.equal(w.posted.filter((p) => p.review.head === sha("3")).length, 0, "a review of a closed PR posts nothing");
});

test("a close cached for a PR the live snapshot lists open is dropped: its later disappearance closes at the merge, never the stale close", async () => {
  const w = gatedWorld();
  await opened(w, 2, sha("2"));
  w.finish(0); await w.tick(); // f1 open
  // The feed carries a close (unmerged), then the PR reopens before the poll: the snapshot still lists it open.
  w.events.push({ resource: REPO, id: "pull_request.closed:2:cl", kind: "pull_request.closed", data: { number: 2, merged: false, closed_at: "2026-11-19T10:04:00Z" } });
  await w.tick({ github: false });
  assert.equal(w.db.prepare("SELECT open FROM prs WHERE repo = ? AND number = 2").get(REPO).open, 1, "still open");
  // It merges later, and the next snapshot drops it before any merge event reaches the feed: the stale close must not decide it.
  w.prs.set(2, { ...w.prs.get(2), open: false, merged: true });
  await w.tick();
  const rows = w.db.prepare("SELECT outcome FROM findings WHERE repo = ? AND number = 2 AND id = 'f1'").all(REPO).map((r) => r.outcome);
  assert.deepEqual(rows, ["open_at_merge"], "the merge is the PR's outcome, never the close it had before reopening");
});

test("a close and a merge of one PR in one feed pass: the newer occurrence's outcome is kept, whatever order they arrive in", async () => {
  // A PR closes, reopens and merges between two polls: the feed may announce the merge first and the historical unmerged close
  // second. The close's own time (GitHub's) decides which occurrence is newer, so an older close never replaces the merge.
  for (const order of [["merge", "close"], ["close", "merge"]]) {
    const w = gatedWorld();
    await opened(w, 2, sha("2"));
    w.finish(0); await w.tick();
    const ev = (merged, at) => w.events.push({ resource: REPO, id: `pull_request.closed:2:${at}:${merged}`, kind: "pull_request.closed", data: { number: 2, merged, closed_at: at } });
    w.prs.delete(2); // the snapshot no longer lists it: the close events decide, not a read
    for (const kind of order) kind === "merge" ? ev(true, "2026-11-19T10:05:00Z") : ev(false, "2026-11-19T10:04:00Z");
    await w.tick({ github: false });
    const rows = w.db.prepare("SELECT outcome FROM findings WHERE repo = ? AND number = 2 AND id = 'f1'").all(REPO).map((r) => r.outcome);
    assert.deepEqual(rows, ["open_at_merge"], `${order.join(" then ")}: the merge is the PR's outcome`);
  }
});
